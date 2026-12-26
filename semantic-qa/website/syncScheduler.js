'use strict';

const DEFAULT_NIGHTLY_HOUR_UTC = 21; // 02:30 IST (quiet off-peak window)
const DEFAULT_NIGHTLY_MINUTE_UTC = 0;
const DEFAULT_AUTO_SYNC_DEBOUNCE_MS = 5000;

function parseBoundedInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/**
 * Compute the next UTC timestamp for the daily nightly sync at hourUtc:minuteUtc.
 */
function nextNightlyRunDate(now = new Date(), hourUtc = DEFAULT_NIGHTLY_HOUR_UTC, minuteUtc = DEFAULT_NIGHTLY_MINUTE_UTC) {
  const base = now instanceof Date ? now : new Date(now);
  const candidate = new Date(Date.UTC(
    base.getUTCFullYear(),
    base.getUTCMonth(),
    base.getUTCDate(),
    hourUtc,
    minuteUtc,
    0,
    0,
  ));
  if (candidate.getTime() <= base.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate;
}

/**
 * Manages:
 * 1. Nightly scheduled incremental sync (runs once every day at configured UTC time).
 * 2. Debounced, coalescing auto-sync triggered by content add/edit/delete operations.
 *    If a sync/rebuild is already running when edits arrive, a single follow-up sync
 *    is queued and automatically executed as soon as the current operation completes.
 */
function createSyncScheduler({
  isRunning,
  startSync,
  enabled = process.env.USP_SEARCH_NIGHTLY_SYNC_ENABLED !== 'false',
  hourUtc = parseBoundedInt(process.env.USP_SEARCH_NIGHTLY_SYNC_HOUR_UTC, DEFAULT_NIGHTLY_HOUR_UTC, 0, 23),
  minuteUtc = parseBoundedInt(process.env.USP_SEARCH_NIGHTLY_SYNC_MINUTE_UTC, DEFAULT_NIGHTLY_MINUTE_UTC, 0, 59),
  debounceMs = parseBoundedInt(process.env.USP_SEARCH_AUTO_SYNC_DEBOUNCE_MS, DEFAULT_AUTO_SYNC_DEBOUNCE_MS, 0, 600000),
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = (msg) => console.log(`[usp-search-scheduler] ${msg}`),
} = {}) {
  let nightlyTimer = null;
  let autoDebounceTimer = null;
  let pendingSync = false;
  let pendingReasons = new Set();
  let nextNightlyAt = null;
  let lastNightlyTriggeredAt = null;
  let lastAutoTriggeredAt = null;
  let nightlyRunsTriggered = 0;
  let autoRunsTriggered = 0;
  let stopped = false;

  function fireIfIdle(source) {
    if (stopped) return false;
    if (isRunning()) {
      pendingSync = true;
      pendingReasons.add(source);
      log(`Operation already running; queued follow-up incremental sync (reason=${source})`);
      return false;
    }
    const reasons = [...pendingReasons, source];
    pendingSync = false;
    pendingReasons.clear();
    const ts = now().toISOString();
    if (source === 'nightly') {
      lastNightlyTriggeredAt = ts;
      nightlyRunsTriggered += 1;
    } else {
      lastAutoTriggeredAt = ts;
      autoRunsTriggered += 1;
    }
    log(`Triggering incremental sync (${reasons.join(', ')})`);
    void Promise.resolve(startSync({ trigger: source, reasons })).catch((err) => {
      log(`Incremental sync trigger error: ${err?.message || err}`);
    });
    return true;
  }

  function armNightlyTimer() {
    if (stopped || !enabled) {
      nextNightlyAt = null;
      return;
    }
    if (nightlyTimer) clearTimer(nightlyTimer);
    const current = now();
    const next = nextNightlyRunDate(current, hourUtc, minuteUtc);
    nextNightlyAt = next.toISOString();
    const delayMs = Math.max(1000, next.getTime() - current.getTime());
    nightlyTimer = setTimer(() => {
      nightlyTimer = null;
      if (stopped) return;
      fireIfIdle('nightly');
      armNightlyTimer();
    }, delayMs);
    nightlyTimer.unref?.();
  }

  function scheduleAutoSync(reason = 'content-edit') {
    if (stopped) return { scheduled: false, queued: false };
    pendingReasons.add(String(reason || 'content-edit'));
    if (isRunning()) {
      pendingSync = true;
      return { scheduled: false, queued: true };
    }
    if (autoDebounceTimer) clearTimer(autoDebounceTimer);
    if (debounceMs === 0) {
      fireIfIdle(String(reason || 'content-edit'));
      return { scheduled: true, queued: false };
    }
    autoDebounceTimer = setTimer(() => {
      autoDebounceTimer = null;
      if (stopped) return;
      fireIfIdle(String(reason || 'content-edit'));
    }, debounceMs);
    autoDebounceTimer.unref?.();
    return { scheduled: true, queued: false };
  }

  function onOperationFinished() {
    if (stopped || !pendingSync) return false;
    if (autoDebounceTimer) {
      clearTimer(autoDebounceTimer);
      autoDebounceTimer = null;
    }
    const reason = [...pendingReasons][0] || 'queued-sync';
    return fireIfIdle(reason);
  }

  function start() {
    stopped = false;
    armNightlyTimer();
    if (enabled && nextNightlyAt) {
      log(`Nightly incremental sync scheduled daily at ${String(hourUtc).padStart(2, '0')}:${String(minuteUtc).padStart(2, '0')} UTC (next run: ${nextNightlyAt})`);
    }
  }

  function stop() {
    stopped = true;
    if (nightlyTimer) { clearTimer(nightlyTimer); nightlyTimer = null; }
    if (autoDebounceTimer) { clearTimer(autoDebounceTimer); autoDebounceTimer = null; }
    nextNightlyAt = null;
  }

  function status() {
    return {
      nightlyEnabled: enabled,
      nightlyHourUtc: hourUtc,
      nightlyMinuteUtc: minuteUtc,
      nextNightlyAt,
      lastNightlyTriggeredAt,
      nightlyRunsTriggered,
      autoSyncDebounceMs: debounceMs,
      lastAutoTriggeredAt,
      autoRunsTriggered,
      pendingAutoSync: pendingSync || Boolean(autoDebounceTimer),
    };
  }

  return { start, stop, scheduleAutoSync, onOperationFinished, status };
}

module.exports = {
  DEFAULT_NIGHTLY_HOUR_UTC,
  DEFAULT_NIGHTLY_MINUTE_UTC,
  DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
  nextNightlyRunDate,
  createSyncScheduler,
};
