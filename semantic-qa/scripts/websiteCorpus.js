const { htmlToPlainText } = require('./importUniversalQa');
const { parseAnswerUnits, sha256 } = require('../src/corpusStructure');

const content = {
  blogs: ['blog', 'id title content author language language_code published archived deleted_at slug published_at created_at "dcId"'],
  books: ['book', 'id title description author language language_code published archived deleted_at slug published_at created_at pdf_url'],
  discourses: ['discourse', 'id title content discourse_type language language_code published archived deleted_at slug published_at created_at'],
  events: ['event', 'id title description language language_code published archived deleted_at slug created_at event_date'],
  learning_paths: ['learning_path', 'id title description published slug created_at deleted_at'],
  miracles: ['miracle', 'id title content language language_code published archived deleted_at slug published_at created_at "dcId"'],
  songs: ['song', 'id title lyrics synced_lyrics audio_url language language_code published archived deleted_at slug created_at composer'],
  daily_quotes: ['quote', 'id quote_text author is_active created_at'],
  playlists: ['playlist', 'id name description is_active created_at'],
  testimonials: ['testimonial', 'id badge_text full_testimonial short_quote published archived created_at deleted_at'],
};
const tables = {
  ...Object.fromEntries(Object.entries(content).map(([table, [, columns]]) => [table, columns])),
  qna: 'id qa_id dc_id title content introduction brief_question language language_code published archived deleted_at slug published_at created_at',
  qna_questions: 'id qna_id order_index question_title question_content answer_content',
  qna_entries: 'id collection_id question_heading question_content answer_content',
  series: 'id title description content author language language_code published archived deleted_at slug published_at created_at',
  content_parts: 'id title',
  content_chapters: 'id content_id content_type part_id title content',
  content_verses: 'id content_id content_type chapter_id order_index content',
  '"tblLyrics"': 'id english telugu',
  forum_threads: 'id title content is_flagged deleted_at',
  forum_comments: 'id thread_id content is_flagged deleted_at',
};
const mapping = {
  schema: 'semantic_source', table: 'corpus_documents', idColumn: 'document_id',
  questionColumn: 'title', answerColumn: 'display_text', groupColumn: 'source_group',
  orderColumn: '', metadataColumns: [
    'source_type', 'source_table', 'original_record_id', 'question_context', 'language', 'author',
    'record_date', 'published_on_website', 'reference_only', 'legacy_aliases',
  ],
};
const languageCodes = {
  en: 'ENG', eng: 'ENG', english: 'ENG', te: 'TEL', tel: 'TEL', telugu: 'TEL',
  ml: 'MAM', mal: 'MAM', mam: 'MAM', malayalam: 'MAM', hi: 'HIN', hin: 'HIN', hindi: 'HIN',
  sa: 'SAN', san: 'SAN', sanskrit: 'SAN', ta: 'TAM', tam: 'TAM', tamil: 'TAM',
};
const teachingAuthor = /^(?:(?:(?:his\s+holiness|h\.?\s*h\.?|parama\s+pujya|pujya)\s+)?(?:(?:shri|sri|shree)\s+)?(?:datta\s*)?swami(?:ji)?)$/iu;
const authority = ['qa', 'series', 'discourse', 'blog', 'miracle'];

function normalized(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function unquote(text) {
  return text.replace(/^(?:“([\s\S]+)”|"([\s\S]+)")$/u, (_, curly, straight) => curly ?? straight).trim();
}

function splitStandaloneQuestion(row) {
  if (row.discourse_type !== 'qa' && !/^q\s*&?\s*a(?:\s|$)/iu.test(htmlToPlainText(row.title))) return null;
  const body = unquote(htmlToPlainText(row.content));
  const match = /^(?<question>(?:what|why|how|when|where|who|which|can|could|does|do|is|are|should)\b[^?\n]{6,230}\?)\s+(?<answer>[\s\S]+)$/iu.exec(body);
  if (!match || match.groups.answer.includes('?')) return null;
  return { ...match.groups, signature: normalized(body) };
}

function questionHeading(value) {
  const title = htmlToPlainText(value);
  return title.replace(/^(?:question|q\.?)\s*\d+\s*[:.)-]\s*(?=\S)/iu, '');
}

function combine(...values) {
  const unique = new Map();
  for (const raw of values.flat()) {
    const clean = htmlToPlainText(raw);
    if (clean && !unique.has(normalized(clean))) unique.set(normalized(clean), clean);
  }
  return [...unique.values()].join('\n\n');
}

function eligible(row) {
  return !row.archived && !row.deleted_at && row.is_active !== false && !row.is_flagged &&
    !normalized(row.slug).includes('to-be-deleted');
}

function group(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row[key])) groups.set(row[key], []);
    groups.get(row[key]).push(row);
  }
  return groups;
}

function deduplicate(documents, { mergeDiscovery = true } = {}) {
  const order = (type) => authority.includes(type) ? authority.indexOf(type) : authority.length;
  const sorted = [...documents].sort((a, b) =>
    Number(b.published_on_website === true) - Number(a.published_on_website === true) ||
    order(a.source_type) - order(b.source_type) ||
    Number(b.source_table === 'qna_questions') - Number(a.source_table === 'qna_questions') ||
    a.document_id.localeCompare(b.document_id));
  const byContent = new Map();
  const byQuestionAndAnswer = new Map();
  const result = [];
  for (const item of sorted) {
    const text = normalized(item.display_text);
    const title = normalized(item.title);
    const contentKey = sha256(JSON.stringify(item.media_identity
      ? [item.source_type, item.language, item.media_identity, text]
      : text.length >= 100 && text !== title ? [item.language, text] : [item.source_type, item.language, title, text]));
    const questionKey = item.question_identity != null
      ? sha256(JSON.stringify([item.language, title, normalized(item.question_identity), text])) : null;
    const match = questionKey ? byQuestionAndAnswer.get(questionKey) : byContent.get(contentKey);
    if (match) {
      match.legacy_aliases.push(item.document_id, ...item.legacy_aliases);
      if (mergeDiscovery) match.question_context = combine(match.question_context, item.title, item.question_context);
      continue;
    }
    const canonical = { ...item, legacy_aliases: [...item.legacy_aliases] };
    result.push(canonical);
    if (questionKey) byQuestionAndAnswer.set(questionKey, canonical);
    if (!byContent.has(contentKey)) byContent.set(contentKey, canonical);
  }
  const usedIds = new Set(result.map((item) => item.document_id));
  for (const item of result) {
    item.legacy_aliases = item.legacy_aliases.filter((alias) => {
      if (usedIds.has(alias)) return false;
      usedIds.add(alias);
      return true;
    });
  }
  return { documents: result, duplicateRecords: documents.length - result.length };
}

function projectWebsite(rows, options) {
  const documents = [];
  const add = (type, table, row, details = {}) => {
    const parent = details.parent || row;
    const text = combine(details.body ?? row.content ?? row.description);
    const title = htmlToPlainText(details.title ?? row.title ?? row.name) || text.split('\n')[0].slice(0, 160);
    if (!title) return;
    const documentId = (details.prefix || type) + ':' + row.id;
    const code = normalized(parent.language_code || parent.language);
    const language = languageCodes[code] || code.toUpperCase();
    const author = details.teaching ? 'Swami' : htmlToPlainText(parent.author || parent.composer);
    const question = [title, details.context].filter(Boolean).join('\n\n');
    const referenceOnly = !details.teaching || !text ||
      !parseAnswerUnits({ text, question, author, language, sourceId: documentId, sourceType: type }).units.length;
    documents.push({
      document_id: documentId, source_group: documentId, title, display_text: text || title,
      source_type: type, source_table: table, original_record_id: String(row.id), language, author,
      question_context: details.context || '', reference_only: referenceOnly, legacy_aliases: details.aliases || [],
      record_date: parent.published_at || parent.event_date || parent.created_at || null,
      published_on_website: parent.published ?? null, media_identity: details.mediaIdentity,
      question_identity: details.questionIdentity,
    });
  };

  const standalone = new Map();
  const linkedQuotes = new Set();
  for (const row of rows.discourses.filter(eligible)) {
    const pair = splitStandaloneQuestion(row);
    if (!pair) continue;
    const quotes = rows.daily_quotes.filter((quote) => eligible(quote) &&
      normalized(unquote(htmlToPlainText(quote.quote_text))) === pair.signature);
    standalone.set(row.id, { ...pair, aliases: quotes.map((quote) => 'quote:' + quote.id) });
    quotes.forEach((quote) => linkedQuotes.add(quote.id));
  }

  for (const [table, [type]] of Object.entries(content)) {
    for (const row of rows[table].filter(eligible)) {
      if (table === 'daily_quotes' && linkedQuotes.has(row.id)) continue;
      const pair = table === 'discourses' ? standalone.get(row.id) : null;
      if (pair) {
        add('qa', table, row, {
          prefix: 'qa-discourse', title: pair.question, body: pair.answer, teaching: true,
          questionIdentity: pair.question, aliases: ['discourse:' + row.id, ...pair.aliases],
        });
        continue;
      }
      let body = row.content ?? row.description;
      let title = row.title || row.name;
      if (table === 'discourses' && /^qa\s+retest\d*\b/iu.test(title)) {
        const { units } = parseAnswerUnits({ text: htmlToPlainText(body), author: 'Swami' });
        const heading = units.length === 1 && units[0].text.match(/^[^.!?\n]{12,175}[.!]/u);
        if (heading) title = heading[0];
      }
      if (table === 'daily_quotes') {
        body = row.quote_text;
        title = htmlToPlainText(body).slice(0, 150);
      }
      if (table === 'testimonials') {
        body = row.full_testimonial || row.short_quote;
        title = row.badge_text || 'Testimonial';
      }
      if (table === 'songs') {
        const timed = Array.isArray(row.synced_lyrics) ? row.synced_lyrics : [];
        const embedded = timed.flatMap((line) => [line?.text || line?.lyrics, line?.english, line?.telugu]);
        // The site's lyrics import maps the legacy timed lyrics to this recording.
        if (row.id === 'd7846a79-16b4-414d-a6f7-8bae6eec6a2b' && !row.lyrics && !embedded.some(Boolean)) {
          embedded.push(...rows['"tblLyrics"'].sort((a, b) => a.id - b.id).flatMap((line) => [line.english, line.telugu]));
        }
        body = combine(row.lyrics, embedded);
      }
      const teaching = table === 'discourses' || (['blogs', 'daily_quotes'].includes(table) && teachingAuthor.test(row.author));
      add(type, table, row, {
        title, body, teaching, aliases: row.dcId ? ['discourse:' + row.dcId] : [],
        mediaIdentity: table === 'songs' ? row.audio_url || row.id : table === 'books' ? row.pdf_url || row.id : '',
      });
    }
  }

  const qaParents = new Map(rows.qna.map((row) => [row.id, row]));
  const questions = group(rows.qna_questions, 'qna_id');
  for (const row of rows.qna.filter(eligible)) {
    const children = (questions.get(row.id) || []).sort((a, b) => a.order_index - b.order_index);
    const aliases = [row.qa_id && 'qa:' + row.qa_id, row.dc_id && 'discourse:' + row.dc_id, 'qa:' + row.id].filter(Boolean);
    if (!children.length) add('qa', 'qna', row, { aliases, teaching: true, context: combine(row.brief_question, row.introduction) });
    for (const [index, child] of children.entries()) {
      add('qa', 'qna_questions', child, {
        parent: row, title: questionHeading(child.question_title) || htmlToPlainText(child.question_content), body: child.answer_content, teaching: true,
        questionIdentity: htmlToPlainText(child.question_content),
        context: combine(child.question_content, index === 0 ? [row.brief_question, row.introduction] : []),
        aliases: index === 0 ? aliases : [],
      });
    }
  }
  for (const entry of rows.qna_entries) {
    const parent = qaParents.get(entry.collection_id);
    if (parent && !eligible(parent)) continue;
    add('qa', 'qna_entries', entry, {
      parent: parent || entry, prefix: 'qa-entry', teaching: true,
      title: htmlToPlainText(entry.question_heading) || htmlToPlainText(entry.question_content),
      body: entry.answer_content, context: combine(entry.question_content),
    });
  }

  const chapters = group(rows.content_chapters.filter((row) => row.content_type === 'series'), 'content_id');
  const verses = group(rows.content_verses.filter((row) => row.content_type === 'series'), 'chapter_id');
  const parts = new Map(rows.content_parts.map((row) => [row.id, row.title]));
  for (const parent of rows.series.filter(eligible)) {
    const teaching = teachingAuthor.test(parent.author);
    add('series', 'series', parent, { body: combine(parent.content, parent.description), teaching: teaching && !!htmlToPlainText(parent.content) });
    for (const chapter of chapters.get(parent.id) || []) {
      const chapterText = htmlToPlainText(chapter.content);
      const normalizedChapter = normalized(chapterText);
      const chapterVerses = (verses.get(chapter.id) || []).filter((row) => row.content_id === parent.id)
        .sort((a, b) => a.order_index - b.order_index).map((row) => htmlToPlainText(row.content))
        .filter((text) => !normalizedChapter.includes(normalized(text)));
      add('series', 'content_chapters', chapter, {
        parent, prefix: 'series-chapter', teaching,
        title: combine(parent.title, parts.get(chapter.part_id), chapter.title).replace(/\n\n/g, ' · '),
        body: combine(chapterText, chapterVerses),
      });
    }
  }

  const comments = group(rows.forum_comments.filter(eligible), 'thread_id');
  for (const thread of rows.forum_threads.filter(eligible)) {
    add('community', 'forum_threads', thread, { body: combine(thread.content, (comments.get(thread.id) || []).map((row) => row.content)) });
  }
  const result = deduplicate(documents, options);
  return { ...result, duplicateRecords: result.duplicateRecords + linkedQuotes.size };
}

module.exports = { deduplicate, mapping, projectWebsite, tables };
