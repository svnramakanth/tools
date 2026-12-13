const fs = require('node:fs');
const path = require('node:path');
const { htmlToPlainText } = require('../scripts/importUniversalQa');

const SHINGLE_SIZE = 6;
const MODES = ['legacy', 'distance', 'semantic'];

function tokenize(body) {
  const text = htmlToPlainText(body || '').normalize('NFKC').toLowerCase();
  return text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) || [];
}

function shingles(words) {
  const result = new Set();
  for (let index = SHINGLE_SIZE; index <= words.length; index++) {
    result.add(words.slice(index - SHINGLE_SIZE, index).join(' '));
  }
  return result;
}

function containsExpectedAnswer(expected, candidate) {
  if (expected.size < 7) return false;
  let overlap = 0;
  for (const shingle of expected) {
    if (candidate.has(shingle)) overlap++;
  }
  if (overlap === expected.size && overlap === candidate.size) return true;
  return overlap >= 24 && overlap / expected.size >= 0.65;
}

function addMatches(references, documents) {
  const inverted = new Map();
  for (const [key, expected] of references) {
    for (const shingle of expected) {
      if (!inverted.has(shingle)) inverted.set(shingle, []);
      inverted.get(shingle).push(key);
    }
  }
  const matches = new Map([...references.keys()].map(key => [key, new Set()]));
  for (const [id, document] of documents) {
    const actual = shingles(tokenize(document.body));
    const possible = new Set();
    for (const shingle of actual) {
      for (const target of inverted.get(shingle) || []) possible.add(target);
    }
    for (const target of possible) {
      if (containsExpectedAnswer(references.get(target), actual)) matches.get(target).add(id);
    }
  }
  return matches;
}

function readJsonl(filename) {
  if (!fs.existsSync(filename)) return [];
  return fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/u, '').split(/\r?\n/u).filter(Boolean).map(JSON.parse);
}

function legacySource(value) {
  return String(value || '').match(/^(?:discourse|qa|miracle|poetry):\d+(?=:|$)/u)?.[0];
}

function recordUuid(value) {
  return String(value || '').match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/iu)?.[0]?.toLowerCase();
}

function legacyResultId(result) {
  return legacySource(`${result.type}:${result.tableId}`);
}

function findWebsiteResultId(websiteDocs, documentsByOrigin, result) {
  if (websiteDocs.has(result.sourceId)) return result.sourceId;
  return documentsByOrigin.get(recordUuid(result.id));
}

function successfulRuns(rows) {
  const runs = new Map();
  for (const row of rows) {
    if (row.status === 'ok' || !runs.has(row.key)) runs.set(row.key, row);
  }
  return runs;
}

function measure(rows, mode) {
  const ranks = rows.map(row => row.ranks[mode]);
  return {
    queries: ranks.length,
    top1: ranks.filter(rank => rank === 1).length,
    top3: ranks.filter(rank => rank && rank <= 3).length,
    top10: ranks.filter(rank => rank && rank <= 10).length,
    mrr: ranks.length ? Number((ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / ranks.length).toFixed(4)) : null,
  };
}

function runAudit(contentDirectory, rankDirectory = contentDirectory) {
  const { cases } = JSON.parse(fs.readFileSync(path.join(contentDirectory, 'queries.json'), 'utf8'));
  const legacyDocs = new Map(['legacy-target-bodies.jsonl', 'legacy-bodies.jsonl'].flatMap(file =>
    readJsonl(path.join(contentDirectory, file)).map(doc => [doc.key, doc])));
  const websiteDocs = new Map(readJsonl(path.join(contentDirectory, 'usp-published-bodies.jsonl')).map(doc => [doc.id, doc]));
  const documentsByOrigin = new Map();
  for (const [id, doc] of websiteDocs) {
    documentsByOrigin.set(doc.origin, documentsByOrigin.has(doc.origin) ? undefined : id);
  }

  const references = new Map();
  const casesWithTargets = cases.filter(item => !item.shouldAbstain && item.targets.length);
  const targetsByQuery = new Map(casesWithTargets.map(item => {
    const targets = new Set();
    for (const raw of item.targets) {
      const legacyId = legacySource(raw);
      const id = legacyId || (websiteDocs.has(raw) ? raw : documentsByOrigin.get(recordUuid(raw)));
      const doc = legacyId ? legacyDocs.get(legacyId) : websiteDocs.get(id);
      if (!doc) continue;
      const expected = shingles(tokenize(doc.body));
      if (expected.size < 7) continue;
      targets.add(id);
      references.set(id, expected);
    }
    return [item.key, targets];
  }));
  const legacyMatches = addMatches(references, legacyDocs);
  const websiteMatches = addMatches(references, websiteDocs);
  const runs = Object.fromEntries(MODES.map(mode => [mode, successfulRuns(readJsonl(path.join(rankDirectory, `${mode}.jsonl`)))]));
  const rows = [];
  for (const item of casesWithTargets) {
    const targets = targetsByQuery.get(item.key);
    if (!targets.size) continue;
    const website = new Set([...targets].flatMap(target => [...websiteMatches.get(target)]));
    const legacy = new Set([...targets].flatMap(target => [...legacyMatches.get(target)]));
    const ranks = {};
    for (const mode of MODES) {
      const run = runs[mode].get(item.key);
      if (run?.status !== 'ok') continue;
      ranks[mode] = run.results.slice(0, 10).findIndex(result => mode === 'legacy'
        ? legacy.has(legacyResultId(result)) : website.has(findWebsiteResultId(websiteDocs, documentsByOrigin, result))) + 1;
    }
    rows.push({ key: item.key, query: item.query, targets: [...targets], website: [...website], ranks });
  }

  const shared = rows.filter(row => row.website.length);
  const paired = rows.filter(row => row.ranks.legacy !== undefined && row.ranks.distance !== undefined);
  const sharedPaired = paired.filter(row => row.website.length);
  const renamed = [];
  for (const [target, matches] of websiteMatches) {
    const legacy = legacyDocs.get(target);
    if (!legacy) continue;
    for (const id of matches) {
      const website = websiteDocs.get(id);
      if (tokenize(legacy.title).join(' ') !== tokenize(website.title).join(' ')) {
        renamed.push({ target, websiteId: id, legacyTitle: legacy.title, websiteTitle: website.title });
      }
    }
  }
  const measureAll = (group) => Object.fromEntries(MODES.map(mode => [mode, measure(group.filter(row => row.ranks[mode] !== undefined), mode)]));
  return { summary: { casesWithTargets: casesWithTargets.length, verifiedCases: rows.length, sharedCases: shared.length,
    paired: measureAll(paired), sharedPaired: measureAll(sharedPaired), renamedPairs: renamed.length }, rows, renamed };
}

if (require.main === module) {
  const [contentDirectory, rankDirectory, output] = process.argv.slice(2);
  if (!contentDirectory) {
    console.error('Usage: node auditWebsiteSearchByAnswer.js CONTENT_DIRECTORY [RANK_DIRECTORY] [DETAIL_FILE]');
    process.exitCode = 1;
  } else {
    const audit = runAudit(contentDirectory, rankDirectory);
    if (output) fs.writeFileSync(output, `${JSON.stringify(audit, null, 2)}\n`);
    console.log(JSON.stringify(audit.summary, null, 2));
  }
}

module.exports = { addMatches, containsExpectedAnswer, runAudit, shingles, tokenize };
