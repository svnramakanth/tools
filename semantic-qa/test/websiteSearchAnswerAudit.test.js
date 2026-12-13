const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runAudit } = require('../benchmark/auditWebsiteSearchByAnswer');

test('live search audit accepts a renamed answer and rejects a matching title with unrelated text', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'usp-answer-audit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const write = (name, ...rows) => fs.writeFileSync(path.join(directory, name), rows.map(row => JSON.stringify(row)).join('\n'));
  const title = 'What does selfless service mean?';
  const body = 'Selfless service starts when you offer your time and ability without expecting recognition or repayment.';
  const query = { key: 'service', query: title, targets: ['qa:123'] };
  const unavailable = { key: 'other', query: 'Another question', targets: ['qa:123'] };
  const renamed = 'qa:4fd64261-963a-4ae7-acac-4aabac6a30df';
  write('queries.json', { cases: [query, unavailable] });
  write('legacy-target-bodies.jsonl', { key: 'qa:123', title, body });
  write('usp-published-bodies.jsonl',
    { id: renamed, title: 'Service without reward', body: `<p>${body}</p>` },
    { id: 'qa:wrong', title, body: 'A long sailing voyage across the ocean requires water and provisions for everyone.' });
  write('legacy.jsonl', { key: query.key, status: 'ok', results: [{ type: 'qa', tableId: 123 }] });
  write('distance.jsonl', { key: query.key, status: 'ok', results: [{ sourceId: 'qa:wrong' }, { sourceId: renamed }] });
  write('semantic.jsonl', { key: query.key, status: 'error' });

  const { summary, rows } = runAudit(directory);
  assert.equal(summary.renamedPairs, 1);
  assert.equal(summary.sharedPaired.distance.queries, 1);
  assert.equal(summary.sharedPaired.semantic.queries, 0);
  assert.deepEqual(rows[0].ranks, { legacy: 1, distance: 2 });
});
