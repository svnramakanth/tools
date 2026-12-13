import { useEffect, useState } from 'react';
import { toolSegments, useLocation } from './navigation.mjs';

export function useBackupJob(home, readJob, subscribe, getDownloadUrl) {
  const { pathname } = useLocation();
  const [section, detail, id] = toolSegments(pathname, home);
  const jobId = section === 'run' && detail === 'jobs' ? id : undefined;
  const [status, setStatus] = useState('Idle');
  const [progress, setProgress] = useState({ percent: 0, phase: '—', bytes: 0 });
  const [logs, setLogs] = useState('');
  const [error, setError] = useState('');
  const [downloadUrl, setDownloadUrl] = useState('');
  const [running, setRunning] = useState(false);

  useEffect(() => {
    let active = true;
    let events;
    setStatus(jobId ? 'Loading…' : 'Idle');
    setProgress({ percent: 0, phase: '—', bytes: 0 });
    setLogs('');
    setError('');
    setDownloadUrl('');
    setRunning(Boolean(jobId));
    if (!jobId) return;

    function applyStatus(job) {
      setRunning(job.status === 'running');
      if (job.status === 'done') {
        setStatus('Done');
        setProgress((current) => ({ ...current, percent: 100, phase: 'done' }));
        setDownloadUrl(getDownloadUrl(jobId));
      } else if (job.status === 'running') setStatus('Running…');
      else if (job.status === 'cancelled') setStatus('Cancelled');
      else setStatus('Error');
      if (job.error) setError(job.error);
    }

    readJob(jobId).then(({ job }) => {
      if (!active) return;
      applyStatus(job);
      events = subscribe(jobId, {
        onLog: (line) => setLogs((current) => current ? `${current}\n${line}` : String(line)),
        onProgress: (value) => {
          const percent = Math.max(0, Math.min(100, Number(value.percent) || 0));
          setProgress({ percent, phase: value.phase || 'running', bytes: value.bytes || 0 });
          if (job.status === 'running') setStatus(`${percent}%`);
        },
        onStatus: (result) => { events.close(); applyStatus(result); },
      });
    }).catch((reason) => {
      if (!active) return;
      setError(reason.message);
      setStatus('Error');
      setRunning(false);
    });
    return () => { active = false; events?.close(); };
  }, [jobId, readJob, subscribe, getDownloadUrl]);

  return { jobId, status, progress, logs, error, running, downloadUrl };
}
