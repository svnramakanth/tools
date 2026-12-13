const { foldDiacritics } = require('../src/spiritualEquivalents');
const { sourceTypePredicate } = require('../src/sourceScope');
const { requiresWebsiteLiteralLookup } = require('./distanceRanking');

const iastMark = /[āīūṛṝḷḹṅñṭḍṇśṣṃṁḥ]/u;
const palatal = /nch?(?=[aeiouāīū])/gu;
const unicodeWords = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
const longVowels = { a: 'ā', i: 'ī', u: 'ū' };
const verifiedPalatal = text => text.normalize('NFC').toLowerCase().includes('ñc');

// Enumerate reversible spellings of the ñc cluster. This is a transliteration rule,
// independent of English edit distance. Other IAST tokens retain their consonants.
function variants(word) {
  const folded = foldDiacritics(word);
  const doubled = word.replace(/[āīū]/gu, vowel => foldDiacritics(vowel).repeat(2));
  const alternates = new Set([word, folded, doubled, foldDiacritics(doubled)]);
  const marked = iastMark.test(word);
  const normalized = word.replace(palatal, 'ñc').replace(/ñch/gu, 'ñc');
  const units = normalized.match(/ñc|aa|ii|uu|./gu);
  const options = units.map(unit => {
    if (unit === 'ñc') return ['ñc', 'nch', 'nc', 'ñch'];
    const plain = foldDiacritics(unit[0]);
    if (!longVowels[plain] || (marked && unit === plain)) return [unit];
    return [plain, longVowels[plain], plain.repeat(2)];
  });
  if (options.reduce((count, choices) => count * choices.length, 1) > 384) return alternates;
  let spellings = [''];
  for (const unit of options) spellings = spellings.flatMap(prefix => unit.map(value => prefix + value));
  for (const spelling of spellings) alternates.add(spelling);
  return alternates;
}

function iastQuery(question) {
  if (requiresWebsiteLiteralLookup(question)) return null;
  const input = question.normalize('NFC').toLowerCase().trim().replace(/[?!.,]+$/u, '');
  if (!/^[\p{Script=Latin}\p{M}]+(?:\s+[\p{Script=Latin}\p{M}]+){0,3}$/u.test(input)) return null;
  const words = input.split(/\s+/u);
  if (words.some(word => word.length > 32)) return null;
  const marked = words.some(word => iastMark.test(word));
  const palatalIndex = words.findIndex(word => word.length >= 5 && (Boolean(word.match(palatal)) || verifiedPalatal(word)));
  if (!marked && palatalIndex < 0) return null;
  const groups = words.map(variants);
  const tsquery = groups.map(group => `(${[...group].map(word => `'${word}'`).join(' | ')})`).join(' <-> ');
  const anchor = [...groups[palatalIndex >= 0 ? palatalIndex : words.findIndex(word => iastMark.test(word))]];
  return { groups, marked, tsquery, anchor };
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
  // Ordinary English spellings can include "nc" and "nch". Activate the ASCII
  // alias route only when the current index supplies evidence of an IAST spelling.
  if (!query.marked && !matches.some(item => item.matches.some(match => verifiedPalatal(match.text)))) return [];
  return matches.map(({ row, title, context, body, matches: occurrences }) => {
    const matchingPassages = [...new Set([...matchingPreviews(row.answer, body), ...matchingPreviews(row.context, context)])].slice(0, 3);
    const highlightTerms = [...new Set([...title.map(match => match.text),
      ...occurrences.map(match => match.text).filter(text => matchingPassages.some(preview => preview.includes(text)))])];
    return { sourceId: row.source_id, source: row, matchingPassages, highlightTerms,
      score: (title.length ? 10 : 0) + Math.min(body.length + context.length, 9) };
  }).sort((a, b) => b.score - a.score || a.sourceId.localeCompare(b.sourceId)).slice(0, limit);
}

async function searchWebsiteIast(pool, query, { sourceType, languages, dateFrom, dateTo, sort, limit }) {
  const { rows } = await pool.query({
    text: `
      WITH anchor_hits AS MATERIALIZED (
        SELECT hit.source_id, bool_or(strpos(variant.word, 'ñc') > 0) AS marked_spelling
        FROM unnest($7::text[]) variant(word)
        CROSS JOIN LATERAL (
          SELECT source_id FROM semantic_qa.records
          WHERE search_vector @@ plainto_tsquery('simple', variant.word)
          OFFSET 0
        ) hit
        GROUP BY hit.source_id
      ), candidates AS MATERIALIZED (
        SELECT r.source_id, r.question, r.answer, r.metadata
        FROM anchor_hits JOIN semantic_qa.records r USING (source_id)
        WHERE ($8::boolean OR EXISTS (SELECT 1 FROM anchor_hits WHERE marked_spelling))
          AND r.search_vector @@ $1::tsquery AND ${sourceTypePredicate('r', sourceType)}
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
        CASE WHEN $5 = 'oldest' THEN r.metadata->>'record_date' END ASC NULLS LAST, r.source_id
      LIMIT $6
    `,
    values: [query.tsquery, languages, dateFrom ?? null, dateTo ?? null, sort, limit * 2, query.anchor, query.marked],
    query_timeout: 2500,
  });
  return collectIastResults(rows, query, sort === 'relevance' ? limit : limit * 2);
}

module.exports = { iastQuery, collectIastResults, searchWebsiteIast };
