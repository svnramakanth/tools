const { timingSafeEqual } = require('node:crypto');
const { requireToolDep } = require('../requireToolDep');
const express = requireToolDep('express');
const { CorpusReader } = require('../src/corpus');
const { ResearchEngine } = require('../src/research');
const { createHttpEmbedder } = require('../src/embedder');
const { DEFAULT_SETTINGS } = require('../src/config');
const { stripPii, sanitizeTurnInput } = require('../src/pii');

const MAX_QUESTION_CHARS = 2000;

function sanitizeError(error) {
  const raw = String(error?.message || error || 'Internal service error');
  return stripPii(raw
    .replace(/AIza[0-9A-Za-z_-]{20,}/gu, '[redacted-key]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/giu, '[redacted-db-url]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]')).text;
}

function createTurnLimiter({ maxConcurrent = 4, maxQueue = 8 } = {}) {
  const limit = Math.max(1, Number(maxConcurrent) || 4);
  const queueCap = Number.isFinite(Number(maxQueue)) ? Math.max(0, Number(maxQueue)) : 8;
  let active = 0;
  const waiting = [];

  function acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Request cancelled'), { name: 'AbortError' }));
    }
    if (active < limit) {
      active += 1;
      return Promise.resolve({ position: 0, release });
    }
    if (waiting.length >= queueCap) {
      return Promise.reject(Object.assign(new Error('Datta Swami GPT is busy. Try again in a moment.'), { statusCode: 429 }));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        onAbort() {
          const idx = waiting.indexOf(entry);
          if (idx >= 0) waiting.splice(idx, 1);
          reject(Object.assign(new Error('Request cancelled while queued'), { name: 'AbortError' }));
        },
      };
      if (signal) signal.addEventListener('abort', entry.onAbort, { once: true });
      waiting.push(entry);
    });
  }

  function release() {
    active = Math.max(0, active - 1);
    while (waiting.length > 0 && active < limit) {
      const next = waiting.shift();
      active += 1;
      next.resolve({ position: 0, release });
    }
  }

  return {
    acquire,
    stats: () => ({ active, queued: waiting.length, maxConcurrent: limit, maxQueue: queueCap }),
  };
}

function normalizeContext(raw = {}) {
  const messages = Array.isArray(raw?.messages)
    ? raw.messages
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-24)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 6000) }))
    : [];
  const memory = (raw?.memory && typeof raw.memory === 'object' && !Array.isArray(raw.memory)) ? raw.memory : {};
  const priorEvidence = Array.isArray(raw?.priorEvidence) ? raw.priorEvidence.slice(0, 12) : [];
  return { messages, memory, priorEvidence };
}

function createAskServiceApp({
  token,
  indexConnection,
  geminiApiKey,
  cloudModel = DEFAULT_SETTINGS.cloudModel,
  plannerModel = '',
  contextTokens = 32768,
  minSimilarity = null,
  embedder = null,
  embedServiceUrl = '',
  embedServiceToken = '',
  corpus = null,
  engine = null,
  maxConcurrent = 4,
  maxQueue = 8,
} = {}) {
  const tokenBuf = Buffer.from(String(token || '').trim());
  if (tokenBuf.length < 32) {
    throw new Error('USP_ASK_TOKEN must be at least 32 bytes');
  }
  if (!String(geminiApiKey || '').trim() && !engine) {
    throw new Error('GEMINI_API_KEY is required for usp-ask cloud-only mode');
  }

  const resolvedCorpus = corpus || new CorpusReader({ liveOnly: true, cacheInspectMs: 15_000 });
  const resolvedEmbedder = embedder || createHttpEmbedder({
    baseUrl: embedServiceUrl,
    token: embedServiceToken,
  });
  const limiter = createTurnLimiter({ maxConcurrent, maxQueue });

  const baseSettings = {
    ...DEFAULT_SETTINGS,
    provider: 'gemini',
    profile: 'website',
    answerStyle: 'strict_swami',
    cloudModel,
    ...(String(plannerModel || '').trim() ? { plannerModel: String(plannerModel).trim() } : {}),
    geminiApiKey: String(geminiApiKey || '').trim(),
    contextTokens: Number(contextTokens) || 32768,
    responseTemperature: 0.1,
    indexConnection: typeof indexConnection === 'string'
      ? { ...DEFAULT_SETTINGS.indexConnection, connectionString: indexConnection }
      : (indexConnection || DEFAULT_SETTINGS.indexConnection),
    ...(minSimilarity != null ? { minSimilarity: Number(minSimilarity) } : {}),
  };

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const supplied = Buffer.from(req.get('authorization') || '');
    const expected = Buffer.concat([Buffer.from('Bearer '), tokenBuf]);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return res.sendStatus(401);
    }
    res.set('Cache-Control', 'no-store');
    return next();
  });
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', async (_req, res) => {
    try {
      const inspected = await resolvedCorpus.inspect(baseSettings.indexConnection);
      res.json({
        ok: true,
        service: 'usp-ask',
        mode: 'cloud-only',
        model: baseSettings.cloudModel,
        embedder: resolvedEmbedder.name,
        contract: inspected.contract,
        capacity: limiter.stats(),
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        service: 'usp-ask',
        error: sanitizeError(error),
        capacity: limiter.stats(),
      });
    }
  });

  app.get('/source/:sourceId', async (req, res) => {
    try {
      await resolvedCorpus.configure(baseSettings.indexConnection);
      const sourceId = String(req.params.sourceId || '').trim();
      if (!sourceId || sourceId.length > 200) return res.status(400).json({ error: 'Invalid sourceId' });
      const passageIndex = req.query.passageIndex != null && req.query.passageIndex !== '' ? Number(req.query.passageIndex) : null;
      const start = req.query.start != null && req.query.start !== '' ? Number(req.query.start) : null;
      const end = req.query.end != null && req.query.end !== '' ? Number(req.query.end) : null;
      const payload = await resolvedCorpus.getSource(sourceId, passageIndex, start, end);
      res.json(payload);
    } catch (error) {
      const status = Number(error?.statusCode) || 500;
      res.status(status).json({ error: status === 404 ? 'Source not found' : sanitizeError(error) });
    }
  });

  app.post('/turn', async (req, res) => {
    const body = req.body || {};
    const turnId = String(body.turnId || '').trim();
    const question = String(body.question || '').trim();
    if (!turnId || turnId.length > 120) return res.status(400).json({ error: 'turnId is required' });
    if (!question || question.length > MAX_QUESTION_CHARS) {
      return res.status(400).json({ error: `Question must be 1–${MAX_QUESTION_CHARS} characters` });
    }

    const controller = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onDisconnect);

    let lease;
    const statsBefore = limiter.stats();
    try {
      lease = await limiter.acquire(controller.signal);
    } catch (error) {
      res.off('close', onDisconnect);
      if (error?.statusCode === 429) {
        res.set('Retry-After', '3');
        return res.status(429).json({ error: error.message });
      }
      return res.status(499).end();
    }

    res.status(200);
    res.set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const writeEvent = (type, payload = {}) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`${JSON.stringify({ type, turnId, ...payload })}\n`);
    };

    if (statsBefore.active >= statsBefore.maxConcurrent) {
      writeEvent('status', { stage: 'queued', message: 'Starting your question…' });
    }

    const turnEngine = engine || new ResearchEngine({
      corpus: resolvedCorpus,
      embedder: resolvedEmbedder,
      profile: 'website',
      onCheckpoint: async (_id, fields) => writeEvent('checkpoint', { fields }),
      onCloudUsage: async (event) => writeEvent('usage', {
        model: event.model || baseSettings.cloudModel,
        kind: event.kind || 'chat',
        statusCode: event.statusCode ?? 200,
        promptTokens: Number(event.promptTokens) || 0,
        outputTokens: Number(event.outputTokens) || 0,
        thoughtsTokens: Number(event.thoughtsTokens) || 0,
        estimatedCostUsd: Number(event.estimatedCostUsd) || 0,
      }),
    });

    // Live website (universal-spirituality.in) is locked to strict Straight Swami Knowledge only:
    // no user creative-freedom or paraphrasing toggle (body.mode is intentionally ignored).
    const turnSettings = {
      ...baseSettings,
      answerStyle: 'strict_swami',
      responseTemperature: 0.1,
    };

    // Strip accidental user PII before handing turn input to planning, embeddings, or external LLM APIs.
    const sanitizedTurn = sanitizeTurnInput({
      question,
      context: normalizeContext(body.context),
    });

    try {
      const result = await turnEngine.run({
        turnId,
        question: sanitizedTurn.question,
        context: sanitizedTurn.context,
        settings: turnSettings,
        signal: controller.signal,
        emit: (type, payload) => writeEvent(type, payload),
      });
      const resultStats = result.stats || {};
      const mergedPiiCount = (Number(resultStats.piiRedacted) || 0) + sanitizedTurn.pii.redactedCount;
      const mergedPiiTypes = [...new Set([
        ...(Array.isArray(resultStats.piiTypes) ? resultStats.piiTypes : []),
        ...sanitizedTurn.pii.types,
      ])].sort();
      const finalStats = mergedPiiCount > 0
        ? { ...resultStats, piiRedacted: mergedPiiCount, piiTypes: mergedPiiTypes }
        : resultStats;
      writeEvent('answer', {
        answer: result.answer,
        sources: result.sources || [],
        memory: result.memory || {},
        suggestedTitle: result.suggestedTitle || '',
        modelTag: result.modelTag || baseSettings.cloudModel,
        corpusFingerprint: result.corpusFingerprint || null,
      });
      writeEvent('sources', { sources: result.sources || [] });
      writeEvent('done', {
        stats: finalStats,
        objective: result.objective || null,
        probes: result.probes || [],
      });
    } catch (error) {
      const cancelled = error?.name === 'AbortError' || controller.signal.aborted;
      writeEvent('error', {
        error: cancelled ? 'Cancelled' : sanitizeError(error),
        cancelled,
        statusCode: Number(error?.statusCode) || (cancelled ? 499 : 500),
      });
    } finally {
      lease.release();
      res.off('close', onDisconnect);
      if (!res.writableEnded) res.end();
    }
    return undefined;
  });

  return { app, corpus: resolvedCorpus, limiter };
}

module.exports = { createAskServiceApp, createTurnLimiter, sanitizeError };
