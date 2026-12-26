const { z } = require('zod');

const embedRequest = z.object({
  texts: z.array(z.string().trim().min(1).max(2000)).min(1).max(4),
  purpose: z.enum(['query', 'title']).default('query'),
});

/**
 * Private POST /embed lane for the Datta Swami GPT service (usp-ask).
 *
 * - Own concurrency lane (default 2) so Ask can never take Search's 3 slots.
 * - Texts arrive already prepared by the GPT engine (format-aware, diacritics folded),
 *   so they are embedded as-is. The index contract (digest, format, dimension) is returned
 *   so the caller can verify it is querying the same vector space the index was built in.
 * - Query embeddings share the same LRU cache key shape as Search, so a repeated question
 *   costs no CPU.
 * - Every text of one request is embedded in a single batched Ollama call.
 */
function createEmbedLane({
  getCorpus,
  getIdentity,
  embedTexts,
  resolveCached,
  model,
  maxActive = 2,
  retryAfterSeconds = 1,
  log = () => {},
}) {
  let active = 0;
  let served = 0;
  let rejected = 0;
  let cacheHits = 0;
  let cacheMisses = 0;

  async function embedAll(texts, cacheKeyFor) {
    const pending = [];
    let scheduled = null;
    let missed = 0;
    const flush = async () => {
      const batch = pending.splice(0);
      scheduled = null;
      try {
        const vectors = await embedTexts(batch.map((item) => item.text));
        if (!Array.isArray(vectors) || vectors.length !== batch.length) throw new Error('Unexpected embeddings response');
        batch.forEach((item, index) => item.resolve(vectors[index]));
      } catch (error) {
        batch.forEach((item) => item.reject(error));
      }
    };
    const viaBatch = (text) => new Promise((resolve, reject) => {
      missed += 1;
      pending.push({ text, resolve, reject });
      if (!scheduled) scheduled = Promise.resolve().then(flush);
    });
    const vectors = await Promise.all(texts.map((text) => resolveCached(cacheKeyFor(text), () => viaBatch(text))));
    return { vectors, missed };
  }

  async function handler(req, res) {
    const parsed = embedRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid embedding request' });
    if (active >= maxActive) {
      rejected += 1;
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({ error: 'The embedding lane is busy' });
    }
    active += 1;
    const started = Date.now();
    try {
      const corpus = await getCorpus();
      if (!corpus || !corpus.embeddingModelDigest) return res.status(503).json({ error: 'The search index is not ready' });
      const identity = await getIdentity();
      if (!identity?.digest || identity.digest !== corpus.embeddingModelDigest) {
        return res.status(409).json({ error: 'The embedding model does not match the search index' });
      }
      const cacheKeyFor = (text) => `${model}:${corpus.embeddingModelDigest || ''}:${corpus.embeddingFormatVersion || ''}:${text}`;
      const { vectors, missed } = await embedAll(parsed.data.texts, cacheKeyFor);
      const dimension = Number(corpus.embeddingDimension);
      if (vectors.some((vector) => !Array.isArray(vector) || vector.length !== dimension)) {
        return res.status(502).json({ error: 'Embedding dimension mismatch' });
      }
      cacheMisses += missed;
      cacheHits += parsed.data.texts.length - missed;
      served += 1;
      return res.json({
        model,
        digest: corpus.embeddingModelDigest,
        format: corpus.embeddingFormatVersion || null,
        dimension,
        vectors,
        cached: missed === 0,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      log(error);
      return res.status(503).json({ error: 'Embedding temporarily unavailable' });
    } finally {
      active -= 1;
    }
  }

  return { handler, stats: () => ({ active, maxActive, served, rejected, cacheHits, cacheMisses }) };
}

module.exports = { createEmbedLane, embedRequest };
