const { timingSafeEqual } = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const db = require('../src/database');
const ollama = require('../src/ollama');
const { buildLexicalQuery, buildQueryEmbeddingText, rerankPassageMatches, findAcceptedMatch, buildSearchResponse, contentHash, RETRIEVAL_SCHEMA_VERSION, isAnswerUnitSchemaVersion } = require('../src/core');
const { createDistanceSearchService } = require('../src/distanceSearchService');
const { extractMultiSentenceSnippet, normalizeSpiritual } = require('../src/distanceSearch');
const { ensureParadeSearchIndexes, getParadeCapabilities, hasParadeSearch, invalidateParadeCache, loadSupportData, resolveEffectiveLanguages, resolveQueryEmbeddingCached, searchParadeHybrid } = require('../src/paradeSearch');
const { preloadCrossEncoderReranker } = require('../src/crossEncoderReranker');
const { WEBSITE_DISCOURSES, matchesSourceType } = require('../src/sourceScope');
const { mixDistanceWebsiteResults, mixSemanticWebsiteResults } = require('../src/websiteResultMixing');
const { mergeWebsiteDocumentResults, searchWebsiteDocuments } = require('./documentSearch');
const { createEmbedLane } = require('./embedLane');
const { canUseVectorDistance, collectWebsiteVectorDistances, parseChapterReference, rankWebsiteDistance, searchWebsiteChapterReference } = require('./distanceRanking');
const { tokenizeIastQuery, resolveIastQuery, searchWebsiteIast, mergeIastEvidence } = require('./iastSearch');
const { createIastVocabularyCache, loadIastVocabulary } = require('./iastVocabulary');
const { createSyncManager, sanitizeError } = require('../src/syncManager');
const { catalog, compare, hashes, mapping, readProjection, storeProjection } = require('./projection');
const { createSyncScheduler } = require('./syncScheduler');

const token = Buffer.from(process.env.USP_SEARCH_TOKEN || '');
const writer = { connectionString: process.env.USP_SEARCH_WRITER_URL };
const reader = { connectionString: process.env.USP_SEARCH_READER_URL };
if (token.length < 32 || !writer.connectionString || !reader.connectionString) throw new Error('Missing private search configuration');
const ollamaBaseUrl = 'http://127.0.0.1:11434';
const model = 'bge-m3';
const distance = createDistanceSearchService();
const mutablePool = db.createPool(writer);
const getIastVocabulary = createIastVocabularyCache(() =>
  db.withDistancePool(reader, loadIastVocabulary, { keepWarm: true }));
const indexRevision = corpus => String(corpus.lastSyncedAt?.getTime() ?? corpus.updatedAt?.getTime() ?? 0);
const sync = createSyncManager({ onIndexCommitted: () => {
  distance.invalidate();
  void db.withDistancePool(reader, pool => {
    invalidateParadeCache(pool);
    return distance.prepare(pool);
  }, { keepWarm: true }).catch(console.error);
} });
let job = null;
let operationRunning = false;
let activeDistanceSearches = 0;
let activeSemanticSearches = 0;
let scheduler = null;
const EXPLICIT_IAST_DIACRITIC_RE = /[āīūṛṝḷḹṁṃḥṭḍṇṣñṅśćĀĪŪṚṜḶḸṀṂḤṬḌṆṢÑṄŚĆ]/u;
const SERVER_SNIPPET_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which', 'who',
  'whom', 'why', 'how', 'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'can', 'could',
  'does', 'did', 'will', 'would', 'should', 'shall', 'may', 'might', 'about', 'into', 'onto',
  'upon', 'over', 'under', 'between', 'through', 'during', 'before', 'after', 'your', 'our',
  'their', 'his', 'her', 'its', 'they', 'them', 'then', 'than', 'also', 'very', 'just', 'only',
]);
// Separate lane for the Datta Swami GPT service so Ask can never use Search's slots.
const embedLane = createEmbedLane({
  model,
  maxActive: Number(process.env.USP_EMBED_LANE_SLOTS || 2),
  getCorpus: async () => (await db.getSearchIndexStatus(reader))?.corpus,
  getIdentity: () => ollama.getModelIdentity({ baseUrl: ollamaBaseUrl, model, timeoutMs: 15000 }),
  embedTexts: texts => ollama.embedTexts({ baseUrl: ollamaBaseUrl, model, keepAlive: -1, timeoutMs: 12000, maxAttempts: 1, texts }),
  resolveCached: resolveQueryEmbeddingCached,
  log: error => console.warn('Embedding lane failure', sanitizeError(error)),
});

async function inspect(client) {
  const expected = hashes(await readProjection(client));
  const { rows: projected } = await client.query('SELECT * FROM semantic_source.corpus_documents');
  const actual = hashes(projected);
  const { rows: [present] } = await client.query("SELECT to_regclass('semantic_qa.records') AS records");
  const indexed = new Map();
  let invalidHashes = 0;
  if (present.records) {
    let after = '';
    for (;;) {
      const { rows } = await client.query(`
        SELECT source_id, source_group, source_order, question, answer, metadata, content_hash
        FROM semantic_qa.records WHERE source_id > $1 ORDER BY source_id LIMIT 250`, [after]);
      for (const row of rows) {
        const metadata = Object.fromEntries(mapping.metadataColumns.map(key => [key, row.metadata[key]]));
        const hash = contentHash({ sourceId: row.source_id, sourceGroup: row.source_group, sourceOrder: row.source_order,
          question: row.question, answer: row.answer, metadata });
        if (row.content_hash !== hash) invalidHashes++;
        indexed.set(row.source_id, hash);
      }
      if (rows.length < 250) break;
      after = rows.at(-1).source_id;
    }
  }
  let integrity = { matches: false, invalidHashes };
  if (indexed.size) {
    const { rows: [counts] } = await client.query(`
      SELECT
        (SELECT count(*)::int FROM semantic_qa.passages) AS passages,
        (SELECT count(*)::int FROM semantic_qa.answer_units) AS "answerUnits",
        (SELECT count(*)::int FROM semantic_qa.discovery_passages) AS "discoveryPassages",
        (SELECT count(*)::int FROM semantic_qa.records r WHERE NOT EXISTS
          (SELECT FROM semantic_qa.discovery_passages d WHERE d.source_id=r.source_id AND d.discovery_kind='title')) AS "missingDiscovery",
        (SELECT count(*)::int FROM semantic_qa.passages p LEFT JOIN semantic_qa.answer_units u
          ON p.answer_unit_id=u.answer_unit_id AND p.source_id=u.source_id WHERE u.answer_unit_id IS NULL) AS "orphanPassages",
        (SELECT count(*)::int FROM semantic_qa.answer_units u LEFT JOIN semantic_qa.records r
          ON u.source_id=r.source_id WHERE r.source_id IS NULL) AS "orphanUnits",
        (SELECT count(*)::int FROM semantic_qa.discovery_passages d LEFT JOIN semantic_qa.records r
          ON d.source_id=r.source_id WHERE r.source_id IS NULL) AS "orphanDiscovery",
        (SELECT count(*)::int FROM semantic_qa.source_aliases a WHERE NOT EXISTS
          (SELECT FROM semantic_qa.records r WHERE r.source_id=a.source_id)
          OR (a.answer_unit_id IS NOT NULL AND NOT EXISTS
            (SELECT FROM semantic_qa.answer_units u WHERE u.source_id=a.source_id AND u.answer_unit_id=a.answer_unit_id))) AS "invalidAliases",
        (SELECT count(*)::int FROM semantic_source.corpus_documents d
          CROSS JOIN LATERAL jsonb_array_elements_text(d.legacy_aliases) AS legacy(alias_id)
          WHERE NOT EXISTS (SELECT FROM semantic_qa.source_aliases a
            WHERE a.alias_id=legacy.alias_id AND a.source_id=d.document_id)) AS "unmappedSourceAliases"
    `);
    const invalidCitations = await db.countInvalidVerbatimPassages(client);
    integrity = { ...counts, invalidHashes, invalidCitations,
      matches: !invalidHashes && !invalidCitations && !counts.missingDiscovery && !counts.orphanPassages
        && !counts.orphanUnits && !counts.orphanDiscovery && !counts.invalidAliases && !counts.unmappedSourceAliases };
  }
  return { source: compare(expected, actual), index: compare(actual, indexed), integrity };
}

async function run(action) {
  operationRunning = true;
  job = { action, state: 'running', phase: 'Reading website content', startedAt: new Date().toISOString() };
  let client;
  try {
    client = await mutablePool.connect();
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock(495150, 2) AS acquired');
    if (!lock.acquired) throw new Error('Another website index operation is running');
    if (action !== 'verify') {
      const live = await ollama.testOllama({ baseUrl: ollamaBaseUrl, model });
      const status = await db.initializeIndex(writer, { model, modelDigest: live.digest, dimension: live.dimension, ollamaBaseUrl });
      if (action === 'sync' && status.requiresRebuild) throw new Error('Run a full rebuild before incremental sync');
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const docs = await readProjection(client);
      if (!docs.length) throw new Error('The website projection has no eligible content');
      await storeProjection(client, docs);
      await client.query('COMMIT');

      job.phase = 'Updating the search index';
      const started = sync.start({ sourceConnection: writer, indexConnection: writer, mapping, mode: action === 'sync' ? 'incremental' : 'rebuild',
        model, ollamaBaseUrl, fetchSize: 250, embeddingBatchSize: 24, reuseCheckpoint: true });
      for (;;) {
        const status = sync.get(started.id);
        job.progress = { processed: status.processed, total: status.total, changed: status.changed, reusedEmbeddings: status.reusedEmbeddings };
        if (status.status === 'completed') break;
        if (status.status === 'failed' || status.status === 'cancelled') throw new Error(status.error || status.status);
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    job.phase = 'Comparing website, projection, and index hashes';
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    job.verification = await inspect(client);
    await client.query('COMMIT');
    job.state = 'completed';
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    job.state = 'failed';
    job.error = sanitizeError(error);
  } finally {
    job.finishedAt = new Date().toISOString();
    if (client) {
      await client.query(`
        INSERT INTO semantic_source.website_index_status (singleton, latest_job) VALUES (true, $1::jsonb)
        ON CONFLICT (singleton) DO UPDATE SET latest_job=excluded.latest_job`, [JSON.stringify(job)]).catch(error => {
        console.error(sanitizeError(error));
      });
      client.release(true);
    }
    operationRunning = false;
    scheduler?.onOperationFinished();
  }
}

const searchRequest = z.object({
  question: z.string().trim().min(2).max(1000), mode: z.enum(['distance', 'semantic']),
  type: z.enum(['all', 'discourse', 'qa', 'series', 'book', 'miracle', 'song', 'playlist', 'event']).default('all'),
  languages: z.array(z.string().max(40)).max(12).default([]),
  dateFrom: z.string().date().nullish(), dateTo: z.string().date().nullish(),
  sort: z.enum(['relevance', 'newest', 'oldest']).default('relevance'),
});

async function searchSemanticEvidence(question, scope, corpus, limit, { includeDistances = false, languages = new Set() } = {}) {
  const identity = await ollama.getModelIdentity({ baseUrl: ollamaBaseUrl, model, timeoutMs: includeDistances ? 3000 : 30000 });
  if (!corpus.embeddingModelDigest || identity.digest !== corpus.embeddingModelDigest) throw new Error('The embedding model has changed. Rebuild the index.');
  const [vector] = await ollama.embedTexts({ baseUrl: ollamaBaseUrl, model, keepAlive: -1, timeoutMs: includeDistances ? 8500 : 20000, maxAttempts: 1,
    texts: [buildQueryEmbeddingText(question, { model, formatVersion: corpus.embeddingFormatVersion })] });
  if (vector.length !== Number(corpus.embeddingDimension)) throw new Error('Search embedding dimension mismatch');
  const index = await db.searchPassageIndex(reader, vector, buildLexicalQuery(question, { expandSpiritual: true }), limit * 12, question, scope, { languages: [...languages] });
  const scoped = index.rows.filter(item => matchesSourceType(scope, item)
    && item.metadata?.published_on_website !== false
    && (!languages.size || languages.has(String(item.metadata?.language || '').toLowerCase())));
  const response = buildSearchResponse(rerankPassageMatches(scoped, question, limit, 0.49), 0.49, question);
  const references = !includeDistances && (!response.strongMatch || response.matches.length < limit)
    ? await db.searchReferenceIndex(reader, question, vector, limit, scope) : [];
  const vectors = includeDistances ? collectWebsiteVectorDistances(scoped) : null;
  return { response, vectors, candidates: mixSemanticWebsiteResults(response.matches, references, response.strongMatch, limit) };
}

async function search({ question, mode, type, languages, sort, dateFrom, dateTo }) {
  const status = await db.getSearchIndexStatus(reader);
  if (!status.recordCount || !isAnswerUnitSchemaVersion(status.corpus?.retrievalSchemaVersion)) {
    return { ready: false };
  }
  const scope = type === 'discourse' ? WEBSITE_DISCOURSES : type;
  const limit = 100;
  // Default to English ('ENG') when no language override is selected (auto-detecting native Telugu/Malayalam/Devanagari/Tamil scripts);
  // passing ['all'] or ['*'] searches all languages.
  const effectiveLanguages = resolveEffectiveLanguages(languages, { defaultEnglish: true, query: question });
  const allowedLanguages = new Set(effectiveLanguages.map(language => language.toLowerCase()));
  const matchesAllowedLanguage = (lang) => {
    if (!allowedLanguages.size) return true;
    const norm = String(lang || '').trim().toLowerCase();
    return allowedLanguages.has(norm) || (!norm && allowedLanguages.has('eng'));
  };
  let response;
  let candidates;
  let documents = [];
  let distanceEvidence = null;
  const transliterationWords = mode === 'distance' ? tokenizeIastQuery(question) : null;
  const vocabulary = transliterationWords ? await getIastVocabulary(indexRevision(status.corpus)).catch(error => {
    console.warn('Website IAST vocabulary unavailable', sanitizeError(error));
    return null;
  }) : null;
  const transliteration = vocabulary ? resolveIastQuery(transliterationWords, vocabulary) : null;
  const iastLookup = transliteration ? db.withDistancePool(reader, pool => searchWebsiteIast(pool, transliteration, {
    sourceType: scope, languages: [...allowedLanguages], dateFrom, dateTo, sort, limit: transliteration.complete ? limit : 12,
  }), { keepWarm: true }).catch(error => {
    console.warn('Website IAST lookup unavailable', sanitizeError(error));
    return [];
  }) : [];
  const hasExplicitDiacritics = EXPLICIT_IAST_DIACRITIC_RE.test(question.normalize('NFC'));
  const directIastHits = hasExplicitDiacritics && transliteration?.complete ? await iastLookup : [];
  if (directIastHits.length) {
    response = { acceptedMatch: directIastHits[0], rankingProfile: 'iast-lexical' };
    candidates = directIastHits;
  } else {
    const paradeAvailable = await db.withDistancePool(reader, pool => hasParadeSearch(pool), { keepWarm: true }).catch(() => false);
    if (paradeAvailable) {
      const chapter = mode === 'distance' && ['all', 'series'].includes(type) && sort === 'relevance'
        ? parseChapterReference(question) : null;
      // Distance Search uses pure fast ParadeDB Tantivy BM25 (zero CPU embedding latency: ~50-150ms!).
      // Semantic Search uses bge-m3 dense vectors (meaning-first) + ParadeDB BM25 tie-breaker.
      const shouldEmbed = mode === 'semantic';
      const embedText = shouldEmbed
        ? buildQueryEmbeddingText(question, { model, formatVersion: status.corpus.embeddingFormatVersion })
        : '';
      const embedCacheKey = shouldEmbed
        ? `${model}:${status.corpus.embeddingModelDigest || ''}:${status.corpus.embeddingFormatVersion || ''}:${embedText}`
        : '';
      // Launch embedding in parallel with ParadeDB BM25 SQL queries + reuse 256-entry LRU cache!
      const vectorPromise = shouldEmbed
        ? resolveQueryEmbeddingCached(embedCacheKey, async () => {
          const identity = await ollama.getModelIdentity({ baseUrl: ollamaBaseUrl, model, timeoutMs: mode === 'distance' ? 3000 : 30000 });
          if (!status.corpus.embeddingModelDigest || identity.digest !== status.corpus.embeddingModelDigest) {
            throw new Error('The embedding model has changed. Rebuild the index.');
          }
          const [vector] = await ollama.embedTexts({
            baseUrl: ollamaBaseUrl, model, keepAlive: -1,
            timeoutMs: mode === 'distance' ? 6000 : 20000, maxAttempts: 1,
            texts: [embedText],
          });
          if (vector.length !== Number(status.corpus.embeddingDimension)) throw new Error('Search embedding dimension mismatch');
          return vector;
        }).catch(error => {
          if (String(error?.message || '').includes('embedding model has changed')) throw error;
          console.warn(`Website ParadeDB vector embedding fallback to pure BM25 (${mode}):`, sanitizeError(error));
          return null;
        })
        : null;
      const paradeLanguages = effectiveLanguages.length ? effectiveLanguages : ['all'];
      const [paradeRes, chapterHits] = await Promise.all([
        db.withDistancePool(reader, pool => searchParadeHybrid(pool, {
          question,
          mode,
          vectorPromise,
          sourceType: scope,
          languages: paradeLanguages,
          publishedOnly: true,
          dateFrom,
          dateTo,
          limit,
          threshold: 0.49,
        }), { keepWarm: true }),
        chapter ? db.withDistancePool(reader, pool => searchWebsiteChapterReference(pool, chapter, [...allowedLanguages]), { keepWarm: true }).catch(error => {
          console.warn('Website chapter lookup unavailable', sanitizeError(error));
          return [];
        }) : [],
      ]);
      const resolvedVector = vectorPromise ? await vectorPromise.catch(() => null) : null;
      const references = (!paradeRes.strongMatch && paradeRes.matches.length < 20)
        ? await db.searchReferenceIndex(reader, question, mode === 'semantic' ? resolvedVector : null, limit, scope)
        : [];
      response = paradeRes;
      // Preserve ParadeDB's fused hybrid ranking order; only append non-duplicate reference fallbacks at the end.
      const paradeSeen = new Set(paradeRes.matches.map(item => item.sourceId));
      const extraRefs = references.filter(item => !paradeSeen.has(item.sourceId));
      candidates = [...paradeRes.matches, ...extraRefs].slice(0, limit);
      documents = chapterHits.map(item => ({ ...item, relevanceScore: item.relevanceScore ?? 1, score: item.score ?? 1 }));
      distanceEvidence = null;
    } else if (mode === 'distance') {
      const chapter = ['all', 'series'].includes(type) && sort === 'relevance' ? parseChapterReference(question) : null;
      const [retrieval, references, lexicalDocuments, evidence, chapterHits] = await Promise.all([
        db.withDistancePool(reader, pool => distance.searchDistanceCorpus(pool, { query: question, limit, sourceType: scope, includeHighlights: false }), { keepWarm: true }),
        db.searchReferenceIndex(reader, question, null, limit, scope),
        sort === 'relevance' ? db.withDistancePool(reader, pool => searchWebsiteDocuments(pool, {
          question, sourceType: scope, languages: [...allowedLanguages],
          useEnglishVector: status.corpus?.retrievalSchemaVersion === RETRIEVAL_SCHEMA_VERSION,
        }), { keepWarm: true }).catch(error => {
          console.warn('Website document search unavailable', sanitizeError(error));
          return [];
        }) : [],
        sort === 'relevance' && canUseVectorDistance(question)
          ? searchSemanticEvidence(question, scope, status.corpus, limit, { includeDistances: true, languages: allowedLanguages }).catch(error => {
            console.warn('Website distance evidence unavailable', sanitizeError(error));
            return null;
          }) : null,
        chapter ? db.withDistancePool(reader, pool => searchWebsiteChapterReference(pool, chapter, [...allowedLanguages]),
          { keepWarm: true }).catch(error => {
          console.warn('Website chapter lookup unavailable', sanitizeError(error));
          return [];
        }) : [],
      ]);
      response = retrieval;
      candidates = mixDistanceWebsiteResults(response.matches.filter(item => matchesSourceType(scope, item)), references, question, limit);
      documents = [...chapterHits, ...lexicalDocuments];
      distanceEvidence = evidence;
    } else {
      ({ response, candidates } = await searchSemanticEvidence(question, scope, status.corpus, limit, { languages: allowedLanguages }));
    }
  }
  const iastHits = await iastLookup;
  const additional = distanceEvidence ? [...distanceEvidence.candidates, ...distanceEvidence.vectors.answer, ...distanceEvidence.vectors.question] : [];
  const verifiedSources = new Map(iastHits.map(item => [item.sourceId, item.source]));
  const ids = [...new Set([...candidates, ...documents, ...additional].map(item => item.sourceId))]
    .filter(id => !verifiedSources.has(id));
  // Join on (source_table, origin) ONLY — NEVER on xmin-derived source_revision!
  // usp_live_documents already enforces published/unarchived/undeleted visibility and returns
  // the live canonical href, so slug renames or content edits NEVER blacklist live documents.
  const valid = ids.length ? (await db.withDistancePool(reader, pool => pool.query(`
    SELECT r.source_id, r.question, r.answer, r.metadata, l.href FROM semantic_qa.records r
    JOIN semantic_source.usp_live_documents l ON l.source_table=r.metadata->>'source_table'
      AND l.origin=r.metadata->>'original_record_id'
    WHERE r.source_id=ANY($1::text[])
  `, [ids]), { keepWarm: true })).rows : [];
  const sources = new Map();
  for (const source of [...verifiedSources.values(), ...valid]) {
    const metadata = source.metadata;
    const displayType = metadata.source_type === 'blog' ? 'discourse' : metadata.source_type;
    if (type !== 'all' && type !== displayType) continue;
    if (!matchesAllowedLanguage(metadata.language)) continue;
    const date = metadata.record_date?.slice(0, 10);
    if ((dateFrom && (!date || date < dateFrom)) || (dateTo && (!date || date > dateTo))) continue;
    sources.set(source.source_id, { source, displayType, date });
  }

  const eligible = item => sources.has(item.sourceId);
  const lexical = candidates.filter(eligible);
  const lexicalDocuments = documents.filter(eligible);
  const eligibleSemanticAccepted = distanceEvidence
    ? (distanceEvidence.response.acceptedMatch && eligible(distanceEvidence.response.acceptedMatch)
      ? distanceEvidence.response.acceptedMatch
      : findAcceptedMatch(distanceEvidence.response.matches.filter(eligible), 0.49, question))
    : null;
  const supportedDistance = Boolean(eligibleSemanticAccepted);
  const ranked = distanceEvidence ? rankWebsiteDistance({
    lexical, documents: lexicalDocuments, semantic: distanceEvidence.candidates.filter(eligible),
    vectors: { answer: distanceEvidence.vectors.answer.filter(eligible), question: distanceEvidence.vectors.question.filter(eligible) },
    strongMatch: supportedDistance, limit,
  }) : mergeWebsiteDocumentResults(lexical, lexicalDocuments, limit);
  const withIastEvidence = !directIastHits.length && iastHits.length
    ? mergeIastEvidence(ranked, iastHits.filter(eligible), limit,
      sort === 'relevance' && transliteration.coversQuery && (!response.paradeSearch || hasExplicitDiacritics))
    : ranked;
  const rawSnippetWords = normalizeSpiritual(question).split(/\s+/u).filter(word => word.length > 2 || /^\d+$/.test(word) || word === 'om');
  const filteredSnippetWords = rawSnippetWords.filter(word => !SERVER_SNIPPET_STOPWORDS.has(word));
  const snippetTerms = [...new Set(filteredSnippetWords.length ? filteredSnippetWords : rawSnippetWords)];
  const extractCenteredExcerpt = (text) => {
    if (!text) return '';
    if (text.length <= 320 || !snippetTerms.length) return text.slice(0, 520);
    const { snippetText } = extractMultiSentenceSnippet(text, snippetTerms, [], text);
    const picked = snippetText && snippetText.length >= 24 ? snippetText : text;
    return picked.length > 560 ? `${picked.slice(0, 557).trimEnd()}…` : picked;
  };
  const results = withIastEvidence.map((item, idx) => {
    const { source, displayType, date } = sources.get(item.sourceId);
    const metadata = source.metadata;
    const passage = item.passageOffset || item.matchedPassages?.[0];
    const literalStart = item.nativeLiteral ? source.answer.indexOf(item.nativeLiteral) : -1;
    let excerpt = item.matchingPassages?.[0] || null;
    if (!excerpt) {
      if (passage && source.answer.slice(passage.start, passage.end) === passage.text) {
        excerpt = item.passageOffset ? passage.text : extractCenteredExcerpt(passage.text);
      } else if (literalStart >= 0) {
        excerpt = source.answer.slice(Math.max(0, literalStart - 120), literalStart + 330);
      } else if (item.referenceOnly || item.documentLexical) {
        excerpt = extractCenteredExcerpt(source.answer) || source.answer.slice(0, 450);
      }
    }
    const rawScore = Number(item.relevanceScore ?? item.score ?? 0);
    const normalizedRank = supportedDistance
      ? Number((1 / (1 + idx * 0.08)).toFixed(4))
      : rawScore;
    const cleanHrefPath = String(source.href || '').split('?')[0];
    return { id: metadata.original_record_id, parentId: metadata.parent_id, sourceId: item.sourceId,
      title: source.question, href: source.href, slug: cleanHrefPath.split('/').at(-1) || '', type: displayType, excerpt,
      ...(item.highlightTerms && { highlightTerms: item.highlightTerms, matchingPassages: item.matchingPassages }),
      match_location: excerpt ? 'content' : 'title', date, rank: normalizedRank };
  });
  if (sort !== 'relevance') {
    results.sort((a, b) => {
      if (!a.date && !b.date) return 0;
      if (!a.date) return 1;
      if (!b.date) return -1;
      return a.date.localeCompare(b.date) * (sort === 'newest' ? -1 : 1);
    });
  }
  const isStrongParadeFallback = (item) => {
    if (!item) return false;
    const maxVec = Math.max(item.passageSimilarity || 0, item.discoverySimilarity || 0);
    if (mode === 'semantic' && item.ceLogit != null) {
      return item.ceLogit >= 2.15 || (item.ceLogit >= 0.50 && maxVec >= 0.63) || (item.ceLogit >= -0.05 && maxVec >= 0.75);
    }
    if (mode === 'semantic' && maxVec >= 0.62) return true;
    return (item.bm25DocScore || 0) > 6 || (item.bm25PassageScore || 0) > 6;
  };
  const eligiblePrimaryAccepted = response.acceptedMatch && eligible(response.acceptedMatch)
    ? response.acceptedMatch
    : (Array.isArray(response.matches)
      ? (response.paradeSearch
        ? (response.strongMatch ? response.matches.find(item => eligible(item) && isStrongParadeFallback(item)) || null : null)
        : (mode === 'semantic' ? findAcceptedMatch(response.matches.filter(eligible), 0.49, question) : null))
      : null);
  const acceptedId = eligiblePrimaryAccepted?.sourceId || eligibleSemanticAccepted?.sourceId || null;
  return { ready: true, results: results.slice(0, limit), rankingProfile: supportedDistance ? 'distance-hybrid' : response.rankingProfile,
    strongMatch: Boolean(acceptedId && results.some(item => item.sourceId === acceptedId && item.excerpt)) };
}

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  const supplied = Buffer.from(req.get('authorization') || '');
  const expected = Buffer.concat([Buffer.from('Bearer '), token]);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.sendStatus(401);
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '32kb' }));
app.get('/status', async (_req, res) => {
  try {
    const status = await db.getSearchIndexStatus(reader);
    const previous = job || (await mutablePool.query('SELECT latest_job FROM semantic_source.website_index_status')).rows[0]?.latest_job;
    res.json({ job: previous || null, records: status?.recordCount || 0, revision: status?.corpus?.lastSyncedAt || null,
      embedLane: embedLane.stats(), scheduler: scheduler?.status() || null });
  } catch (error) {
    console.error(sanitizeError(error));
    res.sendStatus(503);
  }
});
app.post('/operation', (req, res) => {
  const { action, auto = false, reason = 'manual' } = req.body || {};
  if (!['sync', 'rebuild', 'verify'].includes(action)) return res.sendStatus(400);
  if (action === 'sync' && auto && scheduler) {
    const outcome = scheduler.scheduleAutoSync(String(reason || 'content-edit'));
    return res.status(202).json({ job, ...outcome, scheduler: scheduler.status() });
  }
  if (operationRunning) return res.sendStatus(409);
  void run(action);
  res.status(202).json({ job });
});
app.post('/embed', embedLane.handler);
app.post('/search', async (req, res) => {
  const input = searchRequest.safeParse(req.body);
  if (!input.success) return res.sendStatus(400);
  const isSemantic = input.data.mode === 'semantic';
  if (isSemantic) {
    if (activeSemanticSearches >= 3) return res.status(429).json({ error: 'The search service is busy' });
    activeSemanticSearches++;
  } else {
    if (activeDistanceSearches >= 8) return res.status(429).json({ error: 'The search service is busy' });
    activeDistanceSearches++;
  }
  try { res.json(await search(input.data)); }
  catch (error) { console.error(sanitizeError(error)); res.status(503).json({ error: 'Search temporarily unavailable' }); }
  finally {
    if (isSemantic) activeSemanticSearches--;
    else activeDistanceSearches--;
  }
});

async function start() {
  await mutablePool.query(`CREATE TABLE IF NOT EXISTS semantic_source.website_index_status (
    singleton boolean PRIMARY KEY CHECK (singleton), latest_job jsonb NOT NULL
  )`);
  await mutablePool.query(`CREATE OR REPLACE VIEW semantic_source.usp_live_documents AS ${catalog}`);
  await mutablePool.query('GRANT SELECT ON semantic_source.usp_live_documents TO usp_search_reader');
  // Automatically upgrade ParadeDB BM25 index to include unified cross-field full_text on startup if needed
  void (async () => {
    try {
      const caps = await getParadeCapabilities(mutablePool, { forceRefresh: true });
      const { rows: [tbl] } = await mutablePool.query("SELECT to_regclass('semantic_qa.records') AS recs");
      if (tbl?.recs && (!caps.available || !caps.hasFullText)) {
        const upgradeClient = await mutablePool.connect();
        try {
          const result = await ensureParadeSearchIndexes(upgradeClient);
          if (result?.enabled) {
            invalidateParadeCache(mutablePool);
            await db.withDistancePool(reader, pool => invalidateParadeCache(pool), { keepWarm: true }).catch(() => {});
            console.log('ParadeDB cross-field full_text BM25 index verified/upgraded on startup');
          }
        } finally {
          upgradeClient.release();
        }
      }
    } catch (err) {
      console.warn('Startup ParadeDB full_text index check deferred:', sanitizeError(err));
    }
  })();
  scheduler = createSyncScheduler({
    isRunning: () => operationRunning,
    startSync: () => run('sync'),
  });
  scheduler.start();
  app.listen(Number(process.env.PORT || 8790), '0.0.0.0', () => {
    console.log('USP search is listening on the private container network');
    void ollama.embedTexts({
      baseUrl: ollamaBaseUrl, model, keepAlive: -1, timeoutMs: 120000, maxAttempts: 1, texts: ['warmup'],
    }).then(() => console.log(`Ollama model ${model} warmed in RAM (keepAlive=-1)`))
      .catch(error => console.warn('Ollama startup warmup deferred:', sanitizeError(error)));
    void preloadCrossEncoderReranker()
      .then(rr => rr && console.log(`Cross-encoder ${rr.modelName} warmed in RAM (threads=${rr.threads})`))
      .catch(error => console.warn('Cross-encoder startup preload deferred:', sanitizeError(error)));
    void db.getSearchIndexStatus(reader).then(status => status.recordCount && Promise.all([
      db.withDistancePool(reader, pool => hasParadeSearch(pool), { keepWarm: true }),
      db.withDistancePool(reader, pool => loadSupportData(pool), { keepWarm: true }),
      db.withDistancePool(reader, pool => distance.prepare(pool), { keepWarm: true }),
      getIastVocabulary(indexRevision(status.corpus)),
    ])).catch(console.error);
  });
}

start().catch(error => { console.error(sanitizeError(error)); process.exitCode = 1; void mutablePool.end(); });
