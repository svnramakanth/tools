const { sourceTypePredicate } = require('../src/sourceScope');
const { requiresWebsiteLiteralLookup } = require('./distanceRanking');
const { resolveIastWord } = require('./iastVocabulary');

const unicodeWords = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

function tokenizeIastQuery(question) {
  if (requiresWebsiteLiteralLookup(question)) return null;
  const input = question.normalize('NFC').toLowerCase().trim().replace(/[?!.,]+$/u, '');
  if (!/^[\p{Script=Latin}\p{M}]+(?:\s+[\p{Script=Latin}\p{M}]+){0,15}$/u.test(input)) return null;
  return input.split(/\s+/u);
}

function resolveIastQuery(words, vocabulary) {
  const resolved = words.map(word => resolveIastWord(word, vocabulary));
  const runs = [];
  for (let index = 0; index < words.length; index++) {
    const entry = resolved[index];
    if (!entry || entry.ambiguous) continue;
    if (runs.at(-1)?.end === index) {
      runs.at(-1).end++;
    } else {
      runs.push({ start: index, end: index + 1 });
    }
  }
  const run = runs.filter(({ start, end }) => (start === 0 && end === words.length)
    || resolved.slice(start, end).some(entry => entry.needsConversion))
    .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
  if (!run) return null;
  const complete = run.start === 0 && run.end === words.length;
  // For a longer question, use an attested phrase as supporting evidence.
  const phrase = resolved.slice(run.start, run.end);
  const input = words.slice(run.start, run.end).join(' ');
  const groups = phrase.map(entry => new Set(entry.terms));
  const tsquery = groups.map(group => `(${[...group].map(word => `'${word}'`).join(' | ')})`).join(' <-> ');
  const documentCount = group => [...group].reduce((sum, word) => sum + vocabulary.counts.get(word), 0);
  const anchor = [...groups.slice().sort((a, b) => documentCount(a) - documentCount(b))[0]];
  return { groups, complete, input, tsquery, anchor };
}

function findMatches(text, groups) {
  const words = [...text.matchAll(unicodeWords)].map(match => ({
    word: match[0], key: match[0].normalize('NFC').toLowerCase(), start: match.index, end: match.index + match[0].length,
  }));
  const matches = [];
  for (let i = 0; i <= words.length - groups.length; i++) {
    if (!groups[0].has(words[i].key)) continue;
    const phrase = words.slice(i, i + groups.length);
    if (!phrase.every((word, j) => groups[j].has(word.key)
      && (!j || /^\s+$/u.test(text.slice(phrase[j - 1].end, word.start))))) continue;
    matches.push({ start: phrase[0].start, end: phrase.at(-1).end, text: text.slice(phrase[0].start, phrase.at(-1).end) });
  }
  return matches;
}

function matchingPreviews(text, matches) {
  if (!matches.length) return [];
  const previews = [];
  let cursor = 0;
  for (const { segment, index } of sentences.segment(text)) {
    if (previews.length === 3 || cursor === matches.length) break;
    const end = index + segment.length;
    while (cursor < matches.length && matches[cursor].start < end && previews.length < 3) {
      const match = matches[cursor++];
      // A phrase can cross a hard wrapping boundary recognized by the segmenter.
      const left = segment.length <= 380 ? index : Math.max(index, match.start - 120, previews.at(-1)?.right || 0);
      const right = segment.length <= 380 ? Math.max(end, match.end) : Math.min(text.length, match.end + 150);
      if (previews.at(-1)?.right >= match.end) continue;
      previews.push({ right, text: `${left > index ? '…' : previews.length ? '… ' : ''}${text.slice(left, right).trim()}${right < end ? '…' : ''}` });
    }
  }
  return previews.map(preview => preview.text);
}

function collectIastResults(rows, query, limit) {
  const matches = rows.map(row => {
    const title = findMatches(row.question, query.groups);
    const context = row.context ? findMatches(row.context, query.groups) : [];
    const body = findMatches(row.answer, query.groups);
    return { row, title, context, body, matches: [...title, ...context, ...body] };
  }).filter(item => item.matches.length);
  return matches.map(({ row, title, context, body, matches: occurrences }) => {
    const matchingPassages = [...new Set([...matchingPreviews(row.answer, body), ...matchingPreviews(row.context, context)])].slice(0, 3);
    const highlightTerms = [...new Set([...title.map(match => match.text),
      ...occurrences.map(match => match.text).filter(text => matchingPassages.some(preview => preview.includes(text)))])];
    const exact = occurrences.some(match => match.text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ') === query.input);
    return { sourceId: row.source_id, source: row, matchingPassages, highlightTerms,
      score: (title.length ? 10 : 0) + Math.min(body.length + context.length, 9) + (exact ? 0.5 : 0) };
  }).sort((a, b) => b.score - a.score || a.sourceId.localeCompare(b.sourceId)).slice(0, limit);
}

async function searchWebsiteIast(pool, query, { sourceType, languages, dateFrom, dateTo, sort, limit }) {
  const { rows } = await pool.query({
    text: `
      WITH anchor_hits AS MATERIALIZED (
        SELECT DISTINCT hit.source_id
        FROM unnest($7::text[]) variant(word)
        CROSS JOIN LATERAL (
          SELECT source_id FROM semantic_qa.records
          WHERE search_vector @@ plainto_tsquery('simple', variant.word)
          OFFSET 0
        ) hit
      ), candidates AS MATERIALIZED (
        SELECT r.source_id, r.question, r.answer, r.metadata,
          CASE WHEN $5 = 'relevance' THEN ts_rank_cd(r.search_vector, $1::tsquery, 32) END AS lexical_rank
        FROM anchor_hits JOIN semantic_qa.records r USING (source_id)
        WHERE r.search_vector @@ $1::tsquery AND ${sourceTypePredicate('r', sourceType)}
          AND (cardinality($2::text[]) = 0 OR lower(r.metadata->>'language') = ANY($2::text[]))
          AND ($3::text IS NULL OR left(r.metadata->>'record_date', 10) >= $3)
          AND ($4::text IS NULL OR left(r.metadata->>'record_date', 10) <= $4)
      )
      SELECT r.source_id, r.question, r.answer, r.metadata, l.href,
        coalesce(r.metadata->>'question_context', r.metadata->>'source_context', '') AS context
      FROM candidates r
      JOIN semantic_source.usp_live_documents l ON l.source_table=r.metadata->>'source_table'
        AND l.origin=r.metadata->>'original_record_id' AND l.source_revision=r.metadata->>'source_revision'
      ORDER BY CASE WHEN $5 = 'newest' THEN r.metadata->>'record_date' END DESC NULLS LAST,
        CASE WHEN $5 = 'oldest' THEN r.metadata->>'record_date' END ASC NULLS LAST,
        r.lexical_rank DESC NULLS LAST, r.source_id
      LIMIT $6
    `,
    values: [query.tsquery, languages, dateFrom ?? null, dateTo ?? null, sort, limit * 2, query.anchor],
    query_timeout: 2500,
  });
  return collectIastResults(rows, query, sort === 'relevance' ? limit : limit * 2);
}

function mergeIastEvidence(ranked, matches, limit) {
  const bySource = new Map(matches.map(item => [item.sourceId, item]));
  const existing = new Set(ranked.map(item => item.sourceId));
  const supplemental = matches.filter(item => !existing.has(item.sourceId)).slice(0, 3);
  const results = ranked.map(item => {
    const match = bySource.get(item.sourceId);
    return match ? { ...item, highlightTerms: match.highlightTerms, matchingPassages: match.matchingPassages } : item;
  });
  results.splice(3, 0, ...supplemental);
  return results.slice(0, limit);
}

module.exports = { tokenizeIastQuery, resolveIastQuery, collectIastResults, searchWebsiteIast, mergeIastEvidence };
