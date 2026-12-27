const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const SAFE_SSH_HOST_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_CONTAINER_RE = /^[A-Za-z0-9._-]+$/;

function classifyIndexEngine(indexdef = '') {
  const def = String(indexdef || '');
  if (/USING\s+paradedb\b|USING\s+bm25\b/i.test(def)) return 'paradedb_bm25';
  if (/USING\s+hnsw\b|USING\s+ivfflat\b/i.test(def)) return 'pgvector_hnsw';
  if (/USING\s+gin\b/i.test(def)) {
    return /gin_trgm_ops/i.test(def) ? 'gin_trgm' : 'gin_fts';
  }
  if (/USING\s+btree\b/i.test(def)) return 'btree';
  return 'other';
}

const DB_NUANCES_SQL = `
WITH ext AS (
  SELECT json_agg(json_build_object('name', extname, 'version', extversion) ORDER BY extname) AS items
  FROM pg_extension
  WHERE extname IN ('pg_search', 'vector', 'pg_trgm')
),
corp AS (
  SELECT CASE WHEN to_regclass('semantic_qa.corpus') IS NOT NULL
    THEN (SELECT row_to_json(c) FROM (
      SELECT retrieval_schema_version AS "retrievalSchemaVersion",
             embedding_format_version AS "embeddingFormatVersion",
             embedding_model AS "embeddingModel",
             embedding_model_digest AS "embeddingModelDigest",
             embedding_dimension AS "embeddingDimension",
             record_count AS "recordCount",
             last_synced_at AS "lastSyncedAt"
      FROM semantic_qa.corpus WHERE id = 'default' LIMIT 1
    ) c)
    ELSE NULL END AS item
),
counts AS (
  SELECT json_build_object(
    'sourceDocuments', CASE WHEN to_regclass('semantic_source.corpus_documents') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_source.corpus_documents) ELSE NULL END,
    'records', CASE WHEN to_regclass('semantic_qa.records') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.records) ELSE 0 END,
    'publishedRecords', CASE WHEN to_regclass('semantic_qa.records') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.records WHERE coalesce((metadata->>'published_on_website')::boolean, true) = true) ELSE 0 END,
    'passages', CASE WHEN to_regclass('semantic_qa.passages') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.passages) ELSE 0 END,
    'distinctPassageSources', CASE WHEN to_regclass('semantic_qa.passages') IS NOT NULL
      THEN (SELECT count(DISTINCT source_id)::bigint FROM semantic_qa.passages) ELSE 0 END,
    'avgPassageChars', CASE WHEN to_regclass('semantic_qa.passages') IS NOT NULL
      THEN (SELECT coalesce(round(avg(length(passage_text)))::int, 0) FROM semantic_qa.passages) ELSE 0 END,
    'nullPassageEmbeddings', CASE WHEN to_regclass('semantic_qa.passages') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.passages WHERE embedding IS NULL) ELSE 0 END,
    'answerUnits', CASE WHEN to_regclass('semantic_qa.answer_units') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.answer_units) ELSE 0 END,
    'discoveryPassages', CASE WHEN to_regclass('semantic_qa.discovery_passages') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.discovery_passages) ELSE 0 END,
    'checkpointEmbeddings', CASE WHEN to_regclass('semantic_qa.rebuild_embedding_checkpoint') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.rebuild_embedding_checkpoint) ELSE 0 END,
    'sourceAliases', CASE WHEN to_regclass('semantic_qa.source_aliases') IS NOT NULL
      THEN (SELECT count(*)::bigint FROM semantic_qa.source_aliases) ELSE 0 END
  ) AS item
),
langs AS (
  SELECT CASE WHEN to_regclass('semantic_qa.records') IS NOT NULL
    THEN (SELECT coalesce(json_agg(row_to_json(l)), '[]'::json) FROM (
      SELECT coalesce(nullif(upper(trim(metadata->>'language')), ''), 'UNKNOWN') AS language,
             count(*)::bigint AS count
      FROM semantic_qa.records
      GROUP BY 1 ORDER BY 2 DESC
    ) l)
    ELSE '[]'::json END AS items
),
disc_kinds AS (
  SELECT CASE WHEN to_regclass('semantic_qa.discovery_passages') IS NOT NULL
    THEN (SELECT coalesce(json_agg(row_to_json(d)), '[]'::json) FROM (
      SELECT discovery_kind AS kind, count(*)::bigint AS count
      FROM semantic_qa.discovery_passages
      GROUP BY 1 ORDER BY 2 DESC
    ) d)
    ELSE '[]'::json END AS items
),
tbls AS (
  SELECT coalesce(json_agg(row_to_json(t)), '[]'::json) AS items FROM (
    SELECT s.relname AS "tableName",
           s.n_live_tup::bigint AS "liveTuples",
           s.n_dead_tup::bigint AS "deadTuples",
           s.seq_scan::bigint AS "seqScans",
           s.idx_scan::bigint AS "idxScans",
           pg_size_pretty(pg_total_relation_size(s.relid)) AS "totalSize",
           pg_total_relation_size(s.relid)::bigint AS "totalBytes",
           pg_size_pretty(pg_relation_size(s.relid)) AS "tableSize",
           pg_size_pretty(pg_indexes_size(s.relid)) AS "indexesSize",
           greatest(s.last_analyze, s.last_autoanalyze) AS "lastAnalyzedAt"
    FROM pg_stat_user_tables s
    WHERE s.schemaname = 'semantic_qa'
      AND s.relname NOT LIKE '%stage_sync%'
      AND s.relname NOT LIKE 'records_seen_sync%'
    ORDER BY pg_total_relation_size(s.relid) DESC
  ) t
),
stage_tbls AS (
  SELECT coalesce(json_agg(row_to_json(st)), '[]'::json) AS items FROM (
    SELECT tablename AS "tableName",
           pg_size_pretty(pg_total_relation_size('semantic_qa.' || quote_ident(tablename))) AS "totalSize",
           pg_total_relation_size('semantic_qa.' || quote_ident(tablename))::bigint AS "totalBytes"
    FROM pg_tables
    WHERE schemaname = 'semantic_qa'
      AND (tablename LIKE '%stage_sync%' OR tablename LIKE '%stage_rebuild%' OR tablename LIKE 'records_seen_sync%')
    ORDER BY 3 DESC
  ) st
),
idxs AS (
  SELECT coalesce(json_agg(row_to_json(ix)), '[]'::json) AS items FROM (
    SELECT i.tablename AS "tableName",
           i.indexname AS "indexName",
           pg_size_pretty(pg_relation_size(sui.indexrelid)) AS "size",
           pg_relation_size(sui.indexrelid)::bigint AS "bytes",
           coalesce(sui.idx_scan, 0)::bigint AS "scans",
           coalesce(sui.idx_tup_read, 0)::bigint AS "tuplesRead",
           i.indexdef AS "indexDef"
    FROM pg_indexes i
    LEFT JOIN pg_stat_user_indexes sui
      ON sui.schemaname = i.schemaname AND sui.relname = i.tablename AND sui.indexrelname = i.indexname
    WHERE i.schemaname = 'semantic_qa'
      AND i.tablename NOT LIKE '%stage_sync%'
      AND i.tablename NOT LIKE 'records_seen_sync%'
    ORDER BY i.tablename, pg_relation_size(sui.indexrelid) DESC NULLS LAST, i.indexname
  ) ix
),
runs AS (
  SELECT CASE WHEN to_regclass('semantic_qa.sync_runs') IS NOT NULL
    THEN (SELECT coalesce(json_agg(row_to_json(r)), '[]'::json) FROM (
      SELECT id, mode, status, processed::bigint AS processed, changed::bigint AS changed,
             total::bigint AS total, error, started_at AS "startedAt", finished_at AS "finishedAt"
      FROM semantic_qa.sync_runs
      ORDER BY started_at DESC LIMIT 8
    ) r)
    ELSE '[]'::json END AS items
),
txns AS (
  SELECT coalesce(json_agg(row_to_json(a)), '[]'::json) AS items FROM (
    SELECT pid, usename AS "user", state,
           round(extract(epoch FROM (now() - query_start))::numeric, 1) AS "queryAgeSec",
           round(extract(epoch FROM (now() - xact_start))::numeric, 1) AS "xactAgeSec",
           left(regexp_replace(coalesce(query, ''), '\s+', ' ', 'g'), 140) AS "queryHead"
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND (state = 'active' OR state = 'idle in transaction')
    ORDER BY xact_start NULLS LAST
    LIMIT 10
  ) a
)
SELECT json_build_object(
  'postgresVersion', current_setting('server_version'),
  'databaseName', current_database(),
  'databaseSize', pg_size_pretty(pg_database_size(current_database())),
  'semanticQaSize', pg_size_pretty(coalesce((
    SELECT sum(pg_total_relation_size('semantic_qa.' || quote_ident(tablename)))
    FROM pg_tables WHERE schemaname = 'semantic_qa'
  ), 0)),
  'extensions', coalesce((SELECT items FROM ext), '[]'::json),
  'corpus', (SELECT item FROM corp),
  'counts', (SELECT item FROM counts),
  'languages', (SELECT items FROM langs),
  'discoveryKinds', (SELECT items FROM disc_kinds),
  'tables', (SELECT items FROM tbls),
  'stageTables', (SELECT items FROM stage_tbls),
  'indexes', (SELECT items FROM idxs),
  'recentRuns', (SELECT items FROM runs),
  'activeTransactions', (SELECT items FROM txns)
) AS report;
`;

function enrichDbReport(report) {
  if (!report || typeof report !== 'object') return null;
  const indexes = Array.isArray(report.indexes)
    ? report.indexes.map((ix) => ({
      ...ix,
      engine: classifyIndexEngine(ix.indexDef),
    }))
    : [];
  const hasParadeBm25 = indexes.some((ix) => ix.engine === 'paradedb_bm25');
  const hasHnsw = indexes.some((ix) => ix.engine === 'pgvector_hnsw');
  return {
    ...report,
    indexes,
    capabilities: {
      hasParadeBm25,
      hasHnsw,
      paradeIndexCount: indexes.filter((ix) => ix.engine === 'paradedb_bm25').length,
      hnswIndexCount: indexes.filter((ix) => ix.engine === 'pgvector_hnsw').length,
      ginIndexCount: indexes.filter((ix) => ix.engine === 'gin_fts' || ix.engine === 'gin_trgm').length,
      totalIndexCount: indexes.length,
    },
  };
}

async function collectDbNuances(pool) {
  const { rows } = await pool.query(DB_NUANCES_SQL);
  return enrichDbReport(rows[0]?.report || null);
}

async function collectLocalGpuTelemetry(ollamaBaseUrl = 'http://127.0.0.1:11434') {
  const result = { gpu: null, ollamaLoaded: [], ollamaModels: [] };
  try {
    const { stdout } = await execFileAsync('nvidia-smi', [
      '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
      '--format=csv,noheader,nounits',
    ], { timeout: 3000 });
    const line = String(stdout || '').trim().split(/\r?\n/u)[0] || '';
    if (line) {
      const [name, util, memUsed, memTotal, temp, power] = line.split(',').map((s) => s.trim());
      result.gpu = {
        name,
        utilizationPct: Number(util) || 0,
        memoryUsedMiB: Number(memUsed) || 0,
        memoryTotalMiB: Number(memTotal) || 0,
        temperatureC: Number(temp) || 0,
        powerW: Number(power) || 0,
      };
    }
  } catch { /* no nvidia-smi */ }

  try {
    const [psRes, tagsRes] = await Promise.all([
      fetch(`${ollamaBaseUrl}/api/ps`, { signal: AbortSignal.timeout(2500) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch(`${ollamaBaseUrl}/api/tags`, { signal: AbortSignal.timeout(2500) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (Array.isArray(psRes?.models)) {
      result.ollamaLoaded = psRes.models.map((m) => {
        const total = Number(m.size) || 0;
        const vram = Number(m.size_vram) || 0;
        const gpuPct = total > 0 ? Math.round((vram / total) * 100) : 0;
        return {
          name: m.name,
          digest: m.digest,
          sizeMB: Math.round(total / (1024 * 1024)),
          vramMB: Math.round(vram / (1024 * 1024)),
          gpuPct,
          processor: gpuPct >= 99 ? '100% GPU' : gpuPct > 0 ? `${gpuPct}% GPU / ${100 - gpuPct}% CPU` : '100% CPU',
        };
      });
    }
    if (Array.isArray(tagsRes?.models)) {
      result.ollamaModels = tagsRes.models.map((m) => ({ name: m.name, digest: m.digest }));
    }
  } catch { /* ollama offline */ }

  return result;
}

async function collectLocalGpuJob() {
  const logPath = String(process.env.USP_GPU_JOB_LOG || '').trim();
  const tsvPath = String(process.env.USP_GPU_JOB_TSV || '').trim();
  const totalUnique = Number(process.env.USP_GPU_JOB_TOTAL_UNIQUE || 0);
  const vpsExisting = Number(process.env.USP_GPU_JOB_VPS_EXISTING || 0);
  const localReused = Number(process.env.USP_GPU_JOB_LOCAL_REUSED || 0);
  if (!logPath && !tsvPath) return null;

  const job = {
    active: false,
    completed: false,
    totalUnique,
    vpsExisting,
    localReused,
    gpuTarget: 0,
    gpuDone: 0,
    ratePerSec: 0,
    elapsedMin: 0,
    etaMin: null,
    tsvSizeMB: 0,
    lastUpdatedAt: null,
    recentLogs: [],
  };

  if (logPath && fs.existsSync(logPath)) {
    const raw = await fsp.readFile(logPath, 'utf8').catch(() => '');
    const lines = raw.split(/\r?\n/u).filter(Boolean);
    job.recentLogs = lines.slice(-14);
    for (const line of lines) {
      const targetMatch = line.match(/Remaining for local GPU embedding:\s*(\d+)/);
      if (targetMatch) job.gpuTarget = Number(targetMatch[1]);
      const reusedMatch = line.match(/Already in .*?:\s*(\d+)/);
      if (reusedMatch && !job.localReused) job.localReused = Number(reusedMatch[1]);
      const progMatch = line.match(/GPU progress:\s*(\d+)\/(\d+)\s*\(([\d.]+)%\)\s*\|\s*([\d.]+)\s*emb\/s\s*\|\s*elapsed\s*([\d.]+)m\s*\|\s*ETA\s*([\d.]+)m/);
      if (progMatch) {
        job.gpuDone = Number(progMatch[1]);
        job.gpuTarget = Number(progMatch[2]);
        job.ratePerSec = Number(progMatch[4]);
        job.elapsedMin = Number(progMatch[5]);
        job.etaMin = Number(progMatch[6]);
      }
      if (/^DONE!/i.test(line)) {
        job.completed = true;
        if (job.gpuTarget > 0) job.gpuDone = job.gpuTarget;
        job.etaMin = 0;
      }
    }
  }

  if (tsvPath && fs.existsSync(tsvPath)) {
    const stat = await fsp.stat(tsvPath).catch(() => null);
    if (stat) {
      job.tsvSizeMB = Number((stat.size / (1024 * 1024)).toFixed(1));
      job.lastUpdatedAt = stat.mtime.toISOString();
      const ageMs = Date.now() - stat.mtimeMs;
      job.active = !job.completed && ageMs < 180000;
      // Estimate live vector count between 1200-step log lines (~12.4 KB per 1024-dim vector line)
      if (!job.completed && job.gpuTarget > 0) {
        const approxLines = Math.max(0, Math.round(stat.size / 12450) - job.localReused);
        if (approxLines > job.gpuDone && approxLines <= job.gpuTarget) {
          job.gpuDoneEstimate = approxLines;
        }
      }
    }
  }

  const effectiveGpuDone = Math.max(job.gpuDone, job.gpuDoneEstimate || 0);
  const overallDone = job.vpsExisting + job.localReused + effectiveGpuDone;
  const overallTotal = job.totalUnique || (job.vpsExisting + job.localReused + job.gpuTarget);
  job.gpuPercent = job.gpuTarget > 0 ? Number(((effectiveGpuDone / job.gpuTarget) * 100).toFixed(1)) : 0;
  job.overallDone = overallDone;
  job.overallTotal = overallTotal;
  job.overallPercent = overallTotal > 0 ? Number(((overallDone / overallTotal) * 100).toFixed(1)) : 0;
  return job;
}

let remoteCache = { at: 0, data: null, promise: null };

async function fetchRemoteProductionSnapshot({ force = false } = {}) {
  const sshHost = String(process.env.USP_MONITOR_SSH_HOST || '').trim();
  const pgContainer = String(process.env.USP_MONITOR_PG_CONTAINER || '1rtdi1bvoe8560eoczo0190r').trim();
  if (!sshHost || !SAFE_SSH_HOST_RE.test(sshHost) || !SAFE_CONTAINER_RE.test(pgContainer)) {
    return null;
  }
  const now = Date.now();
  if (!force && remoteCache.data && (now - remoteCache.at) < 10000) {
    return remoteCache.data;
  }
  if (remoteCache.promise) return remoteCache.promise;

  const remoteScript = [
    'set -e',
    'echo "===CONTAINERS==="',
    `sudo -n docker ps --format '{{.Names}}\t{{.Image}}\t{{.Status}}' | grep -E '^(usp-search-model|usp-search-service|usp-ask-service|${pgContainer})' || true`,
    'echo "===STATS==="',
    `sudo -n docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' usp-search-model usp-search-service usp-ask-service ${pgContainer} 2>/dev/null || true`,
    'echo "===SEARCH_STATUS==="',
    'sudo -n docker exec usp-search-service node -e \'fetch("http://127.0.0.1:8790/status",{headers:{authorization:"Bearer "+process.env.USP_SEARCH_TOKEN}}).then(r=>r.text()).then(console.log)\' 2>/dev/null || echo "{}"',
    'echo "===ASK_HEALTH==="',
    'sudo -n docker exec usp-ask-service node -e \'fetch("http://127.0.0.1:8795/health",{headers:{authorization:"Bearer "+process.env.USP_ASK_TOKEN}}).then(r=>r.text()).then(console.log)\' 2>/dev/null || echo "{}"',
    'echo "===DB_NUANCES==="',
    `sudo -n docker exec -i ${pgContainer} psql -U postgres -d postgres -t -A -q <<'__USP_SQL__'`,
    DB_NUANCES_SQL,
    '__USP_SQL__',
  ].join('\n');

  remoteCache.promise = (async () => {
    try {
      const { stdout } = await new Promise((resolve, reject) => {
        const child = execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', sshHost, 'sh'], {
          timeout: 15000,
          maxBuffer: 8 * 1024 * 1024,
        }, (err, out, stderr) => {
          if (err) reject(new Error(stderr || err.message));
          else resolve({ stdout: out });
        });
        child.stdin.write(remoteScript + '\n');
        child.stdin.end();
      });

      const sections = {};
      let current = '';
      for (const line of String(stdout || '').split(/\r?\n/u)) {
        const m = line.match(/^===([A-Z_]+)===$/);
        if (m) {
          current = m[1];
          sections[current] = [];
        } else if (current) {
          sections[current].push(line);
        }
      }

      const containerMap = new Map();
      for (const line of sections.CONTAINERS || []) {
        const [name, image, status] = line.split('\t');
        if (name) containerMap.set(name, { name, image, status, cpu: '—', mem: '—' });
      }
      for (const line of sections.STATS || []) {
        const [name, cpu, mem] = line.split('\t');
        if (name) {
          const item = containerMap.get(name) || { name, image: '—', status: 'running' };
          item.cpu = cpu || '—';
          item.mem = mem || '—';
          containerMap.set(name, item);
        }
      }

      const parseLastJson = (lines) => {
        for (let i = (lines || []).length - 1; i >= 0; i--) {
          const t = String(lines[i] || '').trim();
          if (t.startsWith('{') && t.endsWith('}')) {
            try { return JSON.parse(t); } catch { /* continue */ }
          }
        }
        return null;
      };

      const searchStatus = parseLastJson(sections.SEARCH_STATUS);
      const askHealth = parseLastJson(sections.ASK_HEALTH);
      const dbRaw = parseLastJson(sections.DB_NUANCES);

      const snapshot = {
        ok: true,
        host: sshHost,
        fetchedAt: new Date().toISOString(),
        containers: [...containerMap.values()],
        searchService: searchStatus,
        askService: askHealth,
        db: enrichDbReport(dbRaw),
      };
      remoteCache = { at: Date.now(), data: snapshot, promise: null };
      return snapshot;
    } catch (error) {
      remoteCache.promise = null;
      return { ok: false, host: sshHost, error: error.message, fetchedAt: new Date().toISOString() };
    }
  })();

  return remoteCache.promise;
}

module.exports = {
  DB_NUANCES_SQL,
  classifyIndexEngine,
  collectDbNuances,
  collectLocalGpuTelemetry,
  collectLocalGpuJob,
  fetchRemoteProductionSnapshot,
};
