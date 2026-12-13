import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateSnapshotEmbeddingSeconds } from '../src/ui/snapshotIndexEta.mjs';

const workload = { records: 100, answerPassages: 3000, discoveryPassages: 1000 };
const job = {
  id: 'run', mode: 'rebuild', status: 'running', total: 100,
  createdAt: '2026-12-03T10:00:00Z', passages: 800, discoveryPassages: 200, reusedEmbeddings: 600,
};

test('embedding ETA measures fresh embeddings and includes both passage types', () => {
  const sample = { job, serverDate: 'Thu, 03 Dec 2026 10:10:00 GMT' };
  assert.equal(estimateSnapshotEmbeddingSeconds(job, workload, sample), 4500);
});

test('embedding ETA waits for a usable sample and the matching rebuild workload', () => {
  const sample = { job, serverDate: 'Thu, 03 Dec 2026 10:00:25 GMT' };
  assert.equal(estimateSnapshotEmbeddingSeconds(job, workload, sample), null);
  assert.equal(estimateSnapshotEmbeddingSeconds(job, { ...workload, records: 99 }, {
    job, serverDate: 'Thu, 03 Dec 2026 10:10:00 GMT',
  }), null);
  assert.equal(estimateSnapshotEmbeddingSeconds({ ...job, mode: 'incremental' }, workload, sample), null);
});
