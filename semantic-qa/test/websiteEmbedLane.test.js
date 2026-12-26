const assert = require('node:assert/strict');
const test = require('node:test');
const { createEmbedLane } = require('../website/embedLane');

const corpus = { embeddingModelDigest: 'sha256:ok', embeddingFormatVersion: 'generic-answer-v5', embeddingDimension: 3 };

function fakeRes() {
  return {
    code: 200, body: null, headers: {},
    set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function lane(overrides = {}) {
  const calls = [];
  const cache = new Map();
  const instance = createEmbedLane({
    model: 'bge-m3',
    maxActive: 1,
    getCorpus: async () => corpus,
    getIdentity: async () => ({ digest: 'sha256:ok' }),
    embedTexts: async (texts) => { calls.push(texts); return texts.map((_, index) => [index, 1, 0]); },
    resolveCached: async (key, fn) => {
      if (cache.has(key)) return cache.get(key);
      const vector = await fn();
      cache.set(key, vector);
      return vector;
    },
    ...overrides,
  });
  return { instance, calls };
}

test('embeds all texts of a request in one batched call and reports the index contract', async () => {
  const { instance, calls } = lane();
  const res = fakeRes();
  await instance.handler({ body: { texts: ['what is surrender', 'duty and detachment'] } }, res);
  assert.equal(res.code, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['what is surrender', 'duty and detachment']);
  assert.equal(res.body.digest, 'sha256:ok');
  assert.equal(res.body.format, 'generic-answer-v5');
  assert.equal(res.body.dimension, 3);
  assert.equal(res.body.vectors.length, 2);
  assert.equal(res.body.cached, false);
});

test('repeated questions are served from the cache without calling the model', async () => {
  const { instance, calls } = lane();
  await instance.handler({ body: { texts: ['what is surrender'] } }, fakeRes());
  const res = fakeRes();
  await instance.handler({ body: { texts: ['what is surrender'] } }, res);
  assert.equal(calls.length, 1);
  assert.equal(res.body.cached, true);
  assert.equal(instance.stats().cacheHits, 1);
});

test('rejects invalid requests, a busy lane, a model mismatch, and bad dimensions', async () => {
  const { instance } = lane();
  const bad = fakeRes();
  await instance.handler({ body: { texts: [] } }, bad);
  assert.equal(bad.code, 400);
  const tooMany = fakeRes();
  await instance.handler({ body: { texts: ['a', 'b', 'c', 'd', 'e'] } }, tooMany);
  assert.equal(tooMany.code, 400);

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const busy = lane({ embedTexts: async (texts) => { await gate; return texts.map(() => [0, 0, 0]); } }).instance;
  const first = busy.handler({ body: { texts: ['slow'] } }, fakeRes());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = fakeRes();
  await busy.handler({ body: { texts: ['other'] } }, second);
  assert.equal(second.code, 429);
  assert.equal(second.headers['Retry-After'], '1');
  release();
  await first;

  const mismatch = fakeRes();
  await lane({ getIdentity: async () => ({ digest: 'sha256:changed' }) }).instance.handler({ body: { texts: ['x'] } }, mismatch);
  assert.equal(mismatch.code, 409);

  const dimension = fakeRes();
  await lane({ embedTexts: async (texts) => texts.map(() => [1, 2]) }).instance.handler({ body: { texts: ['x'] } }, dimension);
  assert.equal(dimension.code, 502);

  const notReady = fakeRes();
  await lane({ getCorpus: async () => null }).instance.handler({ body: { texts: ['x'] } }, notReady);
  assert.equal(notReady.code, 503);
});
