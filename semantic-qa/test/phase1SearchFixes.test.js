const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/core');
const corpus = require('../src/corpusStructure');
const database = require('../src/database');
const dist = require('../src/distanceSearch');
const engPassages = require('../src/distanceEnglishPassages');
const { createDistanceSearchService } = require('../src/distanceSearchService');
const { documentQuery, searchWebsiteDocuments } = require('../website/documentSearch');

const USER_QUERY = 'animals and birds are like handicapped children for whom God takes utmost care';
const TARGET_TITLE = 'Why Do Human Beings Lose Sensitivity to Nature and Awareness?';
const TARGET_ANSWER =
  'God gives good health to poor people because of their limited diet and exposure to all extreme climates due to lack of proper shelter and proper clothes. ' +
  'On the other hand, the rich people suffer with ‘n’ number of problems of health due to their rich food and protection from environment. ' +
  'The mother takes care of small babies with utmost awareness whereas she shows less care about her grown-up children. ' +
  'Similarly, the human beings, bestowed with tremendous intelligence and logical analysis are the grown-up children of God. ' +
  'The animals and birds are small babies of God, which are having least intelligence and hence, are helped by God with utmost care and hence, are blessed with certain extra powers that are helpful in danger. ' +
  'The human beings are egoistic like the grown-up children and hence, often fail due to their negligence to God.';

const DISTRACTOR_TITLE = 'Why are some animals and birds chosen as vehicles of Gods and Goddesses?';
const DISTRACTOR_ANSWER =
  'The vehicles of various deities chosen were great devotees existing in those forms by their miraculous powers. ' +
  'They are only birds and animals for our looks. They are actually high devotees willing to become the vehicles of God in various forms.';

test('Phase 1: declarative paraphrase activates grounded English passage search without requiring "?" or interrogatives', async () => {
  const records = [
    {
      answer_unit_id: 'target:1', content_hash: 'h1', record_hash: 'r1', document_length: 917,
      passage_terms: "'anim':20 'bird':22 'babi':25 'god':27 'utmost':34 'care':35 'children':14 'distsentenceboundaryx':40",
    },
    ...Array.from({ length: 8 }, (_, i) => ({
      answer_unit_id: `other:${i}`, content_hash: `ho${i}`, record_hash: `ro${i}`, document_length: 200,
      passage_terms: `'unrel${i}':1 'god':2`,
    })),
  ];
  const pool = {
    async query(sql) {
      if (sql.includes('AS passage_terms')) return { rows: records };
      if (sql.includes('WITH ORDINALITY')) {
        return { rows: [{ vector: "'anim':1 'bird':3 'like':5 'handicap':6 'children':7 'god':10 'take':11 'utmost':12 'care':13" }] };
      }
      return { rows: [] };
    },
  };
  const prepared = await engPassages.prepareEnglishPassageSearch(pool, USER_QUERY, USER_QUERY, { grounded: true });
  assert.ok(prepared, 'Declarative memory paraphrase must activate grounded English passage retrieval');
  assert.equal(prepared.grounded, true);
});

test('Phase 1: distance scoreDiscourse ranks body-matching Q&A ahead of superficial 2-word title distractor', () => {
  const { normalizedQuery } = dist.normalizeSearchQuery(USER_QUERY);
  const qWords = normalizedQuery.split(' ').filter(Boolean);
  const contentWords = ['animals', 'birds', 'like', 'handicapped', 'children', 'god', 'takes', 'utmost', 'care'];
  const idfMap = {
    animals: 2.5, and: 0.05, birds: 3.2, are: 0.05, like: 0.9, handicapped: 6.5,
    children: 2.6, for: 0.05, whom: 0.05, god: 0.5, takes: 1.9, utmost: 4.1, care: 2.2,
  };
  const subjects = ['utmost', 'birds', 'children', 'animals', 'care', 'god', 'handicapped', 'takes', 'like'];
  const weightedPhrases = [
    { text: 'animals and birds', tokens: ['animals', 'and', 'birds'], weight: 800, hasPrimarySubject: false, hasTopicEntity: true, hasRareEntity: true },
    { text: 'utmost care', tokens: ['utmost', 'care'], weight: 1200, hasPrimarySubject: true, hasTopicEntity: true, hasRareEntity: true },
  ];

  const target = dist.scoreDiscourse({
    source_id: 'qa:target',
    question: TARGET_TITLE,
    answer: TARGET_ANSWER,
    metadata: { source_type: 'qa', answer_unit_count: 1 },
    matched_answer_unit_id: 'qa:target:answer:1',
    matched_answer_unit_text: TARGET_ANSWER,
    matched_answer_unit_start: 0,
    matched_discovery_text: TARGET_TITLE,
  }, normalizedQuery, qWords, contentWords, weightedPhrases, idfMap, subjects, []);

  const distractor = dist.scoreDiscourse({
    source_id: 'qa:distractor',
    question: DISTRACTOR_TITLE,
    answer: DISTRACTOR_ANSWER,
    metadata: { source_type: 'qa', answer_unit_count: 1 },
    matched_answer_unit_id: 'qa:distractor:answer:1',
    matched_answer_unit_text: DISTRACTOR_ANSWER,
    matched_answer_unit_start: 0,
    matched_discovery_text: DISTRACTOR_TITLE,
  }, normalizedQuery, qWords, contentWords, weightedPhrases, idfMap, subjects, []);

  assert.ok(target.minimalSpanScore > 0, 'Minimal covering span must run on declarative general queries with partial coverage');
  assert.ok(target.totalScore > distractor.totalScore,
    `Expected body match (${target.totalScore}) to outrank superficial 2-word title match (${distractor.totalScore})`);
});

test('Phase 2: semantic buildLexicalQuery and buildEnglishLexicalQuery use quorum pairs cleanly without hardcoded plural tables', () => {
  const simpleTsquery = core.buildLexicalQuery(USER_QUERY, { expandSpiritual: true });
  assert.ok(simpleTsquery.includes('|'), 'Multi-word simple query must use quorum OR-of-pairs rather than all-AND');
  assert.ok(simpleTsquery.includes("'utmost'") && simpleTsquery.includes("'care'"), 'Must preserve high-signal terms');

  const englishTsquery = core.buildEnglishLexicalQuery(USER_QUERY);
  assert.ok(englishTsquery.includes('|'), 'Multi-word English query must use quorum OR-of-pairs for Postgres English FTS');
  assert.ok(englishTsquery.includes("'animals'") && englishTsquery.includes("'birds'"));
  assert.ok(englishTsquery.includes("'utmost'") && englishTsquery.includes("'care'"));
});

test('Phase 1: spiritual metaphor verbs are not slashed by CRITICAL_ACTION_VERBS', () => {
  const query = 'How can a devotee clean the mind and build devotion?';
  const matches = core.rerankPassageMatches([
    {
      sourceId: 'qa:purify',
      question: 'Purifying the mind',
      passageIndex: 0,
      passageText: 'Satsanga purifies the mind and develops steady devotion toward God.',
      passageStart: 0,
      passageEnd: 67,
      similarity: 0.72,
      lexicalScore: 0.25,
      metadata: {},
    },
  ], query, 5, 0.49);
  assert.equal(matches[0].rankingSignals.decisionActionMissing, false);
  assert.ok(matches[0].relevanceScore >= 0.65, `Expected unpenalized relevance >= 0.65, got ${matches[0].relevanceScore}`);
  assert.equal(core.buildSearchResponse(matches, 0.49, query).strongMatch, true);
});

test('Phase 1: snippet extraction centers on matching animals/birds/utmost care sentences instead of poor-vs-rich opening', () => {
  const { snippetText } = dist.extractMultiSentenceSnippet(
    TARGET_ANSWER,
    ['animals', 'birds', 'children', 'god', 'utmost', 'care'],
    [],
    TARGET_ANSWER,
  );
  assert.ok(snippetText.includes('animals and birds are small babies of God'),
    `Expected centered snippet to include animals/birds teaching, got: ${snippetText}`);
  assert.ok(snippetText.includes('utmost care'));
});

test('Phase 2: website documentSearch uses indexed search_vector_en on answer-unit-v9 without ad-hoc word filters', async () => {
  const parsed = documentQuery(USER_QUERY);
  assert.ok(parsed);
  assert.ok(parsed.terms.includes('animals') && parsed.terms.includes('utmost') && parsed.terms.includes('care'));

  let executedSql = '';
  const pool = {
    async query(stmt) {
      executedSql = stmt.text;
      return { rows: [{ sourceId: 'qa:target', exactTitle: false, score: 3.1 }] };
    },
  };
  await searchWebsiteDocuments(pool, { question: USER_QUERY, sourceType: 'all', languages: ['eng'], useEnglishVector: true });
  assert.match(executedSql, /r\.search_vector_en @@ q\.focused_en_words/);
  assert.match(executedSql, /r\.search_vector_en AS english_vector/);
});

test('Phase 2: overlapping sentence retrieval windows preserve exact verbatim offsets and full paragraph citations', () => {
  const parsed = corpus.parseRecordAnswerUnits({
    sourceId: 'qa:target',
    question: TARGET_TITLE,
    answer: TARGET_ANSWER,
    metadata: { source_type: 'qa', question_context: 'Padanamaskaram Swamy! Why do humans lose sensitivity to nature?' },
  });
  assert.equal(parsed.units.length, 1);
  // Title is no longer duplicated onto question_context
  assert.equal(parsed.units[0].associatedQuestion, 'Padanamaskaram Swamy! Why do humans lose sensitivity to nature?');

  const passages = corpus.buildAnswerPassages(TARGET_ANSWER, parsed.units);
  assert.ok(passages.length >= 2, `Expected multi-sentence long answer (${TARGET_ANSWER.length} chars) to split into overlapping windows, got ${passages.length}`);
  for (const p of passages) {
    assert.equal(TARGET_ANSWER.slice(p.start, p.end), p.text, 'Passage offsets must be strictly verbatim');
    assert.equal(TARGET_ANSWER.slice(p.citationStart, p.citationEnd), p.citationText, 'Citation offsets must be strictly verbatim');
    assert.equal(p.citationText, TARGET_ANSWER, 'Full paragraph citation must remain intact');
    assert.ok(p.text.length <= corpus.RETRIEVAL_WINDOW_MAX, `Window length ${p.text.length} exceeds ${corpus.RETRIEVAL_WINDOW_MAX}`);
  }
  // Adjacent windows overlap by at least one shared sentence
  assert.ok(passages[1].start < passages[0].end, 'Adjacent retrieval windows must overlap so boundary thoughts are never split');
});

test('Phase 2: cleanDiscoveryEmbeddingText strips devotee greetings and storyCompleteness stops falsely rejecting prose', () => {
  assert.equal(
    corpus.cleanDiscoveryEmbeddingText('[By Smt. Sudha Rani] Padanamaskaram Swamy! Why do humans lose awareness?'),
    'Why do humans lose awareness?',
  );
  assert.equal(corpus.storyCompleteness('Once you surrender to God, fear disappears completely.'), true);
  assert.equal(corpus.storyCompleteness('A person who develops devotion reaches peace.'), true);
  assert.equal(corpus.storyCompleteness('Once a man went to a village.'), false);
});

test('Phase 2: searchPassages uses dual simple + english FTS on answer-unit-v9 while staying compatible with answer-unit-v8', async () => {
  const captured = [];
  const makeClient = () => ({
    async query(sql, params = []) {
      captured.push({ sql, params });
      if (sql.includes('SELECT extversion')) return { rows: [{ extversion: '0.8.0' }] };
      if (sql.includes('to_regclass')) return { rows: [{ exists: true }] };
      return { rows: [] };
    },
  });

  await database.searchPassages(makeClient(), { retrievalSchemaVersion: 'answer-unit-v9' }, [0.1, 0.9], "'animals' & 'birds'", 30, USER_QUERY);
  const v9PassageSql = captured.find((c) => c.sql.includes('dense_raw AS MATERIALIZED'));
  assert.ok(v9PassageSql, 'Expected v9 passage query');
  assert.match(v9PassageSql.sql, /p\.search_vector_en @@ q\.terms_en/);
  assert.equal(v9PassageSql.params.length, 7);

  captured.length = 0;
  await database.searchPassages(makeClient(), { retrievalSchemaVersion: 'answer-unit-v8' }, [0.1, 0.9], "'animals' & 'birds'", 30, USER_QUERY);
  const v8PassageSql = captured.find((c) => c.sql.includes('dense_raw AS MATERIALIZED'));
  assert.ok(v8PassageSql, 'Expected v8 passage query');
  assert.doesNotMatch(v8PassageSql.sql, /search_vector_en/);
  assert.equal(v8PassageSql.params.length, 6);
});

test('Phase 2: spiritualEquivalents preserves primary cluster mappings and factored quorum avoids tsquery blowup', () => {
  const spiritual = require('../src/spiritualEquivalents');
  assert.equal(spiritual.getCanonicalSpiritualTerm('devotion'), 'bhakti');
  assert.equal(spiritual.getCanonicalSpiritualTerm('sacrifice'), 'yajna');
  assert.equal(spiritual.getCanonicalSpiritualTerm('dathatreya'), 'datta');

  const longSpiritual = 'What is the definition of true love and devotion toward God without bargaining for benefits?';
  const tsquery = core.buildLexicalQuery(longSpiritual, { expandSpiritual: true });
  assert.ok(tsquery.length < 500, `Expected compact factored tsquery (<500 chars), got ${tsquery.length}`);
  assert.ok(tsquery.includes("'bhakti'"), 'devotion must expand to bhakti, not nivritti');
  assert.ok(!tsquery.includes('<->'), 'multi-term quorum query should avoid phrase operators inside synonym clusters');
});

test('Phase 2: semantic reranker prefers same-script Telugu/Malayalam answers over English translations while preserving cross-lingual fallback', () => {
  const teQuery = 'సాధన అనగా నేమి?';
  const matches = core.rerankPassageMatches([
    {
      sourceId: 'eng:1', question: 'What is Sadhana?', answer: 'Sadhana means spiritual practice.',
      passageIndex: 0, passageText: 'Sadhana means spiritual practice.', passageStart: 0, passageEnd: 33,
      similarity: 0.78, lexicalScore: 0, author: 'Swami', metadata: { language: 'ENG' },
    },
    {
      sourceId: 'tel:1', question: 'సాధన అనగా నేమి?', answer: 'సాధన అనగా ఆధ్యాత్మిక అభ్యాసము.',
      passageIndex: 0, passageText: 'సాధన అనగా ఆధ్యాత్మిక అభ్యాసము.', passageStart: 0, passageEnd: 31,
      similarity: 0.74, lexicalScore: 0, author: 'Swami', metadata: { language: 'TEL' },
    },
  ], teQuery, 5, 0.49);
  assert.equal(matches[0].sourceId, 'tel:1', 'Telugu query must prefer matching Telugu passage over near-tie English translation');

  const fallback = core.rerankPassageMatches([
    {
      sourceId: 'eng:1', question: 'What is Sadhana?', answer: 'Sadhana means spiritual practice.',
      passageIndex: 0, passageText: 'Sadhana means spiritual practice.', passageStart: 0, passageEnd: 33,
      similarity: 0.78, lexicalScore: 0, author: 'Swami', metadata: { language: 'ENG' },
    },
  ], teQuery, 5, 0.49);
  assert.equal(fallback[0].sourceId, 'eng:1', 'When no Telugu passage exists, English cross-lingual fallback still returns cleanly');
});

test('Phase 2: searchTextRecords uses search_vector_en on answer-unit-v9 while staying compatible with v8', async () => {
  const captured = [];
  const makeClient = () => ({
    async query(sql, params = []) {
      captured.push({ sql, params });
      if (sql.includes('to_regclass')) return { rows: [{ exists: true }] };
      return { rows: [] };
    },
  });
  await database.searchTextRecords(makeClient(), { retrievalSchemaVersion: 'answer-unit-v9' }, USER_QUERY, 20);
  const v9Sql = captured.find((c) => c.sql.includes('ranked.rrf_score'));
  assert.ok(v9Sql);
  assert.match(v9Sql.sql, /p\.search_vector_en @@ q\.terms_en/);
  assert.equal(v9Sql.params.length, 5);
});

test('Phase 4: Deep Search enforces bounded queue depth so concurrent requests cannot exhaust OCI RAM', () => {
  const { createDeepSummaryManager } = require('../src/deepSummaryManager');
  const manager = createDeepSummaryManager({
    requireThinking: () => new Promise(() => {}), // keep first job active without resolving
    planProbes: () => new Promise(() => {}),
    adjudicate: async () => [],
  });
  const sampleMatches = [{
    sourceId: 'qa:1', question: 'Devotion', relevanceScore: 0.8, similarity: 0.8,
    matchedPassages: [{ text: 'Devotion is love of God.', citationText: 'Devotion is love of God.', start: 0, end: 24, citationStart: 0, citationEnd: 24, answerUnitId: 'qa:1:answer:1', author: 'Swami', unitKind: 'swami_teaching', contextComplete: true, storyComplete: true }],
  }];
  const started = [];
  // 1 active + 10 queued = 11 accepted, 12th must reject with DEEP_SEARCH_QUEUE_FULL
  for (let i = 0; i < 11; i++) {
    started.push(manager.start({ question: `Q${i}`, model: 'qwen2.5:7b', baseUrl: 'http://127.0.0.1:11434', matches: sampleMatches }));
  }
  assert.throws(
    () => manager.start({ question: 'Overflow', model: 'qwen2.5:7b', baseUrl: 'http://127.0.0.1:11434', matches: sampleMatches }),
    (err) => err.code === 'DEEP_SEARCH_QUEUE_FULL',
  );
  for (const job of started) manager.cancel(job.id);
});

test('Phase 1: distanceSearchService awaits fast warmup instead of immediately downgrading to classic', async () => {
  let prepared = false;
  const queryFn = async () => ({ rows: [] });
  const pool = {
    connect() { return Promise.resolve({ query: queryFn, release() {} }); },
    query: queryFn,
  };
  const service = createDistanceSearchService({
    async search(_pool, request) {
      prepared = Boolean(request.corpusGroundedEnglish);
      return { matches: [] };
    },
  });
  const res = await service.searchDistanceCorpus(pool, { query: USER_QUERY, limit: 10 });
  assert.equal(prepared, true);
  assert.equal(res.rankingProfile, 'english');
});

test('Phase 2: calibrated abstention rejects low-similarity lexical noise and clinical/SI out-of-domain tasks while keeping exact titles #1', () => {
  const exactTitleMatches = core.rerankPassageMatches([
    {
      sourceId: 'qa:near', question: 'Is this creation real or unreal?', answer: 'The creation is relatively real.',
      passageIndex: 0, passageText: 'The creation is relatively real.', passageStart: 0, passageEnd: 32,
      similarity: 0.719, discoverySimilarity: 0.837, lexicalScore: 0.30, author: 'Swami',
    },
    {
      sourceId: 'qa:exact', question: 'Is this world real or unreal?', answer: 'The world is relatively real.',
      passageIndex: 0, passageText: 'The world is relatively real.', passageStart: 0, passageEnd: 29,
      similarity: 0.700, discoverySimilarity: 1.0, lexicalScore: 0.0, author: 'Swami',
    },
  ], 'Is this world real or unreal?', 5, 0.49);
  assert.equal(exactTitleMatches[0].sourceId, 'qa:exact', 'Exact title match must rank #1 over near-miss title with lexical boost');

  const weakPhysics = core.buildSearchResponse(core.rerankPassageMatches([
    {
      sourceId: 'qa:light', question: 'What Is the Difficulty in Explaining the Process of Creation?',
      answer: 'Light travels at great speed in the second stage of creation.',
      passageIndex: 0, passageText: 'Light travels at great speed in the second stage of creation.', passageStart: 0, passageEnd: 61,
      similarity: 0.434, lexicalScore: 0.017, author: 'Swami',
    },
  ], 'What is the speed of light in vacuum measured in meters per second?', 5, 0.49), 0.49, 'What is the speed of light in vacuum measured in meters per second?');
  assert.equal(weakPhysics.strongMatch, false);

  const operatingTheatre = core.buildSearchResponse(core.rerankPassageMatches([
    {
      sourceId: 'qa:lamp', question: 'Can Everyone Use an Electric Lamp Instead of an Oil Lamp Before an Idol?',
      answer: 'You may light an electric lamp instead of a clay oil lamp before an idol.',
      passageIndex: 0, passageText: 'You may light an electric lamp instead of a clay oil lamp before an idol.', passageStart: 0, passageEnd: 73,
      similarity: 0.553, discoverySimilarity: 0.627, lexicalScore: 0.48, author: 'Swami',
    },
  ], 'Can a clay oil lamp replace electric bulbs in an operating theatre?', 5, 0.49), 0.49, 'Can a clay oil lamp replace electric bulbs in an operating theatre?');
  assert.equal(operatingTheatre.strongMatch, false);

  const eligibleAccepted = core.findAcceptedMatch([
    { sourceId: 'qa:pub', similarity: 0.68, relevanceScore: 0.72, answer: 'Devotion leads to God.', matchedPassages: [{ text: 'Devotion leads to God.', start: 0, end: 22, author: 'Swami', contextComplete: true, storyComplete: true }], rankingSignals: { authorSupported: true, taskSupported: true, substantiveCoverage: 0.8, queryTokenCount: 3 } },
  ], 0.49, 'Approach to God and devotion');
  assert.equal(eligibleAccepted?.sourceId, 'qa:pub');
});

test('Phase 2: two-field late fusion recovers title/question matches on pure-answer v9 embeddings while blocking off-topic title bait', () => {
  const questionMatches = core.rerankPassageMatches([
    {
      sourceId: 'qa:distractor', question: 'How can the kindest God throw bad souls into birth?',
      answer: 'God decides the birth of souls based on past karma and anxiety.',
      passageIndex: 0, passageText: 'God decides the birth of souls based on past karma and anxiety.', passageStart: 0, passageEnd: 63,
      similarity: 0.54, discoverySimilarity: 0.45, lexicalScore: 0.1, author: 'Swami',
    },
    {
      sourceId: 'qa:target', question: 'What should I do about my anxiety to get a child?',
      answer: 'Leave the result to God and stay peaceful while doing your duty.',
      passageIndex: 0, passageText: 'Leave the result to God and stay peaceful while doing your duty.', passageStart: 0, passageEnd: 64,
      similarity: 0.44, discoverySimilarity: 0.90, lexicalScore: 0, author: 'Swami',
    },
  ], 'How should I deal with anxiety about having a child?', 5, 0.49);
  assert.equal(questionMatches[0].sourceId, 'qa:target', 'Strong discovery match (>=0.72) must recover pure-answer target');

  const offTopicBait = core.buildSearchResponse(core.rerankPassageMatches([
    {
      sourceId: 'qa:bait', question: 'How should I deal with anxiety about having a child?',
      answer: 'Triangles have three sides and angles summing to 180 degrees.',
      passageIndex: 0, passageText: 'Triangles have three sides and angles summing to 180 degrees.', passageStart: 0, passageEnd: 61,
      similarity: 0.18, discoverySimilarity: 0.99, lexicalScore: 0, author: 'Swami',
    },
  ], 'How should I deal with anxiety about having a child?', 5, 0.49), 0.49, 'How should I deal with anxiety about having a child?');
  assert.equal(offTopicBait.strongMatch, false, 'Off-topic answer (sim < 0.25) must never be certified by title alone');
});
