'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_MODEL_DIR = path.resolve(__dirname, '..', 'models', 'minilm-l6-int8');
const MAX_WORDPIECE_CHARS = 100;

/**
 * Pure-JS BERT WordPiece tokenizer compatible with HuggingFace `tokenizer.json`
 * (BertNormalizer lowercase + strip accents + BertPreTokenizer punctuation split + WordPiece).
 * Zero native Rust/C++ tokenizer dependency — works identically on Windows, x64 Linux, and ARM64 Linux.
 */
class BertWordPieceTokenizer {
  constructor(vocabObj, { clsToken = '[CLS]', sepToken = '[SEP]', unkToken = '[UNK]', padToken = '[PAD]' } = {}) {
    this.vocab = new Map();
    for (const [token, id] of Object.entries(vocabObj)) {
      this.vocab.set(token, Number(id));
    }
    this.clsId = this.vocab.get(clsToken) ?? 101;
    this.sepId = this.vocab.get(sepToken) ?? 102;
    this.unkId = this.vocab.get(unkToken) ?? 100;
    this.padId = this.vocab.get(padToken) ?? 0;
  }

  static fromTokenizerJson(filePath) {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const vocabObj = raw?.model?.vocab;
    if (!vocabObj || typeof vocabObj !== 'object') {
      throw new Error(`Invalid HuggingFace tokenizer.json at ${filePath}: missing model.vocab`);
    }
    return new BertWordPieceTokenizer(vocabObj);
  }

  normalize(text) {
    return String(text || '')
      .replace(/[\u0000\uFFFD]/g, '')
      .replace(/[\t\n\r]/g, ' ')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[\u200B-\u200F\u2060\uFEFF]/g, '')
      .toLowerCase();
  }

  basicTokenize(text) {
    const cleaned = this.normalize(text);
    const out = [];
    let current = '';
    for (const ch of cleaned) {
      const code = ch.codePointAt(0);
      const isSpace = ch === ' ' || /\s/.test(ch);
      const isPunct = (code >= 33 && code <= 47) || (code >= 58 && code <= 64)
        || (code >= 91 && code <= 96) || (code >= 123 && code <= 126)
        || /[\p{P}\p{S}]/u.test(ch);
      if (isSpace) {
        if (current) { out.push(current); current = ''; }
      } else if (isPunct) {
        if (current) { out.push(current); current = ''; }
        out.push(ch);
      } else {
        current += ch;
      }
    }
    if (current) out.push(current);
    return out;
  }

  wordpieceTokenize(word) {
    if (!word) return [];
    if (word.length > MAX_WORDPIECE_CHARS) return [this.unkId];
    const direct = this.vocab.get(word);
    if (direct !== undefined) return [direct];

    const subIds = [];
    let start = 0;
    while (start < word.length) {
      let end = word.length;
      let matchedId = undefined;
      while (start < end) {
        const sub = start > 0 ? '##' + word.slice(start, end) : word.slice(start, end);
        const id = this.vocab.get(sub);
        if (id !== undefined) {
          matchedId = id;
          break;
        }
        end--;
      }
      if (matchedId === undefined) return [this.unkId];
      subIds.push(matchedId);
      start = end;
    }
    return subIds;
  }

  encodeText(text) {
    const words = this.basicTokenize(text);
    const ids = [];
    for (const w of words) {
      const wp = this.wordpieceTokenize(w);
      for (const id of wp) ids.push(id);
    }
    return ids;
  }

  /**
   * Encode (query, passage) pair with `only_second` truncation matching HuggingFace Cross-Encoder convention:
   * [CLS] query_tokens [SEP] passage_tokens [SEP]
   */
  encodePair(query, passage, maxLength = 224) {
    const maxQueryTokens = Math.max(16, Math.min(64, maxLength - 20));
    const qIds = this.encodeText(query).slice(0, maxQueryTokens);
    const maxPassageTokens = Math.max(8, maxLength - qIds.length - 3);
    const pIds = this.encodeText(passage).slice(0, maxPassageTokens);

    const len = qIds.length + pIds.length + 3;
    const inputIds = new Array(len);
    const tokenTypeIds = new Array(len);
    let pos = 0;
    inputIds[pos] = this.clsId;
    tokenTypeIds[pos++] = 0;
    for (let i = 0; i < qIds.length; i++) {
      inputIds[pos] = qIds[i];
      tokenTypeIds[pos++] = 0;
    }
    inputIds[pos] = this.sepId;
    tokenTypeIds[pos++] = 0;
    for (let i = 0; i < pIds.length; i++) {
      inputIds[pos] = pIds[i];
      tokenTypeIds[pos++] = 1;
    }
    inputIds[pos] = this.sepId;
    tokenTypeIds[pos++] = 1;
    return { inputIds, tokenTypeIds };
  }
}

function hasIndicScript(text) {
  return /[\u0900-\u0d7f]/u.test(String(text || ''));
}

function sigmoidScaled(logit, temperature = 3.0) {
  const scaled = Math.max(-20, Math.min(20, Number(logit) / temperature));
  return 1 / (1 + Math.exp(-scaled));
}

let cachedRerankerPromise = null;
let cachedRerankerDir = null;

function resolveRerankerModelDir() {
  const envDir = String(process.env.SEMANTIC_QA_RERANKER_MODEL_DIR || '').trim();
  return envDir || DEFAULT_MODEL_DIR;
}

function isRerankerEnabled() {
  const flag = String(process.env.SEMANTIC_QA_RERANKER_ENABLED ?? '1').trim().toLowerCase();
  return flag !== '0' && flag !== 'false' && flag !== 'off';
}

async function loadCrossEncoderReranker(modelDir = resolveRerankerModelDir()) {
  if (!isRerankerEnabled()) return null;
  if (cachedRerankerPromise && cachedRerankerDir === modelDir) return cachedRerankerPromise;

  const onnxPath = path.join(modelDir, 'model_int8.onnx');
  const tokPath = path.join(modelDir, 'tokenizer.json');
  if (!fs.existsSync(onnxPath) || !fs.existsSync(tokPath)) {
    return null;
  }

  cachedRerankerDir = modelDir;
  cachedRerankerPromise = (async () => {
    let ort;
    try {
      ort = require('onnxruntime-node');
    } catch {
      return null;
    }
    const threads = Number(process.env.SEMANTIC_QA_RERANKER_THREADS || 0) || Math.min(4, Math.max(1, os.cpus()?.length || 2));
    const tokenizer = BertWordPieceTokenizer.fromTokenizerJson(tokPath);
    const session = await ort.InferenceSession.create(onnxPath, {
      executionProviders: ['cpu'],
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
    });
    const inputNames = new Set(session.inputNames || []);

    /**
     * Score an array of candidate passages against a query using dynamic length-bucketed micro-batching.
     * Returns raw cross-encoder logits aligned to `passages`.
     */
    async function scorePairs(query, passages, { maxLength = 224, batchSize = 6 } = {}) {
      if (!passages || !passages.length) return [];
      const encoded = passages.map((text, idx) => ({
        idx,
        ...tokenizer.encodePair(query, text, maxLength),
      }));
      // Sort by sequence length so short passages are never padded to 224 tokens!
      encoded.sort((a, b) => a.inputIds.length - b.inputIds.length);
      const logits = new Array(passages.length).fill(0);

      for (let i = 0; i < encoded.length; i += batchSize) {
        const batch = encoded.slice(i, i + batchSize);
        const bs = batch.length;
        const seqLen = batch[bs - 1].inputIds.length;
        const idsBuf = new BigInt64Array(bs * seqLen);
        const maskBuf = new BigInt64Array(bs * seqLen);
        const ttiBuf = new BigInt64Array(bs * seqLen);

        for (let row = 0; row < bs; row++) {
          const item = batch[row];
          const offset = row * seqLen;
          for (let col = 0; col < item.inputIds.length; col++) {
            idsBuf[offset + col] = BigInt(item.inputIds[col]);
            maskBuf[offset + col] = 1n;
            ttiBuf[offset + col] = BigInt(item.tokenTypeIds[col]);
          }
          for (let col = item.inputIds.length; col < seqLen; col++) {
            idsBuf[offset + col] = BigInt(tokenizer.padId);
            maskBuf[offset + col] = 0n;
            ttiBuf[offset + col] = 0n;
          }
        }

        const feeds = {
          input_ids: new ort.Tensor('int64', idsBuf, [bs, seqLen]),
          attention_mask: new ort.Tensor('int64', maskBuf, [bs, seqLen]),
        };
        if (inputNames.has('token_type_ids')) {
          feeds.token_type_ids = new ort.Tensor('int64', ttiBuf, [bs, seqLen]);
        }

        const output = await session.run(feeds);
        const firstKey = session.outputNames[0];
        const tensor = output[firstKey];
        const data = tensor.data;
        const cols = Array.isArray(tensor.dims) && tensor.dims.length >= 2 ? Number(tensor.dims[1]) : 1;
        for (let row = 0; row < bs; row++) {
          logits[batch[row].idx] = Number(cols >= 2 ? data[(row * cols) + (cols - 1)] : data[row]);
        }
      }
      return logits;
    }

    // One-pair warmup so ONNX runtime graph arena is hot before live traffic arrives
    await scorePairs('What is devotion?', ['Devotion is unconditional love for God.'], { maxLength: 64, batchSize: 1 });
    return {
      modelName: 'ms-marco-MiniLM-L-6-v2-int8',
      threads,
      tokenizer,
      scorePairs,
    };
  })().catch((err) => {
    console.warn('Cross-encoder reranker unavailable, falling back to Stage-1 hybrid:', err?.message || err);
    cachedRerankerPromise = null;
    return null;
  });

  return cachedRerankerPromise;
}

async function preloadCrossEncoderReranker() {
  return loadCrossEncoderReranker();
}

function resetCrossEncoderCache() {
  cachedRerankerPromise = null;
  cachedRerankerDir = null;
}

module.exports = {
  BertWordPieceTokenizer,
  hasIndicScript,
  sigmoidScaled,
  resolveRerankerModelDir,
  isRerankerEnabled,
  loadCrossEncoderReranker,
  preloadCrossEncoderReranker,
  resetCrossEncoderCache,
};
