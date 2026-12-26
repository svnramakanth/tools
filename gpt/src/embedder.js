const ollama = require('./ollama');

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Embedding cancelled'), { name: 'AbortError' }));
    const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('Embedding cancelled'), { name: 'AbortError' })); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeUrl(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/u, '');
}

/**
 * Default local embedder backed by Ollama.
 * Setting keepAlive=-1 keeps the shared embedding model pinned in RAM.
 */
function createOllamaEmbedder({ baseUrl = '', hardwarePreference = 'auto', keepAlive = -1 } = {}) {
  return {
    name: 'ollama',
    verifyInline: false,
    async identity({ model, baseUrl: callBaseUrl, signal }) {
      const target = normalizeUrl(callBaseUrl || baseUrl);
      return ollama.modelIdentity({ baseUrl: target, model, signal });
    },
    async embed({ model, texts, baseUrl: callBaseUrl, hardwarePreference: callHw, signal }) {
      const target = normalizeUrl(callBaseUrl || baseUrl);
      return ollama.embed({
        baseUrl: target,
        model,
        texts,
        keepAlive,
        hardwarePreference: callHw ?? hardwarePreference,
        signal,
      });
    },
  };
}

/**
 * Cloud/service embedder that calls a private token-protected POST /embed endpoint
 * (e.g., the server's search service hosting bge-m3 with an LRU cache and priority lane).
 */
function createHttpEmbedder({ baseUrl, token, timeoutMs = 20000, maxRetries = 2 } = {}) {
  const endpointBase = normalizeUrl(baseUrl);
  const authToken = String(token || '').trim();
  if (!endpointBase) throw new Error('HTTP embedder requires baseUrl');
  let lastIdentity = null;

  async function requestEmbed(texts, purpose, signal) {
    const input = Array.isArray(texts) ? texts : [texts];
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (signal?.aborted) throw Object.assign(new Error('Embedding cancelled'), { name: 'AbortError' });
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (authToken) headers.Authorization = `Bearer ${authToken}`;
        const response = await fetch(`${endpointBase}/embed`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ texts: input, purpose: purpose || 'query' }),
          signal: controller.signal,
        });
        if (response.status === 429 || response.status === 503) {
          const retryHeader = Number(response.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.min(3000, retryHeader * 1000)
            : Math.min(2000, 350 * (attempt + 1));
          const body = await response.json().catch(() => ({}));
          lastError = Object.assign(new Error(body.error || `Embedding service busy (HTTP ${response.status})`), { statusCode: response.status });
          if (attempt < maxRetries) {
            await sleep(waitMs, signal);
            continue;
          }
          throw lastError;
        }
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw Object.assign(new Error(payload.error || `Embedding service returned HTTP ${response.status}`), { statusCode: response.status });
        }
        const vectors = payload.vectors || payload.embeddings;
        if (!Array.isArray(vectors) || vectors.length !== input.length) {
          throw new Error('Embedding service returned an invalid embeddings response');
        }
        lastIdentity = {
          model: payload.model || null,
          resolvedModel: payload.model || null,
          digest: payload.digest || null,
          format: payload.format || null,
          dimension: Number(payload.dimension) || vectors[0]?.length || null,
        };
        return {
          embeddings: vectors,
          ...lastIdentity,
          metrics: { cached: Boolean(payload.cached), durationMs: payload.durationMs ?? null },
        };
      } catch (error) {
        if (signal?.aborted) throw Object.assign(new Error('Embedding cancelled'), { name: 'AbortError' });
        if (error?.name === 'AbortError') {
          lastError = Object.assign(new Error(`Embedding service timed out after ${timeoutMs}ms`), { statusCode: 504 });
        } else {
          lastError = error;
        }
        const retryable = !error?.statusCode || error.statusCode === 429 || error.statusCode === 503 || error.statusCode === 504;
        if (attempt < maxRetries && retryable) {
          await sleep(350 * (attempt + 1), signal);
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    throw lastError;
  }

  return {
    name: 'http',
    verifyInline: true,
    async identity({ signal } = {}) {
      if (lastIdentity) return lastIdentity;
      const result = await requestEmbed(['healthcheck'], 'query', signal);
      return {
        model: result.model,
        resolvedModel: result.resolvedModel,
        digest: result.digest,
        format: result.format,
        dimension: result.dimension,
      };
    },
    async embed({ texts, purpose = 'query', signal }) {
      return requestEmbed(texts, purpose, signal);
    },
  };
}

module.exports = { createOllamaEmbedder, createHttpEmbedder };
