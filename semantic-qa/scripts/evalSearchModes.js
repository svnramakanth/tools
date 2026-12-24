#!/usr/bin/env node
/**
 * Phase 0 Evaluation Runner for semantic-qa & website search modes.
 *
 * Usage:
 *   node scripts/evalSearchModes.js --api=https://universal-spirituality.in/api/search --split=all --modes=distance,semantic
 *   node scripts/evalSearchModes.js --api=http://127.0.0.1:8790/api/search --format=local --split=dev
 */
const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const args = {
    api: process.env.SEMANTIC_QA_EVAL_API || 'https://universal-spirituality.in/api/search',
    format: 'website', // 'website' (GET ?q=...&mode=...) | 'local' (POST /search)
    modes: ['distance', 'semantic'],
    split: 'all', // 'dev' | 'sealed' | 'all'
    limit: 20,
    benchmark: path.join(__dirname, '..', 'benchmark', 'real_user_eval_v3.json'),
    out: '',
  };
  for (const raw of argv) {
    if (raw.startsWith('--api=')) args.api = raw.slice(6);
    else if (raw.startsWith('--format=')) args.format = raw.slice(9);
    else if (raw.startsWith('--modes=')) args.modes = raw.slice(8).split(',').filter(Boolean);
    else if (raw.startsWith('--split=')) args.split = raw.slice(8);
    else if (raw.startsWith('--limit=')) args.limit = Math.max(1, Number(raw.slice(8)) || 20);
    else if (raw.startsWith('--benchmark=')) args.benchmark = path.resolve(raw.slice(12));
    else if (raw.startsWith('--out=')) args.out = path.resolve(raw.slice(6));
  }
  return args;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

function normalizeBenchmarkCase(rawCase, index) {
  const unitSourceIds = (rawCase.targetUnits || [])
    .map((unit) => String(unit || '').replace(/:(?:answer|reply|teaching):\d+$/u, ''))
    .filter(Boolean);
  const expectedSourceIds = [...new Set([
    ...(rawCase.expectedSourceIds || []),
    ...(rawCase.targets || []),
    ...unitSourceIds,
  ])];
  const expectedHrefs = [...new Set(rawCase.expectedHrefs || [])];
  return {
    id: rawCase.id || rawCase.key || `case-${index + 1}`,
    split: rawCase.split || 'all',
    category: rawCase.category || rawCase.fixtures?.[0]?.category || (rawCase.shouldAbstain ? 'abstention' : 'general'),
    sourceType: rawCase.sourceType || 'all',
    query: rawCase.query,
    shouldAbstain: Boolean(rawCase.shouldAbstain),
    expectedSourceIds,
    expectedHrefs,
    expectedTitlePattern: rawCase.expectedTitlePattern || null,
    hasLabel: Boolean(rawCase.shouldAbstain || expectedSourceIds.length || expectedHrefs.length || rawCase.expectedTitlePattern),
  };
}

function matchRank(results, testCase) {
  const expectedIds = new Set(testCase.expectedSourceIds || []);
  const expectedHrefs = new Set(testCase.expectedHrefs || []);
  const pattern = testCase.expectedTitlePattern ? new RegExp(testCase.expectedTitlePattern, 'iu') : null;
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    if (expectedIds.size && (expectedIds.has(item.sourceId) || expectedIds.has(item.id))) return i + 1;
    if (expectedHrefs.size && item.href && expectedHrefs.has(item.href)) return i + 1;
    if (pattern && pattern.test(String(item.title || item.question || ''))) return i + 1;
  }
  return 0;
}

async function queryEndpoint(args, mode, testCase) {
  const started = performance.now();
  if (args.format === 'local') {
    const res = await fetch(args.api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: testCase.query,
        searchMode: mode,
        topK: args.limit,
        sourceType: testCase.sourceType || 'all',
        summary: { enabled: false, mode: 'off' },
      }),
    });
    const data = await res.json();
    return {
      status: res.status,
      elapsedMs: Math.round(performance.now() - started),
      strongMatch: Boolean(data.strongMatch),
      rankingProfile: data.rankingProfile || null,
      results: Array.isArray(data.matches) ? data.matches : [],
    };
  }
  const url = new URL(args.api);
  url.search = new URLSearchParams({
    q: testCase.query,
    mode,
    type: testCase.sourceType || 'all',
    limit: String(args.limit),
    page: '1',
  });
  const res = await fetch(url);
  const data = await res.json();
  return {
    status: res.status,
    elapsedMs: Math.round(performance.now() - started),
    strongMatch: Boolean(data.strongMatch),
    rankingProfile: data.rankingProfile || null,
    results: Array.isArray(data.results) ? data.results : [],
  };
}

function summarize(records) {
  const positives = records.filter((r) => !r.shouldAbstain);
  const negatives = records.filter((r) => r.shouldAbstain);
  const latencies = records.map((r) => r.elapsedMs);
  const countRank = (max) => positives.filter((r) => r.rank > 0 && r.rank <= max).length;
  const mrr = positives.length
    ? positives.reduce((sum, r) => sum + (r.rank > 0 ? 1 / r.rank : 0), 0) / positives.length
    : 0;
  const byCategory = {};
  for (const r of records) {
    if (!byCategory[r.category]) byCategory[r.category] = [];
    byCategory[r.category].push(r);
  }
  const categorySummary = Object.fromEntries(
    Object.entries(byCategory).map(([cat, list]) => {
      const pos = list.filter((r) => !r.shouldAbstain);
      const neg = list.filter((r) => r.shouldAbstain);
      return [cat, pos.length ? {
        n: pos.length,
        top1: pos.filter((r) => r.rank === 1).length,
        top3: pos.filter((r) => r.rank > 0 && r.rank <= 3).length,
        top10: pos.filter((r) => r.rank > 0 && r.rank <= 10).length,
        mrr: Number((pos.reduce((s, r) => s + (r.rank > 0 ? 1 / r.rank : 0), 0) / pos.length).toFixed(4)),
      } : {
        n: neg.length,
        falseAccepts: neg.filter((r) => r.strongMatch).length,
      }];
    }),
  );
  return {
    totalCases: records.length,
    positives: positives.length,
    negatives: negatives.length,
    top1: countRank(1),
    top3: countRank(3),
    top10: countRank(10),
    top1Rate: positives.length ? Number((countRank(1) / positives.length).toFixed(4)) : 0,
    top3Rate: positives.length ? Number((countRank(3) / positives.length).toFixed(4)) : 0,
    top10Rate: positives.length ? Number((countRank(10) / positives.length).toFixed(4)) : 0,
    mrr: Number(mrr.toFixed(4)),
    zeroResults: positives.filter((r) => r.resultCount === 0).length,
    falseAccepts: negatives.filter((r) => r.strongMatch).length,
    falseAcceptRate: negatives.length ? Number((negatives.filter((r) => r.strongMatch).length / negatives.length).toFixed(4)) : 0,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    byCategory: categorySummary,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const fixture = JSON.parse(fs.readFileSync(args.benchmark, 'utf8'));
  const selected = (fixture.cases || [])
    .map(normalizeBenchmarkCase)
    .filter((c) => c.hasLabel && (args.split === 'all' || c.split === args.split));
  const report = {
    executedAt: new Date().toISOString(),
    api: args.api,
    format: args.format,
    split: args.split,
    caseCount: selected.length,
    modes: {},
  };

  for (const mode of args.modes) {
    const records = [];
    for (const testCase of selected) {
      const response = await queryEndpoint(args, mode, testCase);
      const rank = testCase.shouldAbstain ? 0 : matchRank(response.results, testCase);
      records.push({
        id: testCase.id,
        split: testCase.split,
        category: testCase.category,
        shouldAbstain: testCase.shouldAbstain,
        query: testCase.query,
        status: response.status,
        elapsedMs: response.elapsedMs,
        strongMatch: response.strongMatch,
        rankingProfile: response.rankingProfile,
        resultCount: response.results.length,
        rank,
        topTitle: response.results[0]?.title || response.results[0]?.question || null,
        topHref: response.results[0]?.href || null,
      });
    }
    report.modes[mode] = { summary: summarize(records), records };
    console.log(`\n=== MODE: ${mode.toUpperCase()} (${args.split}) ===`);
    console.log(JSON.stringify(report.modes[mode].summary, null, 2));
  }

  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nSaved evaluation report to ${args.out}`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { matchRank, summarize };
