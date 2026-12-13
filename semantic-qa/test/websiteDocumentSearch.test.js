const assert = require('node:assert/strict');
const test = require('node:test');
const { documentQuery, mergeWebsiteDocumentResults, searchWebsiteDocuments } = require('../website/documentSearch');

test('website document retrieval uses meaningful adjacent words and defers strict lookups', () => {
  const query = documentQuery('What is the real meaning of the Gāyatrī Mantra?');
  assert.ok(query.terms.includes('gayatri'));
  assert.ok(query.terms.includes('gāyatrī'));
  assert.ok(query.phrases.includes('gāyatrī mantra'));
  assert.ok(!query.phrases.includes('what is'));
  assert.equal(documentQuery('Find the exact quote "The light is in me"'), null);
  assert.equal(documentQuery('Bhagavad Gita Chapter 4 verse 11'), null);
});

test('document candidates are scoped by publication, content type and language', async () => {
  const request = { question: 'What is Gayatri Mantra?', sourceType: 'website_discourses', languages: ['tel'], limit: 35 };
  const pool = { async query(statement) {
    assert.equal(statement.values[0], request.question);
    assert.deepEqual(statement.values[3], ['tel']);
    assert.match(statement.text, /published_on_website/u);
    assert.match(statement.text, /distance|discourse/u);
    assert.match(statement.text, /c\.title_vector @@ p\.value/u);
    assert.ok(statement.query_timeout > 0);
    return { rows: [{ sourceId: 'blog:1', exactTitle: false, score: 2.7 }] };
  } };
  assert.deepEqual(await searchWebsiteDocuments(pool, request), [
    { sourceId: 'blog:1', exactTitle: false, score: 2.7, documentLexical: true },
  ]);
});

test('single native-script terms can match original text within the selected language', async () => {
  const pool = { async query(statement) {
    assert.deepEqual(statement.values, ['దత్తస్వామి', ['tel']]);
    assert.match(statement.text, /strpos\(lower\(normalize\(r\.answer/u);
    assert.match(statement.text, /published_on_website/u);
    return { rows: [{ sourceId: 'qa:telugu', exactTitle: false }] };
  } };
  assert.deepEqual(await searchWebsiteDocuments(pool, { question: 'దత్తస్వామి', sourceType: 'qa', languages: ['tel'] }), [
    { sourceId: 'qa:telugu', exactTitle: false, documentLexical: true, nativeLiteral: 'దత్తస్వామి' },
  ]);
  assert.equal(documentQuery('Gayatri'), null);
});

test('document ranking protects the best passage and keeps its full evidence for shared hits', () => {
  const incumbent = { sourceId: 'qa:first' };
  const middle = { sourceId: 'qa:middle' };
  const shared = { sourceId: 'qa:shared', passageOffset: { start: 4, end: 7, text: 'yes' } };
  const fresh = { sourceId: 'blog:document', documentLexical: true };
  const ranked = mergeWebsiteDocumentResults([incumbent, middle, shared], [{ sourceId: 'qa:shared' }, fresh], 4);
  assert.deepEqual(ranked, [incumbent, shared, middle, fresh]);
});

test('exact document title matches can lead without duplicating deep passage results', () => {
  const passages = Array.from({ length: 15 }, (_, index) => ({ sourceId: `qa:${index}` }));
  const exact = { sourceId: 'qa:12', exactTitle: true, documentLexical: true };
  const ranked = mergeWebsiteDocumentResults(passages, [exact], 15);
  assert.deepEqual(ranked.slice(0, 3), [passages[12], passages[0], passages[1]]);
  assert.equal(new Set(ranked.map(item => item.sourceId)).size, 15);
  assert.deepEqual(ranked.slice(-3), [passages[11], passages[13], passages[14]]);
});
