const assert = require('node:assert/strict');
const test = require('node:test');
const { projectWebsite, tables } = require('../scripts/websiteCorpus');
const { buildDiscoveryTexts } = require('../src/corpusStructure');
const { DISCOURSE_ARCHIVE, matchesSourceType, sourceTypePredicate } = require('../src/sourceScope');
const { embeddingInputHash, embedFromCheckpoint } = require('../src/embeddingCheckpoint');

test('the restored corpus collapses duplicate drafts while retaining discoverable aliases and distinct media', () => {
  const rows = Object.fromEntries(Object.keys(tables).map((table) => [table, []]));
  const repeated = 'A teaching about devotion and knowledge. '.repeat(5);
  rows.blogs.push(
    { id: 'published', title: 'Devotion', author: 'Shri Datta Swami', language: 'english', published: true, content: repeated },
    { id: 'duplicate', title: 'On devotion', author: 'Swami', language_code: 'ENG', published: false, content: '<p>' + repeated + '</p>', dcId: 12 },
    { id: 'new', title: 'Distinct draft', published: false, content: 'Different text' },
    { id: 'retired', title: 'Retired draft', archived: true, content: 'Old text' },
  );
  rows.songs.push(
    { id: 'version-one', title: 'Song', audio_url: 'recording-one', language: 'Telugu' },
    { id: 'version-two', title: 'Song', audio_url: 'recording-two', language: 'Telugu' },
  );
  const { documents, duplicateRecords } = projectWebsite(rows);
  assert.equal(duplicateRecords, 1);
  assert.deepEqual(documents.map((document) => document.document_id).sort(), [
    'blog:new', 'blog:published', 'song:version-one', 'song:version-two',
  ]);
  const canonical = documents.find((document) => document.document_id === 'blog:published');
  assert.deepEqual(canonical.legacy_aliases, ['blog:duplicate', 'discourse:12']);
  assert.match(canonical.question_context, /On devotion/);
  assert.equal(documents.find((document) => document.document_id === 'blog:new').published_on_website, false);
  assert.equal(rows.blogs[1].published, false);
});

test('a structured question keeps its own answer and series chapters retain unique verses', () => {
  const rows = Object.fromEntries(Object.keys(tables).map((table) => [table, []]));
  rows.qna.push({ id: 'collection', qa_id: 7, title: 'Collection', content: 'Original parent copy' });
  rows.qna_questions.push({ id: 'question', qna_id: 'collection', order_index: 1, question_title: 'Specific question',
    question_content: 'Question detail', answer_content: 'Exact answer.' });
  rows.series.push({ id: 'parent', title: 'Series title', author: 'Swami', published: true });
  rows.content_chapters.push({ id: 'chapter', content_id: 'parent', content_type: 'series', title: 'Chapter',
    content: 'First verse.' });
  rows.content_verses.push(
    { id: 'repeated', content_id: 'parent', content_type: 'series', chapter_id: 'chapter', order_index: 1, content: 'First verse.' },
    { id: 'unique', content_id: 'parent', content_type: 'series', chapter_id: 'chapter', order_index: 2, content: 'Second verse.' },
  );
  const { documents } = projectWebsite(rows);
  const qa = documents.find((document) => document.document_id === 'qa:question');
  assert.equal(qa.display_text, 'Exact answer.');
  assert.equal(qa.question_context, 'Question detail');
  assert.ok(qa.legacy_aliases.includes('qa:7'));
  assert.equal(documents.find((document) => document.document_id === 'series-chapter:chapter').display_text, 'First verse.\n\nSecond verse.');
});

test('different structured questions sharing a long answer remain individually searchable', () => {
  const rows = Object.fromEntries(Object.keys(tables).map((table) => [table, []]));
  rows.qna.push({ id: 'parent', title: 'Questions' });
  const answer = 'A complete teaching answering more than one question. '.repeat(4);
  rows.qna_questions.push(
    { id: 'one', qna_id: 'parent', order_index: 1, question_title: 'Devotion', question_content: 'Why practise devotion?', answer_content: answer },
    { id: 'two', qna_id: 'parent', order_index: 2, question_title: 'Devotion', question_content: 'When should I practise?', answer_content: answer },
    { id: 'one-copy', qna_id: 'parent', order_index: 3, question_title: 'Devotion', question_content: 'Why practise devotion?', answer_content: answer },
  );
  const { documents, duplicateRecords } = projectWebsite(rows);
  assert.equal(duplicateRecords, 1);
  assert.deepEqual(documents.map((record) => record.document_id).sort(), ['qa:one', 'qa:two']);
  assert.ok(documents.find((record) => record.document_id === 'qa:one').legacy_aliases.includes('qa:one-copy'));
  assert.equal(documents.find((record) => record.document_id === 'qa:two').question_context, 'When should I practise?');
});

test('an explicitly titled single Q&A uses its question and answer and absorbs an exact daily quote copy', () => {
  const rows = Object.fromEntries(Object.keys(tables).map((table) => [table, []]));
  const question = 'What is the purpose of the lesson?';
  const answer = 'The purpose is to clarify the concept.';
  rows.discourses.push(
    { id: 'original', title: 'QA nov 2026 8th', content: '<p>“' + question + ' ' + answer + '”</p>' },
    { id: 'regular', title: 'Teaching', content: question + ' ' + answer + ' An illustration follows.' },
  );
  rows.daily_quotes.push({ id: 'copy', quote_text: question + ' ' + answer });
  const { documents, duplicateRecords } = projectWebsite(rows);
  assert.equal(duplicateRecords, 1);
  const pair = documents.find((document) => document.document_id === 'qa-discourse:original');
  assert.equal(pair.title, question);
  assert.equal(pair.display_text, answer);
  assert.equal(pair.source_type, 'qa');
  assert.deepEqual(pair.legacy_aliases, ['discourse:original', 'quote:copy']);
  assert.equal(documents.find((document) => document.document_id === 'discourse:regular').title, 'Teaching');
});

test('a rebuild checkpoint returns saved vectors only for the exact embedding inputs', async () => {
  const client = {
    async query(_sql, [digest, keys, dimension]) {
      assert.equal(digest, 'model-identity');
      assert.equal(dimension, 2);
      assert.ok(keys.includes(embeddingInputHash('saved')));
      return { rows: [{ input_hash: embeddingInputHash('saved'), embedding: '[1,0]' }] };
    },
  };
  const result = await embedFromCheckpoint(client, {
    digest: 'model-identity',
    dimension: 2,
    options: { texts: ['saved', 'new', 'saved'] },
    async embed({ texts }) {
      assert.deepEqual(texts, ['new']);
      return [[0, 1]];
    },
  });
  assert.deepEqual(result, { vectors: [[1, 0], [0, 1], [1, 0]], reused: 2 });
});

test('reference text is searchable while remaining outside the answer evidence pipeline', () => {
  const hits = buildDiscoveryTexts({
    sourceId: 'book:1', question: 'Book title', answer: 'Book description',
    metadata: { source_type: 'book', reference_only: true },
  }, { units: [], ignored: [] });
  assert.deepEqual(hits.map(({ text, kind, answerUnitId }) => [text, kind, answerUnitId]), [
    ['Book title', 'title', null], ['Book description', 'reference', null],
  ]);
  assert.match(sourceTypePredicate('r', 'series'), /= 'series'$/u);
  assert.equal(sourceTypePredicate('r', 'all'), 'true');
});

test('the discourse archive includes migrated sources while other filters keep their canonical types', () => {
  const migratedQa = { source_id: 'qa:1', metadata: { source_type: 'qa', legacy_aliases: ['discourse:1'] } };
  assert.equal(matchesSourceType(DISCOURSE_ARCHIVE, migratedQa), true);
  assert.equal(matchesSourceType('qa', migratedQa), true);
  assert.equal(matchesSourceType('blog', migratedQa), false);
  assert.equal(matchesSourceType(DISCOURSE_ARCHIVE, { sourceType: 'blog', fromDiscourse: true }), true);
  assert.equal(matchesSourceType(DISCOURSE_ARCHIVE, { sourceId: 'discourse:2' }), true);
  assert.equal(matchesSourceType(DISCOURSE_ARCHIVE, { sourceType: 'qa', metadata: { legacy_aliases: ['qa:1'] } }), false);
  assert.match(sourceTypePredicate('r', DISCOURSE_ARCHIVE), /legacy\.id LIKE 'discourse:%'/u);
});
