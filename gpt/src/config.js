const CHAT_MODELS = [
  'qwen2.5:3b',
  'gemma3:4b',
  'qwen3:4b',
  'qwen2.5:7b',
  'qwen2.5:7b-instruct',
  'llama3.1:8b',
  'qwen3:8b',
  'qwen2.5:14b',
  'qwen3:14b-q4_K_M',
  'qwen3:14b-q8_0',
];
const PROVIDERS = ['ollama', 'gemini'];
const CLOUD_MODELS = [
  'gemini-4-helium',
  'gemini-helium',
  'gemini-3-flash-preview',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-4-hydrogen',
  'gemini-flash-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-flash-lite-latest',
  'gemma-4-31b-it',
  'gemma-4-26b-a4b-it',
  'gemini-pro-latest',
  'gemini-3.1-pro-preview',
  'gemini-4-carbon',
  'gemini-4-neon',
];
const EMBEDDING_MODEL_PATTERNS = /(?:^|\/)(?:bge-m3|embeddinggemma|nomic-embed|mxbai-embed|all-minilm|snowflake-arctic-embed|qwen3-embedding)/iu;
const CONTEXT_OPTIONS = [8192, 12288, 16384, 32768];
const TEMPERATURE_OPTIONS = [0.1, 0.3, 0.5, 0.7];
const RETRIEVAL_SCHEMA_VERSION = 'answer-unit-v5';
const SUPPORTED_SCHEMA_VERSIONS = new Set(['answer-unit-v5', 'answer-unit-v6', 'answer-unit-v7', 'answer-unit-v8', 'answer-unit-v9']);
const EMBEDDING_FORMATS = new Set([
  'generic-contextual-v4',
  'generic-answer-v5',
  'embeddinggemma-asymmetric-v2',
  'embeddinggemma-asymmetric-v3',
  'embeddinggemma-asymmetric-v4',
]);

const DEFAULT_CONNECTION = {
  connectionString: '', host: '127.0.0.1', port: 5433, user: '', password: '', database: '', sslMode: 'disable',
};

const DEFAULT_SETTINGS = {
  indexConnection: { ...DEFAULT_CONNECTION, user: 'spiritual_gpt_index_reader', database: 'universal_qa_index' },
  chatConnection: { ...DEFAULT_CONNECTION, user: 'spiritual_gpt_app', database: 'spiritual_gpt' },
  provider: 'ollama',
  ollamaBaseUrl: 'http://127.0.0.1:11434',
  embeddingModel: 'bge-m3',
  chatModel: '',
  cloudModel: 'gemini-3-flash-preview',
  geminiApiKey: '',
  contextTokens: 16384,
  responseTemperature: 0.5,
  unloadAfterTurn: false,
  hardwarePreference: 'auto',
  benchmarkSeed: null,
};

function isAllowedCloudModel(tag, discoveredCloudModels = []) {
  const clean = String(tag || '').trim();
  if (!clean) return false;
  if (CLOUD_MODELS.includes(clean)) return true;
  return (discoveredCloudModels || []).includes(clean);
}

function isEmbeddingModelTag(tag) {
  return EMBEDDING_MODEL_PATTERNS.test(String(tag || '').trim().toLowerCase());
}

function normalizeModelTag(tag) {
  return String(tag || '').trim();
}

function isAllowedChatModel(tag, installedTags = []) {
  const clean = normalizeModelTag(tag);
  if (!clean || isEmbeddingModelTag(clean)) return false;
  if (CHAT_MODELS.includes(clean)) return true;
  const lowered = clean.toLowerCase();
  const base = lowered.includes(':') ? lowered : `${lowered}:latest`;
  return (installedTags || []).some((entry) => {
    const e = String(entry || '').trim().toLowerCase();
    return e === lowered || e === base;
  });
}

function parseConnectionUrl(connectionString) {
  const raw = String(connectionString || '').trim();
  if (!raw) return {};
  try {
    const parsed = new URL(raw);
    const db = parsed.pathname.replace(/^\/+|\/+$/gu, '').trim();
    const ssl = parsed.searchParams.get('sslmode');
    return {
      ...(parsed.hostname ? { host: decodeURIComponent(parsed.hostname) } : {}),
      ...(parsed.port ? { port: Number(parsed.port) } : {}),
      ...(parsed.username ? { user: decodeURIComponent(parsed.username) } : {}),
      ...(db ? { database: decodeURIComponent(db) } : {}),
      ...(['disable', 'prefer', 'require', 'verify-full'].includes(ssl) ? { sslMode: ssl } : {}),
    };
  } catch {
    return {};
  }
}

function nonEmptyString(value) {
  const text = String(value ?? '').trim();
  return text || undefined;
}

function normalizeConnection(value = {}, fallback = DEFAULT_CONNECTION) {
  const connectionString = String(value.connectionString ?? fallback.connectionString).trim();
  const parsed = parseConnectionUrl(connectionString);
  const rawSsl = nonEmptyString(value.sslMode) ?? parsed.sslMode;
  const sslMode = ['disable', 'prefer', 'require', 'verify-full'].includes(rawSsl) ? rawSsl : fallback.sslMode;
  const explicitPort = Number(value.port);
  const rawPort = Number.isInteger(explicitPort) && explicitPort >= 1 && explicitPort <= 65535
    ? explicitPort
    : (parsed.port || fallback.port);
  return {
    ...fallback,
    ...value,
    host: nonEmptyString(value.host) ?? parsed.host ?? fallback.host,
    port: Math.max(1, Math.min(65535, Number(rawPort) || fallback.port)),
    user: nonEmptyString(value.user) ?? parsed.user ?? fallback.user,
    password: String(value.password ?? fallback.password),
    database: nonEmptyString(value.database) ?? parsed.database ?? fallback.database,
    connectionString,
    sslMode,
  };
}

function migrateLegacyIndexConnection(connection) {
  if (connection.database === 'universal_qa_source' && connection.user === 'semantic_qa_reader') {
    return {
      ...connection,
      database: DEFAULT_SETTINGS.indexConnection.database,
      user: DEFAULT_SETTINGS.indexConnection.user,
      password: '',
      connectionString: '',
    };
  }
  return connection;
}

function isValidPersistedChatModel(tag) {
  const clean = normalizeModelTag(tag);
  return Boolean(clean && !isEmbeddingModelTag(clean) && /^[a-z0-9][a-z0-9._:/-]{0,127}$/iu.test(clean));
}

function isValidPersistedCloudModel(tag) {
  const clean = normalizeModelTag(tag);
  return Boolean(clean && /^gemini-[a-z0-9._-]{1,100}$/iu.test(clean));
}

function mergeSettings(value = {}, current = DEFAULT_SETTINGS, installedChatModels = [], discoveredCloudModels = []) {
  const hasExplicitModel = Object.prototype.hasOwnProperty.call(value, 'chatModel');
  const rawModel = normalizeModelTag(value.chatModel);
  const currentModel = normalizeModelTag(current.chatModel);
  const preservedCurrentChat = isAllowedChatModel(currentModel, installedChatModels)
    || (!installedChatModels.length && isValidPersistedChatModel(currentModel))
    ? currentModel : '';
  const chatModel = hasExplicitModel
    ? (rawModel
      ? (isAllowedChatModel(rawModel, installedChatModels) ? rawModel : preservedCurrentChat)
      : '')
    : preservedCurrentChat;
  const requestedProvider = String(value.provider ?? current.provider ?? DEFAULT_SETTINGS.provider).trim();
  const provider = PROVIDERS.includes(requestedProvider) ? requestedProvider : DEFAULT_SETTINGS.provider;
  const hasExplicitCloud = Object.prototype.hasOwnProperty.call(value, 'cloudModel') && normalizeModelTag(value.cloudModel) !== '';
  const currentCloud = normalizeModelTag(current.cloudModel);
  const preservedCurrentCloud = isAllowedCloudModel(currentCloud, discoveredCloudModels)
    || (!discoveredCloudModels.length && isValidPersistedCloudModel(currentCloud))
    ? currentCloud : DEFAULT_SETTINGS.cloudModel;
  const requestedCloud = normalizeModelTag(value.cloudModel);
  const cloudModel = hasExplicitCloud
    ? (isAllowedCloudModel(requestedCloud, discoveredCloudModels) ? requestedCloud : preservedCurrentCloud)
    : preservedCurrentCloud;
  const clearKey = Boolean(value.clearGeminiApiKey);
  const rawKey = String(value.geminiApiKey || '').trim();
  const geminiApiKey = clearKey ? '' : (rawKey || String(current.geminiApiKey || '').trim());
  return {
    ...DEFAULT_SETTINGS,
    ...current,
    ...value,
    provider,
    chatModel,
    cloudModel,
    geminiApiKey,
    clearGeminiApiKey: false,
    embeddingModel: String(value.embeddingModel ?? current.embeddingModel ?? DEFAULT_SETTINGS.embeddingModel).trim() || DEFAULT_SETTINGS.embeddingModel,
    ollamaBaseUrl: String(value.ollamaBaseUrl ?? current.ollamaBaseUrl ?? DEFAULT_SETTINGS.ollamaBaseUrl).trim(),
    contextTokens: CONTEXT_OPTIONS.includes(Number(value.contextTokens ?? current.contextTokens))
      ? Number(value.contextTokens ?? current.contextTokens) : DEFAULT_SETTINGS.contextTokens,
    responseTemperature: TEMPERATURE_OPTIONS.includes(Number(value.responseTemperature ?? current.responseTemperature))
      ? Number(value.responseTemperature ?? current.responseTemperature) : DEFAULT_SETTINGS.responseTemperature,
    unloadAfterTurn: value.unloadAfterTurn == null ? Boolean(current.unloadAfterTurn) : Boolean(value.unloadAfterTurn),
    benchmarkSeed: value.benchmarkSeed == null || value.benchmarkSeed === ''
      ? null : (Number.isInteger(Number(value.benchmarkSeed)) ? Number(value.benchmarkSeed) : null),
    hardwarePreference: ['auto', 'gpu', 'cpu'].includes(value.hardwarePreference) ? value.hardwarePreference : current.hardwarePreference,
    indexConnection: migrateLegacyIndexConnection(normalizeConnection(value.indexConnection || current.indexConnection, DEFAULT_SETTINGS.indexConnection)),
    chatConnection: normalizeConnection(value.chatConnection || current.chatConnection, DEFAULT_SETTINGS.chatConnection),
  };
}

function stripSecrets(settings) {
  const hasGeminiApiKey = Boolean(String(settings?.geminiApiKey || '').trim() || settings?.hasGeminiApiKey);
  return {
    ...settings,
    geminiApiKey: '',
    clearGeminiApiKey: false,
    hasGeminiApiKey,
    indexConnection: { ...settings.indexConnection, password: '', connectionString: '' },
    chatConnection: { ...settings.chatConnection, password: '', connectionString: '' },
  };
}

function configured(settings) {
  const validConnection = (connection) => Boolean(connection.connectionString || (connection.host && connection.user && connection.database));
  const chatConfigured = settings.provider === 'gemini'
    ? Boolean(settings.cloudModel && String(settings.geminiApiKey || '').trim())
    : Boolean(settings.chatModel);
  return Boolean(chatConfigured && validConnection(settings.indexConnection) && validConnection(settings.chatConnection));
}

module.exports = {
  PROVIDERS, CHAT_MODELS, CLOUD_MODELS, CONTEXT_OPTIONS, TEMPERATURE_OPTIONS, DEFAULT_SETTINGS,
  RETRIEVAL_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSIONS, EMBEDDING_FORMATS,
  isEmbeddingModelTag, isAllowedChatModel, isAllowedCloudModel, mergeSettings, stripSecrets, configured,
};
