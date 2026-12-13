const { rankDistanceReferences } = require('./distanceSearch');

function mixWebsiteResults(teachings, references, limit) {
  const uniqueTeachings = [...new Map(teachings.map((item) => [item.sourceId, item])).values()];
  const direct = references.filter((item) => item.exactTitle);
  const browse = references.filter((item) => !item.exactTitle);
  const combined = [...direct];
  for (let index = 0; index < uniqueTeachings.length && combined.length < limit; index++) {
    if (index % 3 === 2 && browse.length) combined.push(browse.shift());
    combined.push(uniqueTeachings[index]);
  }
  return [...combined, ...browse].slice(0, limit);
}

function mixDistanceWebsiteResults(teachings, references, query, limit) {
  const teachingIds = new Set(teachings.map(item => item.sourceId));
  const qualifying = rankDistanceReferences(references.filter(item => !teachingIds.has(item.sourceId)), query);
  const seen = new Set();
  return [...qualifying.filter(item => item.exactTitle), ...teachings,
    ...qualifying.filter(item => !item.exactTitle)].filter(item => {
    if (seen.has(item.sourceId)) return false;
    seen.add(item.sourceId);
    return true;
  }).slice(0, limit);
}

function mixSemanticWebsiteResults(teachings, references, hasAnswer, limit) {
  const ordered = hasAnswer ? [...teachings, ...references] : [
    ...references.filter(item => item.exactTitle), ...teachings, ...references.filter(item => !item.exactTitle),
  ];
  const unique = new Map();
  for (const item of ordered) {
    if (!unique.has(item.sourceId)) unique.set(item.sourceId, item);
    if (unique.size >= limit) break;
  }
  return [...unique.values()];
}

module.exports = { mixWebsiteResults, mixDistanceWebsiteResults, mixSemanticWebsiteResults };
