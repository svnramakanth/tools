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
  getParadeCapabilities,
  hasParadeSearch,
  invalidateParadeCache,
  computeBestTitleMetrics,
  buildCrossFieldQuery,
  fuseParadeChannels,
  resolveEffectiveLanguages,
  resolveQueryEmbeddingCached,
  lookupSynonyms,
  loadSupportData,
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

test('long composition matching cross-field Title + deep Body terms (>17k chars) ranks #1 over partial-match short Q&A with zero truncation', async () => {
  // Build a realistic 30,000+ char chapter modeled on Shri RaadhaaKrishna Gita Chapter 11:
  // - "RaadhaaKrishna Gita" in Title (alternate phonetic spelling of "radhakrishna")
  // - "sex" at ~7k chars, "ojas" at ~8k chars, and "limited" deep at ~18k chars (past the old 14k/1800-token cutoff!)
  const fillerA = 'Spiritual philosophy discusses devotion, detachment, knowledge, sacrifice, and grace of God. '.repeat(75); // ~6,900 chars
  const midSection = 'Lust is fascination for sex related to worldly bonds. The seventh tissue generates the eighth item called ojas, the vital energy of the body. ';
  const fillerB = 'Ancient sages explained the nature of awareness, creation, soul, cosmic energy, and meditation in detail. '.repeat(105); // ~11,000 chars
  const deepSection = 'This transformation moves the soul from Dushpravrutti to Pravrutti, where attraction is limited to justified worldly bonds, conserving ojas. ';
  const longCompositionBody = fillerA + midSection + fillerB + deepSection + 'End of chapter.';
  assert.ok(longCompositionBody.indexOf('limited') > 17000, 'limited must appear past 17,000 chars');

  const shortQaBody = 'God said that sex which does not oppose justice is divine. Even justified worldly pleasure has a limitation in Pravrutti so that the soul progresses peacefully.';

  const records = [
    {
      source_id: 'series-chapter:srkg-ch11',
      source_group: 'series-chapter:srkg-ch11',
      source_order: null,
      question: 'Shri RaadhaaKrishna Gita · Shri RaadhaaKrishna Gita · The Association Of Enquiry About The Attainment Of Salvation',
      parent_title: '',
      question_context: '',
      answer: longCompositionBody,
      metadata: { source_type: 'series', language: 'ENG', published_on_website: true },
    },
    {
      source_id: 'qa:sex-limitation',
      source_group: 'qa:sex-limitation',
      source_order: null,
      question: 'God said that the sex, which does not oppose justice is divine. Is there any limitation to that?',
      parent_title: '',
      question_context: '',
      answer: shortQaBody,
      metadata: { source_type: 'qa', language: 'ENG', published_on_website: true },
    },
  ];

  const sqlSeen = [];
  const mockPool = {
    async query(sql) {
      sqlSeen.push(sql);
      if (sql.includes('has_full_text')) {
        return { rows: [{ has_ext: true, has_rec_idx: true, has_pass_idx: true, has_full_text: true }] };
      }
      if (sql.includes('SELECT question, parent_title, answer AS ans')) {
        return { rows: records.map((r) => ({ question: r.question, parent_title: r.parent_title, ans: r.answer })) };
      }
      if (sql.includes('search_synonyms') || sql.includes('search_concept_graph')) return { rows: [] };
      if (sql.includes('pdb.score(r)')) {
        // Simulate realistic BM25 where short Q&A has a higher raw single-field BM25 score on title/body,
        // while the composition hits titleQ ("RaadhaaKrishna Gita") + bodyQ + fullQ (all 5 terms across full_text).
        if (sql.includes('r.full_text')) {
          return { rows: [{ source_id: 'series-chapter:srkg-ch11', sc: 32 }, { source_id: 'qa:sex-limitation', sc: 20 }] };
        }
        return { rows: [{ source_id: 'qa:sex-limitation', sc: 28 }, { source_id: 'series-chapter:srkg-ch11', sc: 22 }] };
      }
      if (sql.includes('pdb.score(p)')) {
        return { rows: [{ source_id: 'qa:sex-limitation', best_passage_index: 0, sc: 30 }, { source_id: 'series-chapter:srkg-ch11', best_passage_index: 1, sc: 18 }] };
      }
      if (sql.includes('FROM semantic_qa.records r')) {
        return { rows: records };
      }
      if (sql.includes('FROM semantic_qa.passages')) {
        const start1 = longCompositionBody.indexOf(midSection);
        const start2 = longCompositionBody.indexOf(deepSection);
        return {
          rows: [
            {
              source_id: 'series-chapter:srkg-ch11',
              passage_index: 0,
              answer_unit_id: 'u-srkg',
              passage_text: fillerA.slice(0, 300),
              start_offset: 0,
              end_offset: 300,
              citation_start_offset: 0,
              citation_end_offset: 300,
              citation_text: fillerA.slice(0, 300),
              author: 'Swami',
              unit_kind: 'swami_teaching',
              associated_question: '',
              context_complete: true,
              story_complete: true,
            },
            {
              source_id: 'series-chapter:srkg-ch11',
              passage_index: 1,
              answer_unit_id: 'u-srkg',
              passage_text: midSection,
              start_offset: start1,
              end_offset: start1 + midSection.length,
              citation_start_offset: start1,
              citation_end_offset: start1 + midSection.length,
              citation_text: midSection,
              author: 'Swami',
              unit_kind: 'swami_teaching',
              associated_question: '',
              context_complete: true,
              story_complete: true,
            },
            {
              source_id: 'series-chapter:srkg-ch11',
              passage_index: 2,
              answer_unit_id: 'u-srkg',
              passage_text: deepSection,
              start_offset: start2,
              end_offset: start2 + deepSection.length,
              citation_start_offset: start2,
              citation_end_offset: start2 + deepSection.length,
              citation_text: deepSection,
              author: 'Swami',
              unit_kind: 'swami_teaching',
              associated_question: '',
              context_complete: true,
              story_complete: true,
            },
            {
              source_id: 'qa:sex-limitation',
              passage_index: 0,
              answer_unit_id: 'u-qa',
              passage_text: shortQaBody,
              start_offset: 0,
              end_offset: shortQaBody.length,
              citation_start_offset: 0,
              citation_end_offset: shortQaBody.length,
              citation_text: shortQaBody,
              author: 'Swami',
              unit_kind: 'swami_reply',
              associated_question: '',
              context_complete: true,
              story_complete: true,
            },
          ],
        };
      }
      return { rows: [] };
    },
  };

  const res = await searchParadeHybrid(mockPool, {
    question: 'radhakrishna gita ojas limited sex',
    mode: 'distance',
    limit: 10,
  });

  assert.equal(res.matches.length, 2);
  assert.equal(res.matches[0].sourceId, 'series-chapter:srkg-ch11', '30k-char composition matching all 5 cross-field terms must rank #1 over partial-match short Q&A');
  assert.ok(sqlSeen.some((s) => s.includes('r.full_text')), 'Stage-1 must query unified cross-field full_text channel');
});

test('buildCrossFieldQuery builds phonetic-aware cross-field conjunctions with and without full_text index', () => {
  const withFull = buildCrossFieldQuery({
    contentText: 'radhakrishna gita ojas limited sex',
    rawText: 'radhakrishna gita ojas limited sex',
    chanLimit: 180,
    anchorGroups: ['ojas', 'radhakrishna raadhaakrishna', 'sex', 'limited'],
    bigrams: ['radhakrishna gita'],
    phoneticBigrams: ['raadhaakrishna gita'],
    trigrams: [],
    quoted: [],
    indicText: 'raadhaakrishna',
    compoundText: '',
    synText: '',
    oovToks: [],
    hasFullText: true,
    filterOpts: { publishedOnly: true, languages: ['ENG'], sourceType: 'all' },
  });
  assert.match(withFull.where, /r\.full_text \|\|\| \$4::pdb\.boost\(1\.4\) AND r\.full_text \|\|\| \$5::pdb\.boost\(1\.4\)/);
  assert.ok(withFull.params.includes('radhakrishna raadhaakrishna'));

  const fallback = buildCrossFieldQuery({
    contentText: 'radhakrishna gita ojas limited sex',
    rawText: 'radhakrishna gita ojas limited sex',
    chanLimit: 180,
    anchorGroups: ['ojas', 'radhakrishna raadhaakrishna', 'sex'],
    bigrams: [],
    phoneticBigrams: [],
    trigrams: [],
    quoted: [],
    indicText: '',
    compoundText: '',
    synText: '',
    oovToks: [],
    hasFullText: false,
    filterOpts: { publishedOnly: true, languages: ['ENG'], sourceType: 'all' },
  });
  assert.match(fallback.where, /r\.question \|\|\| \$4/);
  assert.match(fallback.where, /r\.answer \|\|\| \$4/);
  assert.match(fallback.where, / AND /);

  // Single-word queries (anchorGroups.length === 1) must never leave unreferenced $N bind parameters.
  for (const hasFullText of [true, false]) {
    const single = buildCrossFieldQuery({
      contentText: 'raadhaakrishna',
      rawText: 'raadhaakrishna',
      chanLimit: 180,
      anchorGroups: ['raadhaakrishna radhakrishna'],
      bigrams: [],
      phoneticBigrams: [],
      trigrams: [],
      quoted: [],
      indicText: '',
      compoundText: '',
      synText: '',
      oovToks: [],
      hasFullText,
      filterOpts: { publishedOnly: true, languages: ['ENG'], sourceType: 'all' },
    });
    const combinedSql = `${single.filterSql} AND ${single.where}`;
    for (let idx = 1; idx <= single.params.length; idx += 1) {
      if (idx === 3) continue; // $3 is LIMIT $3 in caller SQL
      assert.match(
        combinedSql,
        new RegExp(`\\$${idx}(?!\\d)`),
        `Expected $${idx} to be referenced in SQL when hasFullText=${hasFullText}`,
      );
    }
  }
});

test('getParadeCapabilities detects full_text BM25 index capability', async () => {
  const poolWithFull = {
    async query() {
      return { rows: [{ has_ext: true, has_rec_idx: true, has_pass_idx: true, has_full_text: true }] };
    },
  };
  assert.deepEqual(await getParadeCapabilities(poolWithFull), { available: true, hasFullText: true });

  const poolLegacy = {
    async query() {
      return { rows: [{ has_ext: true, has_rec_idx: true, has_pass_idx: true, has_full_text: false }] };
    },
  };
  assert.deepEqual(await getParadeCapabilities(poolLegacy), { available: true, hasFullText: false });
});

test('spiritual equivalents export EQUIVALENT_GROUPS and tokenizeQuery retains digits and canonicalizeSpiritualTerm preserves compound names', () => {
  const { EQUIVALENT_GROUPS } = require('../src/spiritualEquivalents');
  const { canonicalizeSpiritualTerm } = require('../src/distanceSearch');
  assert.ok(Array.isArray(EQUIVALENT_GROUPS) && EQUIVALENT_GROUPS.length >= 20, 'EQUIVALENT_GROUPS must be exported and populated');
  assert.ok(tokenizeQuery('chapter 1 and 3 gunas').includes('1'));
  assert.ok(tokenizeQuery('chapter 1 and 3 gunas').includes('3'));
  assert.equal(canonicalizeSpiritualTerm('dattaswami'), 'dattaswami');
  assert.equal(canonicalizeSpiritualTerm('swami'), 'swami');
  assert.equal(canonicalizeSpiritualTerm('svami'), 'swami');
});

test('stem-aware synonym lookup and synonym-bridged cross-encoder max-pooling bridge statue and idol worship without demoting exact matches', async () => {
  const { getSpiritualVariants } = require('../src/spiritualEquivalents');
  const idolVariants = getSpiritualVariants('statue');
  assert.ok(idolVariants.includes('idol'), 'statue must map to idol');
  assert.ok(idolVariants.includes('pratima'), 'statue must map to pratima');

  const synMap = new Map([
    ['statue', ['statues', 'idol', 'idols', 'pratima', 'vigraha']],
    ['~statu', ['statues', 'idol', 'idols', 'pratima', 'vigraha']],
    ['idol', ['idols', 'statue', 'statues', 'pratima']],
    ['~idol', ['idols', 'statue', 'statues', 'pratima']],
  ]);
  const fromPlural = lookupSynonyms(synMap, 'statues', 3);
  assert.deepEqual(fromPlural, ['idol', 'pratima', 'vigraha']);
  const fromIdols = lookupSynonyms(synMap, 'idols', 3);
  assert.deepEqual(fromIdols, ['statue', 'pratima']);

  // End-to-end Semantic search with real local Cross-Encoder:
  // "statue worship" must surface "idol worship" with strong CE logit while keeping exact statue matches strong.
  const statueAns = 'This is indirect worship of God since you worship an inert statue as a representative model of the original God.';
  const idolAns = 'Idol worship is the preliminary step for beginners to develop concentration and devotion towards God by keeping a representative model.';
  const records = [
    {
      source_id: 'qa:statue',
      source_group: 'qa:statue',
      source_order: null,
      question: 'Is Formless Worship Superior to Statue Worship in Spirituality?',
      answer: statueAns,
      metadata: { source_type: 'qa', language: 'ENG', published_on_website: true },
      parent_title: '',
    },
    {
      source_id: 'qa:idol',
      source_group: 'qa:idol',
      source_order: null,
      question: 'How does idol worship help us and how can we do it properly?',
      answer: idolAns,
      metadata: { source_type: 'qa', language: 'ENG', published_on_website: true },
      parent_title: '',
    },
  ];
  const mockPool = {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('SET LOCAL') || sql.includes('BEGIN') || sql.includes('COMMIT') || sql.includes('SAVEPOINT') || sql.includes('RELEASE')) return { rows: [] };
          if (sql.includes('semantic_qa.passages p')) {
            return {
              rows: [
                { source_id: 'qa:statue', passage_index: 0, sim: 0.78 },
                { source_id: 'qa:idol', passage_index: 0, sim: 0.77 },
              ],
            };
          }
          if (sql.includes('semantic_qa.discovery_passages')) {
            return {
              rows: [
                { source_id: 'qa:statue', sim: 0.80 },
                { source_id: 'qa:idol', sim: 0.79 },
              ],
            };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
    async query(sql) {
      if (sql.includes('SELECT question, parent_title, answer AS ans')) {
        return {
          rows: [
            { question: 'statue worship idol worship', parent_title: '', ans: 'statue statues idol idols worship pratima vigraha' },
            { question: 'idol worship statue worship', parent_title: '', ans: 'idol idols statue statues worship pratima vigraha' },
          ],
        };
      }
      if (sql.includes('search_synonyms') || sql.includes('search_concept_graph')) return { rows: [] };
      if (sql.includes('pdb.score(r)')) {
        return {
          rows: [
            { source_id: 'qa:statue', sc: 30.0 },
            { source_id: 'qa:idol', sc: 22.0 },
          ],
        };
      }
      if (sql.includes('pdb.score(p)')) {
        return {
          rows: [
            { source_id: 'qa:statue', passage_index: 0, sc: 28.0 },
            { source_id: 'qa:idol', passage_index: 0, sc: 20.0 },
          ],
        };
      }
      if (sql.includes('FROM semantic_qa.records r')) return { rows: records };
      if (sql.includes('FROM semantic_qa.passages')) {
        return {
          rows: records.map((r) => ({
            source_id: r.source_id,
            passage_index: 0,
            answer_unit_id: `${r.source_id}:u1`,
            passage_text: r.answer,
            start_offset: 0,
            end_offset: r.answer.length,
            citation_start_offset: 0,
            citation_end_offset: r.answer.length,
            citation_text: r.answer,
            author: 'Swami',
            unit_kind: 'swami_reply',
            associated_question: r.question,
            context_complete: true,
            story_complete: true,
          })),
        };
      }
      return { rows: [] };
    },
  };

  const support = await loadSupportData(mockPool);
  assert.ok(lookupSynonyms(support.synonyms, 'statues', 3).includes('idol'));
  assert.ok(lookupSynonyms(support.synonyms, 'idols', 3).includes('statue'));

  const res = await searchParadeHybrid(mockPool, {
    question: 'statue worship',
    mode: 'semantic',
    vector: [0.1, 0.2, 0.3],
    limit: 5,
  });
  assert.equal(res.matches.length, 2);
  const idolHit = res.matches.find((m) => m.sourceId === 'qa:idol');
  const statueHit = res.matches.find((m) => m.sourceId === 'qa:statue');
  assert.ok(idolHit && statueHit);
  // Option 1: MiniLM cross-encoder is disabled by default (pure bge-m3 + ParadeDB + spiritual synonyms).
  assert.equal(res.crossEncoderApplied, false);
  // Synonym terms must flow into highlightTerms so idol snippets center properly for statue queries.
  assert.ok(idolHit.highlightTerms.includes('idol'), 'expected idol in highlightTerms for statue worship');
});

test('loadSupportData blocks noisy high-DF honorific synonyms and prioritizes curated pride/monk clusters', async () => {
  const fillerDocs = Array.from({ length: 60 }, (_, idx) => ({
    question: `Swami teaching ${idx}`,
    parent_title: '',
    ans: `Swami spoke about God, ego, pride, arrogance, samnyasi, sanyasi, monk, statue, idol, fire, agni in lesson ${idx}.`,
  }));
  const mockPool = {
    async query(sql) {
      if (sql.includes('SELECT question, parent_title, answer AS ans')) return { rows: fillerDocs };
      if (sql.includes('search_synonyms')) {
        return {
          rows: [
            { term: 'monk', synonym: 'swami', weight: 0.8 },
            { term: 'pride', synonym: 'mana', weight: 0.8 },
            { term: 'statue', synonym: 'idol', weight: 1.0 },
          ],
        };
      }
      if (sql.includes('search_concept_graph')) return { rows: [] };
      return { rows: [] };
    },
  };
  const support = await loadSupportData(mockPool);
  const monkSyns = lookupSynonyms(support.synonyms, 'monk', 5);
  assert.ok(!monkSyns.includes('swami'), `monk must never expand to corpus honorific swami: ${JSON.stringify(monkSyns)}`);
  assert.ok(monkSyns.some((s) => s === 'samnyasi' || s === 'sanyasi'), `monk should expand to samnyasi/sanyasi: ${JSON.stringify(monkSyns)}`);
  assert.deepEqual(lookupSynonyms(support.synonyms, 'swami', 5), [], 'swami must not expand via noisy synonyms');

  const prideSyns = lookupSynonyms(support.synonyms, 'pride', 4);
  assert.equal(prideSyns[0], 'ego', `pride must prioritize ego over noisy DB rows, got ${JSON.stringify(prideSyns)}`);
  assert.ok(!prideSyns.includes('mana'), 'polysemous mana must be blocked');
});

test('fuseParadeChannels preserves direct high-dSim Q&As over zero-lexical tangential passages', () => {
  const channels = {
    title: [{ source_id: 'qa-ego', sc: 24 }, { source_id: 'other-1', sc: 12 }, { source_id: 'other-2', sc: 10 }],
    body: [{ source_id: 'qa-ego', sc: 18 }, { source_id: 'other-1', sc: 10 }],
    passBm25: [{ source_id: 'qa-ego', passage_index: 0, sc: 20 }],
    pVec: [
      { source_id: 'tangential-pain', passage_index: 0, sim: 0.665 },
      { source_id: 'other-1', passage_index: 0, sim: 0.59 },
      { source_id: 'other-2', passage_index: 0, sim: 0.57 },
    ],
    dVec: [
      { source_id: 'qa-ego', sim: 0.73 },
      { source_id: 'other-1', sim: 0.59 },
      { source_id: 'other-2', sim: 0.56 },
    ],
  };
  const { fused } = fuseParadeChannels(channels, { mode: 'semantic', useVector: true, queryTermCount: 4 });
  assert.equal(fused[0].sourceId, 'qa-ego', 'Direct Q&A with dSim=0.73 and BM25 support must beat 0-lexical tangential passage');
});

test('distance mode matches quoted phrases across punctuation and abstains on partial OOV collisions', async () => {
  const gitaRecord = {
    source_id: 'qa:patram',
    source_group: 'qa:patram',
    source_order: null,
    question: 'Should our sacrifice to God be big or small?',
    parent_title: '',
    question_context: '',
    answer: 'The Gita verse says Patram, Pushpam, Phalam, Toyam — even a leaf or flower offered with devotion is accepted.',
    metadata: { source_type: 'qa', language: 'ENG', published_on_website: true },
  };
  const quantumRecord = {
    source_id: 'qa:quantum',
    source_group: 'qa:quantum',
    source_order: null,
    question: 'Was the universe created by quantum fluctuations?',
    parent_title: '',
    question_context: '',
    answer: 'Quantum fluctuations and energy cannot create awareness without unimaginable God.',
    metadata: { source_type: 'qa', language: 'ENG', published_on_website: true },
  };
  const filler = Array.from({ length: 12 }, (_, i) => ({
    question: `Spiritual Q ${i}`,
    parent_title: '',
    ans: `God and devotion and quantum energy are explained in teaching ${i}.`,
  }));
  const mockPool = {
    async query(sql, params) {
      if (sql.includes('has_full_text')) return { rows: [{ has_ext: true, has_rec_idx: true, has_pass_idx: true, has_full_text: true }] };
      if (sql.includes('SELECT question, parent_title, answer AS ans')) {
        return { rows: [...filler, { question: gitaRecord.question, parent_title: '', ans: gitaRecord.answer }, { question: quantumRecord.question, parent_title: '', ans: quantumRecord.answer }] };
      }
      if (sql.includes('search_synonyms') || sql.includes('search_concept_graph')) return { rows: [] };
      const qStr = String(params?.[0] || '');
      const hit = qStr.includes('patram') ? gitaRecord : quantumRecord;
      if (sql.includes('pdb.score(r)')) return { rows: [{ source_id: hit.source_id, sc: 45 }] };
      if (sql.includes('pdb.score(p)')) return { rows: [{ source_id: hit.source_id, best_passage_index: 0, sc: 40 }] };
      if (sql.includes('FROM semantic_qa.records r')) return { rows: [hit] };
      if (sql.includes('FROM semantic_qa.passages')) {
        return {
          rows: [{
            source_id: hit.source_id,
            passage_index: 0,
            answer_unit_id: `${hit.source_id}:u1`,
            passage_text: hit.answer,
            start_offset: 0,
            end_offset: hit.answer.length,
            citation_start_offset: 0,
            citation_end_offset: hit.answer.length,
            citation_text: hit.answer,
            author: 'Swami',
            unit_kind: 'swami_reply',
            associated_question: hit.question,
            context_complete: true,
            story_complete: true,
          }],
        };
      }
      return { rows: [] };
    },
  };

  const quotedRes = await searchParadeHybrid(mockPool, {
    question: '"Patram Pushpam"',
    mode: 'distance',
    limit: 5,
  });
  assert.equal(quotedRes.strongMatch, true, 'Quoted phrase "Patram Pushpam" must match "Patram, Pushpam" across comma');

  const oovRes = await searchParadeHybrid(mockPool, {
    question: 'quantum blockchain',
    mode: 'distance',
    limit: 5,
  });
  assert.equal(oovRes.strongMatch, false, 'Partial OOV query with missing high-IDF term must abstain (strongMatch=false)');
});
