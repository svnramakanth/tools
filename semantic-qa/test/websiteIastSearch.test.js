const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { buildIastVocabulary, createIastVocabularyCache, learnSpellingEdits } = require('../website/iastVocabulary');
const { tokenizeIastQuery, resolveIastQuery, collectIastResults, searchWebsiteIast, mergeIastEvidence } = require('../website/iastSearch');

const on = (source_id, answer, context = '', question = 'A spiritual discourse') => ({ source_id, question, answer, context });
const learnedEdits = learnSpellingEdits(readFileSync(path.join(__dirname, '../data/spiritual_synonyms.csv'), 'utf8'));

function corpusVocabulary(sources, extraWords = []) {
  const occurrences = sources.flatMap(({ question, answer, context }) =>
    [...new Set((question + ' ' + context + ' ' + answer).normalize('NFC').toLowerCase().match(/[\p{L}\p{M}]+/gu))]);
  return buildIastVocabulary([...occurrences.map(word => ({ word, ndoc: 1 })), ...extraWords], learnedEdits);
}

function iastQuery(question, vocabulary) {
  const tokens = tokenizeIastQuery(question);
  return tokens && resolveIastQuery(tokens, vocabulary);
}

test('IAST and Romanized searches find the incident matches with original excerpts', () => {
  const sources = [
    on('original', 'It is written Parāñci khāni. This explanation gives context. In another passage it is written Paraanchi khaani.'),
    on('plain', 'In the answer the phrase is Paranchi khani.'),
    on('context', 'The senses are outward-looking.', 'The verse reads parāñci\nkhāni.'),
    on('unrelated', 'The document contains panch and Ranchi.'),
    on('different-vowel', 'This unrelated occurrence says parāñcī.'),
  ];
  const vocabulary = corpusVocabulary(sources);
  for (const q of ['Parāñci', 'Para\u0304n\u0303ci', 'Paranchi', 'paraanchi', 'parāñci khāni', 'paranchi khani', 'paraanchi khaani']) {
    const hits = collectIastResults(sources, iastQuery(q, vocabulary), 10);
    assert.deepEqual(hits.filter(item => item.sourceId !== 'different-vowel').map(item => item.sourceId).sort(),
      ['context', 'original', 'plain'], q);
    assert.ok(!hits.some(item => item.sourceId === 'unrelated'), q);
    const original = hits.find(item => item.sourceId === 'original');
    assert.match(original.matchingPassages.join(' '), /Paraanchi/u, q);
    assert.match(original.highlightTerms.join(' '), /Parāñci.*Paraanchi/u, q);
  }
  assert.ok(!collectIastResults(sources, iastQuery('Parāñci', vocabulary), 10)
    .some(item => item.sourceId === 'different-vowel'));
  assert.equal(iastQuery('"parāñci khāni"', vocabulary), null);
});

test('unseen query spellings resolve from unrelated terms actually found in the corpus', () => {
  const rows = [
    { word: 'jñāna', queries: ['jnana', 'gnaana'] },
    { word: 'yajña', queries: ['yajna', 'yagna', 'yagya'] },
    { word: 'dṛṣṭi', queries: ['drishti', 'drusti', 'drsti'] },
    { word: 'śānti', queries: ['shanti', 'shaanti', 'saanti'] },
    { word: 'kṣīra', queries: ['ksira', 'ksheera', 'kshiira'] },
    { word: 'pāñcajanya', queries: ['panchajanya', 'paanchajanya'] },
    { word: 'aṅkura', queries: ['ankura', 'angkura'] },
  ];
  const sources = rows.map(({ word }) => on(word, word));
  const vocabulary = corpusVocabulary(sources);
  for (const { word, queries } of rows) {
    for (const q of queries) {
      assert.equal(vocabulary.counts.has(q), false, q);
      const query = iastQuery(q, vocabulary);
      assert.deepEqual(query && collectIastResults(sources, query, 10).map(item => item.sourceId), [word], q);
    }
  }
});

test('new character correspondences are learned from independent spelling pairs', () => {
  const training = ['"iast","en","matching"', '"bādaka","bhadaka",""', '"bāḍita","bhadita",""',
    '"bāḍara","bhadara",""'].join('\n');
  const sources = [on('new', 'The catalogue contains bālaka.')];
  const vocabulary = buildIastVocabulary([{ word: 'bālaka', ndoc: 1 }], learnSpellingEdits(training));
  assert.deepEqual(collectIastResults(sources, iastQuery('bhaalaka', vocabulary), 10).map(item => item.sourceId), ['new']);
});

test('unknown close spellings resolve only when the corpus evidence is unambiguous', () => {
  const sources = [on('first', 'This text uses jñāna.')];
  assert.equal(iastQuery('gyaana', corpusVocabulary(sources)).complete, true);
  assert.equal(iastQuery('gyaana', corpusVocabulary([...sources, on('second', 'This text uses yajña.')])), null);
});

test('aliases require corpus evidence and ordinary English keeps its ranking', () => {
  const sources = [on('iast', 'The teaching describes śānti.'), on('english', 'We dance and papa laughs.')];
  const vocabulary = corpusVocabulary(sources, [{ word: 'pāpa', ndoc: 4 }, { word: 'papa', ndoc: 200 }]);
  for (const q of ['caste system', 'dance', 'an unknown word']) assert.equal(iastQuery(q, vocabulary), null);
  const ambiguous = iastQuery('papa', vocabulary);
  assert.equal(ambiguous.coversQuery, true);
  assert.equal(ambiguous.complete, false);
  const query = iastQuery('What is the meaning of shaanti?', vocabulary);
  assert.equal(query.complete, false);
  const matched = collectIastResults(sources, query, 10);
  const base = ['primary', 'iast', 'second', 'third'].map(sourceId => ({ sourceId }));
  const ranked = mergeIastEvidence(base, matched, 10);
  assert.deepEqual(ranked.map(result => result.sourceId), base.map(result => result.sourceId));
  assert.deepEqual(ranked[1].highlightTerms, ['śānti']);
});

test('plain spellings belong to their closest marked root', () => {
  const sources = [
    on('desired', 'This answer describes kāmya and kaamya.'),
    on('unrelated', 'This answer describes kanyā, kanya, and kanyaa.'),
    on('strong', 'The verse reads kṛtaṃ.'),
    on('other', 'The shloka says kṛtā, also written kruta.'),
  ];
  const vocabulary = corpusVocabulary(sources);
  assert.deepEqual(collectIastResults(sources, iastQuery('kāmya', vocabulary), 5).map(item => item.sourceId), ['desired']);
  assert.deepEqual(collectIastResults(sources, iastQuery('kṛtaṃ', vocabulary), 5).map(item => item.sourceId), ['strong']);
});

test('verified answer text ranks before a title-only hit for a Sanskrit lookup', () => {
  const sources = [on('title', 'A discussion of duty.', '', 'A note on śāstra'),
    on('answer', 'In this passage śāstra means a teaching.')];
  const matches = collectIastResults(sources, iastQuery('śāstra', corpusVocabulary(sources)), 5);
  assert.deepEqual(matches.map(result => result.sourceId), ['answer', 'title']);
  const baseline = [{ sourceId: 'title' }, { sourceId: 'other' }];
  assert.deepEqual(mergeIastEvidence(baseline, matches, 5, true).map(result => result.sourceId), ['answer', 'title', 'other']);
  assert.deepEqual(mergeIastEvidence(baseline, matches, 5).map(result => result.sourceId), ['title', 'other', 'answer']);
});

test('direct accent folding ranks ahead of frequent learned alternatives', () => {
  const sources = [
    on('folded', 'The verse refers to the maharṣi.'),
    on('expanded', 'Maharshi Maharshi Maharshi Maharshi Maharshi Maharshi.', '', 'The Maharshi'),
  ];
  const query = iastQuery('maharsi', corpusVocabulary(sources));
  assert.match(query.primaryQuery, /maharṣi/u);
  assert.doesNotMatch(query.primaryQuery, /maharshi/u);
  assert.deepEqual(collectIastResults(sources, query, 5).map(result => result.sourceId), ['folded', 'expanded']);
});

test('a verified whole-term lookup can fill the page with matching answers', () => {
  const sourceIds = Array.from({ length: 6 }, (_, index) => 'answer-' + index);
  const baseline = [{ sourceId: 'title' }, { sourceId: 'unrelated' }];
  const matches = sourceIds.map(sourceId => ({ sourceId, answerMatch: true, primaryAnswerMatch: true }));
  assert.deepEqual(mergeIastEvidence(baseline, matches, 10, true).map(item => item.sourceId),
    [...sourceIds, 'title', 'unrelated']);
  assert.deepEqual(mergeIastEvidence(baseline, matches, 10).map(item => item.sourceId),
    ['title', 'unrelated', ...sourceIds.slice(0, 3)]);
});

test('phrase matching requires adjacent terms in the same field', () => {
  const sources = [on('split', 'Amṛtam.', '', 'Śānti'), on('distant', 'Śānti is a term. Amṛtam is another.')];
  const query = iastQuery('shaanti amritam', corpusVocabulary(sources));
  assert.equal(query.complete, true);
  assert.deepEqual(collectIastResults(sources, query, 10), []);
});

test('website IAST query checks live published records without xmin revision drops and applies filters before the result cap', async () => {
  const sources = [on('answer', 'Śānti.'), on('alternate', 'Shaanti.')];
  const query = iastQuery('shanti', corpusVocabulary(sources));
  const pool = { async query(request) {
    assert.match(request.text, /r.search_vector @@ \$1::tsquery/);
    assert.match(request.text, /JOIN semantic_source\.usp_live_documents l ON l\.source_table=r\.metadata->>'source_table'/);
    assert.doesNotMatch(request.text, /source_revision/);
    assert.match(request.text, /source_type/);
    assert.deepEqual(request.values, [query.tsquery, ['eng'], '2023-01-01', '2025-01-01', 'relevance', 20, query.anchor, query.primaryQuery]);
    return { rows: sources };
  } };
  const hits = await searchWebsiteIast(pool, query, {
    sourceType: 'qa', languages: ['eng'], dateFrom: '2023-01-01', dateTo: '2025-01-01', sort: 'relevance', limit: 10,
  });
  assert.deepEqual(hits.map(hit => hit.sourceId), ['alternate', 'answer']);
});

test('the vocabulary cache loads new terms after the index revision changes', async () => {
  let loads = 0;
  const get = createIastVocabularyCache(async () => {
    loads++;
    return buildIastVocabulary([{ word: loads === 1 ? 'śānti' : 'nirvāṇa', ndoc: 1 }]);
  });
  const pending = get('revision-1');
  assert.equal(get('revision-1'), pending);
  assert.equal(iastQuery('nirvaana', await pending), null);
  assert.equal(iastQuery('nirvaana', await get('revision-2')).complete, true);
  assert.equal(loads, 2);
});
