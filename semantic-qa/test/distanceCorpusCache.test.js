const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createDistanceCorpusCache } = require('../src/distanceCorpusCache');

test('long corpus loads use a separate read-only transaction and release the connection', async () => {
  const statements = [];
  const client = { async query(sql) { statements.push(sql); }, release() { statements.push('release'); } };
  const pool = { async query() { return { rows: [{ answer_version: 'a1', record_version: 'r1' }] }; },
    async connect() { return client; } };
  const cache = createDistanceCorpusCache(async connection => {
    assert.equal(connection, client);
    await connection.query('load corpus');
    return 'index';
  });
  assert.equal(await cache.get(pool), 'index');
  assert.deepEqual(statements, ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
    "SET LOCAL statement_timeout = '120s'", 'load corpus', 'COMMIT', 'release']);
});

test('cache expiration checks the corpus version and rebuilds only after its data changes', async () => {
  let version = 'first';
  let clock = 0;
  let loads = 0;
  const pool = { async query() { return { rows: [{ answer_version: version, record_version: 'r1' }] }; } };
  const cache = createDistanceCorpusCache(async () => ({ load: ++loads }), { now: () => clock });
  const [initial, parallel] = await Promise.all([cache.get(pool), cache.get(pool)]);
  assert.equal(initial, parallel);
  clock += 5 * 60 * 1000;
  assert.equal(await cache.get(pool), initial);
  version = 'second';
  clock += 5 * 60 * 1000;
  assert.deepEqual(await cache.get(pool), { load: 2 });
});

test('a corpus that changes during a rebuild is checked again on the next request', async () => {
  let generation = 1;
  let reads = 0;
  const pool = { async query() { return { rows: [{ answer_version: generation, record_version: 1 }] }; } };
  const cache = createDistanceCorpusCache(async () => {
    if (++reads === 1) generation++;
    return generation;
  });
  assert.equal(await cache.get(pool), 2);
  assert.equal(await cache.get(pool), 2);
  assert.equal(reads, 2);
});

test('a new process can reuse a derived lexical index only for the matching corpus revision', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'qa-distance-test-'));
  const file = path.join(directory, 'positions.v8');
  t.after(async () => { await fs.unlink(file); await fs.rmdir(directory); });
  let answerVersion = 'a1';
  let loads = 0;
  const pool = { async query() { return { rows: [{ database_id: 'db', answer_version: answerVersion, record_version: 'r1' }] }; } };
  const createCache = () => createDistanceCorpusCache(async () => new Map([['mantra', new Uint32Array([++loads, 5])]]),
    { name: 'positions', directoryFor: () => directory });

  const original = await createCache().get(pool);
  assert.deepEqual(await createCache().get(pool), original);
  assert.equal(loads, 1);

  await fs.truncate(file, 32);
  assert.deepEqual((await createCache().get(pool)).get('mantra'), new Uint32Array([2, 5]));
  answerVersion = 'a2';
  assert.deepEqual((await createCache().get(pool)).get('mantra'), new Uint32Array([3, 5]));
});
