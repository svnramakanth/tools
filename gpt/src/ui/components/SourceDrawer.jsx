import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

export function SourceDrawer({ source, runtime, onClose }) {
  const [document, setDocument] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setDocument(null); setError('');
    if (!source) return undefined;
    let cancelled = false;
    const controller = new AbortController();
    const query = new URLSearchParams({ passageIndex: String(source.passageIndex ?? 0), start: String(source.start ?? 0), end: String(source.end ?? 0) });
    api(runtime, `/sources/${encodeURIComponent(source.sourceId)}?${query}`, { signal: controller.signal })
      .then((payload) => { if (!cancelled) setDocument(payload.source); })
      .catch((reason) => { if (!cancelled && reason?.name !== 'AbortError') setError(reason.message); });
    return () => { cancelled = true; controller.abort(); };
  }, [source, runtime]);
  if (!source) return null;
  const metadata = source.metadata || {};
  return <aside className="gpt-source-drawer">
    <div className="gpt-source-head"><div><span className="gpt-eyebrow">Source {source.citationNumber}</span><h3>{source.title || source.sourceId}</h3></div><button type="button" className="gpt-icon-button" onClick={onClose} aria-label="Close source">×</button></div>
    <div className="gpt-source-meta"><span>{metadata.source_type || 'Corpus source'}</span><span>{metadata.record_date || 'Date unavailable'}</span><span>{source.sourceId}</span></div>
    <div className="gpt-source-excerpt-label">{source.adjudication?.verbatim ? 'Exact quote from corpus' : 'Retrieved corpus span'}</div>
    <blockquote>{source.excerpt}</blockquote>
    {error ? <div className="alert error">{error}</div> : null}
    {!document && !error ? <div className="gpt-source-loading">Opening full source…</div> : null}
    {document ? <div className="gpt-full-source">
      <h4>Complete teaching / record</h4>
      {document.records.map((record) => {
        const selected = record.sourceId === document.sourceId || record.sourceId === source.sourceId;
        const highlight = selected ? document.highlight : null;
        const answer = String(record.answer || '');
        return <section key={record.sourceId} className={selected ? 'highlighted' : ''}><div className="gpt-source-record-id">{record.sourceId}</div><div>{highlight ? <>{answer.slice(0, highlight.start)}<mark>{answer.slice(highlight.start, highlight.end)}</mark>{answer.slice(highlight.end)}</> : answer}</div></section>;
      })}
    </div> : null}
  </aside>;
}
