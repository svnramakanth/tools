const { buildLexicalQuery } = require('../src/core');
const { sourceTypePredicate } = require('../src/sourceScope');
const { foldDiacritics } = require('../src/spiritualEquivalents');
const { isWebsiteNumberedReference, requiresWebsiteLiteralLookup } = require('./distanceRanking');

function documentQuery(question) {
  if (requiresWebsiteLiteralLookup(question) || isWebsiteNumberedReference(question)) return null;
  const surface = question.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) || [];
  const tokens = [...new Set(buildLexicalQuery(question).split(' OR ').filter(Boolean))].slice(0, 24);
  if (surface.length === 1 && surface[0].length >= 3 && /\p{L}/u.test(surface[0]) && !/\p{Script=Latin}/u.test(surface[0])) {
    return { nativeLiteral: surface[0] };
  }
  if (tokens.length < 2) return null;

  const isSignificant = word => tokens.includes(foldDiacritics(word)) || tokens.includes(word);
  const phrases = new Set();
  for (let index = 0; index < surface.length; index++) {
    for (const size of [2, 3]) {
      const phrase = surface.slice(index, index + size);
      if (phrase.length === size && phrase.filter(isSignificant).length >= 2) phrases.add(phrase.join(' '));
    }
  }

  return { terms: [...new Set(tokens.concat(surface.filter(isSignificant)))], phrases: [...phrases].slice(0, 32) };
}

// This channel searches the indexed title, question context and answer together.
// Phrase matches are evaluated within each field to avoid joining words across fields.
async function searchWebsiteDocuments(pool, { question, sourceType, languages, useEnglishVector = false }) {
  const query = documentQuery(question);
  if (!query) return [];
  if (query.nativeLiteral) {
    const { rows } = await pool.query({ text: `
      WITH matches AS (
        SELECT r.source_id, lower(normalize(r.question, NFKC)) = $1 AS exact_title,
          strpos(lower(normalize(r.question, NFKC)), $1) AS title_position,
          strpos(lower(normalize(r.answer, NFKC)), $1) AS answer_position
        FROM semantic_qa.records r
        WHERE ${sourceTypePredicate('r', sourceType)}
          AND (r.metadata->>'published_on_website')::boolean IS NOT FALSE
          AND (cardinality($2::text[]) = 0 OR lower(r.metadata->>'language') = ANY($2::text[]))
      )
      SELECT source_id AS "sourceId", exact_title AS "exactTitle"
      FROM matches WHERE title_position > 0 OR answer_position > 0
      ORDER BY exact_title DESC, (title_position > 0) DESC, answer_position, source_id LIMIT 35
    `, values: [query.nativeLiteral, languages], query_timeout: 2500 });
    return rows.map(row => ({ ...row, documentLexical: true, nativeLiteral: query.nativeLiteral }));
  }

  const { rows } = await pool.query({ text: `
    WITH raw_terms AS MATERIALIZED (
      SELECT DISTINCT u.term AS word, plainto_tsquery('simple', u.term) AS value,
        plainto_tsquery('english', u.term) AS en_value,
        coalesce(sl.document_count, 0) AS doc_count
      FROM unnest($2::text[]) AS u(term)
      LEFT JOIN semantic_qa.search_lexemes sl ON sl.word = lower(u.term)
      WHERE numnode(plainto_tsquery('simple', u.term)) > 0
    ), terms AS MATERIALIZED (
      SELECT word, value, en_value,
        CASE WHEN doc_count > 0 THEN 1.0 / ln(2.0 + doc_count) ELSE 0.35 END AS idf_weight
      FROM raw_terms
    ), input AS MATERIALIZED (
      SELECT string_agg(value::text, ' | ')::tsquery AS words,
        coalesce(
          string_agg(value::text, ' | ') FILTER (WHERE idf_weight >= 0.145),
          string_agg(value::text, ' | ')
        )::tsquery AS focused_words,
        coalesce(
          string_agg(en_value::text, ' | ') FILTER (WHERE numnode(en_value) > 0 AND idf_weight >= 0.145),
          string_agg(en_value::text, ' | ') FILTER (WHERE numnode(en_value) > 0),
          ''
        )::tsquery AS focused_en_words,
        sum(idf_weight) AS total_idf,
        btrim(regexp_replace(lower(normalize($1, NFKC)), '[[:punct:][:space:]]+', ' ', 'g')) AS title
      FROM terms
    ), phrases AS MATERIALIZED (
      SELECT DISTINCT phraseto_tsquery('simple', phrase) AS value FROM unnest($3::text[]) phrase
    ), candidates AS MATERIALIZED (
      SELECT r.source_id, r.question, r.search_vector,
        to_tsvector('simple', r.question) AS title_vector,
        to_tsvector('simple', coalesce(r.metadata->>'question_context', r.metadata->>'source_context', '')) AS question_vector,
        to_tsvector('simple', r.answer) AS answer_vector,
        ${useEnglishVector ? 'r.search_vector_en AS english_vector,' : ''}
        btrim(regexp_replace(lower(normalize(r.question, NFKC)), '[[:punct:][:space:]]+', ' ', 'g')) = q.title AS exact_title,
        ${useEnglishVector
          ? "GREATEST(ts_rank_cd(ARRAY[0.65, 0.75, 0.85, 1.0]::real[], r.search_vector, q.focused_words, 33), CASE WHEN q.focused_en_words::text <> '' THEN ts_rank_cd(ARRAY[0.65, 0.75, 0.85, 1.0]::real[], r.search_vector_en, q.focused_en_words, 33) ELSE 0::real END)"
          : "ts_rank_cd(ARRAY[0.65, 0.75, 0.85, 1.0]::real[], r.search_vector, q.focused_words, 33)"} AS density
      FROM semantic_qa.records r CROSS JOIN input q
      WHERE ${useEnglishVector
          ? "(r.search_vector @@ q.focused_words OR (q.focused_en_words::text <> '' AND r.search_vector_en @@ q.focused_en_words))"
          : "r.search_vector @@ q.focused_words"} AND ${sourceTypePredicate('r', sourceType)}
        AND (r.metadata->>'published_on_website')::boolean IS NOT FALSE
        AND (cardinality($4::text[]) = 0 OR lower(r.metadata->>'language') = ANY($4::text[]))
      ORDER BY exact_title DESC, density DESC, r.source_id
      LIMIT $5 * 6
    ), scored AS (
      SELECT c.*, term_hits.coverage, term_hits.idf_coverage, term_hits.title_matches, term_hits.question_matches,
        adjacent.title_phrases, adjacent.passage_phrases
      FROM candidates c
      CROSS JOIN input q
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE c.search_vector @@ t.value${useEnglishVector ? ' OR (numnode(t.en_value) > 0 AND c.english_vector @@ t.en_value)' : ''})::float8 / count(*) AS coverage,
          coalesce(sum(t.idf_weight) FILTER (WHERE c.search_vector @@ t.value${useEnglishVector ? ' OR (numnode(t.en_value) > 0 AND c.english_vector @@ t.en_value)' : ''}), 0) / greatest(0.001, q.total_idf) AS idf_coverage,
          count(*) FILTER (WHERE c.title_vector @@ t.value)::float8 / count(*) AS title_matches,
          count(*) FILTER (WHERE c.question_vector @@ t.value)::float8 / count(*) AS question_matches
        FROM terms t
      ) term_hits
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE c.title_vector @@ p.value) AS title_phrases,
          count(*) FILTER (WHERE c.question_vector @@ p.value OR c.answer_vector @@ p.value) AS passage_phrases
        FROM phrases p
      ) adjacent
    )
    SELECT source_id AS "sourceId", exact_title AS "exactTitle",
      1.6 * coverage + 1.4 * idf_coverage + 0.90 * title_matches + 0.55 * question_matches + density
        + 0.30 * least(title_phrases, 4) + 0.32 * least(passage_phrases, 4) AS score
    FROM scored
    WHERE exact_title OR (greatest(coverage, idf_coverage) >= 0.45 AND (title_matches >= 0.30 OR passage_phrases > 0 OR coverage >= 0.65))
    ORDER BY exact_title DESC, score DESC, source_id LIMIT $5
  `, values: [question, query.terms, query.phrases, languages, 35], query_timeout: 2500 });
  return rows.map(row => ({ ...row, documentLexical: true }));
}

function mergeWebsiteDocumentResults(passages, documents, limit) {
  if (!documents.length) return passages;
  // Fuse only the opening results. Deeper passage results retain their order.
  const opening = passages.slice(0, 10);
  const entries = new Map();
  const bestPassage = new Map(passages.map(item => [item.sourceId, item]));
  const add = (items, weight) => items.forEach((item, index) => {
    const entry = entries.get(item.sourceId) || { item: bestPassage.get(item.sourceId) || item, score: 0, exact: false };
    entry.score += weight / (15 + index + 1);
    entry.exact ||= item.exactTitle === true;
    entries.set(item.sourceId, entry);
  });
  add(opening, 1);
  add(documents, 0.65);
  const incumbent = opening[0]?.sourceId;
  const fused = [...entries.values()].sort((a, b) => Number(b.exact) - Number(a.exact)
    || Number(b.item.sourceId === incumbent) - Number(a.item.sourceId === incumbent) || b.score - a.score)
    .slice(0, 10).map(entry => entry.item);
  const seen = new Set(fused.map(item => item.sourceId));
  return [...fused, ...passages.filter(item => !seen.has(item.sourceId))].slice(0, limit);
}

module.exports = { documentQuery, mergeWebsiteDocumentResults, searchWebsiteDocuments };
