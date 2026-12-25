const os = require('node:os');

function normalizeBaseUrl(value) {
  const url = new URL(String(value || 'http://127.0.0.1:11434'));
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase())) {
    throw new Error('Ollama URL must use a loopback host');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Ollama URL must use HTTP or HTTPS');
  return url.toString().replace(/\/+$/, '');
}

function normalizedModel(value) {
  const model = String(value || '').trim().toLocaleLowerCase();
  return model.includes(':') ? model : `${model}:latest`;
}

function abortableTimeout(signal, timeoutMs) {
  const controller = new AbortController();
  let fromParent = false;
  let fromTimeout = false;
  const onAbort = () => { fromParent = true; controller.abort(signal?.reason); };
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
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

class GenerationQueue {
  constructor() { this.tail = Promise.resolve(); this.depth = 0; }
  async run(callback, signal) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Generation cancelled'), { name: 'AbortError' });
    }
    const previous = this.tail;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    // Chain `this.tail` after `previous` so aborting a queued waiter never releases
    // an earlier active generation's lock prematurely for subsequent waiters.
    this.tail = previous.catch(() => undefined).then(() => gate);
    this.depth += 1;
    let onAbort = null;
    try {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(Object.assign(new Error('Generation cancelled'), { name: 'AbortError' }));
          return;
        }
        onAbort = () => reject(Object.assign(new Error('Generation cancelled'), { name: 'AbortError' }));
        signal?.addEventListener('abort', onAbort, { once: true });
        previous.catch(() => undefined).then(() => {
          if (onAbort) {
            signal?.removeEventListener('abort', onAbort);
            onAbort = null;
          }
          resolve();
        });
      });
      if (signal?.aborted) {
        throw Object.assign(new Error('Generation cancelled'), { name: 'AbortError' });
      }
      return await callback();
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      this.depth -= 1;
      release();
    }
  }
}

const generationQueue = new GenerationQueue();

async function request(baseUrl, path, { method = 'POST', body, signal, timeoutMs = 180000 } = {}) {
  const timeout = abortableTimeout(signal, timeoutMs);
  try {
    const response = await fetch(`${normalizeBaseUrl(baseUrl)}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: timeout.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Ollama returned HTTP ${response.status}`);
    return payload;
  } catch (error) {
    if (timeout.wasParentAbort()) throw Object.assign(new Error('Generation cancelled'), { name: 'AbortError' });
    if (timeout.wasTimeout() || error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.isTimeout) throw new Error('Ollama request timed out');
    if (error instanceof TypeError || /fetch failed|ECONNREFUSED|ENOTFOUND/iu.test(String(error?.message || ''))) {
      throw new Error(`Cannot reach Ollama at ${normalizeBaseUrl(baseUrl)}.`);
    }
    throw error;
  } finally { timeout.close(); }
}

async function listModels({ baseUrl, signal }) {
  const payload = await request(baseUrl, '/api/tags', { method: 'GET', signal, timeoutMs: 15000 });
  return Array.isArray(payload.models) ? payload.models : [];
}

function isTransientPullError(error) {
  return /max retries exceeded|socket is not connected|unexpected EOF|TLS handshake timeout|connection reset|network is unreachable|no such host|i\/o timeout|timed out|broken pipe/iu
    .test(String(error?.message || error || ''));
}

function explainPullError(error) {
  const message = String(error?.message || error || 'Model installation failed');
  if (/utun\d+|max retries exceeded|socket is not connected/iu.test(message)) {
    return 'Ollama lost its model-download connection through a VPN or tunnel route. Docker is not required. Disconnect or stabilize the VPN/tunnel (or switch networks), then press Retry; already downloaded model data can be reused.';
  }
  if (isTransientPullError(error)) {
    return 'Ollama’s model download was interrupted by the network. Docker is not required. Check the connection and press Retry; already downloaded model data can be reused.';
  }
  return message;
}

function retryDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Model installation cancelled'), { name: 'AbortError' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Model installation cancelled'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function pullModelOnce({ baseUrl, model, signal, onProgress = () => {} }) {
  const timeout = abortableTimeout(signal, 6 * 60 * 60 * 1000);
  try {
    const response = await fetch(`${normalizeBaseUrl(baseUrl)}/api/pull`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: true }), signal: timeout.signal,
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `Ollama returned HTTP ${response.status}`);
    }
    if (!response.body) throw new Error('Ollama did not return model download progress');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let latest = { status: 'starting' };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        latest = event;
        onProgress(event);
      }
    }
    if (buffer.trim()) {
      const event = JSON.parse(buffer);
      if (event.error) throw new Error(event.error);
      latest = event;
      onProgress(event);
    }
    return latest;
  } catch (error) {
    if (timeout.wasParentAbort()) throw Object.assign(new Error('Model installation cancelled'), { name: 'AbortError' });
    if (error?.name === 'AbortError') throw new Error('Ollama model installation timed out');
    if (error instanceof TypeError || /fetch failed|ECONNREFUSED|ENOTFOUND/iu.test(String(error?.message || ''))) {
      throw new Error(`Cannot reach Ollama at ${normalizeBaseUrl(baseUrl)}.`);
    }
    throw error;
  } finally { timeout.close(); }
}

async function pullModel({ baseUrl, model, signal, onProgress = () => {}, retryDelays = [2000, 5000] }) {
  const maxAttempts = 3;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await pullModelOnce({ baseUrl, model, signal, onProgress });
    } catch (error) {
      lastError = error;
      if (error?.name === 'AbortError' || !isTransientPullError(error) || attempt === maxAttempts) throw error;
      const nextAttempt = attempt + 1;
      onProgress({
        status: `Network interrupted; retrying download (${nextAttempt}/${maxAttempts})`,
        retrying: true,
        retryAttempt: nextAttempt,
        retryLimit: maxAttempts,
      });
      await retryDelay(Number(retryDelays[attempt - 1]) || 0, signal);
    }
  }
  throw lastError;
}

async function modelIdentity({ baseUrl, model, signal }) {
  const requested = normalizedModel(model);
  const models = await listModels({ baseUrl, signal });
  const entry = models.find((candidate) => [candidate.name, candidate.model].filter(Boolean)
    .some((value) => normalizedModel(value) === requested));
  if (!entry) throw Object.assign(new Error(`Ollama model ${model} is not installed`), { statusCode: 409 });
  return { model, resolvedModel: entry.name || entry.model, digest: entry.digest || null, size: Number(entry.size) || null };
}

async function embed({ baseUrl, model, texts, keepAlive = '45m', hardwarePreference = null, options = undefined, signal }) {
  const input = Array.isArray(texts) ? texts : [texts];
  const effectiveOptions = options !== undefined
    ? options
    : hardwarePreference === 'gpu'
      ? { num_gpu: 999 }
      : hardwarePreference === 'auto'
        ? undefined
        : { num_gpu: 0 };
  const payload = await request(baseUrl, '/api/embed', {
    body: { model, input, truncate: false, keep_alive: keepAlive, ...(effectiveOptions ? { options: effectiveOptions } : {}) }, signal, timeoutMs: 120000,
  });
  if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== input.length) {
    throw new Error('Ollama returned an invalid embeddings response');
  }
  return { embeddings: payload.embeddings, metrics: {
    totalDuration: payload.total_duration || null, loadDuration: payload.load_duration || null,
    promptEvalCount: payload.prompt_eval_count || null,
  } };
}

function hardwareOptions(preference, options) {
  if (preference === 'cpu') return { ...options, num_gpu: 0 };
  if (preference === 'gpu') return { ...options, num_gpu: 999 };
  return options;
}

function stripThinkBlocks(value) {
  let text = String(value || '').replace(/<think>[\s\S]*?<\/think>/giu, '');
  const unmatchedClose = text.lastIndexOf('</think>');
  if (unmatchedClose >= 0) text = text.slice(unmatchedClose + '</think>'.length);
  const unclosedOpen = text.search(/<think>/iu);
  if (unclosedOpen >= 0) text = text.slice(0, unclosedOpen);
  return text.trim();
}

function extractJson(content) {
  const value = stripThinkBlocks(content);
  try { return JSON.parse(value); } catch { /* Try a fenced or embedded object. */ }
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)```/iu)?.[1];
  if (fenced) {
    try { return JSON.parse(fenced.trim()); } catch { /* Continue. */ }
  }
  const first = value.indexOf('{');
  const last = value.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(value.slice(first, last + 1)); } catch { /* Report a stable error below. */ }
  }
  const error = new Error('Ollama returned invalid structured output');
  error.code = 'OLLAMA_INVALID_JSON';
  throw error;
}

async function chat({ baseUrl, model, messages, schema, tools, think = false, options = {},
  hardwarePreference = 'auto', keepAlive = '45m', signal, timeoutMs = 300000 }) {
  return generationQueue.run(async () => {
    const payload = await request(baseUrl, '/api/chat', {
      body: {
        model, messages, stream: false, think,
        ...(schema ? { format: schema } : {}),
        ...(tools ? { tools } : {}),
        keep_alive: keepAlive,
        options: hardwareOptions(hardwarePreference, {
          num_ctx: 16384,
          num_batch: 512,
          num_predict: think ? 3200 : 2048,
          temperature: think ? 0.6 : 0.4,
          top_p: think ? 0.95 : 0.9,
          top_k: 40,
          min_p: 0.05,
          ...options,
        }),
      }, signal, timeoutMs,
    });
    return {
      content: stripThinkBlocks(payload?.message?.content || ''),
      thinking: String(payload?.message?.thinking || '').trim(),
      toolCalls: Array.isArray(payload?.message?.tool_calls) ? payload.message.tool_calls : [],
      metrics: {
        totalDuration: payload.total_duration || null, loadDuration: payload.load_duration || null,
        promptEvalCount: payload.prompt_eval_count || null, promptEvalDuration: payload.prompt_eval_duration || null,
        evalCount: payload.eval_count || null, evalDuration: payload.eval_duration || null,
      },
    };
  }, signal);
}

/**
 * Stream chat completion tokens in real time from Ollama (/api/chat stream=true),
 * hiding any <think>...</think> reasoning block while streaming visible answer text.
 */
async function chatStream({ baseUrl, model, messages, think = false, options = {},
  hardwarePreference = 'auto', keepAlive = '45m', signal, timeoutMs = 300000, onDelta = () => {} }) {
  return generationQueue.run(async () => {
    const timeout = abortableTimeout(signal, timeoutMs);
    try {
      const response = await fetch(`${normalizeBaseUrl(baseUrl)}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          think,
          keep_alive: keepAlive,
          options: hardwareOptions(hardwarePreference, {
            num_ctx: 16384,
            num_batch: 512,
            num_predict: 2048,
            temperature: 0.5,
            top_p: 0.9,
            top_k: 40,
            min_p: 0.05,
            ...options,
          }),
        }),
        signal: timeout.signal,
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `Ollama returned HTTP ${response.status}`);
      }
      if (!response.body) throw new Error('Ollama did not return a stream body');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let rawText = '';
      let emittedText = '';
      let pending = '';
      let inThink = false;
      let metrics = {};

      const partialTagSuffixLength = (text) => {
        const lower = text.toLowerCase();
        const tags = ['<think>', '</think>'];
        let maxHold = 0;
        for (const tag of tags) {
          const limit = Math.min(tag.length - 1, lower.length);
          for (let len = limit; len >= 1; len -= 1) {
            if (lower.endsWith(tag.slice(0, len)) && len > maxHold) {
              maxHold = len;
              break;
            }
          }
        }
        return maxHold;
      };

      const emitVisibleChunk = (chunk) => {
        if (!chunk) return;
        const piece = emittedText.length === 0 ? chunk.replace(/^\s+/u, '') : chunk;
        if (!piece) return;
        emittedText += piece;
        onDelta(piece, emittedText);
      };

      const flushPending = (isFinal = false) => {
        while (pending.length) {
          const lower = pending.toLowerCase();
          if (inThink) {
            const closeIdx = lower.indexOf('</think>');
            if (closeIdx >= 0) {
              pending = pending.slice(closeIdx + '</think>'.length);
              inThink = false;
              continue;
            }
            if (!isFinal) {
              pending = pending.slice(-('</think>'.length - 1));
            } else {
              pending = '';
            }
            break;
          }
          const openIdx = lower.indexOf('<think>');
          const closeIdx = lower.indexOf('</think>');
          if (openIdx >= 0 && (closeIdx < 0 || openIdx < closeIdx)) {
            emitVisibleChunk(pending.slice(0, openIdx));
            pending = pending.slice(openIdx + '<think>'.length);
            inThink = true;
            continue;
          }
          if (closeIdx >= 0) {
            // Stray closing tag without an opening tag: treat everything before it as reasoning if nothing was emitted yet.
            if (emittedText.length > 0) emitVisibleChunk(pending.slice(0, closeIdx));
            pending = pending.slice(closeIdx + '</think>'.length);
            continue;
          }
          const hold = isFinal ? 0 : partialTagSuffixLength(pending);
          const safeLen = pending.length - hold;
          if (safeLen > 0) {
            emitVisibleChunk(pending.slice(0, safeLen));
            pending = pending.slice(safeLen);
          }
          break;
        }
      };

      const processLine = (line) => {
        if (!line.trim()) return;
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        const token = event?.message?.content;
        if (typeof token === 'string' && token.length) {
          rawText += token;
          pending += token;
          flushPending(false);
        }
        if (event.done) {
          metrics = {
            totalDuration: event.total_duration || null,
            loadDuration: event.load_duration || null,
            promptEvalCount: event.prompt_eval_count || null,
            promptEvalDuration: event.prompt_eval_duration || null,
            evalCount: event.eval_count || null,
            evalDuration: event.eval_duration || null,
          };
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) processLine(line);
      }
      if (buffer.trim()) processLine(buffer);
      flushPending(true);

      const finalContent = stripThinkBlocks(rawText);
      return { content: finalContent, metrics };
    } catch (error) {
      if (timeout.wasParentAbort()) {
        throw Object.assign(new Error('Generation cancelled'), { name: 'AbortError' });
      }
      if (timeout.wasTimeout() || error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.isTimeout) {
        throw new Error('Ollama request timed out');
      }
      if (error instanceof TypeError || /fetch failed|ECONNREFUSED|ENOTFOUND/iu.test(String(error?.message || ''))) {
        throw new Error(`Cannot reach Ollama at ${normalizeBaseUrl(baseUrl)}.`);
      }
      throw error;
    } finally {
      timeout.close();
    }
  }, signal);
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

      const originalOptions = options.options || {};
      const originalPredictionBudget = Math.max(256, Number(originalOptions.num_predict) || (options.think ? 3200 : 1800));
      attemptOptions = {
        ...options,
        messages: [
          ...(options.messages || []),
          { role: 'user', content: 'Your previous response was malformed or incomplete JSON. Regenerate the complete answer from the same evidence. Return exactly one valid JSON object matching the supplied schema, with no Markdown fences or text outside the object.' },
        ],
        options: {
          ...originalOptions,
          num_predict: Math.min(4096, Math.max(originalPredictionBudget + 512, Math.ceil(originalPredictionBudget * 1.5))),
          temperature: Math.min(0.2, Number(originalOptions.temperature ?? (options.think ? 0.6 : 0.2))),
          top_p: Math.min(0.75, Number(originalOptions.top_p ?? 0.8)),
        },
      };
    }
  }
  const error = new Error('The local model could not complete a valid answer structure after an automatic retry. Please regenerate the answer.');
  error.code = 'OLLAMA_INVALID_JSON';
  throw error;
}

async function unload({ baseUrl, model }) {
  if (!model) return;
  await request(baseUrl, '/api/generate', { body: { model, keep_alive: 0 }, timeoutMs: 30000 });
}

let activeWarmup = null;
let activeWarmupKey = '';
async function warmup({ baseUrl, chatModel, embeddingModel, contextTokens = 16384, hardwarePreference = 'auto', keepAlive = '45m' } = {}) {
  if (!baseUrl) return undefined;
  const key = JSON.stringify([baseUrl, chatModel, embeddingModel, contextTokens, hardwarePreference]);
  if (activeWarmup && activeWarmupKey === key) return activeWarmup;
  activeWarmupKey = key;
  const run = (async () => {
    try {
      const running = await request(baseUrl, '/api/ps', { method: 'GET', timeoutMs: 8000 }).catch(() => ({ models: [] }));
      const loadedNames = new Set((running.models || []).map((m) => normalizedModel(m.name || m.model)));
      if (embeddingModel && !loadedNames.has(normalizedModel(embeddingModel))) {
        await embed({ baseUrl, model: embeddingModel, texts: ['warmup'], keepAlive, hardwarePreference }).catch(() => undefined);
      }
      if (chatModel && !loadedNames.has(normalizedModel(chatModel))) {
        await generationQueue.run(() => request(baseUrl, '/api/chat', {
          body: {
            model: chatModel,
            messages: [],
            keep_alive: keepAlive,
            options: hardwareOptions(hardwarePreference, { num_ctx: contextTokens }),
          },
          timeoutMs: 120000,
        })).catch(() => undefined);
      }
    } finally {
      if (activeWarmup === run) {
        activeWarmup = null;
        activeWarmupKey = '';
      }
    }
  })();
  activeWarmup = run;
  return run;
}

async function runtimeHealth({ baseUrl, chatModel, embeddingModel, signal }) {
  const [models, running] = await Promise.all([
    listModels({ baseUrl, signal }),
    request(baseUrl, '/api/ps', { method: 'GET', signal, timeoutMs: 15000 }).catch(() => ({ models: [] })),
  ]);
  const installed = new Map(models.map((model) => [normalizedModel(model.name || model.model), model]));
  const loaded = Array.isArray(running.models) ? running.models : [];
  return {
    available: true,
    chatModel: chatModel ? { installed: installed.has(normalizedModel(chatModel)), ...(installed.get(normalizedModel(chatModel)) || {}) } : { installed: false },
    embeddingModel: { installed: installed.has(normalizedModel(embeddingModel)), ...(installed.get(normalizedModel(embeddingModel)) || {}) },
    loaded: loaded.map((entry) => ({ name: entry.name || entry.model, size: entry.size, sizeVram: entry.size_vram, contextLength: entry.context_length })),
    host: { totalMemoryBytes: os.totalmem(), freeMemoryBytes: os.freemem(), architecture: os.arch(), platform: os.platform() },
    queueDepth: generationQueue.depth,
  };
}

module.exports = {
  normalizeBaseUrl, listModels, pullModel, modelIdentity, embed, chat, chatStream, chatJson, unload, warmup, runtimeHealth, extractJson, generationQueue,
  isTransientPullError, explainPullError, stripThinkBlocks,
};
