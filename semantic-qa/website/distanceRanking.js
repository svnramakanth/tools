const { buildLexicalQuery, explicitlyQuotedPhrases } = require('../src/core');
const { isNumberedReferenceLookup } = require('../src/distanceEnglishBody');
const { foldDiacritics } = require('../src/spiritualEquivalents');

const RANKING_WINDOW = 20;

function requiresWebsiteLiteralLookup(question) {
  return explicitlyQuotedPhrases(question).length > 0
    || /\b(?:exact|original|verbatim)\s+(?:words|wording|quote|quotation|phrase|citation)\b/iu.test(question);
}

function isWebsiteNumberedReference(question) {
  return isNumberedReferenceLookup(question)
    || /^[\p{L}\p{M} .’'-]+\s+chapter\s+\d+\s*[,;:]?\s+(?:verse|section|sūtra|sutra)\s+\d+(?:[–-]\d+)?\s*[?.!]?$/iu.test(question);
}

function canUseVectorDistance(question) {
  if (requiresWebsiteLiteralLookup(question) || isWebsiteNumberedReference(question)) return false;
  return new Set(buildLexicalQuery(question).split(' OR ').filter(Boolean)).size >= 2;
}

const referenceName = value => foldDiacritics(value || '').normalize('NFKC').toLowerCase()
  .replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();

function parseChapterReference(question) {
  const match = /^(.+?)\s+chapter\s+(\d{1,4})\s*[?.!]?$/iu.exec(question);
  if (!match || !isNumberedReferenceLookup(question) || Number(match[2]) === 0) return null;
  return { name: referenceName(match[1]), number: Number(match[2]) };
}

function bestChapterReference(chapters, name) {
  const matching = chapters.filter(chapter => referenceName(chapter.series_title) === name
    || (chapter.series_part && referenceName(`${chapter.series_title} ${chapter.series_part}`) === name));
  return matching.length === 1 ? [{ sourceId: matching[0].sourceId, exactTitle: true, referenceOnly: true }] : [];
}

async function searchWebsiteChapterReference(pool, reference, languages) {
  const { rows } = await pool.query(`SELECT r.source_id AS "sourceId", l.series_title, l.series_part
    FROM semantic_source.usp_live_documents l JOIN semantic_qa.records r
      ON r.metadata->>'source_table'=l.source_table AND r.metadata->>'original_record_id'=l.origin
      AND r.metadata->>'source_revision'=l.source_revision
    WHERE l.chapter_number=$1 AND (cardinality($2::text[])=0 OR lower(r.metadata->>'language')=ANY($2::text[]))`,
  [reference.number, languages]);
  return bestChapterReference(rows, reference.name);
}

function collectWebsiteVectorDistances(rows) {
  const answers = new Map();
  const questions = new Map();
  for (const row of rows) {
    const { sourceId } = row;
    const similarity = Number(row.similarity);
    if (row.matchChannels?.includes('dense') && similarity > (answers.get(sourceId)?.similarity || 0)) {
      answers.set(sourceId, { sourceId, similarity,
        passageOffset: { start: row.passageStart, end: row.passageEnd, text: row.passageText } });
    }
    const discovery = Number(row.discoverySimilarity);
    if (discovery > (questions.get(sourceId)?.similarity || 0)) {
      questions.set(sourceId, { sourceId, similarity: discovery });
    }
  }
  const ordered = items => [...items.values()].sort((a, b) => b.similarity - a.similarity || a.sourceId.localeCompare(b.sourceId))
    .slice(0, RANKING_WINDOW * 3);
  return { answer: ordered(answers), question: ordered(questions) };
}

function rankWebsiteDistance({ lexical, documents, semantic, vectors, strongMatch, limit }) {
  const allLexical = new Map([...documents, ...lexical].map(item => [item.sourceId, item]));
  if (!strongMatch) {
    const exact = documents.filter(item => item.exactTitle).map(item => allLexical.get(item.sourceId));
    if (!exact.length) return lexical;
    const direct = new Set(exact.map(item => item.sourceId));
    return [...exact, ...lexical.filter(item => !direct.has(item.sourceId))].slice(0, limit);
  }
  const semanticBySource = new Map(semantic.map(item => [item.sourceId, item]));
  const vectorAnswers = new Map(vectors.answer.map(item => [item.sourceId, item]));
  const buckets = new Map();
  const add = (items, weight) => items.slice(0, RANKING_WINDOW).forEach((item, index) => {
    const row = buckets.get(item.sourceId) || { score: 0, exact: false, item };
    row.score += weight / (index + 2);
    row.exact ||= item.exactTitle === true;
    buckets.set(item.sourceId, row);
  });
  add(semantic, 1.00);
  add(lexical, 0.44);
  add(documents, 0.28);
  add(vectors.answer, 0.20);
  add(vectors.question, 0.12);

  const rankedEvidence = [...buckets.values()].sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);
  const groundedOpening = new Set(semantic.slice(0, 10).map(item => item.sourceId));
  const opening = [];
  const remainder = [];
  let supplemental = 0;
  for (const row of rankedEvidence) {
    const anchored = groundedOpening.has(row.item.sourceId);
    if (opening.length >= 10 || (!row.exact && !anchored && supplemental >= 2)) {
      remainder.push(row);
      continue;
    }
    opening.push(row);
    if (!row.exact && !anchored) supplemental++;
  }

  const ranked = [...opening, ...remainder]
    .map(({ item }) => {
      const lexicalMatch = allLexical.get(item.sourceId);
      const semanticMatch = semanticBySource.get(item.sourceId);
      return lexicalMatch?.passageOffset || lexicalMatch?.matchedPassages?.length ? lexicalMatch
        : semanticMatch?.matchedPassages?.length ? semanticMatch
          : vectorAnswers.get(item.sourceId) || lexicalMatch || item;
    });
  const seen = new Set(ranked.map(item => item.sourceId));
  for (const item of [...lexical, ...semantic]) {
    if (ranked.length >= limit) break;
    if (!seen.has(item.sourceId)) {
      seen.add(item.sourceId);
      ranked.push(item);
    }
  }
  return ranked.slice(0, limit);
}

module.exports = { canUseVectorDistance, collectWebsiteVectorDistances, rankWebsiteDistance,
  bestChapterReference, isWebsiteNumberedReference, parseChapterReference, requiresWebsiteLiteralLookup, searchWebsiteChapterReference };
