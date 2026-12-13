const { Client } = require('pg');
const db = require('../src/database');
const { buildPassageEmbeddingText } = require('../src/core');
const { embeddingInputHash } = require('../src/embeddingCheckpoint');

async function save() {
  const runId = process.argv[2];
  if (!/^sync_[a-z0-9_]+$/u.test(runId || '')) throw new Error('Provide the cancelled rebuild job ID.');
  const url = new URL(process.env.SEMANTIC_QA_LOCAL_INDEX_URL || '');
  if (url.hostname !== '127.0.0.1' || url.port !== '5434' || url.pathname !== '/postgres') {
    throw new Error('The checkpoint requires the restored local index database.');
  }
  const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [latest] } = await client.query(
      'SELECT id, mode, status FROM semantic_qa.sync_runs ORDER BY started_at DESC LIMIT 1',
    );
    if (latest?.id !== runId || latest.mode !== 'rebuild' || !['cancelled', 'failed'].includes(latest.status)) {
      throw new Error('The latest run must be the stopped rebuild before its stage can be saved.');
    }
    const corpus = await db.getCorpus(client);
    if (!corpus?.embeddingModelDigest) throw new Error('The index does not identify the embedding model.');
    await client.query('CREATE TABLE IF NOT EXISTS semantic_qa.rebuild_embedding_checkpoint (' +
      'model_digest text NOT NULL, input_hash text NOT NULL, embedding vector NOT NULL, PRIMARY KEY (model_digest, input_hash))');
    let scanned = 0;
    for (const [table, position, text, context] of [
      ['passages_stage_rebuild', 'passage_index', 'p.passage_text', ', r.question AS title, p.associated_question'],
      ['discovery_stage_rebuild', 'discovery_index', 'p.discovery_text', ''],
    ]) {
      let cursor = ['', -1];
      while (true) {
        const { rows } = await client.query(
          'SELECT p.source_id, p.' + position + ' AS position, p.embedding::text, ' + text + ' AS text' + context +
          ' FROM semantic_qa.' + table + ' p' +
          (context ? ' JOIN semantic_qa.records_stage_rebuild r USING (source_id)' : '') +
          ' WHERE (p.source_id, p.' + position + ') > ($1, $2) ORDER BY p.source_id, p.' + position + ' LIMIT 100', cursor,
        );
        if (!rows.length) break;
        const entries = rows.map((row) => {
          const input = buildPassageEmbeddingText(row.text, {
            model: corpus.embeddingModel, formatVersion: corpus.embeddingFormatVersion,
            title: row.title, associatedQuestion: row.associated_question,
          });
          return { input_hash: embeddingInputHash(input), embedding: row.embedding };
        });
        await client.query('INSERT INTO semantic_qa.rebuild_embedding_checkpoint (model_digest,input_hash,embedding)' +
          ' SELECT $1, v.input_hash, v.embedding::vector FROM jsonb_to_recordset($2::jsonb) AS v(input_hash text,embedding text)' +
          ' ON CONFLICT DO NOTHING', [corpus.embeddingModelDigest, JSON.stringify(entries)]);
        scanned += rows.length;
        const last = rows.at(-1);
        cursor = [last.source_id, last.position];
      }
    }
    const { rows: [saved] } = await client.query(
      'SELECT count(*)::int AS vectors FROM semantic_qa.rebuild_embedding_checkpoint WHERE model_digest=$1',
      [corpus.embeddingModelDigest],
    );
    if (!scanned || !saved.vectors) throw new Error('The cancelled rebuild did not contain any checkpoint embeddings.');
    await client.query('COMMIT');
    console.log(JSON.stringify({ stagedPassages: scanned, distinctSavedVectors: saved.vectors }));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

save().catch((error) => {
  console.error(error.message.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/giu, '$1[redacted]@'));
  process.exitCode = 1;
});
