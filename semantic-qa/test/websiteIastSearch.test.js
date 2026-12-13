const assert = require('node:assert/strict');
const { test } = require('node:test');
const { iastQuery, collectIastResults, searchWebsiteIast } = require('../website/iastSearch');

const on = (source_id, answer, context = '', question = 'A spiritual discourse') => ({ source_id, question, answer, context });

test('IAST and Romanized searches retrieve all verified spellings with original excerpts', () => {
  const sources = [
    on('original', 'It is written Parāñci khāni. This explanation gives context. In another passage it is written Paraanchi khaani.'),
    on('plain', 'In the answer the phrase is Paranchi khani.'),
    on('context', 'The senses are outward-looking.', 'The verse reads parāñci\nkhāni.'),
    on('unrelated', 'The document contains panch and Ranchi.'),
    on('different-vowel', 'This unrelated occurrence says parāñcī.'),
  ];
  for (const q of ['Parāñci', 'Para\u0304n\u0303ci', 'Paranchi', 'paraanchi', 'parāñci khāni', 'paranchi khani', 'paraanchi khaani']) {
    const hits = collectIastResults(sources, iastQuery(q), 10);
    assert.deepEqual(hits.filter(item => item.sourceId !== 'different-vowel').map(item => item.sourceId), ['original', 'context', 'plain'], q);
    assert.match(hits[0].matchingPassages.join(' '), /Paraanchi/u, q);
    assert.match(hits[0].highlightTerms.join(' '), /Parāñci.*Paraanchi/u, q);
  }
  assert.ok(!collectIastResults(sources, iastQuery('Parāñci'), 10).some(item => item.sourceId === 'different-vowel'));
});

test('aliases require matching IAST evidence and respect phrase boundaries', () => {
  assert.equal(iastQuery('caste system'), null);
  assert.equal(iastQuery('"parāñci khāni"'), null);
  assert.deepEqual(collectIastResults([on('english', 'We dance.')], iastQuery('dance'), 10), []);
  assert.deepEqual(collectIastResults([on('split', 'Khāni.', '', 'Parāñci'),
    on('distant', 'Parāñci is a term. Khāni is another.')], iastQuery('parāñci khāni'), 10), []);
});

test('website IAST query checks the live revision and applies filters before the result cap', async () => {
  const query = iastQuery('paranchi');
  const pool = { async query(request) {
    assert.match(request.text, /r.search_vector @@ \$1::tsquery/);
    assert.match(request.text, /l.source_revision=r.metadata->>'source_revision'/);
    assert.match(request.text, /source_type/);
    assert.deepEqual(request.values, [query.tsquery, ['eng'], '2023-01-01', '2025-01-01', 'relevance', 20, query.anchor, false]);
    return { rows: [on('answer', 'Parāñci.')] };
  } };
  const hits = await searchWebsiteIast(pool, query, {
    sourceType: 'qa', languages: ['eng'], dateFrom: '2023-01-01', dateTo: '2025-01-01', sort: 'relevance', limit: 10,
  });
  assert.equal(hits[0].sourceId, 'answer');
});
