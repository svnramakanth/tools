'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  foldText,
  tokenizeQuery,
  lightStem,
  indicSkeleton,
  normalizeNumberPhrases,
  buildSmartShingles,
  buildContentBigrams,
  zNormalize,
  hasParadeSearch,
  invalidateParadeCache,
  fuseParadeChannels,
  resolveEffectiveLanguages,
  resolveQueryEmbeddingCached,
  searchParadeHybrid,
} = require('../src/paradeSearch');
const {
  BertWordPieceTokenizer,
  hasIndicScript,
  sigmoidScaled,
  loadCrossEncoderReranker,
} = require('../src/crossEncoderReranker');

test('foldText folds IAST diacritics and strips English possessives', () => {
  assert.equal(foldText("Śrī Datta Swāmī's Ātmā"), 'sri datta swami atma');
  assert.equal(foldText('Bhagavad Gītā & Mokṣa'), 'bhagavad gita & moksa');
});

test('tokenizeQuery and buildContentBigrams extract clean content bigrams while preserving multilingual tokens', () => {
  const tokens = tokenizeQuery('Animals and birds are like handicapped children for whom God takes utmost care');
  assert.ok(tokens.includes('animals'));
  assert.ok(tokens.includes('handicapped'));
  const bigrams = buildContentBigrams(tokens);
  assert.ok(bigrams.includes('handicapped children'));
  assert.ok(bigrams.includes('utmost care'));
  assert.ok(!bigrams.some((b) => b.split(' ').includes('are')));

  const telugu = tokenizeQuery('దత్త స్వామి భక్తి');
  assert.deepEqual(telugu, ['దత్త', 'స్వామి', 'భక్తి']);
});

test('zNormalize highlights sharp statistical outliers cleanly', () => {
  const list = [
    { source_id: 'a', sc: 42 },
    { source_id: 'b', sc: 14 },
    { source_id: 'c', sc: 12 },
    { source_id: 'd', sc: 10 },
    { source_id: 'e', sc: 9 },
  ];
  const norm = zNormalize(list, 'sc');
  assert.ok(norm.get('a').z > 1.5);
  assert.equal(norm.get('a').mm, 1);
  assert.equal(norm.get('e').mm, 0);
});

test('fuseParadeChannels lifts sharp passage BM25 outliers while preserving semantic consensus', () => {
  const channels = {
    title: [
      { source_id: 'doc-title', sc: 25 },
      { source_id: 'doc-other', sc: 22 },
      { source_id: 'doc-third', sc: 20 },
    ],
    body: [
      { source_id: 'doc-passage-winner', sc: 38 },
      { source_id: 'doc-title', sc: 14 },
      { source_id: 'doc-other', sc: 13 },
    ],
    passBm25: [
      { source_id: 'doc-passage-winner', passage_index: 2, sc: 44 },
      { source_id: 'doc-title', passage_index: 0, sc: 15 },
      { source_id: 'doc-other', passage_index: 1, sc: 14 },
    ],
    pVec: [
      { source_id: 'doc-title', passage_index: 0, sim: 0.66 },
      { source_id: 'doc-passage-winner', passage_index: 2, sim: 0.64 },
      { source_id: 'doc-other', passage_index: 1, sim: 0.58 },
    ],
    dVec: [
      { source_id: 'doc-title', sim: 0.70 },
      { source_id: 'doc-other', sim: 0.60 },
    ],
  };

  const { fused: semFused, lexSharpness } = fuseParadeChannels(channels, { mode: 'semantic', useVector: true });
  assert.ok(lexSharpness > 0.3, `expected high lexical sharpness, got ${lexSharpness}`);
  // Semantic mode is meaning-first: doc-title leads on both passage (0.66) and discovery (0.70) vectors,
  // while Distance mode lifts the sharp BM25 passage outlier (doc-passage-winner).
  assert.equal(semFused[0].sourceId, 'doc-title');
  const { fused: distFused } = fuseParadeChannels(channels, { mode: 'distance', useVector: true });
  assert.equal(distFused[0].sourceId, 'doc-passage-winner');
  assert.equal(distFused[0].passageIndex, 2);

  // Pure BM25 mode without vectors works cleanly
  const bm25Only = fuseParadeChannels(channels, { mode: 'distance', useVector: false });
  assert.equal(bm25Only.fused[0].sourceId, 'doc-passage-winner');
  assert.equal(bm25Only.fused[0].passageSim, 0);
});

test('hasParadeSearch detects pg_search + indexes cleanly and caches per pool', async () => {
  let calls = 0;
  const fakePool = {
    async query() {
      calls += 1;
      return { rows: [{ has_ext: true, has_rec_idx: true, has_pass_idx: true }] };
    },
  };
  assert.equal(await hasParadeSearch(fakePool), true);
  assert.equal(await hasParadeSearch(fakePool), true);
  assert.equal(calls, 1);

  invalidateParadeCache(fakePool);
  assert.equal(await hasParadeSearch(fakePool), true);
  assert.equal(calls, 2);

  const failingPool = {
    async query() { throw new Error('pg_search missing'); },
  };
  assert.equal(await hasParadeSearch(failingPool), false);
});

test('searchParadeHybrid returns verbatim passage offsets and handles empty queries gracefully', async () => {
  const answer = 'God protects all animals and birds with utmost care just like handicapped children.';
  const mockPool = {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('SET LOCAL')) return { rows: [] };
          if (sql.includes('semantic_qa.passages p')) {
            return { rows: [{ source_id: 'qa:1', passage_index: 0, sim: 0.84 }] };
          }
          if (sql.includes('semantic_qa.discovery_passages')) {
            return { rows: [{ source_id: 'qa:1', sim: 0.76 }] };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
    async query(sql) {
      if (sql.includes('ts_stat')) return { rows: [{ word: 'animals' }, { word: 'birds' }, { word: 'god' }] };
      if (sql.includes('search_synonyms') || sql.includes('search_concept_graph')) return { rows: [] };
      if (sql.includes('pdb.score(r)')) return { rows: [{ source_id: 'qa:1', sc: 28.5 }] };
      if (sql.includes('pdb.score(p)')) return { rows: [{ source_id: 'qa:1', passage_index: 0, sc: 32.1 }] };
      if (sql.includes('FROM semantic_qa.records r')) {
        return {
          rows: [{
            source_id: 'qa:1',
            source_group: 'qa:1',
            source_order: null,
            question: 'Why Do Human Beings Lose Sensitivity?',
            answer,
            metadata: { source_type: 'qa', language: 'ENG', published_on_website: true },
            parent_title: '',
          }],
        };
      }
      if (sql.includes('FROM semantic_qa.passages')) {
        return {
          rows: [{
            source_id: 'qa:1',
            passage_index: 0,
            answer_unit_id: 'u1',
            passage_text: answer,
            start_offset: 0,
            end_offset: answer.length,
            citation_start_offset: 0,
            citation_end_offset: answer.length,
            citation_text: answer,
            author: 'Swami',
            unit_kind: 'swami_reply',
            associated_question: 'Why Do Human Beings Lose Sensitivity?',
            context_complete: true,
            story_complete: true,
          }],
        };
      }
      return { rows: [] };
    },
  };

  const empty = await searchParadeHybrid(mockPool, { question: '   ', mode: 'distance' });
  assert.equal(empty.matches.length, 0);

  const res = await searchParadeHybrid(mockPool, {
    question: 'animals and birds handicapped children God utmost care',
    mode: 'semantic',
    vector: [0.1, 0.2, 0.3],
    limit: 5,
  });
  assert.equal(res.paradeSearch, true);
  assert.equal(res.rankingProfile, 'paradedb-semantic-hybrid');
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].sourceId, 'qa:1');
  assert.equal(
    answer.slice(res.matches[0].passageOffset.start, res.matches[0].passageOffset.end),
    res.matches[0].passageOffset.text,
  );
});

test('fuseParadeChannels protects high-confidence semantic matches from ungrounded lexical collisions and boosts exact title containment', () => {
  const channels = {
    title: [{ source_id: 'off-topic', sc: 39 }, { source_id: 'true-sem', sc: 23 }],
    body: [{ source_id: 'off-topic', sc: 42 }, { source_id: 'true-sem', sc: 24 }],
    passBm25: [{ source_id: 'off-topic', passage_index: 0, sc: 46 }, { source_id: 'true-sem', passage_index: 0, sc: 27 }],
    pVec: [{ source_id: 'true-sem', passage_index: 0, sim: 0.72 }, { source_id: 'other', passage_index: 0, sim: 0.60 }],
    dVec: [{ source_id: 'true-sem', sim: 0.84 }, { source_id: 'other', sim: 0.65 }],
  };
  const { fused } = fuseParadeChannels(channels, { mode: 'semantic', useVector: true, queryTermCount: 7 });
  assert.equal(fused[0].sourceId, 'true-sem');

  const titleChannels = {
    title: [
      { source_id: 'intro-books', sc: 32 },
      { source_id: 'book-spir', sc: 28 },
      { source_id: 'other-1', sc: 12 },
      { source_id: 'other-2', sc: 10 },
    ],
    body: [
      { source_id: 'intro-books', sc: 30 },
      { source_id: 'book-spir', sc: 25 },
      { source_id: 'other-1', sc: 10 },
      { source_id: 'other-2', sc: 9 },
    ],
    passBm25: [
      { source_id: 'intro-books', passage_index: 0, sc: 30 },
      { source_id: 'book-spir', passage_index: 0, sc: 24 },
      { source_id: 'other-1', passage_index: 0, sc: 10 },
      { source_id: 'other-2', passage_index: 0, sc: 9 },
    ],
    pVec: [{ source_id: 'intro-books', passage_index: 0, sim: 0.66 }, { source_id: 'other-1', passage_index: 0, sim: 0.50 }],
    dVec: [{ source_id: 'intro-books', sim: 0.70 }, { source_id: 'other-1', sim: 0.50 }],
  };
  const recordTitles = new Map([
    ['intro-books', 'An Introduction to the Books of Shri Datta Swami'],
    ['book-spir', 'Book of Spirituality'],
  ]);
  const titleFused = fuseParadeChannels(titleChannels, {
    mode: 'distance',
    useVector: true,
    queryTermCount: 4,
    foldedQuery: 'book of spirituality by datta swami',
    recordTitles,
  });
  const titleFusedNoBonus = fuseParadeChannels(titleChannels, {
    mode: 'distance',
    useVector: true,
    queryTermCount: 4,
    foldedQuery: 'book of spirituality by datta swami',
  });
  const withBonusScore = titleFused.fused.find((r) => r.sourceId === 'book-spir').fusedScore;
  const withoutBonusScore = titleFusedNoBonus.fused.find((r) => r.sourceId === 'book-spir').fusedScore;
  assert.ok(withBonusScore - withoutBonusScore >= 2.0, 'expected strong exact title containment boost');
  // In pure BM25 mode, exact title containment directly wins #1
  const bm25Title = fuseParadeChannels(titleChannels, {
    mode: 'distance',
    useVector: false,
    queryTermCount: 4,
    foldedQuery: 'book of spirituality by datta swami',
    recordTitles,
  });
  assert.equal(bm25Title.fused[0].sourceId, 'book-spir');
});

test('resolveQueryEmbeddingCached caches query vectors by key', async () => {
  let calls = 0;
  const key = `test-key-${Date.now()}`;
  const v1 = await resolveQueryEmbeddingCached(key, async () => { calls += 1; return [0.1, 0.2, 0.3]; });
  const v2 = await resolveQueryEmbeddingCached(key, async () => { calls += 1; return [0.9, 0.9, 0.9]; });
  assert.deepEqual(v1, [0.1, 0.2, 0.3]);
  assert.deepEqual(v2, [0.1, 0.2, 0.3]);
  assert.equal(calls, 1);
});

test('resolveEffectiveLanguages defaults to ENG and honors explicit overrides and all', () => {
  assert.deepEqual(resolveEffectiveLanguages([]), ['ENG']);
  assert.deepEqual(resolveEffectiveLanguages(undefined), ['ENG']);
  assert.deepEqual(resolveEffectiveLanguages(['tel']), ['TEL']);
  assert.deepEqual(resolveEffectiveLanguages(['ENG', 'MAM']), ['ENG', 'MAM']);
  assert.deepEqual(resolveEffectiveLanguages(['all']), []);
  assert.deepEqual(resolveEffectiveLanguages(['*']), []);
  assert.deepEqual(resolveEffectiveLanguages([], { defaultEnglish: false }), []);
  // Auto-detects native script when no explicit language override is passed
  assert.deepEqual(resolveEffectiveLanguages([], { query: 'సాధన అనగా నేమి?' }), ['TEL']);
  assert.deepEqual(resolveEffectiveLanguages([], { query: 'സ്വാമി ആരാണു്?' }), ['MAM']);
  assert.deepEqual(resolveEffectiveLanguages(['ENG'], { query: 'సాధన అనగా నేమి?' }), ['ENG']);
});

test('linguistic helpers normalize Indic transliterations, number words, ZWNJ, and English stems without hardcoding', () => {
  assert.equal(foldText('శ్రీకూర్మావతారాష్టకమ్\u200C'), 'శ్రీకూర్మావతారాష్టకమ్');
  assert.equal(indicSkeleton('maayaa'), indicSkeleton('maya'));
  assert.equal(indicSkeleton('moola'), indicSkeleton('mula'));
  assert.equal(indicSkeleton('bhasmaasura'), indicSkeleton('bhasmasura'));
  assert.equal(indicSkeleton('kshiyate'), indicSkeleton('ksiyate'));
  assert.equal(indicSkeleton('kshiyate'), indicSkeleton('ksheeyate'));
  assert.equal(indicSkeleton('nabhuktam'), indicSkeleton('naabhuktam'));
  assert.equal(lightStem('rigidity'), lightStem('rigid'));
  assert.equal(lightStem('differences'), lightStem('difference'));
  assert.deepEqual(normalizeNumberPhrases('twenty-four gurus of Dattatreya'), ['24']);
  const { bigrams, trigrams } = buildSmartShingles(['why', 'did', 'lord', 'datta', 'teach', 'two', 'in', 'one', 'system']);
  assert.ok(!bigrams.includes('why did'));
  assert.ok(trigrams.includes('two in one'));
});

test('crossEncoderReranker scores relevant spiritual passages far above off-topic adversarial passages', async () => {
  assert.equal(hasIndicScript('సాధన అనగా నేమి?'), true);
  assert.equal(hasIndicScript('Who is Datta Swami?'), false);
  assert.ok(sigmoidScaled(6, 3) > 0.85);
  assert.ok(sigmoidScaled(-6, 3) < 0.15);

  const tok = new BertWordPieceTokenizer({ '[PAD]': 0, '[UNK]': 100, '[CLS]': 101, '[SEP]': 102, god: 200, '##s': 201, love: 202 });
  const encoded = tok.encodePair('Gods', 'love', 16);
  assert.deepEqual(encoded.inputIds, [101, 200, 201, 102, 202, 102]);
  assert.deepEqual(encoded.tokenTypeIds, [0, 0, 0, 0, 1, 1]);

  const rr = await loadCrossEncoderReranker();
  if (rr) {
    const [pos, neg] = await rr.scorePairs(
      'Who is Datta Swami?',
      [
        'About Shri Datta Swami in Detail\nHis Holiness Shri Datta Swami is a complete incarnation of the Lord.',
        'How to tune an electric guitar string to standard pitch.',
      ],
    );
    assert.ok(pos > 3.0, `expected high positive logit, got ${pos}`);
    assert.ok(neg < -3.0, `expected strongly negative logit, got ${neg}`);
  }
});
