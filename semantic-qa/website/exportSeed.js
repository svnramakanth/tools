const fs = require('node:fs');
const { once } = require('node:events');
const { createGzip } = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { Client } = require('pg');
const { parseRecordAnswerUnits, buildAnswerPassages, buildDiscoveryTexts } = require('../src/corpusStructure');
const { buildPassageEmbeddingText } = require('../src/core');
const { embeddingInputHash } = require('../src/embeddingCheckpoint');
const { mapping, readProjection } = require('./projection');

async function main() {
  const client = new Client({ connectionString: process.env.USP_SEARCH_SEED_URL });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [corpus] } = await client.query('SELECT embedding_model_digest, embedding_format_version FROM semantic_qa.corpus');
    if (!corpus?.embedding_model_digest) throw new Error('The source index does not identify its embedding model');
    const docs = await readProjection(client);
    const keys = new Set();
    for (const doc of docs) {
      const record = { sourceId: doc.document_id, answer: doc.display_text, question: doc.title,
        metadata: Object.fromEntries(mapping.metadataColumns.map(k => [k, doc[k]])) };
      const parsed = parseRecordAnswerUnits(record);
      for (const passage of [...buildAnswerPassages(record.answer, parsed.units).map(item => ({ ...item, title: record.question })),
        ...buildDiscoveryTexts(record, parsed).map(item => item.text)]) {
        const input = buildPassageEmbeddingText(passage, { model: 'bge-m3', formatVersion: corpus.embedding_format_version });
        keys.add(embeddingInputHash(input));
      }
    }
    const output = createGzip({ level: 1 });
    const written = pipeline(output, fs.createWriteStream(process.argv[2], { flags: 'wx' }));
    const pending = [...keys];
    let rowsWritten = 0;
    for (let offset = 0; offset < pending.length; offset += 400) {
      const { rows } = await client.query(`SELECT input_hash,embedding::text FROM semantic_qa.rebuild_embedding_checkpoint
        WHERE model_digest=$1 AND input_hash=ANY($2) AND vector_dims(embedding)=1024`,
      [corpus.embedding_model_digest, pending.slice(offset, offset + 400)]);
      for (const row of rows) {
        if (!output.write(`${corpus.embedding_model_digest}\t${row.input_hash}\t${row.embedding}\n`)) await once(output, 'drain');
      }
      rowsWritten += rows.length;
    }
    output.end();
    await written;
    await client.query('COMMIT');
    console.log(JSON.stringify({ documents: docs.length, requestedInputs: keys.size, exportedVectors: rowsWritten }));
  } finally { await client.end(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
