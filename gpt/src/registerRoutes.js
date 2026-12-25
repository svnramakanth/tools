const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { requireToolDep } = require('../requireToolDep');
const { PROVIDERS, CHAT_MODELS, CLOUD_MODELS, DEFAULT_SETTINGS, isEmbeddingModelTag, isAllowedChatModel, isAllowedCloudModel, mergeSettings, stripSecrets, configured } = require('./config');
const { GptStore } = require('./store');
const { CorpusReader } = require('./corpus');
const { ResearchEngine } = require('./research');
const setup = require('./setup');
const ollama = require('./ollama');
const gemini = require('./gemini');

const express = requireToolDep('express');
const SETUP_MODELS = ['bge-m3', 'embeddinggemma', 'qwen2.5:3b', 'gemma3:4b', 'qwen3:4b', 'qwen2.5:7b', 'qwen3:8b', 'qwen2.5:14b'];

function readLocalEnvFile() {
  const vars = {};
  for (const filename of ['.env', '.env.local']) {
    const filePath = path.join(__dirname, '..', filename);
    if (!fs.existsSync(filePath)) continue;
    for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/u, '$2');
      vars[key] = value;
    }
  }
  return vars;
}

function upsertLocalEnvVar(key, value) {
  const filePath = path.join(__dirname, '..', '.env.local');
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/u) : [];
  const keyPattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*=`, 'u');
  const filtered = lines.filter((line) => !keyPattern.test(line));
  if (value) {
    const clean = String(value).replace(/[\r\n]/gu, '').trim();
    filtered.push(`${key}=${clean}`);
  }
  while (filtered.length && !filtered[filtered.length - 1].trim()) filtered.pop();
  const payload = filtered.length ? `${filtered.join('\n')}\n` : '';
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
    try { fs.unlinkSync(tmpPath); } catch { /* Ignore cleanup error. */ }
  }
}

function envSettings() {
  const local = readLocalEnvFile();
  const get = (key) => process.env[key] || local[key] || '';
  const envChatModel = get('GPT_CHAT_MODEL').trim();
  const envCloudModel = (get('GPT_CLOUD_MODEL') || 'gemini-3-flash-preview').trim();
  const allowedEnvChat = envChatModel && !isEmbeddingModelTag(envChatModel) ? [envChatModel] : [];
  const allowedEnvCloud = /^gemini-[a-z0-9._-]+$/iu.test(envCloudModel) ? [envCloudModel] : [];
  return mergeSettings({
    provider: get('GPT_PROVIDER') || 'ollama',
    chatModel: envChatModel,
    cloudModel: envCloudModel,
    geminiApiKey: get('GEMINI_API_KEY') || get('GPT_GEMINI_API_KEY'),
    embeddingModel: get('GPT_EMBEDDING_MODEL') || 'bge-m3',
    contextTokens: get('GPT_CONTEXT_TOKENS') ? Number(get('GPT_CONTEXT_TOKENS')) : undefined,
    ollamaBaseUrl: get('GPT_OLLAMA_URL') || 'http://127.0.0.1:11434',
    indexConnection: get('GPT_INDEX_URL') ? { connectionString: get('GPT_INDEX_URL') } : undefined,
    chatConnection: get('GPT_CHAT_DATABASE_URL') ? { connectionString: get('GPT_CHAT_DATABASE_URL') } : undefined,
  }, DEFAULT_SETTINGS, allowedEnvChat, allowedEnvCloud);
}

function safeError(error) {
  const text = String(error?.message || error || 'Unexpected error')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)([^@\s]+)(@)/giu, '$1***$3')
    .replace(/(\bpassword\s*=\s*)(?:'[^']*'|"[^"]*"|\S+)/giu, '$1***')
    .replace(/(https?:\/\/[^?\s"']+)\?[^\s"']+/giu, '$1?[signed download URL removed]')
    .replace(/(?:AIza|AQ\.)[0-9A-Za-z_-]{20,}/gu, (m) => `${m.slice(0, 4)}***`)
    .slice(0, 4000);
  if (/SCRAM-SERVER-FIRST-MESSAGE|client password must be a string/iu.test(text)) {
    return 'PostgreSQL password is required (SCRAM authentication failed because the password field is empty). Enter your Docker/Postgres password in Setup.';
  }
  return text;
}

function isStrippedDefaultConnection(conn = {}, defaultConn = {}) {
  return !conn.password
    && !conn.connectionString
    && conn.host === defaultConn.host
    && Number(conn.port) === Number(defaultConn.port)
    && conn.user === defaultConn.user
    && conn.database === defaultConn.database;
}

function withPreservedConnectionSecrets(incomingConn = {}, existingConn = {}) {
  if (!incomingConn || typeof incomingConn !== 'object') return incomingConn;
  const sameTarget = (!incomingConn.host || incomingConn.host === existingConn.host)
    && (!incomingConn.port || Number(incomingConn.port) === Number(existingConn.port))
    && (!incomingConn.user || incomingConn.user === existingConn.user)
    && (!incomingConn.database || incomingConn.database === existingConn.database);
  return {
    ...incomingConn,
    password: incomingConn.password ? incomingConn.password : (sameTarget ? (existingConn.password || '') : ''),
    connectionString: incomingConn.connectionString ? incomingConn.connectionString : (sameTarget ? (existingConn.connectionString || '') : ''),
  };
}

function mergePreservingSecrets(incoming = {}, current = {}, installedChatModels = [], discoveredCloudModels = []) {
  return mergeSettings({
    ...incoming,
    indexConnection: incoming.indexConnection
      ? withPreservedConnectionSecrets(incoming.indexConnection, current.indexConnection)
      : undefined,
    chatConnection: incoming.chatConnection
      ? withPreservedConnectionSecrets(incoming.chatConnection, current.chatConnection)
      : undefined,
  }, current, installedChatModels, discoveredCloudModels);
}

function hashCacheKey(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function isLoopbackName(host) {
  const clean = String(host || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1' || clean === '[::1]';
}

function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return true;
  try {
    const parsed = new URL(`http://${raw}`);
    return isLoopbackName(parsed.hostname);
  } catch {
    return false;
  }
}

function isLoopbackOriginHeader(originHeader) {
  const raw = String(originHeader || '').trim();
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    return isLoopbackName(parsed.hostname);
  } catch {
    return false;
  }
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function registerGptRoutes(app, { basePath = '/api/tools/gpt', deps = {} } = {}) {
  const router = express.Router();
  const store = deps.store || new GptStore();
  const corpus = deps.corpus || new CorpusReader();
  const geminiClient = deps.geminiClient || gemini;
  const research = deps.research || new ResearchEngine({
    corpus,
    onCheckpoint: (turnId, fields) => store.updateTurn(turnId, fields),
    onCloudUsage: (entry) => (typeof store.recordCloudUsage === 'function' ? store.recordCloudUsage(entry) : undefined),
  });
  const setupManager = deps.setupManager || setup;
  const ollamaClient = deps.ollamaClient || ollama;
  const persistLocalEnvSecrets = !deps.settings && !deps.store;
  let settings = mergeSettings(deps.settings || envSettings());
  if (!deps.ollamaClient && !deps.research && typeof ollamaClient.warmup === 'function' && configured(settings)) {
    void ollamaClient.warmup({
      baseUrl: settings.ollamaBaseUrl,
      chatModel: settings.provider === 'gemini' ? '' : settings.chatModel,
      embeddingModel: settings.embeddingModel,
      contextTokens: settings.contextTokens,
      hardwarePreference: settings.hardwarePreference,
    });
  }
  let settingsHydrated = false;
  let settingsHydration = null;
  const activeTurns = new Map();
  const activeModelPulls = new Set();
  const cloudModelCache = new Map();
  function setCloudCache(apiKey, models) {
    const hashed = hashCacheKey(apiKey);
    if (cloudModelCache.has(hashed)) cloudModelCache.delete(hashed);
    cloudModelCache.set(hashed, { models, at: Date.now() });
    while (cloudModelCache.size > 8) {
      const oldest = cloudModelCache.keys().next().value;
      cloudModelCache.delete(oldest);
    }
  }

  async function installedOllamaNames(ollamaBaseUrl) {
    try {
      const models = await ollamaClient.listModels({ baseUrl: ollamaBaseUrl });
      return models.map((entry) => entry.name || entry.model).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function discoveredCloudNames(apiKey, { force = false } = {}) {
    const clean = String(apiKey || '').trim();
    if (!clean || typeof geminiClient.verifyApiKey !== 'function') return [];
    const hashed = hashCacheKey(clean);
    const cached = cloudModelCache.get(hashed);
    if (!force && cached && (Date.now() - cached.at) < 300000) return cached.models;
    try {
      const res = await geminiClient.verifyApiKey({ apiKey: clean });
      const models = Array.isArray(res?.models) ? res.models : [];
      setCloudCache(clean, models);
      return models;
    } catch {
      return cached?.models || [];
    }
  }

  async function hydrateSettings() {
    if (settingsHydrated || typeof store.loadSettings !== 'function') return;
    if (!settingsHydration) settingsHydration = (async () => {
      try {
        await store.initialize(settings.chatConnection);
        const persisted = await store.loadSettings();
        if (persisted) {
          const [installed, discoveredCloud] = await Promise.all([
            installedOllamaNames(persisted.ollamaBaseUrl || settings.ollamaBaseUrl),
            discoveredCloudNames(persisted.geminiApiKey || settings.geminiApiKey),
          ]);
          const persistedChatAllow = !installed.length && persisted.chatModel && !isEmbeddingModelTag(persisted.chatModel)
            ? [persisted.chatModel] : installed;
          const persistedCloudAllow = !discoveredCloud.length && persisted.cloudModel && /^gemini-[a-z0-9._-]+$/iu.test(String(persisted.cloudModel))
            ? [persisted.cloudModel] : discoveredCloud;
          const hydratedIncoming = {
            ...persisted,
            ...(settings.indexConnection?.connectionString && isStrippedDefaultConnection(persisted.indexConnection, DEFAULT_SETTINGS.indexConnection)
              ? { indexConnection: settings.indexConnection }
              : {}),
            ...(settings.chatConnection?.connectionString && isStrippedDefaultConnection(persisted.chatConnection, DEFAULT_SETTINGS.chatConnection)
              ? { chatConnection: settings.chatConnection }
              : {}),
          };
          settings = mergePreservingSecrets(hydratedIncoming, settings, persistedChatAllow, persistedCloudAllow);
          const stripped = stripSecrets(settings);
          if (JSON.stringify(stripped) !== JSON.stringify(persisted)) {
            await store.persistSettings(stripped);
          }
        }
        settingsHydrated = true;
      } catch {
        // Setup remains available when the conversation database is not ready yet.
      } finally { settingsHydration = null; }
    })();
    await settingsHydration;
  }

  router.use((req, res, next) => {
    const address = String(req.socket?.remoteAddress || '').toLocaleLowerCase();
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
      return res.status(403).json({ ok: false, error: 'GPT is available only from this computer.' });
    }
    if (!isLoopbackHostHeader(req.get('host'))) {
      return res.status(403).json({ ok: false, error: 'Invalid Host header; GPT accepts loopback hosts only.' });
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isLoopbackOriginHeader(req.get('origin'))) {
      return res.status(403).json({ ok: false, error: 'Cross-origin mutation requests are rejected.' });
    }
    return next();
  });
  router.use(express.json({ limit: '2mb' }));

  router.get('/setup/status', asyncRoute(async (req, res) => {
    let models = [];
    let ollamaError = null;
    const rawOllamaUrl = String(req.query.ollamaBaseUrl || settings.ollamaBaseUrl);
    let ollamaBaseUrl;
    try {
      ollamaBaseUrl = ollama.normalizeBaseUrl(rawOllamaUrl);
    } catch (error) {
      return res.status(400).json({ ok: false, error: safeError(error) });
    }
    try { models = await ollamaClient.listModels({ baseUrl: ollamaBaseUrl }); }
    catch (error) { ollamaError = safeError(error); }
    const installedNames = models.map((model) => model.name || model.model).filter(Boolean);
    const installed = new Set(installedNames.map((name) => String(name).toLocaleLowerCase()));
    const installedChatModels = [...new Set(installedNames.filter((name) => !isEmbeddingModelTag(name)))];
    res.json({
      ok: true,
      database: setupManager.statusDefaults(settings.indexConnection.database),
      ollama: {
        available: !ollamaError,
        error: ollamaError,
        baseUrl: ollamaBaseUrl,
        installedModels: installedNames,
        installedChatModels,
        models: SETUP_MODELS.map((model) => ({
          model,
          installed: installed.has(model.toLocaleLowerCase()) || installed.has(`${model.toLocaleLowerCase()}:latest`),
        })),
      },
      gemini: {
        configured: Boolean(String(settings.geminiApiKey || '').trim()),
        models: [...new Set([...(await discoveredCloudNames(settings.geminiApiKey)), ...CLOUD_MODELS])],
      },
    });
  }));

  router.post('/setup/gemini/verify', asyncRoute(async (req, res) => {
    await hydrateSettings();
    const apiKey = String(req.body?.apiKey || settings.geminiApiKey || '').trim();
    const verified = await geminiClient.verifyApiKey({ apiKey });
    if (apiKey && Array.isArray(verified?.models)) {
      setCloudCache(apiKey, verified.models);
    }
    res.json({ ok: true, valid: true, ...verified });
  }));

  router.post('/setup/database', asyncRoute(async (req, res) => {
    const result = await setupManager.provisionDatabases({
      adminConnection: req.body?.adminConnection || {},
      indexDatabase: req.body?.indexDatabase || settings.indexConnection.database,
      indexRolePassword: String(req.body?.indexRolePassword || ''),
      chatRolePassword: String(req.body?.chatRolePassword || ''),
    });
    res.status(201).json({ ok: true, result });
  }));

  router.post('/setup/models/pull', (req, res, next) => {
    Promise.resolve().then(async () => {
      const model = String(req.body?.model || '').trim();
      const allowedPulls = new Set([...SETUP_MODELS, ...CHAT_MODELS]);
      if (!allowedPulls.has(model)) return res.status(400).json({ ok: false, error: 'Only supported local Ollama models can be installed here.' });
      let pullBaseUrl;
      try {
        pullBaseUrl = ollama.normalizeBaseUrl(req.body?.ollamaBaseUrl || settings.ollamaBaseUrl);
      } catch (error) {
        return res.status(400).json({ ok: false, error: safeError(error) });
      }
      if (activeModelPulls.has(model)) return res.status(409).json({ ok: false, error: `${model} is already being installed.` });
      activeModelPulls.add(model);
      const controller = new AbortController();
      const abort = () => controller.abort();
      req.once('aborted', abort);
      res.once('close', () => { if (!res.writableEnded) abort(); });
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      const emit = (type, payload = {}) => {
        if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify({ type, model, ...payload })}\n`);
      };
      emit('status', { message: `Preparing ${model}` });
      try {
        const result = await ollamaClient.pullModel({
          baseUrl: pullBaseUrl,
          model,
          signal: controller.signal,
          onProgress: (progress) => {
            const completed = Number(progress.completed) || 0;
            const total = Number(progress.total) || 0;
            emit('progress', { message: progress.status || 'Downloading', completed, total, percent: total ? Math.round((completed / total) * 100) : null });
          },
        });
        emit('done', { message: `${model} is installed`, result });
      } catch (error) {
        emit('error', {
          error: controller.signal.aborted
            ? 'Model installation cancelled'
            : safeError(ollama.explainPullError(error)),
        });
      } finally {
        activeModelPulls.delete(model);
        if (!res.writableEnded && !res.destroyed) res.end();
      }
      return undefined;
    }).catch(next);
  });

  async function initializeRuntime(nextSettings) {
    if (!configured(nextSettings)) return { configured: false };
    const [chatDatabase, corpusStatus] = await Promise.all([
      store.initialize(nextSettings.chatConnection),
      corpus.inspect(nextSettings.indexConnection),
    ]);
    await store.persistSettings(stripSecrets(nextSettings));
    return { configured: true, chatDatabase, corpus: corpusStatus };
  }

  function ensureInstalledChatModel(installed) {
    if (settings.chatModel) return;
    const chatInstalled = installed.filter((name) => !isEmbeddingModelTag(name));
    const preferred = chatInstalled.find((name) => name.startsWith('qwen2.5:7b'))
      || chatInstalled.find((name) => name.startsWith('qwen2.5:3b'))
      || chatInstalled[0];
    if (preferred) settings = mergePreservingSecrets({ chatModel: preferred }, settings, installed);
  }

  async function safeCloudUsage() {
    const win = gemini.pacificQuotaWindow();
    if (typeof store.getCloudUsageSummary !== 'function') {
      return { ...win, totalRequests: 0, totalRateLimited: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, byModel: [] };
    }
    try {
      await store.initialize(settings.chatConnection);
      return await store.getCloudUsageSummary(win);
    } catch {
      return { ...win, totalRequests: 0, totalRateLimited: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, byModel: [] };
    }
  }

  router.get('/usage/cloud', asyncRoute(async (_req, res) => {
    await hydrateSettings();
    res.json({ ok: true, usage: await safeCloudUsage() });
  }));

  router.get('/settings', asyncRoute(async (_req, res) => {
    await hydrateSettings();
    const [installed, discoveredCloud, cloudUsage] = await Promise.all([
      installedOllamaNames(settings.ollamaBaseUrl),
      discoveredCloudNames(settings.geminiApiKey),
      safeCloudUsage(),
    ]);
    ensureInstalledChatModel(installed);
    const installedChatModels = [...new Set(installed.filter((name) => !isEmbeddingModelTag(name)))];
    const availableChatModels = [...new Set([...CHAT_MODELS, ...installedChatModels])];
    const availableCloudModels = [...new Set([...discoveredCloud, ...CLOUD_MODELS])];
    res.json({
      ok: true,
      settings: stripSecrets(settings),
      configured: configured(settings),
      providers: PROVIDERS,
      cloudModels: availableCloudModels,
      installedCloudModels: discoveredCloud,
      chatModels: availableChatModels,
      installedChatModels,
      cloudUsage,
    });
  }));

  router.put('/settings', asyncRoute(async (req, res) => {
    await hydrateSettings();
    let targetOllamaUrl = settings.ollamaBaseUrl;
    if (req.body?.ollamaBaseUrl) {
      try {
        targetOllamaUrl = ollama.normalizeBaseUrl(req.body.ollamaBaseUrl);
      } catch (error) {
        return res.status(400).json({ ok: false, error: safeError(error) });
      }
    }
    const targetApiKey = req.body?.clearGeminiApiKey ? '' : String(req.body?.geminiApiKey || settings.geminiApiKey || '').trim();
    const shouldDiscoverCloud = Boolean(req.body?.cloudModel || req.body?.provider === 'gemini' || settings.provider === 'gemini');
    const [installed, discoveredCloud] = await Promise.all([
      installedOllamaNames(targetOllamaUrl),
      shouldDiscoverCloud ? discoveredCloudNames(targetApiKey) : Promise.resolve([]),
    ]);
    if (req.body?.provider && !PROVIDERS.includes(String(req.body.provider))) {
      return res.status(400).json({ ok: false, error: 'Unsupported provider (choose ollama or gemini)' });
    }
    const effectiveInstalled = !installed.length && settings.chatModel && req.body?.chatModel === settings.chatModel
      ? [settings.chatModel] : installed;
    const effectiveDiscoveredCloud = !discoveredCloud.length && settings.cloudModel && req.body?.cloudModel === settings.cloudModel
      ? [settings.cloudModel] : discoveredCloud;
    if (req.body?.chatModel && !isAllowedChatModel(req.body.chatModel, effectiveInstalled)) {
      return res.status(400).json({ ok: false, error: 'Unsupported local chat model tag' });
    }
    if (req.body?.cloudModel && !isAllowedCloudModel(req.body.cloudModel, effectiveDiscoveredCloud)) {
      return res.status(400).json({ ok: false, error: 'Unsupported cloud Gemini model tag' });
    }
    const previousSettings = settings;
    const previousProvider = settings.provider;
    const previousModel = settings.chatModel;
    const previousOllamaUrl = settings.ollamaBaseUrl;
    const previousHardware = settings.hardwarePreference;
    const previousContext = settings.contextTokens;
    const next = mergePreservingSecrets(
      { ...(req.body || {}), ...(req.body?.ollamaBaseUrl ? { ollamaBaseUrl: targetOllamaUrl } : {}) },
      settings,
      effectiveInstalled,
      effectiveDiscoveredCloud,
    );
    let readiness;
    try {
      readiness = await initializeRuntime(next);
    } catch (error) {
      // Restore previous database pools so a failed settings save does not corrupt active pools.
      if (configured(previousSettings)) {
        await Promise.allSettled([
          typeof store.configure === 'function' ? store.configure(previousSettings.chatConnection) : Promise.resolve(),
          typeof corpus.configure === 'function' ? corpus.configure(previousSettings.indexConnection) : Promise.resolve(),
        ]);
      }
      throw error;
    }
    settings = next;
    if (persistLocalEnvSecrets && (req.body?.geminiApiKey || req.body?.clearGeminiApiKey)) {
      try { upsertLocalEnvVar('GEMINI_API_KEY', next.geminiApiKey); } catch { /* Ignore read-only env mounts. */ }
    }
    const ollamaChanged = previousModel !== next.chatModel
      || previousOllamaUrl !== next.ollamaBaseUrl
      || previousHardware !== next.hardwarePreference
      || previousContext !== next.contextTokens
      || (previousProvider === 'ollama' && next.provider === 'gemini')
      || (previousProvider === 'gemini' && next.provider === 'ollama');
    if (previousModel && ollamaChanged && activeTurns.size === 0) {
      await ollamaClient.unload({ baseUrl: previousOllamaUrl, model: previousModel }).catch(() => undefined);
    }
    if (ollamaChanged && activeTurns.size === 0 && configured(next) && typeof ollamaClient.warmup === 'function') {
      void ollamaClient.warmup({
        baseUrl: next.ollamaBaseUrl,
        chatModel: next.provider === 'gemini' ? '' : next.chatModel,
        embeddingModel: next.embeddingModel,
        contextTokens: next.contextTokens,
        hardwarePreference: next.hardwarePreference,
      });
    }
    return res.json({ ok: true, settings: stripSecrets(settings), readiness });
  }));

  function runtimeHealthCheck(embeddingModel) {
    if (settings.provider === 'gemini') {
      return geminiClient.runtimeHealth({
        apiKey: settings.geminiApiKey,
        chatModel: settings.cloudModel,
        embeddingBaseUrl: settings.ollamaBaseUrl,
        embeddingModel,
      });
    }
    return ollamaClient.runtimeHealth({
      baseUrl: settings.ollamaBaseUrl,
      chatModel: settings.chatModel,
      embeddingModel,
    });
  }

  router.get('/health', asyncRoute(async (_req, res) => {
    await hydrateSettings();
    const [installed, discoveredCloud] = await Promise.all([
      installedOllamaNames(settings.ollamaBaseUrl),
      discoveredCloudNames(settings.geminiApiKey),
    ]);
    ensureInstalledChatModel(installed);
    const installedChatModels = [...new Set(installed.filter((name) => !isEmbeddingModelTag(name)))];
    const availableChatModels = [...new Set([...CHAT_MODELS, ...installedChatModels])];
    const availableCloudModels = [...new Set([...discoveredCloud, ...CLOUD_MODELS])];
    const response = {
      ok: true,
      tool: 'gpt',
      provider: settings.provider || 'ollama',
      configured: configured(settings),
      ready: false,
      checks: {},
      cloudModels: availableCloudModels,
      installedCloudModels: discoveredCloud,
      chatModels: availableChatModels,
      installedChatModels,
    };
    if (!response.configured) return res.json(response);
    const checks = await Promise.allSettled([
      store.initialize(settings.chatConnection),
      corpus.inspect(settings.indexConnection),
      Promise.resolve().then(() => runtimeHealthCheck(settings.embeddingModel)),
      store.listBenchmarks(),
    ]);
    const runtimeKey = settings.provider === 'gemini' ? 'gemini' : 'ollama';
    const names = ['chatDatabase', 'corpus', runtimeKey, 'benchmarks'];
    checks.forEach((result, index) => {
      response.checks[names[index]] = result.status === 'fulfilled'
        ? { status: 'ready', details: result.value }
        : { status: 'error', error: safeError(result.reason) };
    });
    if (settings.provider === 'gemini') {
      const embedInfo = response.checks.gemini?.details?.embeddingModel;
      response.checks.ollama = {
        status: 'not_configured',
        details: {
          embeddingModel: embedInfo,
          embeddingRole: 'required_for_local_embeddings',
          embeddingAvailable: Boolean(embedInfo?.installed),
        },
      };
    }
    const contractModel = response.checks.corpus?.details?.contract?.embeddingModel;
    if (contractModel && contractModel !== settings.embeddingModel) {
      const updated = await runtimeHealthCheck(contractModel).catch(() => null);
      if (updated) response.checks[runtimeKey] = { status: 'ready', details: updated };
    }
    response.ready = checks.slice(0, 3).every((result) => result.status === 'fulfilled') &&
      Boolean(response.checks[runtimeKey]?.details?.chatModel?.installed && response.checks[runtimeKey]?.details?.embeddingModel?.installed);
    return res.json(response);
  }));

  async function requireReady(_req, res, next) {
    await hydrateSettings();
    if (!configured(settings)) return res.status(409).json({ ok: false, error: 'Complete GPT Setup and configure your local or Gemini API model first.' });
    return next();
  }

  router.get('/conversations', requireReady, asyncRoute(async (req, res) => {
    await store.initialize(settings.chatConnection);
    const query = String(req.query?.q || '').trim();
    const list = query
      ? await store.listConversations({ query })
      : await store.listConversations();
    res.json({ ok: true, conversations: list });
  }));
  router.post('/conversations', requireReady, asyncRoute(async (req, res) => {
    await store.initialize(settings.chatConnection);
    res.status(201).json({ ok: true, conversation: await store.createConversation(req.body?.title) });
  }));
  router.patch('/conversations/:id', requireReady, asyncRoute(async (req, res) => {
    await store.initialize(settings.chatConnection);
    res.json({ ok: true, conversation: await store.renameConversation(req.params.id, req.body?.title) });
  }));
  router.delete('/conversations/:id', requireReady, asyncRoute(async (req, res) => {
    await store.initialize(settings.chatConnection);
    res.json({ ok: true, deleted: await store.deleteConversation(req.params.id) });
  }));
  router.get('/conversations/:id/messages', requireReady, asyncRoute(async (req, res) => {
    await store.initialize(settings.chatConnection);
    res.json({ ok: true, conversation: await store.getConversation(req.params.id) });
  }));

  async function streamTurn(req, res, { conversationId, question, reuseUserMessage = false }) {
    const content = String(question || '').trim();
    if (!content || content.length > 12000) return res.status(400).json({ ok: false, error: 'Message must contain between 1 and 12,000 characters.' });
    await store.initialize(settings.chatConnection);
    await corpus.configure(settings.indexConnection);
    const context = await store.recentContext(conversationId);
    const { turnId } = await store.beginTurn(conversationId, content, { reuseUserMessage });
    const controller = new AbortController();
    activeTurns.set(turnId, controller);
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const emit = (type, payload = {}) => {
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify({ type, turnId, ...payload })}\n`);
    };
    const abortOnDisconnect = () => { if (!res.writableEnded) controller.abort(); };
    req.once('aborted', abortOnDisconnect);
    res.once('close', abortOnDisconnect);
    emit('status', { stage: 'queued', message: 'Starting Datta Swami GPT' });
    try {
      const result = await research.run({ turnId, question: content, context, settings, signal: controller.signal, emit });
      const activeModel = result.modelTag || (settings.provider === 'gemini' ? settings.cloudModel : settings.chatModel);
      const completed = await store.completeTurn({
        turnId, conversationId, answer: result.answer, memory: result.memory, modelTag: activeModel,
        evidence: result.sources || [], stats: result.stats, suggestedTitle: result.suggestedTitle || '', originalQuestion: content,
      });
      emit('answer', { message: { id: completed.assistantMessageId, role: 'assistant', content: result.answer, turnId,
        sources: result.sources || [], researchDetails: result.stats || {} } });
      emit('sources', { sources: result.sources || [] });
      emit('done', { stats: result.stats, objective: result.objective, probes: result.probes || [] });
    } catch (error) {
      const cancelled = error?.name === 'AbortError' || controller.signal.aborted;
      await store.failTurn(turnId, cancelled ? 'cancelled' : 'failed', safeError(error)).catch(() => undefined);
      emit('error', { error: cancelled ? 'Response cancelled' : safeError(error), cancelled });
    } finally {
      activeTurns.delete(turnId);
      if (settings.provider !== 'gemini' && settings.unloadAfterTurn && activeTurns.size === 0 && typeof ollamaClient.unload === 'function') {
        await ollamaClient.unload({ baseUrl: settings.ollamaBaseUrl, model: settings.chatModel }).catch(() => undefined);
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }

  router.post('/conversations/:id/messages', requireReady, (req, res, next) => {
    streamTurn(req, res, { conversationId: req.params.id, question: req.body?.content }).catch(next);
  });

  router.post('/conversations/:id/messages/:messageId/edit', requireReady, (req, res, next) => {
    Promise.resolve().then(async () => {
      const content = String(req.body?.content || '').trim();
      if (!content || content.length > 12000) {
        return res.status(400).json({ ok: false, error: 'Message must contain between 1 and 12,000 characters.' });
      }
      await store.initialize(settings.chatConnection);
      await store.truncateFromMessage(req.params.id, req.params.messageId);
      return streamTurn(req, res, { conversationId: req.params.id, question: content, reuseUserMessage: false });
    }).catch(next);
  });

  router.post('/turns/:id/cancel', requireReady, asyncRoute(async (req, res) => {
    const controller = activeTurns.get(req.params.id);
    if (!controller) return res.status(404).json({ ok: false, error: 'Active turn not found' });
    controller.abort();
    return res.json({ ok: true, cancelled: req.params.id });
  }));

  router.post('/turns/:id/regenerate', requireReady, (req, res, next) => {
    Promise.resolve().then(async () => {
      await store.initialize(settings.chatConnection);
      const conversationId = await store.turnConversation(req.params.id);
      const question = typeof store.turnQuestion === 'function'
        ? await store.turnQuestion(req.params.id, conversationId)
        : await store.latestUserQuestion(conversationId);
      return streamTurn(req, res, { conversationId, question, reuseUserMessage: true });
    }).catch(next);
  });

  router.get('/sources/:sourceId', requireReady, asyncRoute(async (req, res) => {
    await corpus.configure(settings.indexConnection);
    const passageIndex = req.query.passageIndex == null || req.query.passageIndex === '' ? null : Number(req.query.passageIndex);
    const start = req.query.start == null || req.query.start === '' ? null : Number(req.query.start);
    const end = req.query.end == null || req.query.end === '' ? null : Number(req.query.end);
    res.json({ ok: true, source: await corpus.getSource(req.params.sourceId, passageIndex, start, end) });
  }));

  router.get('/benchmarks', requireReady, asyncRoute(async (_req, res) => {
    await store.initialize(settings.chatConnection);
    res.json({ ok: true, benchmarks: await store.listBenchmarks() });
  }));
  router.post('/benchmarks', requireReady, asyncRoute(async (req, res) => {
    await store.initialize(settings.chatConnection);
    const installed = await installedOllamaNames(settings.ollamaBaseUrl);
    if (!isAllowedChatModel(req.body?.modelTag, installed) && !isAllowedCloudModel(req.body?.modelTag)) {
      return res.status(400).json({ ok: false, error: 'Unsupported benchmark model tag' });
    }
    res.status(201).json({ ok: true, benchmark: await store.saveBenchmark(req.body) });
  }));

  router.use((error, _req, res, _next) => {
    if (res.headersSent) return res.end();
    return res.status(Number(error?.statusCode) || 500).json({ ok: false, error: safeError(error) });
  });
  app.use(basePath, router);
  const close = async () => {
    await Promise.allSettled([
      typeof store.close === 'function' ? store.close() : Promise.resolve(),
      typeof corpus.close === 'function' ? corpus.close() : Promise.resolve(),
    ]);
  };
  return { store, corpus, research, getSettings: () => settings, activeTurns, close };
}

module.exports = { registerGptRoutes, safeError, envSettings };
