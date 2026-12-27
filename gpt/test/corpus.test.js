const test = require('node:test');
const assert = require('node:assert/strict');
const { CorpusReader, quotedPhrases, toVectorLiteral, sameFingerprint, completeAnswerUnit } = require('../src/corpus');

test('query literals and exact phrases are normalized defensively', () => {
  assert.equal(toVectorLiteral([0, 1.5, -2]), '[0,1.5,-2]');
  assert.throws(() => toVectorLiteral([0, Number.NaN]), /invalid/);
  assert.deepEqual(quotedPhrases('What does “The light is in me” mean?'), ['The light is in me']);
  assert.deepEqual(quotedPhrases('What is the best way to reach God?'), []);
});

test('probe fusion deduplicates passages and caps each source group at three', () => {
  const reader = new CorpusReader();
  const rows = Array.from({ length: 5 }, (_, index) => ({
    sourceId: `s${index}`, sourceGroup: 'one-book', passageIndex: 0, similarity: 0.9 - index * 0.01,
    lexicalScore: 0.1, channels: ['dense'],
  }));
  const fused = reader.fuseProbeResults([
    { probe: { text: 'first', purpose: 'primary' }, rows },
    { probe: { text: 'second', purpose: 'relationship' }, rows: [rows[0]] },
  ]);
  assert.equal(fused.length, 3);
  assert.equal(fused[0].sourceId, 's0');
  assert.equal(fused[0].probes.length, 2);
});

test('evidence identity validation rejects offsets that do not reproduce the excerpt', async () => {
  const reader = new CorpusReader();
  reader.holder.pool = { query: async () => ({ rows: [{ sourceId: 's1', answer: 'before exact evidence after' }] }) };
  await assert.doesNotReject(() => reader.validateEvidence([{ evidenceId: 'E1', sourceId: 's1', start: 7, end: 21, excerpt: 'exact evidence' }]));
  await assert.rejects(() => reader.validateEvidence([{ evidenceId: 'E1', sourceId: 's1', start: 7, end: 21, excerpt: 'different text' }]), /no longer matches/);
});

test('corpus fingerprints include index identity and synchronization state', () => {
  const base = { retrievalSchemaVersion: 'answer-unit-v5', embeddingFormatVersion: 'embeddinggemma-asymmetric-v3', embeddingModel: 'embeddinggemma', embeddingModelDigest: 'd', embeddingDimension: 768, recordCount: 10, lastSyncedAt: '2026-01-01T00:00:00Z' };
  assert.equal(sameFingerprint(base, { ...base }), true);
  assert.equal(sameFingerprint(base, { ...base, recordCount: 11 }), false);
});

test('context expansion casts arithmetic parameters for PostgreSQL', async () => {
  const reader = new CorpusReader();
  let statement = '';
  reader.holder.pool = { query: async (sql) => { statement = sql; return { rows: [] }; } };
  await reader.expandEvidence({ sourceId: 's1', passageIndex: 2 }, 1);
  assert.match(statement, /\$2::integer - \$3::integer/);
  assert.match(statement, /\$2::integer \+ \$3::integer/);
});

test('source viewer highlights the exact cited answer span instead of the whole matching passage', async () => {
  const reader = new CorpusReader();
  const answer = 'Question text?\nSwami Replied:- Exact answer from the corpus.';
  reader.holder.pool = { query: async (sql) => {
    if (/WITH resolved AS/u.test(sql)) {
      return { rows: [{ sourceId: 's1', sourceGroup: null, title: 'Question text?', metadata: {} }] };
    }
    if (/SELECT source_id AS "sourceId", question AS title, answer/u.test(sql)) {
      return { rows: [{ sourceId: 's1', title: 'Question text?', answer, metadata: {}, sourceOrder: 1 }] };
    }
    throw new Error('The passage fallback should not run for a valid exact answer span');
  } };
  const start = answer.indexOf('Swami Replied:-');
  const source = await reader.getSource('s1', 0, start, answer.length);
  assert.equal(source.highlight.excerpt, 'Swami Replied:- Exact answer from the corpus.');
  assert.equal(source.highlight.exactAnswerSpan, true);
  assert.equal(source.highlight.start, start);
});

test('complete answer reconstruction excludes every record before the explicit reply', () => {
  const records = [
    { sourceId: 'discourse:1:001', sourceGroup: 'discourse:1', sourceOrder: 1, title: 'A long question?',
      answer: '[A devotee described a job search. I tried to replicate it and succeeded in getting a decent job.', metadata: { chunk_index: 1 } },
    { sourceId: 'discourse:1:002', sourceGroup: 'discourse:1', sourceOrder: 2, title: 'A long question?',
      answer: 'More question text asking about worldly success.]\n\nSwami Replied:- You can concentrate on worldly life. Whenever you find time, divert it towards God.', metadata: { chunk_index: 2 } },
  ];
  const unit = completeAnswerUnit(records, { sourceGroup: 'discourse:1' });
  assert.equal(unit.answerBoundary, 'explicit_reply');
  assert.equal(unit.segments.length, 1);
  assert.equal(unit.segments[0].sourceId, 'discourse:1:002');
  assert.equal(unit.segments[0].excerpt, 'You can concentrate on worldly life. Whenever you find time, divert it towards God.');
  assert.doesNotMatch(unit.completeAnswer, /decent job|question text|Swami Replied/iu);
});

test('complete answer reconstruction reads later answer chunks and removes overlapping quotations', () => {
  const first = 'The direct reply begins here. One should love God without aspiration for any fruit in return.';
  const overlap = 'without aspiration for any fruit in return.';
  const later = `${overlap}\n\nWhen faced with a problem, the real devotee has true love for God without aspiration for any fruit in return.`;
  const unit = completeAnswerUnit([
    { sourceId: 's:001', sourceGroup: 's', sourceOrder: 1, title: 'Should one ask?',
      answer: `[A devotee asked for a benefit.]\n\nSwami replied: ${first}`, metadata: { chunk_index: 1 } },
    { sourceId: 's:002', sourceGroup: 's', sourceOrder: 2, title: 'Should one ask?', answer: later, metadata: { chunk_index: 2 } },
  ], { sourceGroup: 's' });
  assert.equal(unit.segments.length, 2);
  assert.match(unit.completeAnswer, /The direct reply begins here/u);
  assert.match(unit.completeAnswer, /When faced with a problem/u);
  assert.equal((unit.completeAnswer.match(/without aspiration for any fruit in return\./gu) || []).length, 2);
  assert.equal(unit.segments[1].start, later.indexOf('When'));
  assert.equal(unit.segments[1].excerpt.startsWith('When faced with a problem'), true);
});


test('diacritic folding and spiritual query expansion handle IAST and spelling variants', () => {
  const { foldDiacritics, expandSpiritualQuery, buildLexicalTsQuery } = require('../src/corpus');
  assert.equal(foldDiacritics('G\u0101yatr\u012b Mantra'), 'Gayatri Mantra');
  assert.match(expandSpiritualQuery('difference between pravrutti and nivrutti'), /pravritti/i);
  assert.match(expandSpiritualQuery('G\u0101yatr\u012b'), /gayathri/i);
  const tsq = buildLexicalTsQuery('Can I do Ganesh idol immersion in water as it is visarjan day today?');
  assert.match(tsq, /ganapati/);
  assert.match(tsq, /statue/);
  assert.match(tsq, /udvasana/);
  assert.doesNotMatch(tsq, /\btoday\b|\bcan\b/);
});

test('expandEvidence snaps clamped excerpts to word boundaries while keeping exact DB offsets', async () => {
  const reader = new CorpusReader();
  const longText = 'Alpha beta gamma delta epsilon '.repeat(65) + 'endword.';
  reader.holder.pool = {
    query: async () => ({
      rows: [
        { sourceId: 's1', passageIndex: 0, excerpt: longText.slice(0, 900), start: 0, end: 900, title: 'T', metadata: {}, sourceGroup: 's1', sourceOrder: 1, sourceAnswer: longText },
        { sourceId: 's1', passageIndex: 1, excerpt: longText.slice(900), start: 900, end: longText.length, title: 'T', metadata: {}, sourceGroup: 's1', sourceOrder: 1, sourceAnswer: longText },
      ],
    }),
  };
  const [expanded] = await reader.expandEvidence({ sourceId: 's1', passageIndex: 1 }, 1, 900);
  assert.equal(longText.slice(expanded.start, expanded.end), expanded.excerpt);
  assert.equal(expanded.start === 0 || /\s/u.test(longText[expanded.start - 1]), true);
  assert.equal(expanded.end === longText.length || /\s/u.test(longText[expanded.end]), true);
});

test('buildLexicalTsQuery handles non-Latin Unicode scripts and searchProbe uses explicit structured tsquery flag', async () => {
  const { buildLexicalTsQuery } = require('../src/corpus');
  const teluguTsQuery = buildLexicalTsQuery('భక్తి మరియు జ్ఞానం మార్గం');
  assert.match(teluguTsQuery, /భక్తి/);
  assert.match(teluguTsQuery, /జ్ఞానం/);

  const reader = new CorpusReader();
  const captured = [];
  reader.holder.pool = {
    connect: async () => ({
      query: async (sql, params) => {
        captured.push({ sql, params });
        return { rows: [] };
      },
      release: () => {},
    }),
  };
  await reader.searchProbe([0.1, 0.2], 'is it & why?');
  const mainQuery = captured.find((entry) => /websearch_to_tsquery/u.test(entry.sql));
  assert.ok(mainQuery);
  assert.equal(mainQuery.params[7], false, 'Stopword-only raw query with & must not be sent to to_tsquery');
});

test('getSource highlights the resolved canonical record when requested via a legacy source_alias', async () => {
  const reader = new CorpusReader();
  const answer = 'Canonical answer text in corpus.';
  reader.holder.pool = {
    query: async (sql, params) => {
      if (/WITH resolved AS/u.test(sql)) {
        return { rows: [{ sourceId: 'canonical:10', sourceGroup: 'canonical:10', title: 'Canonical', metadata: {} }] };
      }
      if (/SELECT source_id AS "sourceId", question AS title, answer/u.test(sql)) {
        assert.equal(params[0], 'canonical:10');
        return { rows: [{ sourceId: 'canonical:10', title: 'Canonical', answer, metadata: {}, sourceOrder: 1 }] };
      }
      throw new Error('Unexpected passage fallback');
    },
  };
  const source = await reader.getSource('legacy:chunk:1', 0, 10, 21);
  assert.equal(source.sourceId, 'canonical:10');
  assert.equal(source.highlight.excerpt, 'answer text');
  assert.equal(source.highlight.exactAnswerSpan, true);

  let passageFallbackRan = false;
  reader.holder.pool = {
    query: async (sql) => {
      if (/WITH resolved AS/u.test(sql)) return { rows: [{ sourceId: 'canonical:10', sourceGroup: null, title: 'Canonical', metadata: {} }] };
      if (/SELECT source_id AS "sourceId", question AS title, answer/u.test(sql)) return { rows: [{ sourceId: 'canonical:10', title: 'Canonical', answer, metadata: {}, sourceOrder: 1 }] };
      passageFallbackRan = true;
      return { rows: [{ passageIndex: 0, start: 0, end: 9, excerpt: 'Canonical' }] };
    },
  };
  const partialRange = await reader.getSource('canonical:10', 0, null, 20);
  assert.equal(passageFallbackRan, true, 'Missing exactStart must not silently default to 0');
  assert.equal(partialRange.highlight.excerpt, 'Canonical');
});

test('inspect rejects corpus accounts missing SELECT privilege on semantic_qa.corpus', async () => {
  const reader = new CorpusReader();
  reader.holder.configure = async () => ({
    query: async () => ({
      rows: [{
        database: 'universal_qa_index', user: 'reader',
        hasCorpus: true, hasRecords: true, hasPassages: true, hasAnswerUnits: true, hasDiscoveryPassages: true, hasSourceAliases: true,
        schemaUsage: true, corpusSelect: false, recordsSelect: true, passagesSelect: true, answerUnitsSelect: true, discoveryPassagesSelect: true, sourceAliasesSelect: true,
      }],
    }),
  });
  await assert.rejects(() => reader.inspect({}), (err) => err?.statusCode === 403);
});

test('detectQueryLanguages filters English vs Indic scripts and expandEvidence strictly enforces answer_unit_id boundaries', async () => {
  const { detectQueryLanguages, buildEnglishTsQuery } = require('../src/corpus');
  assert.deepEqual(detectQueryLanguages('What is Karma Phala Tyaga?'), ['ENG', '']);
  assert.deepEqual(detectQueryLanguages('భక్తి మార్గం అంటే ఏమిటి?'), ['TEL']);
  assert.deepEqual(detectQueryLanguages('ഭക്തി മാർഗം'), ['MAM']);
  assert.deepEqual(detectQueryLanguages('भक्ति क्या है?'), ['HIN', 'SAN']);

  // Pure standalone numbers like "100" must not pollute lexical tsquery
  const tsq = buildEnglishTsQuery('I broke 100 coconuts for God and suffered in life');
  assert.doesNotMatch(tsq, /\b100\b/);
  assert.match(tsq, /coconuts/);

  const reader = new CorpusReader();
  const fullDoc = 'Unit 1 Swami reply about karma. [Devotee Question 2: What about food?] Unit 2 Swami reply about food.';
  const u1Start = 0;
  const u1End = fullDoc.indexOf(' [Devotee');
  const u2Start = fullDoc.indexOf('Unit 2');
  const u2End = fullDoc.length;
  let capturedParams = null;
  reader.holder.pool = {
    query: async (_sql, params) => {
      capturedParams = params;
      // Simulate DB returning both adjacent passages if filter wasn't applied; JS guard must also enforce unit boundary.
      return {
        rows: [
          { sourceId: 'd1', passageIndex: 0, answerUnitId: 'd1:reply:1', excerpt: fullDoc.slice(u1Start, u1End), start: u1Start, end: u1End, title: 'Multi-QA', metadata: {}, sourceGroup: 'd1', sourceOrder: 1, sourceAnswer: fullDoc },
          { sourceId: 'd1', passageIndex: 1, answerUnitId: 'd1:reply:2', excerpt: fullDoc.slice(u2Start, u2End), start: u2Start, end: u2End, title: 'Multi-QA', metadata: {}, sourceGroup: 'd1', sourceOrder: 1, sourceAnswer: fullDoc },
        ],
      };
    },
  };
  const [expanded] = await reader.expandEvidence({ sourceId: 'd1', passageIndex: 0, answerUnitId: 'd1:reply:1' }, 1, 2800);
  assert.equal(capturedParams[3], 'd1:reply:1');
  assert.equal(expanded.excerpt, 'Unit 1 Swami reply about karma.');
  assert.doesNotMatch(expanded.excerpt, /Devotee Question 2|Unit 2/);
});

test('searchProbe uses direct $1::vector HNSW ordering, dynamic ef_search, and two-stage ParadeDB BM25 CTEs', async () => {
  const reader = new CorpusReader({ connectionString: 'postgresql://user:pass@localhost/db' });
  reader.detectCapabilities = async () => ({
    hasParadeBm25: true,
    hasFullText: true,
    hasPassEn: true,
    hasRecordsEn: true,
    hasDiscEn: true,
    hasAnswerUnitEng: true,
    hasRecordTitleEng: true,
  });
  const executed = [];
  reader.pool = () => ({
    async connect() {
      return {
        async query(sql) {
          executed.push(String(sql));
          return { rows: [] };
        },
        release() {},
      };
    },
  });
  await reader.searchProbe(new Array(4).fill(0.1), 'breaking coconuts offering karma', { channelLimit: 50, resultLimit: 40 });
  assert.ok(executed.some((sql) => /SET LOCAL hnsw\.ef_search = 170/.test(sql)));
  const mainSql = executed.find((sql) => sql.includes('dense_raw AS MATERIALIZED'));
  assert.ok(mainSql);
  assert.match(mainSql, /dense_raw AS MATERIALIZED \(\s*SELECT p\.source_id, p\.passage_index, p\.embedding <=> \$1::vector AS dist\s*FROM semantic_qa\.passages p\s*ORDER BY p\.embedding <=> \$1::vector LIMIT \(\$3 \* 3\)/);
  assert.match(mainSql, /discovery_dense_raw AS MATERIALIZED \(\s*SELECT d\.source_id, d\.answer_unit_id, d\.discovery_index, d\.discovery_kind, d\.embedding <=> \$1::vector AS dist\s*FROM semantic_qa\.discovery_passages d\s*ORDER BY d\.embedding <=> \$1::vector LIMIT \(\$3 \* 3\)/);
  assert.match(mainSql, /bm25_passages_raw AS MATERIALIZED/);
  assert.match(mainSql, /bm25_records_raw AS MATERIALIZED/);
});
