const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeSettings, configured, isAllowedChatModel, SUPPORTED_SCHEMA_VERSIONS, EMBEDDING_FORMATS } = require('../src/config');
const { poolConfig } = require('../src/postgres');

test('normal runtime settings never acquire an accidental benchmark seed', () => {
  assert.equal(mergeSettings({ benchmarkSeed: null }).benchmarkSeed, null);
  assert.equal(mergeSettings({ benchmarkSeed: 29 }).benchmarkSeed, 29);
});

test('unsupported context budgets fall back to the 16K default while 8K-32K are accepted', () => {
  const settings = mergeSettings({ contextTokens: 24576 });
  assert.equal(settings.contextTokens, 16384);
  assert.equal(settings.unloadAfterTurn, false);
  assert.equal(mergeSettings({ contextTokens: 8192 }).contextTokens, 8192);
  assert.equal(mergeSettings({ contextTokens: 12288 }).contextTokens, 12288);
  assert.equal(mergeSettings({ contextTokens: 32768 }).contextTokens, 32768);
});

test('response temperature is restricted to supported presets and defaults to conversational 0.5', () => {
  assert.equal(mergeSettings({ responseTemperature: 0.1 }).responseTemperature, 0.1);
  assert.equal(mergeSettings({ responseTemperature: 0.7 }).responseTemperature, 0.7);
  assert.equal(mergeSettings({ responseTemperature: 1.5 }).responseTemperature, 0.5);
  assert.equal(mergeSettings({ responseTemperature: 'random' }).responseTemperature, 0.5);
});

test('corpus pool is forced read-only with a short statement timeout', () => {
  const config = poolConfig({ host: '127.0.0.1', user: 'reader', database: 'index', sslMode: 'disable' }, { readOnly: true });
  assert.match(config.options, /default_transaction_read_only=on/);
  assert.match(config.options, /statement_timeout=15000/);
  assert.equal(config.ssl, false);
});

test('setup supports local Ollama chat models while rejecting arbitrary unverified models', () => {
  const settings = mergeSettings({
    indexConnection: { host: '127.0.0.1', user: 'reader', database: 'index' },
    chatConnection: { host: '127.0.0.1', user: 'app', database: 'chat' },
  });
  assert.equal(configured(settings), false);
  assert.equal(configured(mergeSettings({ chatModel: 'qwen3:4b' }, settings)), true);
  assert.equal(configured(mergeSettings({ chatModel: 'qwen2.5:7b' }, settings)), true);
  assert.equal(configured(mergeSettings({ chatModel: 'qwen3:14b-q8_0' }, settings)), true);
  assert.equal(isAllowedChatModel('custom-local:7b', ['custom-local:7b']), true);
  assert.equal(isAllowedChatModel('bge-m3', ['bge-m3:latest']), false);
  assert.equal(isAllowedChatModel('cloud-model', ['qwen2.5:7b']), false);
});

test('answer-unit v5 through v8 schemas and bge-m3/embeddinggemma formats are supported', () => {
  assert.equal(SUPPORTED_SCHEMA_VERSIONS.has('answer-unit-v5'), true);
  assert.equal(SUPPORTED_SCHEMA_VERSIONS.has('answer-unit-v7'), true);
  assert.equal(SUPPORTED_SCHEMA_VERSIONS.has('answer-unit-v8'), true);
  assert.equal(EMBEDDING_FORMATS.has('generic-contextual-v4'), true);
  assert.equal(EMBEDDING_FORMATS.has('embeddinggemma-asymmetric-v4'), true);
});

test('the stale source-database GPT configuration migrates to the read-only vector index', () => {
  const settings = mergeSettings({ indexConnection: {
    host: '127.0.0.1', port: 5433, database: 'universal_qa_source', user: 'semantic_qa_reader', password: 'stale',
  } });
  assert.equal(settings.indexConnection.database, 'universal_qa_index');
  assert.equal(settings.indexConnection.user, 'spiritual_gpt_index_reader');
  assert.equal(settings.indexConnection.password, '');
});

test('mergeSettings derives non-secret host, port, user, and database from connectionString for Setup UI', () => {
  const { stripSecrets } = require('../src/config');
  const merged = mergeSettings({
    indexConnection: { connectionString: 'postgresql://spiritual_gpt_index_reader:secret123@127.0.0.1:5434/postgres?sslmode=disable' },
    chatConnection: { connectionString: 'postgresql://spiritual_gpt_app:secret456@127.0.0.1:5434/spiritual_gpt' },
  });
  const redacted = stripSecrets(merged);
  assert.equal(redacted.indexConnection.port, 5434);
  assert.equal(redacted.indexConnection.database, 'postgres');
  assert.equal(redacted.indexConnection.user, 'spiritual_gpt_index_reader');
  assert.equal(redacted.indexConnection.password, '');
  assert.equal(redacted.indexConnection.connectionString, '');
  assert.equal(redacted.chatConnection.port, 5434);
  assert.equal(redacted.chatConnection.database, 'spiritual_gpt');
});

test('cloud Gemini provider config validates allowed models, sets configured(), and redacts API keys cleanly', () => {
  const { stripSecrets, isAllowedCloudModel } = require('../src/config');
  assert.equal(isAllowedCloudModel('gemini-3-flash-preview'), true);
  assert.equal(isAllowedCloudModel('gemini-3.8-flash'), true);
  assert.equal(isAllowedCloudModel('gemini-3.1-flash-lite'), true);
  assert.equal(isAllowedCloudModel('gemini-3.5-flash-lite'), true);
  assert.equal(isAllowedCloudModel('gemini-pro-latest'), true);
  assert.equal(isAllowedCloudModel('gemini-dynamic-preview', ['gemini-dynamic-preview']), true);
  assert.equal(isAllowedCloudModel('gpt-5-unknown'), false);

  const cloudUnkeyed = mergeSettings({
    provider: 'gemini',
    cloudModel: 'gemini-3-flash-preview',
    indexConnection: { host: '127.0.0.1', user: 'reader', database: 'index' },
    chatConnection: { host: '127.0.0.1', user: 'app', database: 'chat' },
  });
  assert.equal(configured(cloudUnkeyed), false);

  const cloudReady = mergeSettings({ geminiApiKey: 'AIzaSecretExampleKey1234567890', clearGeminiApiKey: false }, cloudUnkeyed);
  assert.equal(configured(cloudReady), true);
  const redacted = stripSecrets(cloudReady);
  assert.equal(redacted.geminiApiKey, '');
  assert.equal(redacted.hasGeminiApiKey, true);

  const cleared = mergeSettings({ clearGeminiApiKey: true }, cloudReady);
  assert.equal(cleared.geminiApiKey, '');
  assert.equal(stripSecrets(cleared).hasGeminiApiKey, false);
});

test('normalizeConnection uses connectionString parts when explicit fields are blank and poolConfig keeps ssl', () => {
  const merged = mergeSettings({
    indexConnection: {
      connectionString: 'postgresql://reader:pw@127.0.0.1:5435/custom_idx?sslmode=require',
      host: '',
      port: 0,
      user: '',
      database: '',
      sslMode: '',
    },
  });
  assert.equal(merged.indexConnection.host, '127.0.0.1');
  assert.equal(merged.indexConnection.port, 5435);
  assert.equal(merged.indexConnection.user, 'reader');
  assert.equal(merged.indexConnection.database, 'custom_idx');
  assert.equal(merged.indexConnection.sslMode, 'require');

  const cfg = poolConfig(merged.indexConnection, { readOnly: true });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: false });
});

test('mergeSettings preserves previously selected custom local and cloud models when unrelated fields change', () => {
  const withCustomLocal = mergeSettings({ chatModel: 'mistral-custom:7b' }, undefined, ['mistral-custom:7b']);
  assert.equal(withCustomLocal.chatModel, 'mistral-custom:7b');
  const afterTempUpdate = mergeSettings({ responseTemperature: 0.3 }, withCustomLocal, []);
  assert.equal(afterTempUpdate.chatModel, 'mistral-custom:7b');

  const withCustomCloud = mergeSettings(
    { provider: 'gemini', cloudModel: 'gemini-custom-preview' },
    undefined,
    [],
    ['gemini-custom-preview'],
  );
  assert.equal(withCustomCloud.cloudModel, 'gemini-custom-preview');
  const afterCtxUpdate = mergeSettings({ contextTokens: 12288 }, withCustomCloud, [], []);
  assert.equal(afterCtxUpdate.cloudModel, 'gemini-custom-preview');
});
