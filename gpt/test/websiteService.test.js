const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { SUPPORTED_SCHEMA_VERSIONS, EMBEDDING_FORMATS } = require('../src/config');
const { CorpusReader, sameContractSchema, parsePgVector } = require('../src/corpus');
const { ResearchEngine, filterRelevantCandidates } = require('../src/research');
const { validateParagraphSelections, filterVerifiedExtractiveSelections, buildBalancedParagraphPool } = require('../src/researchHelpers');
const { createHttpEmbedder } = require('../src/embedder');
const { createAskServiceApp } = require('../service/app');

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }),
      });
    });
  });
}

test('answer-unit-v9 and generic-answer-v5 are supported in config and similarity threshold', () => {
  assert.equal(SUPPORTED_SCHEMA_VERSIONS.has('answer-unit-v9'), true);
  assert.equal(EMBEDDING_FORMATS.has('generic-answer-v5'), true);

  const candidates = [
    { sourceId: 'qa:1', scores: { denseSimilarity: 0.50, lexical: 0 }, channels: ['dense'] },
    { sourceId: 'qa:2', scores: { denseSimilarity: 0.46, lexical: 0 }, channels: ['dense'] },
  ];
  // v4 requires 0.52; v5 uses 0.49
  assert.equal(filterRelevantCandidates(candidates, { embeddingFormatVersion: 'generic-contextual-v4' }).length, 0);
  const v5Filtered = filterRelevantCandidates(candidates, { embeddingFormatVersion: 'generic-answer-v5' });
  assert.equal(v5Filtered.length, 1);
  assert.equal(v5Filtered[0].sourceId, 'qa:1');
  // explicit override
  assert.equal(filterRelevantCandidates(candidates, { embeddingFormatVersion: 'generic-answer-v5', minSimilarity: 0.45 }).length, 2);
});

test('sameContractSchema ignores sync timestamps/record counts while detecting digest or schema changes', () => {
  const base = {
    retrievalSchemaVersion: 'answer-unit-v9',
    embeddingFormatVersion: 'generic-answer-v5',
    embeddingModel: 'bge-m3',
    embeddingModelDigest: 'sha256:abc',
    embeddingDimension: 1024,
    recordCount: 10713,
    lastSyncedAt: '2026-12-25T00:00:00.000Z',
  };
  assert.equal(sameContractSchema(base, { ...base, recordCount: 10720, lastSyncedAt: '2026-12-26T00:00:00.000Z' }), true);
  assert.equal(sameContractSchema(base, { ...base, embeddingModelDigest: 'sha256:xyz' }), false);
  assert.equal(sameContractSchema(base, { ...base, retrievalSchemaVersion: 'answer-unit-v10' }), false);
});

test('parsePgVector parses vector literals and rejects malformed input', () => {
  assert.deepEqual(parsePgVector('[0.1, -0.25, 1]'), [0.1, -0.25, 1]);
  assert.equal(parsePgVector('not-a-vector'), null);
});

test('CorpusReader.getTitleEmbeddings and filterLiveCandidates query stored discovery vectors and live hrefs', async () => {
  const reader = new CorpusReader({ liveOnly: true });
  const queries = [];
  reader.holder.pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/discovery_passages/u.test(sql)) {
        return {
          rows: [
            { sourceId: 'qa:1', embedding: '[1,0,0]' },
            { sourceId: 'qa:2', embedding: '[0,1,0]' },
          ],
        };
      }
      if (/usp_live_documents/u.test(sql)) {
        return {
          rows: [{ sourceId: 'qa:1', href: '/qa/what-is-surrender' }],
        };
      }
      return { rows: [] };
    },
  };

  const titleVectors = await reader.getTitleEmbeddings(['qa:1', 'qa:2']);
  assert.equal(titleVectors.size, 2);
  assert.deepEqual(titleVectors.get('qa:1'), [1, 0, 0]);

  const live = await reader.filterLiveCandidates([
    { sourceId: 'qa:1', title: 'Published', metadata: {} },
    { sourceId: 'qa:2', title: 'Draft or stale', metadata: {} },
  ]);
  assert.equal(live.length, 1);
  assert.equal(live[0].sourceId, 'qa:1');
  assert.equal(live[0].href, '/qa/what-is-surrender');
  assert.equal(live[0].metadata.href, '/qa/what-is-surrender');
});

test('rerankSourceQuestions uses stored discovery vectors with zero embedder calls', async () => {
  let embedCalled = 0;
  const corpus = {
    async getTitleEmbeddings() {
      return new Map([
        ['qa:1', [0, 1]],
        ['qa:2', [1, 0]],
      ]);
    },
  };
  const embedder = {
    name: 'http',
    verifyInline: true,
    async embed() { embedCalled += 1; throw new Error('Should not embed titles'); },
  };
  const engine = new ResearchEngine({ corpus, embedder, profile: 'website' });
  const res = await engine.rerankSourceQuestions(
    [
      { sourceId: 'qa:1', title: 'Other topic', scores: {} },
      { sourceId: 'qa:2', title: 'Exact question', scores: {} },
    ],
    'Exact question',
    [[1, 0]],
    { embeddingDimension: 2, embeddingFormatVersion: 'generic-answer-v5' },
    { profile: 'website' },
  );
  assert.equal(embedCalled, 0);
  assert.equal(res.metrics.source, 'stored_discovery');
  assert.equal(res.candidates[0].sourceId, 'qa:2');
});

test('rerankSourceQuestions in website profile skips live embedding when stored vectors are missing', async () => {
  let embedCalled = 0;
  const engine = new ResearchEngine({
    corpus: { async getTitleEmbeddings() { return new Map(); } },
    embedder: { name: 'http', verifyInline: true, async embed() { embedCalled += 1; return { embeddings: [] }; } },
    profile: 'website',
  });
  const input = [{ sourceId: 'qa:1', title: 'A' }, { sourceId: 'qa:2', title: 'B' }];
  const res = await engine.rerankSourceQuestions(input, 'A', [[1, 0]], { embeddingDimension: 2 }, { profile: 'website' });
  assert.equal(embedCalled, 0);
  assert.equal(res.metrics.skipped, true);
  assert.deepEqual(res.candidates, input);
});

test('createHttpEmbedder retries once on 429 and returns vectors + digest metadata', async () => {
  let attempts = 0;
  let capturedAuth = '';
  const embedServer = http.createServer((req, res) => {
    attempts += 1;
    capturedAuth = req.headers.authorization || '';
    if (attempts === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
      res.end(JSON.stringify({ error: 'busy' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'bge-m3',
      digest: 'sha256:test',
      format: 'generic-answer-v5',
      dimension: 3,
      vectors: [[0.1, 0.2, 0.3]],
      cached: true,
    }));
  });
  await new Promise((r) => embedServer.listen(0, '127.0.0.1', r));
  const { port } = embedServer.address();
  try {
    const embedder = createHttpEmbedder({ baseUrl: `http://127.0.0.1:${port}`, token: 'secret-token', maxRetries: 2 });
    const out = await embedder.embed({ texts: ['what is surrender'] });
    assert.equal(attempts, 2);
    assert.equal(capturedAuth, 'Bearer secret-token');
    assert.equal(out.digest, 'sha256:test');
    assert.deepEqual(out.embeddings, [[0.1, 0.2, 0.3]]);
  } finally {
    await new Promise((r) => embedServer.close(r));
  }
});

test('usp-ask service enforces token auth, validation, concurrency limit, and streams NDJSON events', async () => {
  const token = 'a'.repeat(40);
  let releaseBlocker;
  const blocker = new Promise((r) => { releaseBlocker = r; });

  const fakeCorpus = {
    async inspect() {
      return {
        contract: {
          retrievalSchemaVersion: 'answer-unit-v9',
          embeddingFormatVersion: 'generic-answer-v5',
          embeddingModel: 'bge-m3',
          embeddingModelDigest: 'sha256:ok',
          embeddingDimension: 1024,
          recordCount: 10713,
          lastSyncedAt: '2026-12-25T00:00:00.000Z',
        },
      };
    },
    async configure() {},
    async getSource(id) {
      if (id === 'qa:hidden') throw Object.assign(new Error('Source not found'), { statusCode: 404 });
      return { sourceId: id, title: 'Surrender', href: '/qa/surrender', records: [] };
    },
  };

  const fakeEngine = {
    async run({ question, emit }) {
      if (question === 'hold') await blocker;
      emit('status', { stage: 'searching', message: 'Searching' });
      emit('delta', { delta: 'Swami teaches [1].', content: 'Swami teaches [1].' });
      return {
        answer: 'Swami teaches [1].',
        sources: [{ sourceId: 'qa:1', citationNumber: 1, cited: true, title: 'Surrender', href: '/qa/surrender' }],
        memory: { topic: 'surrender' },
        suggestedTitle: 'Surrender',
        modelTag: 'gemini-3-flash-preview',
        stats: { relevantCitations: 1 },
      };
    },
  };

  const { app } = createAskServiceApp({
    token,
    geminiApiKey: 'test-key',
    embedder: { name: 'mock', verifyInline: true, async embed() { return { embeddings: [] }; } },
    corpus: fakeCorpus,
    engine: fakeEngine,
    maxConcurrent: 1,
    maxQueue: 0,
  });

  const srv = await startServer(app);
  try {
    // 1. Missing token -> 401
    const unauth = await fetch(`${srv.baseUrl}/health`);
    assert.equal(unauth.status, 401);

    // 2. Valid health check
    const health = await fetch(`${srv.baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.contract.retrievalSchemaVersion, 'answer-unit-v9');

    // 3. Question too long -> 400
    const tooLong = await fetch(`${srv.baseUrl}/turn`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId: 't0', question: 'x'.repeat(2005) }),
    });
    assert.equal(tooLong.status, 400);

    // 4. Streaming turn -> NDJSON events
    const turnRes = await fetch(`${srv.baseUrl}/turn`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId: 't1', question: 'What is surrender?', mode: 'explain' }),
    });
    assert.equal(turnRes.status, 200);
    const lines = (await turnRes.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.type), ['status', 'delta', 'answer', 'sources', 'done']);
    assert.equal(lines[2].sources[0].href, '/qa/surrender');

    // 5. Concurrency overflow (maxConcurrent=1, maxQueue=0) -> 429
    const holding = fetch(`${srv.baseUrl}/turn`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId: 't2', question: 'hold' }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const overflow = await fetch(`${srv.baseUrl}/turn`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId: 't3', question: 'second' }),
    });
    assert.equal(overflow.status, 429);
    releaseBlocker();
    const heldRes = await holding;
    await heldRes.text();

    // 6. Live source lookup vs 404
    const srcOk = await fetch(`${srv.baseUrl}/source/qa:1`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(srcOk.status, 200);
    assert.equal((await srcOk.json()).href, '/qa/surrender');
    const src404 = await fetch(`${srv.baseUrl}/source/qa:hidden`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(src404.status, 404);
  } finally {
    await srv.close();
  }
});

test('validateParagraphSelections and filterVerifiedExtractiveSelections accept source-prefixed IDs returned by Gemini', () => {
  const pool = [
    { evidenceId: 'P5', sourceId: 'qa:3a947be0', sourceGroup: 'qa:3a947be0', excerpt: 'Rituals without reformation cannot cancel the punishment of sin.' },
    { evidenceId: 'P7', sourceId: 'qa:d20c35e7', sourceGroup: 'qa:d20c35e7', excerpt: 'Breaking a coconut symbolizes offering ego, not bribing God for favors.' },
  ];
  const selected = validateParagraphSelections({
    answerable: true,
    selections: [
      { evidence_id: 'qa:3a947be0:P5' },
      { evidence_id: '[P7]' },
    ],
  }, pool, 8);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].evidenceId, 'Q1');
  assert.equal(selected[1].evidenceId, 'Q2');

  const verified = filterVerifiedExtractiveSelections({
    judgments: [
      { evidence_id: 'qa:3a947be0:Q1', support_type: 'governing_principle' },
      { evidence_id: '[Q2]', support_type: 'direct_answer' },
    ],
  }, selected, 8);
  assert.equal(verified.length, 2);
  assert.equal(verified[0].sourceId, 'qa:d20c35e7');
});

test('buildBalancedParagraphPool interleaves across sources and prioritizes matched passage spans', () => {
  const longDoc = Array.from({ length: 20 }, (_, i) => ({
    sourceId: 'blog:long',
    sourceGroup: 'blog:long',
    start: i * 100,
    end: i * 100 + 80,
    excerpt: `Long doc paragraph ${i} with enough words to be valid`,
  }));
  const directQa = [
    { sourceId: 'qa:direct', sourceGroup: 'qa:direct', start: 0, end: 80, excerpt: 'Introductory paragraph before the direct answer text' },
    { sourceId: 'qa:direct', sourceGroup: 'qa:direct', start: 500, end: 620, excerpt: 'Breaking a coconut is for self-satisfaction and not for expecting fruit' },
  ];
  const pool = buildBalancedParagraphPool([[...longDoc, ...directQa]], [
    { sourceId: 'blog:long', start: 1500, end: 1580 },
    { sourceId: 'qa:direct', start: 510, end: 600 },
  ], 6);
  assert.equal(pool.length, 6);
  // Both sources appear in the first two slots, each led by its matched passage!
  assert.equal(pool[0].sourceId, 'blog:long');
  assert.equal(pool[0].start, 1500);
  assert.equal(pool[1].sourceId, 'qa:direct');
  assert.equal(pool[1].start, 500);
  assert.deepEqual(pool.map((p) => p.evidenceId), ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
});

test('Straight Swami Knowledge mode, According to Shri Datta Swami opening, Pravritti vs Nivritti mantra, 40-candidate selector budget, and Flash fallback pools are configured', () => {
  const {
    buildConversationalMessages,
    isPravrittiTopic,
    involvesWorldlyProblemOrAspiration,
    ensureSwamiAnswerConventions,
    createStreamOpeningGuard,
    WORLDLY_MANTRA_GUIDANCE,
  } = require('../src/research');
  const { evidenceBudgetForContext } = require('../src/researchHelpers');
  const { FLASH_FALLBACK_ORDER, PLANNER_FALLBACK_ORDER, PLANNER_FLASH_LITE_MODEL } = require('../src/gemini');

  const msgs = buildConversationalMessages({
    question: 'What is Karma Phala Tyaga?',
    context: { messages: [], memory: {} },
    evidence: [{ sourceId: 'qa:1', title: 'Karma Phala Tyaga', excerpt: 'Sacrifice of fruit of work is Karma Phala Tyaga.' }],
    includeWorldlyMantra: false,
  });
  assert.match(msgs[0].content, /According to Shri Datta Swami,/u);
  assert.match(msgs[0].content, /ZERO GENERALIZATIONS & ULTRA-MINIMAL PARAPHRASING/u);
  assert.match(msgs[0].content, /ZERO SYMPATHY OR SCENARIO ACKNOWLEDGMENT/u);
  assert.match(msgs[msgs.length - 1].content, /According to Shri Datta Swami,/u);

  // Pravritti (worldly life / personal problems / peace of mind / suffering) vs Nivritti (pure study of God)
  assert.equal(isPravrittiTopic('I have broken 100 coconut for God but no good happened in life why is this?'), true);
  assert.equal(isPravrittiTopic('I am facing severe financial problems and stress in my family'), true);
  assert.equal(isPravrittiTopic('How can I get peace of mind when suffering at work?'), true);
  assert.equal(involvesWorldlyProblemOrAspiration('My wife and I fight daily over family duties'), true);
  assert.equal(isPravrittiTopic('Explain the difference between Advaita and Dvaita philosophy'), false);
  assert.equal(isPravrittiTopic('What is the real nature of Parabrahman and Human Incarnation?'), false);

  // Deterministic opening + legacy/empathy stripping + jargon scrubbing + Pravritti mantra guardrail
  const cleaned = ensureSwamiAnswerConventions(
    'It is understandable to feel hurt. As per Shri Datta Swami, the provided passages state that devotion must be without expectation [1].',
    { includeMantra: true },
  );
  assert.match(cleaned, /^According to Shri Datta Swami,/u);
  assert.doesNotMatch(cleaned, /understandable to feel hurt/iu);
  assert.doesNotMatch(cleaned, /provided passages/iu);
  assert.ok(cleaned.includes(WORLDLY_MANTRA_GUIDANCE));

  // Stream-safe opening guard normalizes BEFORE emitting first delta (no UI reset flash)
  const emitted = [];
  const guard = createStreamOpeningGuard((_type, payload) => emitted.push(payload));
  guard.onDelta('As per Shri Datta Swami, devotion means pure love ');
  guard.onDelta('without expectation [1].');
  const full = guard.finish();
  assert.match(emitted[0].delta, /^According to Shri Datta Swami, devotion/u);
  assert.equal(full, 'According to Shri Datta Swami, devotion means pure love without expectation [1].');

  const budget = evidenceBudgetForContext(32768);
  assert.equal(budget.selectorCandidates, 40);
  assert.equal(budget.conversationalSources, 10);
  assert.equal(budget.maxExcerptChars, 2800);

  assert.equal(FLASH_FALLBACK_ORDER[0], 'gemini-4-helium');
  assert.equal(FLASH_FALLBACK_ORDER[1], 'gemini-3-flash-preview');
  assert.equal(FLASH_FALLBACK_ORDER.length, 15);
  assert.ok(FLASH_FALLBACK_ORDER.indexOf('gemini-3.5-flash') < FLASH_FALLBACK_ORDER.indexOf('gemini-3.5-flash-lite'),
    'Primary Flash failover should try full Flash models before downgrading to Lite');
  assert.ok(FLASH_FALLBACK_ORDER.indexOf('gemini-3.1-flash-lite') < FLASH_FALLBACK_ORDER.indexOf('gemma-4-31b-it'),
    'Gemma 4 open-weights models serve as Tier-3 reserve after Gemini Flash and Flash-Lite');
  assert.equal(PLANNER_FALLBACK_ORDER[0], 'gemini-3.1-flash-lite');
  assert.equal(PLANNER_FALLBACK_ORDER.length, 15);
  assert.equal(PLANNER_FLASH_LITE_MODEL, 'gemini-3.1-flash-lite');

  const { balanceCandidatesAcrossProbes } = require('../src/research');
  const balanced = balanceCandidatesAcrossProbes([
    { sourceId: 's1', probes: [{ index: 0, rank: 1 }] },
    { sourceId: 's2', probes: [{ index: 0, rank: 2 }] },
    { sourceId: 's3', probes: [{ index: 0, rank: 3 }] },
    { sourceId: 's4', probes: [{ index: 0, rank: 4 }] },
    { sourceId: 'g1', probes: [{ index: 1, rank: 1 }] },
    { sourceId: 'g2', probes: [{ index: 1, rank: 2 }] },
  ], 2, 4);
  const top4 = balanced.slice(0, 4).map((x) => x.sourceId);
  assert.ok(top4.includes('s1') && top4.includes('g1') && top4.includes('s2') && top4.includes('g2'));
});

test('usp-ask locks website turns to single Straight Swami Knowledge mode regardless of client mode param', async () => {
  const token = 'b'.repeat(40);
  const receivedSettings = [];
  const fakeEngine = {
    async run({ settings, emit }) {
      receivedSettings.push(settings);
      emit('delta', { delta: 'According to Shri Datta Swami, truth is one [1].', content: 'According to Shri Datta Swami, truth is one [1].' });
      return {
        answer: 'According to Shri Datta Swami, truth is one [1].',
        sources: [{ sourceId: 'qa:1', citationNumber: 1, cited: true, title: 'Truth' }],
        memory: {},
        stats: { answerMode: 'straight-swami-knowledge' },
      };
    },
  };
  const { app } = createAskServiceApp({
    token,
    geminiApiKey: 'test-key',
    embedder: { name: 'mock', verifyInline: true, async embed() { return { embeddings: [] }; } },
    corpus: { async inspect() { return { contract: {} }; }, async configure() {} },
    engine: fakeEngine,
  });
  const srv = await startServer(app);
  try {
    for (const mode of ['explain', 'exact', 'creative', undefined]) {
      const r = await fetch(`${srv.baseUrl}/turn`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ turnId: `t-${mode}`, question: 'What is truth?', ...(mode ? { mode } : {}) }),
      });
      assert.equal(r.status, 200);
      await r.text();
    }
    assert.equal(receivedSettings.length, 4);
    for (const s of receivedSettings) {
      assert.equal(s.profile, 'website');
      assert.equal(s.answerStyle, 'strict_swami');
      assert.equal(s.responseTemperature, 0.1);
    }
  } finally {
    await srv.close();
  }
});

test('usp-ask strips accidental user PII before turnEngine, embeddings, and outbound Gemini API calls', async () => {
  const token = 'c'.repeat(40);
  const embeddedTexts = [];
  const geminiBodies = [];

  const mockGeminiServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    geminiBodies.push({ url: req.url, body: rawBody });

    if (req.url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const payload = {
        candidates: [{
          content: { parts: [{ text: 'According to Shri Datta Swami, peace of mind comes from surrendering worldly anxiety to God [1].' }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25 },
      };
      res.end(`data: ${JSON.stringify(payload)}\n\n`);
      return;
    }

    // Planner JSON response
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              turn_kind: 'corpus_guidance',
              knowledge_domain: 'pravritti',
              needs_retrieval: true,
              standalone_question: 'How to achieve peace of mind during work stress?',
              chat_title: 'Peace of Mind at Work',
              probes: ['peace of mind stress worldly problems'],
              user_situation: 'Work stress and seeking peace of mind',
              preferences: [],
            }),
          }],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 40 },
    }));
  });
  await new Promise((r) => mockGeminiServer.listen(0, '127.0.0.1', r));
  const geminiPort = mockGeminiServer.address().port;

  const contract = {
    retrievalSchemaVersion: 'answer-unit-v9',
    embeddingFormatVersion: 'generic-answer-v5',
    embeddingModel: 'bge-m3',
    embeddingModelDigest: 'sha256:pii-test',
    embeddingDimension: 3,
    recordCount: 100,
    lastSyncedAt: '2027-01-02T00:00:00.000Z',
  };
  const fakeCorpus = {
    liveOnly: true,
    async inspect() { return { contract }; },
    async currentContract() { return contract; },
    async configure() {},
    async searchProbe() {
      return [{
        sourceId: 'qa:101',
        passageIndex: 0,
        answerUnitId: 'au:101',
        title: 'How to get peace of mind?',
        excerpt: 'Peace of mind comes when you surrender worldly anxiety to God.',
        start: 0,
        end: 62,
        scores: { denseSimilarity: 0.78, lexical: 0.5 },
        channels: ['dense', 'bm25_passage'],
        metadata: { href: '/qa/peace-of-mind', source_type: 'qa' },
      }];
    },
    fuseProbeResults(probeRows) {
      return probeRows.flatMap((entry) => entry.rows || []);
    },
    async filterLiveCandidates(items) { return items; },
    async expandDistinctSources(items) { return items; },
    async validateEvidence() {},
  };
  const fakeEmbedder = {
    name: 'mock-http',
    verifyInline: true,
    async embed({ texts }) {
      embeddedTexts.push(...texts);
      return {
        model: 'bge-m3',
        digest: 'sha256:pii-test',
        embeddings: texts.map(() => [0.1, 0.2, 0.3]),
      };
    },
  };

  const engine = new ResearchEngine({
    corpus: fakeCorpus,
    embedder: fakeEmbedder,
    profile: 'website',
  });
  // Point Gemini calls inside this test to the local mock Gemini server
  const origRun = engine.run.bind(engine);
  engine.run = (args) => origRun({
    ...args,
    settings: { ...args.settings, geminiBaseUrl: `http://127.0.0.1:${geminiPort}` },
  });

  const { app } = createAskServiceApp({
    token,
    geminiApiKey: 'AIzaSyFakeTestKeyForUnitTest123456',
    embedder: fakeEmbedder,
    corpus: fakeCorpus,
    engine,
  });
  const srv = await startServer(app);
  try {
    const r = await fetch(`${srv.baseUrl}/turn`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        turnId: 'pii-e2e-1',
        question: 'My email is secretdevotee@example.com, mobile +91 98765 43210, password is MySecret99. I have work stress and want peace of mind.',
        context: {
          messages: [{ role: 'user', content: 'My PAN is ABCDE1234F and Aadhaar 2345 6789 0123.' }],
          memory: { userSituation: 'Contact secretdevotee@example.com' },
        },
      }),
    });
    assert.equal(r.status, 200);
    const lines = (await r.text()).trim().split('\n').map((l) => JSON.parse(l));
    const errorEv = lines.find((e) => e.type === 'error');
    assert.equal(errorEv, undefined, `Unexpected error event: ${JSON.stringify(errorEv)}`);
    const answerEv = lines.find((e) => e.type === 'answer');
    const doneEv = lines.find((e) => e.type === 'done');

    assert.ok(answerEv && answerEv.answer.startsWith('According to Shri Datta Swami, '));
    assert.ok(answerEv.answer.includes('Shri Aanjaneya Shri Subrahmanya'));
    assert.ok(doneEv?.stats?.piiRedacted >= 6, `Expected >= 6 redacted items, got ${doneEv?.stats?.piiRedacted}`);
    assert.deepEqual(doneEv.stats.piiTypes, ['email', 'id', 'phone', 'secret']);

    // Verify ZERO raw PII ever reached the embedder or outbound Gemini payloads!
    const allOutbound = `${embeddedTexts.join('\n')}\n${geminiBodies.map((b) => b.body).join('\n')}`;
    assert.ok(geminiBodies.length >= 2, 'Expected planner + synthesizer Gemini calls');
    for (const leaked of ['secretdevotee@example.com', '98765', '43210', 'MySecret99', 'ABCDE1234F', '2345 6789 0123']) {
      assert.equal(allOutbound.includes(leaked), false, `Raw PII leaked to outbound API/embedder: ${leaked}`);
    }
    assert.ok(allOutbound.includes('[REDACTED_EMAIL]'));
    assert.ok(allOutbound.includes('[REDACTED_PHONE]'));
    assert.ok(allOutbound.includes('[REDACTED_SECRET]'));
  } finally {
    await srv.close();
    await new Promise((r) => mockGeminiServer.close(r));
  }
});
