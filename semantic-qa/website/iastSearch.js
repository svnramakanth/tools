const { sourceTypePredicate } = require('../src/sourceScope');
const { requiresWebsiteLiteralLookup } = require('./distanceRanking');
const { resolveIastWord, spellingKey } = require('./iastVocabulary');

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
  const coversQuery = resolved.every(Boolean);
  if (coversQuery) {
    runs.push({ start: 0, end: words.length });
  } else {
    for (let index = 0; index < words.length; index++) {
      const entry = resolved[index];
      if (!entry || entry.ambiguous) continue;
      if (runs.at(-1)?.end === index) {
        runs.at(-1).end++;
      } else {
        runs.push({ start: index, end: index + 1 });
      }
    }
  }
  const run = runs.filter(({ start, end }) => (start === 0 && end === words.length)
    || resolved.slice(start, end).some(entry => entry.needsConversion))
    .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
  if (!run) return null;
  const complete = coversQuery && !resolved.some(entry => entry.ambiguous);
  // For a longer question, use an attested phrase as supporting evidence.
  const phrase = resolved.slice(run.start, run.end);
  const inputWords = words.slice(run.start, run.end);
  const input = inputWords.join(' ');
  const groups = phrase.map(entry => new Set(entry.terms));
  const toTsquery = terms => terms.map(group => `(${[...group].map(word => `'${word}'`).join(' | ')})`).join(' <-> ');
  const tsquery = toTsquery(groups);
  const primary = groups.map((group, index) => [...group].filter(word => spellingKey(word) === spellingKey(inputWords[index])));
  const primaryQuery = primary.every(group => group.length) ? toTsquery(primary) : null;
  const documentCount = group => [...group].reduce((sum, word) => sum + vocabulary.counts.get(word), 0);
  const anchor = [...groups.slice().sort((a, b) => documentCount(a) - documentCount(b))[0]];
  return { groups, complete, coversQuery, input, tsquery, primaryQuery, anchor };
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
  const surface = match => match.text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ');
  const inputKey = spellingKey(query.input);
  const exact = matches => matches.some(match => surface(match) === query.input);
  const matches = rows.flatMap(row => {
    const title = findMatches(row.question, query.groups);
    const context = row.context ? findMatches(row.context, query.groups) : [];
    const body = findMatches(row.answer, query.groups);
    if (!title.length && !context.length && !body.length) return [];
    const primaryAnswerMatch = body.some(match => spellingKey(surface(match)) === inputKey);
    const directAnswerScore = exact(body) ? 18 : primaryAnswerMatch ? 14 : 0;
    const score = (body.length ? 20 + Math.min(body.length, 6) : 0) + directAnswerScore
      + (title.length ? 4 : 0) + (exact(title) ? 2 : 0) + (context.length ? 1 : 0);
    return [{ row, title, context, body, primaryAnswerMatch, score }];
  }).sort((a, b) => b.score - a.score || (b.row.lexicalRank || 0) - (a.row.lexicalRank || 0)
    || a.row.source_id.localeCompare(b.row.source_id)).slice(0, limit);
  const maxScore = Math.max(1, matches[0]?.score || 1);
  return matches.map(({ row, title, context, body, primaryAnswerMatch, score }) => {
    const matchingPassages = [...new Set([...matchingPreviews(row.answer, body), ...matchingPreviews(row.context, context)])].slice(0, 3);
    const highlightTerms = [...new Set([...title.map(match => match.text),
      ...[...context, ...body].map(match => match.text).filter(text => matchingPassages.some(preview => preview.includes(text)))])];
    return {
      sourceId: row.source_id, source: row, matchingPassages, highlightTerms,
      answerMatch: body.length > 0, primaryAnswerMatch, score,
      relevanceScore: Number(Math.max(0.01, Math.min(1, score / maxScore)).toFixed(4)),
    };
  });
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
          CASE WHEN $5 = 'relevance' THEN
            ts_rank_cd(ARRAY[1, 0.2, 0.15, 0.4]::real[], r.search_vector, $1::tsquery, 32)
            + coalesce(2 * ts_rank_cd(ARRAY[1, 0.2, 0.15, 0.4]::real[], r.search_vector, $8::tsquery, 32), 0)
          END AS lexical_rank
        FROM anchor_hits JOIN semantic_qa.records r USING (source_id)
        WHERE r.search_vector @@ $1::tsquery AND ${sourceTypePredicate('r', sourceType)}
          AND (cardinality($2::text[]) = 0 OR lower(coalesce(r.metadata->>'language', '')) = ANY($2::text[])
            OR ('eng' = ANY($2::text[]) AND coalesce(trim(r.metadata->>'language'), '') = ''))
          AND ($3::text IS NULL OR left(r.metadata->>'record_date', 10) >= $3)
          AND ($4::text IS NULL OR left(r.metadata->>'record_date', 10) <= $4)
      )
      SELECT r.source_id, r.question, r.answer, r.metadata, l.href, r.lexical_rank AS "lexicalRank",
        coalesce(r.metadata->>'question_context', r.metadata->>'source_context', '') AS context
      FROM candidates r
      JOIN semantic_source.usp_live_documents l ON l.source_table=r.metadata->>'source_table'
        AND l.origin=r.metadata->>'original_record_id'
      ORDER BY CASE WHEN $5 = 'newest' THEN r.metadata->>'record_date' END DESC NULLS LAST,
        CASE WHEN $5 = 'oldest' THEN r.metadata->>'record_date' END ASC NULLS LAST,
        r.lexical_rank DESC NULLS LAST, r.source_id
      LIMIT $6
    `,
    values: [query.tsquery, languages, dateFrom ?? null, dateTo ?? null, sort, limit * 2, query.anchor, query.primaryQuery],
    query_timeout: 2500,
  });
  return collectIastResults(rows, query, sort === 'relevance' ? limit : limit * 2);
}

function mergeIastEvidence(ranked, matches, limit, preferAnswer = false) {
  const bySource = new Map(matches.map(item => [item.sourceId, item]));
  const existing = new Set(ranked.map(item => item.sourceId));
  const supplemental = matches.filter(item => item.answerMatch && !existing.has(item.sourceId));
  const results = ranked.map(item => {
    const match = bySource.get(item.sourceId);
    if (!match) return item;
    const nextPassages = match.matchingPassages?.length && (preferAnswer || !item.matchingPassages?.length)
      ? match.matchingPassages
      : item.matchingPassages;
    const nextTerms = preferAnswer || !item.highlightTerms?.length
      ? match.highlightTerms
      : [...new Set([...(item.highlightTerms || []), ...(match.highlightTerms || [])])];
    return { ...item, highlightTerms: nextTerms, matchingPassages: nextPassages,
      answerMatch: match.answerMatch, primaryAnswerMatch: match.primaryAnswerMatch };
  });
  if (preferAnswer) {
    const verified = [...results.filter(item => item.answerMatch), ...supplemental];
    const firstPrimaryAnswer = verified.findIndex(item => item.primaryAnswerMatch);
    if (firstPrimaryAnswer >= 0) {
      if (!results[0]?.answerMatch && firstPrimaryAnswer > 0) verified.unshift(...verified.splice(firstPrimaryAnswer, 1));
      return [...verified, ...results.filter(item => !item.answerMatch)].slice(0, limit);
    }
  }
  results.splice(3, 0, ...supplemental.slice(0, 3));
  return results.slice(0, limit);
}

module.exports = { tokenizeIastQuery, resolveIastQuery, collectIastResults, searchWebsiteIast, mergeIastEvidence };
