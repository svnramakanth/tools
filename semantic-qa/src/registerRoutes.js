const { createHash } = require('node:crypto');
const { requireToolDep } = require('../requireToolDep');
const database = require('./database');
const ollama = require('./ollama');
const { createSyncManager, sanitizeError } = require('./syncManager');
const {
  createDeepSummaryManager,
  DEFAULT_DEEP_PARALLEL_REQUESTS,
  MAX_DEEP_PARALLEL_REQUESTS,
  DEFAULT_DEEP_RECORDS,
  MAX_DEEP_RECORDS,
  DEFAULT_DEEP_REQUEST_TIMEOUT_MS,
  MAX_DEEP_REQUEST_TIMEOUT_MS,
} = require('./deepSummaryManager');
const { reconstructDocument, mapDocumentHighlights } = require('./documentService');
const { createDistanceSearchService } = require('./distanceSearchService');
const { hasParadeSearch, resolveEffectiveLanguages, resolveQueryEmbeddingCached, searchParadeHybrid } = require('./paradeSearch');
const { LRUCache } = require('./distanceSearch');
const { mixWebsiteResults, mixDistanceWebsiteResults, mixSemanticWebsiteResults } = require('./websiteResultMixing');
const { DISCOURSE_ARCHIVE, matchesSourceType } = require('./sourceScope');
const sourceTypes = require('./sourceTypes.json');
const {
  collectDbNuances,
  collectLocalGpuTelemetry,
  collectLocalGpuJob,
  fetchRemoteProductionSnapshot,
} = require('./indexMonitor');
const { isLoopbackHost } = require('../../src/localAuth');
const {
  buildLexicalQuery,
  buildQueryEmbeddingText,
  buildSearchResponse,
  embeddingFormatForModel,
  rerankPassageMatches,
  rerankTextMatches,
  NO_MATCH_MESSAGE,
  RETRIEVAL_SCHEMA_VERSION,
  isAnswerUnitSchemaVersion,
} = require('./core');
const {
  buildSemanticSummary,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_RECORDS,
  filterRelevantMatches,
  MAX_LINES,
  MAX_RECORDS,
  SUMMARY_MODE,
} = require('./semanticSummary');

const express = requireToolDep('express');
const { z } = requireToolDep('zod');
const SEARCH_THRESHOLD = 0.08;
const SEMANTIC_MODEL_KEEP_ALIVE = '30m';
const SEMANTIC_RESULT_TTL_MS = 60000;
const { sha256 } = require('./corpusStructure');

const ConnectionSchema = z.object({
  connectionString: z.string().optional().default(''),
  host: z.string().optional().default('127.0.0.1'),
  port: z.coerce.number().int().positive().max(65535).optional().default(5432),
  user: z.string().optional().default(''),
  password: z.string().optional().default(''),
  database: z.string().optional().default('postgres'),
  sslMode: z.enum(['disable', 'prefer', 'require', 'verify-full', 'no-verify']).optional().default('prefer'),
}).refine((value) => Boolean(value.connectionString.trim() || (value.host.trim() && value.user.trim() && value.database.trim())), {
  message: 'Provide a connection string or host, user, and database',
});

const MappingSchema = z.object({
  schema: z.string().min(1),
  table: z.string().min(1),
  idColumn: z.string().min(1),
  questionColumn: z.string().min(1),
  answerColumn: z.string().min(1),
  metadataColumns: z.array(z.string()).default([]),
  groupColumn: z.string().nullable().optional(),
  orderColumn: z.string().nullable().optional(),
});

const OllamaSchema = z.object({
  ollamaBaseUrl: z.string().url().default('http://127.0.0.1:11434'),
  model: z.string().trim().min(1).default('bge-m3'),
});

const SummaryModelSchema = z.object({
  summaryModel: z.string().trim().min(1).default('gemma3:4b'),
  deepSummaryModel: z.enum([
    'qwen2.5:7b',
    'qwen2.5:7b-instruct',
    'llama3.1:8b',
    'llama3.1:8b-instruct',
    'qwen3:14b-q8_0',
    'qwen3:14b-q4_K_M',
  ]).default('qwen2.5:7b'),
  hardwarePreference: z.enum(['auto', 'gpu', 'cpu']).default('auto'),
});

function parseOrReply(schema, body, res) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const error = parsed.error.issues
      .map((issue) => `${issue.path.length ? issue.path.join('.') : 'request'}: ${issue.message}`)
      .join('; ');
    res.status(400).json({ ok: false, error, details: parsed.error.flatten() });
    return null;
  }
  return parsed.data;
}

function routeError(res, error, status = 500) {
  const code = error?.code === 'SYNC_ACTIVE' ? 409 : status;
  return res.status(code).json({ ok: false, error: sanitizeError(error) });
}

async function diagnosticCheck(callback) {
  try {
    return { status: 'ready', details: await callback() };
  } catch (error) {
    return { status: 'error', error: sanitizeError(error) };
  }
}

function indexCompatibility(status) {
  const corpus = status?.corpus;
  if (!status?.initialized || !corpus) return { requiresRebuild: false, rebuildReasons: [] };
  const rebuildReasons = [];
  const expectedEmbeddingFormat = embeddingFormatForModel(corpus.embeddingModel);
  if (corpus.embeddingFormatVersion !== expectedEmbeddingFormat) {
    rebuildReasons.push(`embedding format ${corpus.embeddingFormatVersion || 'unknown'} is outdated (expected ${expectedEmbeddingFormat})`);
  }
  if (corpus.retrievalSchemaVersion !== RETRIEVAL_SCHEMA_VERSION) {
    rebuildReasons.push(`retrieval format ${corpus.retrievalSchemaVersion || 'unknown'} is outdated (expected ${RETRIEVAL_SCHEMA_VERSION})`);
  }
  if (Number(status.recordCount) > 0 && Number(status.passageCount) === 0) {
    rebuildReasons.push('the answer-passage index is empty');
  }
  if (!corpus.embeddingModelDigest) {
    rebuildReasons.push('the index does not record an immutable embedding-model digest');
  }
  return { requiresRebuild: rebuildReasons.length > 0, rebuildReasons };
}

function registerSemanticQaRoutes(app, { basePath = '/api/tools/semantic-qa', deps = {} } = {}) {
  const db = deps.database || database;
  const embedding = deps.ollama || ollama;
  const distanceEngine = deps.distanceSearch || createDistanceSearchService({
    useEnglish: process.env.SEMANTIC_QA_DISTANCE_PROFILE !== 'classic',
  });
  const distanceResults = new WeakMap();
  const semanticResults = new LRUCache(20);
  const publicIndexUrl = String(deps.publicIndexUrl ?? process.env.SEMANTIC_QA_PUBLIC_INDEX_URL ?? '').trim();
  if (publicIndexUrl && !/^postgres(?:ql)?:\/\//iu.test(publicIndexUrl)) {
    throw new Error('SEMANTIC_QA_PUBLIC_INDEX_URL must be a PostgreSQL connection URL.');
  }
  const publicOllamaUrl = process.env.SEMANTIC_QA_PUBLIC_OLLAMA_URL || 'http://127.0.0.1:11434';
  const localIndexUrl = String(process.env.SEMANTIC_QA_LOCAL_INDEX_URL || '').trim();
  const localSourceUrl = String(process.env.SEMANTIC_QA_LOCAL_SOURCE_URL || '').trim();
  const localIndex = !publicIndexUrl && Boolean(localIndexUrl && localSourceUrl);
  const websiteSnapshot = process.env.SEMANTIC_QA_LOCAL_WEBSITE_SNAPSHOT === '1';
  const previousIndexUrl = websiteSnapshot ? String(process.env.SEMANTIC_QA_LOCAL_PREVIOUS_INDEX_URL || '').trim() : '';
  if (websiteSnapshot && (!localIndex || [localSourceUrl, localIndexUrl, previousIndexUrl]
    .filter(Boolean).some((url) => !isLoopbackHost(new URL(url).hostname)))) {
    throw new Error('The restored website corpus requires loopback-only source and index connections.');
  }
  const localEmbeddingModel = 'bge-m3';
  const localEmbeddingDimension = 1024;
  const deepSearchFlag = process.env.SEMANTIC_QA_DEEP_SEARCH_ENABLED;
  const deepSearchEnabled = !publicIndexUrl && (deps.deepSearchEnabled ?? (deepSearchFlag === '1'
    || (process.env.NODE_ENV !== 'production' && deepSearchFlag !== '0')));
  const probeEmbedding = async (config) => {
    const model = await embedding.testOllama(config);
    if (localIndex && model.dimension !== localEmbeddingDimension) {
      throw new Error('The local index requires BGE-M3 with 1,024 dimensions.');
    }
    return model;
  };
  const prepareDistance = async (connection) => {
    if (distanceEngine.prepare && db.withDistancePool) {
      // Idle database sockets still close independently of the lexical caches.
      await db.withDistancePool(connection, pool => distanceEngine.prepare(pool), { keepWarm: true });
    }
  };
  const syncManager = deps.syncManager || createSyncManager({ db, embed: embedding.embedTexts, probe: probeEmbedding,
    onIndexCommitted: (connection) => {
      distanceEngine.invalidate?.();
      return prepareDistance(connection);
    } });
  const deepSummaryManager = deps.deepSummaryManager || createDeepSummaryManager({
    requireThinking: embedding.requireThinkingModel,
    planProbes: embedding.planDeepSearchProbes,
    adjudicate: embedding.adjudicateTeachingUnits,
    inspectHardware: embedding.getOllamaHardware,
  });
  const router = express.Router();
  const publicPaths = new Set(['/search', '/documents/list', '/documents/get']);
  if (publicIndexUrl) {
    router.use((req, res, next) => {
      if (req.method === 'GET' && ['/health', '/capabilities', '/index/status'].includes(req.path)) return next();
      if (req.method === 'POST' && publicPaths.has(req.path)) return next();
      return res.status(404).json({ ok: false, error: 'Endpoint unavailable.' });
    });
  }
  router.use(express.json({ limit: '2mb' }));
  if (publicIndexUrl) {
    router.use((req, _res, next) => {
      if (publicPaths.has(req.path)) {
        req.body = { ...req.body, indexConnection: { connectionString: publicIndexUrl }, ollamaBaseUrl: publicOllamaUrl };
      }
      next();
    });
  }
  if (localIndex) {
    const { mapping } = websiteSnapshot ? require('../scripts/websiteCorpus') : require('../scripts/universalV5Config');
    const indexConnection = { connectionString: localIndexUrl };
    const sourceConnection = { connectionString: localSourceUrl };
    router.use(async (req, res, next) => {
      if (websiteSnapshot && !isLoopbackHost(String(req.socket.remoteAddress || '').replace(/^::ffff:/u, ''))) {
        return res.status(403).json({ ok: false, error: 'This corpus is available only on the local machine.' });
      }
      if (req.method === 'POST') {
        req.body = { ...req.body, indexConnection, sourceConnection };
        if (websiteSnapshot) {
          req.body.ollamaBaseUrl = 'http://127.0.0.1:11434';
          if (previousIndexUrl && publicPaths.has(req.path)) {
            const status = await db.getSearchIndexStatus(indexConnection).catch(() => null);
            if (!status?.recordCount || indexCompatibility(status).requiresRebuild) {
              req.body.indexConnection = { connectionString: previousIndexUrl };
              res.locals.previousIndex = true;
            } else {
              res.locals.searchIndexStatus = status;
            }
          }
        }
        if (req.path.startsWith('/source/')) req.body.connection = sourceConnection;
        if (req.path === '/index/test') req.body.connection = indexConnection;
        if (['/diagnostics', '/ollama/test', '/index/initialize', '/sync'].includes(req.path)) {
          req.body.model = localEmbeddingModel;
        }
        if (req.path === '/sync') req.body.mapping = mapping;
      }
      next();
    });
  }

  router.get('/health', (_req, res) => res.json({ ok: true, tool: 'semantic-qa' }));
  router.get('/capabilities', (_req, res) => res.json({
    ok: true, serverIndex: Boolean(publicIndexUrl), deepSearchEnabled, ...(localIndex ? { localIndex: true } : {}),
    ...(websiteSnapshot ? { websiteSnapshot: true } : {}),
  }));
  if (publicIndexUrl) {
    router.get('/index/status', async (_req, res) => {
      const connection = { connectionString: publicIndexUrl };
      try {
        const [status, run] = await Promise.all([
          db.getSearchIndexStatus(connection, { countPassages: true }),
          db.getLatestIndexRun(connection),
        ]);
        res.setHeader('Cache-Control', 'no-store');
        res.json({
          ok: true,
          ready: status.initialized && status.recordCount > 0 && !indexCompatibility(status).requiresRebuild,
          recordCount: status.recordCount || 0,
          passageCount: status.passageCount || 0,
          embeddingModel: status.corpus?.embeddingModel || null,
          embeddingDimension: status.corpus?.embeddingDimension || null,
          lastSyncedAt: status.corpus?.lastSyncedAt || null,
          run,
        });
      } catch {
        res.status(503).json({ ok: false, error: 'Index status is temporarily unavailable.' });
      }
    });
  }

  router.post('/diagnostics', async (req, res) => {
    const ollamaInput = OllamaSchema.safeParse(req.body || {});
    const summaryInput = SummaryModelSchema.safeParse(req.body || {});
    const sourceInput = ConnectionSchema.safeParse(req.body?.sourceConnection || {});
    const indexInput = ConnectionSchema.safeParse(req.body?.indexConnection || {});
    const [ollamaCheck, summaryCheck, sourceCheck, indexCheck] = await Promise.all([
      ollamaInput.success
        ? diagnosticCheck(() => embedding.testOllama({ baseUrl: ollamaInput.data.ollamaBaseUrl, model: ollamaInput.data.model }))
        : Promise.resolve({ status: 'not_configured', error: 'Ollama URL and model are required.' }),
      ollamaInput.success && summaryInput.success && typeof embedding.requireThinkingModel === 'function'
        ? diagnosticCheck(() => embedding.requireThinkingModel({
          baseUrl: ollamaInput.data.ollamaBaseUrl,
          model: summaryInput.data.deepSummaryModel,
          hardwarePreference: summaryInput.data.hardwarePreference,
        }))
        : Promise.resolve({ status: 'not_configured', error: 'A reasoning-capable Qwen model is required for Deep Search.' }),
      sourceInput.success
        ? diagnosticCheck(() => db.testPostgresConnection(sourceInput.data))
        : Promise.resolve({ status: 'not_configured', error: 'Source PostgreSQL connection is not configured.' }),
      indexInput.success
        ? diagnosticCheck(() => db.testIndexConnection(indexInput.data))
        : Promise.resolve({ status: 'not_configured', error: 'Index PostgreSQL connection is not configured.' }),
    ]);
    res.json({
      ok: true,
      checks: {
        api: { status: 'ready', details: { tool: 'semantic-qa' } },
        ollama: ollamaCheck,
        summaryModel: summaryCheck,
        sourceDatabase: sourceCheck,
        indexDatabase: indexCheck,
      },
    });
  });

  router.post('/source/test', async (req, res) => {
    const data = parseOrReply(z.object({ connection: ConnectionSchema }), req.body, res);
    if (!data) return;
    try {
      res.json({ ok: true, connection: await db.testPostgresConnection(data.connection) });
    } catch (error) { routeError(res, error); }
  });

  router.post('/source/catalog', async (req, res) => {
    const data = parseOrReply(z.object({ connection: ConnectionSchema }), req.body, res);
    if (!data) return;
    try {
      res.json({ ok: true, schemas: await db.discoverSourceCatalog(data.connection) });
    } catch (error) { routeError(res, error); }
  });

  router.post('/index/test', async (req, res) => {
    const data = parseOrReply(z.object({ connection: ConnectionSchema }), req.body, res);
    if (!data) return;
    try {
      res.json({ ok: true, connection: await db.testIndexConnection(data.connection) });
    } catch (error) { routeError(res, error); }
  });

  router.post('/ollama/test', async (req, res) => {
    const data = parseOrReply(OllamaSchema, req.body, res);
    if (!data) return;
    try {
      res.json(await embedding.testOllama({ baseUrl: data.ollamaBaseUrl, model: data.model }));
    } catch (error) { routeError(res, error); }
  });

  router.post('/ollama/hardware', async (req, res) => {
    const data = parseOrReply(z.object({
      ollamaBaseUrl: z.string().url().default('http://127.0.0.1:11434'),
      model: z.string().trim().min(1).default('gemma3:4b'),
    }), req.body, res);
    if (!data) return;
    if (typeof embedding.getOllamaHardware !== 'function') return res.status(501).json({ ok: false, error: 'Ollama hardware detection is unavailable' });
    try {
      res.json({ ok: true, hardware: await embedding.getOllamaHardware({ baseUrl: data.ollamaBaseUrl, model: data.model }) });
    } catch (error) { routeError(res, error); }
  });

  router.post('/index/initialize', async (req, res) => {
    const schema = z.object({ indexConnection: ConnectionSchema }).extend(OllamaSchema.shape);
    const data = parseOrReply(schema, req.body, res);
    if (!data) return;
    try {
      const model = await probeEmbedding({ baseUrl: data.ollamaBaseUrl, model: data.model });
      const result = await db.initializeIndex(data.indexConnection, {
        model: data.model,
        modelDigest: model.digest,
        dimension: model.dimension,
        ollamaBaseUrl: data.ollamaBaseUrl,
      });
      res.json({ ok: true, model, ...result });
    } catch (error) { routeError(res, error); }
  });

  router.post('/index/status', async (req, res) => {
    const data = parseOrReply(z.object({ indexConnection: ConnectionSchema }), req.body, res);
    if (!data) return;
    try {
      const status = await db.getIndexStatus(data.indexConnection);
      if (status?.recentRuns?.length) {
        for (const run of status.recentRuns) {
          if (['running', 'queued'].includes(run.status) && !syncManager.get(run.id)) {
            try {
              await db.withPool(data.indexConnection, async (pool) => {
                const client = await pool.connect();
                try {
                  if (!await db.tryIndexWriteLock(client)) return;
                  const updated = await client.query(
                    "UPDATE semantic_qa.sync_runs SET status = 'cancelled', error = COALESCE(error, 'Interrupted by server restart'), finished_at = COALESCE(finished_at, now()) WHERE id = $1 AND status IN ('running', 'queued')",
                    [run.id]
                  );
                  if (!updated.rowCount) return;
                  run.status = 'cancelled';
                  run.error ||= 'Interrupted by server restart';
                  if (run.mode !== 'rebuild') await db.dropSyncStage(client, db.stageNames(run.id));
                } finally {
                  client.release();
                }
              });
            } catch { /* ignore cleanup error */ }
          }
        }
      }
      res.json({ ok: true, ...status, ...indexCompatibility(status) });
    } catch (error) { routeError(res, error); }
  });

  router.post('/index/nuances', async (req, res) => {
    const data = parseOrReply(z.object({ indexConnection: ConnectionSchema }), req.body, res);
    if (!data) return;
    try {
      const report = await db.withPool(data.indexConnection, (pool) => collectDbNuances(pool));
      res.json({ ok: true, report });
    } catch (error) { routeError(res, error); }
  });

  router.get('/index/live-monitor', async (req, res) => {
    const remoteIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/u, '');
    if (remoteIp && !isLoopbackHost(remoteIp)) {
      return res.status(403).json({ ok: false, error: 'Live index telemetry is available on loopback only.' });
    }
    const force = req.query?.force === '1' || req.query?.force === 'true';
    const includeRemote = req.query?.remote !== '0';
    const ollamaUrl = String(req.query?.ollamaBaseUrl || 'http://127.0.0.1:11434').trim();
    try {
      const [localTelemetry, gpuJob, production] = await Promise.all([
        collectLocalGpuTelemetry(ollamaUrl),
        collectLocalGpuJob(),
        includeRemote ? fetchRemoteProductionSnapshot({ force }) : Promise.resolve(null),
      ]);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        timestamp: new Date().toISOString(),
        localTelemetry,
        gpuJob,
        production,
      });
    } catch (error) { routeError(res, error); }
  });

  router.post('/documents/list', async (req, res) => {
    const data = parseOrReply(z.object({
      indexConnection: ConnectionSchema,
      query: z.string().max(500).optional().default(''),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(10).max(100).default(50),
      sourceType: z.enum(Object.keys(sourceTypes)).optional(),
    }), req.body, res);
    if (!data) return;
    try {
      const options = websiteSnapshot ? { ...data, sourceType: data.sourceType || 'all' } : data;
      res.json({ ok: true, ...await db.listDocuments(data.indexConnection, options) });
    }
    catch (error) { routeError(res, error); }
  });

  router.post('/documents/get', async (req, res) => {
    const data = parseOrReply(z.object({
      indexConnection: ConnectionSchema,
      reference: z.string().trim().min(1).max(500),
      highlights: z.array(z.object({
        sourceId: z.string().trim().min(1).max(500),
        start: z.coerce.number().int().min(0),
        end: z.coerce.number().int().positive(),
        textHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
        expectedText: z.string().max(100000).optional(),
        label: z.string().max(200).optional(),
        evidenceNumber: z.coerce.number().int().positive().optional(),
      })).max(100).optional().default([]),
    }), req.body, res);
    if (!data) return;
    try {
      const records = await db.getDocumentRecords(data.indexConnection, data.reference);
      if (!records.length) return res.status(404).json({ ok: false, error: 'Source document not found' });
      const document = reconstructDocument(records);
      const highlights = mapDocumentHighlights(document, data.highlights);
      res.json({ ok: true, document: { ...document, highlights,
        unverifiedHighlights: (data.highlights?.length || 0) - highlights.length } });
    } catch (error) { routeError(res, error); }
  });

  router.post('/sync', async (req, res) => {
    const schema = z.object({
      sourceConnection: ConnectionSchema,
      indexConnection: ConnectionSchema,
      mapping: MappingSchema,
      mode: z.enum(['incremental', 'rebuild']).default('incremental'),
      fetchSize: z.coerce.number().int().min(25).max(1000).default(250),
      embeddingBatchSize: z.coerce.number().int().min(1).max(64).default(32),
    }).extend(OllamaSchema.shape);
    const data = parseOrReply(schema, req.body, res);
    if (!data) return;
    try {
      db.validateMapping(data.mapping);
      res.status(202).json({ ok: true, job: syncManager.start({ ...data, reuseCheckpoint: websiteSnapshot }) });
    } catch (error) { routeError(res, error, 400); }
  });

  router.post('/index/runs/:jobId', async (req, res) => {
    const data = parseOrReply(z.object({ indexConnection: ConnectionSchema }), req.body, res);
    if (!data) return;
    try {
      const run = await db.getIndexRun(data.indexConnection, req.params.jobId);
      if (!run) return res.status(404).json({ ok: false, error: 'Index run not found' });
      const live = syncManager.get(run.id);
      res.json({ ok: true, run: live ? { ...run, logs: live.logs } : run });
    } catch (error) { routeError(res, error); }
  });

  async function readExternalSyncJob(jobId) {
    const connUrl = localIndex ? localIndexUrl : (publicIndexUrl || '');
    if (!connUrl) return null;
    try {
      const conn = { connectionString: connUrl };
      const run = await db.getIndexRun(conn, jobId);
      if (!run) return null;
      let passages = 0;
      let discoveryPassages = 0;
      let stageRecords = 0;
      if (run.mode === 'rebuild' && ['running', 'queued'].includes(run.status)) {
        await db.withPool(conn, async (pool) => {
          const { rows: [counts] } = await pool.query(`
            SELECT
              CASE WHEN to_regclass('semantic_qa.records_stage_rebuild') IS NOT NULL
                THEN (SELECT count(*)::int FROM semantic_qa.records_stage_rebuild) ELSE 0 END AS recs,
              CASE WHEN to_regclass('semantic_qa.passages_stage_rebuild') IS NOT NULL
                THEN (SELECT count(*)::int FROM semantic_qa.passages_stage_rebuild) ELSE 0 END AS pass,
              CASE WHEN to_regclass('semantic_qa.discovery_stage_rebuild') IS NOT NULL
                THEN (SELECT count(*)::int FROM semantic_qa.discovery_stage_rebuild) ELSE 0 END AS disc
          `);
          stageRecords = Number(counts?.recs || 0);
          passages = Number(counts?.pass || 0);
          discoveryPassages = Number(counts?.disc || 0);
        });
      }
      const total = Number(run.total || 0);
      const processed = Number(run.processed || 0);
      const percent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
      const externalLogPath = String(process.env.SEMANTIC_QA_EXTERNAL_SYNC_LOG || '').trim();
      let externalLogs = null;
      if (externalLogPath) {
        try {
          const fsSync = require('node:fs');
          if (fsSync.existsSync(externalLogPath)) {
            externalLogs = fsSync.readFileSync(externalLogPath, 'utf8').trim().split(/\r?\n/).slice(-80);
          }
        } catch { /* fallback to summary log */ }
      }
      return {
        id: run.id,
        mode: run.mode,
        status: run.status,
        processed,
        changed: Number(run.changed || 0),
        total,
        percent,
        passages,
        discoveryPassages,
        reusedEmbeddings: 0,
        error: run.error || null,
        createdAt: run.startedAt,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt || null,
        logs: externalLogs?.length ? externalLogs : [
          `[${run.startedAt || new Date().toISOString()}] Rebuild running (${processed}/${total} docs committed to stage, ${stageRecords} fetched, ${passages} answer passages embedded, ${discoveryPassages} discovery passages embedded).`,
        ],
      };
    } catch {
      return null;
    }
  }

  router.get('/sync/:jobId', async (req, res) => {
    const job = syncManager.get(req.params.jobId) || await readExternalSyncJob(req.params.jobId);
    if (!job) return res.status(404).json({ ok: false, error: 'Synchronization job not found' });
    res.json({ ok: true, job });
  });

  router.post('/sync/:jobId/cancel', async (req, res) => {
    let job = syncManager.cancel(req.params.jobId);
    if (!job) {
      const indexConnection = req.body?.indexConnection;
      if (indexConnection) {
        try {
          await db.withPool(indexConnection, async (pool) => {
            const client = await pool.connect();
            try {
              if (!await db.tryIndexWriteLock(client)) throw Object.assign(new Error('This job is running in another process.'), { code: 'SYNC_ACTIVE' });
              const { rows: [run] } = await client.query(`
                UPDATE semantic_qa.sync_runs
                SET status = 'cancelled', error = 'Synchronization cancelled by user', finished_at = now()
                WHERE id = $1 AND status IN ('queued', 'running')
                RETURNING id, mode, processed, changed, total, started_at, finished_at
              `, [req.params.jobId]);
              if (!run) return;
              if (run.mode !== 'rebuild') await db.dropSyncStage(client, db.stageNames(req.params.jobId));
              job = {
                id: run.id,
                mode: run.mode,
                status: 'cancelled',
                processed: Number(run.processed),
                changed: Number(run.changed),
                total: Number(run.total),
                error: 'Synchronization cancelled by user',
                logs: [`[${new Date().toISOString()}] Synchronization cancelled by user`],
                createdAt: run.started_at,
                finishedAt: run.finished_at,
              };
            } finally {
              client.release();
            }
          });
        } catch (error) {
          if (error.code === 'SYNC_ACTIVE') return routeError(res, error);
        }
      }
    }
    if (!job) return res.status(404).json({ ok: false, error: 'Synchronization job not found' });
    res.json({ ok: true, job });
  });

  router.get('/sync/:jobId/events', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    if (syncManager.subscribe(req.params.jobId, res)) {
      req.on('close', () => syncManager.unsubscribe(req.params.jobId, res));
      return;
    }
    const initial = await readExternalSyncJob(req.params.jobId);
    if (!initial) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Synchronization job not found' })}\n\n`);
      return res.end();
    }
    const sendJob = (snapshot) => {
      const eventName = snapshot.status === 'completed' ? 'completed'
        : snapshot.status === 'failed' ? 'failed'
          : snapshot.status === 'cancelled' ? 'cancelled' : 'progress';
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(snapshot)}\n\n`);
      return eventName !== 'progress';
    };
    if (sendJob(initial)) return res.end();
    const timer = setInterval(async () => {
      const next = await readExternalSyncJob(req.params.jobId);
      if (!next || sendJob(next)) {
        clearInterval(timer);
        res.end();
      }
    }, 5000);
    req.on('close', () => clearInterval(timer));
  });

  router.get('/deep-summary/:jobId', (req, res) => {
    const job = deepSummaryManager.get(req.params.jobId);
    if (!job) return res.status(404).json({ ok: false, error: 'Deep summary job not found' });
    res.json({ ok: true, job });
  });

  router.post('/deep-summary/:jobId/cancel', (req, res) => {
    const job = deepSummaryManager.cancel(req.params.jobId);
    if (!job) return res.status(404).json({ ok: false, error: 'Deep summary job not found' });
    res.json({ ok: true, job });
  });

  router.get('/deep-summary/:jobId/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    if (!deepSummaryManager.subscribe(req.params.jobId, res)) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Deep summary job not found' })}\n\n`);
      return res.end();
    }
    req.on('close', () => deepSummaryManager.unsubscribe(req.params.jobId, res));
  });

  router.post('/search', async (req, res) => {
    const schema = z.object({
      indexConnection: ConnectionSchema,
      ollamaBaseUrl: z.string().url().default('http://127.0.0.1:11434'),
      question: z.string().trim().min(1).max(20000),
      searchMode: z.enum(['semantic', 'search', 'distance']).default('semantic'),
      topK: z.coerce.number().int().min(1).max(100).optional(),
      threshold: z.coerce.number().min(-1).max(1).default(0.60),
      sourceType: z.enum(websiteSnapshot ? Object.keys(sourceTypes) : ['all', 'discourse', 'qa']).default('all'),
      languages: z.array(z.string().max(40)).max(12).optional(),
      summary: z.object({
        enabled: z.boolean().default(false),
        mode: z.enum(['off', 'standard', 'deep']).optional(),
        model: z.string().trim().min(1).default('gemma3:4b'),
        deepModel: z.enum([
          'qwen2.5:7b',
          'qwen2.5:7b-instruct',
          'llama3.1:8b',
          'llama3.1:8b-instruct',
          'qwen3:14b-q8_0',
          'qwen3:14b-q4_K_M',
        ]).default('qwen2.5:7b'),
        deliberation: z.enum(['maximum', 'adaptive', 'fast']).default('fast'),
        maxRecords: z.coerce.number().int().min(1).max(MAX_RECORDS).default(DEFAULT_MAX_RECORDS),
        maxLines: z.coerce.number().int().min(1).max(MAX_LINES).default(DEFAULT_MAX_LINES),
        deepMaxRecords: z.coerce.number().int().min(1).max(MAX_DEEP_RECORDS).default(DEFAULT_DEEP_RECORDS),
        parallelRequests: z.coerce.number().int().min(1).max(4).default(1),
        requestTimeoutMs: z.coerce.number().int().min(60000).max(MAX_DEEP_REQUEST_TIMEOUT_MS).default(DEFAULT_DEEP_REQUEST_TIMEOUT_MS),
        hardwarePreference: z.enum(['auto', 'gpu', 'cpu']).default('auto'),
      }).optional().default({
        enabled: false,
        mode: 'off',
        model: 'gemma3:4b',
        deepModel: 'qwen2.5:7b',
        deliberation: 'fast',
        maxRecords: DEFAULT_MAX_RECORDS,
        maxLines: DEFAULT_MAX_LINES,
        deepMaxRecords: DEFAULT_DEEP_RECORDS,
        parallelRequests: 1,
        requestTimeoutMs: DEFAULT_DEEP_REQUEST_TIMEOUT_MS,
        hardwarePreference: 'auto',
      }),
    });
    const data = parseOrReply(schema, req.body, res);
    if (!data) return;
    try {
      const scope = websiteSnapshot && !res.locals.previousIndex && data.sourceType === 'discourse'
        ? DISCOURSE_ARCHIVE : data.sourceType;
      const effectiveLanguages = resolveEffectiveLanguages(data.languages, { defaultEnglish: Boolean(websiteSnapshot), query: data.question });
      const inSourceScope = (row) => matchesSourceType(scope, row);
      if (data.searchMode === 'distance') {
        const startedAt = performance.now();
        const targetLimit = Math.max(1, Math.min(100, Number(data.topK != null ? data.topK : 35)));
        const withSearchPool = db.withDistancePool || db.withPool;
        const includeReferences = websiteSnapshot && !res.locals.previousIndex;
        const search = async (pool) => {
          const corpus = res.locals.searchIndexStatus?.corpus || (pool && await db.getCorpus?.(pool).catch(() => null));
          if (corpus?.recordCount && !isAnswerUnitSchemaVersion(corpus.retrievalSchemaVersion)) {
            throw Object.assign(new Error('The search index is outdated. Run a full rebuild to update speaker attribution.'), { code: 'REBUILD_REQUIRED' });
          }
          const version = corpus?.updatedAt && JSON.stringify([corpus.updatedAt, corpus.lastSyncedAt, corpus.recordCount]);
          let entry = pool && distanceResults.get(pool);
          if (pool && version && entry?.version !== version) {
            entry = { version, results: new LRUCache(48) };
            distanceResults.set(pool, entry);
          }
          const key = JSON.stringify([data.question, targetLimit, scope, effectiveLanguages, includeReferences]);
          const cached = version && entry?.results.get(key);
          if (cached?.expiresAt > Date.now()) return cached.payload;

          const paradeAvailable = pool && await hasParadeSearch(pool).catch(() => false);
          let result;
          let references;
          if (paradeAvailable) {
            let vectorPromise = null;
            if (corpus?.embeddingModel && corpus?.embeddingDimension) {
              const embedText = buildQueryEmbeddingText(data.question, {
                model: corpus.embeddingModel,
                formatVersion: corpus.embeddingFormatVersion,
              });
              const embedCacheKey = `${corpus.embeddingModel}:${corpus.embeddingModelDigest || ''}:${corpus.embeddingFormatVersion || ''}:${embedText}`;
              vectorPromise = resolveQueryEmbeddingCached(embedCacheKey, () => embedding.embedTexts({
                baseUrl: data.ollamaBaseUrl,
                model: corpus.embeddingModel,
                texts: [embedText],
                timeoutMs: 4000,
                maxAttempts: 1,
                keepAlive: SEMANTIC_MODEL_KEEP_ALIVE,
              }).then((vecs) => (vecs?.[0]?.length === Number(corpus.embeddingDimension) ? vecs[0] : null))).catch(() => null);
            }
            [result, references] = await Promise.all([
              searchParadeHybrid(pool, {
                question: data.question,
                mode: 'distance',
                vectorPromise,
                sourceType: scope,
                languages: effectiveLanguages,
                defaultEnglish: Boolean(websiteSnapshot),
                publishedOnly: websiteSnapshot && !res.locals.previousIndex,
                limit: targetLimit,
                threshold: 0.49,
              }),
              includeReferences ? db.searchReferenceIndex(data.indexConnection, data.question, null, targetLimit, scope) : [],
            ]);
          } else {
            [result, references] = await Promise.all([
              distanceEngine.searchDistanceCorpus(pool, { query: data.question, limit: targetLimit, sourceType: scope }),
              includeReferences ? db.searchReferenceIndex(data.indexConnection, data.question, null, targetLimit, scope) : [],
            ]);
          }
          const scopedMatches = (result?.matches || []).filter(inSourceScope);
          const matches = includeReferences
            ? mixDistanceWebsiteResults(scopedMatches, references, data.question, targetLimit) : scopedMatches;
          const payload = { rankingProfile: result?.rankingProfile, rankingFallback: result?.rankingFallback,
            matches: matches.map(match => match.passageOffset ? { ...match, passageOffset: {
              ...match.passageOffset, textHash: sha256(match.passageOffset.text),
            } } : match) };
          if (version && matches.length && !result?.rankingFallback && !result?.timings?.fullTextPassageTimedOut) {
            entry.results.set(key, { payload, expiresAt: Date.now() + 60000 });
          }
          return payload;
        };
        const result = typeof withSearchPool === 'function'
          ? await withSearchPool.call(db, data.indexConnection, search) : await search(null);
        return res.json({
          ok: true,
          searchMode: 'distance',
          executionTimeMs: Math.round(performance.now() - startedAt),
          ...result,
          totalFound: result.matches.length,
          query: data.question,
        });
      }
      const summaryMode = data.summary.mode || (data.summary.enabled ? 'standard' : 'off');
      if (summaryMode === 'deep' && !deepSearchEnabled) {
        return res.status(403).json({ ok: false, error: 'Deep Search is disabled on this server.' });
      }
      const getSearchStatus = db.getSearchIndexStatus || db.getIndexStatus;
      const status = (summaryMode !== 'deep' && res.locals.searchIndexStatus)
        || await getSearchStatus(data.indexConnection, { countPassages: summaryMode === 'deep' });
      if (!status.initialized || !status.corpus || !status.recordCount) {
        const effectiveThreshold = data.searchMode === 'semantic' ? data.threshold : SEARCH_THRESHOLD;
        const deepSummaryJob = summaryMode === 'deep' ? deepSummaryManager.start({
          question: data.question,
          searchMode: data.searchMode,
          threshold: effectiveThreshold,
          matches: [],
          retrievalCoverage: { exhaustive: false, scannedPassages: 0, totalPassages: 0 },
          maxRecords: data.summary.deepMaxRecords,
          baseUrl: data.ollamaBaseUrl,
          model: data.summary.deepModel,
          parallelRequests: data.summary.parallelRequests,
          requestTimeoutMs: data.summary.requestTimeoutMs,
          hardwarePreference: data.summary.hardwarePreference,
        }) : null;
        return res.json({
          ok: true,
          searchMode: data.searchMode,
          effectiveThreshold,
          ...buildSearchResponse([], effectiveThreshold),
          ...(summaryMode === 'standard' ? {
            relevantMatches: [],
            summary: {
              status: 'not_available',
              mode: SUMMARY_MODE,
              reason: 'no_relevant_records',
              evidence: [],
            },
          } : {}),
          ...(deepSummaryJob ? { deepSummaryJob } : {}),
        });
      }
      const compatibility = indexCompatibility(status);
      const v4Available = status.corpus.retrievalSchemaVersion === 'passage-v4';
      const v8Available = status.corpus.retrievalSchemaVersion === 'answer-unit-v8'
        && Boolean(status.corpus.embeddingModelDigest)
        && Number(status.passageCount || 1) > 0;
      const roleAwareSelectionRequested = summaryMode === 'standard' || summaryMode === 'deep';
      if (compatibility.requiresRebuild && !v8Available && (!v4Available || roleAwareSelectionRequested)) {
        return res.status(409).json({
          ok: false,
          error: roleAwareSelectionRequested && v4Available
            ? 'Verbatim Selection and Deep Search are unavailable while the role-aware v5 index is being rebuilt. Ordinary v4 search remains available.'
            : `The search index is outdated; run a full rebuild. ${compatibility.rebuildReasons.join('; ')}.`,
          ...compatibility,
        });
      }
      if (summaryMode === 'deep' && typeof embedding.requireThinkingModel === 'function') {
        await embedding.requireThinkingModel({
          baseUrl: data.ollamaBaseUrl,
          model: data.summary.deepModel,
          timeoutMs: 30000,
        });
      }
      const needsSemanticVector = data.searchMode === 'semantic';
      if (needsSemanticVector && status.corpus.embeddingModelDigest && typeof embedding.getModelIdentity === 'function') {
        const identity = await embedding.getModelIdentity({
          baseUrl: data.ollamaBaseUrl,
          model: status.corpus.embeddingModel,
        });
        if (identity.digest !== status.corpus.embeddingModelDigest) {
          return res.status(409).json({
            ok: false,
            requiresRebuild: true,
            error: 'The configured Ollama model no longer matches the model used to build this index; run a full rebuild.',
          });
        }
      }
      // Check both the active corpus revision and Ollama digest before reusing a response.
      const corpus = status.corpus;
      const cacheKey = needsSemanticVector && summaryMode !== 'deep' && corpus.updatedAt && corpus.embeddingModelDigest
        && typeof embedding.getModelIdentity === 'function'
        ? createHash('sha256').update(JSON.stringify([data, scope, Boolean(res.locals.previousIndex),
          corpus.updatedAt, corpus.lastSyncedAt, corpus.recordCount, corpus.embeddingModelDigest, corpus.embeddingFormatVersion])).digest('hex')
        : null;
      if (cacheKey) {
        const cached = semanticResults.get(cacheKey);
        if (cached?.expiresAt > Date.now()) return res.type('json').send(cached.body);
      }
      let vectors = null;
      if (needsSemanticVector) {
        const embedText = buildQueryEmbeddingText(data.question, {
          model: status.corpus.embeddingModel,
          formatVersion: status.corpus.embeddingFormatVersion,
        });
        const embedCacheKey = !deps.ollama
          ? `${status.corpus.embeddingModel}:${status.corpus.embeddingModelDigest || ''}:${status.corpus.embeddingFormatVersion || ''}:${status.corpus.updatedAt || ''}:${embedText}`
          : '';
        const cachedOrFresh = await resolveQueryEmbeddingCached(embedCacheKey, async () => {
          const embedded = await embedding.embedTexts({
            baseUrl: data.ollamaBaseUrl,
            model: status.corpus.embeddingModel,
            texts: [embedText],
            timeoutMs: 30000,
            maxAttempts: 1,
            keepAlive: SEMANTIC_MODEL_KEEP_ALIVE,
          });
          return embedded[0];
        });
        vectors = [cachedOrFresh];
        if (vectors[0].length !== Number(status.corpus.embeddingDimension)) {
          return res.status(409).json({ ok: false, error: 'Embedding dimension changed; run a full rebuild.' });
        }
      }
      const effectiveTopK = Math.max(1, Math.min(100, Number(data.topK != null ? data.topK : 5)));
      const rankedRecordLimit = summaryMode === 'deep'
        ? Math.max(effectiveTopK, data.summary.deepMaxRecords)
        : summaryMode === 'standard'
          ? Math.max(effectiveTopK, data.summary.maxRecords * 4)
        : effectiveTopK;
      // The visible result count must not shrink discovery recall. Exact source
      // questions can lead to answer passages whose own embedding is much less
      // similar than the question, so always fuse a broad bounded candidate pool.
      const candidateLimit = Math.max(200, rankedRecordLimit * 12);
      const useDeepRetrieval = summaryMode === 'deep'
        && needsSemanticVector
        && typeof db.searchAllPassageIndex === 'function';
      const includeReferences = websiteSnapshot && !res.locals.previousIndex;
      const effectiveThreshold = needsSemanticVector ? data.threshold : SEARCH_THRESHOLD;
      const withSearchPool = db.withDistancePool || db.withPool;
      const paradeSemanticResponse = (!useDeepRetrieval && needsSemanticVector && typeof withSearchPool === 'function')
        ? await withSearchPool.call(db, data.indexConnection, async (pool) => {
          if (!(await hasParadeSearch(pool).catch(() => false))) return null;
          return searchParadeHybrid(pool, {
            question: data.question,
            mode: 'semantic',
            vector: vectors[0],
            sourceType: scope,
            languages: effectiveLanguages,
            defaultEnglish: Boolean(websiteSnapshot),
            publishedOnly: websiteSnapshot && !res.locals.previousIndex,
            limit: rankedRecordLimit,
            threshold: effectiveThreshold,
          });
        }).catch(() => null)
        : null;
      let result = { rows: [], hybrid: true };
      let candidateRows = [];
      let rankedResponse;
      if (paradeSemanticResponse) {
        rankedResponse = paradeSemanticResponse;
      } else {
        const passages = useDeepRetrieval
          ? await db.searchAllPassageIndex(
            data.indexConnection,
            vectors[0],
            buildLexicalQuery(data.question, { expandSpiritual: true }),
            Math.max(0.25, data.threshold - 0.18),
            rankedRecordLimit * 3,
            data.question,
            scope,
          )
          : needsSemanticVector
            ? await db.searchPassageIndex(
              data.indexConnection,
              vectors[0],
              buildLexicalQuery(data.question, { expandSpiritual: true }),
              candidateLimit,
              data.question,
              scope,
            )
          : await db.searchTextIndex(data.indexConnection, data.question, rankedRecordLimit, scope);
        result = await passages;
        candidateRows = (result.rows || []).filter(inSourceScope);
        const rerankLimit = rankedRecordLimit;
        rankedResponse = buildSearchResponse(
          needsSemanticVector
            ? rerankPassageMatches(candidateRows, data.question, rerankLimit, effectiveThreshold)
            : rerankTextMatches(candidateRows, candidateRows.length),
          effectiveThreshold,
          data.question,
        );
      }
      const rankedMatches = rankedResponse.matches;
      const stripRankingSignals = ({ rankingSignals: _rankingSignals, ...match }) => ({
        ...match,
        ...(match.matchedPassages ? { matchedPassages: match.matchedPassages.map(passage => ({
          ...passage, textHash: sha256(passage.text),
        })) } : {}),
      });
      // Navigational lookups and sparse answer sets can still use the reference
      // index. A full page of ranked answers has no reference slots to fill.
      const hasAnswer = needsSemanticVector && rankedResponse.strongMatch;
      const references = includeReferences && (!hasAnswer || rankedMatches.length < effectiveTopK)
        ? await db.searchReferenceIndex(data.indexConnection, data.question, vectors?.[0], effectiveTopK, scope)
        : [];
      const visibleMatches = includeReferences
        ? (needsSemanticVector ? mixSemanticWebsiteResults(rankedMatches, references, hasAnswer, effectiveTopK)
          : mixWebsiteResults(rankedMatches, references, effectiveTopK))
        : rankedResponse.matches.slice(0, effectiveTopK);
      const response = {
        ...rankedResponse,
        matches: visibleMatches.map(stripRankingSignals),
        ...(rankedResponse.acceptedMatch
          ? { acceptedMatch: stripRankingSignals(rankedResponse.acceptedMatch) }
          : {}),
      };
      let summaryResult = {};
      if (summaryMode === 'standard') {
        if (!response.strongMatch) {
          summaryResult = {
            relevantMatches: [],
            summary: {
              status: 'not_available',
              mode: SUMMARY_MODE,
              reason: 'no_relevant_records',
              evidence: [],
            },
          };
        } else {
          try {
            summaryResult = await buildSemanticSummary({
              question: data.question,
              matches: rankedMatches,
              acceptedSourceId: response.acceptedMatch?.sourceId,
              threshold: effectiveThreshold,
              maxRecords: data.summary.maxRecords,
              maxLines: data.summary.maxLines,
              baseUrl: data.ollamaBaseUrl,
              model: data.summary.model,
              hardwarePreference: data.summary.hardwarePreference,
              generateAnswer: embedding.generateGroundedAnswer,
            });
          } catch (summaryError) {
            summaryResult = {
              relevantMatches: filterRelevantMatches(rankedMatches, effectiveThreshold, {
                maxRecords: data.summary.maxRecords,
              })
                .map(({ answer: _answer, metadata: _metadata, rankingSignals: _rankingSignals, lexicalScore: _lexicalScore, ...match }) => match),
              summary: {
                status: 'unavailable',
                mode: SUMMARY_MODE,
                reason: 'summary_generation_failed',
                error: sanitizeError(summaryError),
                evidence: [],
              },
            };
          }
        }
      }
      if (summaryMode === 'standard' && summaryResult.summary?.status === 'not_available') {
        response.strongMatch = false;
        response.message = NO_MATCH_MESSAGE;
        delete response.acceptedMatch;
      }
      let deepSummaryJob;
      if (summaryMode === 'deep') {
        const passageKey = (row) => JSON.stringify([row.sourceId, row.passageIndex]);
        const candidatePassages = new Set(result.candidatePassageKeys || candidateRows.map(passageKey));
        const retrievalCoverage = {
          exhaustive: false,
          scannedPassages: candidatePassages.size,
          totalPassages: Number(status.passageCount) || 0,
          initialCandidateCount: candidatePassages.size,
          retainedCandidateCount: candidateRows.length,
        };
        const rankProbeRows = (rows, probe) => {
          const scopedRows = rows.filter(inSourceScope);
          for (const row of scopedRows) candidatePassages.add(passageKey(row));
          retrievalCoverage.scannedPassages = candidatePassages.size;
          return rerankPassageMatches(scopedRows, probe, data.summary.deepMaxRecords);
        };
        deepSummaryJob = deepSummaryManager.start({
          question: data.question,
          searchMode: data.searchMode,
          threshold: effectiveThreshold,
          matches: rankedMatches,
          retrievalCoverage,
          maxRecords: data.summary.deepMaxRecords,
          baseUrl: data.ollamaBaseUrl,
          model: data.summary.deepModel,
          parallelRequests: data.summary.parallelRequests,
          requestTimeoutMs: data.summary.requestTimeoutMs,
          hardwarePreference: data.summary.hardwarePreference,
          deliberation: data.summary.deliberation,
          retrieveProbes: async (probeList, signal) => {
            if (!Array.isArray(probeList) || !probeList.length) return [];
            const embeddingTexts = probeList.map((probe) => buildQueryEmbeddingText(probe, {
              model: status.corpus.embeddingModel,
              formatVersion: status.corpus.embeddingFormatVersion,
            }));
            const probeVectors = await embedding.embedTexts({
              baseUrl: data.ollamaBaseUrl,
              model: status.corpus.embeddingModel,
              texts: embeddingTexts,
              signal,
            });
            const CONCURRENCY_LIMIT = 3;
            const results = new Array(probeList.length);
            for (let chunkStart = 0; chunkStart < probeList.length; chunkStart += CONCURRENCY_LIMIT) {
              const chunkEnd = Math.min(chunkStart + CONCURRENCY_LIMIT, probeList.length);
              const promises = [];
              for (let i = chunkStart; i < chunkEnd; i += 1) {
                const probe = probeList[i];
                const probeVector = probeVectors[i];
                promises.push((async (slot) => {
                  const semanticResult = await db.searchPassageIndex(
                    data.indexConnection,
                    probeVector,
                    buildLexicalQuery(probe, { expandSpiritual: true }),
                    Math.max(60, data.summary.deepMaxRecords * 4),
                    probe,
                    scope,
                  );
                  results[slot] = rankProbeRows(semanticResult.rows, probe);
                })(i));
              }
              await Promise.all(promises);
            }
            return results;
          },
          retrieveProbe: async (probe) => {
            const probeVector = (await embedding.embedTexts({
              baseUrl: data.ollamaBaseUrl,
              model: status.corpus.embeddingModel,
              texts: [buildQueryEmbeddingText(probe, {
                model: status.corpus.embeddingModel,
                formatVersion: status.corpus.embeddingFormatVersion,
              })],
            }))[0];
            const semanticResult = await db.searchPassageIndex(
              data.indexConnection,
              probeVector,
              buildLexicalQuery(probe, { expandSpiritual: true }),
              Math.max(60, data.summary.deepMaxRecords * 4),
              probe,
              scope,
            );
            return rankProbeRows(semanticResult.rows, probe);
          },
          readAnswerUnits: (references) => db.getAnswerUnits(data.indexConnection, references),
        });
      }
      const payload = {
        ok: true,
        searchMode: data.searchMode,
        effectiveThreshold,
        retrieval: paradeSemanticResponse
          ? 'paradedb-hybrid'
          : (data.searchMode === 'search' ? 'text-rrf' : (result.hybrid ? 'passage-hybrid' : 'passage-dense')),
        ...response,
        ...summaryResult,
        ...(deepSummaryJob ? { deepSummaryJob } : {}),
      };
      if (!cacheKey || summaryResult.summary?.status === 'unavailable') return res.json(payload);
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body) <= 1024 * 1024) {
        semanticResults.set(cacheKey, { body, expiresAt: Date.now() + SEMANTIC_RESULT_TTL_MS });
      }
      return res.type('json').send(body);
    } catch (error) {
      if (error.code === 'REBUILD_REQUIRED') return res.status(409).json({ ok: false, requiresRebuild: true, error: error.message });
      if (error.code === 'DEEP_SEARCH_QUEUE_FULL') return res.status(429).json({ ok: false, error: error.message });
      routeError(res, error);
    }
  });

  app.use(basePath, router);
  const configuredIndex = publicIndexUrl || (localIndex && localIndexUrl);
  if (configuredIndex) void prepareDistance({ connectionString: configuredIndex }).catch(() => {});
  if (configuredIndex && !deps.ollama && !deps.database) {
    void (async () => {
      const connection = { connectionString: configuredIndex };
      const status = await db.getSearchIndexStatus(connection);
      const corpus = status.corpus;
      if (!status.recordCount || !corpus?.embeddingModelDigest) return;
      const baseUrl = publicIndexUrl ? publicOllamaUrl : (websiteSnapshot ? 'http://127.0.0.1:11434' : corpus.ollamaBaseUrl);
      const identity = await embedding.getModelIdentity({ baseUrl, model: corpus.embeddingModel });
      if (identity.digest !== corpus.embeddingModelDigest) return;
      await embedding.embedTexts({ baseUrl, model: corpus.embeddingModel, texts: ['Spiritual teachings'],
        timeoutMs: 60000, maxAttempts: 1, keepAlive: SEMANTIC_MODEL_KEEP_ALIVE });
    })().catch(() => {});
  }
  return { router, syncManager, deepSummaryManager };
}

module.exports = {
  registerSemanticQaRoutes,
  ConnectionSchema,
  MappingSchema,
  OllamaSchema,
  SummaryModelSchema,
  indexCompatibility,
};
