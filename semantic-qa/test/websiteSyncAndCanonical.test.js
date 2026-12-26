'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { catalog } = require('../website/projection');
const { nextNightlyRunDate, createSyncScheduler } = require('../website/syncScheduler');

test('projection catalog emits canonical /compositions/ and /satsanga/ URLs with part slugs', () => {
  assert.match(catalog, /'\/compositions\/' \|\| a\.slug/);
  assert.doesNotMatch(catalog, /'\/series\/' \|\| a\.slug/);
  assert.match(catalog, /'\/compositions\/' \|\| p\.slug \|\| '\/' \|\| part\.slug \|\| '\/' \|\| c\.slug/);
  assert.match(catalog, /'\/compositions\/' \|\| p\.slug \|\| '\/chapter\/' \|\| c\.slug/);
  assert.doesNotMatch(catalog, /'\/series\/' \|\| p\.slug \|\| '\/chapter\/' \|\| c\.slug/);
  assert.match(catalog, /'\/satsanga\/' \|\| a\.slug/);
  assert.doesNotMatch(catalog, /'\/events\/' \|\| a\.slug/);
});

test('live visibility queries never filter on xmin-derived source_revision so URL/content edits never blacklist documents', () => {
  const filesToGuard = [
    path.join(__dirname, '../website/server.js'),
    path.join(__dirname, '../website/iastSearch.js'),
    path.join(__dirname, '../website/distanceRanking.js'),
    path.join(__dirname, '../../gpt/src/corpus.js'),
  ];
  for (const file of filesToGuard) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      src,
      /l\.source_revision\s*=\s*r\.metadata->>'source_revision'|r\.metadata->>'source_revision'\s*=\s*l\.source_revision/,
      `${path.basename(file)} must never filter live published results by xmin-derived source_revision`,
    );
  }
});

test('nextNightlyRunDate schedules same-day future UTC slot or rolls over to next day cleanly', () => {
  const beforeSlot = new Date('2026-12-26T15:00:00.000Z');
  assert.equal(nextNightlyRunDate(beforeSlot, 21, 0).toISOString(), '2026-12-26T21:00:00.000Z');

  const atSlot = new Date('2026-12-26T21:00:00.000Z');
  assert.equal(nextNightlyRunDate(atSlot, 21, 0).toISOString(), '2026-12-27T21:00:00.000Z');

  const afterSlot = new Date('2026-12-26T22:30:00.000Z');
  assert.equal(nextNightlyRunDate(afterSlot, 21, 0).toISOString(), '2026-12-27T21:00:00.000Z');
});

test('createSyncScheduler coalesces rapid edits, queues sync during active runs, and fires nightly schedule', async () => {
  let running = false;
  const triggered = [];
  const timers = [];
  const fakeSetTimeout = (fn, ms) => {
    const handle = { fn, ms, cleared: false, unref() {} };
    timers.push(handle);
    return handle;
  };
  const fakeClearTimeout = (handle) => {
    if (handle) handle.cleared = true;
  };

  const scheduler = createSyncScheduler({
    isRunning: () => running,
    startSync: (meta) => { triggered.push(meta); },
    enabled: true,
    hourUtc: 21,
    minuteUtc: 0,
    debounceMs: 1000,
    now: () => new Date('2026-12-26T15:00:00.000Z'),
    setTimer: fakeSetTimeout,
    clearTimer: fakeClearTimeout,
    log: () => {},
  });

  scheduler.start();
  assert.equal(scheduler.status().nightlyEnabled, true);
  assert.equal(scheduler.status().nextNightlyAt, '2026-12-26T21:00:00.000Z');
  assert.equal(timers.length, 1);

  // Rapid edits coalesce into ONE debounced sync
  scheduler.scheduleAutoSync('update:series');
  scheduler.scheduleAutoSync('chapter:update');
  scheduler.scheduleAutoSync('verse:update');
  const activeAutoTimers = timers.slice(1).filter((t) => !t.cleared);
  assert.equal(activeAutoTimers.length, 1);

  // Fire debounced auto-sync
  activeAutoTimers[0].fn();
  assert.equal(triggered.length, 1);
  assert.equal(scheduler.status().autoRunsTriggered, 1);

  // While an operation is running, edits queue a follow-up sync instead of being dropped
  running = true;
  const queued = scheduler.scheduleAutoSync('update:blogs');
  assert.equal(queued.queued, true);
  assert.equal(scheduler.status().pendingAutoSync, true);
  assert.equal(triggered.length, 1);

  // When operation finishes, queued sync executes automatically
  running = false;
  assert.equal(scheduler.onOperationFinished(), true);
  assert.equal(triggered.length, 2);
  assert.equal(scheduler.status().pendingAutoSync, false);

  // Nightly timer fires and re-arms for the next night
  timers[0].fn();
  assert.equal(triggered.length, 3);
  assert.equal(scheduler.status().nightlyRunsTriggered, 1);

  scheduler.stop();
});
