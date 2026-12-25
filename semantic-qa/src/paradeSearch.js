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

function foldText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[\u200B-\u200F\u2060\uFEFF]/gu, '')
    .replace(/['’`´]s\b/giu, '')
    .toLowerCase();
}

function tokenizeAll(text) {
  return foldText(text).match(/[a-z0-9]+|[\u0900-\u097f\u0b80-\u0bff\u0c00-\u0c7f\u0d00-\u0d7f]+/gu) || [];
}

function tokenizeQuery(query) {
  return tokenizeAll(query).filter((token) => token.length >= 2);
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
      .replace(/aa+/g, 'a')
      .replace(/ee+|ii+/g, 'i')
      .replace(/oo+|uu+/g, 'u')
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
  return { exactMap, stemMap, skelMap, synLookup, oovList };
}

function analyzeTokensProximity(docToks, termInfos, matcher, bigramSet, totalIdf) {
  const nTerms = termInfos.length;
  const matchedBest = new Float32Array(nTerms);
  if (!docToks.length || !nTerms) return { idfCov: 0, minSpan: 0, bigramCov: 0 };
  const { exactMap, stemMap, skelMap, synLookup, oovList } = matcher;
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
      w = dt === termInfos[ti].tok ? 1.0 : 0.90;
    } else if (dt.length >= 3 && !PARADE_STOPWORDS.has(dt)) {
      const st = lightStem(dt);
      ti = stemMap.get(st);
      if (ti !== undefined) {
        w = 0.92;
      } else {
        const sk = indicSkeleton(dt);
        if (sk && sk.length >= 4) {
          ti = skelMap.get(sk);
          if (ti !== undefined) w = 0.88;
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
  if (matchedCount >= 2 && hits.length >= 2) {
    const counts = new Int32Array(nTerms);
    let winIdf = 0;
    let distinct = 0;
    let left = 0;
    for (let right = 0; right < hits.length; right += 1) {
      const hr = hits[right];
      if (counts[hr.ti] === 0) { distinct += 1; winIdf += termInfos[hr.ti].idf * hr.w; }
      counts[hr.ti] += 1;
      while (hits[right].pos - hits[left].pos > 45) {
        const hl = hits[left];
        left += 1;
        counts[hl.ti] -= 1;
        if (counts[hl.ti] === 0) { distinct -= 1; winIdf -= termInfos[hl.ti].idf * hl.w; }
      }
      while (left < right && counts[hits[left].ti] > 1) {
        counts[hits[left].ti] -= 1;
        left += 1;
      }
      if (distinct >= 2) {
        const span = hits[right].pos - hits[left].pos + 1;
        const density = 1.0 / (1.0 + Math.max(0, span - distinct) / 5.0);
        const sc = (winIdf / totalIdf) * density;
        if (sc > bestWindowScore) bestWindowScore = sc;
      }
    }
  } else if (matchedCount === 1) {
    bestWindowScore = idfCov * 0.45;
  }
  return { idfCov, minSpan: bestWindowScore, bigramCov };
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
 * Detect whether PostgreSQL has ParadeDB pg_search active with our two BM25 indexes.
 * Cached per pool with a short TTL so newly created indexes are picked up automatically.
 */
async function hasParadeSearch(pool, { forceRefresh = false } = {}) {
  if (!pool || typeof pool.query !== 'function') return false;
  const cached = !forceRefresh && availabilityCache.get(pool);
  if (cached && cached.expiresAt > Date.now()) return cached.available;
  try {
    const { rows: [row] } = await pool.query(`
      SELECT
        EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_search') AS has_ext,
        EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_records_bm25_idx') AS has_rec_idx,
        EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_passages_bm25_idx') AS has_pass_idx
    `);
    const available = Boolean(row?.has_ext && row?.has_rec_idx && row?.has_pass_idx);
    availabilityCache.set(pool, { available, expiresAt: Date.now() + (available ? 300000 : 30000) });
    return available;
  } catch {
    availabilityCache.set(pool, { available: false, expiresAt: Date.now() + 30000 });
    return false;
  }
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
      UPDATE semantic_qa.records r
      SET
        parent_title = COALESCE(src.parent_title, ''),
        question_context = COALESCE(src.question_context, ''),
        meta_text = COALESCE(src.meta_text, ''),
        published_flag = COALESCE((r.metadata->>'published_on_website')::boolean, true),
        lang_code = UPPER(COALESCE(r.metadata->>'language', '')),
        type_code = LOWER(COALESCE(r.metadata->>'source_type', ''))
      FROM (
        SELECT r2.source_id,
          CASE WHEN q.title IS NOT NULL AND lower(trim(q.title)) <> lower(trim(r2.question)) THEN q.title ELSE '' END AS parent_title,
          concat_ws(' ',
            NULLIF(COALESCE(r2.metadata->>'question_context', r2.metadata->>'source_context', ''), ''),
            NULLIF(trim(regexp_replace(COALESCE(q.brief_question, ''), '<[^>]+>', ' ', 'g')), ''),
            ${pubTables.has_blogs ? `NULLIF(trim(regexp_replace(COALESCE(b.excerpt, ''), '<[^>]+>', ' ', 'g')), '')` : `NULL`}
          ) AS question_context,
          concat_ws(' ',
            NULLIF(trim(COALESCE(qq.asked_by, '')), ''),
            ${pubTables.has_miracles ? `NULLIF(trim(COALESCE(m.devotee_name, '')), '')` : `NULL`},
            NULLIF(COALESCE(r2.metadata->>'source_type', ''), '')
          ) AS meta_text
        FROM semantic_qa.records r2
        LEFT JOIN public.qna_questions qq ON r2.metadata->>'source_table' = 'qna_questions' AND r2.metadata->>'original_record_id' = qq.id::text
        LEFT JOIN public.qna q ON q.id = qq.qna_id
        ${pubTables.has_blogs ? `LEFT JOIN public.blogs b ON r2.metadata->>'source_table' = 'blogs' AND r2.metadata->>'original_record_id' = b.id::text` : ''}
        ${pubTables.has_miracles ? `LEFT JOIN public.miracles m ON r2.metadata->>'source_table' = 'miracles' AND r2.metadata->>'original_record_id' = m.id::text` : ''}
      ) src
      WHERE r.source_id = src.source_id
    `);
  } else {
    await client.query(`
      UPDATE semantic_qa.records r
      SET
        parent_title = COALESCE(r.metadata->>'parent_title', ''),
        question_context = COALESCE(r.metadata->>'question_context', r.metadata->>'source_context', ''),
        meta_text = concat_ws(' ', NULLIF(COALESCE(r.metadata->>'asked_by', ''), ''), NULLIF(COALESCE(r.metadata->>'source_type', ''), '')),
        published_flag = COALESCE((r.metadata->>'published_on_website')::boolean, true),
        lang_code = UPPER(COALESCE(r.metadata->>'language', '')),
        type_code = LOWER(COALESCE(r.metadata->>'source_type', ''))
    `);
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
      SELECT question, parent_title, left(answer, 6000) AS ans
      FROM semantic_qa.records
      WHERE published_flag = true AND type_code NOT IN ('community', 'quote')
    `);
    if (rows.length && Object.prototype.hasOwnProperty.call(rows[0], 'ans')) {
      totalDocs = Math.max(1, rows.length);
      for (const r of rows) {
        const toks = tokenizeAll(`${r.question || ''} ${r.parent_title || ''} ${r.ans || ''}`);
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
      }
      for (const [w, nd] of exactDfMap.entries()) {
        if (nd < 2) continue;
        knownVocab.add(w);
        const sk = indicSkeleton(w);
        if (sk && sk.length >= 4) {
          if (!skelToWords.has(sk)) skelToWords.set(sk, []);
          skelToWords.get(sk).push({ w, df: nd });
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
  const addSyn = (a, b) => {
    const ka = foldText(a).trim();
    const kb = foldText(b).trim();
    if (!ka || !kb || ka === kb || kb.includes(' ')) return;
    if (!synonyms.has(ka)) synonyms.set(ka, []);
    const arr = synonyms.get(ka);
    if (!arr.includes(kb)) arr.push(kb);
  };

  try {
    const { rows } = await pool.query(`
      SELECT term, synonym FROM public.search_synonyms WHERE weight >= 0.9 AND category <> 'general'
    `);
    for (const row of rows) addSyn(row.term, row.synonym);
  } catch { /* public.search_synonyms optional */ }

  try {
    const { rows } = await pool.query(`
      SELECT source_term, expanded_term, bidirectional FROM public.search_concept_graph WHERE enabled = true
    `);
    for (const row of rows) {
      addSyn(row.source_term, row.expanded_term);
      if (row.bidirectional) addSyn(row.expanded_term, row.source_term);
    }
  } catch { /* public.search_concept_graph optional */ }

  if (Array.isArray(EQUIVALENT_GROUPS)) {
    for (const group of EQUIVALENT_GROUPS) {
      for (const a of group) {
        for (const b of group) {
          if (a !== b) addSyn(a, b);
        }
      }
    }
  }

  const getIdf = (w) => {
    const df = Math.max(exactDfMap.get(w) || 0, Math.round((stemDfMap.get(lightStem(w)) || 0) * 0.7));
    return Math.log((totalDocs + 1) / (df + 0.5)) + 0.5;
  };

  const data = { knownVocab, exactDfMap, stemDfMap, skelToWords, totalDocs, getIdf, synonyms };
  supportCache.set(pool, { data, expiresAt: Date.now() + 600000 });
  return data;
}

function allowedTypesForScope(sourceType) {
  if (!sourceType || sourceType === 'all' || sourceType === DISCOURSE_ARCHIVE) return null;
  if (sourceType === WEBSITE_DISCOURSES) return ['discourse', 'blog'];
  return [String(sourceType).toLowerCase()];
}

function detectQueryScriptLanguages(query) {
  const text = String(query || '');
  if (/[\u0C00-\u0C7F]/u.test(text)) return ['TEL'];
  if (/[\u0D00-\u0D7F]/u.test(text)) return ['MAM'];
  if (/[\u0900-\u097F]/u.test(text)) return ['HIN', 'SAN'];
  if (/[\u0B80-\u0BFF]/u.test(text)) return ['TAM'];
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

function buildRecordFilterSql(params, { publishedOnly = true, languages = [], sourceType = 'all', defaultEnglish = true, query = '' } = {}) {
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
} = {}) {
  const zT = zNormalize(channels.title, 'sc');
  const zB = zNormalize(channels.body, 'sc');
  const zP = zNormalize(channels.passBm25, 'sc');
  const zPV = useVector ? zNormalize(channels.pVec, 'sim') : new Map();
  const zDV = useVector ? zNormalize(channels.dVec, 'sim') : new Map();

  // Score-margin lexical sharpness: when #1 BM25 passage/body clearly separates from #2
  // AND is not contradicted by a much stronger semantic hit, raise lexical confidence smoothly.
  const pRatio = channels.passBm25.length >= 2
    ? Number(channels.passBm25[0].sc) / Math.max(Number(channels.passBm25[1].sc), 1e-6) : 1.0;
  const bRatio = channels.body.length >= 2
    ? Number(channels.body[0].sc) / Math.max(Number(channels.body[1].sc), 1e-6) : 1.0;
  const tRatio = channels.title.length >= 2
    ? Number(channels.title[0].sc) / Math.max(Number(channels.title[1].sc), 1e-6) : 1.0;
  const rawLexSharpness = Math.min(0.65, Math.max(0, (Math.max(pRatio, bRatio, tRatio * 0.92) - 1.15) * 1.4));

  // Symmetric semantic confidence check: if the top BM25 passage has zero dense support (not in top-K vectors)
  // while dense search found a very high-confidence semantic outlier (e.g. dSim >= 0.78 or pSim >= 0.72),
  // dampen lexical sharpness so off-topic keyword collisions cannot override clear semantic answers.
  const topPassId = channels.passBm25[0]?.source_id;
  const topPassHasVec = Boolean(topPassId && (zPV.has(topPassId) || zDV.has(topPassId)));
  const maxVecSim = Math.max(Number(channels.pVec[0]?.sim || 0), Number(channels.dVec[0]?.sim || 0));
  const secondVecSim = Math.max(Number(channels.pVec[1]?.sim || 0), Number(channels.dVec[1]?.sim || 0));
  const semDominant = useVector && maxVecSim >= 0.76 && (maxVecSim - secondVecSim >= 0.04) && !topPassHasVec;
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
  const allIds = new Set([...zT.keys(), ...zB.keys(), ...zP.keys(), ...zPV.keys(), ...zDV.keys()]);
  const fused = [];

  for (const id of allIds) {
    const t = zT.get(id);
    const b = zB.get(id);
    const p = zP.get(id);
    const pv = zPV.get(id);
    const dv = zDV.get(id);

    // Lucene BestFields DisMax (tie_breaker = 0.26 / 0.12) across Title, Body, and Passage BM25
    const lexVals = [
      t ? ((t.z * 0.95) + (t.mm * 0.40)) * titleMult : 0,
      b ? ((b.z * 0.92) + (b.mm * 0.38)) * bodyMult : 0,
      p ? ((p.z * 1.00) + (p.mm * 0.42)) * passMult : 0,
    ].sort((x, y) => y - x);
    const lexDisMax = lexVals[0] + (0.26 * lexVals[1]) + (0.12 * lexVals[2]);

    // Clean exact title-containment bonus (e.g. "Book of Spirituality" inside "Book of Spirituality by Datta Swami")
    let titleContainBonus = 0;
    if (normQ.length >= 10 && recordTitles) {
      const rawTitle = recordTitles.get(id);
      if (rawTitle) {
        const normT = foldText(rawTitle).replace(/[^a-z0-9\u0900-\u097f\u0b80-\u0bff\u0c00-\u0c7f\u0d00-\u0d7f]+/gu, ' ').trim();
        const tWords = normT.split(' ').filter(Boolean).length;
        if (normT.length >= 10 && tWords >= 2) {
          if (normT === normQ) titleContainBonus = 3.20;
          else if (normQ.includes(normT) || normT.includes(normQ)) titleContainBonus = 2.50;
        }
      }
    }

    // Clean substance scaling: prevent tiny 1-line stubs (e.g. phone numbers) or short notices
    // from outranking full discourses/biographies on broad queries, while still allowing exact title matches.
    const ansLen = recordLengths ? (recordLengths.get(id) || 0) : 0;
    const substanceMult = (recordLengths && titleContainBonus === 0)
      ? (ansLen < 120 ? 0.72 : (ansLen < 420 ? 0.88 : (ansLen >= 2500 ? 1.05 : 1.0)))
      : 1.0;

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
          bm25DocScore: Math.max(t?.raw || 0, b?.raw || 0),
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
    const pvCal = pv && pvRaw > 0.48 ? (((pvRaw - 0.48) / 0.35) * 1.95) + (pv.z * 0.68) : 0;
    const answerSupportFactor = (pv && pvRaw < 0.60) ? 0.68 : 1.0;
    const dvCal = dv && dv.raw > 0.48 ? ((((dv.raw - 0.48) / 0.35) * 1.55) + (dv.z * 0.50)) * discVecMult * answerSupportFactor : 0;
    const semDisMax = Math.max(pvCal, dvCal) + (0.36 * Math.min(pvCal, dvCal));

    // In semantic mode, penalize pure ungrounded lexical hits (not in top-K vectors) when strong vectors exist
    const ungroundedPenalty = (!isDistance && maxVecSim >= 0.64 && !pv && !dv && titleContainBonus === 0) ? 0.55 : 1.0;

    const samePassage = (p && pv && p.row.passage_index === pv.row.passage_index && pvRaw >= 0.62) ? 0.30 : 0;
    const rrfLex = Math.max(
      t ? 1 / (25 + t.rank) : 0,
      b ? 1 / (25 + b.rank) : 0,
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
      bm25DocScore: Math.max(t?.raw || 0, b?.raw || 0),
      bm25PassScore: p?.raw || 0,
    });
  }

  fused.sort((a, b) => b.fusedScore - a.fusedScore);
  return { fused, lexSharpness };
}

/**
 * Advanced Distance Search (ParadeDB BM25 + Smart Shingles + Corpus Indic Phonetics
 * + Exact/Stem IDF Coverage + Tao & Zhai Minimum-Span Proximity + Symmetric Title F1).
 * Zero vector/Ollama calls: ~70-120ms latency.
 */
async function searchParadeDistanceV2(pool, support, {
  question,
  sourceType = 'all',
  languages = [],
  defaultEnglish = true,
  publishedOnly = true,
  limit = 50,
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
  const synExp = [];
  const oovToks = [];
  const numExp = [];
  for (const t of qToks) {
    const exactDf = exactDfMap.get(t) || 0;
    const stemDf = stemDfMap.get(lightStem(t)) || 0;
    const isOov = exactDfMap.size > 0 && t.length >= 4 && /^[a-z]+$/.test(t) && exactDf <= 1 && stemDf <= 1;
    if (isOov) oovToks.push(t);
    const variants = new Set([t]);
    if (NUM_WORD_TO_DIGIT[t]) { variants.add(NUM_WORD_TO_DIGIT[t]); numExp.push(NUM_WORD_TO_DIGIT[t]); }
    if (DIGIT_TO_NUM_WORD[t]) { variants.add(DIGIT_TO_NUM_WORD[t]); numExp.push(DIGIT_TO_NUM_WORD[t]); }
    const sk = indicSkeleton(t);
    if (sk && sk.length >= 4) {
      for (const c of (skelToWords.get(sk) || []).slice(0, 2)) {
        if (c.w !== t) {
          variants.add(c.w);
          if (!qToks.includes(c.w)) indicExp.push(c.w);
        }
      }
    }
    const syns = new Set();
    for (const s of (synonyms.get(t) || []).slice(0, 2)) {
      syns.add(s);
      syns.add(lightStem(s));
      if (!qToks.includes(s)) synExp.push(s);
    }
    termInfos.push({ tok: t, stem: lightStem(t), skel: sk, idf: getIdf(t), isOov, variants, syns });
  }

  const byIdf = [...termInfos].sort((a, b) => b.idf - a.idf);
  const topAnchorToks = byIdf.filter((x) => !x.isOov).slice(0, 3).map((x) => x.tok);
  const indicText = [...new Set([...indicExp, ...numExp])].slice(0, 6).join(' ');
  const synText = [...new Set(synExp)].slice(0, 6).join(' ');

  const buildFieldQuery = (stemCol, exactCol, extraCols, chanLimit, isPassage = false) => {
    const params = [contentText, rawText, chanLimit];
    const clauses = [
      `${stemCol} ||| $1::pdb.boost(1.0)`,
      `${exactCol} ||| $2::pdb.boost(0.55)`,
    ];
    if (topAnchorToks.length >= 2) {
      params.push(topAnchorToks.join(' '));
      clauses.push(`${stemCol} &&& $${params.length}::pdb.boost(2.2)`);
    }
    for (const [col, w] of extraCols) clauses.push(`${col} ||| $1::pdb.boost(${w})`);
    for (const bg of bigrams) {
      params.push(bg);
      clauses.push(`${exactCol} ### $${params.length}::pdb.slop(0)::pdb.boost(1.30)`);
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
      clauses.push(`${stemCol} ||| $${params.length}::pdb.boost(0.95)`);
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
      : buildRecordFilterSql(params, { publishedOnly, languages, sourceType, defaultEnglish, query: question });
    return { where: `(${clauses.join(' OR ')})`, filterSql, params };
  };

  const chanLimit = Math.max(140, limit * 3);
  const titleQ = buildFieldQuery('r.question', "r.question::pdb.alias('question_exact')", [['r.parent_title', 0.85], ['r.question_context', 0.70]], chanLimit, false);
  const bodyQ = buildFieldQuery('r.answer', "r.answer::pdb.alias('answer_exact')", [], chanLimit, false);
  const passQ = buildFieldQuery('p.passage_text', "p.passage_text::pdb.alias('passage_exact')", [['p.associated_question', 0.90]], chanLimit, true);

  const [tRes, bRes, pRes] = await Promise.all([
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
    if (!scoreMap.has(id)) scoreMap.set(id, { t: 0, b: 0, p: 0, passIdx: null });
    const o = scoreMap.get(id);
    if (val > o[key]) {
      o[key] = val;
      if (passIdx != null) o.passIdx = passIdx;
    }
  };
  for (const r of tRes.rows) put(r.source_id, 't', Number(r.sc));
  for (const r of bRes.rows) put(r.source_id, 'b', Number(r.sc));
  for (const r of pRes.rows) put(r.source_id, 'p', Number(r.sc), r.best_passage_index ?? null);

  // Zero-width Indic fallback when BM25 returns 0 hits (e.g., Telugu ZWNJ compounds like శ్రీకూర్మావతారాష్టకమ్‌)
  if (!scoreMap.size && hasIndicScript(question)) {
    const cleaned = foldText(question).trim();
    const fbParams = [`%${cleaned}%`];
    const fbFilter = buildRecordFilterSql(fbParams, { publishedOnly, languages, sourceType, defaultEnglish, query: question });
    const { rows: fb } = await pool.query(`
      SELECT r.source_id FROM semantic_qa.records r
      WHERE ${fbFilter}
        AND (
          regexp_replace(r.question, E'[\\u200B-\\u200F\\u2060\\uFEFF]', '', 'g') ILIKE $1
          OR regexp_replace(r.answer, E'[\\u200B-\\u200F\\u2060\\uFEFF]', '', 'g') ILIKE $1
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
  const hydFilter = buildRecordFilterSql(hydParams, { publishedOnly, languages, sourceType, defaultEnglish, query: question });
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

  const pre = [];
  for (const [sourceId, s] of scoreMap.entries()) {
    if (!recordMap.has(sourceId)) continue;
    const bodyBest = Math.max(s.b, s.p);
    const hi = Math.max(s.t * 1.15, bodyBest);
    const lo = Math.min(s.t * 1.15, bodyBest);
    pre.push({ sourceId, bm25Raw: hi + (0.35 * lo) + (0.08 * Math.min(s.b, s.p)), ...s });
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
  const poolSlice = pre.slice(0, Math.max(85, limit));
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
    const titleToks = tokenizeAll(rec.question || '');
    const titleNorm = titleToks.join(' ');
    const parentToks = tokenizeAll(rec.parent_title || '');
    const ctxToks = tokenizeAll(rec.question_context || '');
    const ansToks = tokenizeAll((rec.answer || '').slice(0, 14000));

    const titleSt = analyzeTokensProximity(titleToks, termInfos, matcher, rawBigramSet, queryTotalIdf);
    const fullToks = [...titleToks, ...parentToks, ...ctxToks.slice(0, 120), ...ansToks.slice(0, 1800)];
    const fullSt = analyzeTokensProximity(fullToks, termInfos, matcher, rawBigramSet, queryTotalIdf);

    const titleContentToks = titleToks.filter((t) => t.length >= 2 && !PARADE_STOPWORDS.has(t));
    const titleTotalIdf = titleContentToks.reduce((acc, t) => acc + getIdf(t), 0) || 1;
    const titlePrec = Math.min(1.0, (titleSt.idfCov * queryTotalIdf) / titleTotalIdf);
    const titleF1 = (titlePrec + titleSt.idfCov) > 0 ? (2 * titlePrec * titleSt.idfCov) / (titlePrec + titleSt.idfCov) : 0;
    const exactTitle = titleNorm === qNormExact ? 1.0
      : (qNormExact.length >= 10 && titleNorm.includes(qNormExact)) ? 0.70
      : (titleNorm.length >= 10 && qNormExact.includes(titleNorm)) ? 0.55 : 0;
    const interrogAlign = (qLead && titleToks[0] === qLead && titlePrec >= 0.45 && titleToks.length <= 10) ? 0.14 : 0;

    const ansLen = (rec.answer || '').length;
    const substMult = exactTitle > 0 ? 1.0 : (ansLen < 140 ? 0.80 : (ansLen < 420 ? 0.92 : (ansLen >= 2500 ? 1.04 : 1.0)));

    const bm25Rel = cand.bm25Raw / maxBm25;
    const rawScore = (0.42 * bm25Rel)
      + (0.24 * fullSt.idfCov)
      + (0.16 * fullSt.minSpan)
      + (0.08 * fullSt.bigramCov)
      + (0.24 * titleF1)
      + (0.10 * titleSt.bigramCov)
      + interrogAlign;
    const finalScore = (rawScore * substMult) + (0.38 * exactTitle);

    rescored.push({
      sourceId: cand.sourceId,
      fusedScore: finalScore,
      passageIndex: cand.passIdx,
      bm25DocScore: Math.max(cand.t, cand.b),
      bm25PassScore: cand.p,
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

  const snippetTerms = [...new Set(normalizeSpiritual(question).split(/\s+/u).filter((w) => w.length > 2))];
  const topScore = Math.max(topRescored[0]?.fusedScore || 1e-6, 1e-6);

  const matches = topRescored.map((item) => {
    const rec = recordMap.get(item.sourceId);
    const allPassages = passagesBySource.get(item.sourceId) || [];
    const chosenPassage = (item.passageIndex != null
      ? allPassages.find((p) => p.passage_index === item.passageIndex)
      : null) || allPassages[0] || null;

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

    const baseText = chosenPassage?.passage_text || rec.answer;
    const { snippetText } = snippetTerms.length && baseText.length > 260
      ? extractMultiSentenceSnippet(baseText, snippetTerms, [], baseText)
      : { snippetText: baseText.slice(0, 420) };
    const cleanSnippet = snippetText && snippetText.length >= 24 ? snippetText : baseText.slice(0, 420);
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
      matchingPassages: cleanSnippet ? [cleanSnippet] : [],
      highlightTerms: snippetTerms.slice(0, 12),
      bestPassage: matchedPassages[0] || null,
    };
  });

  const acceptedMatch = matches.length && (matches[0].bm25DocScore > 6 || matches[0].bm25PassageScore > 6)
    ? matches[0]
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
  limit = 50,
  threshold = 0.49,
  enableReranker = true,
} = {}) {
  const startedAt = performance.now();
  const support = await loadSupportData(pool);
  const { exactDfMap, stemDfMap, skelToWords, synonyms } = support;

  // Dedicated high-precision Distance Search engine (BM25 + Shingles + Proximity + Symmetric Title F1, zero vectors!)
  if (mode === 'distance' && !vector?.length && !vectorPromise) {
    return searchParadeDistanceV2(pool, support, {
      question, sourceType, languages, defaultEnglish, publishedOnly, limit, startedAt,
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
  for (const t of qToks) {
    const sk = t.length >= 5 ? indicSkeleton(t) : '';
    if (sk && sk.length >= 5) {
      for (const c of (skelToWords.get(sk) || []).slice(0, 2)) {
        if (c.w !== t && !qToks.includes(c.w)) synToks.push(c.w);
      }
    }
    for (const s of (synonyms.get(t) || []).slice(0, 2)) {
      if (!qToks.includes(s)) synToks.push(s);
    }
  }
  const synText = [...new Set(synToks)].slice(0, 7).join(' ');
  const allowVector = mode === 'semantic' && Boolean(vector?.length || vectorPromise);

  // Preserve short interrogative phrases ("who is swami", "what is karma") on the non-stopworded exact title field
  // so definitional/biographical questions don't lose their question intent when stopwords are stripped.
  const interrogativeExactPhrase = (!hasQuoted && rawToks.length >= 3 && rawToks.length <= 6
    && /^(who|what|why|how)$/u.test(rawToks[0]) && /^(is|are|was|does|do)$/u.test(rawToks[1]))
    ? `${rawToks[0]} ${rawToks[1]} ${rawToks[rawToks.length - 1]}`
    : '';

  const buildChannelSql = (fields, chanLimit, isPassage = false) => {
    const params = [qText || quoted[0], chanLimit];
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
      for (const tok of oovToks) {
        const dist = tok.length >= 7 ? 2 : 1;
        params.push(tok);
        const p = `$${params.length}`;
        for (const [col, w] of fields.fuzzy) clauses.push(`${col} ||| ${p}::pdb.fuzzy(${dist})::pdb.boost(${w})`);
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
      : buildRecordFilterSql(params, { publishedOnly, languages, sourceType, defaultEnglish, query: question });
    return { where: `(${clauses.join(' OR ')})`, filterSql, params };
  };

  const titleQ = buildChannelSql({
    base: [
      `r.question ||| $1::pdb.boost(2.2)`,
      `r.question::pdb.alias('question_exact') ||| $1::pdb.boost(1.2)`,
      `r.parent_title ||| $1::pdb.boost(1.5)`,
      `r.question_context ||| $1::pdb.boost(1.2)`,
      `r.meta_text ||| $1::pdb.boost(0.8)`,
    ],
    conjunction: [['r.question', 1.6], ['r.parent_title', 1.2]],
    quoted: [['r.question', 5.0], ['r.parent_title', 4.0], ['r.question_context', 3.0]],
    phrase: [['r.question', 2.2], ['r.parent_title', 1.4], ['r.question_context', 1.0]],
    fuzzy: [['r.question', 1.5], ['r.parent_title', 1.1]],
    syn: [['r.question', 0.55]],
    exactQuestion: [["r.question::pdb.alias('question_exact')", 2.6], ["r.parent_title::pdb.alias('parent_title_exact')", 1.8]],
  }, Math.max(100, limit * 2), false);

  const bodyQ = buildChannelSql({
    base: [
      `r.answer ||| $1::pdb.boost(1.5)`,
      `r.answer::pdb.alias('answer_exact') ||| $1::pdb.boost(0.8)`,
    ],
    conjunction: [['r.answer', 1.0]],
    quoted: [['r.answer', 4.5]],
    phrase: [['r.answer', 0.8]],
    fuzzy: [['r.answer', 1.2]],
    syn: [['r.answer', 0.4]],
  }, Math.max(100, limit * 2), false);

  const passQ = buildChannelSql({
    base: [
      `p.passage_text ||| $1::pdb.boost(1.5)`,
      `p.passage_text::pdb.alias('passage_exact') ||| $1::pdb.boost(0.8)`,
      `p.associated_question ||| $1::pdb.boost(1.2)`,
    ],
    conjunction: [['p.passage_text', 1.2]],
    quoted: [['p.passage_text', 4.5]],
    phrase: [['p.passage_text', 0.8]],
    fuzzy: [['p.passage_text', 1.2]],
    syn: [['p.passage_text', 0.4]],
  }, Math.max(180, limit * 3), true);

  const normLangs = resolveEffectiveLanguages(languages, { defaultEnglish, query: question });
  const allowedTypes = allowedTypesForScope(sourceType);
  const needsFilterJoin = publishedOnly || normLangs.length > 0 || (allowedTypes && allowedTypes.length > 0);
  // Only push SQL JOIN into HNSW when filtering to a minority/non-English language or specific source type;
  // for default English (85%+ of corpus), unfiltered HNSW + post-filter is faster and preserves full recall!
  const needsMinoritySqlFilter = (normLangs.length > 0 && !(normLangs.length === 1 && normLangs[0] === 'ENG'))
    || (allowedTypes && allowedTypes.length > 0);

  // Fire vector embedding + HNSW search IN PARALLEL with the 3 ParadeDB BM25 SQL queries!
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
      await client.query('SET LOCAL hnsw.ef_search = 100');
      const vecLimit = Math.max(180, limit * 3);
      const discLimit = Math.max(260, limit * 4);
      if (needsMinoritySqlFilter) {
        const pParams = [vecLiteral, vecLimit];
        const pFilter = buildRecordFilterSql(pParams, { publishedOnly, languages, sourceType, defaultEnglish, query: question });
        const dParams = [vecLiteral, discLimit];
        const dFilter = buildRecordFilterSql(dParams, { publishedOnly, languages, sourceType, defaultEnglish, query: question });
        const [pRes, dRes] = await Promise.all([
          client.query(`
            SELECT p.source_id, p.passage_index, 1 - (p.embedding <=> $1::vector) AS sim
            FROM semantic_qa.passages p
            JOIN semantic_qa.records r ON r.source_id = p.source_id
            WHERE ${pFilter}
            ORDER BY p.embedding <=> $1::vector
            LIMIT $2
          `, pParams),
          client.query(`
            SELECT d.source_id, 1 - (d.embedding <=> $1::vector) AS sim
            FROM semantic_qa.discovery_passages d
            JOIN semantic_qa.records r ON r.source_id = d.source_id
            WHERE ${dFilter}
            ORDER BY d.embedding <=> $1::vector
            LIMIT $2
          `, dParams),
        ]);
        return { pRows: pRes.rows, dRows: dRes.rows };
      }
      const [pRes, dRes] = await Promise.all([
        client.query(`
          SELECT p.source_id, p.passage_index, 1 - (p.embedding <=> $1::vector) AS sim
          FROM semantic_qa.passages p
          ORDER BY p.embedding <=> $1::vector
          LIMIT $2
        `, [vecLiteral, vecLimit]),
        client.query(`
          SELECT d.source_id, 1 - (d.embedding <=> $1::vector) AS sim
          FROM semantic_qa.discovery_passages d
          ORDER BY d.embedding <=> $1::vector
          LIMIT $2
        `, [vecLiteral, discLimit]),
      ]);
      return { pRows: pRes.rows, dRows: dRes.rows };
    } finally {
      client.release();
    }
  };

  const [titleRes, bodyRes, passRes, vecRes] = await Promise.all([
    pool.query(`
      SELECT r.source_id, pdb.score(r) AS sc
      FROM semantic_qa.records r
      WHERE ${titleQ.filterSql} AND ${titleQ.where}
      ORDER BY pdb.score(r) DESC
      LIMIT $2
    `, titleQ.params),
    pool.query(`
      SELECT r.source_id, pdb.score(r) AS sc
      FROM semantic_qa.records r
      WHERE ${bodyQ.filterSql} AND ${bodyQ.where}
      ORDER BY pdb.score(r) DESC
      LIMIT $2
    `, bodyQ.params),
    pool.query(`
      SELECT p.source_id, p.passage_index, pdb.score(p) AS sc
      FROM semantic_qa.passages p
      WHERE ${passQ.where}
      ORDER BY pdb.score(p) DESC
      LIMIT $2
    `, passQ.params),
    runVectorQueries(),
  ]);

  // Filter passage-table & unfiltered vector rows to eligible records cleanly in ONE tiny batch query
  const rawCandidateIds = [...new Set([
    ...titleRes.rows.map((r) => r.source_id),
    ...bodyRes.rows.map((r) => r.source_id),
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
    ? buildRecordFilterSql(hydParams, { publishedOnly, languages, sourceType, defaultEnglish, query: question })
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
      ...passRes.rows.slice(0, 20).map((r) => r.source_id),
    ])].filter((id) => recordMap.has(id)).slice(0, 30);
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
      if (extraP.rows.length) pVecRows = [...pVecRows, ...extraP.rows].sort((a, b) => Number(b.sim) - Number(a.sim));
      if (extraD.rows.length) dVecRows = [...dVecRows, ...extraD.rows].sort((a, b) => Number(b.sim) - Number(a.sim));
    }
  }

  const channels = {
    title: dedupEligible(titleRes.rows),
    body: dedupEligible(bodyRes.rows),
    passBm25: dedupEligible(passRes.rows),
    pVec: pVecRows,
    dVec: dVecRows,
  };

  const recordTitles = new Map();
  const recordLengths = new Map();
  for (const [id, rec] of recordMap) {
    recordTitles.set(id, rec.question || '');
    recordLengths.set(id, (rec.answer || '').length);
  }
  const { fused, lexSharpness } = fuseParadeChannels(channels, {
    mode,
    useVector,
    queryTermCount: qToks.length,
    foldedQuery: foldText(question),
    recordTitles,
    recordLengths,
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
  const snippetTerms = [...new Set(normalizeSpiritual(question).split(/\s+/u).filter((w) => w.length > 2))];
  const coreVerificationRows = [];
  const topFusedScore = Math.max(topFused[0].fusedScore, 1e-6);

  const matches = topFused.slice(0, limit).map((item, idx) => {
    const rec = recordMap.get(item.sourceId);
    const allPassages = passagesBySource.get(item.sourceId) || [];
    const chosenPassage = (item.passageIndex != null
      ? allPassages.find((p) => p.passage_index === item.passageIndex)
      : null) || allPassages[0] || null;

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

    // Extract focused multi-sentence excerpt for UI highlights (always grounded in verbatim answer!)
    const baseText = chosenPassage?.passage_text || rec.answer;
    const { snippetText } = snippetTerms.length && baseText.length > 260
      ? extractMultiSentenceSnippet(baseText, snippetTerms, [], baseText)
      : { snippetText: baseText.slice(0, 420) };
    const cleanSnippet = snippetText && snippetText.length >= 24 ? snippetText : baseText.slice(0, 420);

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
        startOffset: chosenPassage.start_offset,
        endOffset: chosenPassage.end_offset,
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
      matchingPassages: cleanSnippet ? [cleanSnippet] : [],
      highlightTerms: snippetTerms.slice(0, 12),
      bestPassage: matchedPassages[0] || null,
    };
  });

  // Stage-2 Cross-Encoder Reranking (ms-marco-MiniLM-L-6-v2 INT8) for Latin-script Semantic queries!
  // Scores Title (+ Parent Title) + Best Matching Passage for Top-20 candidates, blending cleanly
  // with Stage-1 calibrated hybrid score and providing a razor-sharp natural out-of-corpus abstention gate.
  let crossEncoderApplied = false;
  let finalMatches = matches;
  if (useVector && mode === 'semantic' && enableReranker && matches.length && !hasIndicScript(question)) {
    const reranker = await loadCrossEncoderReranker();
    if (reranker) {
      const rerankCount = Math.min(20, matches.length);
      const topSlice = matches.slice(0, rerankCount);
      const passagesForCe = topSlice.map((m) => {
        const rec = recordMap.get(m.sourceId);
        const parentT = rec?.parent_title || '';
        const titleHdr = parentT && parentT.toLowerCase() !== (m.title || '').toLowerCase()
          ? `${m.title} (${parentT})`
          : (m.title || '');
        // Score document-level thesis (Title + Parent Title + Answer Opening) to complement
        // Stage-1's deep passage-level bge-m3 HNSW retrieval without being fooled by tangent paragraphs.
        const docOpening = (rec?.answer || m.bestPassage?.text || m.snippet || '').replace(/\s+/g, ' ').trim();
        return `${titleHdr}\n${docOpening.slice(0, 780)}`;
      });
      const logits = await reranker.scorePairs(question, passagesForCe, { maxLength: 224, batchSize: 6 });
      if (logits.length === topSlice.length) {
        crossEncoderApplied = true;
        const maxStage1Score = Math.max(1e-6, ...topSlice.map((m) => Number(m.score || 0)));
        const rerankedTop = topSlice.map((m, i) => {
          const ceLogit = Number(logits[i] ?? 0);
          const s1Rel = Number(m.score || 0) / maxStage1Score;
          const combined = (0.38 * sigmoidScaled(ceLogit, 3.0)) + (0.62 * s1Rel);
          return {
            ...m,
            ceLogit: Number(ceLogit.toFixed(4)),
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
        finalMatches = [...normalizedTop, ...matches.slice(rerankCount)];
      }
    }
  }

  // Grounded Abstention Gate:
  // - When Cross-Encoder ran (Latin Semantic): natural CE logit + dense similarity separation (0/111 Controls!).
  // - Otherwise (Indic scripts or fallback without reranker): proven core.js grounded abstention gate.
  let acceptedMatch = null;
  if (crossEncoderApplied && finalMatches.length) {
    const bestCe = finalMatches.slice(0, 20).reduce((a, b) => ((b.ceLogit ?? -99) > (a.ceLogit ?? -99) ? b : a), finalMatches[0]);
    const topCeLogit = bestCe?.ceLogit ?? -99;
    const topMaxVec = Math.max(bestCe?.passageSimilarity || 0, bestCe?.discoverySimilarity || 0,
      finalMatches[0]?.passageSimilarity || 0, finalMatches[0]?.discoverySimilarity || 0);
    if (topCeLogit >= 2.05 || (topCeLogit >= 0.50 && topMaxVec >= 0.63) || (hasQuoted && finalMatches[0]?.bm25DocScore > 0)) {
      acceptedMatch = finalMatches[0];
    }
  } else if (useVector && coreVerificationRows.length) {
    const coreRanked = rerankPassageMatches(coreVerificationRows, question, Math.min(limit, 25), threshold);
    const coreAccepted = findAcceptedMatch(coreRanked, threshold, question);
    if (coreAccepted) {
      acceptedMatch = finalMatches.find((m) => m.sourceId === coreAccepted.sourceId) || finalMatches[0];
    } else if (hasQuoted && finalMatches[0]?.bm25DocScore > 0) {
      acceptedMatch = finalMatches[0];
    }
  } else if (finalMatches.length && (finalMatches[0].bm25DocScore > 8 || finalMatches[0].bm25PassageScore > 8)) {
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
  hasParadeSearch,
  invalidateParadeCache,
  ensureParadeSearchIndexes,
  loadSupportData,
  fuseParadeChannels,
  resolveEffectiveLanguages,
  resolveQueryEmbeddingCached,
  searchParadeHybrid,
};
