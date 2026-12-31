const { extractJson, modelIdentity: ollamaModelIdentity, runtimeHealth: ollamaRuntimeHealth } = require('./ollama');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const CLOUD_MODEL_PRICING = {
  'gemini-flash-lite-latest': { inputPer1M: 0.25, outputPer1M: 1.50, freeTierEligible: true },
  'gemini-3.1-flash-lite': { inputPer1M: 0.25, outputPer1M: 1.50, freeTierEligible: true },
  'gemini-3.1-flash-lite-preview': { inputPer1M: 0.25, outputPer1M: 1.50, freeTierEligible: true },
  'gemini-3.5-flash-lite': { inputPer1M: 0.30, outputPer1M: 2.50, freeTierEligible: true },
  'gemini-3-flash-preview': { inputPer1M: 0.50, outputPer1M: 3.00, freeTierEligible: true },
  'gemini-flash-latest': { inputPer1M: 0.50, outputPer1M: 3.00, freeTierEligible: true },
  'gemini-3.5-flash': { inputPer1M: 0.75, outputPer1M: 3.75, freeTierEligible: true },
  'gemini-3.6-flash': { inputPer1M: 1.50, outputPer1M: 7.50, freeTierEligible: true },
  'gemini-3.7-flash': { inputPer1M: 1.50, outputPer1M: 7.50, freeTierEligible: true },
  'gemini-3.8-flash': { inputPer1M: 1.50, outputPer1M: 7.50, freeTierEligible: true },
  'gemini-4-helium': { inputPer1M: 1.50, outputPer1M: 7.50, freeTierEligible: true },
  'gemini-helium': { inputPer1M: 1.50, outputPer1M: 7.50, freeTierEligible: true },
  'gemini-4-hydrogen': { inputPer1M: 1.50, outputPer1M: 7.50, freeTierEligible: true },
  'gemma-4-31b-it': { inputPer1M: 0.00, outputPer1M: 0.00, freeTierEligible: true },
  'gemma-4-26b-a4b-it': { inputPer1M: 0.00, outputPer1M: 0.00, freeTierEligible: true },
  'gemini-pro-latest': { inputPer1M: 2.00, outputPer1M: 12.00, freeTierEligible: false },
  'gemini-3.1-pro-preview': { inputPer1M: 2.00, outputPer1M: 12.00, freeTierEligible: false },
  'gemini-4-carbon': { inputPer1M: 2.00, outputPer1M: 12.00, freeTierEligible: false },
  'gemini-4-neon': { inputPer1M: 2.50, outputPer1M: 15.00, freeTierEligible: false },
  'gemini-2.5-flash-lite': { inputPer1M: 0.10, outputPer1M: 0.40, freeTierEligible: true },
  'gemini-2.5-flash': { inputPer1M: 0.30, outputPer1M: 2.50, freeTierEligible: true },
  'gemini-2.5-pro': { inputPer1M: 1.25, outputPer1M: 10.00, freeTierEligible: false },
};

function pacificDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZoneName: 'shortOffset',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const offsetMatch = get('timeZoneName').match(/GMT([+-]\d{1,2})(?::(\d{2}))?/iu);
  const sign = offsetMatch ? (offsetMatch[1].startsWith('-') ? -1 : 1) : -1;
  const hrs = offsetMatch ? Math.abs(Number(offsetMatch[1])) : 8;
  const mins = offsetMatch?.[2] ? Number(offsetMatch[2]) : 0;
  const offsetMs = sign * (hrs * 60 + mins) * 60000;
  return {
    pacificDate: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    midnightUtcMs: Date.UTC(year, month - 1, day, 0, 0, 0) - offsetMs,
  };
}

function pacificQuotaWindow(now = new Date()) {
  const start = pacificDateParts(now);
  // Step 26h past Pacific midnight to land unambiguously in the next Pacific calendar day even across DST transitions.
  const next = pacificDateParts(new Date(start.midnightUtcMs + 26 * 3600 * 1000));
  return {
    pacificDate: start.pacificDate,
    windowStartIso: new Date(start.midnightUtcMs).toISOString(),
    nextResetIso: new Date(next.midnightUtcMs).toISOString(),
  };
}

function sanitizeApiKey(value) {
  return String(value || '').trim();
}

function resolveBaseUrl(baseUrl) {
  const url = new URL(String(baseUrl || GEMINI_API_BASE));
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase())) {
    throw new Error('Gemini API base URL must use HTTPS.');
  }
  return url.toString().replace(/\/+$/u, '');
}

function estimateCostUsd(model, inputTokens = 0, outputTokens = 0) {
  const rates = CLOUD_MODEL_PRICING[String(model || '').trim()];
  if (!rates) return null;
  const cost = (Number(inputTokens || 0) / 1e6) * rates.inputPer1M + (Number(outputTokens || 0) / 1e6) * rates.outputPer1M;
  return Number(cost.toFixed(6));
}

function abortableTimeout(signal, timeoutMs) {
  const controller = new AbortController();
  let fromParent = false;
  let fromTimeout = false;
  const onAbort = () => { fromParent = true; controller.abort(signal?.reason); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    fromTimeout = true;
    controller.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError', isTimeout: true }));
  }, timeoutMs);
  return {
    signal: controller.signal,
    wasParentAbort: () => fromParent,
    wasTimeout: () => fromTimeout,
    close: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); },
  };
}

function waitDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Generation cancelled'), { name: 'AbortError' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Generation cancelled'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryDelayMs(response, attempt) {
  const header = Number(response?.headers?.get?.('retry-after'));
  if (Number.isFinite(header) && header > 0 && header <= 15) {
    return Math.round(header * 1000);
  }
  const base = Math.min(8000, 1200 * (2 ** attempt));
  const jitter = Math.round(Math.random() * 450);
  return base + jitter;
}

function explainGeminiError(status, payload, model = '') {
  const raw = String(payload?.error?.message || payload?.message || `Gemini API returned HTTP ${status}`);
  if (status === 401 || /API_KEY_INVALID|invalid api key/iu.test(raw)) {
    return 'Invalid Gemini API key. Check your key from Google AI Studio (aistudio.google.com).';
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/iu.test(raw)) {
    if (/pro/iu.test(model) && /limit:\s*0|plan and billing/iu.test(raw)) {
      return `Gemini Pro (${model}) has no Free Tier quota on this key (429). Enable Pay-As-You-Go Tier 1 Billing in Google AI Studio to run Pro, or switch to Gemini 3 Flash / Flash-Lite / Local Ollama in Options.`;
    }
    return `Gemini API rate limit reached (429) for ${model || 'this model'}. Wait a moment, switch to Gemini Flash-Lite or Local Ollama in Options, or enable Tier 1 billing for higher limits.`;
  }
  if (status === 403 || /PERMISSION_DENIED|billing/iu.test(raw)) {
    if (/pro/iu.test(model) || /billing|tier/iu.test(raw)) {
      return `Gemini permission/billing check failed for ${model || 'this model'}. Note that Pro models require Pay-As-You-Go Cloud Billing (Tier 1), or switch to Gemini 3 Flash / Flash-Lite in Options.`;
    }
    return `Gemini API denied access (${raw}).`;
  }
  if (status === 404) {
    return `Gemini model "${model}" is unavailable on this key or endpoint.`;
  }
  if (status === 503 || /UNAVAILABLE|high demand|overloaded/iu.test(raw)) {
    return `Google Gemini Cloud (${model || 'model'}) is temporarily experiencing high demand (503). Click Retry, switch Flash model in Options, or use Local Ollama.`;
  }
  return raw;
}

function sanitizeJsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return undefined;
  if (Array.isArray(schema)) return schema.map((item) => sanitizeJsonSchema(item));
  const copy = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === 'additionalProperties') continue;
    copy[key] = sanitizeJsonSchema(value);
  }
  return copy;
}

function toGeminiPayload({ model, messages = [], schema = null, think = false, options = {} }) {
  const systemTexts = [];
  const contents = [];
  for (const message of messages) {
    const text = String(message?.content || '').trim();
    if (!text) continue;
    if (message.role === 'system') {
      systemTexts.push(text);
      continue;
    }
    const role = message.role === 'assistant' || message.role === 'model' ? 'model' : 'user';
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push({ text });
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }
  if (!contents.length) contents.push({ role: 'user', parts: [{ text: 'Hello' }] });

  const generationConfig = {
    ...(options.temperature != null ? { temperature: Number(options.temperature) } : {}),
    ...(options.top_p != null ? { top_p: Number(options.top_p) } : {}),
    ...(options.top_k != null ? { top_k: Number(options.top_k) } : {}),
    ...(options.num_predict != null ? { max_output_tokens: Number(options.num_predict) } : {}),
    ...(options.seed != null ? { seed: Number(options.seed) } : {}),
    ...(schema ? { response_mime_type: 'application/json', response_json_schema: sanitizeJsonSchema(schema) } : {}),
  };

  const cleanModel = String(model || '').replace(/^models\//u, '');
  if (/^gemma-4-/iu.test(cleanModel)) {
    // Live-verified: Gemma 4 rejects thinking_level LOW/MEDIUM with 400; MINIMAL works cleanly for JSON and default works for synthesis.
    generationConfig.thinking_config = think
      ? { include_thoughts: false }
      : { thinking_level: 'MINIMAL', include_thoughts: false };
  } else if (/^gemini-2\.5-flash/iu.test(cleanModel)) {
    generationConfig.thinking_config = think
      ? { include_thoughts: false }
      : { thinking_budget: 0, include_thoughts: false };
  } else if (/^(?:gemini-4-helium|gemini-helium)$/iu.test(cleanModel)) {
    // Live-verified: Gemini 4 Helium delivers top-tier reasoning at LOW (~4.5s) and fast JSON at MINIMAL.
    generationConfig.thinking_config = think
      ? { thinking_level: 'LOW', include_thoughts: false }
      : { thinking_level: 'MINIMAL', include_thoughts: false };
  } else if (/^(?:gemini-4-hydrogen|gemini-3\.[789]-flash|gemini-flash-latest)$/iu.test(cleanModel)) {
    // Live-verified: these models reject thinking_level MINIMAL with 400 and require LOW or MEDIUM.
    generationConfig.thinking_config = think
      ? { thinking_level: 'MEDIUM', include_thoughts: false }
      : { thinking_level: 'LOW', include_thoughts: false };
  } else if (/^(?:gemini-3-flash-preview|gemini-3\.[56]-flash|gemini-3\.5-flash-lite|gemini-3\.1-flash-lite(?:-preview)?|gemini-flash-lite-latest)$/iu.test(cleanModel)) {
    generationConfig.thinking_config = think
      ? { thinking_level: 'MEDIUM', include_thoughts: false }
      : { thinking_level: 'MINIMAL', include_thoughts: false };
  } else if (/^gemini-(?:2\.5|3|4|flash-latest|flash-lite-latest|pro-latest)/iu.test(cleanModel)) {
    generationConfig.thinking_config = { include_thoughts: false };
  }

  return {
    ...(systemTexts.length ? { system_instruction: { parts: [{ text: systemTexts.join('\n\n') }] } } : {}),
    contents,
    generation_config: generationConfig,
  };
}

function extractTextParts(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part && part.thought !== true && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

function buildMetrics(model, usageMetadata = {}, durationNs = 0, finishReason = '') {
  const promptTokens = Number(usageMetadata?.promptTokenCount || 0) || null;
  const evalTokens = Number(usageMetadata?.candidatesTokenCount || 0) || null;
  const thoughtsTokens = Number(usageMetadata?.thoughtsTokenCount || 0) || 0;
  return {
    provider: 'gemini',
    model,
    totalDuration: durationNs || null,
    loadDuration: 0,
    promptEvalCount: promptTokens,
    evalCount: evalTokens,
    thoughtsTokenCount: thoughtsTokens || null,
    estimatedCostUsd: estimateCostUsd(model, promptTokens || 0, (evalTokens || 0) + thoughtsTokens),
    ...(finishReason ? { finishReason, truncated: finishReason === 'MAX_TOKENS' } : {}),
  };
}

async function fetchWithRetry(url, init, { signal, timeoutMs = 120000, model = '', maxRetries = 2, retry503 = true } = {}) {
  let attempt = 0;
  while (true) {
    const timeout = abortableTimeout(signal, timeoutMs);
    let response;
    try {
      response = await fetch(url, { ...init, signal: timeout.signal });
    } catch (error) {
      timeout.close();
      if (timeout.wasParentAbort()) {
        throw Object.assign(new Error('Generation cancelled'), { name: 'AbortError' });
      }
      if (timeout.wasTimeout() || error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.isTimeout) {
        throw Object.assign(new Error('Gemini API request timed out'), { statusCode: 504 });
      }
      if (error instanceof TypeError || /fetch failed|ECONNREFUSED|ENOTFOUND/iu.test(String(error?.message || ''))) {
        throw new Error('Cannot reach Gemini Developer API (generativelanguage.googleapis.com). Check your internet connection.');
      }
      throw error;
    }

    if (response.ok) return { response, closeTimeout: timeout.close, wasParentAbort: timeout.wasParentAbort, wasTimeout: timeout.wasTimeout };

    const payload = await response.json().catch(() => ({}));
    timeout.close();
    const shouldRetryStatus = [429, 504].includes(response.status) || (response.status === 503 && retry503);
    if (shouldRetryStatus && attempt < maxRetries) {
      const waitMs = retryDelayMs(response, attempt);
      attempt += 1;
      await waitDelay(waitMs, signal);
      continue;
    }
    const err = new Error(explainGeminiError(response.status, payload, model));
    const isOverload = response.status === 503 || payload?.error?.status === 'UNAVAILABLE' || /high demand|overloaded/iu.test(err.message);
    err.statusCode = isOverload ? 503 : ([400, 401, 403, 404, 429, 504].includes(response.status) ? response.status : 502);
    throw err;
  }
}

// Live-audited Free-Tier Synthesis Pool (15 verified Free-Tier models, strictly ranked highest accuracy -> reserve):
// Tier 0/1: Gemini 4 Helium + Gemini 3.x Flash + Gemini 4 Hydrogen (~7 distinct 20-RPD flagship/Flash buckets)
// Tier 2: Gemini 3.5 / 3.1 Flash-Lite (~2 distinct 500-RPD buckets)
// Tier 3: Gemma 4 31B Dense & 26B MoE (separate Google AI Studio Gemma Free-Tier quota)
const FLASH_FALLBACK_ORDER = [
  'gemini-4-helium',
  'gemini-3-flash-preview',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-flash-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-flash-lite-latest',
  'gemma-4-31b-it',
  'gemma-4-26b-a4b-it',
];
// Live-audited Free-Tier Planner & Passage-Selector Pool (2 JSON calls/turn):
// Prioritizes fast, high-RPD Flash-Lite & Gemma 4 models first so precious 20-RPD Gemini 4 / Flash quotas
// are preserved for final doctrinal answer synthesis, with emergency Flash/Gemini 4 fallback at the tail.
const PLANNER_FALLBACK_ORDER = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-flash-lite-latest',
  'gemma-4-31b-it',
  'gemma-4-26b-a4b-it',
  'gemini-3-flash-preview',
  'gemini-4-helium',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-flash-latest',
];
const PLANNER_FLASH_LITE_MODEL = 'gemini-3.1-flash-lite';
const MODEL_OVERLOAD_COOLDOWN_MS = 2 * 60 * 1000;
const MODEL_QUOTA_COOLDOWN_MS = 10 * 60 * 1000;
const MODEL_BAD_REQUEST_COOLDOWN_MS = 30 * 60 * 1000;
const MODEL_MISSING_COOLDOWN_MS = 60 * 60 * 1000;
const modelCooldownUntil = new Map();

function markModelOverloaded(model, ttlMs = MODEL_OVERLOAD_COOLDOWN_MS) {
  if (!model || ttlMs <= 0) return;
  modelCooldownUntil.set(String(model).trim(), Date.now() + ttlMs);
}

function isModelCoolingDown(model) {
  const key = String(model || '').trim();
  const until = modelCooldownUntil.get(key);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(key);
    return false;
  }
  return true;
}

function clearModelCooldowns() {
  modelCooldownUntil.clear();
}

function flashCandidatesFor(model, fallbackOrder = FLASH_FALLBACK_ORDER) {
  const clean = String(model || '').trim();
  const pool = Array.isArray(fallbackOrder) && fallbackOrder.length ? fallbackOrder : FLASH_FALLBACK_ORDER;
  const isFlashFamily = pool.includes(clean)
    || FLASH_FALLBACK_ORDER.includes(clean)
    || PLANNER_FALLBACK_ORDER.includes(clean)
    || /^(?:gemini-(?:(?:2\.5|3(?:\.\d+)?)-)?flash(?:-lite)?(?:-latest|-preview)?|gemini-(?:4-)?(?:helium|hydrogen)|gemma-4-\S+)$/iu.test(clean);
  if (!isFlashFamily) return [clean];
  const ordered = [clean, ...pool.filter((item) => item !== clean)];
  const healthy = ordered.filter((item) => !isModelCoolingDown(item));
  const cooling = ordered.filter((item) => isModelCoolingDown(item));
  return [...healthy, ...cooling];
}

async function runWithFlashFallback({ model, onFallback, maxRetries = 2, fallbackOrder = FLASH_FALLBACK_ORDER }, fn) {
  const requested = String(model || '').trim();
  const candidates = flashCandidatesFor(requested, fallbackOrder);
  let lastError;
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (i === 0 && candidate !== requested) {
      onFallback?.({ from: requested, to: candidate, reason: 'recent cooldown' });
    } else if (i > 0) {
      const reason = lastError?.statusCode === 429
        ? 'quota/rate limit (429)'
        : lastError?.statusCode === 404
          ? 'model unavailable (404)'
          : lastError?.statusCode === 504
            ? 'request timed out (504)'
            : 'high demand (503)';
      onFallback?.({ from: candidates[i - 1], to: candidate, reason });
    }
    try {
      const isLastCandidate = i === candidates.length - 1;
      // When multiple Free-Tier fallback models remain, fail over quickly on 429/503 instead of sleeping through retries.
      const candidateRetries = isLastCandidate ? maxRetries : 0;
      return await fn(candidate, candidateRetries, isLastCandidate);
    } catch (error) {
      lastError = error;
      const isQuota = error?.statusCode === 429;
      const isMissing = error?.statusCode === 404;
      const isUnsupportedConfig = error?.statusCode === 400 && /thinking|schema|not supported/iu.test(String(error?.message || ''));
      const isOverloadOrTimeout = error?.statusCode === 503
        || error?.statusCode === 504
        || (error?.statusCode !== 401 && error?.statusCode !== 403 && /\(503\)|high demand|overloaded|timed out/iu.test(String(error?.message || '')));
      if (candidates.length > 1) {
        if (isQuota) markModelOverloaded(candidate, MODEL_QUOTA_COOLDOWN_MS);
        else if (isMissing) markModelOverloaded(candidate, MODEL_MISSING_COOLDOWN_MS);
        else if (isUnsupportedConfig) markModelOverloaded(candidate, MODEL_BAD_REQUEST_COOLDOWN_MS);
        else if (isOverloadOrTimeout) markModelOverloaded(candidate, MODEL_OVERLOAD_COOLDOWN_MS);
      }
      const retryableFailover = isOverloadOrTimeout || isQuota || isMissing || isUnsupportedConfig;
      if (retryableFailover && i < candidates.length - 1) continue;
      throw error;
    }
  }
  throw lastError;
}

function isTextChatGeminiEntry(entry) {
  const id = String(entry?.name || entry || '').replace(/^models\//u, '').trim();
  if (!id.startsWith('gemini-') && !id.startsWith('gemma-4-')) return false;
  if (/(?:tts|image|nano-banana|transcribe|robotics|computer-use|live|embedding|customtools|deep-research)/iu.test(id)) return false;
  if (/^(?:gemini-2\.5(?:-|$)|gemini-4-argon$)/iu.test(id)) return false;
  if (Array.isArray(entry?.supportedGenerationMethods) && !entry.supportedGenerationMethods.includes('generateContent')) return false;
  return true;
}

async function verifyApiKey({ apiKey, baseUrl = GEMINI_API_BASE, signal, timeoutMs = 15000 } = {}) {
  const key = sanitizeApiKey(apiKey);
  if (!key) throw Object.assign(new Error('Gemini API key is required for Cloud mode.'), { statusCode: 400 });
  const base = resolveBaseUrl(baseUrl);
  const discovered = [];
  let pageToken = '';
  for (let page = 0; page < 5; page += 1) {
    const url = pageToken
      ? `${base}/models?pageSize=100&pageToken=${encodeURIComponent(pageToken)}`
      : `${base}/models?pageSize=100`;
    const { response, closeTimeout } = await fetchWithRetry(url, {
      method: 'GET',
      headers: { 'x-goog-api-key': key },
    }, { signal, timeoutMs, maxRetries: 1 });
    try {
      const payload = await response.json();
      const pageModels = (Array.isArray(payload.models) ? payload.models : [])
        .filter(isTextChatGeminiEntry)
        .map((entry) => String(entry.name || '').replace(/^models\//u, ''));
      discovered.push(...pageModels);
      pageToken = String(payload.nextPageToken || '').trim();
      if (!pageToken) break;
    } finally {
      closeTimeout();
    }
  }
  const models = [...new Set(discovered)];
  return { available: true, modelCount: models.length, models };
}

async function modelIdentity({ apiKey, model, baseUrl = GEMINI_API_BASE, signal } = {}) {
  const cleanModel = String(model || '').trim();
  if (!cleanModel) throw Object.assign(new Error('No cloud Gemini model selected.'), { statusCode: 409 });
  if (!sanitizeApiKey(apiKey)) throw Object.assign(new Error('Gemini API key is missing. Add it in Setup to use Cloud mode.'), { statusCode: 409 });
  if (signal?.aborted) throw Object.assign(new Error('Generation cancelled'), { name: 'AbortError' });
  void baseUrl;
  return { model: cleanModel, resolvedModel: cleanModel, digest: 'gemini-v1beta', provider: 'gemini', size: null };
}

async function chat({ apiKey, model, messages, schema, think = false, options = {}, signal, timeoutMs = 180000, baseUrl = GEMINI_API_BASE, onUsage = null, onFallback = null, usageKind = 'chat', fallbackOrder = FLASH_FALLBACK_ORDER }) {
  const key = sanitizeApiKey(apiKey);
  if (!key) throw Object.assign(new Error('Gemini API key is required for Cloud mode.'), { statusCode: 409 });
  return runWithFlashFallback({ model, onFallback, fallbackOrder }, async (activeModel, retries, isLastCandidate) => {
    const started = performance.now();
    const body = toGeminiPayload({ model: activeModel, messages, schema, think, options });
    let respObj;
    try {
      respObj = await fetchWithRetry(
        `${resolveBaseUrl(baseUrl)}/models/${encodeURIComponent(activeModel)}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(body),
        },
        { signal, timeoutMs: isLastCandidate ? timeoutMs : Math.min(timeoutMs, 20000), model: activeModel, maxRetries: retries, retry503: isLastCandidate },
      );
    } catch (error) {
      if (error?.statusCode === 429) onUsage?.({ model: activeModel, kind: usageKind, statusCode: 429, promptTokens: 0, outputTokens: 0, estimatedCostUsd: 0 });
      throw error;
    }
    const { response, closeTimeout } = respObj;
    try {
      const payload = await response.json();
      const candidate = payload?.candidates?.[0];
      const finishReason = String(candidate?.finishReason || '');
      const content = extractTextParts(candidate).trim();
      if (!content && payload?.promptFeedback?.blockReason) {
        throw new Error(`Gemini blocked response (${payload.promptFeedback.blockReason}).`);
      }
      const metrics = buildMetrics(activeModel, payload?.usageMetadata, Math.round((performance.now() - started) * 1e6), finishReason);
      onUsage?.({
        model: activeModel,
        kind: usageKind,
        statusCode: 200,
        promptTokens: metrics.promptEvalCount || 0,
        outputTokens: (metrics.evalCount || 0) + (metrics.thoughtsTokenCount || 0),
        thoughtsTokens: metrics.thoughtsTokenCount || 0,
        estimatedCostUsd: metrics.estimatedCostUsd || 0,
      });
      return {
        content,
        thinking: '',
        toolCalls: [],
        metrics,
      };
    } finally {
      closeTimeout();
    }
  });
}

async function readWithIdleTimeout(reader, idleMs, signal) {
  if (!idleMs || idleMs <= 0) return reader.read();
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => done(reject, Object.assign(new Error('Generation cancelled'), { name: 'AbortError' }));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      done(reject, Object.assign(new Error('Gemini stream idle timeout'), { name: 'TimeoutError', isTimeout: true }));
    }, idleMs);
    reader.read().then((res) => done(resolve, res), (err) => done(reject, err));
  });
}

async function chatStream({ apiKey, model, messages, think = false, options = {}, signal, timeoutMs = 180000, streamIdleTimeoutMs = 40000, onDelta = () => {}, baseUrl = GEMINI_API_BASE, onUsage = null, onFallback = null, usageKind = 'stream', fallbackOrder = FLASH_FALLBACK_ORDER }) {
  const key = sanitizeApiKey(apiKey);
  if (!key) throw Object.assign(new Error('Gemini API key is required for Cloud mode.'), { statusCode: 409 });
  return runWithFlashFallback({ model, onFallback, maxRetries: 2, fallbackOrder }, async (activeModel, retries, isLastCandidate) => {
    const started = performance.now();
    const body = toGeminiPayload({ model: activeModel, messages, think, options });
    let respObj;
    try {
      respObj = await fetchWithRetry(
        `${resolveBaseUrl(baseUrl)}/models/${encodeURIComponent(activeModel)}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(body),
        },
        { signal, timeoutMs: isLastCandidate ? timeoutMs : Math.min(timeoutMs, think ? 24000 : 18000), model: activeModel, maxRetries: retries, retry503: isLastCandidate },
      );
    } catch (error) {
      if (error?.statusCode === 429) onUsage?.({ model: activeModel, kind: usageKind, statusCode: 429, promptTokens: 0, outputTokens: 0, estimatedCostUsd: 0 });
      throw error;
    }
    const { response, closeTimeout, wasParentAbort, wasTimeout } = respObj;
    // Once headers arrive, release the fixed TTFB timer and guard reading with a per-chunk idle timer
    // so long, thorough thinking+streaming answers are never aborted mid-sentence.
    closeTimeout();

    let content = '';
    try {
      if (!response.body) throw new Error('Gemini did not return a response stream.');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let usageMetadata = {};
      let blockReason = '';
      let finishReason = '';

      const handleFrame = (frame) => {
        const dataLines = frame
          .split(/\r?\n/u)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim());
        if (!dataLines.length) return;
        const rawJson = dataLines.join('\n');
        if (!rawJson || rawJson === '[DONE]') return;
        const chunk = JSON.parse(rawJson);
        if (chunk?.error) {
          const code = Number(chunk.error.code) || 500;
          const err = new Error(explainGeminiError(code, chunk, activeModel));
          const isOverload = code === 503 || chunk.error.status === 'UNAVAILABLE' || /high demand|overloaded/iu.test(String(chunk.error.message || err.message));
          if (!content.length) err.statusCode = isOverload ? 503 : code;
          throw err;
        }
        if (chunk?.promptFeedback?.blockReason) blockReason = String(chunk.promptFeedback.blockReason);
        if (chunk?.candidates?.[0]?.finishReason) finishReason = String(chunk.candidates[0].finishReason);
        if (chunk?.usageMetadata) usageMetadata = chunk.usageMetadata;
        const delta = extractTextParts(chunk?.candidates?.[0]);
        if (delta) {
          const prefix = content.length === 0 ? delta.replace(/^\s+/u, '') : delta;
          if (prefix) {
            content += prefix;
            onDelta(prefix, content);
          }
        }
      };

      const idleLimit = Math.min(timeoutMs, Math.max(15000, Number(streamIdleTimeoutMs) || 40000));
      while (true) {
        const { done, value } = await readWithIdleTimeout(reader, idleLimit, signal);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/u);
        buffer = frames.pop() || '';
        for (const frame of frames) handleFrame(frame);
      }
      if (buffer.trim()) handleFrame(buffer);

      if (!content.trim() && (blockReason || ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(finishReason))) {
        throw Object.assign(new Error(`Gemini blocked response (${blockReason || finishReason}).`), { statusCode: 422 });
      }

      const metrics = buildMetrics(activeModel, usageMetadata, Math.round((performance.now() - started) * 1e6), finishReason);
      onUsage?.({
        model: activeModel,
        kind: usageKind,
        statusCode: 200,
        promptTokens: metrics.promptEvalCount || 0,
        outputTokens: (metrics.evalCount || 0) + (metrics.thoughtsTokenCount || 0),
        thoughtsTokens: metrics.thoughtsTokenCount || 0,
        estimatedCostUsd: metrics.estimatedCostUsd || 0,
      });
      return {
        content: content.trim(),
        metrics,
      };
    } catch (error) {
      if (wasParentAbort?.() || signal?.aborted) {
        throw Object.assign(new Error('Generation cancelled'), { name: 'AbortError' });
      }
      if (wasTimeout?.() || error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.isTimeout) {
        throw Object.assign(new Error('Gemini API request timed out'), { statusCode: content.length ? 502 : 504 });
      }
      throw error;
    } finally {
      closeTimeout();
    }
  });
}

async function chatJson(options) {
  let attemptOptions = options;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await chat(attemptOptions);
    try {
      return { value: extractJson(result.content), metrics: { ...result.metrics, structuredRetries: attempt } };
    } catch (error) {
      if (error?.code !== 'OLLAMA_INVALID_JSON') throw error;
      if (attempt === 1) break;
      const original = options.options || {};
      attemptOptions = {
        ...options,
        messages: [
          ...(options.messages || []),
          { role: 'user', content: 'Return strictly one valid JSON object matching the schema. No Markdown fences or prose outside JSON.' },
        ],
        options: {
          ...original,
          temperature: 0.1,
        },
      };
    }
  }
  const error = new Error('Gemini could not complete a valid structured output. Please regenerate the answer.');
  error.code = 'GEMINI_INVALID_JSON';
  throw error;
}

async function runtimeHealth({ apiKey, chatModel, embeddingBaseUrl, embeddingModel, baseUrl = GEMINI_API_BASE, signal }) {
  const [embedCheck, geminiCheck, localHealth] = await Promise.all([
    ollamaModelIdentity({ baseUrl: embeddingBaseUrl, model: embeddingModel, signal }),
    verifyApiKey({ apiKey, baseUrl, signal }),
    ollamaRuntimeHealth({ baseUrl: embeddingBaseUrl, chatModel: '', embeddingModel, signal }).catch(() => ({})),
  ]);
  return {
    ...localHealth,
    available: true,
    provider: 'gemini',
    chatModel: { installed: Boolean(chatModel), name: chatModel, model: chatModel, provider: 'gemini' },
    embeddingModel: { installed: true, ...embedCheck },
    gemini: geminiCheck,
    queueDepth: 0,
  };
}

module.exports = {
  GEMINI_API_BASE,
  CLOUD_MODEL_PRICING,
  FLASH_FALLBACK_ORDER,
  PLANNER_FALLBACK_ORDER,
  PLANNER_FLASH_LITE_MODEL,
  clearModelCooldowns,
  pacificQuotaWindow,
  estimateCostUsd,
  toGeminiPayload,
  sanitizeJsonSchema,
  explainGeminiError,
  verifyApiKey,
  modelIdentity,
  chat,
  chatStream,
  chatJson,
  runtimeHealth,
};
