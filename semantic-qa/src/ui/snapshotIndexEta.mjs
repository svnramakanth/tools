export function estimateSnapshotEmbeddingSeconds(job, workload, sample) {
  if (job.mode !== 'rebuild' || job.status !== 'running' || workload?.records !== job.total ||
      sample?.job?.id !== job.id) return null;
  const answers = Number(job.passages || 0);
  const discovery = Number(job.discoveryPassages || 0);
  const remaining = workload.answerPassages - answers + workload.discoveryPassages - discovery;
  if (!Number.isFinite(remaining) || remaining <= 0 ||
      answers > workload.answerPassages || discovery > workload.discoveryPassages) return null;

  const elapsedSeconds = (Date.parse(sample.serverDate) - Date.parse(job.createdAt)) / 1000;
  const freshEmbeddings = (sample.job.passages || 0) + (sample.job.discoveryPassages || 0) - (sample.job.reusedEmbeddings || 0);
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 120 || freshEmbeddings < 128) return null;

  return Math.ceil(remaining * elapsedSeconds / freshEmbeddings);
}
