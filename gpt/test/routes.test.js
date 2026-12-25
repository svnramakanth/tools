const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { requireToolDep } = require('../requireToolDep');
const { registerGptRoutes, safeError } = require('../src/registerRoutes');

const express = requireToolDep('express');

test('safe errors redact signed model download URLs and explain empty SCRAM passwords', () => {
  const redacted = safeError(new Error('failed https://example.r2.cloudflarestorage.com/blob?X-Amz-Credential=secret&X-Amz-Signature=secret'));
  assert.equal(redacted.includes('X-Amz-Credential'), false);
  assert.match(redacted, /signed download URL removed/);
  const scram = safeError(new Error('SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string'));
  assert.match(scram, /PostgreSQL password is required/u);
});

function fakeDeps() {
  const conversations = new Map();
  let messages = [];
  const store = {
    initialize: async () => ({ database: 'spiritual_gpt', user: 'app', initialized: true }),
    persistSettings: async () => {}, listBenchmarks: async () => [],
    listConversations: async () => [...conversations.values()].map((value) => ({ ...value, messageCount: messages.filter((m) => m.conversationId === value.id).length })),
    createConversation: async (title) => { const value = { id: `c${conversations.size + 1}`, title: title || 'New conversation' }; conversations.set(value.id, value); return value; },
    renameConversation: async (id, title) => { const value = { ...conversations.get(id), title }; conversations.set(id, value); return value; },
    deleteConversation: async (id) => { conversations.delete(id); return { id }; },
    getConversation: async (id) => ({ ...conversations.get(id), memory: {}, messages: messages.filter((m) => m.conversationId === id) }),
    recentContext: async () => ({ memory: {}, messages: [], priorEvidence: [] }),
    beginTurn: async (conversationId, content) => { messages.push({ id: 'u1', conversationId, role: 'user', content }); return { turnId: 't1', userMessageId: 'u1' }; },
    updateTurn: async () => {},
    completeTurn: async ({ conversationId, answer, turnId, evidence }) => { messages.push({ id: 'a1', conversationId, role: 'assistant', content: answer, turnId, sources: evidence }); return { assistantMessageId: 'a1' }; },
    failTurn: async () => {}, latestUserQuestion: async () => 'Question?', turnConversation: async () => 'c1',
    saveBenchmark: async () => ({ id: 'b1' }),
  };
  const corpus = {
    inspect: async () => ({ contract: { retrievalSchemaVersion: 'passage-v4' } }), configure: async () => {},
    getSource: async (sourceId, passageIndex) => ({ sourceId, passageIndex, records: [] }),
  };
  const research = { run: async ({ emit }) => { emit('status', { stage: 'searching', message: 'Searching' }); return {
    answer: 'Grounded answer [1]', memory: {}, objective: { standalone_question: 'Question?' }, probes: [{ text: 'Question?' }], stats: { ok: true },
    sources: [{ key: 's:0', sourceId: 's', sourceGroup: null, passageIndex: 0, start: 0, end: 8, excerpt: 'evidence', title: 'Title', metadata: {}, locator: {}, channels: [], scores: {}, adjudication: {}, citationNumber: 1, cited: true }],
  }; } };
  const setupManager = {
    statusDefaults: () => ({ adminConnection: { host: '127.0.0.1', port: 5433, user: 'local-admin' }, indexRole: 'spiritual_gpt_index_reader', chatRole: 'spiritual_gpt_app' }),
    provisionDatabases: async () => ({ indexRole: 'spiritual_gpt_index_reader', chatRole: 'spiritual_gpt_app', chatDatabase: 'spiritual_gpt' }),
  };
  const ollamaClient = {
    listModels: async () => [{ name: 'embeddinggemma:latest' }],
    pullModel: async ({ model, onProgress }) => { onProgress({ status: 'downloading', completed: 5, total: 10 }); return { status: 'success', model }; },
    runtimeHealth: async () => ({ chatModel: { installed: true }, embeddingModel: { installed: true } }),
    unload: async () => {},
  };
  return { store, corpus, research, setupManager, ollamaClient };
}

async function withServer(callback) {
  const app = express();
  registerGptRoutes(app, { basePath: '/api', deps: { ...fakeDeps(), settings: {
    chatModel: 'qwen3:14b-q4_K_M', embeddingModel: 'embeddinggemma', ollamaBaseUrl: 'http://127.0.0.1:11434',
    indexConnection: { host: 'db', user: 'reader', database: 'index' }, chatConnection: { host: 'db', user: 'app', database: 'chat' },
  } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('conversation routes and verified NDJSON answer contract work end to end', async () => withServer(async (base) => {
  const created = await fetch(`${base}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
  assert.equal(created.conversation.id, 'c1');
  const response = await fetch(`${base}/api/conversations/c1/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Question?' }) });
  assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
  const events = (await response.text()).trim().split('\n').map(JSON.parse);
  assert.ok(events.some((event) => event.type === 'status'));
  assert.equal(events.find((event) => event.type === 'answer').message.content, 'Grounded answer [1]');
  assert.equal(events.at(-1).type, 'done');
}));

test('setup rejects arbitrary model tags', async () => withServer(async (base) => {
  const response = await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatModel: 'cloud-model' }) });
  assert.equal(response.status, 400);
}));

test('chat context and answer temperature preferences are validated and persisted', async () => withServer(async (base) => {
  const response = await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contextTokens: 12288, responseTemperature: 0.5 }) });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.settings.contextTokens, 12288);
  assert.equal(payload.settings.responseTemperature, 0.5);
}));

test('guided setup reports local readiness and provisions fixed database identities', async () => withServer(async (base) => {
  const status = await fetch(`${base}/api/setup/status`).then((response) => response.json());
  assert.equal(status.database.indexRole, 'spiritual_gpt_index_reader');
  assert.equal(status.ollama.models.find((model) => model.model === 'embeddinggemma').installed, true);
  const provisioned = await fetch(`${base}/api/setup/database`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminConnection: { host: '127.0.0.1', user: 'admin' } }),
  }).then((response) => response.json());
  assert.equal(provisioned.result.chatDatabase, 'spiritual_gpt');
}));

test('guided setup streams allowlisted Ollama model progress', async () => withServer(async (base) => {
  const rejected = await fetch(`${base}/api/setup/models/pull`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'remote-model' }),
  });
  assert.equal(rejected.status, 400);
  const response = await fetch(`${base}/api/setup/models/pull`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'embeddinggemma' }),
  });
  const events = (await response.text()).trim().split('\n').map(JSON.parse);
  assert.ok(events.some((event) => event.type === 'progress' && event.percent === 50));
  assert.equal(events.at(-1).type, 'done');
}));

test('PUT /settings preserves configured connection passwords when omitted on the same target', async () => {
  let inspectedConn = null;
  const deps = fakeDeps();
  deps.corpus.inspect = async (conn) => { inspectedConn = conn; return { contract: { retrievalSchemaVersion: 'answer-unit-v8' } }; };
  const app = express();
  registerGptRoutes(app, { basePath: '/api', deps: { ...deps, settings: {
    chatModel: 'qwen3:4b', embeddingModel: 'bge-m3', ollamaBaseUrl: 'http://127.0.0.1:11434',
    indexConnection: { host: '127.0.0.1', port: 5434, user: 'postgres', password: 'secret-index-pw', database: 'postgres' },
    chatConnection: { host: '127.0.0.1', port: 5434, user: 'postgres', password: 'secret-chat-pw', database: 'spiritual_gpt' },
  } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const res = await fetch(base + '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contextTokens: 16384,
        indexConnection: { host: '127.0.0.1', port: 5434, user: 'postgres', password: '', database: 'postgres' },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(inspectedConn.password, 'secret-index-pw');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('PUT /settings unloads Ollama cache on compute switch and GET /settings & /health report installedChatModels', async () => {
  const unloadCalls = [];
  const warmupCalls = [];
  const deps = fakeDeps();
  deps.ollamaClient.listModels = async () => [{ name: 'bge-m3:latest' }, { name: 'qwen2.5:7b' }, { name: 'qwen2.5:3b' }];
  deps.ollamaClient.unload = async ({ baseUrl, model }) => { unloadCalls.push({ baseUrl, model }); };
  deps.ollamaClient.warmup = async (opts) => { warmupCalls.push(opts); };
  const app = express();
  registerGptRoutes(app, { basePath: '/api', deps: { ...deps, settings: {
    chatModel: 'qwen2.5:7b', embeddingModel: 'bge-m3', ollamaBaseUrl: 'http://127.0.0.1:11434',
    hardwarePreference: 'auto', contextTokens: 16384,
    indexConnection: { host: '127.0.0.1', port: 5434, user: 'postgres', password: 'pw', database: 'postgres' },
    chatConnection: { host: '127.0.0.1', port: 5434, user: 'postgres', password: 'pw', database: 'spiritual_gpt' },
  } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const settingsPayload = await fetch(`${base}/api/settings`).then((r) => r.json());
    assert.deepEqual(settingsPayload.installedChatModels, ['qwen2.5:7b', 'qwen2.5:3b']);
    assert.ok(settingsPayload.chatModels.indexOf('qwen2.5:3b') < settingsPayload.chatModels.indexOf('qwen2.5:7b'));
    assert.ok(settingsPayload.chatModels.indexOf('qwen2.5:7b') < settingsPayload.chatModels.indexOf('qwen2.5:14b'));

    const healthPayload = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(healthPayload.ready, true);
    assert.deepEqual(healthPayload.installedChatModels, ['qwen2.5:7b', 'qwen2.5:3b']);

    const cpuRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hardwarePreference: 'cpu' }),
    });
    assert.equal(cpuRes.status, 200);
    const cpuPayload = await cpuRes.json();
    assert.equal(cpuPayload.settings.hardwarePreference, 'cpu');
    assert.deepEqual(unloadCalls, [{ baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' }]);
    assert.equal(warmupCalls.at(-1)?.hardwarePreference, 'cpu');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cloud Gemini verification, provider switching, redaction, and safeError key masking work in routes', async () => {
  const masked = safeError(new Error('bad request with AIzaSyDemoSecretKey1234567890abcdef and AQ.Ab8RN6DemoKey1234567890abcdef'));
  assert.equal(masked.includes('AIzaSyDemoSecretKey'), false);
  assert.equal(masked.includes('AQ.Ab8RN6DemoKey'), false);
  assert.match(masked, /AIza\*\*\*/);
  assert.match(masked, /AQ\.A\*\*\*/);

  const unloadCalls = [];
  const deps = fakeDeps();
  deps.ollamaClient.listModels = async () => [{ name: 'bge-m3:latest' }, { name: 'qwen2.5:7b' }];
  deps.ollamaClient.unload = async (opts) => unloadCalls.push(opts);
  deps.geminiClient = {
    verifyApiKey: async ({ apiKey }) => ({ available: Boolean(apiKey), modelCount: 12, models: ['gemini-2.5-flash'] }),
    runtimeHealth: async ({ chatModel }) => ({
      available: true, provider: 'gemini',
      chatModel: { installed: true, name: chatModel, provider: 'gemini' },
      embeddingModel: { installed: true, model: 'bge-m3' },
      gemini: { available: true, modelCount: 12 },
    }),
  };
  const app = express();
  registerGptRoutes(app, { basePath: '/api', deps: { ...deps, settings: {
    chatModel: 'qwen2.5:7b', embeddingModel: 'bge-m3', ollamaBaseUrl: 'http://127.0.0.1:11434',
    indexConnection: { host: '127.0.0.1', port: 5434, user: 'postgres', password: 'pw', database: 'postgres' },
    chatConnection: { host: '127.0.0.1', port: 5434, user: 'postgres', password: 'pw', database: 'spiritual_gpt' },
  } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const verifyRes = await fetch(`${base}/api/setup/gemini/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey: 'AIzaRouteKey123456789012345' }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyPayload = await verifyRes.json();
    assert.equal(verifyPayload.valid, true);
    assert.equal(verifyPayload.modelCount, 12);

    const switchRes = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'gemini', cloudModel: 'gemini-3-flash-preview', geminiApiKey: 'AIzaRouteKey123456789012345' }),
    });
    assert.equal(switchRes.status, 200);
    const switched = await switchRes.json();
    assert.equal(switched.settings.provider, 'gemini');
    assert.equal(switched.settings.cloudModel, 'gemini-3-flash-preview');
    assert.equal(switched.settings.hasGeminiApiKey, true);
    assert.equal(switched.settings.geminiApiKey, '');
    assert.equal(unloadCalls.length, 1);

    const badCloud = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cloudModel: 'invalid-gemini' }),
    });
    assert.equal(badCloud.status, 400);

    const healthPayload = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(healthPayload.ready, true);
    assert.equal(healthPayload.checks.gemini.status, 'ready');
    assert.equal(healthPayload.checks.ollama.status, 'not_configured');

    const usagePayload = await fetch(`${base}/api/usage/cloud`).then((r) => r.json());
    assert.equal(usagePayload.ok, true);
    assert.ok(usagePayload.usage.windowStartIso);
    assert.ok(usagePayload.usage.nextResetIso);
    assert.equal(usagePayload.usage.totalRequests, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('regenerate reuses user message, routes block non-loopback SSRF/origins, and failed PUT /settings restores pools', async () => {
  assert.match(safeError(new Error('host=127.0.0.1 password=topsecret dbname=gpt')), /password=\*\*\*/);
  assert.equal(safeError(new Error('host=127.0.0.1 password=topsecret')).includes('topsecret'), false);

  const beginCalls = [];
  const configuredIndexConns = [];
  const deps = fakeDeps();
  deps.store.beginTurn = async (conversationId, content, opts = {}) => {
    beginCalls.push({ conversationId, content, opts });
    return { turnId: 't-regen', userMessageId: opts.reuseUserMessage ? null : 'u2' };
  };
  deps.corpus.configure = async (conn) => { configuredIndexConns.push(conn.database); };
  deps.corpus.inspect = async (conn) => {
    configuredIndexConns.push(conn.database);
    if (conn.database === 'broken_db') throw Object.assign(new Error('broken index'), { statusCode: 409 });
    return { contract: { retrievalSchemaVersion: 'answer-unit-v7' } };
  };
  const app = express();
  registerGptRoutes(app, { basePath: '/api', deps: { ...deps, settings: {
    chatModel: 'qwen3:4b', embeddingModel: 'bge-m3', ollamaBaseUrl: 'http://127.0.0.1:11434',
    indexConnection: { host: '127.0.0.1', port: 5433, user: 'reader', database: 'good_index' },
    chatConnection: { host: '127.0.0.1', port: 5433, user: 'app', database: 'spiritual_gpt' },
  } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const regen = await fetch(`${base}/api/turns/t1/regenerate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(regen.status, 200);
    await regen.text();
    assert.equal(beginCalls.at(-1)?.opts?.reuseUserMessage, true);

    const ssrf = await fetch(`${base}/api/setup/status?ollamaBaseUrl=http://evil.example:11434`);
    assert.equal(ssrf.status, 400);

    const badOrigin = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ contextTokens: 8192 }),
    });
    assert.equal(badOrigin.status, 403);

    const failedPut = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indexConnection: { host: '127.0.0.1', port: 5433, user: 'reader', database: 'broken_db' } }),
    });
    assert.equal(failedPut.status, 409);
    assert.equal(configuredIndexConns.at(-1), 'good_index', 'Previous corpus connection must be restored after failed PUT /settings');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('conversations search (?q=) and message edit-and-resend route truncate cleanly and stream fresh turn', async () => {
  const app = express();
  const listArgs = [];
  const truncated = [];
  const beginCalls = [];
  const store = {
    initialize: async () => ({ initialized: true }),
    loadSettings: async () => null,
    persistSettings: async () => {},
    listConversations: async (opts) => { listArgs.push(opts || null); return [{ id: 'c1', title: 'Anger and forgiveness', messageCount: 4 }]; },
    truncateFromMessage: async (convId, msgId) => { truncated.push({ convId, msgId }); return { conversationId: convId, remainingMessages: 2 }; },
    recentContext: async () => ({ memory: {}, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }], priorEvidence: [] }),
    beginTurn: async (convId, question, opts) => { beginCalls.push({ convId, question, opts }); return { turnId: 't-edit', userMessageId: 'm-new' }; },
    completeTurn: async () => ({ assistantMessageId: 'a-edit' }),
    failTurn: async () => {},
  };
  const research = {
    run: async ({ question }) => ({ answer: `Edited answer for: ${question} [1]`, sources: [], memory: {}, objective: {}, probes: [], stats: {} }),
  };
  registerGptRoutes(app, {
    basePath: '/api',
    deps: {
      store,
      corpus: { configure: async () => {}, inspect: async () => ({ contract: {} }) },
      research,
      ollamaClient: { listModels: async () => [], unload: async () => {}, warmup: async () => {} },
      settings: {
        provider: 'ollama',
        chatModel: 'qwen2.5:7b',
        embeddingModel: 'bge-m3',
        indexConnection: { host: '127.0.0.1', port: 5433, database: 'good_index', user: 'reader', password: 'pw', sslMode: 'disable' },
        chatConnection: { host: '127.0.0.1', port: 5433, database: 'spiritual_gpt', user: 'app', password: 'pw', sslMode: 'disable' },
      },
    },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const searchRes = await fetch(`${base}/api/conversations?q=anger`);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assert.equal(searchData.conversations.length, 1);
    assert.deepEqual(listArgs.at(-1), { query: 'anger' });

    const badEdit = await fetch(`${base}/api/conversations/c1/messages/m2/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '   ' }),
    });
    assert.equal(badEdit.status, 400);

    const editRes = await fetch(`${base}/api/conversations/c1/messages/m2/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'How does Swami explain forgiveness?' }),
    });
    assert.equal(editRes.status, 200);
    const bodyText = await editRes.text();
    assert.match(bodyText, /Edited answer for: How does Swami explain forgiveness\?/);
    assert.deepEqual(truncated, [{ convId: 'c1', msgId: 'm2' }]);
    assert.equal(beginCalls.at(-1)?.opts?.reuseUserMessage, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
