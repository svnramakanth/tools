'use strict';

const {
  toVectorLiteral,
  explicitlyQuotedPhrases,
  rerankPassageMatches,
  findAcceptedMatch,
  buildSearchResponse,
} = require('./core');
const { EQUIVALENT_GROUPS } = require('./spiritualEquivalents');
const { WEBSITE_DISCOURSES, DISCOURSE_ARCHIVE, matchesSourceType } = require('./sourceScope');
const { extractMultiSentenceSnippet, normalizeSpiritual } = require('./distanceSearch');
const {
  hasIndicScript,
  sigmoidScaled,
  loadCrossEncoderReranker,
} = require('./crossEncoderReranker');

const NUM_WORD_TO_DIGIT = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16',
  seventeen: '17', eighteen: '18', nineteen: '19', twenty: '20', thirty: '30', forty: '40', fifty: '50',
  sixty: '60', seventy: '70', eighty: '80', ninety: '90', hundred: '100', thousand: '1000',
};
const DIGIT_TO_NUM_WORD = Object.fromEntries(Object.entries(NUM_WORD_TO_DIGIT).map(([k, v]) => [v, k]));
const INTERROG_AUX = new Set([
  'who', 'what', 'why', 'how', 'where', 'when', 'is', 'are', 'was', 'were',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'the', 'a', 'an',
]);
const stemMemo = new Map();
const skelMemo = new Map();

const PARADE_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'into',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would',
  'should', 'could', 'can', 'may', 'might', 'must', 'shall', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he',
  'him', 'his', 'she', 'her', 'it', 'its', 'they', 'them', 'their', 'this', 'that', 'these', 'those', 'what',
  'which', 'who', 'whom', 'why', 'how', 'where', 'when', 'about', 'between', 'through', 'during', 'there',
  'here', 'so', 'than', 'too', 'very', 'just', 'also', 'then', 'if', 'please', 'tell', 'explain', 'us', 'am',
]);

const availabilityCache = new WeakMap();
const supportCache = new WeakMap();
const EMBEDDING_CACHE_MAX = 256;
const queryEmbeddingCache = new Map();

function getCachedQueryEmbedding(key) {
  const hit = queryEmbeddingCache.get(key);
  if (!hit) return null;
  // Refresh LRU recency
  queryEmbeddingCache.delete(key);
  queryEmbeddingCache.set(key, hit);
  return hit;
}

function setCachedQueryEmbedding(key, vector) {
  if (!key || !Array.isArray(vector) || !vector.length) return;
  if (queryEmbeddingCache.has(key)) queryEmbeddingCache.delete(key);
  queryEmbeddingCache.set(key, vector);
  if (queryEmbeddingCache.size > EMBEDDING_CACHE_MAX) {
    const oldest = queryEmbeddingCache.keys().next().value;
    queryEmbeddingCache.delete(oldest);
  }
}

async function resolveQueryEmbeddingCached(cacheKey, embedFn) {
  const cached = cacheKey ? getCachedQueryEmbedding(cacheKey) : null;
  if (cached) return cached;
  const vector = await embedFn();
  if (cacheKey && Array.isArray(vector) && vector.length) {
    setCachedQueryEmbedding(cacheKey, vector);
  }
  return vector;
}

const ASCII_ONLY_RE = /^[\x00-\x7F]*$/;

function foldText(value) {
  const s = String(value || '');
  const base = ASCII_ONLY_RE.test(s)
    ? s
    : s.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').replace(/[\u200B-\u200F\u2060\uFEFF]/gu, '').normalize('NFC');
  return base.replace(/['’`´]s\b/giu, '').toLowerCase();
}

function tokenizeAll(text) {
  return foldText(text).match(/[a-z0-9]+|[\u0900-\u097f\u0b80-\u0bff\u0c00-\u0c7f\u0d00-\u0d7f]+/gu) || [];
}

function tokenizeQuery(query) {
  return tokenizeAll(query).filter((token) => token.length >= 2 || /^\d+$/.test(token));
}

function normalizeNumberPhrases(text) {
  const tens = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const ones = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
  const extras = [];
  const re = /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b/g;
  let m;
  while ((m = re.exec(String(text || '').toLowerCase())) !== null) {
    extras.push(String(tens[m[1]] + ones[m[2]]));
  }
  return extras;
}

function lightStem(word) {
  const cached = stemMemo.get(word);
  if (cached !== undefined) return cached;
  let w = String(word || '');
  if (/^[a-z]{4,}$/.test(w)) {
    if (w.endsWith('ational')) w = w.slice(0, -5);
    else if (w.endsWith('ization')) w = w.slice(0, -5);
    else if (w.endsWith('iveness') || w.endsWith('fulness') || w.endsWith('ousness')) w = w.slice(0, -4);
    else if (w.endsWith('ically') && w.length > 7) w = w.slice(0, -4);
    else if (w.endsWith('ities') && w.length > 6) w = w.slice(0, -5);
    else if (w.endsWith('ality') && w.length > 6) w = w.slice(0, -3);
    else if (w.endsWith('ity') && w.length > 5) w = w.slice(0, -3);
    else if (w.endsWith('ation') && w.length > 6) w = w.slice(0, -5);
    else if (w.endsWith('ments') && w.length > 6) w = w.slice(0, -5);
    else if (w.endsWith('ment') && w.length > 6) w = w.slice(0, -4);
    else if (w.endsWith('ness') && w.length > 6) w = w.slice(0, -4);
    else if (w.endsWith('ences') && w.length > 7) w = w.slice(0, -5);
    else if (w.endsWith('ances') && w.length > 7) w = w.slice(0, -5);
    else if (w.endsWith('ence') && w.length > 6) w = w.slice(0, -4);
    else if (w.endsWith('ance') && w.length > 6) w = w.slice(0, -4);
    else if (w.endsWith('tion') && w.length > 6) w = w.slice(0, -3);
    else if (w.endsWith('sion') && w.length > 6) w = w.slice(0, -3);
    else if (w.endsWith('able') && w.length > 6) w = w.slice(0, -4);
    else if (w.endsWith('ible') && w.length > 6) w = w.slice(0, -4);
    else if (w.endsWith('ical') && w.length > 6) w = w.slice(0, -4);
    else if (w.endsWith('ying') && w.length > 5) w = `${w.slice(0, -4)}y`;
    else if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3).replace(/([bcdfghjklmnpqrstvwxz])\1$/, '$1');
    else if (w.endsWith('ied') && w.length > 5) w = `${w.slice(0, -3)}y`;
    else if (w.endsWith('ies') && w.length > 4) w = `${w.slice(0, -3)}y`;
    else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2).replace(/([bcdfghjklmnpqrstvwxz])\1$/, '$1');
    else if (w.endsWith('es') && w.length > 4) w = w.slice(0, -2);
    else if (w.endsWith('ly') && w.length > 5) w = w.slice(0, -2);
    else if (w.endsWith('er') && w.length > 5) w = w.slice(0, -2);
    else if (w.endsWith('al') && w.length > 5) w = w.slice(0, -2);
    else if (w.endsWith('ive') && w.length > 5) w = w.slice(0, -3);
    else if (w.endsWith('ous') && w.length > 5) w = w.slice(0, -3);
    else if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is') && w.length > 3) w = w.slice(0, -1);
    if (w.endsWith('e') && w.length > 4) w = w.slice(0, -1);
  }
  if (stemMemo.size < 80000) stemMemo.set(word, w);
  return w;
}

function indicSkeleton(word) {
  const cached = skelMemo.get(word);
  if (cached !== undefined) return cached;
  let res = '';
  if (/^[a-z]{3,}$/.test(word)) {
    res = word
      .replace(/r[iu](?=[bcdfghjklmnpqrstvwxz])/g, 'r')
      .replace(/aa+/g, 'a')
      .replace(/ee+|ii+/g, 'i')
      .replace(/oo+|uu+/g, 'u')
      .replace(/w/g, 'v')
      .replace(/gn|gy/g, 'jn')
      .replace(/sh/g, 's')
      .replace(/([kgcjtdpb])h/g, '$1')
      .replace(/y$/g, 'i')
      .replace(/([a-z])\1+/g, '$1');
  }
  if (skelMemo.size < 80000) skelMemo.set(word, res);
  return res;
}

function editDistLeq(a, b, maxD) {
  if (Math.abs(a.length - b.length) > maxD) return false;
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  let prev = new Array(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;
  for (let i = 1; i <= la; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j += 1) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxD) return false;
    prev = cur;
  }
  return prev[lb] <= maxD;
}

function buildSmartShingles(rawToks, maxBigrams = 10, maxTrigrams = 6) {
  const bigrams = [];
  const trigrams = [];
  for (let i = 0; i < rawToks.length - 1; i += 1) {
    const a = rawToks[i];
    const b = rawToks[i + 1];
    const bothStop = PARADE_STOPWORDS.has(a) && PARADE_STOPWORDS.has(b);
    const leadAux = i === 0 && INTERROG_AUX.has(a) && INTERROG_AUX.has(b);
    if (!bothStop && !leadAux) bigrams.push(`${a} ${b}`);
  }
  for (let i = 0; i < rawToks.length - 2; i += 1) {
    const a = rawToks[i];
    const b = rawToks[i + 1];
    const c = rawToks[i + 2];
    const contentCnt = [a, b, c].filter((t) => !PARADE_STOPWORDS.has(t)).length;
    if (contentCnt >= 2) trigrams.push(`${a} ${b} ${c}`);
  }
  return {
    bigrams: [...new Set(bigrams)].slice(0, maxBigrams),
    trigrams: [...new Set(trigrams)].slice(0, maxTrigrams),
  };
}

function buildQueryMatcher(termInfos) {
  const exactMap = new Map();
  const stemMap = new Map();
  const skelMap = new Map();
  const synLookup = new Map();
  const compoundMap = new Map();
  const oovList = [];
  for (let ti = 0; ti < termInfos.length; ti += 1) {
    const info = termInfos[ti];
    exactMap.set(info.tok, ti);
    for (const v of info.variants) if (!exactMap.has(v)) exactMap.set(v, ti);
    if (info.stem.length >= 3 && !stemMap.has(info.stem)) stemMap.set(info.stem, ti);
    if (info.skel && info.skel.length >= 4 && !skelMap.has(info.skel)) skelMap.set(info.skel, ti);
    for (const s of info.syns) if (!synLookup.has(s)) synLookup.set(s, ti);
    if (info.isOov) oovList.push({ ti, tok: info.tok, maxD: info.tok.length >= 6 ? 2 : 1 });
  }
  for (let ti = 0; ti < termInfos.length - 1; ti += 1) {
    const a = termInfos[ti].tok;
    const b = termInfos[ti + 1].tok;
    if (/^[a-z]{2,}$/.test(a) && /^[a-z]{3,}$/.test(b) && (a.length + b.length) >= 6) {
      const joined = `${a}${b}`;
      if (!compoundMap.has(joined)) compoundMap.set(joined, [ti, ti + 1]);
      const jSkel = indicSkeleton(joined);
      if (jSkel && jSkel.length >= 5 && !compoundMap.has(jSkel)) compoundMap.set(jSkel, [ti, ti + 1]);
    }
  }
  return { exactMap, stemMap, skelMap, synLookup, compoundMap, oovList };
}

function analyzeTokensProximity(docToks, termInfos, matcher, bigramSet, totalIdf) {
  const nTerms = termInfos.length;
  const matchedBest = new Float32Array(nTerms);
  if (!docToks.length || !nTerms) return { idfCov: 0, winIdfCov: 0, minSpan: 0, bigramCov: 0, matchedCount: 0, matchedBest };
  const { exactMap, stemMap, skelMap, synLookup, compoundMap, oovList } = matcher;
  const hits = [];
  const seenBg = new Set();

  for (let i = 0; i < docToks.length; i += 1) {
    const dt = docToks[i];
    if (bigramSet.size && i + 1 < docToks.length) {
      const bg = `${dt} ${docToks[i + 1]}`;
      if (bigramSet.has(bg)) seenBg.add(bg);
    }
    let ti = exactMap.get(dt);
    let w = 0;
    if (ti !== undefined) {
      w = dt === termInfos[ti].tok ? 1.0 : 0.94;
    } else if (dt.length >= 3 && !PARADE_STOPWORDS.has(dt)) {
      const sk = dt.length >= 4 ? indicSkeleton(dt) : '';
      if (compoundMap && compoundMap.size && dt.length >= 6) {
        const pair = compoundMap.get(dt) ?? (sk && sk.length >= 5 ? compoundMap.get(sk) : undefined);
        if (pair) {
          const [tiA, tiB] = pair;
          hits.push({ pos: i, ti: tiA, w: 0.96 }, { pos: i + 0.5, ti: tiB, w: 0.96 });
          if (0.96 > matchedBest[tiA]) matchedBest[tiA] = 0.96;
          if (0.96 > matchedBest[tiB]) matchedBest[tiB] = 0.96;
          const pairBg = `${termInfos[tiA].tok} ${termInfos[tiB].tok}`;
          if (bigramSet.has(pairBg)) seenBg.add(pairBg);
          continue;
        }
      }
      const st = lightStem(dt);
      ti = stemMap.get(st);
      if (ti !== undefined) {
        w = 0.92;
      } else {
        if (sk && sk.length >= 4) {
          ti = skelMap.get(sk);
          if (ti !== undefined) w = 0.92;
        }
        if (w === 0) {
          ti = synLookup.get(dt) ?? synLookup.get(st);
          if (ti !== undefined) w = 0.74;
        }
        if (w === 0 && oovList.length && dt.length >= 4) {
          for (const o of oovList) {
            if (editDistLeq(o.tok, dt, o.maxD)) { ti = o.ti; w = 0.84; break; }
          }
        }
      }
    }
    if (w > 0 && ti !== undefined) {
      hits.push({ pos: i, ti, w });
      if (w > matchedBest[ti]) matchedBest[ti] = w;
    }
  }

  let matchedIdf = 0;
  let matchedCount = 0;
  for (let ti = 0; ti < nTerms; ti += 1) {
    if (matchedBest[ti] > 0) {
      matchedIdf += termInfos[ti].idf * matchedBest[ti];
      matchedCount += 1;
    }
  }
  const idfCov = totalIdf > 0 ? matchedIdf / totalIdf : 0;
  const bigramCov = bigramSet.size ? seenBg.size / bigramSet.size : 0;

  let bestWindowScore = 0;
  let bestWinIdfCov = 0;
  if (matchedCount >= 2 && hits.length >= 2) {
    const counts = new Int32Array(nTerms);
    let winIdf = 0;
    let distinct = 0;
    let left = 0;
    for (let right = 0; right < hits.length; right += 1) {
      const hr = hits[right];
      if (counts[hr.ti] === 0) { distinct += 1; winIdf += termInfos[hr.ti].idf * matchedBest[hr.ti]; }
      counts[hr.ti] += 1;
      while (hits[right].pos - hits[left].pos > 50) {
        const hl = hits[left];
        left += 1;
        counts[hl.ti] -= 1;
        if (counts[hl.ti] === 0) { distinct -= 1; winIdf -= termInfos[hl.ti].idf * matchedBest[hl.ti]; }
      }
      while (left < right && counts[hits[left].ti] > 1) {
        counts[hits[left].ti] -= 1;
        left += 1;
      }
      const wCov = Math.min(1.0, Math.max(0, winIdf) / totalIdf);
      if (wCov > bestWinIdfCov) bestWinIdfCov = wCov;
      if (distinct >= 2) {
        const span = hits[right].pos - hits[left].pos + 1;
        const density = 1.0 / (1.0 + Math.max(0, span - distinct) / 5.5);
        const sc = wCov * density;
        if (sc > bestWindowScore) bestWindowScore = sc;
      }
    }
  } else if (matchedCount === 1) {
    bestWinIdfCov = idfCov;
    bestWindowScore = idfCov * 0.45;
  }
  return { idfCov, winIdfCov: bestWinIdfCov, minSpan: bestWindowScore, bigramCov, matchedCount, matchedBest };
}

function buildPhoneticBigrams(rawToks, exactDfMap, skelToWords, compoundMaxDf = 500, rareMaxDf = 60) {
  const canonicalOf = (tok) => {
    if (!tok || tok.length < 3 || PARADE_STOPWORDS.has(tok)) return [tok];
    // Only expand phonetic spellings for rare/Sanskrit/non-canonical terms so common English
    // queries don't pay extra phrase-clause overhead or noisy alternative spellings.
    if ((exactDfMap.get(tok) || 0) >= rareMaxDf) return [tok];
    const sk = indicSkeleton(tok);
    if (!sk || sk.length < 4) return [tok];
    const cands = (skelToWords.get(sk) || []).slice(0, 2).map((c) => c.w);
    return cands.length ? [...new Set([tok, ...cands])] : [tok];
  };
  const out = [];
  for (let i = 0; i < rawToks.length - 1; i += 1) {
    const a = rawToks[i];
    const b = rawToks[i + 1];
    if (PARADE_STOPWORDS.has(a) || PARADE_STOPWORDS.has(b)) continue;
    const ca = canonicalOf(a);
    const cb = canonicalOf(b);
    for (const wa of ca) {
      for (const wb of cb) {
        if (wa === a && wb === b) continue;
        out.push(`${wa} ${wb}`);
      }
    }
    // Compound-anchored bigram: if (a + b) forms a Sanskrit sandhi/avagraha compound and c follows,
    // emit "<compound> <canon(c)>" (e.g., "na bhuktam kshiyate" -> "nabhuktam ksiyate", "na'bhuktam ksiyate").
    if (i + 2 < rawToks.length && !PARADE_STOPWORDS.has(a) && !PARADE_STOPWORDS.has(b) && !PARADE_STOPWORDS.has(rawToks[i + 2])
      && /^[a-z]{2,}$/.test(a) && /^[a-z]{3,}$/.test(b) && (a.length + b.length) >= 6
      && Math.min(exactDfMap.get(a) || 0, exactDfMap.get(b) || 0) < rareMaxDf) {
      const joined = `${a}${b}`;
      const jSkel = indicSkeleton(joined);
      const compWords = [];
      const jDf = exactDfMap.get(joined) || 0;
      if (jDf >= 1 && jDf <= compoundMaxDf && !PARADE_STOPWORDS.has(joined)) compWords.push(joined);
      if (jSkel && jSkel.length >= 5) {
        for (const c of (skelToWords.get(jSkel) || []).slice(0, 3)) {
          if (c.df <= compoundMaxDf && !PARADE_STOPWORDS.has(c.w)) compWords.push(c.w);
        }
      }
      if (compWords.length) {
        const cc = canonicalOf(rawToks[i + 2]);
        for (const cw of [...new Set(compWords)].slice(0, 3)) {
          for (const wc of cc.slice(0, 2)) {
            out.push(`${cw} ${wc}`);
          }
        }
      }
    }
  }
  return [...new Set(out)].slice(0, 8);
}

function buildContentBigrams(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const a = tokens[i];
    const b = tokens[i + 1];
    if (!PARADE_STOPWORDS.has(a) && !PARADE_STOPWORDS.has(b)) {
      out.push(`${a} ${b}`);
    }
  }
  return [...new Set(out)].slice(0, 5);
}

function zNormalize(list, scoreKey) {
  const out = new Map();
  if (!list.length) return out;
  const vals = list.map((row) => Number(row[scoreKey] || 0));
  const mean = vals.reduce((acc, v) => acc + v, 0) / vals.length;
  const variance = vals.reduce((acc, v) => acc + ((v - mean) * (v - mean)), 0) / vals.length;
  const std = Math.sqrt(variance);
  const top = vals[0];
  const floor = vals[vals.length - 1];
  const span = Math.max(top - floor, 1e-6);
  for (let i = 0; i < list.length; i += 1) {
    const v = vals[i];
    const z = std > 1e-6 ? Math.max(0, Math.min(4.5, (v - mean) / std)) : (v > 0 ? 1.0 : 0);
    const mm = (v - floor) / span;
    out.set(list[i].source_id, { raw: v, z, mm, rank: i + 1, row: list[i] });
  }
  return out;
}

/**
 * Detect whether PostgreSQL has ParadeDB pg_search active with our two BM25 indexes
 * and whether the unified cross-field `full_text` column is indexed on records.
 * Cached per pool with a short TTL so newly created indexes are picked up automatically.
 */
async function getParadeCapabilities(pool, { forceRefresh = false } = {}) {
  if (!pool || typeof pool.query !== 'function') return { available: false, hasFullText: false };
  const cached = !forceRefresh && availabilityCache.get(pool);
  if (cached && cached.expiresAt > Date.now()) {
    return { available: cached.available, hasFullText: Boolean(cached.hasFullText) };
  }
  try {
    const { rows: [row] } = await pool.query(`
      SELECT
        EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_search') AS has_ext,
        EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_records_bm25_idx') AS has_rec_idx,
        EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_passages_bm25_idx') AS has_pass_idx,
        EXISTS (
          SELECT 1 FROM pg_indexes
          WHERE schemaname = 'semantic_qa'
            AND indexname = 'semantic_qa_records_bm25_idx'
            AND indexdef LIKE '%full_text%'
        ) AS has_full_text
    `);
    const available = Boolean(row?.has_ext && row?.has_rec_idx && row?.has_pass_idx);
    const hasFullText = available && Boolean(row?.has_full_text);
    availabilityCache.set(pool, { available, hasFullText, expiresAt: Date.now() + (available ? 300000 : 30000) });
    return { available, hasFullText };
  } catch {
    availabilityCache.set(pool, { available: false, hasFullText: false, expiresAt: Date.now() + 30000 });
    return { available: false, hasFullText: false };
  }
}

async function hasParadeSearch(pool, { forceRefresh = false } = {}) {
  const { available } = await getParadeCapabilities(pool, { forceRefresh });
  return available;
}

function invalidateParadeCache(pool) {
  if (pool) {
    availabilityCache.delete(pool);
    supportCache.delete(pool);
  }
}

/**
 * Populate rich searchable columns on semantic_qa.records (parent Q&A titles, brief_question,
 * blog excerpts, asked_by, devotee_name, language, source_type, published flag) and build/refresh
 * ParadeDB v2 Tantivy BM25 indexes on both semantic_qa.records and semantic_qa.passages.
 * Safely no-ops if pg_search is not installed in the database.
 */
async function ensureParadeSearchIndexes(client) {
  const { rows: [ext] } = await client.query(`
    SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_search') AS available,
           EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_search') AS installed
  `);
  if (!ext?.available && !ext?.installed) return { enabled: false };
  if (!ext.installed) {
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_search').catch(() => {});
    const { rows: [check] } = await client.query(`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_search') AS installed`);
    if (!check?.installed) return { enabled: false };
  }

  await client.query(`
    ALTER TABLE semantic_qa.records
      ADD COLUMN IF NOT EXISTS parent_title TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS question_context TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS meta_text TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS full_text TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS published_flag BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS lang_code TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS type_code TEXT NOT NULL DEFAULT ''
  `);

  // Check whether public source tables are readable by the current DB role so enrichment works
  // both in full website deployments and standalone semantic-qa instances.
  const { rows: [pubTables] } = await client.query(`
    SELECT
      to_regclass('public.qna_questions') IS NOT NULL AND to_regclass('public.qna') IS NOT NULL AS has_qna,
      to_regclass('public.blogs') IS NOT NULL AS has_blogs,
      to_regclass('public.miracles') IS NOT NULL AS has_miracles
  `);

  if (pubTables?.has_qna) {
    await client.query(`
      WITH computed AS (
        SELECT
          r2.source_id,
          COALESCE(CASE WHEN q.title IS NOT NULL AND lower(trim(q.title)) <> lower(trim(r2.question)) THEN q.title ELSE '' END, '') AS parent_title,
          COALESCE(concat_ws(' ',
            NULLIF(COALESCE(r2.metadata->>'question_context', r2.metadata->>'source_context', ''), ''),
            NULLIF(trim(regexp_replace(COALESCE(q.brief_question, ''), '<[^>]+>', ' ', 'g')), ''),
            ${pubTables.has_blogs ? `NULLIF(trim(regexp_replace(COALESCE(b.excerpt, ''), '<[^>]+>', ' ', 'g')), '')` : `NULL`}
          ), '') AS question_context,
          COALESCE(concat_ws(' ',
            NULLIF(trim(COALESCE(qq.asked_by, '')), ''),
            ${pubTables.has_miracles ? `NULLIF(trim(COALESCE(m.devotee_name, '')), '')` : `NULL`},
            NULLIF(COALESCE(r2.metadata->>'source_type', ''), '')
          ), '') AS meta_text,
          COALESCE((r2.metadata->>'published_on_website')::boolean, true) AS published_flag,
          UPPER(COALESCE(r2.metadata->>'language', '')) AS lang_code,
          LOWER(COALESCE(r2.metadata->>'source_type', '')) AS type_code,
          r2.question,
          r2.answer
        FROM semantic_qa.records r2
        LEFT JOIN public.qna_questions qq ON r2.metadata->>'source_table' = 'qna_questions' AND r2.metadata->>'original_record_id' = qq.id::text
        LEFT JOIN public.qna q ON q.id = qq.qna_id
        ${pubTables.has_blogs ? `LEFT JOIN public.blogs b ON r2.metadata->>'source_table' = 'blogs' AND r2.metadata->>'original_record_id' = b.id::text` : ''}
        ${pubTables.has_miracles ? `LEFT JOIN public.miracles m ON r2.metadata->>'source_table' = 'miracles' AND r2.metadata->>'original_record_id' = m.id::text` : ''}
      ),
      src AS (
        SELECT
          source_id,
          parent_title,
          question_context,
          meta_text,
          concat_ws(E'\n',
            NULLIF(trim(question), ''),
            NULLIF(trim(parent_title), ''),
            NULLIF(trim(question_context), ''),
            NULLIF(trim(answer), ''),
            NULLIF(trim(meta_text), '')
          ) AS full_text,
          published_flag,
          lang_code,
          type_code
        FROM computed
      )
      UPDATE semantic_qa.records r
      SET
        parent_title = src.parent_title,
        question_context = src.question_context,
        meta_text = src.meta_text,
        full_text = src.full_text,
        published_flag = src.published_flag,
        lang_code = src.lang_code,
        type_code = src.type_code
      FROM src
      WHERE r.source_id = src.source_id
        AND (
          r.parent_title IS DISTINCT FROM src.parent_title
          OR r.question_context IS DISTINCT FROM src.question_context
          OR r.meta_text IS DISTINCT FROM src.meta_text
          OR r.full_text IS DISTINCT FROM src.full_text
          OR r.published_flag IS DISTINCT FROM src.published_flag
          OR r.lang_code IS DISTINCT FROM src.lang_code
          OR r.type_code IS DISTINCT FROM src.type_code
        )
    `);
  } else {
    await client.query(`
      WITH src AS (
        SELECT
          r2.source_id,
          COALESCE(r2.metadata->>'parent_title', '') AS parent_title,
          COALESCE(r2.metadata->>'question_context', r2.metadata->>'source_context', '') AS question_context,
          concat_ws(' ', NULLIF(COALESCE(r2.metadata->>'asked_by', ''), ''), NULLIF(COALESCE(r2.metadata->>'source_type', ''), '')) AS meta_text,
          concat_ws(E'\n',
            NULLIF(trim(r2.question), ''),
            NULLIF(trim(COALESCE(r2.metadata->>'parent_title', '')), ''),
            NULLIF(trim(COALESCE(r2.metadata->>'question_context', r2.metadata->>'source_context', '')), ''),
            NULLIF(trim(r2.answer), ''),
            NULLIF(trim(COALESCE(r2.metadata->>'asked_by', '')), '')
          ) AS full_text,
          COALESCE((r2.metadata->>'published_on_website')::boolean, true) AS published_flag,
          UPPER(COALESCE(r2.metadata->>'language', '')) AS lang_code,
          LOWER(COALESCE(r2.metadata->>'source_type', '')) AS type_code
        FROM semantic_qa.records r2
      )
      UPDATE semantic_qa.records r
      SET
        parent_title = src.parent_title,
        question_context = src.question_context,
        meta_text = src.meta_text,
        full_text = src.full_text,
        published_flag = src.published_flag,
        lang_code = src.lang_code,
        type_code = src.type_code
      FROM src
      WHERE r.source_id = src.source_id
        AND (
          r.parent_title IS DISTINCT FROM src.parent_title
          OR r.question_context IS DISTINCT FROM src.question_context
          OR r.meta_text IS DISTINCT FROM src.meta_text
          OR r.full_text IS DISTINCT FROM src.full_text
          OR r.published_flag IS DISTINCT FROM src.published_flag
          OR r.lang_code IS DISTINCT FROM src.lang_code
          OR r.type_code IS DISTINCT FROM src.type_code
        )
    `);
  }

  // Upgrade existing records BM25 index in-place if it predates the unified cross-field full_text column.
  const { rows: [existingRecIdx] } = await client.query(`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_records_bm25_idx'
  `);
  if (existingRecIdx && !String(existingRecIdx.indexdef || '').includes('full_text')) {
    await client.query('DROP INDEX IF EXISTS semantic_qa.semantic_qa_records_bm25_idx');
  }

  await client.query(`
    CREATE INDEX IF NOT EXISTS semantic_qa_records_bm25_idx ON semantic_qa.records
    USING paradedb (
      source_id,
      (question::pdb.unicode_words('stemmer=english', 'ascii_folding=true', 'stopwords_language=english')),
      (question::pdb.unicode_words('ascii_folding=true', 'alias=question_exact')),
      (parent_title::pdb.unicode_words('stemmer=english', 'ascii_folding=true', 'stopwords_language=english')),
      (parent_title::pdb.unicode_words('ascii_folding=true', 'alias=parent_title_exact')),
      (question_context::pdb.unicode_words('stemmer=english', 'ascii_folding=true', 'stopwords_language=english')),
      (answer::pdb.unicode_words('stemmer=english', 'ascii_folding=true', 'stopwords_language=english')),
      (answer::pdb.unicode_words('ascii_folding=true', 'alias=answer_exact')),
      (full_text::pdb.unicode_words('stemmer=english', 'ascii_folding=true', 'stopwords_language=english')),
      (full_text::pdb.unicode_words('ascii_folding=true', 'alias=full_text_exact')),
      (meta_text::pdb.unicode_words('ascii_folding=true')),
      published_flag,
      lang_code,
      type_code
    )
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS semantic_qa_passages_bm25_idx ON semantic_qa.passages
    USING paradedb (
      source_id,
      passage_index,
      (passage_text::pdb.unicode_words('stemmer=english', 'ascii_folding=true', 'stopwords_language=english')),
      (passage_text::pdb.unicode_words('ascii_folding=true', 'alias=passage_exact')),
      (associated_question::pdb.unicode_words('stemmer=english', 'ascii_folding=true', 'stopwords_language=english'))
    )
  `);

  return { enabled: true };
}

/**
 * Load lightweight corpus vocabulary (for OOV-only smart fuzzy) and domain synonyms
 * once per pool (~12ms), cached for 10 minutes.
 */
/**
 * Load corpus exact+stem DF vocabulary (for true IDF, Indic phonetic skeletons, and zero-noise OOV fuzzy)
 * and domain synonyms once per pool, cached for 10 minutes.
 */
async function loadSupportData(pool) {
  const cached = supportCache.get(pool);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const knownVocab = new Set();
  const exactDfMap = new Map();
  const stemDfMap = new Map();
  const skelToWords = new Map();
  let totalDocs = 10000;

  try {
    const { rows } = await pool.query(`
      SELECT question, parent_title, answer AS ans
      FROM semantic_qa.records
      WHERE published_flag = true AND type_code NOT IN ('community', 'quote')
    `);
    if (rows.length && Object.prototype.hasOwnProperty.call(rows[0], 'ans')) {
      totalDocs = Math.max(1, rows.length);
      const avagrahaDfMap = new Map();
      for (const r of rows) {
        const combined = `${r.question || ''} ${r.parent_title || ''} ${r.ans || ''}`;
        const folded = foldText(combined);
        const toks = folded.match(/[a-z0-9]+|[\u0900-\u097f\u0b80-\u0bff\u0c00-\u0c7f\u0d00-\u0d7f]+/gu) || [];
        const seenW = new Set();
        const seenS = new Set();
        for (const w of toks) {
          if (w.length < 2) continue;
          if (!seenW.has(w)) {
            seenW.add(w);
            exactDfMap.set(w, (exactDfMap.get(w) || 0) + 1);
          }
          const st = lightStem(w);
          if (!seenS.has(st)) {
            seenS.add(st);
            stemDfMap.set(st, (stemDfMap.get(st) || 0) + 1);
          }
        }
        // Index Sanskrit avagraha / apostrophe-bridged compounds (e.g., na'bhuktam, so'ham)
        // because Tantivy's English tokenizer keeps internal apostrophes as single tokens.
        const avMatches = folded.match(/[a-z]{2,}'[a-z]{3,}/g);
        if (avMatches) {
          const seenAv = new Set();
          for (const av of avMatches) {
            if (seenAv.has(av)) continue;
            seenAv.add(av);
            avagrahaDfMap.set(av, (avagrahaDfMap.get(av) || 0) + 1);
          }
        }
      }
      for (const [w, nd] of exactDfMap.entries()) {
        if (nd >= 2) knownVocab.add(w);
        if (nd < 2 && w.length < 7) continue;
        const sk = indicSkeleton(w);
        if (sk && sk.length >= 4) {
          if (!skelToWords.has(sk)) skelToWords.set(sk, []);
          skelToWords.get(sk).push({ w, df: nd });
        }
      }
      for (const [av, nd] of avagrahaDfMap.entries()) {
        const sk = indicSkeleton(av.replace(/'/g, ''));
        if (sk && sk.length >= 5) {
          if (!skelToWords.has(sk)) skelToWords.set(sk, []);
          skelToWords.get(sk).push({ w: av, df: nd });
        }
      }
      for (const arr of skelToWords.values()) arr.sort((a, b) => b.df - a.df);
    } else {
      const { rows: statRows } = await pool.query(`
        SELECT word, ndoc FROM ts_stat('SELECT search_vector FROM semantic_qa.records WHERE published_flag = true') WHERE ndoc >= 2
      `);
      for (const row of statRows) {
        const w = foldText(row.word);
        const nd = Number(row.ndoc || 2);
        knownVocab.add(w);
        exactDfMap.set(w, nd);
        stemDfMap.set(lightStem(w), Math.max(stemDfMap.get(lightStem(w)) || 0, nd));
      }
    }
  } catch {
    try {
      const { rows: statRows } = await pool.query(`
        SELECT word FROM ts_stat('SELECT search_vector FROM semantic_qa.records WHERE published_flag = true') WHERE ndoc >= 2
      `);
      for (const row of statRows) {
        const w = foldText(row.word);
        knownVocab.add(w);
        exactDfMap.set(w, 2);
        stemDfMap.set(lightStem(w), 2);
      }
    } catch { /* graceful empty vocab fallback */ }
  }

  const synonyms = new Map();
  // Corpus-wide honorifics & highly polysemous words that cause noisy synonym floods if expanded
  const SYNONYM_BLOCKLIST = new Set(['swami', 'being', 'mana']);
  const addSynEntry = (key, target) => {
    if (!key) return;
    if (!synonyms.has(key)) synonyms.set(key, []);
    const arr = synonyms.get(key);
    if (!arr.includes(target)) arr.push(target);
  };
  const addSyn = (a, b, { maxTargetDfRatio = 1.0 } = {}) => {
    const ka = foldText(a).trim();
    const kb = foldText(b).trim();
    if (!ka || !kb || ka === kb || ka.includes(' ') || kb.includes(' ')) return;
    if (SYNONYM_BLOCKLIST.has(ka) || SYNONYM_BLOCKLIST.has(kb)) return;
    const kbDf = exactDfMap.get(kb) || 0;
    if (exactDfMap.size > 0 && kbDf < 2) return;
    if (exactDfMap.size > 50 && maxTargetDfRatio < 1.0 && kbDf > totalDocs * maxTargetDfRatio) return;
    const skA = indicSkeleton(ka);
    const skB = indicSkeleton(kb);
    if (skA && skA.length >= 4 && skA === skB) return;
    addSynEntry(ka, kb);
    const stA = lightStem(ka);
    if (stA && stA.length >= 3) addSynEntry(`~${stA}`, kb);
  };

  // Seed curated domain clusters FIRST so exact spiritual equivalents (statue↔idol, pride↔ego,
  // monk↔samnyasi/sanyasi, agni↔fire) always outrank lower-weight table entries.
  if (Array.isArray(EQUIVALENT_GROUPS)) {
    for (const group of EQUIVALENT_GROUPS) {
      for (const a of group) {
        for (const b of group) {
          if (a !== b) addSyn(a, b);
        }
      }
    }
  }

  try {
    const { rows } = await pool.query(`
      SELECT term, synonym, weight FROM public.search_synonyms WHERE weight >= 0.8 AND category <> 'general' ORDER BY weight DESC
    `);
    for (const row of rows) {
      const w = Number(row.weight ?? 1.0);
      addSyn(row.term, row.synonym, { maxTargetDfRatio: w < 0.9 ? 0.14 : 1.0 });
    }
  } catch { /* public.search_synonyms optional */ }

  try {
    const { rows } = await pool.query(`
      SELECT source_term, expanded_term, bidirectional FROM public.search_concept_graph WHERE enabled = true
    `);
    for (const row of rows) {
      addSyn(row.source_term, row.expanded_term, { maxTargetDfRatio: 0.25 });
      if (row.bidirectional) addSyn(row.expanded_term, row.source_term, { maxTargetDfRatio: 0.25 });
    }
  } catch { /* public.search_concept_graph optional */ }

  const getIdf = (w) => {
    const df = Math.max(exactDfMap.get(w) || 0, Math.round((stemDfMap.get(lightStem(w)) || 0) * 0.7));
    return Math.log((totalDocs + 1) / (df + 0.5)) + 0.5;
  };

  const data = { knownVocab, exactDfMap, stemDfMap, skelToWords, totalDocs, getIdf, synonyms };
  supportCache.set(pool, { data, expiresAt: Date.now() + 600000 });
  return data;
}

/**
 * Stem-aware domain synonym lookup that resolves inflected/plural query words
 * (e.g. "statues" -> "idol", "idols" -> "statue") and deduplicates candidates by stem
 * so plural variants never crowd out distinct semantic roots.
 */
function lookupSynonyms(synonyms, token, max = 3) {
  if (!synonyms || typeof synonyms.get !== 'function') return [];
  const clean = foldText(token).trim();
  if (!clean) return [];
  const stem = lightStem(clean);
  const raw = [
    ...(synonyms.get(clean) || []),
    ...(stem ? (synonyms.get(`~${stem}`) || []) : []),
  ];
  if (!raw.length) return [];
  const seenStems = new Set([stem || clean]);
  const out = [];
  for (const cand of raw) {
    const cs = lightStem(cand) || cand;
    if (seenStems.has(cs)) continue;
    seenStems.add(cs);
    out.push(cand);
    if (out.length >= max) break;
  }
  return out;
}

function allowedTypesForScope(sourceType) {
  if (!sourceType || sourceType === 'all' || sourceType === DISCOURSE_ARCHIVE) return null;
  if (sourceType === WEBSITE_DISCOURSES) return ['discourse', 'blog'];
  return [String(sourceType).toLowerCase()];
}

function detectQueryScriptLanguages(query) {
  const text = String(query || '');
  const hasLatin = /[A-Za-z]{2,}/.test(text);
  if (/[\u0C00-\u0C7F]/u.test(text)) return hasLatin ? ['TEL', 'ENG'] : ['TEL'];
  if (/[\u0D00-\u0D7F]/u.test(text)) return hasLatin ? ['MAM', 'ENG'] : ['MAM'];
  if (/[\u0900-\u097F]/u.test(text)) return ['HIN', 'SAN', 'ENG'];
  if (/[\u0B80-\u0BFF]/u.test(text)) return hasLatin ? ['TAM', 'ENG'] : ['TAM'];
  return null;
}

function resolveEffectiveLanguages(languages, { defaultEnglish = true, query = '' } = {}) {
  const raw = Array.isArray(languages) ? languages : (languages ? [languages] : []);
  const cleaned = raw.map((l) => String(l || '').trim().toUpperCase()).filter(Boolean);
  if (cleaned.some((l) => l === 'ALL' || l === '*')) return [];
  const scriptLangs = detectQueryScriptLanguages(query);
  // If no explicit override was provided (or only the implicit ENG default is active while the user typed
  // directly in Telugu/Malayalam/Devanagari/Tamil script), honor the typed script automatically!
  if (!cleaned.length) {
    if (scriptLangs) return scriptLangs;
    return defaultEnglish ? ['ENG'] : [];
  }
  return [...new Set(cleaned)];
}

function buildRecordFilterSql(params, { publishedOnly = true, languages = [], sourceType = 'all', defaultEnglish = true, query = '', dateFrom = null, dateTo = null } = {}) {
  const filters = [];
  if (publishedOnly) filters.push('r.published_flag = true');
  const normLangs = resolveEffectiveLanguages(languages, { defaultEnglish, query });
  if (normLangs.length) {
    // Include untagged English records (e.g. daily quotes with empty lang_code) when ENG is selected
    const expanded = normLangs.includes('ENG') ? [...normLangs, ''] : normLangs;
    params.push(expanded);
    filters.push(`r.lang_code = ANY($${params.length}::text[])`);
  }
  const allowedTypes = allowedTypesForScope(sourceType);
  if (allowedTypes && allowedTypes.length) {
    params.push(allowedTypes);
    filters.push(`r.type_code = ANY($${params.length}::text[])`);
  } else if (publishedOnly && (!sourceType || sourceType === 'all')) {
    filters.push(`r.type_code NOT IN ('community', 'quote')`);
  }
  if (dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom))) {
    params.push(String(dateFrom));
    filters.push(`left(nullif(r.metadata->>'record_date', ''), 10) >= $${params.length}`);
  }
  if (dateTo && /^\d{4}-\d{2}-\d{2}$/.test(String(dateTo))) {
    params.push(String(dateTo));
    filters.push(`left(nullif(r.metadata->>'record_date', ''), 10) <= $${params.length}`);
  }
  return filters.length ? filters.join(' AND ') : 'TRUE';
}

/**
 * Pure textbook DisMax + Score-Margin Adaptive Fusion over ParadeDB BM25 channels
 * and pgvector bge-m3 channels. Zero query-specific hardcoding.
 */
function fuseParadeChannels(channels, {
  mode = 'semantic',
  useVector = true,
  queryTermCount = 5,
  foldedQuery = '',
  recordTitles = null,
  recordLengths = null,
  referenceOnlyIds = null,
} = {}) {
  const zT = zNormalize(channels.title, 'sc');
  const zB = zNormalize(channels.body, 'sc');
  const zF = zNormalize(channels.full || [], 'sc');
  const zP = zNormalize(channels.passBm25, 'sc');
  const zPV = useVector ? zNormalize(channels.pVec, 'sim') : new Map();
  const zDV = useVector ? zNormalize(channels.dVec, 'sim') : new Map();

  // Score-margin lexical sharpness: when #1 BM25 passage/body/full clearly separates from #2
  // AND is not contradicted by a much stronger semantic hit, raise lexical confidence smoothly.
  const pRatio = channels.passBm25.length >= 2
    ? Number(channels.passBm25[0].sc) / Math.max(Number(channels.passBm25[1].sc), 1e-6) : 1.0;
  const bRatio = channels.body.length >= 2
    ? Number(channels.body[0].sc) / Math.max(Number(channels.body[1].sc), 1e-6) : 1.0;
  const fRatio = (channels.full?.length || 0) >= 2
    ? Number(channels.full[0].sc) / Math.max(Number(channels.full[1].sc), 1e-6) : 1.0;
  const tRatio = channels.title.length >= 2
    ? Number(channels.title[0].sc) / Math.max(Number(channels.title[1].sc), 1e-6) : 1.0;
  const rawLexSharpness = Math.min(0.65, Math.max(0, (Math.max(pRatio, bRatio, fRatio, tRatio * 0.92) - 1.15) * 1.4));

  // Symmetric semantic confidence check: if the top BM25 passage lacks real dense support (sim < 0.58)
  // while dense search found a strong semantic cluster/outlier, dampen lexical sharpness so off-topic
  // keyword collisions cannot override clear semantic answers.
  const topPassId = channels.passBm25[0]?.source_id;
  const topPassVecSim = topPassId
    ? Math.max(zPV.get(topPassId)?.raw || 0, zDV.get(topPassId)?.raw || 0)
    : 0;
  const topPassHasVec = topPassVecSim >= 0.58;
  const maxVecSim = Math.max(Number(channels.pVec[0]?.sim || 0), Number(channels.dVec[0]?.sim || 0));
  const secondVecSim = Math.max(Number(channels.pVec[1]?.sim || 0), Number(channels.dVec[1]?.sim || 0));
  const semDominant = useVector && rawLexSharpness < 0.55 && (
    (maxVecSim >= 0.76 && (maxVecSim - secondVecSim >= 0.04) && !topPassHasVec)
    || (maxVecSim >= 0.68 && topPassVecSim < 0.54)
  );
  const lexSharpness = semDominant ? rawLexSharpness * 0.25 : rawLexSharpness;

  // Query-length field balance (textbook IR): short 2-3 content-word queries strongly target titles
  // (especially in pure BM25 Distance mode); longer 6+ word queries describe answer passages in the body.
  const isLongQuery = queryTermCount >= 6;
  const isVeryShortQuery = queryTermCount <= 3;
  const isShortQuery = queryTermCount <= 4;
  const titleMult = !useVector && isVeryShortQuery ? 1.35 : (isShortQuery ? 1.12 : (isLongQuery ? 0.90 : 0.95));
  const passMult = !useVector && isVeryShortQuery ? 0.80 : (isLongQuery ? 1.14 : 1.00);
  const bodyMult = !useVector && isVeryShortQuery ? 0.78 : (isLongQuery ? 1.05 : 0.92);
  const discVecMult = isShortQuery ? 1.04 : (isLongQuery ? 0.86 : 0.96);

  const isDistance = mode === 'distance';
  // Distinct, purpose-built weighting:
  // - Distance mode runs pure fast BM25 (or balanced lexical-first if vectors supplied).
  // - Semantic mode is genuinely meaning-first (bge-m3 answer passages lead; BM25 only breaks ties
  //   or steps in when BM25 has a sharp statistical outlier).
  const baseLex = isDistance ? 0.65 : 0.30;
  const baseSem = isDistance ? 0.60 : 0.88;
  const wLex = baseLex + (lexSharpness * (isDistance ? 0.55 : 1.10));
  const wSem = Math.max(0.40, baseSem - (lexSharpness * 0.34)) + (semDominant ? 0.20 : 0);

  const normQ = foldedQuery.replace(/[^a-z0-9\u0900-\u097f\u0b80-\u0bff\u0c00-\u0c7f\u0d00-\u0d7f]+/gu, ' ').trim();
  const allIds = new Set([...zT.keys(), ...zB.keys(), ...zF.keys(), ...zP.keys(), ...zPV.keys(), ...zDV.keys()]);
  const fused = [];

  for (const id of allIds) {
    const t = zT.get(id);
    const b = zB.get(id);
    const f = zF.get(id);
    const p = zP.get(id);
    const pv = zPV.get(id);
    const dv = zDV.get(id);

    // Lucene BestFields DisMax (tie_breaker = 0.26 / 0.12) across Title, Body, Full Cross-Field, and Passage BM25
    const lexVals = [
      t ? ((t.z * 0.95) + (t.mm * 0.40)) * titleMult : 0,
      b ? ((b.z * 0.92) + (b.mm * 0.38)) * bodyMult : 0,
      f ? ((f.z * 0.98) + (f.mm * 0.42)) * Math.max(bodyMult, 1.0) : 0,
      p ? ((p.z * 1.00) + (p.mm * 0.42)) * passMult : 0,
    ].sort((x, y) => y - x);
    const lexDisMax = lexVals[0] + (0.26 * lexVals[1]) + (0.12 * lexVals[2]);

    // Clean exact title match (for any non-trivial title, including short titles like "Gita", "Bhakti", "Karma")
    // plus title-containment bonus for longer multi-word titles.
    let titleContainBonus = 0;
    if (normQ.length >= 3 && recordTitles) {
      const rawTitle = recordTitles.get(id);
      if (rawTitle) {
        const normT = foldText(rawTitle).replace(/[^a-z0-9\u0900-\u097f\u0b80-\u0bff\u0c00-\u0c7f\u0d00-\u0d7f]+/gu, ' ').trim();
        const tWords = normT.split(' ').filter(Boolean).length;
        if (normT === normQ) {
          titleContainBonus = 3.20;
        } else if (normQ.length >= 10 && normT.length >= 10 && tWords >= 2 && (normQ.includes(normT) || normT.includes(normQ))) {
          titleContainBonus = 2.50;
        }
      }
    }

    // Equal treatment across all document lengths and knowledge types — zero artificial length penalty.
    const substanceMult = 1.0;

    if (!useVector) {
      if (lexDisMax > 0 || titleContainBonus > 0) {
        fused.push({
          sourceId: id,
          fusedScore: (lexDisMax * substanceMult) + titleContainBonus,
          lexDisMax,
          semDisMax: 0,
          passageIndex: p?.row?.passage_index ?? null,
          passageSim: 0,
          discoverySim: 0,
          bm25DocScore: Math.max(t?.raw || 0, b?.raw || 0, f?.raw || 0),
          bm25PassScore: p?.raw || 0,
        });
      }
      continue;
    }

    // Calibrated dense similarity above bge-m3 noise floor (0.48).
    // Dampen discovery/title similarity when actual answer-passage similarity is weak (<0.60)
    // so superficially similar questions with unrelated answers (e.g. "Where can I meet X?" -> phone number)
    // cannot outrank documents whose actual answer directly addresses the query.
    const pvRaw = pv?.raw || 0;
    const dvRaw = dv?.raw || 0;
    const pvCal = pv && pvRaw > 0.48 ? (((pvRaw - 0.48) / 0.35) * 1.95) + (pv.z * 0.68) : 0;
    const isRefOnly = Boolean(referenceOnlyIds && referenceOnlyIds.has(id));
    const hasLexSupport = Boolean(t || b || f || p);
    // Dampen discovery/title similarity ONLY when it lacks both answer-passage support and lexical grounding
    // (catches superficial off-topic Q&As without crushing direct Q&As whose answer passage fell below HNSW top-K).
    const answerSupportFactor = isRefOnly
      ? 1.0
      : (pvRaw >= 0.55 || (dvRaw >= 0.66 && (hasLexSupport || pvRaw >= 0.50)) || dvRaw >= 0.71)
        ? 1.0
        : (hasLexSupport || pvRaw >= 0.50 || dvRaw >= 0.64)
          ? 0.88
          : 0.68;
    // Reference-only documents (books, miracles, events, songs) live in discovery_passages without
    // passages rows; give direct Q&A discovery matches balanced weight while keeping answer passages primary.
    const dvScale = isRefOnly ? 1.85 : 1.72;
    const dvCal = dv && dvRaw > 0.48 ? ((((dvRaw - 0.48) / 0.35) * dvScale) + (dv.z * 0.50)) * (isRefOnly ? 1.0 : discVecMult) * answerSupportFactor : 0;
    const semDisMax = Math.max(pvCal, dvCal) + (0.36 * Math.min(pvCal, dvCal));

    // In semantic mode, penalize weakly-grounded lexical hits (<0.55) when strong vectors exist and BM25 is not a razor-sharp rare-phrase outlier
    const maxDocVec = Math.max(pvRaw, dv?.raw || 0);
    const ungroundedPenalty = (!isDistance && maxVecSim >= 0.68 && rawLexSharpness < 0.55 && maxDocVec < 0.55 && titleContainBonus === 0) ? 0.55 : 1.0;

    const samePassage = (p && pv && p.row.passage_index === pv.row.passage_index && pvRaw >= 0.62) ? 0.30 : 0;
    const rrfLex = Math.max(
      t ? 1 / (25 + t.rank) : 0,
      b ? 1 / (25 + b.rank) : 0,
      f ? 1 / (25 + f.rank) : 0,
      p ? 1 / (25 + p.rank) : 0,
    );
    const rrfSem = Math.max(
      pv ? 1 / (25 + pv.rank) : 0,
      dv ? 1 / (25 + dv.rank) : 0,
    );

    const baseFused = ((wLex * lexDisMax) * ungroundedPenalty)
      + (wSem * semDisMax)
      + ((isDistance ? 16 : (8 + (lexSharpness * 16))) * rrfLex * ungroundedPenalty)
      + ((isDistance ? 14 : 22) * rrfSem)
      + samePassage;
    const fusedScore = (baseFused * substanceMult) + titleContainBonus;

    // Pick best passage index: prefer passage BM25 when lexical leads sharply or same passage agrees,
    // otherwise prefer highest-similarity bge-m3 answer passage.
    let bestPassageIndex = null;
    if (samePassage > 0) bestPassageIndex = pv.row.passage_index;
    else if (p && (!pv || (isDistance && p.z >= 1.6) || (lexSharpness >= 0.25 && p.rank <= 3))) bestPassageIndex = p.row.passage_index;
    else if (pv) bestPassageIndex = pv.row.passage_index;
    else if (p) bestPassageIndex = p.row.passage_index;

    fused.push({
      sourceId: id,
      fusedScore,
      lexDisMax,
      semDisMax,
      passageIndex: bestPassageIndex,
      passageSim: pv?.raw || 0,
      discoverySim: dv?.raw || 0,
      bm25DocScore: Math.max(t?.raw || 0, b?.raw || 0, f?.raw || 0),
      bm25PassScore: p?.raw || 0,
    });
  }

  fused.sort((a, b) => b.fusedScore - a.fusedScore);
  return { fused, lexSharpness };
}

/**
 * Compute title metrics across both the full title and individual breadcrumb segments
 * (e.g. "Series · Part · Chapter") so structured composition titles are never penalized
 * relative to short Q&A question titles.
 */
function computeBestTitleMetrics(rawTitle, titleToks, qNormExact, termInfos, matcher, rawBigramSet, queryTotalIdf, getIdf) {
  const scoreVariant = (toks) => {
    const norm = toks.join(' ');
    const st = analyzeTokensProximity(toks, termInfos, matcher, rawBigramSet, queryTotalIdf);
    const contentToks = toks.filter((t) => t.length >= 2 && !PARADE_STOPWORDS.has(t));
    const totalIdf = contentToks.reduce((acc, t) => acc + getIdf(t), 0) || 1;
    const prec = Math.min(1.0, (st.idfCov * queryTotalIdf) / totalIdf);
    const f1 = (prec + st.idfCov) > 0 ? (2 * prec * st.idfCov) / (prec + st.idfCov) : 0;
    const exact = norm === qNormExact ? 1.0
      : (qNormExact.length >= 10 && norm.includes(qNormExact)) ? 0.70
      : (norm.length >= 10 && qNormExact.includes(norm)) ? 0.55 : 0;
    return { st, prec, f1, exact };
  };

  let best = scoreVariant(titleToks);
  const raw = String(rawTitle || '');
  if (/[·|]/u.test(raw)) {
    const segments = [...new Set(raw.split(/[·|]/u).map((s) => s.trim()).filter(Boolean))];
    if (segments.length >= 2) {
      const variants = [...segments];
      if (segments.length >= 3) variants.push(`${segments[0]} ${segments[segments.length - 1]}`);
      for (const seg of variants) {
        const segToks = tokenizeAll(seg);
        if (!segToks.length) continue;
        const m = scoreVariant(segToks);
        if (m.exact > best.exact) best.exact = m.exact;
        if (m.f1 > best.f1) {
          best.f1 = m.f1;
          best.prec = Math.max(best.prec, m.prec);
        }
        if (m.st.bigramCov > best.st.bigramCov) {
          best.st = { ...best.st, bigramCov: m.st.bigramCov };
        }
      }
    }
  }
  return best;
}

/**
 * Build true cross-field phonetic-aware anchor conjunction clauses so queries combining
 * Title + Body terms (e.g. "radhakrishna gita ojas limited sex") match in Stage-1 even
 * when terms span fields or use alternate Sanskrit/IAST spellings ("raadhaakrishna").
 */
/**
 * Select the most informative passage(s) for a record using distinct query-term IDF coverage
 * with strong preference for body-only query terms (terms NOT already present in the record title).
 * Prevents short title-echo colophons (e.g., "Shri RadhaKrishna Gita ... chapter is completed")
 * from overriding substantive passages that actually contain the user's topic terms (e.g., "ojas", "limited", "sex").
 */
function selectBestPassagesForRecord(allPassages, titleText, termInfos, matcher, rawBigramSet, queryTotalIdf, preferredPassageIndex = null, { pinPreferred = false } = {}) {
  if (!allPassages || !allPassages.length) return { best: null, selected: [] };
  if (allPassages.length === 1 || !termInfos?.length) {
    const preferred = (preferredPassageIndex != null
      ? allPassages.find((p) => p.passage_index === preferredPassageIndex)
      : null) || allPassages[0];
    return { best: preferred, selected: [preferred] };
  }

  // Determine which query terms are already matched in the record title vs body-only.
  const titleSt = analyzeTokensProximity(tokenizeAll(titleText || ''), termInfos, matcher, rawBigramSet, queryTotalIdf);
  const bodyOnlyTermIds = new Set();
  for (let i = 0; i < termInfos.length; i += 1) {
    if (!(titleSt.matchedBest?.[i] > 0)) bodyOnlyTermIds.add(i);
  }

  const scored = allPassages.map((p) => {
    const st = analyzeTokensProximity(tokenizeAll(p.passage_text || ''), termInfos, matcher, rawBigramSet, queryTotalIdf);
    const matchedIdx = new Set();
    let bodyIdf = 0;
    let totalIdf = 0;
    for (let i = 0; i < termInfos.length; i += 1) {
      if (st.matchedBest?.[i] > 0) {
        matchedIdx.add(i);
        const idf = termInfos[i]?.idf || 1;
        totalIdf += idf;
        if (bodyOnlyTermIds.has(i)) bodyIdf += idf;
      }
    }
    const isPreferred = preferredPassageIndex != null && p.passage_index === preferredPassageIndex;
    return {
      passage: p,
      matchedIdx,
      bodyIdf,
      totalIdf,
      baseScore: (bodyIdf * 2.5) + st.idfCov + (0.45 * st.minSpan) + (isPreferred && (bodyIdf > 0 || !bodyOnlyTermIds.size) ? 0.12 : 0),
    };
  });

  // Greedy set-cover: pick up to 3 passages that cover every distinct body-only query term first.
  // When pinPreferred is true (strong dense vector match in Semantic mode), keep the dense winner as `best`
  // so paraphrased conceptual queries never lose their dense-vector evidence to a single incidental word.
  const selected = [];
  const covered = new Set();
  const pool = [...scored];
  let pinnedBest = null;
  if (pinPreferred && preferredPassageIndex != null) {
    const prefPos = pool.findIndex((s) => s.passage.passage_index === preferredPassageIndex);
    if (prefPos >= 0) {
      const prefItem = pool.splice(prefPos, 1)[0];
      pinnedBest = prefItem.passage;
      selected.push(prefItem.passage);
      for (const idx of prefItem.matchedIdx) covered.add(idx);
    }
  }
  const hasAnyBodyMatch = bodyOnlyTermIds.size > 0 && pool.some((s) => s.bodyIdf > 0);

  while (selected.length < 3 && pool.length > 0) {
    let bestPos = -1;
    let bestGain = -1;
    for (let i = 0; i < pool.length; i += 1) {
      const item = pool[i];
      if (!item.matchedIdx.size) continue;
      if (hasAnyBodyMatch && item.bodyIdf <= 0) continue;
      let newBodyIdf = 0;
      let newAnyIdf = 0;
      for (const idx of item.matchedIdx) {
        if (!covered.has(idx)) {
          const idf = termInfos[idx]?.idf || 1;
          newAnyIdf += idf;
          if (bodyOnlyTermIds.has(idx)) newBodyIdf += idf;
        }
      }
      if (selected.length > 0 && newBodyIdf <= 0 && newAnyIdf <= 0) continue;
      const gain = (newBodyIdf * 6.0) + (newAnyIdf * 1.5) + item.baseScore;
      if (gain > bestGain) {
        bestGain = gain;
        bestPos = i;
      }
    }
    if (bestPos < 0) break;
    const chosen = pool.splice(bestPos, 1)[0];
    selected.push(chosen.passage);
    for (const idx of chosen.matchedIdx) covered.add(idx);
  }

  if (!selected.length) {
    const fallback = (preferredPassageIndex != null
      ? allPassages.find((p) => p.passage_index === preferredPassageIndex)
      : null) || allPassages[0];
    return { best: fallback, selected: fallback ? [fallback] : [] };
  }
  const best = pinnedBest || selected[0];
  const rest = selected.filter((p) => p !== best).sort((a, b) => a.passage_index - b.passage_index);
  return { best, selected: [best, ...rest] };
}

function buildCrossFieldQuery({
  contentText,
  rawText,
  chanLimit,
  anchorGroups,
  bigrams,
  phoneticBigrams,
  trigrams,
  quoted,
  indicText,
  compoundText,
  synText,
  oovToks,
  hasFullText,
  filterOpts,
}) {
  const params = [contentText, rawText, chanLimit];
  const clauses = [];

  if (hasFullText) {
    const stemCol = 'r.full_text';
    const exactCol = "r.full_text::pdb.alias('full_text_exact')";
    clauses.push(`${stemCol} ||| $1::pdb.boost(1.0)`);
    clauses.push(`${exactCol} ||| $2::pdb.boost(0.55)`);

    // Phonetic-aware cross-field anchor conjunctions (top 2, top 3, and top 4 high-IDF anchors).
    // Only bind anchor parameters when >= 2 anchors exist so PostgreSQL never sees an unreferenced $N.
    if (anchorGroups.length >= 2) {
      const anchorRefs = anchorGroups.slice(0, 4).map((grp) => {
        params.push(grp);
        return `$${params.length}`;
      });
      clauses.push(`(${anchorRefs.slice(0, 2).map((ref) => `${stemCol} ||| ${ref}::pdb.boost(1.4)`).join(' AND ')})`);
      if (anchorRefs.length >= 3) {
        clauses.push(`(${anchorRefs.slice(0, 3).map((ref) => `${stemCol} ||| ${ref}::pdb.boost(2.0)`).join(' AND ')})`);
      }
      if (anchorRefs.length >= 4) {
        clauses.push(`(${anchorRefs.slice(0, 4).map((ref) => `${stemCol} ||| ${ref}::pdb.boost(2.6)`).join(' AND ')})`);
      }
    }

    for (const bg of bigrams) {
      params.push(bg);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(0)::pdb.boost(1.30)`);
    }
    for (const pbg of phoneticBigrams) {
      params.push(pbg);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(1)::pdb.boost(1.85)`);
    }
    for (const tg of trigrams) {
      params.push(tg);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(0)::pdb.boost(2.20)`);
    }
    for (const ph of quoted.slice(0, 3)) {
      params.push(ph);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(0)::pdb.boost(5.0)`);
    }
    if (indicText) {
      params.push(indicText);
      clauses.push(`${stemCol} ||| $${params.length}::pdb.boost(1.15)`);
    }
    if (compoundText) {
      params.push(compoundText);
      clauses.push(`${exactCol} ||| $${params.length}::pdb.boost(2.20)`);
      clauses.push(`${stemCol} ||| $${params.length}::pdb.boost(1.80)`);
    }
    if (synText) {
      params.push(synText);
      clauses.push(`${stemCol} ||| $${params.length}::pdb.boost(0.45)`);
    }
    for (const tok of oovToks.slice(0, 4)) {
      const dist = tok.length >= 6 ? 2 : 1;
      params.push(tok);
      clauses.push(`${exactCol} ||| $${params.length}::pdb.fuzzy(${dist})::pdb.boost(1.25)`);
    }
  } else {
    // Backward-compatible cross-field conjunction across title + parent_title + question_context + answer
    // even before the full_text BM25 index upgrade completes.
    const acrossFields = (ref, boost) => `(r.question ||| ${ref}::pdb.boost(${boost}) OR r.parent_title ||| ${ref}::pdb.boost(${Number((boost * 0.85).toFixed(2))}) OR r.question_context ||| ${ref}::pdb.boost(${Number((boost * 0.75).toFixed(2))}) OR r.answer ||| ${ref}::pdb.boost(${boost}))`;
    clauses.push(acrossFields('$1', 1.0));
    clauses.push(acrossFields('$2', 0.55));
    if (anchorGroups.length >= 2) {
      const anchorRefs = anchorGroups.slice(0, 4).map((grp) => {
        params.push(grp);
        return `$${params.length}`;
      });
      clauses.push(`(${anchorRefs.slice(0, 2).map((ref) => acrossFields(ref, 1.4)).join(' AND ')})`);
      if (anchorRefs.length >= 3) {
        clauses.push(`(${anchorRefs.slice(0, 3).map((ref) => acrossFields(ref, 2.0)).join(' AND ')})`);
      }
      if (anchorRefs.length >= 4) {
        clauses.push(`(${anchorRefs.slice(0, 4).map((ref) => acrossFields(ref, 2.6)).join(' AND ')})`);
      }
    }
  }

  const filterSql = buildRecordFilterSql(params, filterOpts);
  return { where: `(${clauses.join(' OR ')})`, filterSql, params };
}

/**
 * Advanced Distance Search (ParadeDB BM25 + Cross-Field Retrieval + Smart Shingles
 * + Corpus Indic Phonetics + Full-Document Exact/Stem IDF Coverage + Tao & Zhai Proximity
 * + Segment-Aware Title F1). Zero truncation, zero length penalties, zero vector calls.
 */
async function searchParadeDistanceV2(pool, support, {
  question,
  sourceType = 'all',
  languages = [],
  defaultEnglish = true,
  publishedOnly = true,
  dateFrom = null,
  dateTo = null,
  limit = 50,
  hasFullText = false,
  startedAt = performance.now(),
}) {
  const { exactDfMap, stemDfMap, skelToWords, getIdf, synonyms } = support;
  const rawToks = tokenizeAll(question);
  const numExtras = normalizeNumberPhrases(question);
  const contentToks = rawToks.filter((t) => t.length >= 2 && !PARADE_STOPWORDS.has(t));
  const numToks = rawToks.filter((t) => /^\d+$/.test(t));
  const qToks = [...new Set([...(contentToks.length ? contentToks : rawToks), ...numToks, ...numExtras])];
  const quoted = explicitlyQuotedPhrases(question);

  if (!qToks.length && !quoted.length) {
    return {
      matches: [],
      acceptedMatch: null,
      strongMatch: false,
      abstained: true,
      weakEvidence: true,
      confidence: 'low',
      rankingProfile: 'paradedb-distance-v2',
      paradeSearch: true,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  }

  const rawText = rawToks.join(' ') || quoted[0] || '';
  const contentText = qToks.join(' ') || quoted[0] || '';
  const { bigrams, trigrams } = buildSmartShingles(rawToks);

  const termInfos = [];
  const indicExp = [];
  const compoundExp = [];
  const synExp = [];
  const oovToks = [];
  const numExp = [];
  for (const t of qToks) {
    const exactDf = exactDfMap.get(t) || 0;
    const stemDf = stemDfMap.get(lightStem(t)) || 0;
    const isOov = exactDfMap.size > 0 && t.length >= 4 && /^[a-z]+$/.test(t) && exactDf === 0 && stemDf === 0;
    if (isOov) oovToks.push(t);
    const variants = new Set([t]);
    if (NUM_WORD_TO_DIGIT[t]) { variants.add(NUM_WORD_TO_DIGIT[t]); numExp.push(NUM_WORD_TO_DIGIT[t]); }
    if (DIGIT_TO_NUM_WORD[t]) { variants.add(DIGIT_TO_NUM_WORD[t]); numExp.push(DIGIT_TO_NUM_WORD[t]); }
    const sk = indicSkeleton(t);
    if (sk && sk.length >= 4) {
      for (const c of (skelToWords.get(sk) || []).slice(0, 3)) {
        if (c.w !== t) {
          variants.add(c.w);
          if (!qToks.includes(c.w)) indicExp.push(c.w);
        }
      }
    }
    const syns = new Set();
    for (const s of lookupSynonyms(synonyms, t, 2)) {
      syns.add(s);
      syns.add(lightStem(s));
      if (!qToks.includes(s)) synExp.push(s);
    }
    termInfos.push({ tok: t, stem: lightStem(t), skel: sk, idf: getIdf(t), isOov, variants, syns });
  }

  // Adjacent rare/Sanskrit sandhi compound lookup (e.g., "na bhuktam" -> "nabhuktam", "na'bhuktam"; "para brahma" -> "parabrahma").
  // Guard: skip English stopwords and pairs where both tokens are common (min df >= 60) so common phrases like "jnana yoga" never spike.
  const COMPOUND_MAX_DF = 500;
  const COMPOUND_RARE_MIN_DF = 110;
  for (let i = 0; i < rawToks.length - 1; i += 1) {
    const a = rawToks[i];
    const b = rawToks[i + 1];
    if (PARADE_STOPWORDS.has(a) || PARADE_STOPWORDS.has(b)) continue;
    if (Math.min(exactDfMap.get(a) || 0, exactDfMap.get(b) || 0) >= COMPOUND_RARE_MIN_DF) continue;
    if (/^[a-z]{2,}$/.test(a) && /^[a-z]{3,}$/.test(b) && (a.length + b.length) >= 6) {
      const joined = `${a}${b}`;
      if (PARADE_STOPWORDS.has(joined)) continue;
      const jDf = exactDfMap.get(joined) || 0;
      if (jDf >= 1 && jDf <= COMPOUND_MAX_DF) compoundExp.push(joined);
      const jSkel = indicSkeleton(joined);
      if (jSkel && jSkel.length >= 5) {
        for (const c of (skelToWords.get(jSkel) || []).slice(0, 3)) {
          if (c.df <= COMPOUND_MAX_DF && !PARADE_STOPWORDS.has(c.w)) compoundExp.push(c.w);
        }
      }
    }
  }
  const phoneticBigrams = buildPhoneticBigrams(rawToks, exactDfMap, skelToWords, COMPOUND_MAX_DF, COMPOUND_RARE_MIN_DF);

  const byIdf = [...termInfos].sort((a, b) => b.idf - a.idf);
  // Build phonetic-expanded anchor groups for up to the 4 highest-IDF query terms
  // so terms like "radhakrishna" also match "raadhaakrishna" inside conjunction boosts!
  const anchorGroups = byIdf
    .filter((x) => !x.isOov || x.variants.size > 1)
    .slice(0, 4)
    .map((x) => [...new Set([x.tok, ...x.variants])].slice(0, 5).join(' '));
  const indicText = [...new Set([...indicExp, ...numExp])].slice(0, 6).join(' ');
  const compoundText = [...new Set(compoundExp)].slice(0, 6).join(' ');
  const synText = [...new Set(synExp)].slice(0, 6).join(' ');

  const buildFieldQuery = (stemCol, exactCol, extraCols, chanLimit, isPassage = false) => {
    const params = [contentText, rawText, chanLimit];
    const clauses = [
      `${stemCol} ||| $1::pdb.boost(1.0)`,
      `${exactCol} ||| $2::pdb.boost(0.55)`,
    ];
    if (anchorGroups.length >= 2) {
      const aRefs = anchorGroups.slice(0, 3).map((grp) => {
        params.push(grp);
        return `$${params.length}`;
      });
      clauses.push(`(${aRefs.map((ref) => `${stemCol} ||| ${ref}::pdb.boost(1.5)`).join(' AND ')})`);
    }
    for (const [col, w] of extraCols) clauses.push(`${col} ||| $1::pdb.boost(${w})`);
    for (const bg of bigrams) {
      params.push(bg);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(0)::pdb.boost(1.30)`);
    }
    for (const pbg of phoneticBigrams) {
      params.push(pbg);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(1)::pdb.boost(1.85)`);
    }
    for (const tg of trigrams) {
      params.push(tg);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(0)::pdb.boost(2.20)`);
    }
    for (const ph of quoted.slice(0, 3)) {
      params.push(ph);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(0)::pdb.boost(5.0)`);
    }
    if (indicText) {
      params.push(indicText);
      clauses.push(`${stemCol} ||| $${params.length}::pdb.boost(1.15)`);
    }
    if (compoundText) {
      params.push(compoundText);
      clauses.push(`${exactCol} ||| $${params.length}::pdb.boost(2.20)`);
      clauses.push(`${stemCol} ||| $${params.length}::pdb.boost(1.80)`);
    }
    if (synText) {
      params.push(synText);
      clauses.push(`${stemCol} ||| $${params.length}::pdb.boost(0.45)`);
    }
    for (const tok of oovToks.slice(0, 4)) {
      const dist = tok.length >= 6 ? 2 : 1;
      params.push(tok);
      clauses.push(`${exactCol} ||| $${params.length}::pdb.fuzzy(${dist})::pdb.boost(1.25)`);
    }
    const filterSql = isPassage
      ? 'TRUE'
      : buildRecordFilterSql(params, { publishedOnly, languages, sourceType, defaultEnglish, query: question, dateFrom, dateTo });
    return { where: `(${clauses.join(' OR ')})`, filterSql, params };
  };

  const chanLimit = Math.max(180, limit * 3);
  const filterOpts = { publishedOnly, languages, sourceType, defaultEnglish, query: question, dateFrom, dateTo };
  const titleQ = buildFieldQuery('r.question', "r.question::pdb.alias('question_exact')", [['r.parent_title', 0.85], ['r.question_context', 0.70]], chanLimit, false);
  const bodyQ = buildFieldQuery('r.answer', "r.answer::pdb.alias('answer_exact')", [], chanLimit, false);
  const fullQ = buildCrossFieldQuery({
    contentText,
    rawText,
    chanLimit,
    anchorGroups,
    bigrams,
    phoneticBigrams,
    trigrams,
    quoted,
    indicText,
    compoundText,
    synText,
    oovToks,
    hasFullText,
    filterOpts,
  });
  const distNormLangs = resolveEffectiveLanguages(languages, { defaultEnglish, query: question });
  const distAllowedTypes = allowedTypesForScope(sourceType);
  const distNeedsPassFilter = Boolean(
    (distNormLangs.length > 0 && !(distNormLangs.length === 1 && distNormLangs[0] === 'ENG'))
    || (distAllowedTypes && distAllowedTypes.length > 0)
    || dateFrom || dateTo,
  );
  const passQ = buildFieldQuery('p.passage_text', "p.passage_text::pdb.alias('passage_exact')", [['p.associated_question', 0.90]], chanLimit, !distNeedsPassFilter);

  const [tRes, bRes, fRes, pRes] = await Promise.all([
    pool.query(`
      SELECT r.source_id, pdb.score(r) AS sc FROM semantic_qa.records r
      WHERE ${titleQ.filterSql} AND ${titleQ.where}
      ORDER BY pdb.score(r) DESC LIMIT $3
    `, titleQ.params),
    pool.query(`
      SELECT r.source_id, pdb.score(r) AS sc FROM semantic_qa.records r
      WHERE ${bodyQ.filterSql} AND ${bodyQ.where}
      ORDER BY pdb.score(r) DESC LIMIT $3
    `, bodyQ.params),
    pool.query(`
      SELECT r.source_id, pdb.score(r) AS sc FROM semantic_qa.records r
      WHERE ${fullQ.filterSql} AND ${fullQ.where}
      ORDER BY pdb.score(r) DESC LIMIT $3
    `, fullQ.params),
    distNeedsPassFilter
      ? pool.query(`
          SELECT p.source_id, MAX(pdb.score(p)) AS sc,
                 (ARRAY_AGG(p.passage_index ORDER BY pdb.score(p) DESC))[1] AS best_passage_index
          FROM semantic_qa.passages p
          JOIN semantic_qa.records r ON r.source_id = p.source_id
          WHERE ${passQ.filterSql} AND ${passQ.where}
          GROUP BY p.source_id
          ORDER BY MAX(pdb.score(p)) DESC LIMIT $3
        `, passQ.params)
      : pool.query(`
          SELECT p.source_id, MAX(pdb.score(p)) AS sc,
                 (ARRAY_AGG(p.passage_index ORDER BY pdb.score(p) DESC))[1] AS best_passage_index
          FROM semantic_qa.passages p
          WHERE ${passQ.where}
          GROUP BY p.source_id
          ORDER BY MAX(pdb.score(p)) DESC LIMIT $3
        `, passQ.params),
  ]);

  const scoreMap = new Map();
  const put = (id, key, val, passIdx = null) => {
    if (!scoreMap.has(id)) scoreMap.set(id, { t: 0, b: 0, f: 0, p: 0, passIdx: null });
    const o = scoreMap.get(id);
    if (val > o[key]) {
      o[key] = val;
      if (passIdx != null) o.passIdx = passIdx;
    }
  };
  for (const r of tRes.rows) put(r.source_id, 't', Number(r.sc));
  for (const r of bRes.rows) put(r.source_id, 'b', Number(r.sc));
  for (const r of fRes.rows) put(r.source_id, 'f', Number(r.sc));
  for (const r of pRes.rows) put(r.source_id, 'p', Number(r.sc), r.best_passage_index ?? null);

  // Zero-width Indic fallback when BM25 returns 0 hits (e.g., Telugu ZWNJ compounds like శ్రీకూర్మావతారాష్టకమ్‌)
  if (!scoreMap.size && hasIndicScript(question)) {
    const cleaned = foldText(question).trim().replace(/[%_\\]/g, '\\$&');
    const fbParams = [`%${cleaned}%`];
    const fbFilter = buildRecordFilterSql(fbParams, filterOpts);
    const { rows: fb } = await pool.query(`
      SELECT r.source_id FROM semantic_qa.records r
      WHERE ${fbFilter}
        AND (
          regexp_replace(r.question, E'[\\u200B-\\u200F\\u2060\\uFEFF]', '', 'g') ILIKE $1 ESCAPE '\\'
          OR regexp_replace(r.answer, E'[\\u200B-\\u200F\\u2060\\uFEFF]', '', 'g') ILIKE $1 ESCAPE '\\'
        )
      LIMIT 30
    `, fbParams).catch(() => ({ rows: [] }));
    for (const r of fb) put(r.source_id, 't', 50);
  }

  if (!scoreMap.size) {
    return {
      matches: [],
      acceptedMatch: null,
      strongMatch: false,
      abstained: true,
      weakEvidence: true,
      confidence: 'low',
      rankingProfile: 'paradedb-distance-v2',
      paradeSearch: true,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  }

  // Hydrate & strictly filter candidates (prevents quote/community/wrong-lang passage hits from leaking in!)
  const candidateIds = [...scoreMap.keys()];
  const hydParams = [candidateIds];
  const hydFilter = buildRecordFilterSql(hydParams, filterOpts);
  const { rows: recordRows } = await pool.query(`
    SELECT r.source_id, r.source_group, r.source_order, r.question, r.parent_title, r.question_context, r.answer, r.metadata
    FROM semantic_qa.records r
    WHERE r.source_id = ANY($1::text[]) AND ${hydFilter}
  `, hydParams);

  const recordMap = new Map();
  for (const row of recordRows) {
    if (!matchesSourceType(sourceType, row)) continue;
    recordMap.set(row.source_id, row);
  }

  const isInterrogativeQuery = /\?\s*$/.test(String(question || ''))
    || (rawToks.length >= 2 && /^(who|what|why|how|where|when|which|is|are|was|were|can|could|should|would|will|do|does|did|has|have|must|may)$/.test(rawToks[0]));
  const isLongQuoteQuery = qToks.length >= 7 && !isInterrogativeQuery;
  const titleChanMult = isLongQuoteQuery ? 0.80 : 1.15;
  const pre = [];
  for (const [sourceId, s] of scoreMap.entries()) {
    if (!recordMap.has(sourceId)) continue;
    const bodyBest = Math.max(s.b, s.p, s.f);
    const titleScaled = s.t * titleChanMult;
    const hi = Math.max(titleScaled, bodyBest);
    const lo = Math.min(titleScaled, bodyBest);
    pre.push({ sourceId, bm25Raw: hi + (0.35 * lo) + (0.08 * Math.min(s.b, s.p)) + (0.12 * s.f), ...s });
  }
  if (!pre.length) {
    return {
      matches: [],
      acceptedMatch: null,
      strongMatch: false,
      abstained: true,
      weakEvidence: true,
      confidence: 'low',
      rankingProfile: 'paradedb-distance-v2',
      paradeSearch: true,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  }

  pre.sort((a, b) => b.bm25Raw - a.bm25Raw);
  const poolTarget = Math.max(120, limit);
  const poolSlice = pre.slice(0, poolTarget);
  // Guarantee top title and cross-field matches enter Stage-2 even when single-field BM25 dominates
  const inPool = new Set(poolSlice.map((x) => x.sourceId));
  const titleExtras = pre
    .filter((x) => x.t > 0 && !inPool.has(x.sourceId))
    .sort((a, b) => b.t - a.t)
    .slice(0, 20);
  for (const x of titleExtras) { inPool.add(x.sourceId); poolSlice.push(x); }
  const crossFieldExtras = pre
    .filter((x) => x.f > 0 && !inPool.has(x.sourceId))
    .sort((a, b) => b.f - a.f)
    .slice(0, 20);
  for (const x of crossFieldExtras) { inPool.add(x.sourceId); poolSlice.push(x); }

  const rawBigramSet = new Set();
  for (let i = 0; i < rawToks.length - 1; i += 1) rawBigramSet.add(`${rawToks[i]} ${rawToks[i + 1]}`);
  const qNormExact = rawToks.join(' ');
  const queryTotalIdf = termInfos.reduce((acc, x) => acc + x.idf, 0) || 1;
  const matcher = buildQueryMatcher(termInfos);
  const maxBm25 = Math.max(poolSlice[0].bm25Raw, 1e-6);
  const qLead = rawToks.length >= 2 && /^(who|where|when|how|what|why)$/.test(rawToks[0]) ? rawToks[0] : '';

  const rescored = [];
  for (const cand of poolSlice) {
    const rec = recordMap.get(cand.sourceId);
    if (!rec) continue;
    // Scan EVERY word of the entire document (title + parent_title + question_context + full answer)
    // with ZERO character or token truncation so long compositions/discourses are treated identically to Q&As.
    const titleToks = tokenizeAll(rec.question || '');
    const parentToks = tokenizeAll(rec.parent_title || '');
    const ctxToks = tokenizeAll(rec.question_context || '');
    const ansToks = tokenizeAll(rec.answer || '');

    const titleMetrics = computeBestTitleMetrics(
      rec.question || '', titleToks, qNormExact, termInfos, matcher, rawBigramSet, queryTotalIdf, getIdf,
    );
    const fullDocToks = [...titleToks, ...parentToks, ...ctxToks, ...ansToks];
    const fullSt = analyzeTokensProximity(fullDocToks, termInfos, matcher, rawBigramSet, queryTotalIdf);

    const titleSt = titleMetrics.st;
    const titlePrec = titleMetrics.prec;
    const titleF1 = titleMetrics.f1;
    const exactTitle = titleMetrics.exact;
    const nearExactTitleBonus = (!isLongQuoteQuery && exactTitle === 0 && titleF1 >= 0.72)
      ? (titleF1 - 0.65) * 0.42
      : 0;
    const interrogAlign = (qLead && titleToks[0] === qLead && titlePrec >= 0.45) ? 0.08 : 0;

    // Reward complete multi-concept coverage across Title + Full Body (fixes cross-field queries)
    const fullCoverageBonus = (termInfos.length >= 3 && fullSt.idfCov >= 0.85)
      ? (0.20 * fullSt.idfCov)
      : 0;

    const bm25Rel = cand.bm25Raw / maxBm25;
    const wTitleF1 = isLongQuoteQuery ? 0.08 : 0.18;
    const wTitleBg = isLongQuoteQuery ? 0.03 : 0.08;
    const rawScore = (0.34 * bm25Rel)
      + (0.26 * fullSt.idfCov)
      + (0.12 * fullSt.winIdfCov)
      + (0.14 * fullSt.minSpan)
      + (0.06 * fullSt.bigramCov)
      + (wTitleF1 * titleF1)
      + (wTitleBg * titleSt.bigramCov)
      + fullCoverageBonus
      + nearExactTitleBonus
      + interrogAlign;
    // Zero artificial length penalty: every word of every knowledge entry is valued equally.
    const finalScore = rawScore + (0.38 * exactTitle);

    rescored.push({
      sourceId: cand.sourceId,
      fusedScore: finalScore,
      passageIndex: cand.passIdx,
      bm25DocScore: Math.max(cand.t, cand.b, cand.f),
      bm25PassScore: cand.p,
      idfCov: fullSt.idfCov,
      exactTitle,
    });
  }

  rescored.sort((a, b) => b.fusedScore - a.fusedScore);
  const topRescored = rescored.slice(0, limit);
  const topIds = topRescored.map((item) => item.sourceId);

  const { rows: passageRows } = topIds.length ? await pool.query(`
    SELECT source_id, passage_index, answer_unit_id, passage_text, start_offset, end_offset,
           citation_start_offset, citation_end_offset, citation_text, author, unit_kind,
           associated_question, context_complete, story_complete
    FROM semantic_qa.passages
    WHERE source_id = ANY($1::text[])
    ORDER BY source_id, passage_index
  `, [topIds]) : { rows: [] };

  const passagesBySource = new Map();
  for (const p of passageRows) {
    if (!passagesBySource.has(p.source_id)) passagesBySource.set(p.source_id, []);
    passagesBySource.get(p.source_id).push(p);
  }

  const rawDistSnippetTerms = normalizeSpiritual(question).split(/\s+/u).filter((w) => w.length > 2 || /^\d+$/.test(w) || w === 'om');
  const filteredDistSnippetTerms = rawDistSnippetTerms.filter((w) => !PARADE_STOPWORDS.has(w));
  const snippetTerms = [...new Set(filteredDistSnippetTerms.length ? filteredDistSnippetTerms : rawDistSnippetTerms)];
  const topScore = Math.max(topRescored[0]?.fusedScore || 1e-6, 1e-6);

  const matches = topRescored.map((item) => {
    const rec = recordMap.get(item.sourceId);
    const allPassages = passagesBySource.get(item.sourceId) || [];
    const { best: chosenPassage, selected: selectedPassages } = selectBestPassagesForRecord(
      allPassages,
      rec.question,
      termInfos,
      matcher,
      rawBigramSet,
      queryTotalIdf,
      item.passageIndex,
    );

    let matchedPassages = [];
    let passageOffset = null;
    if (chosenPassage && rec.answer.slice(chosenPassage.start_offset, chosenPassage.end_offset) === chosenPassage.passage_text) {
      const pObj = {
        passageIndex: chosenPassage.passage_index,
        answerUnitId: chosenPassage.answer_unit_id,
        text: chosenPassage.passage_text,
        start: chosenPassage.start_offset,
        end: chosenPassage.end_offset,
        citationStart: chosenPassage.citation_start_offset,
        citationEnd: chosenPassage.citation_end_offset,
        citationText: chosenPassage.citation_text,
        author: chosenPassage.author,
        unitKind: chosenPassage.unit_kind,
        associatedQuestion: chosenPassage.associated_question || '',
        similarity: 0,
      };
      matchedPassages = [pObj];
      passageOffset = {
        start: chosenPassage.start_offset,
        end: chosenPassage.end_offset,
        text: chosenPassage.passage_text,
      };
    }

    const extractCleanSnippet = (text) => {
      if (!text) return '';
      const { snippetText } = snippetTerms.length && text.length > 260
        ? extractMultiSentenceSnippet(text, snippetTerms, [], text)
        : { snippetText: text.slice(0, 420) };
      return snippetText && snippetText.length >= 24 ? snippetText : text.slice(0, 420);
    };
    const baseText = chosenPassage?.passage_text || rec.answer;
    const cleanSnippet = extractCleanSnippet(baseText);
    const diverseSnippets = [...new Set(
      (selectedPassages.length ? selectedPassages : (chosenPassage ? [chosenPassage] : []))
        .map((p) => extractCleanSnippet(p.passage_text || ''))
        .filter(Boolean),
    )];
    const normalizedScore = Number(Math.max(0.01, Math.min(1, item.fusedScore / topScore)).toFixed(4));

    return {
      sourceId: rec.source_id,
      sourceGroup: rec.source_group,
      sourceOrder: rec.source_order,
      title: rec.question,
      question: rec.question,
      answer: rec.answer,
      snippet: cleanSnippet,
      sourceType: rec.metadata?.source_type || 'qa',
      language: rec.metadata?.language || '',
      date: rec.metadata?.record_date ? String(rec.metadata.record_date).slice(0, 10) : null,
      metadata: rec.metadata,
      score: normalizedScore,
      relevanceScore: normalizedScore,
      fusedScore: Number(item.fusedScore.toFixed(4)),
      passageSimilarity: 0,
      discoverySimilarity: 0,
      bm25DocScore: Number((item.bm25DocScore || 0).toFixed(3)),
      bm25PassageScore: Number((item.bm25PassScore || 0).toFixed(3)),
      matchedPassages,
      passageOffset,
      matchingPassages: diverseSnippets.length ? diverseSnippets : (cleanSnippet ? [cleanSnippet] : []),
      highlightTerms: snippetTerms.slice(0, 12),
      bestPassage: matchedPassages[0] || null,
    };
  });

  const topItem = topRescored[0];
  const topMatch = matches[0] || null;
  const topQuotesSatisfied = !quoted.length || (topMatch && quoted.every((q) => {
    const qNorm = tokenizeAll(q).join(' ');
    if (!qNorm) return true;
    return tokenizeAll(`${topMatch.title || ''} ${topMatch.answer || ''}`).join(' ').includes(qNorm);
  }));
  const strongSingleTerm = termInfos.length === 1 && (topItem?.idfCov || 0) >= 0.85
    && Math.max(topMatch?.bm25DocScore || 0, topMatch?.bm25PassageScore || 0) >= 2.2;
  const multiTermCoverageOk = termInfos.length < 2 || quoted.length > 0
    || (topItem?.exactTitle || 0) > 0
    || (topItem?.idfCov || 0) >= 0.45;
  const acceptedMatch = topMatch && topQuotesSatisfied && multiTermCoverageOk
    && (topMatch.bm25DocScore > 6 || topMatch.bm25PassageScore > 6 || (topItem?.exactTitle || 0) > 0 || strongSingleTerm)
    ? topMatch
    : null;
  const strongMatch = Boolean(acceptedMatch);

  return {
    matches,
    acceptedMatch,
    strongMatch,
    abstained: !strongMatch,
    weakEvidence: !strongMatch,
    confidence: strongMatch ? 'high' : 'low',
    rankingProfile: 'paradedb-distance-v2',
    paradeSearch: true,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

/**
 * Run ParadeDB pg_search + pgvector hybrid search (+ ONNX INT8 cross-encoder reranking in semantic mode)
 * and return standard semantic-qa search response.
 */
async function searchParadeHybrid(pool, {
  question,
  mode = 'semantic',
  vector = null,
  vectorPromise = null,
  sourceType = 'all',
  languages = [],
  defaultEnglish = true,
  publishedOnly = true,
  dateFrom = null,
  dateTo = null,
  limit = 50,
  threshold = 0.49,
  enableReranker = true,
} = {}) {
  const startedAt = performance.now();
  const [support, caps] = await Promise.all([
    loadSupportData(pool),
    getParadeCapabilities(pool).catch(() => ({ available: true, hasFullText: false })),
  ]);
  const { exactDfMap, stemDfMap, skelToWords, synonyms } = support;

  // Dedicated high-precision Distance Search engine (BM25 + Cross-Field + Full-Doc Coverage, zero vectors!)
  if (mode === 'distance' && !vector?.length && !vectorPromise) {
    return searchParadeDistanceV2(pool, support, {
      question, sourceType, languages, defaultEnglish, publishedOnly, dateFrom, dateTo, limit, hasFullText: caps.hasFullText, startedAt,
    });
  }

  const rawToks = tokenizeQuery(question);
  const contentToks = rawToks.filter((t) => !PARADE_STOPWORDS.has(t));
  const qToks = contentToks.length ? contentToks : rawToks;
  const qText = qToks.join(' ');
  const quoted = explicitlyQuotedPhrases(question);
  const hasQuoted = quoted.length > 0;

  if (!qText && !hasQuoted && !vector && !vectorPromise) {
    return {
      matches: [],
      acceptedMatch: null,
      strongMatch: false,
      rankingProfile: mode === 'distance' ? 'paradedb-bm25' : 'paradedb-hybrid',
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  }

  const oovToks = qToks
    .filter((t) => exactDfMap.size > 0 && t.length >= 4 && /^[a-z]+$/u.test(t)
      && (exactDfMap.get(t) || 0) <= 1 && (stemDfMap.get(lightStem(t)) || 0) <= 1)
    .slice(0, 4);
  const bigrams = buildContentBigrams(rawToks);
  const synToks = [];
  const phoneticToks = [];
  const compoundToks = [];
  for (const t of qToks) {
    const tDf = exactDfMap.get(t) || 0;
    const sk = t.length >= 5 ? indicSkeleton(t) : '';
    if (sk && sk.length >= 5) {
      for (const c of (skelToWords.get(sk) || []).slice(0, 3)) {
        if (c.w !== t && !qToks.includes(c.w)) {
          if (tDf < 80) phoneticToks.push(c.w);
          else synToks.push(c.w);
        }
      }
    }
    for (const s of lookupSynonyms(synonyms, t, 3)) {
      if (!qToks.includes(s)) synToks.push(s);
    }
  }
  const SEM_COMPOUND_MAX_DF = 500;
  const SEM_RARE_MAX_DF = 110;
  for (let i = 0; i < rawToks.length - 1; i += 1) {
    const a = rawToks[i];
    const b = rawToks[i + 1];
    if (PARADE_STOPWORDS.has(a) || PARADE_STOPWORDS.has(b)) continue;
    // In Semantic mode, only expand sandhi compounds when at least one token is rare (df < 40)
    // so common pairs like "jnana yoga"/"karma yoga" don't cause BM25 spikes over bge-m3 vectors.
    if (Math.min(exactDfMap.get(a) || 0, exactDfMap.get(b) || 0) >= SEM_RARE_MAX_DF) continue;
    if (/^[a-z]{2,}$/.test(a) && /^[a-z]{3,}$/.test(b) && (a.length + b.length) >= 6) {
      const joined = `${a}${b}`;
      if (PARADE_STOPWORDS.has(joined)) continue;
      const jDf = exactDfMap.get(joined) || 0;
      if (jDf >= 1 && jDf <= SEM_COMPOUND_MAX_DF) compoundToks.push(joined);
      const jSkel = indicSkeleton(joined);
      if (jSkel && jSkel.length >= 5) {
        for (const c of (skelToWords.get(jSkel) || []).slice(0, 3)) {
          if (c.df <= SEM_COMPOUND_MAX_DF && !PARADE_STOPWORDS.has(c.w)) compoundToks.push(c.w);
        }
      }
    }
  }
  const semPhoneticBigrams = buildPhoneticBigrams(rawToks, exactDfMap, skelToWords, SEM_COMPOUND_MAX_DF, SEM_RARE_MAX_DF);
  const synBigrams = [];
  const seenSynBg = new Set();
  const isSpecificForSynBigram = (tok) => exactDfMap.size <= 50 || (exactDfMap.get(tok) || 0) <= support.totalDocs * 0.15;
  for (let i = 0; i < qToks.length - 1; i += 1) {
    const a = qToks[i];
    const b = qToks[i + 1];
    const aSyns = isSpecificForSynBigram(a) ? lookupSynonyms(synonyms, a, 1).filter(isSpecificForSynBigram) : [];
    const bSyns = isSpecificForSynBigram(b) ? lookupSynonyms(synonyms, b, 1).filter(isSpecificForSynBigram) : [];
    for (const sa of aSyns) {
      const fwd = `${sa} ${b}`;
      const rev = `${b} ${sa}`;
      if (!seenSynBg.has(fwd)) { seenSynBg.add(fwd); synBigrams.push(fwd); }
      if (!seenSynBg.has(rev)) { seenSynBg.add(rev); synBigrams.push(rev); }
    }
    for (const sb of bSyns) {
      const fwd = `${a} ${sb}`;
      const rev = `${sb} ${a}`;
      if (!seenSynBg.has(fwd)) { seenSynBg.add(fwd); synBigrams.push(fwd); }
      if (!seenSynBg.has(rev)) { seenSynBg.add(rev); synBigrams.push(rev); }
    }
    if (synBigrams.length >= 4) break;
  }
  const phoneticText = [...new Set(phoneticToks)].slice(0, 6).join(' ');
  const compoundText = [...new Set(compoundToks)].slice(0, 6).join(' ');
  const synText = [...new Set(synToks)].slice(0, 6).join(' ');
  const allowVector = mode === 'semantic' && Boolean(vector?.length || vectorPromise);

  // Preserve short interrogative phrases ("who is swami", "what is karma") on the non-stopworded exact title field
  // so definitional/biographical questions don't lose their question intent when stopwords are stripped.
  const interrogativeExactPhrase = (!hasQuoted && rawToks.length >= 3 && rawToks.length <= 6
    && /^(who|what|why|how)$/u.test(rawToks[0]) && /^(is|are|was|does|do)$/u.test(rawToks[1]))
    ? `${rawToks[0]} ${rawToks[1]} ${rawToks[rawToks.length - 1]}`
    : '';

  const filterOpts = { publishedOnly, languages, sourceType, defaultEnglish, query: question, dateFrom, dateTo };
  const hasBm25Lexical = Boolean(qText || hasQuoted);

  const buildChannelSql = (fields, chanLimit, isPassage = false) => {
    const params = qText ? [qText, chanLimit] : [chanLimit];
    const limitParam = qText ? '$2' : '$1';
    const clauses = [];
    if (hasQuoted) {
      for (const phrase of quoted.slice(0, 3)) {
        params.push(phrase);
        const p = `$${params.length}`;
        for (const [col, w] of fields.quoted) {
          clauses.push(`${col} ### ${p}::pdb.slop(0)::pdb.boost(${w})`);
        }
      }
    }
    if (qText) {
      clauses.push(...fields.base);
      // Textbook Lucene coord conjunction boost when 2-6 content terms all co-occur!
      if (qToks.length >= 2 && qToks.length <= 6 && fields.conjunction?.length) {
        for (const [col, w] of fields.conjunction) clauses.push(`${col} &&& $1::pdb.boost(${w})`);
      }
      for (const bg of bigrams) {
        params.push(bg);
        const p = `$${params.length}`;
        for (const [col, w] of fields.phrase) clauses.push(`${col} ### ${p}::pdb.slop(1)::pdb.boost(${w})`);
      }
      for (const pbg of semPhoneticBigrams) {
        params.push(pbg);
        const p = `$${params.length}`;
        for (const [col, w] of fields.phrase) clauses.push(`${col} ### ${p}::pdb.slop(1)::pdb.boost(${Number((w * 1.35).toFixed(2))})`);
      }
      for (const sbg of synBigrams.slice(0, 4)) {
        params.push(sbg);
        const p = `$${params.length}`;
        for (const [col, w] of (fields.synPhrase || [])) {
          clauses.push(`${col} ### ${p}::pdb.slop(1)::pdb.boost(${w})`);
        }
        for (const [col, w] of (fields.synConjunction || [])) {
          clauses.push(`${col} &&& ${p}::pdb.boost(${w})`);
        }
      }
      for (const tok of oovToks) {
        const dist = tok.length >= 7 ? 2 : 1;
        params.push(tok);
        const p = `$${params.length}`;
        for (const [col, w] of fields.fuzzy) clauses.push(`${col} ||| ${p}::pdb.fuzzy(${dist})::pdb.boost(${w})`);
      }
      if (phoneticText && fields.phonetic?.length) {
        params.push(phoneticText);
        const p = `$${params.length}`;
        for (const [col, w] of fields.phonetic) clauses.push(`${col} ||| ${p}::pdb.boost(${w})`);
      }
      if (compoundText && fields.compound?.length) {
        params.push(compoundText);
        const p = `$${params.length}`;
        for (const [col, w] of fields.compound) clauses.push(`${col} ||| ${p}::pdb.boost(${w})`);
      }
      if (synText && fields.syn.length) {
        params.push(synText);
        const p = `$${params.length}`;
        for (const [col, w] of fields.syn) clauses.push(`${col} ||| ${p}::pdb.boost(${w})`);
      }
      if (interrogativeExactPhrase && fields.exactQuestion?.length) {
        params.push(interrogativeExactPhrase);
        const p = `$${params.length}`;
        for (const [col, w] of fields.exactQuestion) clauses.push(`${col} ### ${p}::pdb.slop(2)::pdb.boost(${w})`);
      }
    }
    const filterSql = isPassage
      ? 'TRUE'
      : buildRecordFilterSql(params, filterOpts);
    return { where: clauses.length ? `(${clauses.join(' OR ')})` : '', filterSql, params, limitParam };
  };

  const normLangs = resolveEffectiveLanguages(languages, { defaultEnglish, query: question });
  const allowedTypes = allowedTypesForScope(sourceType);
  const needsFilterJoin = Boolean(publishedOnly || normLangs.length > 0 || (allowedTypes && allowedTypes.length > 0) || dateFrom || dateTo);
  // Push SQL JOIN into HNSW and passage BM25 when filtering to a minority/non-English language,
  // specific source type, or date range so minority records are never starved.
  const needsMinoritySqlFilter = Boolean(
    (normLangs.length > 0 && !(normLangs.length === 1 && normLangs[0] === 'ENG'))
    || (allowedTypes && allowedTypes.length > 0)
    || dateFrom || dateTo,
  );

  const titleQ = buildChannelSql({
    base: [
      `r.question ||| $1::pdb.boost(2.2)`,
      `r.question::pdb.alias('question_exact') ||| $1::pdb.boost(1.2)`,
      `r.parent_title ||| $1::pdb.boost(1.5)`,
      `r.question_context ||| $1::pdb.boost(1.2)`,
      `r.meta_text ||| $1::pdb.boost(0.8)`,
    ],
    conjunction: [['r.question', 1.6], ['r.parent_title', 1.2]],
    quoted: [["r.question::pdb.alias('question_exact')", 5.0], ["r.parent_title::pdb.alias('parent_title_exact')", 4.0], ['r.question_context', 3.0]],
    phrase: [["r.question::pdb.alias('question_exact')", 2.2], ["r.parent_title::pdb.alias('parent_title_exact')", 1.4], ['r.question_context', 1.0]],
    fuzzy: [["r.question::pdb.alias('question_exact')", 1.5], ["r.parent_title::pdb.alias('parent_title_exact')", 1.1]],
    phonetic: [['r.question', 1.3], ['r.parent_title', 1.0]],
    compound: [["r.question::pdb.alias('question_exact')", 2.2], ['r.question', 1.8]],
    syn: [['r.question', 0.85], ['r.parent_title', 0.55]],
    synPhrase: [['r.question', 2.4], ['r.parent_title', 1.5]],
    synConjunction: [['r.question', 1.8], ['r.parent_title', 1.2]],
    exactQuestion: [["r.question::pdb.alias('question_exact')", 2.6], ["r.parent_title::pdb.alias('parent_title_exact')", 1.8]],
  }, Math.max(100, limit * 2), false);

  const bodyQ = buildChannelSql({
    base: [
      `r.answer ||| $1::pdb.boost(1.5)`,
      `r.answer::pdb.alias('answer_exact') ||| $1::pdb.boost(0.8)`,
    ],
    conjunction: [['r.answer', 1.0]],
    quoted: [["r.answer::pdb.alias('answer_exact')", 4.5]],
    phrase: [["r.answer::pdb.alias('answer_exact')", 0.8]],
    fuzzy: [["r.answer::pdb.alias('answer_exact')", 1.2]],
    phonetic: [['r.answer', 1.25]],
    compound: [["r.answer::pdb.alias('answer_exact')", 2.2], ['r.answer', 1.8]],
    syn: [['r.answer', 0.55]],
    synPhrase: [['r.answer', 1.2]],
    synConjunction: [['r.answer', 1.0]],
  }, Math.max(100, limit * 2), false);

  const passQ = buildChannelSql({
    base: [
      `p.passage_text ||| $1::pdb.boost(1.5)`,
      `p.passage_text::pdb.alias('passage_exact') ||| $1::pdb.boost(0.8)`,
      `p.associated_question ||| $1::pdb.boost(1.2)`,
    ],
    conjunction: [['p.passage_text', 1.2]],
    quoted: [["p.passage_text::pdb.alias('passage_exact')", 4.5]],
    phrase: [["p.passage_text::pdb.alias('passage_exact')", 0.8]],
    fuzzy: [["p.passage_text::pdb.alias('passage_exact')", 1.2]],
    phonetic: [['p.passage_text', 1.35]],
    compound: [["p.passage_text::pdb.alias('passage_exact')", 2.2], ['p.passage_text', 1.8]],
    syn: [['p.passage_text', 0.55]],
    synPhrase: [['p.passage_text', 1.2]],
    synConjunction: [['p.passage_text', 1.1]],
  }, Math.max(180, limit * 3), !needsMinoritySqlFilter);

  // Fire vector embedding + HNSW search IN PARALLEL with the 4 ParadeDB BM25 SQL queries!
  let useVector = false;
  let resolvedVecLiteral = null;
  const runVectorQueries = async () => {
    if (!allowVector) return { pRows: [], dRows: [] };
    const resolvedVec = vector?.length ? vector : await vectorPromise;
    if (!resolvedVec || !resolvedVec.length) return { pRows: [], dRows: [] };
    useVector = true;
    const vecLiteral = toVectorLiteral(resolvedVec);
    resolvedVecLiteral = vecLiteral;
    const client = await pool.connect();
    try {
      // SET LOCAL only takes effect inside a transaction block; wrap in BEGIN READ ONLY
      // and enable pgvector 0.8+ iterative_scan so filtered HNSW never starves minority types/languages.
      await client.query('BEGIN READ ONLY');
      await client.query('SET LOCAL hnsw.ef_search = 120');
      if (needsMinoritySqlFilter) {
        await client.query('SAVEPOINT hnsw_iter');
        try {
          await client.query("SET LOCAL hnsw.iterative_scan = 'strict_order'");
          await client.query('RELEASE SAVEPOINT hnsw_iter');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT hnsw_iter').catch(() => {});
        }
      }
      const vecLimit = Math.max(180, limit * 3);
      const discLimit = Math.max(260, limit * 4);
      let pRes;
      let dRes;
      if (needsMinoritySqlFilter) {
        const pParams = [vecLiteral, vecLimit];
        const pFilter = buildRecordFilterSql(pParams, filterOpts);
        const dParams = [vecLiteral, discLimit];
        const dFilter = buildRecordFilterSql(dParams, filterOpts);
        pRes = await client.query(`
          SELECT p.source_id, p.passage_index, 1 - (p.embedding <=> $1::vector) AS sim
          FROM semantic_qa.passages p
          JOIN semantic_qa.records r ON r.source_id = p.source_id
          WHERE ${pFilter}
          ORDER BY p.embedding <=> $1::vector
          LIMIT $2
        `, pParams);
        dRes = await client.query(`
          SELECT d.source_id, 1 - (d.embedding <=> $1::vector) AS sim
          FROM semantic_qa.discovery_passages d
          JOIN semantic_qa.records r ON r.source_id = d.source_id
          WHERE ${dFilter}
          ORDER BY d.embedding <=> $1::vector
          LIMIT $2
        `, dParams);
      } else {
        pRes = await client.query(`
          SELECT p.source_id, p.passage_index, 1 - (p.embedding <=> $1::vector) AS sim
          FROM semantic_qa.passages p
          ORDER BY p.embedding <=> $1::vector
          LIMIT $2
        `, [vecLiteral, vecLimit]);
        dRes = await client.query(`
          SELECT d.source_id, 1 - (d.embedding <=> $1::vector) AS sim
          FROM semantic_qa.discovery_passages d
          ORDER BY d.embedding <=> $1::vector
          LIMIT $2
        `, [vecLiteral, discLimit]);
      }
      await client.query('COMMIT');
      return { pRows: pRes.rows, dRows: dRes.rows };
    } catch (vecErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw vecErr;
    } finally {
      client.release();
    }
  };

  const { getIdf } = support;
  const semAnchorGroups = [...qToks]
    .sort((a, b) => getIdf(b) - getIdf(a))
    .slice(0, 4)
    .map((t) => {
      const variants = new Set([t]);
      const sk = indicSkeleton(t);
      if (sk && sk.length >= 4) {
        for (const c of (skelToWords.get(sk) || []).slice(0, 3)) variants.add(c.w);
      }
      return [...variants].join(' ');
    });
  const fullQ = buildCrossFieldQuery({
    contentText: qText || quoted[0],
    rawText: rawToks.join(' ') || quoted[0],
    chanLimit: Math.max(120, limit * 2),
    anchorGroups: semAnchorGroups,
    bigrams,
    phoneticBigrams: semPhoneticBigrams,
    trigrams: [],
    quoted,
    indicText: phoneticText,
    compoundText,
    synText,
    oovToks,
    hasFullText: caps.hasFullText,
    filterOpts,
  });

  const [titleRes, bodyRes, fullRes, passRes, vecRes] = await Promise.all([
    hasBm25Lexical && titleQ.where
      ? pool.query(`
          SELECT r.source_id, pdb.score(r) AS sc
          FROM semantic_qa.records r
          WHERE ${titleQ.filterSql} AND ${titleQ.where}
          ORDER BY pdb.score(r) DESC
          LIMIT ${titleQ.limitParam}
        `, titleQ.params)
      : { rows: [] },
    hasBm25Lexical && bodyQ.where
      ? pool.query(`
          SELECT r.source_id, pdb.score(r) AS sc
          FROM semantic_qa.records r
          WHERE ${bodyQ.filterSql} AND ${bodyQ.where}
          ORDER BY pdb.score(r) DESC
          LIMIT ${bodyQ.limitParam}
        `, bodyQ.params)
      : { rows: [] },
    hasBm25Lexical && (qText || quoted[0])
      ? pool.query(`
          SELECT r.source_id, pdb.score(r) AS sc
          FROM semantic_qa.records r
          WHERE ${fullQ.filterSql} AND ${fullQ.where}
          ORDER BY pdb.score(r) DESC
          LIMIT $3
        `, fullQ.params)
      : { rows: [] },
    hasBm25Lexical && passQ.where
      ? (needsMinoritySqlFilter
        ? pool.query(`
            SELECT p.source_id,
                   (ARRAY_AGG(p.passage_index ORDER BY pdb.score(p) DESC))[1] AS passage_index,
                   MAX(pdb.score(p)) AS sc
            FROM semantic_qa.passages p
            JOIN semantic_qa.records r ON r.source_id = p.source_id
            WHERE ${passQ.filterSql} AND ${passQ.where}
            GROUP BY p.source_id
            ORDER BY MAX(pdb.score(p)) DESC
            LIMIT ${passQ.limitParam}
          `, passQ.params)
        : pool.query(`
            SELECT p.source_id,
                   (ARRAY_AGG(p.passage_index ORDER BY pdb.score(p) DESC))[1] AS passage_index,
                   MAX(pdb.score(p)) AS sc
            FROM semantic_qa.passages p
            WHERE ${passQ.where}
            GROUP BY p.source_id
            ORDER BY MAX(pdb.score(p)) DESC
            LIMIT ${passQ.limitParam}
          `, passQ.params))
      : { rows: [] },
    runVectorQueries(),
  ]);

  // Filter passage-table & unfiltered vector rows to eligible records cleanly in ONE tiny batch query
  const rawCandidateIds = [...new Set([
    ...titleRes.rows.map((r) => r.source_id),
    ...bodyRes.rows.map((r) => r.source_id),
    ...fullRes.rows.map((r) => r.source_id),
    ...passRes.rows.map((r) => r.source_id),
    ...vecRes.pRows.map((r) => r.source_id),
    ...vecRes.dRows.map((r) => r.source_id),
  ])];

  if (!rawCandidateIds.length) {
    return {
      matches: [],
      acceptedMatch: null,
      strongMatch: false,
      rankingProfile: useVector ? 'paradedb-hybrid' : 'paradedb-bm25',
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  }

  const hydParams = [rawCandidateIds];
  const hydFilter = needsFilterJoin
    ? buildRecordFilterSql(hydParams, filterOpts)
    : 'TRUE';
  const { rows: recordRows } = await pool.query(`
    SELECT r.source_id, r.source_group, r.source_order, r.question, r.answer, r.metadata, r.parent_title
    FROM semantic_qa.records r
    WHERE r.source_id = ANY($1::text[]) AND ${hydFilter}
  `, hydParams);

  const recordMap = new Map();
  for (const row of recordRows) {
    if (!matchesSourceType(sourceType, row)) continue;
    recordMap.set(row.source_id, row);
  }

  const dedupEligible = (rows) => {
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      if (!recordMap.has(row.source_id) || seen.has(row.source_id)) continue;
      seen.add(row.source_id);
      out.push(row);
    }
    return out;
  };

  // Eliminate the HNSW top-K truncation cliff: compute exact vector similarity (~2ms PK lookup)
  // for top BM25 candidates that narrowly missed the approximate HNSW top-K window.
  let pVecRows = dedupEligible(vecRes.pRows);
  let dVecRows = dedupEligible(vecRes.dRows);
  if (useVector && resolvedVecLiteral) {
    const topBm25Ids = [...new Set([
      ...titleRes.rows.slice(0, 15).map((r) => r.source_id),
      ...bodyRes.rows.slice(0, 15).map((r) => r.source_id),
      ...fullRes.rows.slice(0, 15).map((r) => r.source_id),
      ...passRes.rows.slice(0, 20).map((r) => r.source_id),
    ])].filter((id) => recordMap.has(id)).slice(0, 35);
    const haveP = new Set(pVecRows.map((r) => r.source_id));
    const haveD = new Set(dVecRows.map((r) => r.source_id));
    const missingP = topBm25Ids.filter((id) => !haveP.has(id));
    const missingD = topBm25Ids.filter((id) => !haveD.has(id));
    if (missingP.length || missingD.length) {
      const [extraP, extraD] = await Promise.all([
        missingP.length ? pool.query(`
          SELECT DISTINCT ON (p.source_id) p.source_id, p.passage_index, 1 - (p.embedding <=> $1::vector) AS sim
          FROM semantic_qa.passages p
          WHERE p.source_id = ANY($2::text[])
          ORDER BY p.source_id, (p.embedding <=> $1::vector) ASC
        `, [resolvedVecLiteral, missingP]) : { rows: [] },
        missingD.length ? pool.query(`
          SELECT DISTINCT ON (d.source_id) d.source_id, 1 - (d.embedding <=> $1::vector) AS sim
          FROM semantic_qa.discovery_passages d
          WHERE d.source_id = ANY($2::text[])
          ORDER BY d.source_id, (d.embedding <=> $1::vector) ASC
        `, [resolvedVecLiteral, missingD]) : { rows: [] },
      ]);
      // Only backfill candidates whose exact similarity is above the semantic floor (0.54);
      // appending 0.30-0.49 BM25-only outliers to pVecRows/dVecRows corrupts zNormalize mean/std
      // and falsely defeats ungroundedPenalty!
      const rescuedP = extraP.rows.filter((r) => Number(r.sim) >= 0.54);
      const rescuedD = extraD.rows.filter((r) => Number(r.sim) >= 0.54);
      if (rescuedP.length) pVecRows = [...pVecRows, ...rescuedP].sort((a, b) => Number(b.sim) - Number(a.sim));
      if (rescuedD.length) dVecRows = [...dVecRows, ...rescuedD].sort((a, b) => Number(b.sim) - Number(a.sim));
    }
  }

  const channels = {
    title: dedupEligible(titleRes.rows),
    body: dedupEligible(bodyRes.rows),
    full: dedupEligible(fullRes.rows),
    passBm25: dedupEligible(passRes.rows),
    pVec: pVecRows,
    dVec: dVecRows,
  };

  const recordTitles = new Map();
  const recordLengths = new Map();
  const referenceOnlyIds = new Set();
  for (const [id, rec] of recordMap) {
    recordTitles.set(id, rec.question || '');
    recordLengths.set(id, (rec.answer || '').length);
    if (rec.metadata?.reference_only === true || rec.metadata?.reference_only === 'true') referenceOnlyIds.add(id);
  }
  const { fused, lexSharpness } = fuseParadeChannels(channels, {
    mode,
    useVector,
    queryTermCount: qToks.length,
    foldedQuery: foldText(question),
    recordTitles,
    recordLengths,
    referenceOnlyIds,
  });
  const topFused = fused.slice(0, Math.max(limit, 50));
  if (!topFused.length) {
    return {
      matches: [],
      acceptedMatch: null,
      strongMatch: false,
      rankingProfile: useVector ? 'paradedb-hybrid' : 'paradedb-bm25',
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  }

  // Hydrate exact verbatim passages for the top candidates in ONE single query!
  const topIds = topFused.map((item) => item.sourceId);
  const { rows: passageRows } = await pool.query(`
    SELECT source_id, passage_index, answer_unit_id, passage_text, start_offset, end_offset,
           citation_start_offset, citation_end_offset, citation_text, author, unit_kind,
           associated_question, context_complete, story_complete
    FROM semantic_qa.passages
    WHERE source_id = ANY($1::text[])
    ORDER BY source_id, passage_index
  `, [topIds]);

  const passagesBySource = new Map();
  for (const p of passageRows) {
    if (!passagesBySource.has(p.source_id)) passagesBySource.set(p.source_id, []);
    passagesBySource.get(p.source_id).push(p);
  }

  // Build standard passage rows compatible with core.js abstention gate (0/91 controls!)
  // AND build rich ParadeDB-ordered matches!
  const rawSemSnippetTerms = normalizeSpiritual(question).split(/\s+/u).filter((w) => w.length > 2 || /^\d+$/.test(w) || w === 'om');
  const filteredSemSnippetTerms = rawSemSnippetTerms.filter((w) => !PARADE_STOPWORDS.has(w));
  const baseSnippetTerms = [...new Set(filteredSemSnippetTerms.length ? filteredSemSnippetTerms : rawSemSnippetTerms)];
  const snippetSynExtras = [];
  for (const t of qToks) {
    if (isSpecificForSynBigram(t)) {
      for (const s of lookupSynonyms(synonyms, t, 2)) {
        if (!baseSnippetTerms.includes(s) && isSpecificForSynBigram(s)) snippetSynExtras.push(s);
      }
    }
  }
  const snippetTerms = [...baseSnippetTerms, ...new Set(snippetSynExtras)].slice(0, 14);
  const hybridRawToks = tokenizeAll(question);
  const hybridBigrams = new Set(buildSmartShingles(hybridRawToks).bigrams);
  const hybridTermInfos = qToks.map((t) => {
    const stem = lightStem(t);
    const skel = indicSkeleton(t);
    const variants = [];
    if (skel.length >= 4 && skelToWords.has(skel)) {
      for (const c of skelToWords.get(skel).slice(0, 6)) {
        if (c.w && c.w !== t) variants.push(c.w);
      }
    }
    const syns = new Set();
    for (const s of lookupSynonyms(synonyms, t, 3)) {
      syns.add(s);
      syns.add(lightStem(s));
    }
    const idf = support.getIdf ? support.getIdf(t) : 1;
    return { tok: t, stem, skel, idf, variants, syns, isOov: false };
  });
  const hybridMatcher = buildQueryMatcher(hybridTermInfos);
  const hybridTotalIdf = hybridTermInfos.reduce((sum, ti) => sum + ti.idf, 0) || 1;
  const coreVerificationRows = [];
  const topFusedScore = Math.max(topFused[0].fusedScore, 1e-6);

  const matches = topFused.slice(0, limit).map((item, idx) => {
    const rec = recordMap.get(item.sourceId);
    const allPassages = passagesBySource.get(item.sourceId) || [];
    const { best: chosenPassage, selected: selectedPassages } = selectBestPassagesForRecord(
      allPassages,
      rec.question,
      hybridTermInfos,
      hybridMatcher,
      hybridBigrams,
      hybridTotalIdf,
      item.passageIndex,
      { pinPreferred: Boolean(useVector && (item.passageSim || 0) >= 0.55) },
    );

    // Guarantee verbatim provenance: display_text.slice(start, end) === text
    let matchedPassages = [];
    let passageOffset = null;
    if (chosenPassage && rec.answer.slice(chosenPassage.start_offset, chosenPassage.end_offset) === chosenPassage.passage_text) {
      const pObj = {
        passageIndex: chosenPassage.passage_index,
        answerUnitId: chosenPassage.answer_unit_id,
        text: chosenPassage.passage_text,
        start: chosenPassage.start_offset,
        end: chosenPassage.end_offset,
        citationStart: chosenPassage.citation_start_offset,
        citationEnd: chosenPassage.citation_end_offset,
        citationText: chosenPassage.citation_text,
        author: chosenPassage.author,
        unitKind: chosenPassage.unit_kind,
        associatedQuestion: chosenPassage.associated_question || '',
        similarity: Number((item.passageSim || 0).toFixed(4)),
      };
      matchedPassages = [pObj];
      passageOffset = {
        start: chosenPassage.start_offset,
        end: chosenPassage.end_offset,
        text: chosenPassage.passage_text,
      };
    }

    // Extract focused multi-sentence excerpt(s) for UI highlights (always grounded in verbatim answer!)
    const extractCleanSnippet = (text) => {
      if (!text) return '';
      const { snippetText } = snippetTerms.length && text.length > 260
        ? extractMultiSentenceSnippet(text, snippetTerms, [], text)
        : { snippetText: text.slice(0, 420) };
      return snippetText && snippetText.length >= 24 ? snippetText : text.slice(0, 420);
    };
    const baseText = chosenPassage?.passage_text || rec.answer;
    const cleanSnippet = extractCleanSnippet(baseText);
    const diverseSnippets = [...new Set(
      (selectedPassages.length ? selectedPassages : (chosenPassage ? [chosenPassage] : []))
        .map((p) => extractCleanSnippet(p.passage_text || ''))
        .filter(Boolean),
    )];

    // Prepare row for core.js abstention check (keeps proven 0/91 out-of-corpus rejection!)
    if (chosenPassage && idx < 25) {
      coreVerificationRows.push({
        sourceId: rec.source_id,
        sourceGroup: rec.source_group,
        sourceOrder: rec.source_order,
        question: rec.question,
        answer: rec.answer,
        metadata: rec.metadata,
        passageIndex: chosenPassage.passage_index,
        answerUnitId: chosenPassage.answer_unit_id,
        passageText: chosenPassage.passage_text,
        passageStart: chosenPassage.start_offset,
        passageEnd: chosenPassage.end_offset,
        startOffset: chosenPassage.start_offset,
        endOffset: chosenPassage.end_offset,
        citationStart: chosenPassage.citation_start_offset,
        citationEnd: chosenPassage.citation_end_offset,
        citationStartOffset: chosenPassage.citation_start_offset,
        citationEndOffset: chosenPassage.citation_end_offset,
        citationText: chosenPassage.citation_text,
        author: chosenPassage.author,
        unitKind: chosenPassage.unit_kind,
        associatedQuestion: chosenPassage.associated_question || '',
        contextComplete: chosenPassage.context_complete,
        storyComplete: chosenPassage.story_complete,
        similarity: item.passageSim || 0,
        passageSimilarity: item.passageSim || 0,
        discoverySimilarity: item.discoverySim || 0,
        discoveryScore: item.discoverySim || 0,
        lexicalScore: Math.min(0.35, Math.max((item.bm25PassScore || 0) / 140, (item.bm25DocScore || 0) / 200)),
        lexicalRank: item.bm25PassScore > 0 ? Math.min(0.35, item.bm25PassScore / 140) : 0,
        titleLexicalRank: item.bm25DocScore > 0 ? Math.min(0.35, item.bm25DocScore / 200) : 0,
        exactPhraseMatch: hasQuoted,
      });
    }

    const normalizedScore = Number(Math.max(0.01, Math.min(1, item.fusedScore / topFusedScore)).toFixed(4));
    const displayScore = useVector && item.passageSim > 0
      ? Number(Math.max(normalizedScore * 0.85, Math.min(0.99, item.passageSim)).toFixed(4))
      : normalizedScore;

    return {
      sourceId: rec.source_id,
      sourceGroup: rec.source_group,
      sourceOrder: rec.source_order,
      title: rec.question,
      question: rec.question,
      answer: rec.answer,
      snippet: cleanSnippet,
      sourceType: rec.metadata?.source_type || 'qa',
      language: rec.metadata?.language || '',
      date: rec.metadata?.record_date ? String(rec.metadata.record_date).slice(0, 10) : null,
      metadata: rec.metadata,
      score: displayScore,
      relevanceScore: normalizedScore,
      fusedScore: Number(item.fusedScore.toFixed(4)),
      passageSimilarity: Number((item.passageSim || 0).toFixed(4)),
      discoverySimilarity: Number((item.discoverySim || 0).toFixed(4)),
      bm25DocScore: Number((item.bm25DocScore || 0).toFixed(3)),
      bm25PassageScore: Number((item.bm25PassScore || 0).toFixed(3)),
      matchedPassages,
      passageOffset,
      matchingPassages: diverseSnippets.length ? diverseSnippets : (cleanSnippet ? [cleanSnippet] : []),
      highlightTerms: snippetTerms.slice(0, 12),
      bestPassage: matchedPassages[0] || null,
    };
  });

  // Stage-2 Cross-Encoder Reranking (ms-marco-MiniLM-L-6-v2 INT8) + Tight Lexical/Phonetic Phrase Grounding
  // for Latin-script Semantic queries!
  // - Cross-Encoder excels on English conceptual/paraphrase relevance.
  // - Tight phonetic/compound phrase grounding (analyzeTokensProximity on title + bestPassage + opening)
  //   ensures transliterated Sanskrit verses/quotes (which English-only MiniLM cannot read!) rank #1 and
  //   pass the abstention gate cleanly without admitting any out-of-corpus traps (0/111 Controls!).
  const semTermInfos = qToks.map((t) => {
    const exactDf = exactDfMap.get(t) || 0;
    const stemDf = stemDfMap.get(lightStem(t)) || 0;
    const isOov = exactDfMap.size > 0 && t.length >= 4 && /^[a-z]+$/.test(t) && exactDf === 0 && stemDf === 0;
    const variants = new Set([t]);
    const sk = indicSkeleton(t);
    if (sk && sk.length >= 4) {
      for (const c of (skelToWords.get(sk) || []).slice(0, 3)) variants.add(c.w);
    }
    const syns = new Set();
    for (const s of lookupSynonyms(synonyms, t, 4)) {
      syns.add(s);
      syns.add(lightStem(s));
    }
    return { tok: t, stem: lightStem(t), skel: sk, idf: getIdf(t), isOov, variants, syns };
  });
  const semTotalIdf = semTermInfos.reduce((acc, x) => acc + x.idf, 0) || 1;
  const semMatcher = buildQueryMatcher(semTermInfos);
  const semRawBigramSet = new Set();
  for (let i = 0; i < rawToks.length - 1; i += 1) semRawBigramSet.add(`${rawToks[i]} ${rawToks[i + 1]}`);

  let crossEncoderApplied = false;
  let finalMatches = matches;
  if (useVector && mode === 'semantic' && enableReranker && matches.length && !hasIndicScript(question)) {
    const reranker = await loadCrossEncoderReranker();
    if (reranker) {
      const rerankCount = Math.min(20, matches.length);
      const topSlice = matches.slice(0, rerankCount);
      const topSliceIds = new Set(topSlice.map((m) => m.sourceId));
      // Promote up to 4 strong pure-vector semantic hits from ranks 21-60 into the Cross-Encoder pool
      // so high-similarity synonym/paraphrase matches aren't starved when exact-word docs fill top 20.
      if (matches.length > rerankCount) {
        const extraSemantic = matches
          .slice(rerankCount, Math.min(60, matches.length))
          .filter((m) => Math.max(m.passageSimilarity || 0, m.discoverySimilarity || 0) >= 0.62)
          .sort((a, b) => Math.max(b.passageSimilarity || 0, b.discoverySimilarity || 0) - Math.max(a.passageSimilarity || 0, a.discoverySimilarity || 0))
          .slice(0, 4);
        for (const extra of extraSemantic) {
          topSlice.push(extra);
          topSliceIds.add(extra.sourceId);
        }
      }
      const lexSignals = topSlice.map((m) => {
        const rec = recordMap.get(m.sourceId);
        // Full-document scan with ZERO truncation so deep passages in long compositions get full coverage credit.
        const probeText = `${m.title || ''} ${rec?.parent_title || ''} ${rec?.answer || ''}`;
        const st = analyzeTokensProximity(tokenizeAll(probeText), semTermInfos, semMatcher, semRawBigramSet, semTotalIdf);
        return st;
      });
      const passagesForCe = topSlice.map((m) => {
        const rec = recordMap.get(m.sourceId);
        const parentT = rec?.parent_title || '';
        const titleHdr = parentT && parentT.toLowerCase() !== (m.title || '').toLowerCase()
          ? `${m.title} (${parentT})`
          : (m.title || '');
        // Score Title + best matched passage (use query-centered snippet when passage exceeds 650 chars
        // so matches in the second half of a passage aren't truncated at the 224-token CE window).
        const rawEvidence = (m.bestPassage?.text || m.snippet || rec?.answer || '').replace(/\s+/g, ' ').trim();
        const centeredEvidence = rawEvidence.length > 650 && m.snippet
          ? m.snippet.replace(/\s+/g, ' ').trim()
          : rawEvidence;
        return `${titleHdr}\n${centeredEvidence.slice(0, 780)}`;
      });
      const logits = await reranker.scorePairs(question, passagesForCe, { maxLength: 224, batchSize: 6 });
      if (logits.length === topSlice.length) {
        // Synonym-Bridged Cross-Encoder Max-Pooling:
        // Web-trained MiniLM treats domain equivalents like "statue" vs "idol" as different web concepts.
        // For candidates whose evidence contains an explicit domain synonym (without the literal query word),
        // also score the synonym-substituted query and take max(origLogit, synLogit). Zero change to exact-match docs.
        const synBatches = new Map();
        for (const info of semTermInfos) {
          const synList = lookupSynonyms(synonyms, info.tok, 3);
          if (!synList.length) continue;
          const escapedTok = info.tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const replaceRe = new RegExp(`\\b${escapedTok}\\b`, 'iu');
          if (!replaceRe.test(question)) continue;
          for (let i = 0; i < passagesForCe.length; i += 1) {
            const pToks = tokenizeAll(passagesForCe[i]);
            const pStems = new Set(pToks.map((w) => lightStem(w)));
            const matchedSyn = synList.find((s) => pStems.has(lightStem(s)));
            if (!matchedSyn) continue;
            const synQuery = question.replace(replaceRe, matchedSyn);
            if (synQuery === question) continue;
            if (!synBatches.has(synQuery)) {
              if (synBatches.size >= 2) continue;
              synBatches.set(synQuery, []);
            }
            synBatches.get(synQuery).push(i);
          }
        }
        for (const [synQuery, indices] of synBatches.entries()) {
          const uniqueIdx = [...new Set(indices)];
          const synPassages = uniqueIdx.map((idx) => passagesForCe[idx]);
          const synLogits = await reranker.scorePairs(synQuery, synPassages, { maxLength: 224, batchSize: 6 });
          if (synLogits.length === uniqueIdx.length) {
            for (let j = 0; j < uniqueIdx.length; j += 1) {
              const targetIdx = uniqueIdx[j];
              logits[targetIdx] = Math.max(Number(logits[targetIdx] ?? -99), Number(synLogits[j] ?? -99));
            }
          }
        }

        crossEncoderApplied = true;
        const maxStage1Score = Math.max(1e-6, ...topSlice.map((m) => Number(m.score || 0)));
        const maxCeLogit = Math.max(...logits.map((v) => Number(v ?? -99)));
        // Only activate tight lexical/phonetic phrase rescue when English-only MiniLM-L6 is blind to the query
        // (e.g., Romanized Sanskrit verses where maxCeLogit < 1.5); on normal English queries MiniLM-L6 stays in control.
        const ceBlindToQuery = maxCeLogit < 1.5;
        const rerankedTop = topSlice.map((m, i) => {
          const ceLogit = Number(logits[i] ?? 0);
          const s1Rel = Number(m.score || 0) / maxStage1Score;
          const lex = lexSignals[i];
          const strongPhrase = ceBlindToQuery && semTermInfos.length >= 2
            && lex.idfCov >= 0.72 && lex.minSpan >= 0.45 && lex.matchedCount >= 2;
          const phraseBonus = strongPhrase ? (0.42 * lex.idfCov * lex.minSpan) : 0;
          const crossFieldCoverageBonus = (semTermInfos.length >= 3 && lex.idfCov >= 0.85)
            ? (0.24 * lex.idfCov)
            : 0;
          const combined = (0.38 * sigmoidScaled(ceLogit, 3.0)) + (0.62 * s1Rel) + phraseBonus + crossFieldCoverageBonus;
          return {
            ...m,
            ceLogit: Number(ceLogit.toFixed(4)),
            lexIdfCov: Number(lex.idfCov.toFixed(3)),
            lexMinSpan: Number(lex.minSpan.toFixed(3)),
            lexMatchedCount: lex.matchedCount,
            ceCombined: combined,
          };
        });
        rerankedTop.sort((a, b) => b.ceCombined - a.ceCombined);
        const maxComb = Math.max(1e-6, rerankedTop[0]?.ceCombined || 1);
        const normalizedTop = rerankedTop.map((m) => ({
          ...m,
          relevanceScore: Number(Math.max(0.01, Math.min(1, m.ceCombined / maxComb)).toFixed(4)),
          score: Number(Math.max(0.01, Math.min(0.99, (m.ceCombined / maxComb) * 0.92 + (m.passageSimilarity || 0) * 0.08)).toFixed(4)),
        }));
        const tailCeiling = Math.max(0.01, (normalizedTop.at(-1)?.score || 0.5) - 0.01);
        const tail = matches
          .filter((m) => !topSliceIds.has(m.sourceId))
          .map((m, ti) => ({
            ...m,
            score: Number(Math.max(0.01, Math.min(tailCeiling, (m.score || 0) * tailCeiling)).toFixed(4)),
            relevanceScore: Number(Math.max(0.01, Math.min(tailCeiling, tailCeiling / (1 + ti * 0.04))).toFixed(4)),
          }));
        finalMatches = [...normalizedTop, ...tail];
      }
    }
  }

  // Grounded Abstention Gate:
  // - When Cross-Encoder ran (Latin Semantic): verify top0's OWN CE logit & dense similarity (never certify
  //   top0 using a lower-ranked doc's logit!), plus tight multi-term lexical/phonetic grounding for Sanskrit.
  // - Otherwise (Indic scripts or fallback without reranker): proven core.js grounded abstention gate.
  const verifyQuotesOn = (m) => !hasQuoted || (m && quoted.every((q) => {
    const qNorm = tokenizeAll(q).join(' ');
    if (!qNorm) return true;
    return tokenizeAll(`${m.title || ''} ${m.answer || ''}`).join(' ').includes(qNorm);
  }));
  let acceptedMatch = null;
  if (crossEncoderApplied && finalMatches.length) {
    const top0 = finalMatches[0];
    const topCeLogit = top0?.ceLogit ?? -99;
    const topMaxVec = Math.max(top0?.passageSimilarity || 0, top0?.discoverySimilarity || 0);
    const hasTightPhraseMatch = semTermInfos.length >= 2
      && (top0?.lexIdfCov || 0) >= 0.78
      && (top0?.lexMinSpan || 0) >= 0.50
      && (top0?.lexMatchedCount || 0) >= 2
      && Math.max(top0?.bm25DocScore || 0, top0?.bm25PassageScore || 0) >= 8;
    const quotedMatch = hasQuoted && verifyQuotesOn(top0) && top0?.bm25DocScore > 0;
    if (verifyQuotesOn(top0) && (topCeLogit >= 2.15 || (topCeLogit >= 0.50 && topMaxVec >= 0.63) || (topCeLogit >= -0.05 && topMaxVec >= 0.75) || hasTightPhraseMatch || quotedMatch)) {
      acceptedMatch = top0;
    }
  } else if (useVector && coreVerificationRows.length) {
    const coreRanked = rerankPassageMatches(coreVerificationRows, question, Math.min(limit, 25), threshold);
    const coreAccepted = findAcceptedMatch(coreRanked, threshold, question);
    if (coreAccepted) {
      const candidate = finalMatches.find((m) => m.sourceId === coreAccepted.sourceId) || finalMatches[0];
      if (verifyQuotesOn(candidate)) acceptedMatch = candidate;
    } else if (hasQuoted && verifyQuotesOn(finalMatches[0]) && finalMatches[0]?.bm25DocScore > 0) {
      acceptedMatch = finalMatches[0];
    }
  } else if (finalMatches.length && verifyQuotesOn(finalMatches[0]) && (finalMatches[0].bm25DocScore > 8 || finalMatches[0].bm25PassageScore > 8)) {
    acceptedMatch = finalMatches[0];
  }

  const strongMatch = Boolean(acceptedMatch);
  const semanticResponse = {
    matches: finalMatches,
    acceptedMatch,
    strongMatch,
    abstained: !strongMatch,
    weakEvidence: !strongMatch,
    confidence: strongMatch ? (finalMatches[0]?.score >= 0.72 ? 'high' : 'medium') : 'low',
  };

  return {
    ...semanticResponse,
    rankingProfile: useVector ? (mode === 'distance' ? 'paradedb-distance-hybrid' : 'paradedb-semantic-hybrid') : 'paradedb-bm25',
    paradeSearch: true,
    crossEncoderApplied,
    lexSharpness: Number(lexSharpness.toFixed(3)),
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

module.exports = {
  PARADE_STOPWORDS,
  foldText,
  tokenizeAll,
  tokenizeQuery,
  lightStem,
  indicSkeleton,
  normalizeNumberPhrases,
  buildSmartShingles,
  buildContentBigrams,
  zNormalize,
  getParadeCapabilities,
  hasParadeSearch,
  invalidateParadeCache,
  ensureParadeSearchIndexes,
  loadSupportData,
  lookupSynonyms,
  computeBestTitleMetrics,
  buildCrossFieldQuery,
  fuseParadeChannels,
  resolveEffectiveLanguages,
  resolveQueryEmbeddingCached,
  searchParadeHybrid,
};
