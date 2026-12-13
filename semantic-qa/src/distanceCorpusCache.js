const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { cachedDataVersionTag, deserialize, serialize } = require('node:v8');

const CACHE_TTL_MS = 5 * 60 * 1000;
const storageKeys = new WeakMap();
let codeVersion;

function useLocalDistanceCorpusStorage(pool, config) {
  if (process.env.SEMANTIC_QA_LOCAL_WEBSITE_SNAPSHOT !== '1' || !config.connectionString
    || config.connectionString !== process.env.SEMANTIC_QA_LOCAL_INDEX_URL?.trim()) return;
  if (!/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/iu.test(new URL(config.connectionString).hostname)) return;
  const key = createHash('sha256').update(JSON.stringify([process.getuid?.(), config])).digest('hex');
  storageKeys.set(pool, path.join(tmpdir(), `scientific-qa-distance-${key}`));
}

async function fingerprintBuilders() {
  const files = (await fs.readdir(__dirname)).filter(name => /^distance.*\.js$/u.test(name)).sort();
  const dependencies = [...files, 'sourceScope.js', 'sourceTypes.json', 'spiritualEquivalents.js', '../data/spiritual_synonyms.csv'];
  const sources = await Promise.all(dependencies.map(name => fs.readFile(path.join(__dirname, name))));
  const hash = createHash('sha256').update(String(cachedDataVersionTag()));
  for (const [index, name] of dependencies.entries()) hash.update(name).update(sources[index]);
  return hash.digest('hex');
}

async function snapshotSignature(version) {
  codeVersion ??= fingerprintBuilders();
  return createHash('sha256').update(await codeVersion).update(version).digest();
}

async function privateDirectory(directory) {
  const stats = await fs.lstat(directory);
  return stats.isDirectory() && (!process.getuid || (stats.uid === process.getuid() && (stats.mode & 0o077) === 0));
}

async function loadSnapshot(file, signature) {
  if (!(await privateDirectory(path.dirname(file)))) return undefined;
  const handle = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(signature.length);
    const { bytesRead } = await handle.read(header);
    if (bytesRead !== signature.length || !header.equals(signature)) return undefined;
    return deserialize(await handle.readFile());
  } finally {
    await handle.close();
  }
}

async function saveSnapshot(file, signature, index) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    if (!(await privateDirectory(path.dirname(file)))) return;
    await fs.writeFile(temp, [signature, serialize(index)], { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

async function corpusVersion(pool) {
  const { rows: [version] } = await pool.query(`
    SELECT
      (SELECT md5(string_agg(concat_ws(':', answer_unit_id, xmin, content_hash), ',' ORDER BY answer_unit_id))
       FROM semantic_qa.answer_units) AS answer_version,
      (SELECT md5(string_agg(concat_ws(':', source_id, xmin, content_hash), ',' ORDER BY source_id))
       FROM semantic_qa.records) AS record_version,
      (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_id
  `);
  return version && Object.hasOwn(version, 'answer_version') && Object.hasOwn(version, 'record_version')
    ? JSON.stringify([version.database_id, version.answer_version, version.record_version]) : null;
}

async function loadCorpus(pool, load) {
  if (typeof pool.connect !== 'function') return load(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Whole-corpus indexing can outlast the interactive query timeout on a cold database.
    await client.query("SET LOCAL statement_timeout = '120s'");
    const result = await load(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function createDistanceCorpusCache(load, { now = Date.now, name, directoryFor = pool => storageKeys.get(pool) } = {}) {
  let entries = new WeakMap();
  function get(pool) {
    const previous = entries.get(pool);
    if (previous?.expiresAt > now()) return previous.promise;
    const entry = { expiresAt: Infinity, version: null };
    entry.promise = (async () => {
      const version = await corpusVersion(pool).catch(() => null);
      if (version !== null && version === previous?.version) {
        entry.version = version;
        entry.expiresAt = now() + CACHE_TTL_MS;
        return previous.promise;
      }
      const directory = name && directoryFor(pool);
      const file = directory && path.join(directory, `${name}.v8`);
      const signature = file && version !== null ? await snapshotSignature(version).catch(() => null) : null;
      const snapshot = signature ? await loadSnapshot(file, signature).catch(() => undefined) : undefined;
      const index = snapshot ?? await loadCorpus(pool, load);
      const confirmed = version === null ? null : await corpusVersion(pool).catch(() => null);
      entry.version = confirmed === version ? confirmed : null;
      entry.expiresAt = confirmed === version ? now() + CACHE_TTL_MS : now();
      if (signature && snapshot === undefined && entry.version === version) {
        await saveSnapshot(file, signature, index).catch(() => {});
      }
      return index;
    })().catch(error => {
      if (entries.get(pool) === entry) entries.delete(pool);
      throw error;
    });
    entries.set(pool, entry);
    return entry.promise;
  }
  return { get, clear() { entries = new WeakMap(); } };
}

module.exports = { createDistanceCorpusCache, useLocalDistanceCorpusStorage };
