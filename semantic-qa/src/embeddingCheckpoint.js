const { createHash } = require('node:crypto');

function embeddingInputHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function availableCheckpoint(client, digest) {
  if (!digest) return 0;
  const { rows: [relation] } = await client.query("SELECT to_regclass('semantic_qa.rebuild_embedding_checkpoint') AS name");
  if (!relation?.name) return 0;
  const { rows: [count] } = await client.query(
    'SELECT count(*)::int AS total FROM semantic_qa.rebuild_embedding_checkpoint WHERE model_digest = $1',
    [digest],
  );
  return count.total;
}

async function embedFromCheckpoint(client, { digest, dimension, options, embed }) {
  const keys = options.texts.map(embeddingInputHash);
  const { rows } = await client.query(
    'SELECT input_hash, embedding::text FROM semantic_qa.rebuild_embedding_checkpoint' +
    ' WHERE model_digest=$1 AND input_hash=ANY($2::text[]) AND vector_dims(embedding)=$3',
    [digest, keys, dimension],
  );
  const vectors = new Map(rows.map((row) => [row.input_hash, JSON.parse(row.embedding)]));
  const misses = new Map();
  keys.forEach((key, index) => {
    if (!vectors.has(key)) misses.set(key, options.texts[index]);
  });
  if (misses.size) {
    const generated = await embed({ ...options, texts: [...misses.values()] });
    [...misses.keys()].forEach((key, index) => vectors.set(key, generated[index]));
  }
  return { vectors: keys.map((key) => vectors.get(key)), reused: keys.filter((key) => !misses.has(key)).length };
}

module.exports = { availableCheckpoint, embeddingInputHash, embedFromCheckpoint };
