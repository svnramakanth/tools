const assert = require('node:assert/strict');
const test = require('node:test');
const { bestChapterReference, canUseVectorDistance, collectWebsiteVectorDistances, parseChapterReference,
  rankWebsiteDistance } = require('../website/distanceRanking');

test('distance assistance defers to lexical search for explicit wording and numbered references', () => {
  assert.equal(canUseVectorDistance('What is the meaning of Gayatri Mantra?'), true);
  assert.equal(canUseVectorDistance('Can devotion without surrender please God?'), true);
  assert.equal(canUseVectorDistance('Where can I meet Shri Datta Swami?'), true);
  assert.equal(canUseVectorDistance('What does “Gayatri Mantra” mean?'), false);
  assert.equal(canUseVectorDistance('Find the original quotation about reciting the mantra'), false);
  assert.equal(canUseVectorDistance('Bhagavad Gita Chapter 4 verse 11'), false);
  assert.equal(canUseVectorDistance('Gayatri'), false);
});

test('numbered series lookups match the named work and part without guessing a chapter', () => {
  const reference = parseChapterReference('Datta Gītā Brahma Khanda Chapter 3');
  assert.deepEqual(reference, { name: 'datta gita brahma khanda', number: 3 });
  assert.equal(parseChapterReference('Datta Gītā Chapter 3 Verse 2'), null);
  assert.equal(parseChapterReference('Datta Gītā Chapter 0'), null);

  const chapters = [
    { sourceId: 'brahma', series_title: 'Datta Gītā', series_part: 'Brahma Khanda' },
    { sourceId: 'shiva', series_title: 'Datta Gītā', series_part: 'Shiva Khanda' },
    { sourceId: 'other', series_title: 'Other Work', series_part: 'Brahma Khanda' },
  ];
  assert.deepEqual(bestChapterReference(chapters, reference.name), [{ sourceId: 'brahma', exactTitle: true, referenceOnly: true }]);
  assert.deepEqual(bestChapterReference(chapters, 'datta gita'), []);
});

test('nearest evidence keeps one passage per source and ranks associated questions independently', () => {
  const result = collectWebsiteVectorDistances([
    { sourceId: 'a', matchChannels: ['dense'], similarity: 0.6, passageStart: 0, passageEnd: 4, passageText: 'open', discoverySimilarity: 0.8 },
    { sourceId: 'a', matchChannels: ['dense', 'lexical'], similarity: 0.8, passageStart: 5, passageEnd: 8, passageText: 'yes' },
    { sourceId: 'b', matchChannels: ['lexical'], similarity: 0.9, discoverySimilarity: 0.75 },
    { sourceId: 'c', matchChannels: ['dense'], similarity: 0.7 },
  ]);
  assert.deepEqual(result.answer.map(hit => hit.sourceId), ['a', 'c']);
  assert.deepEqual(result.answer[0].passageOffset, { start: 5, end: 8, text: 'yes' });
  assert.deepEqual(result.question.map(hit => hit.sourceId), ['a', 'b']);
});

test('distance fusion honors exact titles and keeps a verbatim lexical excerpt for shared hits', () => {
  const supported = { sourceId: 'target', passageOffset: { start: 4, end: 7, text: 'yes' } };
  const lexical = [{ sourceId: 'related' }, supported, { sourceId: 'old' }];
  const semantic = [{ sourceId: 'target', matchedPassages: [{ start: 3, end: 7, text: ' yes' }] }, { sourceId: 'nearby' }];
  const exact = { sourceId: 'exact', exactTitle: true, documentLexical: true };
  const vectors = { answer: [{ sourceId: 'target' }], question: [{ sourceId: 'nearby' }] };
  const ranked = rankWebsiteDistance({ lexical, documents: [exact], semantic, vectors, strongMatch: true, limit: 7 });
  assert.equal(ranked[0], exact);
  assert.equal(ranked[1], supported);
  assert.equal(new Set(ranked.map(item => item.sourceId)).size, ranked.length);
  assert.ok(ranked.some(item => item.sourceId === 'nearby'));
});

test('a weak semantic response cannot add suggestions or change the lexical result order', () => {
  const lexical = [{ sourceId: 'lexical' }];
  const semantic = [{ sourceId: 'unrelated' }];
  const documents = [{ sourceId: 'also-unrelated' }];
  const vectors = { answer: semantic, question: semantic };

  assert.deepEqual(rankWebsiteDistance({ lexical, documents, semantic, vectors, strongMatch: false, limit: 10 }), lexical);
  assert.deepEqual(rankWebsiteDistance({ lexical: [], documents, semantic, vectors, strongMatch: false, limit: 10 }), []);
  const exact = { sourceId: 'exact', exactTitle: true };
  assert.deepEqual(rankWebsiteDistance({ lexical, documents: [...documents, exact], semantic, vectors,
    strongMatch: false, limit: 1 }), [exact]);
});

test('strong lexical alternatives cannot displace most of the grounded opening results', () => {
  const lexical = Array.from({ length: 12 }, (_, index) => ({ sourceId: `lexical:${index}` }));
  const semantic = Array.from({ length: 12 }, (_, index) => ({ sourceId: `answer:${index}` }));
  const ranked = rankWebsiteDistance({ lexical, documents: [], semantic,
    vectors: { answer: lexical, question: lexical }, strongMatch: true, limit: 24 });

  assert.equal(ranked.slice(0, 10).filter(hit => hit.sourceId.startsWith('lexical:')).length, 2);
  assert.equal(new Set(ranked.map(hit => hit.sourceId)).size, 24);
});
