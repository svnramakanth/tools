const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { requireToolDep } = require('../requireToolDep');
const { registerSemanticQaRoutes } = require('../src/registerRoutes');
const { EMBEDDINGGEMMA_FORMAT, RETRIEVAL_SCHEMA_VERSION } = require('../src/core');
const { applyLocalApiAuth } = require('../../src/localAuth');

const express = requireToolDep('express');

function asPassage(row) {
  return {
    passageIndex: 0,
    passageText: row.answer,
    passageStart: 0,
    passageEnd: row.answer.length,
    ...row,
  };
}

async function withServer(callback, overrides = {}) {
  const app = express();
  if (overrides.authToken) {
    const savedToken = process.env.TOOLS_AUTH_TOKEN;
    try {
      process.env.TOOLS_AUTH_TOKEN = overrides.authToken;
      applyLocalApiAuth(app);
    } finally {
      if (savedToken === undefined) delete process.env.TOOLS_AUTH_TOKEN;
      else process.env.TOOLS_AUTH_TOKEN = savedToken;
    }
  }
  const database = {
    testPostgresConnection: async () => ({ database: 'qa', user: 'reader' }),
    discoverSourceCatalog: async () => [],
    testIndexConnection: async () => ({ database: 'index', user: 'writer', vectorVersion: null }),
    getIndexStatus: async () => ({ initialized: false, corpus: null, recordCount: 0, recentRuns: [] }),
    validateMapping: () => {},
    ...(overrides.database || {}),
  };
  const ollama = {
    testOllama: async () => ({ ok: true, model: 'embeddinggemma', dimension: 3 }),
    testChatModel: async () => ({ ok: true, model: 'gemma3:4b' }),
    requireThinkingModel: async () => ({ ok: true, model: 'qwen3:14b-q8_0', capabilities: ['thinking'] }),
    embedTexts: async () => [[0.1, 0.2, 0.3]],
    generateGroundedAnswer: async ({ evidence }) => ({ answer: evidence[0].text, evidenceNumbers: [1] }),
    ...(overrides.ollama || {}),
  };
  const syncManager = { start: () => ({ id: 'job' }), get: () => null, cancel: () => null, subscribe: () => false, unsubscribe: () => {} };
  registerSemanticQaRoutes(app, { basePath: '/api', deps: {
    database,
    ollama,
    syncManager,
    publicIndexUrl: overrides.publicIndexUrl || '',
    ...(overrides.deepSummaryManager ? { deepSummaryManager: overrides.deepSummaryManager } : {}),
    ...(overrides.distanceSearch ? { distanceSearch: overrides.distanceSearch } : {}),
  } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('health and source connection endpoints expose the expected contract', async () => withServer(async (baseUrl) => {
  const health = await fetch(`${baseUrl}/api/health`).then((response) => response.json());
  assert.deepEqual(health, { ok: true, tool: 'semantic-qa' });
  const response = await fetch(`${baseUrl}/api/source/test`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ connection: { host: 'db', user: 'reader', database: 'qa' } }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).connection.database, 'qa');
}));

test('an index run link can load a completed run from database history', async () => {
  const run = { id: 'sync_saved', mode: 'rebuild', status: 'completed', processed: 45, changed: 45, total: 45 };
  await withServer(async (baseUrl) => {
    const request = (id) => fetch(`${baseUrl}/api/index/runs/${id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indexConnection: { host: 'db', user: 'reader', database: 'index' } }),
    });
    const response = await request(run.id);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).run, run);
    assert.equal((await request('missing')).status, 404);
  }, { database: { getIndexRun: async (_connection, id) => id === run.id ? run : null } });
});

test('Ollama hardware endpoint reports detected devices and actual model allocation', async () => withServer(async (baseUrl) => {
  const response = await fetch(`${baseUrl}/api/ollama/hardware`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'gemma3:4b' }),
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.hardware.gpuAvailable, true);
  assert.equal(payload.hardware.runtime.processor, '100% GPU');
}, {
  ollama: {
    getOllamaHardware: async () => ({ gpuAvailable: true, runtime: { processor: '100% GPU' }, host: { accelerators: [{ name: 'Test GPU' }] } }),
  },
}));

test('search uses the corpus embedding format and ranks indexed answer passages', async () => {
  let embeddedText;
  let lexicalQuery;
  let candidateLimit;
  let discoveryQuestion;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'Who is Datta Swami?', topK: 2, threshold: 0.5,
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.retrieval, 'passage-hybrid');
    assert.equal(payload.matches[0].sourceId, 'who:001');
    assert.equal(payload.matches.length, 2);
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true, recordCount: 3,
        corpus: {
          embeddingModel: 'embeddinggemma',
          embeddingModelDigest: 'model-digest',
          embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT,
          retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchPassageIndex: async (_connection, _vector, query, limit, originalQuestion) => {
        lexicalQuery = query;
        candidateLimit = limit;
        discoveryQuestion = originalQuestion;
        return {
          hybrid: true,
          rows: [
            { sourceId: 'where', question: 'Where can I meet Datta Swami?', answer: 'Call this phone number.', similarity: 0.71, lexicalScore: 0.2, sourceGroup: 'where', metadata: { chunk_index: 1, chunk_count: 1 } },
            { sourceId: 'who:009', question: 'WHO IS SWAMI?', answer: 'A devotee founded the Mission.', similarity: 0.40, lexicalScore: 0.2, sourceGroup: 'who', metadata: { chunk_index: 9, chunk_count: 9 } },
            { sourceId: 'who:001', question: 'WHO IS SWAMI?', answer: 'Datta Swami is a spiritual teacher.', similarity: 0.82, lexicalScore: 0.2, sourceGroup: 'who', metadata: { chunk_index: 1, chunk_count: 9 } },
          ].map(asPassage),
        };
      },
    },
    ollama: {
      embedTexts: async ({ texts }) => { [embeddedText] = texts; return [[0.1, 0.2, 0.3]]; },
    },
  });
  assert.equal(embeddedText, 'task: question answering | query: Who is Datta Swami?');
  assert.ok(lexicalQuery.includes('datta') && lexicalQuery.includes('swami') && lexicalQuery.includes('dattatreya'));
  assert.equal(candidateLimit, 200);
  assert.equal(discoveryQuestion, 'Who is Datta Swami?');
});

test('search preserves exact structured Q&A precedence while hiding internal ranking signals', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'Why is "karma fruit" emphasized?', topK: 2, threshold: 0.5,
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.matches[0].sourceId, 'paired-qa');
    assert.equal(payload.acceptedMatch.sourceId, 'paired-qa');
    assert.equal('rankingSignals' in payload.matches[0], false);
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true, recordCount: 2,
        corpus: {
          embeddingModel: 'embeddinggemma', embeddingModelDigest: 'model-digest',
          embeddingDimension: 3, embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT,
          retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchPassageIndex: async () => ({
        hybrid: true,
        rows: [
          asPassage({
            sourceId: 'neighbor', question: 'Nearby discourse',
            answer: 'This passage repeats the exact karma fruit phrase.', similarity: 0.91,
            sourceGroup: 'neighbor', metadata: { source_type: 'discourse' },
          }),
          asPassage({
            sourceId: 'paired-qa', question: 'Why is "karma fruit" emphasized?',
            answer: 'Swami gives the complete explanation without repeating that wording.', similarity: 0.73,
            discoverySimilarity: 0.95, discoveryExact: true, answerUnitId: 'paired', discoveryAnswerUnitId: 'paired',
            sourceGroup: 'paired-qa', metadata: { source_type: 'qa' },
          }),
        ],
      }),
    },
  });
});

test('search refuses to mix query embeddings with an outdated index format', async () => {
  let embeddingCalls = 0;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'Who is Datta Swami?',
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 409);
    assert.equal(payload.requiresRebuild, true);
    assert.match(payload.error, /full rebuild/i);
    assert.equal(embeddingCalls, 0);
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true,
        recordCount: 3,
        corpus: {
          embeddingModel: 'embeddinggemma',
          embeddingDimension: 3,
          embeddingFormatVersion: 'embeddinggemma-asymmetric-v2',
          retrievalSchemaVersion: 'hybrid-v2',
        },
      }),
    },
    ollama: {
      embedTexts: async () => { embeddingCalls += 1; return [[0.1, 0.2, 0.3]]; },
    },
  });
});

test('search refuses an Ollama model digest that differs from the indexed model', async () => {
  let embeddingCalls = 0;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'Who is Datta Swami?',
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 409);
    assert.equal(payload.requiresRebuild, true);
    assert.match(payload.error, /model.*full rebuild/i);
    assert.equal(embeddingCalls, 0);
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true,
        recordCount: 3,
        corpus: {
          embeddingModel: 'embeddinggemma',
          embeddingModelDigest: 'indexed-digest',
          embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT,
          retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
    },
    ollama: {
      getModelIdentity: async () => ({ digest: 'different-digest' }),
      embedTexts: async () => { embeddingCalls += 1; return [[0.1, 0.2, 0.3]]; },
    },
  });
});

test('diagnostics reports each external dependency independently', async () => withServer(async (baseUrl) => {
  const response = await fetch(`${baseUrl}/api/diagnostics`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'embeddinggemma',
      sourceConnection: { host: 'db', user: 'reader', database: 'qa' },
      indexConnection: { host: 'db', user: 'writer', database: 'index' },
    }),
  });
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.checks.api.status, 'ready');
  assert.equal(payload.checks.ollama.status, 'ready');
  assert.equal(payload.checks.summaryModel.status, 'ready');
  assert.equal(payload.checks.sourceDatabase.details.database, 'qa');
  assert.equal(payload.checks.indexDatabase.details.database, 'index');
}));

test('search validation rejects empty questions and empty indexes use exact no-match wording', async () => withServer(async (baseUrl) => {
  const invalid = await fetch(`${baseUrl}/api/search`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ indexConnection: { host: 'db', user: 'writer', database: 'index' }, question: '' }),
  });
  assert.equal(invalid.status, 400);

  const empty = await fetch(`${baseUrl}/api/search`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ indexConnection: { host: 'db', user: 'writer', database: 'index' }, question: 'Anything?' }),
  });
  const payload = await empty.json();
  assert.equal(payload.strongMatch, false);
  assert.equal(payload.message, 'I could not find a clear answer in the existing data.');
  assert.deepEqual(payload.matches, []);
}));

test('grounded summary synthesizes only from independently relevant answer passages', async () => {
  let searchLimit;
  const embeddedInputs = [];
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'How can I serve without seeking recognition?',
        topK: 1,
        threshold: 0.49,
        summary: { enabled: true, maxRecords: 15, maxLines: 3 },
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.strongMatch, true);
    assert.equal(payload.matches.length, 1);
    assert.equal(payload.summary.status, 'ready');
    assert.deepEqual(payload.relevantMatches.map((match) => match.sourceId), ['relevant-a', 'relevant-b']);
    assert.deepEqual(new Set(payload.summary.evidence.map((item) => item.sourceId)), new Set(['relevant-a', 'relevant-b']));
    assert.ok(payload.summary.evidence.every((item) => (
      ['Useful service is done without expecting a personal reward.', 'Sincere service focuses on helping rather than receiving recognition.'].includes(item.text)
    )));
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true,
        recordCount: 3,
        corpus: {
          embeddingModel: 'embeddinggemma',
          embeddingModelDigest: 'model-digest',
          embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT,
          retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchPassageIndex: async (_connection, _vector, _query, limit) => {
        searchLimit = limit;
        return {
          hybrid: true,
          rows: [
            {
              sourceId: 'relevant-a',
              question: 'How can I serve without seeking recognition?',
              answer: 'Useful service is done without expecting a personal reward.',
              similarity: 0.82,
              lexicalScore: 0.2,
              metadata: { source_type: 'qa' },
            },
            {
              sourceId: 'relevant-b',
              question: 'How should sincere service be performed?',
              answer: 'Sincere service focuses on helping rather than receiving recognition.',
              similarity: 0.76,
              lexicalScore: 0.2,
              metadata: { source_type: 'qa' },
            },
            {
              sourceId: 'weak',
              question: 'An unrelated record',
              answer: 'This below-threshold answer must never be summary evidence.',
              similarity: 0.10,
              lexicalScore: 0,
              metadata: {},
            },
          ].map(asPassage),
        };
      },
    },
    ollama: {
      embedTexts: async ({ texts }) => { embeddedInputs.push(...texts); return [[1, 0, 0]]; },
      generateGroundedAnswer: async ({ evidence }) => ({
        answer: 'Serve usefully without seeking reward or recognition.',
        evidenceNumbers: evidence.map((_, index) => index + 1),
      }),
    },
  });
  assert.equal(searchLimit, 720);
  assert.equal(embeddedInputs.length, 1);
});

test('verbatim selection does not depend on a summary generation model', async () => {
  let embeddingCalls = 0;
  let generationCalls = 0;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'What is the supported answer?',
        threshold: 0.49,
        summary: { enabled: true },
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.strongMatch, true);
    assert.equal(payload.acceptedMatch.sourceId, 'accepted');
    assert.equal(payload.summary.status, 'ready');
    assert.equal(payload.summary.mode, 'verbatim-selection');
    assert.equal(payload.summary.text, 'This stored answer remains visible if summary embedding fails.');
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true,
        recordCount: 1,
        corpus: {
          embeddingModel: 'embeddinggemma',
          embeddingModelDigest: 'model-digest',
          embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT,
          retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchPassageIndex: async () => ({
        hybrid: true,
        rows: [{
          sourceId: 'accepted',
          question: 'What is the supported answer?',
          answer: 'This stored answer remains visible if summary embedding fails.',
          similarity: 0.82,
          lexicalScore: 0.2,
          metadata: { source_type: 'qa' },
        }].map(asPassage),
      }),
    },
    ollama: {
      embedTexts: async () => {
        embeddingCalls += 1;
        return [[1, 0, 0]];
      },
      generateGroundedAnswer: async () => { generationCalls += 1; throw new Error('summary model unavailable'); },
    },
  });
  assert.equal(embeddingCalls, 1);
  assert.equal(generationCalls, 0);
});

test('fast verbatim mode labels a semantic neighbor as related without composing an answer', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'Does an oil lamp provide light?', threshold: 0.49,
        summary: { enabled: true },
      }),
    });
    const payload = await response.json();
    assert.equal(payload.strongMatch, true);
    assert.equal(payload.acceptedMatch.sourceId, 'lamp');
    assert.equal(payload.matches.length, 1);
    assert.deepEqual(payload.relevantMatches.map((item) => item.sourceId), ['lamp']);
    assert.equal(payload.summary.answerStatus, 'related_teachings');
    assert.equal(payload.summary.text, 'Oil lamps provide light.');
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true,
        recordCount: 1,
        corpus: {
          embeddingModel: 'embeddinggemma',
          embeddingModelDigest: 'model-digest',
          embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT,
          retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchPassageIndex: async () => ({
        hybrid: true,
        rows: [asPassage({
          sourceId: 'lamp', question: 'Oil lamps',
          answer: 'Oil lamps provide light.', similarity: 0.70,
        })],
      }),
    },
    ollama: {
      embedTexts: async () => [[1, 0, 0]],
      generateGroundedAnswer: async () => ({ answerable: false, answer: '', evidenceNumbers: [] }),
    },
  });
});

test('weak searches never perform summary generation', async () => {
  let embeddingCalls = 0;
  let generationCalls = 0;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'Unanswerable question',
        threshold: 0.49,
        summary: { enabled: true },
      }),
    });
    const payload = await response.json();
    assert.equal(payload.strongMatch, false);
    assert.equal(payload.summary.status, 'not_available');
    assert.equal(payload.summary.reason, 'no_relevant_records');
    assert.deepEqual(payload.relevantMatches, []);
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true,
        recordCount: 1,
        corpus: {
          embeddingModel: 'embeddinggemma',
          embeddingModelDigest: 'model-digest',
          embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT,
          retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchPassageIndex: async () => ({
        hybrid: true,
        rows: [{
          sourceId: 'weak',
          question: 'Different topic',
          answer: 'A completely different answer.',
          similarity: 0.10,
          lexicalScore: 0,
          metadata: {},
        }].map(asPassage),
      }),
    },
    ollama: {
      embedTexts: async () => {
        embeddingCalls += 1;
        return [[1, 0, 0]];
      },
      generateGroundedAnswer: async () => { generationCalls += 1; return { answer: 'wrong', evidenceNumbers: [1] }; },
    },
  });
  assert.equal(embeddingCalls, 1);
  assert.equal(generationCalls, 0);
});

test('conventional Search uses text RRF without calling the embedding model', async () => {
  let embeddingCalls = 0;
  let textQuery;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'light is in me', searchMode: 'search', topK: 5,
        summary: { enabled: false, mode: 'off' },
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.searchMode, 'search');
    assert.equal(payload.retrieval, 'text-rrf');
    assert.equal(payload.matches[0].sourceId, 'discourse:810:005');
    assert.equal(payload.matches[0].matchedPassages[0].matchChannels.includes('exact passage'), true);
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true, recordCount: 1,
        corpus: {
          embeddingModel: 'embeddinggemma', embeddingModelDigest: 'model-digest', embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT, retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchTextIndex: async (_connection, query) => {
        textQuery = query;
        return { hybrid: true, rows: [{
          sourceId: 'discourse:810:005', sourceGroup: 'discourse:810', sourceOrder: 5,
          question: 'The three statements of Jesus', answer: 'The Light is in Me means qualified monism.',
          metadata: { source_type: 'discourse', chunk_count: 5 }, passageIndex: 0,
          passageText: 'The Light is in Me means qualified monism.', passageStart: 0, passageEnd: 43,
          searchScore: 0.72, lexicalScore: 0.4, trigramSimilarity: 0.8, matchChannels: ['exact passage', 'full text'],
        }] };
      },
    },
    ollama: { embedTexts: async () => { embeddingCalls += 1; return [[1, 0, 0]]; } },
  });
  assert.equal(textQuery, 'light is in me');
  assert.equal(embeddingCalls, 0);
});

test('document catalog and viewer return a reconstructed highlighted discourse', async () => {
  let listQuery;
  await withServer(async (baseUrl) => {
    const listResponse = await fetch(`${baseUrl}/api/documents/list`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indexConnection: { host: 'db', user: 'writer', database: 'index' }, query: 'what is mula maya?', page: 1, pageSize: 50 }),
    });
    const list = await listResponse.json();
    assert.equal(list.documents[0].sourceGroup, 'discourse:810');
    assert.equal(list.documents[0].answerPreview, 'The Light is in Me means qualified monism.');
    assert.equal(list.documents[0].matchKind, 'Exact answer match');
    assert.equal(listQuery, 'what is mula maya?');

    const documentResponse = await fetch(`${baseUrl}/api/documents/get`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' }, reference: 'discourse:810:002',
        highlights: [{ sourceId: 'discourse:810:002', start: 0, end: 18, label: 'Evidence' }],
      }),
    });
    const payload = await documentResponse.json();
    assert.equal(documentResponse.status, 200);
    assert.equal(payload.document.sourceGroup, 'discourse:810');
    assert.equal(payload.document.text, 'First chunk.\n\nThe Light is in Me means qualified monism.');
    assert.equal(payload.document.text.slice(payload.document.highlights[0].start, payload.document.highlights[0].end), 'The Light is in Me');
  }, {
    database: {
      listDocuments: async (_connection, data) => {
        listQuery = data.query;
        return {
          page: 1, pageSize: 50, total: 1,
          documents: [{
            sourceGroup: 'discourse:810', title: 'Jesus', chunkCount: 2,
            answerPreview: 'The Light is in Me means qualified monism.', matchKind: 'Exact answer match',
          }],
        };
      },
      getDocumentRecords: async () => [
        { sourceId: 'discourse:810:001', sourceGroup: 'discourse:810', sourceOrder: 1, question: 'Jesus', answer: 'First chunk.', metadata: { source_type: 'discourse' } },
        { sourceId: 'discourse:810:002', sourceGroup: 'discourse:810', sourceOrder: 2, question: 'Jesus', answer: 'The Light is in Me means qualified monism.', metadata: { source_type: 'discourse' } },
      ],
    },
  });
});

test('Deep Search starts an asynchronous role-aware job with bounded retrieval coverage', async () => {
  const started = [];
  let initialCalls = 0;
  let initialArguments = [];
  const deepSummaryManager = {
    start: (config) => { started.push(config); return { id: 'deep-1', status: 'queued', phase: 'queued', processed: 0, total: 0, percent: 0 }; },
    get: () => ({ id: 'deep-1', status: 'running' }), cancel: () => ({ id: 'deep-1', status: 'running' }),
    subscribe: () => true, unsubscribe: () => {},
  };
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' }, question: 'What does the phrase mean?',
        searchMode: 'semantic', threshold: 0.49, sourceType: 'qa',
        summary: { enabled: false, mode: 'deep', deepModel: 'qwen3:14b-q8_0', deepMaxRecords: 37, hardwarePreference: 'gpu' },
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.deepSummaryJob.id, 'deep-1');
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true, recordCount: 1, passageCount: 19777,
        corpus: {
          embeddingModel: 'embeddinggemma', embeddingModelDigest: 'model-digest', embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT, retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        },
      }),
      searchAllPassageIndex: async (...args) => {
        initialCalls += 1;
        initialArguments = args;
        return { hybrid: true, candidatePassageKeys: [JSON.stringify(['meaning', 0])], rows: [asPassage({
          sourceId: 'meaning', question: 'Meaning', answer: 'The passage explains the phrase.', similarity: 0.8, metadata: {},
        })] };
      },
      searchPassageIndex: async (...args) => {
        assert.equal(args[5], 'qa');
        return { rows: [
          asPassage({ sourceId: 'meaning', question: 'Meaning', answer: 'The passage explains the phrase.', similarity: 0.8 }),
          asPassage({ sourceId: 'qa:extra', question: 'Extra', answer: 'A new passage.', similarity: 0.8 }),
          asPassage({ sourceId: 'discourse:wrong', question: 'Another type', answer: 'Out of scope.', similarity: 0.95 }),
        ] };
      },
    },
    deepSummaryManager,
  });
  assert.equal(started.length, 1);
  assert.equal(initialCalls, 1);
  assert.equal(started[0].matches[0].sourceId, 'meaning');
  assert.deepEqual(started[0].retrievalCoverage, {
    exhaustive: false, scannedPassages: 1, totalPassages: 19777, initialCandidateCount: 1, retainedCandidateCount: 1,
  });
  const [probes] = await started[0].retrieveProbes(['Follow-up probe']);
  assert.deepEqual(new Set(probes.map((row) => row.sourceId)), new Set(['meaning', 'qa:extra']));
  assert.equal(started[0].retrievalCoverage.scannedPassages, 2);
  assert.equal(started[0].model, 'qwen3:14b-q8_0');
  assert.equal(started[0].parallelRequests, 1);
  assert.equal(started[0].requestTimeoutMs, 600000);
  assert.equal(started[0].maxRecords, 37);
  assert.equal(initialArguments[4], 111);
  assert.equal(initialArguments[6], 'qa');
  assert.equal(started[0].hardwarePreference, 'gpu');
});

test('v4 remains available only for ordinary search during the role-aware rebuild', async () => {
  await withServer(async (baseUrl) => {
    const ordinary = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' }, question: 'Question',
        searchMode: 'search', summary: { enabled: false, mode: 'off' },
      }),
    });
    assert.equal(ordinary.status, 200);
    const roleAware = await fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' }, question: 'Question',
        searchMode: 'search', summary: { enabled: true, mode: 'standard' },
      }),
    });
    assert.equal(roleAware.status, 409);
    assert.match((await roleAware.json()).error, /Ordinary v4 search remains available/iu);
  }, {
    database: {
      getIndexStatus: async () => ({
        initialized: true, recordCount: 1,
        corpus: {
          embeddingModel: 'embeddinggemma', embeddingModelDigest: 'model-digest', embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT, retrievalSchemaVersion: 'passage-v4',
        },
      }),
      searchTextIndex: async () => ({ rows: [asPassage({ sourceId: 'v4:1', question: 'Question', answer: 'Legacy exact text.' })] }),
    },
  });
});


test('distance search route delegates cleanly to distance engine and honors topK', async () => {
  let calledQuery;
  let calledLimit;
  let calledSourceType;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'meaning of gayatri mantra',
        searchMode: 'distance',
        topK: 15,
        sourceType: 'discourse',
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.searchMode, 'distance');
    assert.equal(payload.matches.length, 1);
    assert.equal(payload.matches[0].title, 'Meaning of the Gayatri Mantra');
  }, {
    distanceSearch: {
      searchDistanceCorpus: async (_pool, { query, limit, sourceType }) => {
        calledQuery = query;
        calledLimit = limit;
        calledSourceType = sourceType;
        return {
          query,
          totalFound: 1,
          executionTimeMs: 42,
          matches: [{
            sourceId: 'discourse:388',
            title: 'Meaning of the Gayatri Mantra',
            score: 95.5,
          }],
        };
      },
    },
  });
  assert.equal(calledQuery, 'meaning of gayatri mantra');
  assert.equal(calledLimit, 15);
  assert.equal(calledSourceType, 'discourse');
});

test('distance search route defaults topK to 35 when omitted by direct API callers', async () => {
  let calledLimit;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        indexConnection: { host: 'db', user: 'writer', database: 'index' },
        question: 'meaning of gayatri mantra',
        searchMode: 'distance',
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.searchMode, 'distance');
  }, {
    distanceSearch: {
      searchDistanceCorpus: async (_pool, { limit }) => {
        calledLimit = limit;
        return {
          query: 'meaning of gayatri mantra',
          totalFound: 0,
          executionTimeMs: 10,
          matches: [],
        };
      },
    },
  });
  assert.equal(calledLimit, 35, 'Omitted topK must default to 35 for distance search');
});

test('distance search reuses results only for the same corpus revision and scope', async () => {
  const pool = {};
  let revision = 1;
  let searches = 0;
  await withServer(async (baseUrl) => {
    const search = async (sourceType = 'all') => fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indexConnection: { host: 'db', user: 'reader', database: 'index' },
        question: 'Gayatri mantra', searchMode: 'distance', sourceType }),
    }).then(response => response.json());
    assert.equal((await search()).matches[0].title, 'revision 1');
    assert.equal((await search()).matches[0].title, 'revision 1');
    assert.equal(searches, 1);
    await search('qa');
    assert.equal(searches, 2);
    revision++;
    assert.equal((await search()).matches[0].title, 'revision 2');
    assert.equal(searches, 3);
  }, {
    database: {
      withDistancePool: async (_connection, search) => search(pool),
      getCorpus: async () => ({ updatedAt: new Date(revision), recordCount: 1, retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION }),
    },
    distanceSearch: {
      searchDistanceCorpus: async () => {
        searches++;
        return { matches: [{ sourceId: 'qa:1', title: `revision ${revision}` }] };
      },
    },
  });
});

test('semantic search reuses an identical response after checking corpus revision and model identity', async () => {
  let revision = 1;
  let embeddings = 0;
  let digest = 'model-digest';
  await withServer(async (baseUrl) => {
    const search = (scope = 'all') => fetch(`${baseUrl}/api/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indexConnection: { host: 'db', user: 'reader', database: 'index' },
        question: 'What is devotion?', searchMode: 'semantic', sourceType: scope }),
    });
    const first = await (await search()).json();
    assert.deepEqual(await (await search()).json(), first);
    assert.equal(embeddings, 1);
    await search('qa');
    assert.equal(embeddings, 2);
    revision++;
    assert.equal((await search()).status, 200);
    assert.equal(embeddings, 3);
    digest = 'replaced-digest';
    assert.equal((await search()).status, 409);
    assert.equal(embeddings, 3);
  }, {
    database: {
      getSearchIndexStatus: async () => ({ initialized: true, recordCount: 1, corpus: { updatedAt: new Date(revision),
        embeddingModel: 'embeddinggemma', embeddingModelDigest: 'model-digest', embeddingDimension: 3,
        embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT, retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION } }),
      searchPassageIndex: async () => ({ hybrid: true, rows: [asPassage({ sourceId: 'qa:1', question: 'Devotion',
        answer: 'Devotion is love of God.', similarity: 0.8 })] }),
    },
    ollama: {
      getModelIdentity: async () => ({ digest }),
      embedTexts: async () => { embeddings++; return [[0.1, 0.2, 0.3]]; },
    },
  });
});

test('website Semantic Search gives the accepted answer the visible slot before reference hits', async () => {
  const env = {
    SEMANTIC_QA_LOCAL_INDEX_URL: 'postgresql://reader@127.0.0.1/index',
    SEMANTIC_QA_LOCAL_SOURCE_URL: 'postgresql://reader@127.0.0.1/source',
    SEMANTIC_QA_LOCAL_WEBSITE_SNAPSHOT: '1',
  };
  const before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  let referenceLookups = 0;
  try {
    await withServer(async baseUrl => {
      const search = topK => fetch(`${baseUrl}/api/search`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What is devotion?', searchMode: 'semantic', topK, threshold: 0.49 }),
      }).then(response => response.json());
      const single = await search(1);
      assert.equal(single.matches[0].sourceId, single.acceptedMatch.sourceId);
      assert.equal(referenceLookups, 0);
      const multiple = await search(3);
      assert.equal(multiple.matches[0].sourceId, multiple.acceptedMatch.sourceId);
      assert.deepEqual(multiple.matches.map(row => row.sourceId), ['qa:1', 'community:2']);
      assert.equal(referenceLookups, 1);
    }, {
      database: {
        getSearchIndexStatus: async () => ({ initialized: true, recordCount: 1, corpus: {
          embeddingModel: 'embeddinggemma', embeddingModelDigest: 'model-digest', embeddingDimension: 3,
          embeddingFormatVersion: EMBEDDINGGEMMA_FORMAT, retrievalSchemaVersion: RETRIEVAL_SCHEMA_VERSION,
        } }),
        searchPassageIndex: async () => ({ hybrid: true, rows: [asPassage({ sourceId: 'qa:1', question: 'What is devotion?',
          answer: 'Devotion is love of God.', similarity: 0.8 })] }),
        searchReferenceIndex: async () => {
          referenceLookups++;
          return [{ sourceId: 'qa:1', referenceOnly: true }, { sourceId: 'community:2', exactTitle: true, referenceOnly: true }];
        },
      },
    });
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('public search uses the server index and blocks admin and Deep Search requests', async () => {
  const serverUrl = 'postgresql://reader@localhost/controlled';
  await withServer(async (baseUrl) => {
    const request = (path, body) => fetch(`${baseUrl}/api${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const health = await fetch(`${baseUrl}/api/capabilities`).then((response) => response.json());
    assert.deepEqual(health, { ok: true, serverIndex: true, deepSearchEnabled: false });
    const body = { question: 'What is devotion?', indexConnection: { connectionString: 'postgresql://elsewhere/other' } };
    assert.equal((await request('/search', body)).status, 200);
    assert.equal((await request('/search', { ...body, summary: { mode: 'deep' } })).status, 403);
    assert.equal((await request('/sync', {})).status, 404);
    assert.equal((await request('/source/test', {})).status, 404);
    assert.equal((await request('/index/status', {})).status, 404);
    const status = await fetch(`${baseUrl}/api/index/status`).then((response) => response.json());
    assert.equal(status.ok, true);
    assert.equal(status.ready, false);
    assert.deepEqual(status.run, { status: 'running', processed: 200, total: 6010 });
  }, {
    publicIndexUrl: serverUrl,
    database: {
      getSearchIndexStatus: async (connection) => {
        assert.equal(connection.connectionString, serverUrl);
        return { initialized: false, corpus: null };
      },
      getLatestIndexRun: async (connection) => {
        assert.equal(connection.connectionString, serverUrl);
        return { status: 'running', processed: 200, total: 6010 };
      },
    },
  });
});

test('the API token also protects differently capitalized Express routes', async () => {
  await withServer(async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/API/health`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/API/health`, { headers: { Authorization: 'Bearer fixture-token' } })).status, 200);
  }, { authToken: 'fixture-token' });
});
