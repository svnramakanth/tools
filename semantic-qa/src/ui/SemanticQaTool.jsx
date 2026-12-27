import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { followLink, navigateTo, toolSegments, toolUrl, useLocation } from '../../../src/ui/navigation.mjs';
import { DEFAULT_SETTINGS, LOCAL_DEMO_SETTINGS, UNIVERSAL_QA_SETTINGS, mergeSettings, reconcileCatalogMapping, stripSecrets } from './settings.mjs';
import sourceTypes from '../sourceTypes.json';
import { estimateSnapshotEmbeddingSeconds } from './snapshotIndexEta.mjs';
import './semantic-qa.css';

const STANDALONE_RUNTIME = {
  toolId: 'semantic-qa',
  apiBasePath: '/api',
  homePath: '/',
  storagePrefix: 'semantic-qa.standalone',
};

const LANGUAGE_OPTIONS = [
  ['ENG', 'English (default)'],
  ['all', 'All languages'],
  ['TEL', 'Telugu'],
  ['MAM', 'Malayalam'],
  ['SAN', 'Sanskrit'],
  ['HIN', 'Hindi'],
];

function sourceOptions(runtime) {
  if (runtime.websiteSnapshot) return Object.entries({ ...sourceTypes, discourse: 'Discourses and migrated discourses' });
  return Object.entries(sourceTypes).filter(([type]) => ['all', 'discourse', 'qa'].includes(type));
}

function sourceReaderRequest(location, reference) {
  if (!reference) return null;
  const passage = location.searchParams.get('passage');
  const parts = passage?.split(',') || [];
  const [startText, endText, textHash] = parts.splice(-3);
  const sourceId = parts.join(',');
  const start = Number(startText);
  const end = Number(endText);
  const highlights = sourceId && /^[0-9a-f]{64}$/u.test(textHash || '') && Number.isSafeInteger(start)
    && Number.isSafeInteger(end) && start >= 0 && end > start
    ? [{ sourceId, start, end, textHash, label: 'Matching passage' }] : [];
  const saved = window.history.state?.sourceReader;
  if (saved?.reference === reference) return saved;
  return { reference, highlights, legacyPassage: Boolean(passage && !highlights.length) };
}

function sourceReaderUrl(runtime, segments, query, request) {
  const first = request.highlights?.find(({ sourceId, start, end, textHash }) => sourceId && textHash && Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start);
  return toolUrl(runtime.homePath, [...segments, 'sources', request.reference], {
    ...query, passage: first ? `${first.sourceId},${first.start},${first.end},${first.textHash}` : '',
  });
}

function closeSourceReader(returnUrl) {
  if (window.history.state?.sourceReader) window.history.back();
  else navigateTo(returnUrl, { replace: true });
}

function joinPath(base, path) {
  return `${String(base || '/api').replace(/\/+$/, '')}/${String(path || '').replace(/^\/+/, '')}`;
}

function getAuthToken() {
  const fromUrl = new URLSearchParams(window.location.search).get('token') || '';
  if (fromUrl) localStorage.setItem('tools.authToken', fromUrl);
  return fromUrl || localStorage.getItem('tools.authToken') || '';
}

function authQuery(url) {
  const token = getAuthToken();
  if (!token) return url;
  const parsed = new URL(url, window.location.origin);
  parsed.searchParams.set('token', token);
  return parsed.toString();
}

async function api(runtime, path, { body, method = 'POST', timeoutMs = 30000, includeServerDate = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const token = getAuthToken();
  try {
    const response = await fetch(joinPath(runtime.apiBasePath, path), {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { 'x-tools-auth': token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok === false) {
      const message = typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error || response.statusText);
      throw new Error(message || 'Request failed');
    }
    return includeServerDate ? { ...payload, serverDate: response.headers.get('date') } : payload;
  } finally {
    clearTimeout(timer);
  }
}

function connectionConfigured(connection) {
  return Boolean(String(connection?.connectionString || '').trim() ||
    (String(connection?.host || '').trim() && String(connection?.user || '').trim() && String(connection?.database || '').trim()));
}

function mappingConfigured(mapping) {
  return Boolean(mapping?.schema && mapping?.table && mapping?.idColumn && mapping?.questionColumn && mapping?.answerColumn);
}

function DiagnosticRow({ label, check, pendingText }) {
  const status = check?.status || 'unknown';
  const text = status === 'ready'
    ? (label === 'Index PostgreSQL' && !check.details?.vectorVersion ? 'Connected; pgvector is not enabled yet' : 'Ready')
    : status === 'error' ? check.error : status === 'not_configured' ? check.error : pendingText;
  return (
    <div className="qa-diagnostic-row">
      <span className={`qa-status-dot ${status}`} aria-hidden="true" />
      <div><strong>{label}</strong><div className="hint">{text}</div></div>
      <span className="badge">{status.replace('_', ' ')}</span>
    </div>
  );
}

function SetupScreen({ runtime, settings, onNavigate, onLoadDemo, onLoadUniversal }) {
  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const diagnose = async () => {
    setBusy(true);
    setError('');
    try {
      setReport(await api(runtime, '/diagnostics', {
        body: {
          sourceConnection: settings.sourceConnection,
          indexConnection: settings.indexConnection,
          ollamaBaseUrl: settings.ollamaBaseUrl,
          model: settings.model,
          summaryModel: settings.summaryModel,
          deepSummaryModel: settings.deepSummaryModel,
          hardwarePreference: settings.summaryHardwarePreference,
        },
        timeoutMs: 180000,
      }));
    } catch (diagnosticError) {
      setError(diagnosticError.message);
    } finally { setBusy(false); }
  };

  const mappingReady = mappingConfigured(settings.mapping);
  const loadDemo = () => {
    onLoadDemo();
    setReport(null);
    setError('');
  };
  return (
    <div className="qa-stack">
      <div className="card qa-onboarding">
        <div className="qa-card-title">
          <div><h3>Make the retrieval pipeline ready</h3><div className="hint">The local demo supplies a sample corpus; Ollama and PostgreSQL still run as real services.</div></div>
          <div className="toolbar">
            <button className="btn" onClick={loadDemo} disabled={busy}>Load sample demo</button>
            <button className="btn" onClick={() => { onLoadUniversal(); setReport(null); setError(''); }} disabled={busy}>Load universal Q&A</button>
            <button className="btn primary" onClick={diagnose} disabled={busy}>{busy ? 'Checking…' : 'Run diagnostics'}</button>
          </div>
        </div>
        {error ? <div className="alert warn" style={{ marginTop: 14 }}>{error}</div> : null}
        <div className="qa-diagnostics">
          <DiagnosticRow label="Tool API" check={report?.checks?.api} pendingText="Run diagnostics to verify" />
          <DiagnosticRow label="Ollama + embedding model" check={report?.checks?.ollama} pendingText="Requires a running Ollama service" />
          <DiagnosticRow label="Deep Search Qwen" check={report?.checks?.summaryModel} pendingText="Required only for Deep Search" />
          <DiagnosticRow label="Source PostgreSQL" check={report?.checks?.sourceDatabase} pendingText="Requires Q&A credentials, or load the local demo" />
          <DiagnosticRow label="Index PostgreSQL" check={report?.checks?.indexDatabase} pendingText="Requires a writable database, or load the local demo" />
          <div className="qa-diagnostic-row">
            <span className={`qa-status-dot ${mappingReady ? 'ready' : 'not_configured'}`} aria-hidden="true" />
            <div><strong>Corpus field mapping</strong><div className="hint">{mappingReady ? `${settings.mapping.schema}.${settings.mapping.table}` : 'Choose ID, question, and answer columns in Settings'}</div></div>
            <span className="badge">{mappingReady ? 'ready' : 'not configured'}</span>
          </div>
        </div>
      </div>

      <div className="qa-setup-grid">
        <div className="card"><span className="qa-step-number">1</span><h3>Install and start Ollama</h3><pre className="qa-command">brew install ollama{`\n`}brew services start ollama{`\n`}ollama pull {settings.model}{`\n`}ollama pull {settings.deepSummaryModel}</pre><div className="hint">The embedding model finds teachings. Deep Search uses a reasoning-capable Qwen model only to select and classify exact source text.</div></div>
        <div className="card"><span className="qa-step-number">2</span><h3>Connect both databases</h3><div className="hint">The source account is read-only. The index account must be able to create the vector extension, schema, tables, and index.</div><button className="btn" style={{ marginTop: 12 }} onClick={() => onNavigate('settings')}>Open Settings</button></div>
        <div className="card"><span className="qa-step-number">3</span><h3>Map the corpus</h3><div className="hint">Discover the source catalog and select a unique ID, question, answer, and optional metadata/order fields.</div><button className="btn" style={{ marginTop: 12 }} onClick={() => onNavigate('settings')}>Configure mapping</button></div>
        <div className="card"><span className="qa-step-number">4</span><h3>Build the index</h3><div className="hint">Initialize pgvector, then run Full rebuild once. Later source changes can use Incremental sync.</div><button className="btn" style={{ marginTop: 12 }} onClick={() => onNavigate('index')}>Open Index</button></div>
      </div>
    </div>
  );
}

function ConnectionFields({ value, onChange, label }) {
  const set = (key, next) => onChange({ ...value, [key]: next });
  return (
    <div className="qa-connection">
      <div className="section-title">{label}</div>
      <label className="field full">
        <span className="field-label">Connection string (kept in memory only)</span>
        <input type="password" autoComplete="off" value={value.connectionString} onChange={(event) => set('connectionString', event.target.value)} placeholder="postgresql://user:password@host:5432/database" />
      </label>
      <div className="form-grid">
        <label className="field" style={{ gridColumn: 'span 4' }}><span className="field-label">Host</span><input value={value.host} onChange={(event) => set('host', event.target.value)} /></label>
        <label className="field" style={{ gridColumn: 'span 2' }}><span className="field-label">Port</span><input type="number" value={value.port} onChange={(event) => set('port', Number(event.target.value))} /></label>
        <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Database</span><input value={value.database} onChange={(event) => set('database', event.target.value)} /></label>
        <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">SSL mode</span><select value={value.sslMode} onChange={(event) => set('sslMode', event.target.value)}><option value="disable">disable</option><option value="prefer">prefer</option><option value="require">require</option><option value="verify-full">verify-full</option><option value="no-verify">no-verify</option></select></label>
        <label className="field"><span className="field-label">User</span><input value={value.user} onChange={(event) => set('user', event.target.value)} /></label>
        <label className="field"><span className="field-label">Password (kept in memory only)</span><input type="password" autoComplete="off" value={value.password} onChange={(event) => set('password', event.target.value)} /></label>
      </div>
    </div>
  );
}

function StatusMessage({ status }) {
  if (!status?.message) return null;
  return <div className={`alert ${status.kind === 'error' ? 'warn' : ''}`}>{status.message}</div>;
}

function sameMatch(left, right) {
  if (!left || !right) return false;
  if (left.sourceId != null && right.sourceId != null) {
    return String(left.sourceId) === String(right.sourceId);
  }
  return left.relevanceRank === right.relevanceRank &&
    left.question === right.question &&
    left.answer === right.answer;
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function downloadText(filename, text, type = 'text/markdown;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function HighlightedDocument({ text, highlights }) {
  const safe = (highlights || []).filter((item) => item.start >= 0 && item.end > item.start && item.end <= text.length)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const parts = [];
  let cursor = 0;
  safe.forEach((highlight, index) => {
    if (highlight.start < cursor) return;
    parts.push(text.slice(cursor, highlight.start));
    parts.push(
      <mark
        id={index === 0 ? 'target-discourse-passage' : `evidence-highlight-${index}`}
        key={`${highlight.start}:${highlight.end}`}
        className={`qa-doc-highlight ${highlight.isTargetSnippet ? 'qa-target-passage-highlight' : ''}`}
        title={highlight.label}
      >
        {text.slice(highlight.start, highlight.end)}
      </mark>
    );
    cursor = highlight.end;
  });
  parts.push(text.slice(cursor));
  return <div className="qa-full-document">{parts}</div>;
}

function DiscourseReaderView({ runtime, indexConnection, request, onBack }) {
  const [documentResult, setDocumentResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  useEffect(() => {
    if (!request) return undefined;
    let active = true;
    setDocumentResult(null);
    setError('');
    setBusy(true);
    api(runtime, '/documents/get', {
      body: {
        indexConnection,
        reference: request.reference,
        highlights: request.highlights || [],
      },
      timeoutMs: 60000,
    })
      .then((value) => {
        if (active) {
          const doc = value.document;
          setDocumentResult(doc && { ...doc,
            highlights: doc.highlights?.map((h, i) => i === 0 ? { ...h, isTargetSnippet: true } : h),
          });
          setBusy(false);
        }
      })
      .catch((loadError) => {
        if (active) {
          setError(loadError.message);
          setBusy(false);
        }
      });
    return () => { active = false; };
  }, [request, runtime.apiBasePath, indexConnection]);

  useEffect(() => {
    if (!documentResult?.highlights?.length) return;
    const timer = setTimeout(() => {
      const el = document.getElementById('target-discourse-passage') ||
                 document.getElementById('evidence-highlight-0') ||
                 document.querySelector('.qa-doc-highlight');
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [documentResult]);

  if (!request) return null;
  const isQuestion = documentResult?.sourceType === 'qa';
  const questionText = isQuestion ? String(documentResult.metadata?.question_context || '').trim() : '';
  const heading = documentResult?.title || request.title || 'Source document';
  const showQuestionText = questionText && questionText.replace(/\s+/gu, ' ') !== heading.replace(/\s+/gu, ' ');

  return (
    <article className="qa-reader-page" aria-label={isQuestion ? 'Question and answer reader' : 'Source document reader'}>
      {/* Top navigation bar */}
      <nav className="qa-reader-top-bar" aria-label="Reader navigation">
        <button
          type="button"
          className="qa-reader-back-btn"
          onClick={onBack}
        >
          ← Back to search results
        </button>
        <div className="qa-reader-top-meta">
          <span className="qa-reader-pill">{isQuestion ? 'Q&A' : 'Source document'}</span>
          {documentResult?.sourceGroup && !isQuestion ? (
            <span className="qa-reader-subpill">{documentResult.sourceGroup}</span>
          ) : null}
          {documentResult?.chunks && !isQuestion ? (
            <span className="qa-reader-subpill">
              {documentResult.chunks.length} section{documentResult.chunks.length === 1 ? '' : 's'}
            </span>
          ) : null}
        </div>
      </nav>

      {/* Reader Content Sheet */}
      <div className="qa-reader-container">
        {busy ? (
          <div className="qa-reader-loading">
            <p>Loading source…</p>
          </div>
        ) : null}

        {error ? <div className="alert warn" style={{ marginTop: 24 }}>{error}</div> : null}

        {documentResult ? (
          <>
            <header className="qa-reader-header">
              <div className="qa-reader-header-meta">
                <span className="qa-reader-badge">{isQuestion ? 'Question' : 'Universal-Spirituality'}</span>
                {documentResult.sourceGroup && !isQuestion ? (
                  <span className="qa-reader-id-tag">{documentResult.sourceGroup}</span>
                ) : null}
              </div>
              <h1 className="qa-reader-title">
                {heading}
              </h1>
              {showQuestionText ? <p className="qa-full-document">{questionText}</p> : null}
              <div className="qa-reader-divider" />
            </header>

            {isQuestion ? <h2 className="qa-reader-badge">Source text</h2> : null}
            {documentResult.unverifiedHighlights || request.legacyPassage
              ? <p role="status" className="hint">The linked passage could not be verified in this version of the source.</p> : null}
            <HighlightedDocument text={documentResult.text} highlights={documentResult.highlights} />

            <footer className="qa-reader-footer">
              <div className="qa-reader-divider" />
              <div className="qa-reader-footer-actions">
                <button
                  type="button"
                  className="qa-reader-back-btn large"
                  onClick={onBack}
                >
                  ← Back to search results
                </button>
                <button
                  type="button"
                  className="qa-reader-scroll-top-btn"
                  onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
                >
                  ↑ Back to top
                </button>
              </div>
            </footer>
          </>
        ) : null}
      </div>
    </article>
  );
}

function evidenceSourceTitle(item) {
  return String(item?.sourceTitle || item?.question || '').trim() || `Source ${item?.sourceId || 'unknown'}`;
}

function evidenceTitleLabel(item) {
  const sourceReference = String(item?.sourceGroup || item?.sourceId || '');
  return sourceReference.startsWith('discourse:') ? 'Discourse title' : 'Source title';
}

function deepSummaryMarkdown(question, searchMode, result) {
  const lines = [`# ${result.title || 'Deep Search'}`, '', `**Question:** ${question}`, `**Outcome:** ${result.answerStatus}`, '', result.notice || '', ''];
  for (const paragraph of result.paragraphs || []) lines.push(paragraph.text, '');
  lines.push('## Audit', '');
  Object.entries(result.audit || {}).forEach(([key, value]) => lines.push(`- ${key}: ${value}`));
  lines.push('', '## Evidence', '');
  (result.evidence || []).forEach((item) => lines.push(
    `### [${item.evidenceNumber}] ${evidenceSourceTitle(item)}`,
    '',
    `**Source:** ${item.sourceId}`,
    '',
    item.text,
    '',
  ));
  return `${lines.join('\n')}\n`;
}

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours} hr ${remainingMinutes} min` : `${hours} hr`;
}

function phaseStatusText(status) {
  return ({ completed: 'Done', running: 'In progress', pending: 'Yet to start', skipped: 'Skipped', failed: 'Failed', cancelled: 'Cancelled' })[status] || status;
}

function DeepSummaryProgress({ job, collapsible = false }) {
  const phases = Array.isArray(job?.phases) ? job.phases : [];
  if (!phases.length) return null;
  const overallPercent = Number(job.overallPercent ?? job.percent) || 0;
  const eta = job.status === 'completed'
    ? `Completed in ${formatDuration(job.elapsedSeconds)}`
    : `${job.currentOperation || 'Working'} · elapsed ${formatDuration(job.elapsedSeconds)}`;
  const content = <>
    <div className="qa-overall-progress"><div className="qa-phase-title"><strong>Overall progress</strong><span>{overallPercent}%</span></div><div className="qa-progress"><span style={{ width: `${overallPercent}%` }} /></div><div className="hint">{eta}</div></div>
    <div className="qa-runtime-device"><span className="badge">Device choice: {({ auto: 'Auto', gpu: 'Prefer GPU', cpu: 'CPU only' })[job.hardwarePreference] || 'Auto'}</span><span className="badge">Actual processor: {job.hardware?.runtime?.processor || 'checking after first Ollama batch…'}</span></div>
    <ol className="qa-phase-list">
      {phases.map((phase, index) => <li className={`qa-phase-step ${phase.status}`} key={phase.id}>
        <span className="qa-phase-marker" aria-hidden="true">{phase.status === 'completed' ? '✓' : index + 1}</span>
        <div className="qa-phase-content">
          <div className="qa-phase-title"><strong>Phase {index + 1}: {phase.name}</strong><span>{phaseStatusText(phase.status)}</span></div>
          {phase.status === 'running' ? <><div className="qa-progress"><span style={{ width: `${phase.percent || 0}%` }} /></div><div className="hint">{phase.processed || 0} / {phase.total || '—'} {phase.unit} · {phase.percent || 0}% · elapsed {formatDuration(phase.elapsedSeconds)}{phase.etaSeconds != null ? ` · phase ETA ${formatDuration(phase.etaSeconds)} · projected phase total ${formatDuration(phase.estimatedDurationSeconds)}` : ''}{job.parallelism > 1 ? ` · limit ${job.parallelism} in-flight Ollama requests` : ''}{job.activeRequests ? ` · ${job.activeRequests} in flight` : ''}</div></> : null}
          {phase.status === 'pending' && phase.estimatedDurationSeconds != null ? <div className="hint">Estimated phase duration: {formatDuration(phase.estimatedDurationSeconds)}</div> : null}
          {phase.status === 'completed' && phase.elapsedSeconds != null ? <div className="hint">Finished in {formatDuration(phase.elapsedSeconds)}</div> : null}
        </div>
      </li>)}
    </ol>
  </>;
  return collapsible ? <details className="qa-phase-tracker completed"><summary>{eta}</summary>{content}</details> : <div className="qa-phase-tracker">{content}</div>;
}

function DeepSummary({ question, searchMode, job, onOpenDocument, onCancel }) {
  const result = job?.result;
  if (!job) return null;
  if (job.status !== 'completed' || result?.status !== 'ready') {
    return <div className="card qa-deep-summary"><div className="qa-card-title"><h3>Deep Search</h3><div className="toolbar"><span className="badge">{job.currentOperation || job.phase || job.status}</span>{['queued', 'running'].includes(job.status) ? <button className="btn" type="button" onClick={onCancel}>Cancel</button> : null}</div></div><DeepSummaryProgress job={job} />{job.error ? <div className="alert warn">{job.error}</div> : null}{job.status === 'completed' && result?.status !== 'ready' ? <div className="alert warn">{result?.notice || 'No responsibly relevant Swami teaching was found.'}</div> : null}</div>;
  }
  const markdown = deepSummaryMarkdown(question, searchMode, result);
  const printReport = () => {
    const popup = window.open('', '_blank');
    if (!popup) return;
    popup.document.write(`<!doctype html><meta charset="utf-8"><title>${escapeHtml(result.title)}</title><style>body{font:16px/1.7 system-ui;max-width:900px;margin:40px auto;padding:0 24px}h1,h2{line-height:1.25}.source{color:#555;margin-top:-12px}blockquote{border-left:3px solid #999;padding-left:16px;white-space:pre-wrap}@media print{button{display:none}}</style><h1>${escapeHtml(result.title)}</h1><p><strong>Question:</strong> ${escapeHtml(question)}</p>${result.paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph.text)}</p>`).join('')}<h2>Evidence</h2>${result.evidence.map((item) => `<h3>[${item.evidenceNumber}] ${escapeHtml(evidenceSourceTitle(item))}</h3><p class="source">Source ${escapeHtml(item.sourceId)}</p><blockquote>${escapeHtml(item.text)}</blockquote>`).join('')}<script>window.onload=()=>window.print()<\/script>`);
    popup.document.close();
  };
  return (
    <article className="card qa-deep-summary">
      <div className="qa-card-title"><div><span className="badge">Verified Deep Search · {result.answerStatus}</span><h2>{result.title}</h2></div><div className="toolbar"><button className="btn" onClick={() => downloadText(`search-engine-deep-search-${new Date().toISOString().slice(0, 10)}.md`, markdown)}>Download Markdown</button><button className="btn" onClick={printReport}>Print / Save PDF</button></div></div>
      <DeepSummaryProgress job={job} collapsible />
      <div className="alert">{result.notice}</div>
      <div className="qa-coverage-grid">
        <span><strong>{result.audit?.probes ?? '—'}</strong> probes</span><span><strong>{result.audit?.sourcesRead ?? '—'}</strong> sources read</span><span><strong>{result.audit?.rejectedEvidence ?? '—'}</strong> discarded</span><span><strong>{result.audit?.finalVerification ?? '—'}</strong> verified</span>
      </div>
      <div className="qa-deep-article">{(result.paragraphs || []).map((paragraph, index) => <p key={index}>{paragraph.text}</p>)}</div>
      <details className="qa-deep-evidence"><summary>Evidence ({result.evidence.length})</summary><ol className="qa-summary-lines">{result.evidence.map((item) => <li key={item.evidenceNumber}>
        <div className="qa-evidence-heading">
          <div><span className="qa-evidence-title-label">{evidenceTitleLabel(item)}</span><button className="qa-evidence-title" type="button" onClick={() => onOpenDocument({ reference: item.sourceGroup || item.sourceId, title: evidenceSourceTitle(item), highlights: [{ sourceId: item.sourceId, start: item.start, end: item.end, expectedText: item.text, textHash: item.contentHash, evidenceNumber: item.evidenceNumber, label: `Evidence ${item.evidenceNumber}` }] })}>[{item.evidenceNumber}] {evidenceSourceTitle(item)}</button></div>
          <span className="hint">Source {item.sourceId}</span>
        </div>
        <div className="qa-summary-text">{item.text}</div>
      </li>)}</ol></details>
    </article>
  );
}

function highlightQueryTerms(text, query) {
  if (!text) return '';
  if (!query || !query.trim()) return escapeHtml(text);

  const stopWords = new Set([
    'the', 'is', 'at', 'which', 'on', 'and', 'a', 'an', 'in', 'to', 'of', 'for', 'it', 'by',
    'as', 'with', 'from', 'or', 'are', 'was', 'were', 'that', 'this', 'what', 'who', 'how',
    'when', 'where', 'why', 'can', 'should', 'do', 'does', 'did', 'be', 'been', 'being', 'have', 'has', 'had'
  ]);

  const rawWords = query
    .toLowerCase()
    .replace(/[^\w\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 2 && !stopWords.has(w));

  if (!rawWords.length) return escapeHtml(text);

  const words = [...new Set(rawWords)].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');

  const parts = text.split(pattern);
  return parts.map((part) => {
    if (words.some((w) => w.toLowerCase() === part.toLowerCase())) {
      return `<mark class="us-search-highlight">${escapeHtml(part)}</mark>`;
    }
    return escapeHtml(part);
  }).join('');
}

function centerPassageExcerpt(text, query, maxChars = 460) {
  const source = String(text || '').trim();
  if (!source || source.length <= maxChars) return source;
  const queryTerms = new Set(
    String(query || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .match(/[a-z0-9]{3,}/g) || [],
  );
  if (!queryTerms.size) return `${source.slice(0, maxChars)}…`;
  const sentences = source.split(/(?<=[.!?])\s+/u).filter(Boolean);
  if (sentences.length <= 1) return `${source.slice(0, maxChars)}…`;
  const scoreSentence = (s) => {
    const words = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
    const matched = new Set();
    for (const w of words) {
      if (queryTerms.has(w) || queryTerms.has(w.replace(/s$/, '')) || [...queryTerms].some((q) => q.replace(/s$/, '') === w.replace(/s$/, ''))) {
        matched.add(w.replace(/s$/, ''));
      }
    }
    return matched.size;
  };
  let bestStart = 0;
  let bestEnd = 0;
  let bestHits = -1;
  for (let i = 0; i < sentences.length; i++) {
    let combined = '';
    for (let j = i; j < Math.min(sentences.length, i + 3); j++) {
      combined = combined ? `${combined} ${sentences[j]}` : sentences[j];
      if (combined.length > maxChars && j > i) break;
      const hits = scoreSentence(combined);
      if (hits > bestHits) {
        bestHits = hits;
        bestStart = i;
        bestEnd = j;
      }
    }
  }
  if (bestHits <= 0) return `${source.slice(0, maxChars)}…`;
  const excerpt = sentences.slice(bestStart, bestEnd + 1).join(' ');
  const prefix = bestStart > 0 ? '… ' : '';
  const suffix = bestEnd < sentences.length - 1 ? ' …' : '';
  return `${prefix}${excerpt}${suffix}`;
}

function SemanticDiscourseCard({ match, originalIdx, query, onOpenDocument, hasAcceptedMatch }) {
  const [showFullAnswer, setShowFullAnswer] = useState(false);
  const bestPassage = match.matchedPassages?.[0];
  const rawPassageText = bestPassage?.text || match.snippet || (match.answer ? (match.answer.length > 380 ? match.answer.slice(0, 380) + '…' : match.answer) : '');
  const passageText = centerPassageExcerpt(rawPassageText, query);
  const title = match.title || match.question || match.sourceId;
  const sourceLabel = [sourceTypes[match.sourceType], match.formattedDate || match.date].filter(Boolean).join(' · ');
  const relevanceScore = match.relevanceScore != null ? Number(match.relevanceScore).toFixed(3) : null;
  const cosineScore = match.similarity != null ? Number(match.similarity).toFixed(3) : (bestPassage?.semanticSimilarity != null ? Number(bestPassage.semanticSimilarity).toFixed(3) : null);
  const highlightedSnippetHtml = useMemo(() => highlightQueryTerms(passageText, query), [passageText, query]);

  const handleOpenReader = () => {
    onOpenDocument?.({
      reference: match.sourceId,
      title,
      targetText: passageText,
      highlights: bestPassage ? [{
        sourceId: String(match.sourceId),
        start: bestPassage.start,
        end: bestPassage.end,
        expectedText: bestPassage.text,
        textHash: bestPassage.textHash,
        label: 'Best matching passage',
      }] : [],
    });
  };

  const isTopRanked = originalIdx === 0;
  const isBestMatch = isTopRanked && Boolean(hasAcceptedMatch);
  const isSubThreshold = isTopRanked && !hasAcceptedMatch;

  return (
    <article className="us-card" key={match.sourceId || originalIdx}>
      <header className="us-card-header">
        <div className="us-card-meta-bar">
          <span className={`us-card-rank-badge ${isBestMatch ? 'best-match' : isSubThreshold ? 'sub-threshold' : ''}`}>
            {isBestMatch ? '🏆 #1 Best Match' : isSubThreshold ? '🔍 Nearest Candidate' : `#${originalIdx + 1}`}
          </span>
          {sourceLabel ? <div className="us-card-date">{sourceLabel}</div> : null}
        </div>
        <button
          type="button"
          className="us-card-title us-title-btn"
          onClick={handleOpenReader}
          title="Open in full discourse reader"
        >
          {title}
        </button>
      </header>

      <div className="us-card-body">
        <div className="qa-passage-badge">
          ✨ Best Matching Answer Passage
        </div>

        <div
          className="us-card-snippet"
          dangerouslySetInnerHTML={{ __html: highlightedSnippetHtml }}
        />

        <div className="us-card-decision" title="Vector cosine similarity and hybrid ranking score">
          🎯 Relevance {relevanceScore ?? '—'} · Cosine {cosineScore ?? '—'}
          {bestPassage?.passageIndex != null ? ` · Passage #${bestPassage.passageIndex + 1}` : ''}
        </div>

        <div className="us-card-actions">
          <button
            type="button"
            className="us-read-more"
            onClick={handleOpenReader}
          >
            Read Full Discourse →
          </button>

          {match.answer && match.answer !== passageText ? (
            <button
              type="button"
              className="us-toggle-full-answer"
              onClick={() => setShowFullAnswer((prev) => !prev)}
            >
              {showFullAnswer ? 'Hide Stored Answer ▴' : 'View Stored Answer ▾'}
            </button>
          ) : null}
        </div>

        {showFullAnswer && match.answer ? (
          <div className="us-full-answer-inline">
            <div className="us-full-answer-label">Complete Stored Answer:</div>
            <div className="us-full-answer-text">{match.answer}</div>
          </div>
        ) : null}
      </div>
    </article>
  );
}

function GroundedSummary({ summary, relevantMatches, onOpenDocument, searchMode = 'semantic' }) {
  const allowedSources = new Set((relevantMatches || []).map((match) => String(match.sourceId)));
  const evidence = (summary?.evidence || []).filter((item) => allowedSources.has(String(item.sourceId)));
  if (summary?.status !== 'ready' || !evidence.length) return null;
  return (
    <article className="card qa-grounded-summary">
      <div className="qa-answer-head">
        <div>
          <span className="badge">Verbatim teaching selection</span>
          <span className="badge">{evidence.length} excerpt{evidence.length === 1 ? '' : 's'}</span>
          <span className="badge">{new Set(evidence.map((item) => String(item.sourceId))).size} source{new Set(evidence.map((item) => String(item.sourceId))).size === 1 ? '' : 's'}</span>
        </div>
        <span className="mono">{searchMode === 'search' ? 'text-ranked' : 'meaning-based'} · grounded</span>
      </div>
      <div className="qa-summary-text">{summary.text}</div>
      <div className="hint qa-summary-note">Every teaching above is exact stored Swami text. Only the neutral status label is generated by the interface.</div>
      <div className="section-title">Supporting passages</div>
      <ol className="qa-summary-lines">
        {evidence.map((item, index) => (
          <li key={`${item.sourceId}:${item.evidenceNumber ?? index}`} value={item.evidenceNumber ?? index + 1}>
            <div className="qa-summary-text">{item.text}</div>
            <div className="qa-summary-citation">
              <span className="badge">Evidence {item.evidenceNumber ?? index + 1}</span>
              <button className="badge qa-source-button" type="button" onClick={() => onOpenDocument?.({ reference: item.sourceId, title: item.question, highlights: [{ sourceId: item.sourceId, start: item.start, end: item.end, expectedText: item.text, textHash: item.textHash, evidenceNumber: item.evidenceNumber, label: `Evidence ${item.evidenceNumber}` }] })}>Source {item.sourceId}</button>
              <span className="badge">{searchMode === 'search' ? 'Passage search' : 'Passage meaning'} {Number(item.semanticSimilarity).toFixed(3)}</span>
              <span className="badge">Record relevance {Number(item.recordRelevance).toFixed(3)}</span>
            </div>
          </li>
        ))}
      </ol>
    </article>
  );
}

function useColumnCount() {
  const [columns, setColumns] = useState(() => {
    if (typeof window === 'undefined') return 3;
    if (window.innerWidth < 720) return 1;
    if (window.innerWidth < 1100) return 2;
    return 3;
  });

  useEffect(() => {
    const handleResize = () => {
      const width = window.innerWidth;
      const count = width < 720 ? 1 : width < 1100 ? 2 : 3;
      setColumns((prev) => (prev !== count ? count : prev));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  return columns;
}

function SearchScreen({ runtime, settings, setSettings, onNavigate, location, mode, reference }) {
  const submittedQuestion = location.searchParams.get('q') || '';
  const deepJobId = location.searchParams.get('job') || '';
  const [question, setQuestion] = useState(submittedQuestion || 'what is the real meaning of Gayatri mantra?');
  const [result, setResult] = useState(null);
  const [deepJob, setDeepJob] = useState(null);
  const viewerRequest = useMemo(() => sourceReaderRequest(location, reference), [location, reference]);
  const activeSearch = useRef(0);
  const startedSearch = useRef('');
  const mounted = useRef(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [latencyMs, setLatencyMs] = useState(null);
  const deepEvents = useRef(null);

  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('semantic-qa.searchTheme') || 'dark';
    } catch {
      return 'dark';
    }
  });

  const switchTheme = (nextTheme) => {
    setTheme(nextTheme);
    try {
      localStorage.setItem('semantic-qa.searchTheme', nextTheme);
    } catch { /* ignore */ }
  };

  const columnCount = useColumnCount();

  const columnsData = useMemo(() => {
    const cols = Array.from({ length: columnCount }, () => []);
    (result?.matches || []).forEach((match, idx) => {
      cols[idx % columnCount].push({ match, originalIdx: idx });
    });
    return cols;
  }, [result?.matches, columnCount]);

  const isSemantic = mode === 'semantic';
  const requestedSource = location.searchParams.get('type');
  const selectedSource = sourceOptions(runtime).some(([type]) => type === requestedSource) ? requestedSource : 'all';
  const requestedLang = location.searchParams.get('lang');
  const selectedLanguage = LANGUAGE_OPTIONS.some(([code]) => code === requestedLang) ? requestedLang : 'ENG';
  const requestedAnswer = location.searchParams.get('answer') || 'standard';
  const summaryMode = requestedAnswer === 'off' || (requestedAnswer === 'deep' && runtime.deepSearchEnabled !== false)
    ? requestedAnswer : 'standard';
  const searchPath = ['search', mode];
  const searchParams = { q: submittedQuestion, type: selectedSource === 'all' ? '' : selectedSource,
    lang: selectedLanguage === 'ENG' ? '' : selectedLanguage,
    answer: isSemantic && summaryMode !== 'standard' ? summaryMode : '', job: isSemantic ? deepJobId : '' };
  const searchUrl = toolUrl(runtime.homePath, searchPath, searchParams);
  const setViewerRequest = (request) => navigateTo(sourceReaderUrl(runtime, searchPath, searchParams, request), { state: { sourceReader: request } });

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; deepEvents.current?.close(); };
  }, []);

  const readyForSearch = runtime.serverIndex || runtime.localIndex || connectionConfigured(settings.indexConnection);

  const followDeepJob = (jobId) => {
    deepEvents.current?.close();
    const source = new EventSource(authQuery(joinPath(runtime.apiBasePath, `/deep-summary/${encodeURIComponent(jobId)}/events`)));
    deepEvents.current = source;
    const update = (event) => {
      try {
        const next = JSON.parse(event.data);
        setDeepJob(next);
        if (['completed', 'failed', 'cancelled'].includes(next.status)) source.close();
      } catch { /* ignore malformed progress */ }
    };
    ['status', 'progress', 'log'].forEach((name) => source.addEventListener(name, update));
  };

  // 1. Semantic Search Execution (1024-d Vectors + HNSW + Ollama / Deep AI)
  const runSemanticSearch = async (queryText, sourceType, languageCode = selectedLanguage) => {
    const text = String(queryText || '').trim();
    if (!text) return;
    const requestId = ++activeSearch.current;
    setBusy(true);
    setError('');
    setResult(null);
    setDeepJob(null);
    setLatencyMs(null);
    deepEvents.current?.close();
    const start = Date.now();
    try {
      const response = await api(runtime, '/search', {
        body: {
          indexConnection: settings.indexConnection,
          ollamaBaseUrl: settings.ollamaBaseUrl,
          question: text,
          searchMode: 'semantic',
          topK: settings.topK,
          threshold: settings.threshold,
          sourceType,
          languages: languageCode === 'ENG' ? [] : (languageCode === 'all' ? ['all'] : [languageCode]),
          summary: {
            enabled: summaryMode === 'standard',
            mode: summaryMode,
            model: settings.summaryModel,
            deepModel: settings.deepSummaryModel,
            deliberation: settings.deepSummaryDeliberation,
            maxRecords: settings.summaryMaxRecords,
            maxLines: settings.summaryMaxLines,
            deepMaxRecords: settings.deepSummaryMaxRecords,
            parallelRequests: settings.deepSummaryParallelRequests,
            requestTimeoutMs: settings.deepSummaryTimeoutSeconds * 1000,
            hardwarePreference: settings.summaryHardwarePreference,
          },
        },
        timeoutMs: 180000,
      });
      if (!mounted.current || requestId !== activeSearch.current) return;
      setLatencyMs(Date.now() - start);
      setResult(response);
      if (response.deepSummaryJob?.id) {
        setDeepJob(response.deepSummaryJob);
        followDeepJob(response.deepSummaryJob.id);
        navigateTo(toolUrl(runtime.homePath, searchPath, { ...searchParams, q: text, job: response.deepSummaryJob.id }), { replace: true });
      }
    } catch (searchError) {
      if (mounted.current && requestId === activeSearch.current) setError(searchError.message);
    } finally {
      if (mounted.current && requestId === activeSearch.current) setBusy(false);
    }
  };

  const cancelDeepSummary = async () => {
    if (!deepJob?.id) return;
    try {
      const response = await api(runtime, `/deep-summary/${encodeURIComponent(deepJob.id)}/cancel`, { body: {} });
      setDeepJob(response.job);
    } catch (cancelError) { setError(cancelError.message); }
  };

  // 2. Distance Search Execution (ParadeDB BM25 + Phrase + Hybrid)
  const runDistanceSearch = async (queryText, sourceType, languageCode = selectedLanguage) => {
    const text = String(queryText || '').trim();
    if (!text) return;
    const requestId = ++activeSearch.current;
    setBusy(true);
    setError('');
    setResult(null);
    setLatencyMs(null);
    const start = Date.now();
    try {
      const response = await api(runtime, '/search', {
        body: {
          indexConnection: settings.indexConnection,
          ollamaBaseUrl: settings.ollamaBaseUrl,
          question: text,
          searchMode: 'distance',
          topK: 35,
          sourceType,
          languages: languageCode === 'ENG' ? [] : (languageCode === 'all' ? ['all'] : [languageCode]),
        },
        timeoutMs: 60000,
      });
      if (!mounted.current || requestId !== activeSearch.current) return;
      setLatencyMs(Date.now() - start);
      setResult(response);
    } catch (searchError) {
      if (mounted.current && requestId === activeSearch.current) setError(searchError.message);
    } finally {
      if (mounted.current && requestId === activeSearch.current) setBusy(false);
    }
  };

  const updateSearch = (text, sourceType = selectedSource, answer = summaryMode, languageCode = selectedLanguage) => {
    navigateTo(toolUrl(runtime.homePath, searchPath, {
      q: text,
      type: sourceType === 'all' ? '' : sourceType,
      lang: languageCode === 'ENG' ? '' : languageCode,
      answer: isSemantic && answer !== 'standard' ? answer : '',
    }));
  };

  const submitSearch = (queryText = question, sourceType = selectedSource, languageCode = selectedLanguage) => {
    const text = queryText.trim();
    if (!text) { updateSearch('', sourceType, summaryMode, languageCode); return; }
    updateSearch(text, sourceType, summaryMode, languageCode);
    if (isSemantic && summaryMode === 'deep') {
      startedSearch.current = JSON.stringify([mode, text, sourceType, languageCode, summaryMode, '']);
      void runSemanticSearch(text, sourceType, languageCode);
    } else if (text === submittedQuestion && sourceType === selectedSource && languageCode === selectedLanguage) {
      if (isSemantic) void runSemanticSearch(text, sourceType, languageCode);
      else void runDistanceSearch(text, sourceType, languageCode);
    }
  };

  useEffect(() => {
    if (!readyForSearch || viewerRequest) return;
    const key = JSON.stringify([mode, submittedQuestion, selectedSource, selectedLanguage, summaryMode, deepJobId]);
    if (startedSearch.current === key) return;
    startedSearch.current = key;
    if (submittedQuestion) setQuestion(submittedQuestion);
    if (isSemantic && summaryMode === 'deep' && deepJobId) {
      if (deepJob?.id === deepJobId) return;
      const requestId = ++activeSearch.current;
      deepEvents.current?.close();
      setResult(null);
      setDeepJob(null);
      setError('');
      setBusy(false);
      api(runtime, `/deep-summary/${encodeURIComponent(deepJobId)}`, { method: 'GET' })
        .then(({ job }) => {
          if (!mounted.current || requestId !== activeSearch.current) return;
          setDeepJob(job);
          if (['queued', 'running'].includes(job.status)) followDeepJob(job.id);
        })
        .catch((reason) => { if (mounted.current && requestId === activeSearch.current) setError(reason.message); });
    } else if (submittedQuestion && !(isSemantic && summaryMode === 'deep')) {
      if (isSemantic) void runSemanticSearch(submittedQuestion, selectedSource, selectedLanguage);
      else void runDistanceSearch(submittedQuestion, selectedSource, selectedLanguage);
    } else {
      activeSearch.current++;
      deepEvents.current?.close();
      setDeepJob(null);
      setResult(null);
      setError('');
      setBusy(false);
    }
  }, [readyForSearch, mode, submittedQuestion, selectedSource, selectedLanguage, summaryMode, deepJobId, viewerRequest]);

  if (!readyForSearch) {
    return <div className="card qa-empty-state"><h3>Index database credentials are required</h3>
      <div className="hint">Configure the index PostgreSQL connection, initialize it, and complete a first sync before searching.</div>
      <div className="toolbar"><button className="btn primary" onClick={() => onNavigate('setup')}>Open setup</button>
        <button className="btn" onClick={() => onNavigate('settings')}>Open Settings</button></div>
    </div>;
  }

  const acceptedMatch = result?.acceptedMatch || null;
  const deepReady = deepJob?.status === 'completed' && deepJob?.result?.status === 'ready';
  const summaryEvidenceIds = new Set(
    result?.summary?.status === 'ready'
      ? (result.summary.evidence || []).map((item) => String(item.sourceId))
      : [],
  );
  const remainingMatches = (result?.matches || []).filter((match) => (
    !sameMatch(match, acceptedMatch) &&
    !summaryEvidenceIds.has(String(match.sourceId))
  ));
  const inspectorLabel = acceptedMatch ? 'Related / nearest source records' : 'Nearest source records';
  const summaryCitationValid = result?.summary?.status !== 'ready' || (
    result.summary.evidence?.length > 0 &&
    result.summary.evidence.every((item) =>
      (result.relevantMatches || []).some((match) => String(match.sourceId) === String(item.sourceId)))
  );

  if (viewerRequest) {
    return (
      <div className={`qa-stack qa-search-theme-${theme}`}>
        <DiscourseReaderView
          runtime={runtime}
          indexConnection={settings.indexConnection}
          request={viewerRequest}
          onBack={() => closeSourceReader(searchUrl)}
        />
      </div>
    );
  }

  return (
    <div className={`qa-stack qa-search-theme-${theme}`}>
      {/* Top Search Mode Selector: Semantic Search vs Distance Search */}
      <div className="qa-search-mode-selector" role="tablist" aria-label="Search Mode">
        <button
          type="button"
          role="tab"
          aria-selected={isSemantic}
          className={`qa-mode-btn ${isSemantic ? 'active' : ''}`}
          onClick={() => navigateTo(toolUrl(runtime.homePath, ['search', 'semantic'], { q: submittedQuestion, type: searchParams.type }))}
        >
          <div className="qa-mode-title">✨ Semantic Search</div>
          <div className="qa-mode-subtitle">1,024-d Vector Embeddings · HNSW Cosine Index · Ollama &amp; Deep AI</div>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!isSemantic}
          className={`qa-mode-btn ${!isSemantic ? 'active' : ''}`}
          onClick={() => navigateTo(toolUrl(runtime.homePath, ['search', 'distance'], { q: submittedQuestion, type: searchParams.type }))}
        >
          <div className="qa-mode-title">⚡ Distance Search</div>
          <div className="qa-mode-subtitle">Lexical Proximity · Exact Phrases · GIN Indices &amp; .org Grid</div>
        </button>
      </div>

      {/* =========================================================================
          MODE 1: SEMANTIC SEARCH (Vector Embeddings, HNSW, Ollama, Deep Search)
          ========================================================================= */}
      {isSemantic ? (
        <>
          <form className="card qa-search-card" onSubmit={(event) => { event.preventDefault(); submitSearch(); }}>
            <div className="qa-search-brand-row" style={{ marginBottom: 14 }}>
              <div className="qa-brand-left">
                <span className="qa-brand-tag">
                  <span className="qa-brand-dot"></span>
                  Universal-Spirituality
                </span>
                <span className="qa-brand-sep">•</span>
                <span className="qa-corpus-meta">1,024-d Vector Embeddings · HNSW Cosine Index</span>
              </div>

              {/* Theme Toggle Switch */}
              <div className="qa-theme-switch-wrapper" role="radiogroup" aria-label="Page Theme">
                <button
                  type="button"
                  className={`qa-theme-toggle-btn ${theme === 'dark' ? 'active' : ''}`}
                  onClick={() => switchTheme('dark')}
                  aria-checked={theme === 'dark'}
                  role="radio"
                >
                  🌙 Dark (Blue)
                </button>
                <button
                  type="button"
                  className={`qa-theme-toggle-btn ${theme === 'light' ? 'active' : ''}`}
                  onClick={() => switchTheme('light')}
                  aria-checked={theme === 'light'}
                  role="radio"
                >
                  ☀️ Light
                </button>
              </div>
            </div>

            <div className="qa-card-title">
              <div>
                <h3>Semantic Search</h3>
                <div className="hint">
                  Meaning-first retrieval over independently indexed answer passages using 1,024-dimensional vector embeddings, HNSW index cosine distance, and hybrid dense-lexical ranking with discovery fusion.
                </div>
              </div>
            </div>
            <div className="hint" style={{ marginBottom: 12 }}>
              Verbatim Selection returns exact Swami passages quickly. Deep Search reads complete answers and independently adjudicates related teachings.
            </div>
            <textarea
              className="qa-question"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder="Enter a spiritual or philosophical question to search semantically…"
            />

            <div className="qa-distance-suggestions" style={{ marginTop: 12 }}>
              <span className="qa-suggestion-label">SUGGESTED:</span>
              <div className="qa-suggestion-chips-list">
                {[
                  'what is the real meaning of Gayatri mantra?',
                  'What is the specialty of the Gayatri Mantra?',
                  'Meaning of the Gayatri Mantra',
                  'Clarifications on Gayathri Mantra',
                  'Is the So-Called Gayatri Mantra, Actually the Savitri Mantra?',
                ].map((queryText, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="qa-suggestion-chip"
                    onClick={() => {
                      setQuestion(queryText);
                      submitSearch(queryText);
                    }}
                  >
                    {queryText}
                  </button>
                ))}
              </div>
            </div>

            <div className="toolbar" style={{ marginTop: 14 }}>
              <button className="btn primary" type="submit" disabled={busy || !question.trim()}>
                {busy ? 'Searching…' : summaryMode === 'deep' ? 'Run Deep Search' : summaryMode === 'standard' ? 'Select verbatim teachings' : 'Semantic Search'}
              </button>
              <label className="field qa-summary-select">
                <span className="field-label">Answer mode</span>
                <select
                  value={summaryMode}
                  onChange={(event) => updateSearch(submittedQuestion, selectedSource, event.target.value)}
                >
                  <option value="off">No Summary</option>
                  <option value="standard">Verbatim Selection</option>
                  {runtime.deepSearchEnabled !== false ? <option value="deep">Deep Search</option> : null}
                </select>
              </label>
              <label className="field qa-summary-select">
                <span className="field-label">Source</span>
                <select
                  value={selectedSource}
                  disabled={busy}
                  onChange={(event) => updateSearch(submittedQuestion, event.target.value)}
                >
                  {sourceOptions(runtime).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
                </select>
              </label>
              <label className="field qa-summary-select">
                <span className="field-label">Language</span>
                <select
                  value={selectedLanguage}
                  disabled={busy}
                  onChange={(event) => updateSearch(submittedQuestion, selectedSource, summaryMode, event.target.value)}
                >
                  {LANGUAGE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
                </select>
              </label>
              {summaryMode === 'deep' ? (
                <label className="field qa-summary-select qa-device-choice">
                  <span className="field-label">Deep Search processor</span>
                  <select
                    value={settings.summaryHardwarePreference}
                    onChange={(event) => setSettings((current) => ({
                      ...current,
                      summaryHardwarePreference: event.target.value,
                    }))}
                  >
                    <option value="auto">Auto (recommended)</option>
                    <option value="gpu">Prefer GPU</option>
                    <option value="cpu">CPU only</option>
                  </select>
                </label>
              ) : null}
              <span className="badge">Top {settings.topK}</span>
              <span className="badge">Threshold {Number(settings.threshold).toFixed(2)}</span>
              <span className="badge">1,024-d HNSW</span>
              {summaryMode === 'standard' ? <span className="badge">Pool up to {settings.summaryMaxRecords}</span> : null}
              {summaryMode === 'deep' ? <span className="badge">Deep candidate pool · process top {settings.deepSummaryMaxRecords}</span> : null}
            </div>
          </form>

          {error ? <div className="alert warn" style={{ marginTop: 16 }}>{error}</div> : null}
          {!acceptedMatch && result?.message && !deepReady ? (
            <div className="alert warn qa-no-match" style={{ marginTop: 16 }}>
              <strong>Notice:</strong> {result.message}
              {(result?.matches || []).length > 0 ? (
                <span> Showing nearest exploratory candidates below for reference.</span>
              ) : null}
            </div>
          ) : null}
          {!summaryCitationValid ? (
            <div className="alert warn qa-no-match" style={{ marginTop: 16 }}>The summary was withheld because its evidence citations did not pass relevance validation.</div>
          ) : null}
          {summaryCitationValid ? (
            <GroundedSummary summary={result?.summary} relevantMatches={result?.relevantMatches} searchMode="semantic" onOpenDocument={setViewerRequest} />
          ) : null}
          <DeepSummary question={question} searchMode="semantic" job={deepJob} onOpenDocument={setViewerRequest} onCancel={cancelDeepSummary} />
          {acceptedMatch && result?.summary?.status === 'unavailable' ? (
            <div className="alert warn qa-no-match" style={{ marginTop: 16 }}>Relevant evidence was found, but its semantic summary could not be prepared. The stored answers remain available below.</div>
          ) : null}

          {/* Grid Based Results: Show ALL Discourses in Masonry Grid */}
          {result && (result.matches || []).length > 0 ? (
            <div className="qa-distance-results-container" style={{ marginTop: 18 }}>
              <div className="qa-distance-results-meta">
                <div className="qa-meta-left">
                  Found <strong>{result.matches?.length || 0}</strong> sources in <strong>{latencyMs || 0} ms</strong>
                </div>
                <div className="qa-meta-right">
                  Ranked by 1,024-d HNSW Vector Cosine Distance &amp; Hybrid Discovery
                </div>
              </div>

              <div className="us-masonry-container">
                {columnsData.map((colItems, colIdx) => (
                  <div className="us-masonry-col" key={colIdx}>
                    {colItems.map(({ match, originalIdx }) => (
                      <SemanticDiscourseCard
                        key={match.sourceId ? `${match.sourceId}:${originalIdx}` : originalIdx}
                        match={match}
                        originalIdx={originalIdx}
                        query={question}
                        onOpenDocument={setViewerRequest}
                        hasAcceptedMatch={Boolean(acceptedMatch)}
                      />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        /* =========================================================================
           MODE 2: DISTANCE SEARCH (Lexical Proximity, Exact Phrases, .org Grid)
           ========================================================================= */
        <>
          <div className="qa-distance-search-card">
            <div className="qa-search-brand-row">
              <div className="qa-brand-left">
                <span className="qa-brand-tag">
                  <span className="qa-brand-dot"></span>
                  Universal-Spirituality
                </span>
                <span className="qa-brand-sep">•</span>
                <span className="qa-corpus-meta">Deterministic Proximity Scoring · GIN Indexed</span>
              </div>

              {/* Theme Toggle Switch */}
              <div className="qa-theme-switch-wrapper" role="radiogroup" aria-label="Page Theme">
                <button
                  type="button"
                  className={`qa-theme-toggle-btn ${theme === 'dark' ? 'active' : ''}`}
                  onClick={() => switchTheme('dark')}
                  aria-checked={theme === 'dark'}
                  role="radio"
                >
                  🌙 Dark (Blue)
                </button>
                <button
                  type="button"
                  className={`qa-theme-toggle-btn ${theme === 'light' ? 'active' : ''}`}
                  onClick={() => switchTheme('light')}
                  aria-checked={theme === 'light'}
                  role="radio"
                >
                  ☀️ Light
                </button>
              </div>
            </div>

            <form
              className="qa-distance-search-form"
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch();
              }}
            >
              <div className="qa-distance-input-wrapper">
                <svg className="qa-distance-search-svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
                <input
                  type="text"
                  className="qa-distance-input"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="what is the real meaning of Gayatri mantra?"
                  autoComplete="off"
                  spellCheck="false"
                />
                {question ? (
                  <button
                    type="button"
                    className="qa-distance-clear-btn"
                    onClick={() => {
                      setQuestion('');
                      updateSearch('');
                    }}
                    title="Clear search"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                ) : null}
              </div>

              <button
                type="submit"
                className="qa-distance-submit-btn"
                disabled={busy || !question.trim()}
              >
                {busy ? 'SEARCHING...' : 'SEARCH'}
              </button>
            </form>

            <div className="qa-distance-suggestions">
              <span className="qa-suggestion-label">SUGGESTED:</span>
              <div className="qa-suggestion-chips-list">
                {[
                  'what is the real meaning of Gayatri mantra?',
                  'What is the specialty of the Gayatri Mantra?',
                  'Meaning of the Gayatri Mantra',
                  'Clarifications on Gayathri Mantra',
                  'Is the So-Called Gayatri Mantra, Actually the Savitri Mantra?',
                ].map((queryText, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="qa-suggestion-chip"
                    onClick={() => {
                      setQuestion(queryText);
                      submitSearch(queryText);
                    }}
                  >
                    {queryText}
                  </button>
                ))}
              </div>
            </div>

            <div className="toolbar" style={{ marginTop: 10, justifyContent: 'flex-start', gap: 12, alignItems: 'center' }}>
              <label className="field qa-summary-select" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, margin: 0 }}>
                <span className="field-label" style={{ margin: 0 }}>Filter:</span>
                <select
                  value={selectedSource}
                  disabled={busy}
                  onChange={(event) => updateSearch(submittedQuestion, event.target.value)}
                >
                  {sourceOptions(runtime).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
                </select>
              </label>
              <label className="field qa-summary-select" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, margin: 0 }}>
                <span className="field-label" style={{ margin: 0 }}>Language:</span>
                <select
                  value={selectedLanguage}
                  disabled={busy}
                  onChange={(event) => updateSearch(submittedQuestion, selectedSource, summaryMode, event.target.value)}
                >
                  {LANGUAGE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
                </select>
              </label>
              <span className="badge">Lexical Proximity &amp; Title Tiers</span>
            </div>
          </div>

          {error ? <div className="alert warn" style={{ marginTop: 16 }}>{error}</div> : null}
          {!busy && result && !result.matches?.length ? (
            <div className="alert warn" style={{ marginTop: 16 }}>
              No matching sources in {sourceTypes[selectedSource] || 'this filter'}.
              {selectedSource !== 'all' ? <button type="button" className="btn" onClick={() => updateSearch(submittedQuestion, 'all')}>Search all sources</button> : null}
            </div>
          ) : null}

          {/* Grid Based Results: Theme-Aware (Dark = Blue Gradient with White Text, Light = White with Dark Text) */}
          {result && (result.matches || []).length > 0 ? (
            <div className="qa-distance-results-container">
              <div className="qa-distance-results-meta">
                <div className="qa-meta-left">
                  Found <strong>{result.totalFound || result.matches?.length || 0}</strong> sources in <strong>{latencyMs || result.executionTimeMs || 0} ms</strong>
                </div>
                <div className="qa-meta-right">
                  Ranked by token proximity, exact phrase density &amp; title match
                </div>
              </div>

              <div className="us-masonry-container">
                {columnsData.map((colItems, colIdx) => (
                  <div className="us-masonry-col" key={colIdx}>
                    {colItems.map(({ match, originalIdx }) => (
                      <article className="us-card" key={match.sourceId || originalIdx}>
                        <header className="us-card-header">
                          <div className="us-card-meta-bar">
                            <span className="us-card-rank-badge">#{originalIdx + 1}</span>
                            <div className="us-card-date">{[sourceTypes[match.sourceType], match.formattedDate || match.date].filter(Boolean).join(' · ')}</div>
                          </div>
                          <h4 className="us-card-title">{match.title}</h4>
                        </header>

                        <div className="us-card-body">
                          {match.highlightedSnippet
                            ? <div className="us-card-snippet" dangerouslySetInnerHTML={{ __html: match.highlightedSnippet }} />
                            : <div className="us-card-snippet">{match.snippet}</div>}

                          {match.decisionSummary ? (
                            <div className="us-card-decision" title="Ranking decision factors">
                              🎯 {match.decisionSummary}
                            </div>
                          ) : null}

                          <button
                            type="button"
                            className="us-read-more"
                            onClick={() =>
                              setViewerRequest({
                                reference: match.sourceId,
                                title: match.title,
                                targetText: match.targetPassage || match.snippet,
                                highlights: match.passageOffset && match.passageOffset.end > match.passageOffset.start ? [{
                                  sourceId: String(match.sourceId),
                                  start: match.passageOffset.start,
                                  end: match.passageOffset.end,
                                  expectedText: match.passageOffset.text,
                                  textHash: match.passageOffset.textHash,
                                  label: 'Matching snippet passage',
                                }] : [],
                              })
                            }
                          >
                            Read More →
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function CorpusScreen({ runtime, settings, onNavigate, location, reference }) {
  const submittedQuery = location.searchParams.get('q') || '';
  const [query, setQuery] = useState(submittedQuery);
  const rawPage = Number(location.searchParams.get('page'));
  const page = Number.isSafeInteger(rawPage) && rawPage > 1 && rawPage <= 100000 ? rawPage : 1;
  const requestedType = location.searchParams.get('type');
  const sourceType = Object.hasOwn(sourceTypes, requestedType) ? requestedType : 'all';
  const [result, setResult] = useState(null);
  const viewerRequest = useMemo(() => sourceReaderRequest(location, reference), [location, reference]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = runtime.serverIndex || runtime.localIndex || connectionConfigured(settings.indexConnection);
  const browsePath = ['browse'];
  const browseParams = { q: submittedQuery, type: sourceType === 'all' ? '' : sourceType, page: page > 1 ? page : '' };
  const browseUrl = toolUrl(runtime.homePath, browsePath, browseParams);
  const updateBrowse = (changes) => navigateTo(toolUrl(runtime.homePath, browsePath, { ...browseParams, ...changes }));
  useEffect(() => setQuery(submittedQuery), [submittedQuery]);
  useEffect(() => {
    if (!ready || reference) return undefined;
    let active = true;
    setBusy(true); setError('');
    api(runtime, '/documents/list', {
      body: { indexConnection: settings.indexConnection, query: submittedQuery, page, pageSize: 50,
        ...(runtime.websiteSnapshot ? { sourceType } : {}) },
      timeoutMs: 60000,
    }).then((value) => { if (active) setResult(value); })
      .catch((loadError) => { if (active) { setResult(null); setError(loadError.message); } })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [page, submittedQuery, sourceType, ready, reference, runtime.websiteSnapshot, runtime.apiBasePath, settings.indexConnection]);

  if (viewerRequest) {
    return (
      <div className="qa-stack">
        <DiscourseReaderView
          runtime={runtime}
          indexConnection={settings.indexConnection}
          request={viewerRequest}
          onBack={() => closeSourceReader(browseUrl)}
        />
      </div>
    );
  }

  if (!ready) return <div className="card qa-empty-state"><h3>Index database credentials are required</h3><button className="btn primary" onClick={() => onNavigate('settings')}>Open Settings</button></div>;
  const pages = Math.max(1, Math.ceil(Number(result?.total || 0) / Number(result?.pageSize || 50)));
  return <div className="qa-stack">
    <form className="card qa-discourse-search" onSubmit={(event) => { event.preventDefault(); updateBrowse({ q: query.trim(), page: '' }); }}>
      <div className="qa-card-title">
        <h3>{runtime.websiteSnapshot ? 'Browse corpus' : 'Browse discourses'}</h3>
        <span className="badge">{result?.total?.toLocaleString() ?? '—'} sources</span>
      </div>
      <div className="toolbar">
        {runtime.websiteSnapshot ? <label className="field"><span className="field-label">Content type</span>
          <select value={sourceType} onChange={(event) => updateBrowse({ type: event.target.value === 'all' ? '' : event.target.value, page: '' })}>
            {sourceOptions(runtime).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
          </select>
        </label> : null}
        <input aria-label="Search the corpus" style={{ flex: 1, minWidth: 240 }} value={query}
          onChange={(event) => setQuery(event.target.value)} placeholder="Search titles, questions, and text…" />
        <button className="btn primary" disabled={busy}>{busy ? 'Searching…' : 'Search'}</button>
        {submittedQuery ? <button className="btn" type="button" onClick={() => updateBrowse({ q: '', page: '' })}>Clear</button> : null}
      </div>
    </form>
    {error ? <div className="alert warn">{error}</div> : null}
    {!busy && result && !(result.documents || []).length ? <div className="card qa-empty-state"><h3>No matching sources</h3></div> : null}
    <div className="qa-discourse-list">{(result?.documents || []).map((document) => {
      const highlightStart = document.highlightStart == null ? null : Number(document.highlightStart);
      const highlightEnd = document.highlightEnd == null ? null : Number(document.highlightEnd);
      const highlights = Number.isInteger(highlightStart) && Number.isInteger(highlightEnd) && highlightEnd > highlightStart
        ? [{ sourceId: document.previewSourceId || document.firstSourceId, start: highlightStart, end: highlightEnd,
          expectedText: document.highlightText, textHash: document.highlightHash, label: 'Browse search match' }]
        : [];
      const request = { reference: document.sourceGroup, title: document.title, highlights };
      const href = sourceReaderUrl(runtime, browsePath, browseParams, request);
      return <a className="card qa-discourse-card" href={href} key={document.sourceGroup} onClick={(event) => followLink(event, href, { state: { sourceReader: request } })}>
        <div className="qa-discourse-card-top"><span className="badge">{sourceTypes[document.sourceType] || document.matchKind || 'Discourse'}</span></div>
        <div className="qa-discourse-question"><strong>{document.title}</strong></div>
        <div className="qa-discourse-answer"><p>{document.answerPreview || 'Preview unavailable'}</p></div>
        <div className="qa-discourse-card-footer"><span className="hint">{document.language}</span><span className="qa-open-discourse">Open source →</span></div>
      </a>;
    })}</div>
    <div className="toolbar qa-pagination"><button className="btn" disabled={busy || page <= 1} onClick={() => updateBrowse({ page: page > 2 ? page - 1 : '' })}>Previous</button><span className="badge">Page {page} of {pages}</span><button className="btn" disabled={busy || page >= pages} onClick={() => updateBrowse({ page: page + 1 })}>Next</button></div>
  </div>;
}

function ManagedIndexScreen({ runtime }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [refreshCount, setRefreshCount] = useState(0);
  const { apiBasePath } = runtime;

  useEffect(() => {
    let active = true;
    let timer;
    const refresh = async () => {
      try {
        const response = await api({ apiBasePath }, '/index/status', { method: 'GET', timeoutMs: 10000 });
        if (!active) return;
        setStatus(response);
        setError('');
        if (!response.ready || ['queued', 'running'].includes(response.run?.status)) {
          timer = setTimeout(refresh, 5000);
        }
      } catch (failure) {
        if (!active) return;
        setError(failure.message);
        timer = setTimeout(refresh, 5000);
      }
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [apiBasePath, refreshCount]);

  const run = status?.run;
  const building = ['queued', 'running'].includes(run?.status);
  const state = building ? 'Building index'
    : status?.ready ? 'Ready'
    : run?.status === 'failed' ? 'Build failed'
    : run?.status === 'cancelled' ? 'Build stopped'
    : status ? 'Waiting for an index' : 'Checking status';
  const count = (value) => value == null ? '—' : value.toLocaleString();

  return (
    <div className="card">
      <div className="qa-card-title">
        <h3>Vector index</h3>
        <button className="btn" onClick={() => setRefreshCount((current) => current + 1)}>Refresh status</button>
      </div>
      {error ? <div className="alert warn" role="status">{error}</div> : null}
      {building && run.total > 0 ? (
        <div role="status">
          <p>{count(run.processed)} of {count(run.total)} source documents processed</p>
          <progress aria-label="Index build progress" value={run.processed} max={run.total} style={{ width: '100%' }} />
        </div>
      ) : null}
      <div className="qa-stat-grid">
        <div><span>State</span><strong>{state}</strong></div>
        <div><span>Indexed documents</span><strong>{count(status?.recordCount)}</strong></div>
        <div><span>Answer passages</span><strong>{count(status?.passageCount)}</strong></div>
        <div><span>Model</span><strong>{status?.embeddingModel || '—'}</strong></div>
        <div><span>Dimensions</span><strong>{count(status?.embeddingDimension)}</strong></div>
        <div><span>Last sync</span><strong>{status?.lastSyncedAt ? new Date(status.lastSyncedAt).toLocaleString() : '—'}</strong></div>
      </div>
    </div>
  );
}

function formatCompactNumber(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  return Number(value).toLocaleString();
}

function engineBadgeMeta(engine) {
  switch (engine) {
    case 'paradedb_bm25': return { label: 'ParadeDB BM25', cls: 'bm25' };
    case 'pgvector_hnsw': return { label: 'pgvector HNSW', cls: 'hnsw' };
    case 'gin_fts': return { label: 'GIN FTS', cls: 'gin' };
    case 'gin_trgm': return { label: 'GIN Trigram', cls: 'trgm' };
    case 'btree': return { label: 'B-Tree', cls: 'btree' };
    default: return { label: engine || 'Index', cls: 'other' };
  }
}

function DbNuancesPanel({ report, title, subtitle, localOllamaDigest }) {
  const [engineFilter, setEngineFilter] = useState('all');
  const [showDefs, setShowDefs] = useState(false);

  if (!report) return null;
  const counts = report.counts || {};
  const corpus = report.corpus || {};
  const sourceDelta = counts.sourceDocuments != null && counts.records != null
    ? Number(counts.sourceDocuments) - Number(counts.records)
    : null;
  const digestMatch = localOllamaDigest && corpus.embeddingModelDigest
    ? localOllamaDigest === corpus.embeddingModelDigest
    : null;
  const indexes = Array.isArray(report.indexes) ? report.indexes : [];
  const filteredIndexes = engineFilter === 'all'
    ? indexes
    : indexes.filter((ix) => ix.engine === engineFilter);
  const totalLangRecords = (report.languages || []).reduce((sum, item) => sum + Number(item.count || 0), 0);

  return (
    <div className="card qa-nuances-card">
      <div className="qa-card-title">
        <div>
          <h3>{title}</h3>
          <div className="hint">{subtitle || `PostgreSQL ${report.postgresVersion || '—'} · DB ${report.databaseName || '—'} (${report.databaseSize || '—'}) · semantic_qa schema ${report.semanticQaSize || '—'}`}</div>
        </div>
        <div className="qa-pill-row">
          {(report.extensions || []).map((ext) => (
            <span key={ext.name} className={`qa-engine-pill ${ext.name === 'pg_search' ? 'bm25' : ext.name === 'vector' ? 'hnsw' : 'gin'}`}>
              {ext.name} {ext.version}
            </span>
          ))}
          {!report.capabilities?.hasParadeBm25 ? (
            <span className="qa-engine-pill warn">No ParadeDB BM25</span>
          ) : null}
        </div>
      </div>

      {/* Contract & Integrity Strip */}
      <div className="qa-nuance-section-label">Schema Contract &amp; Embedding Space</div>
      <div className="qa-stat-grid qa-nuance-grid">
        <div><span>Retrieval Schema</span><strong className="mono">{corpus.retrievalSchemaVersion || '—'}</strong></div>
        <div><span>Embedding Format</span><strong className="mono">{corpus.embeddingFormatVersion || '—'}</strong></div>
        <div><span>Embedding Model</span><strong>{corpus.embeddingModel || '—'} ({corpus.embeddingDimension || '—'}d)</strong></div>
        <div>
          <span>Model Digest</span>
          <strong className="mono" title={corpus.embeddingModelDigest || ''}>
            {corpus.embeddingModelDigest ? `${corpus.embeddingModelDigest.slice(0, 12)}…` : '—'}
            {digestMatch === true ? <em className="qa-inline-ok"> ✓ matches local GPU</em> : null}
            {digestMatch === false ? <em className="qa-inline-warn"> ! mismatch</em> : null}
          </strong>
        </div>
        <div><span>Last Synced</span><strong>{corpus.lastSyncedAt ? new Date(corpus.lastSyncedAt).toLocaleString() : '—'}</strong></div>
        <div>
          <span>Checkpoint Cache</span>
          <strong>{formatCompactNumber(counts.checkpointEmbeddings)} vectors</strong>
        </div>
      </div>

      {/* Corpus & Chunking Nuances */}
      <div className="qa-nuance-section-label">Corpus Coverage &amp; Chunking Granularity</div>
      <div className="qa-stat-grid qa-nuance-grid">
        <div>
          <span>Source Projection</span>
          <strong>
            {counts.sourceDocuments != null ? formatCompactNumber(counts.sourceDocuments) : '—'}
            {sourceDelta != null && sourceDelta !== 0 ? (
              <em className={sourceDelta > 0 ? 'qa-inline-warn' : 'qa-inline-ok'}>
                {' '}({sourceDelta > 0 ? `+${sourceDelta} unindexed` : `${sourceDelta}`})
              </em>
            ) : sourceDelta === 0 ? <em className="qa-inline-ok"> (100% synced)</em> : null}
          </strong>
        </div>
        <div><span>Indexed Records</span><strong>{formatCompactNumber(counts.records)} ({formatCompactNumber(counts.publishedRecords)} live)</strong></div>
        <div><span>Answer Passages</span><strong>{formatCompactNumber(counts.passages)} ({formatCompactNumber(counts.distinctPassageSources)} docs)</strong></div>
        <div><span>Avg Passage Size</span><strong>{counts.avgPassageChars ? `${counts.avgPassageChars} chars` : '—'}</strong></div>
        <div><span>Answer Units</span><strong>{formatCompactNumber(counts.answerUnits)}</strong></div>
        <div><span>Discovery Vectors</span><strong>{formatCompactNumber(counts.discoveryPassages)}</strong></div>
        <div><span>Source Aliases</span><strong>{formatCompactNumber(counts.sourceAliases)}</strong></div>
        <div>
          <span>Null Embeddings</span>
          <strong className={Number(counts.nullPassageEmbeddings) > 0 ? 'qa-text-warn' : 'qa-text-ok'}>
            {formatCompactNumber(counts.nullPassageEmbeddings)}
          </strong>
        </div>
      </div>

      {/* Language & Discovery Breakdown */}
      <div className="qa-nuance-two-col">
        <div>
          <div className="qa-nuance-section-label">Language Distribution</div>
          <div className="qa-chip-metrics">
            {(report.languages || []).map((item) => {
              const pct = totalLangRecords > 0 ? ((Number(item.count) / totalLangRecords) * 100).toFixed(1) : '0';
              return (
                <div key={item.language} className="qa-metric-chip">
                  <span className="mono">{item.language}</span>
                  <strong>{formatCompactNumber(item.count)}</strong>
                  <small>{pct}%</small>
                </div>
              );
            })}
          </div>
        </div>
        <div>
          <div className="qa-nuance-section-label">Discovery Passage Kinds</div>
          <div className="qa-chip-metrics">
            {(report.discoveryKinds || []).map((item) => (
              <div key={item.kind} className="qa-metric-chip">
                <span className="mono">{item.kind}</span>
                <strong>{formatCompactNumber(item.count)}</strong>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Alerts: Orphan Stage Tables / Long-Running Transactions */}
      {(report.stageTables || []).length > 0 ? (
        <div className="alert warn" style={{ marginTop: 14 }}>
          <strong>Staging tables present ({report.stageTables.length}):</strong>{' '}
          {report.stageTables.map((t) => `${t.tableName} (${t.totalSize})`).join(', ')}
        </div>
      ) : null}
      {(report.activeTransactions || []).some((t) => t.state === 'idle in transaction' && Number(t.xactAgeSec) > 30) ? (
        <div className="alert warn" style={{ marginTop: 10 }}>
          <strong>Long-running idle-in-transaction detected:</strong>{' '}
          {report.activeTransactions
            .filter((t) => t.state === 'idle in transaction' && Number(t.xactAgeSec) > 30)
            .map((t) => `PID ${t.pid} (${t.user}, ${Math.round(t.xactAgeSec)}s)`)
            .join('; ')}
        </div>
      ) : null}

      {/* Table Footprint & Vacuum/Analyze Health */}
      <div className="qa-nuance-section-label">Table Footprint, Scan Ratios &amp; Analyze Health</div>
      <div className="qa-table-wrap">
        <table className="qa-nuance-table">
          <thead>
            <tr>
              <th>Table</th>
              <th>Live Tuples</th>
              <th>Dead Tuples</th>
              <th>Table Size</th>
              <th>Indexes Size</th>
              <th>Total</th>
              <th>Seq / Idx Scans</th>
              <th>Last Analyzed</th>
            </tr>
          </thead>
          <tbody>
            {(report.tables || []).map((tbl) => (
              <tr key={tbl.tableName}>
                <td className="mono">{tbl.tableName}</td>
                <td>{formatCompactNumber(tbl.liveTuples)}</td>
                <td className={Number(tbl.deadTuples) > 5000 ? 'qa-text-warn' : ''}>{formatCompactNumber(tbl.deadTuples)}</td>
                <td>{tbl.tableSize}</td>
                <td>{tbl.indexesSize}</td>
                <td><strong>{tbl.totalSize}</strong></td>
                <td className="mono">{formatCompactNumber(tbl.seqScans)} / {formatCompactNumber(tbl.idxScans)}</td>
                <td>{tbl.lastAnalyzedAt ? new Date(tbl.lastAnalyzedAt).toLocaleString() : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Index Inventory (BM25 / HNSW / GIN / B-Tree) */}
      <div className="qa-nuance-header-row">
        <div className="qa-nuance-section-label" style={{ margin: 0 }}>
          Physical Index Inventory ({filteredIndexes.length} / {indexes.length})
        </div>
        <div className="qa-pill-row">
          {[
            ['all', `All (${indexes.length})`],
            ['paradedb_bm25', `BM25 (${report.capabilities?.paradeIndexCount || 0})`],
            ['pgvector_hnsw', `HNSW (${report.capabilities?.hnswIndexCount || 0})`],
            ['gin_fts', 'GIN FTS'],
            ['gin_trgm', 'GIN Trigram'],
            ['btree', 'B-Tree'],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`qa-filter-pill ${engineFilter === key ? 'active' : ''}`}
              onClick={() => setEngineFilter(key)}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className={`qa-filter-pill ${showDefs ? 'active' : ''}`}
            onClick={() => setShowDefs((v) => !v)}
          >
            {showDefs ? 'Hide SQL' : 'Show SQL'}
          </button>
        </div>
      </div>
      <div className="qa-table-wrap">
        <table className="qa-nuance-table">
          <thead>
            <tr>
              <th>Engine</th>
              <th>Table</th>
              <th>Index Name</th>
              <th>Disk Size</th>
              <th>Index Scans</th>
              <th>Tuples Read</th>
            </tr>
          </thead>
          <tbody>
            {filteredIndexes.map((ix) => {
              const badge = engineBadgeMeta(ix.engine);
              return (
                <React.Fragment key={`${ix.tableName}.${ix.indexName}`}>
                  <tr>
                    <td><span className={`qa-engine-pill ${badge.cls}`}>{badge.label}</span></td>
                    <td className="mono">{ix.tableName}</td>
                    <td className="mono">{ix.indexName}</td>
                    <td><strong>{ix.size}</strong></td>
                    <td className="mono">{formatCompactNumber(ix.scans)}</td>
                    <td className="mono">{formatCompactNumber(ix.tuplesRead)}</td>
                  </tr>
                  {showDefs ? (
                    <tr className="qa-index-def-row">
                      <td colSpan={6}><code className="qa-index-def-code">{ix.indexDef}</code></td>
                    </tr>
                  ) : null}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LiveIndexMonitorSection({ runtime, settings }) {
  const [monitor, setMonitor] = useState(null);
  const [localNuances, setLocalNuances] = useState(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(false);
  const [monitorError, setMonitorError] = useState('');
  const [activeView, setActiveView] = useState('all');
  const indexConfigured = runtime.localIndex || connectionConfigured(settings.indexConnection);

  const fetchAll = async ({ forceRemote = false } = {}) => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        ...(forceRemote ? { force: '1' } : {}),
        ...(settings.ollamaBaseUrl ? { ollamaBaseUrl: settings.ollamaBaseUrl } : {}),
      }).toString();
      const [monRes, locRes] = await Promise.all([
        api(runtime, `/index/live-monitor?${qs}`, { method: 'GET', timeoutMs: 20000 }),
        indexConfigured
          ? api(runtime, '/index/nuances', { body: { indexConnection: settings.indexConnection }, timeoutMs: 15000 }).catch(() => null)
          : Promise.resolve(null),
      ]);
      setMonitor(monRes);
      if (locRes?.report) setLocalNuances(locRes.report);
      setMonitorError('');
    } catch (err) {
      setMonitorError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchAll({ forceRemote: false });
  }, [runtime.apiBasePath, indexConfigured]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const timer = setInterval(() => {
      void fetchAll({ forceRemote: false });
    }, 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, runtime.apiBasePath, indexConfigured]);

  const gpu = monitor?.localTelemetry?.gpu;
  const ollamaLoaded = monitor?.localTelemetry?.ollamaLoaded || [];
  const localBge = (monitor?.localTelemetry?.ollamaModels || []).find((m) => /^bge-m3(:|$)/.test(m.name));
  const gpuJob = monitor?.gpuJob;
  const prod = monitor?.production;
  const prodSearch = prod?.searchService;
  const prodAsk = prod?.askService;
  const scheduler = prodSearch?.scheduler;
  const embedLane = prodSearch?.embedLane;

  return (
    <div className="qa-stack" style={{ padding: 0 }}>
      {/* Live Monitor Control Bar */}
      <div className="card qa-monitor-bar">
        <div className="qa-card-title" style={{ marginBottom: 0 }}>
          <div>
            <h3>Live Index Nuances &amp; Telemetry</h3>
            <div className="hint">
              Real-time monitoring for local GTX GPU embedding, ParadeDB BM25, pgvector HNSW, container load, and nightly sync
              {monitor?.timestamp ? ` · updated ${new Date(monitor.timestamp).toLocaleTimeString()}` : ''}
            </div>
          </div>
          <div className="toolbar">
            <label className="qa-toggle-inline">
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
              <span>Auto-refresh (5s)</span>
            </label>
            <button className="btn primary" type="button" disabled={loading} onClick={() => void fetchAll({ forceRemote: true })}>
              {loading ? 'Refreshing…' : 'Refresh Now'}
            </button>
          </div>
        </div>
        <div className="qa-pill-row" style={{ marginTop: 12 }}>
          {[
            ['all', 'All Nuances'],
            ['gpu', 'Local GPU Build'],
            ['prod', 'Production VPS'],
            ['local', 'Local DB'],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`qa-filter-pill ${activeView === key ? 'active' : ''}`}
              onClick={() => setActiveView(key)}
            >
              {label}
            </button>
          ))}
        </div>
        {monitorError ? <div className="alert warn" style={{ marginTop: 12 }}>{monitorError}</div> : null}
      </div>

      {/* 1. Local GPU Option-A Checkpoint Build & Hardware */}
      {(activeView === 'all' || activeView === 'gpu') && (gpuJob || gpu) ? (
        <div className="card qa-gpu-card">
          <div className="qa-card-title">
            <div>
              <h3>
                Local GPU Embedding Pipeline (Option-A)
                {gpuJob?.active ? <span className="qa-status-pill" style={{ marginLeft: 10 }}><span className="qa-status-pill-dot" />Running on GPU</span> : null}
                {gpuJob?.completed ? <span className="qa-status-pill" style={{ marginLeft: 10 }}>✓ Completed</span> : null}
              </h3>
              <div className="hint">
                {gpu ? `${gpu.name} · ${gpu.utilizationPct}% util · ${gpu.memoryUsedMiB}/${gpu.memoryTotalMiB} MiB VRAM · ${gpu.temperatureC}°C · ${gpu.powerW}W` : 'GPU telemetry unavailable'}
                {ollamaLoaded.length ? ` · Ollama: ${ollamaLoaded.map((m) => `${m.name} (${m.processor})`).join(', ')}` : ''}
              </div>
            </div>
            {gpuJob?.etaMin != null && !gpuJob.completed ? (
              <span className="badge" style={{ background: '#0369a1', color: '#fff' }}>
                ETA ~{formatDuration(gpuJob.etaMin * 60)}
              </span>
            ) : null}
          </div>

          {gpuJob ? (
            <>
              <div className="qa-progress-block">
                <div className="qa-phase-title">
                  <strong>Overall Corpus Coverage (VPS + Local Reuse + GPU)</strong>
                  <span>{formatCompactNumber(gpuJob.overallDone)} / {formatCompactNumber(gpuJob.overallTotal)} ({gpuJob.overallPercent}%)</span>
                </div>
                <div className="qa-progress"><span style={{ width: `${Math.min(100, gpuJob.overallPercent)}%` }} /></div>
              </div>

              <div className="qa-progress-block" style={{ marginTop: 12 }}>
                <div className="qa-phase-title">
                  <strong>Active GPU Queue</strong>
                  <span>
                    {formatCompactNumber(Math.max(gpuJob.gpuDone, gpuJob.gpuDoneEstimate || 0))} / {formatCompactNumber(gpuJob.gpuTarget)} ({gpuJob.gpuPercent}%)
                    {gpuJob.gpuDoneEstimate && gpuJob.gpuDoneEstimate > gpuJob.gpuDone ? ' (live file estimate)' : ''}
                  </span>
                </div>
                <div className="qa-progress"><span style={{ width: `${Math.min(100, gpuJob.gpuPercent)}%`, background: 'linear-gradient(90deg, #10b981, #34d399)' }} /></div>
              </div>

              <div className="qa-stat-grid qa-nuance-grid" style={{ marginTop: 14 }}>
                <div><span>GPU Speed</span><strong>{gpuJob.ratePerSec ? `${gpuJob.ratePerSec} emb/s` : 'measuring…'}</strong></div>
                <div><span>Elapsed</span><strong>{gpuJob.elapsedMin ? formatDuration(gpuJob.elapsedMin * 60) : '—'}</strong></div>
                <div><span>VPS Pre-Existing</span><strong>{formatCompactNumber(gpuJob.vpsExisting)}</strong></div>
                <div><span>Local DB Reused</span><strong>{formatCompactNumber(gpuJob.localReused)}</strong></div>
                <div><span>Checkpoint TSV Size</span><strong>{gpuJob.tsvSizeMB} MB</strong></div>
                <div><span>GPU Temp / Load</span><strong>{gpu ? `${gpu.temperatureC}°C · ${gpu.utilizationPct}%` : '—'}</strong></div>
              </div>

              {gpuJob.recentLogs?.length ? (
                <details open style={{ marginTop: 14 }}>
                  <summary className="qa-nuance-section-label" style={{ cursor: 'pointer', margin: 0 }}>Live GPU Worker Log</summary>
                  <pre className="qa-log" style={{ marginTop: 8 }}>{gpuJob.recentLogs.join('\n')}</pre>
                </details>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {/* 2. Production VPS Containers, Nightly Sync Scheduler & /embed Lane */}
      {(activeView === 'all' || activeView === 'prod') && prod ? (
        <>
          <div className="card">
            <div className="qa-card-title">
              <div>
                <h3>Production VPS Runtime &amp; Scheduler ({prod.host})</h3>
                <div className="hint">
                  {prod.ok
                    ? `Live container health, Ollama CPU load, /embed lane, and nightly sync status · fetched ${new Date(prod.fetchedAt).toLocaleTimeString()}`
                    : `Unable to reach production VPS: ${prod.error}`}
                </div>
              </div>
              {scheduler ? (
                <span className={`qa-status-pill ${scheduler.nightlyEnabled ? '' : 'warn'}`}>
                  <span className="qa-status-pill-dot" />
                  Nightly Sync: {scheduler.nightlyEnabled ? `Enabled (${String(scheduler.nightlyHourUtc).padStart(2, '0')}:${String(scheduler.nightlyMinuteUtc).padStart(2, '0')} UTC)` : 'Paused (waiting for Option-A)'}
                </span>
              ) : null}
            </div>

            {prod.ok ? (
              <>
                <div className="qa-table-wrap">
                  <table className="qa-nuance-table">
                    <thead>
                      <tr>
                        <th>Container</th>
                        <th>Image</th>
                        <th>Status</th>
                        <th>CPU %</th>
                        <th>Memory</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(prod.containers || []).map((c) => (
                        <tr key={c.name}>
                          <td className="mono"><strong>{c.name}</strong></td>
                          <td className="mono">{c.image}</td>
                          <td>{c.status}</td>
                          <td className={parseFloat(c.cpu) > 100 ? 'qa-text-warn' : 'qa-text-ok'}><strong>{c.cpu}</strong></td>
                          <td className="mono">{c.mem}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="qa-stat-grid qa-nuance-grid" style={{ marginTop: 14 }}>
                  <div><span>GPT Service (usp-ask)</span><strong>{prodAsk?.ok ? `Ready · ${prodAsk.model}` : '—'}</strong></div>
                  <div><span>GPT Active / Queued</span><strong>{prodAsk?.capacity ? `${prodAsk.capacity.active}/${prodAsk.capacity.maxConcurrent} active · ${prodAsk.capacity.queued} queued` : '—'}</strong></div>
                  <div><span>Embed Lane Served</span><strong>{embedLane ? `${formatCompactNumber(embedLane.served)} reqs (${embedLane.active}/${embedLane.maxActive} active)` : '—'}</strong></div>
                  <div><span>Embed Cache Hits / Misses</span><strong>{embedLane ? `${formatCompactNumber(embedLane.cacheHits)} / ${formatCompactNumber(embedLane.cacheMisses)}` : '—'}</strong></div>
                  <div><span>Pending Auto-Sync</span><strong>{scheduler?.pendingAutoSync ? 'Yes (queued)' : 'None'}</strong></div>
                  <div><span>VPS Active Sync Job</span><strong>{prodSearch?.job?.state === 'running' ? `Running (${prodSearch.job.progress?.processed || 0}/${prodSearch.job.progress?.total || '?'})` : (prodSearch?.job?.state || 'Idle')}</strong></div>
                </div>
              </>
            ) : null}
          </div>

          {prod.ok && prod.db ? (
            <DbNuancesPanel
              report={prod.db}
              title="Production ParadeDB & Vector Index Nuances (Live VPS)"
              localOllamaDigest={localBge?.digest}
            />
          ) : null}
        </>
      ) : null}

      {/* 3. Local Configured DB Nuances */}
      {(activeView === 'all' || activeView === 'local') && localNuances ? (
        <DbNuancesPanel
          report={localNuances}
          title="Local Configured Index Nuances"
          localOllamaDigest={localBge?.digest}
        />
      ) : null}
    </div>
  );
}

function IndexScreen({ runtime, settings, runId }) {
  const [status, setStatus] = useState(null);
  const [job, setJob] = useState(null);
  const [jobSample, setJobSample] = useState(null);
  const [snapshotWorkload, setSnapshotWorkload] = useState(null);
  const [historyRun, setHistoryRun] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const eventSource = useRef(null);
  const indexConfigured = runtime.localIndex || connectionConfigured(settings.indexConnection);
  const syncConfigured = runtime.localIndex || (indexConfigured && connectionConfigured(settings.sourceConnection) && mappingConfigured(settings.mapping));
  const indexUrl = toolUrl(runtime.homePath, ['index']);
  const runUrl = (id) => toolUrl(runtime.homePath, ['index', 'runs', id]);

  const fetchJob = async (jobId) => {
    const sample = await api(runtime, `/sync/${encodeURIComponent(jobId)}`, {
      method: 'GET', includeServerDate: runtime.websiteSnapshot,
    });
    if (sample.job) {
      setJob(sample.job);
      if (sample.serverDate) setJobSample(sample);
    }
    return sample.job;
  };

  useEffect(() => {
    if (!runtime.websiteSnapshot) return;
    const controller = new AbortController();
    fetch('/index-workload.json', { cache: 'no-store', signal: controller.signal })
      .then((response) => response.ok ? response.json() : null)
      .then((workload) => setSnapshotWorkload(workload))
      .catch(() => {});
    return () => controller.abort();
  }, [runtime.websiteSnapshot, job?.id]);

  const followJob = (jobId) => {
    eventSource.current?.close();
    const source = new EventSource(authQuery(joinPath(runtime.apiBasePath, `/sync/${encodeURIComponent(jobId)}/events`)));
    eventSource.current = source;
    const update = (event) => {
      try {
        const next = JSON.parse(event.data);
        setJob(next);
        if (['completed', 'failed', 'cancelled'].includes(next.status)) {
          source.close();
          void refresh();
        }
      } catch { /* ignore malformed event */ }
    };
    ['status', 'progress', 'log'].forEach((name) => source.addEventListener(name, update));
  };

  useEffect(() => {
    setHistoryRun(null);
    if (!runId || !indexConfigured) return;
    let active = true;
    api(runtime, `/index/runs/${encodeURIComponent(runId)}`, { body: { indexConnection: settings.indexConnection } })
      .then(({ run }) => { if (active) setHistoryRun(run); })
      .catch((error) => { if (active) setMessage({ kind: 'error', message: error.message }); });
    return () => { active = false; };
  }, [runId, indexConfigured, job?.status, runtime.apiBasePath, settings.indexConnection]);

  const refresh = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const nextStatus = await api(runtime, '/index/status', { body: { indexConnection: settings.indexConnection } });
      setStatus(nextStatus);
      const runningRun = nextStatus?.recentRuns?.find((r) => ['running', 'queued'].includes(r.status));
      if (runningRun) {
        try {
          const current = await fetchJob(runningRun.id);
          if (current && ['running', 'queued'].includes(current.status)) followJob(runningRun.id);
        } catch { /* ignore */ }
      }
    } catch (error) {
      setMessage({ kind: 'error', message: error.message });
    } finally { setBusy(false); }
  };

  useEffect(() => {
    if (indexConfigured) {
      void refresh();
    }
    return () => eventSource.current?.close();
  }, [indexConfigured]);

  useEffect(() => {
    if (!job?.id || !['running', 'queued'].includes(job.status)) return;
    const interval = setInterval(async () => {
      try {
        const current = await fetchJob(job.id);
        if (current && !['running', 'queued'].includes(current.status)) void refresh();
      } catch { /* ignore */ }
    }, 5000);
    return () => clearInterval(interval);
  }, [job?.id, job?.status]);

  const initialize = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const response = await api(runtime, '/index/initialize', { body: {
        indexConnection: settings.indexConnection,
        ollamaBaseUrl: settings.ollamaBaseUrl,
        model: settings.model,
      }, timeoutMs: 180000 });
      setMessage({
        kind: response.requiresRebuild ? 'error' : 'success',
        message: response.requiresRebuild
          ? 'The existing index is incompatible with the current model or retrieval format. Run a full rebuild.'
          : `Index initialized for ${response.model.model} (${response.model.dimension} dimensions).`,
      });
      await refresh();
    } catch (error) { setMessage({ kind: 'error', message: error.message }); }
    finally { setBusy(false); }
  };

  const startSync = async (mode) => {
    setBusy(true);
    setMessage(null);
    try {
      const response = await api(runtime, '/sync', { body: {
        sourceConnection: settings.sourceConnection,
        indexConnection: settings.indexConnection,
        mapping: settings.mapping,
        ollamaBaseUrl: settings.ollamaBaseUrl,
        model: settings.model,
        mode,
        fetchSize: settings.fetchSize,
        embeddingBatchSize: settings.embeddingBatchSize,
      } });
      setJob(response.job);
      followJob(response.job.id);
      navigateTo(runUrl(response.job.id));
    } catch (error) { setMessage({ kind: 'error', message: error.message }); }
    finally { setBusy(false); }
  };

  const activeRunningRun = ['queued', 'running'].includes(job?.status)
    ? job
    : status?.recentRuns?.find((r) => ['queued', 'running'].includes(r.status));
  const isSyncRunning = Boolean(activeRunningRun);
  const hasLiveIndex = Number(status?.recordCount) > 0;
  const needsRebuild = hasLiveIndex && status?.requiresRebuild;
  const indexState = isSyncRunning ? 'Building index'
    : !status ? 'Unknown'
    : needsRebuild ? 'Rebuild required'
    : hasLiveIndex ? 'Ready'
    : status.initialized ? 'Empty' : 'Not initialized';

  const cancel = async (targetId) => {
    const runId = targetId || job?.id || activeRunningRun?.id;
    if (!runId) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await api(runtime, `/sync/${encodeURIComponent(runId)}/cancel`, {
        body: { indexConnection: settings.indexConnection },
      });
      setJob(response.job || { id: runId, status: 'cancelled' });
      setMessage({ kind: 'success', message: `Sync job ${runId} stopped.` });
      await refresh();
    } catch (error) {
      setMessage({ kind: 'error', message: error.message });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="qa-stack">
      <LiveIndexMonitorSection runtime={runtime} settings={settings} />
      <div className="card">
        <div className="qa-card-title"><div><h3>Vector index</h3><div className="hint">{hasLiveIndex ? 'The current index stays active until the build completes.' : isSyncRunning ? 'The first index will become searchable when the build completes.' : 'Run a full rebuild to make the source documents searchable.'}</div></div><button className="btn" disabled={busy} onClick={refresh}>Refresh status</button></div>
        <StatusMessage status={message} />
        {!indexConfigured ? <div className="alert warn">Configure the index PostgreSQL credentials in Settings before initializing.</div> : null}
        {indexConfigured && !syncConfigured ? <div className="alert warn">Initialization is available, but synchronization also needs source credentials and a complete corpus mapping.</div> : null}
        {needsRebuild && !isSyncRunning ? <div className="alert warn">Run a full rebuild to make this index searchable. {(status.rebuildReasons || []).join('; ')}.</div> : null}
        <div className="qa-stat-grid">
          <div><span>State</span><strong>{indexState}</strong></div>
          <div><span>Records</span><strong>{status?.recordCount ?? '—'}</strong></div>
          <div><span>Answer passages</span><strong>{status?.passageCount ?? '—'}</strong></div>
          <div><span>Model</span><strong>{status?.corpus?.embeddingModel || '—'}</strong></div>
          <div><span>Dimensions</span><strong>{status?.corpus?.embeddingDimension || '—'}</strong></div>
          <div><span>Last sync</span><strong>{status?.corpus?.lastSyncedAt ? new Date(status.corpus.lastSyncedAt).toLocaleString() : '—'}</strong></div>
        </div>
        <div className="toolbar" style={{ marginTop: 16 }}>
          <button className="btn" onClick={initialize} disabled={!indexConfigured || busy || isSyncRunning}>Initialize</button>
          <button className="btn primary" onClick={() => startSync('incremental')} disabled={!syncConfigured || !hasLiveIndex || needsRebuild || busy || isSyncRunning}>Incremental sync</button>
          <button className="btn danger" onClick={() => startSync('rebuild')} disabled={!syncConfigured || busy || isSyncRunning}>Full rebuild</button>
          {isSyncRunning ? (
            <button
              className="btn danger"
              onClick={() => cancel(activeRunningRun.id)}
              disabled={busy}
              style={{ background: '#b91c1c', borderColor: '#ef4444', color: '#fff', fontWeight: 600 }}
            >
              Stop rebuild
            </button>
          ) : null}
        </div>
      </div>
      {job ? (() => {
        const elapsedSec = job.createdAt ? Math.max(0, Math.round((Date.now() - new Date(job.createdAt).getTime()) / 1000)) : 0;
        const processedRecords = job.processed || 0;
        const totalRecords = job.total || (runtime.websiteSnapshot ? 0 : 6010);
        const remainingRecords = Math.max(0, totalRecords - processedRecords);
        // When resuming, exclude pre-staged numbers so fast-forwarding doesn't distort ETA
        const resumeLog = (job.logs || []).find((l) => l.includes('already staged'));
        const resumeMatch = resumeLog ? resumeLog.match(/(\d+) records, (\d+) answer passages/) : null;
        const initialPassages = resumeMatch ? Number(resumeMatch[2]) : 0;
        const sessionPassages = Math.max(0, (job.passages || 0) - initialPassages);
        const passageRate = sessionPassages > 0 && elapsedSec > 5 ? sessionPassages / elapsedSec : 2.15;
        // Remaining discourses average ~8.5 passages/doc
        const estimatedRemainingPassages = remainingRecords * 8.5;
        const finalizing = runtime.websiteSnapshot && (job.logs || []).some((line) => line.includes('Committing rebuilt index'));
        const fallbackEtaSec = remainingRecords > 0 && processedRecords > 0 && elapsedSec > 10
          ? Math.round((remainingRecords * elapsedSec) / processedRecords)
          : (remainingRecords > 0 && passageRate > 0 ? Math.round(estimatedRemainingPassages / passageRate) : null);
        const snapshotEtaSec = runtime.websiteSnapshot && !finalizing
          ? (estimateSnapshotEmbeddingSeconds(job, snapshotWorkload, jobSample) ?? fallbackEtaSec)
          : null;
        const etaSec = !runtime.websiteSnapshot && remainingRecords > 0 && passageRate > 0
          ? Math.round(estimatedRemainingPassages / passageRate)
          : null;
        const progressPercent = totalRecords > 0
          ? Math.min(100, Math.round((processedRecords / totalRecords) * 100))
          : Math.min(100, job.percent || 0);
        return (
          <div className="card">
            <div className="qa-card-title">
              <h3>Sync {job.id}</h3>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {job.status === 'running' && etaSec != null ? (
                  <span className="badge" style={{ background: '#0369a1', color: '#fff' }}>ETA: {formatDuration(etaSec)}</span>
                ) : null}
                {job.status === 'running' && runtime.websiteSnapshot && job.mode === 'rebuild' ? (
                  <span className="badge" style={{ background: '#0369a1', color: '#fff' }}
                    title="Uses the live rate of newly generated embeddings. PostgreSQL index creation follows embedding.">
                    {finalizing ? 'Finalizing PostgreSQL indexes' : snapshotEtaSec == null
                      ? 'Measuring embedding pace' : `Embedding ETA ~${formatDuration(snapshotEtaSec)}`}
                  </span>
                ) : null}
                <span className="badge">{job.status}</span>
                {['queued', 'running'].includes(job.status) ? (
                  <button
                    className="btn danger"
                    onClick={() => cancel(job.id)}
                    disabled={busy}
                    style={{ background: '#b91c1c', borderColor: '#ef4444', color: '#fff', padding: '3px 12px', fontSize: 13, fontWeight: 600 }}
                  >
                    Stop rebuild
                  </button>
                ) : null}
              </div>
            </div>
            <div className="qa-progress"><span style={{ width: `${progressPercent}%` }} /></div>
            <div className="hint">
              {job.processed} / {job.total} scanned · {job.changed} records changed · {job.passages || 0} answer passages embedded
              {runtime.websiteSnapshot ? ` · ${job.discoveryPassages || 0} discovery passages embedded` : ''}
              {job.reusedEmbeddings > 0 ? ` · ${job.reusedEmbeddings} embeddings reused` : ''}
              {` · ${progressPercent}%`}
              {!runtime.websiteSnapshot && elapsedSec > 0 ? ` · elapsed ${formatDuration(elapsedSec)}` : ''}
              {job.status === 'running' && etaSec != null ? ` · estimated remaining ${formatDuration(etaSec)}` : ''}
            </div>
            {job.error ? <div className="alert warn" style={{ marginTop: 12 }}>{job.error}</div> : null}
            <pre className="qa-log">{(job.logs || []).join('\n')}</pre>
          </div>
        );
      })() : null}
      {status ? (
        <div className="card">
          <h3>Rebuild and sync history</h3>
          {!status.recentRuns?.length ? <p className="hint">No builds have been recorded for this index.</p> : null}
          <div className="qa-run-list">
            {(status.recentRuns || []).map((run) => (
              <div
                key={run.id}
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 8px', borderRadius: 4 }}
              >
                <a className="mono" href={runUrl(run.id)} onClick={(event) => followLink(event, runUrl(run.id))}>{run.id}</a>
                <span>{run.mode}</span>
                <span className="badge">{run.status}</span>
                <span>{run.startedAt ? new Date(run.startedAt).toLocaleString() : '—'}</span>
                <span>{run.changed} changed</span>
                {['queued', 'running'].includes(run.status) ? (
                  <button
                    className="btn danger"
                    onClick={(e) => { e.stopPropagation(); cancel(run.id); }}
                    disabled={busy}
                    style={{ background: '#b91c1c', borderColor: '#ef4444', color: '#fff', padding: '1px 8px', fontSize: 12, marginLeft: 8 }}
                  >
                    Stop
                  </button>
                ) : null}
              </div>
            ))}
          </div>
          {historyRun ? (
            <div className="card" style={{ marginTop: 12 }}>
              <div className="qa-card-title">
                <h4>Run {historyRun.id}</h4>
                <a className="btn" href={indexUrl} onClick={(event) => followLink(event, indexUrl)}>Close</a>
              </div>
              <p>{historyRun.status} · {historyRun.processed.toLocaleString()} of {historyRun.total.toLocaleString()} records processed</p>
              {historyRun.finishedAt ? <p className="hint">Finished {new Date(historyRun.finishedAt).toLocaleString()}</p> : null}
              {historyRun.error ? <div className="alert warn">{historyRun.error}</div> : null}
              {historyRun.logs?.length ? <pre className="qa-log">{historyRun.logs.join('\n')}</pre> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SettingsScreen({ runtime, settings, setSettings, catalog, setCatalog }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [hardware, setHardware] = useState(null);
  const [hardwareBusy, setHardwareBusy] = useState(false);
  const [hardwareError, setHardwareError] = useState('');
  const selectedSchema = catalog.find((schema) => schema.name === settings.mapping.schema);
  const selectedTable = selectedSchema?.tables.find((table) => table.name === settings.mapping.table);
  const columns = selectedTable?.columns || [];

  const updateConnection = (key, value) => setSettings((current) => ({ ...current, [key]: value }));
  const updateMapping = (patch) => setSettings((current) => ({ ...current, mapping: { ...current.mapping, ...patch } }));

  const detectHardware = async () => {
    setHardwareBusy(true);
    setHardwareError('');
    try {
      const response = await api(runtime, '/ollama/hardware', {
        body: { ollamaBaseUrl: settings.ollamaBaseUrl, model: settings.deepSummaryModel },
        timeoutMs: 30000,
      });
      setHardware(response.hardware);
      return response.hardware;
    } catch (error) {
      setHardware(null);
      setHardwareError(error.message);
      return null;
    } finally { setHardwareBusy(false); }
  };

  useEffect(() => {
    const timer = setTimeout(() => { void detectHardware(); }, 250);
    return () => clearTimeout(timer);
  }, [runtime.apiBasePath, settings.ollamaBaseUrl, settings.deepSummaryModel]);

  const call = async (path, body, success) => {
    setBusy(true); setStatus(null);
    try {
      const response = await api(runtime, path, { body, timeoutMs: 180000 });
      setStatus({ kind: 'success', message: success(response) });
      return response;
    } catch (error) { setStatus({ kind: 'error', message: error.message }); return null; }
    finally { setBusy(false); }
  };

  const discover = async () => {
    const response = await call('/source/catalog', { connection: settings.sourceConnection }, () => 'Source connected; catalog loaded.');
    if (!response) return;
    setCatalog(response.schemas || []);
    setSettings((current) => ({
      ...current,
      mapping: reconcileCatalogMapping(response.schemas || [], current.mapping),
    }));
  };

  const chooseSchema = (name) => {
    const schema = catalog.find((item) => item.name === name);
    const table = schema?.tables?.[0];
    updateMapping({ schema: name, table: table?.name || '', idColumn: '', questionColumn: '', answerColumn: '', metadataColumns: [], groupColumn: '', orderColumn: '' });
  };
  const chooseTable = (name) => {
    const table = selectedSchema?.tables.find((item) => item.name === name);
    updateMapping({ table: name, idColumn: table?.columns.find((column) => column.primaryKey)?.name || '', questionColumn: '', answerColumn: '', metadataColumns: [], groupColumn: '', orderColumn: '' });
  };

  return (
    <div className="qa-stack">
      <StatusMessage status={status} />
      <div className="card qa-stack">
        <ConnectionFields label="Source PostgreSQL (read only)" value={settings.sourceConnection} onChange={(value) => updateConnection('sourceConnection', value)} />
        <div className="toolbar"><button className="btn primary" disabled={busy} onClick={discover}>Test and discover catalog</button></div>
      </div>
      <div className="card qa-stack">
        <ConnectionFields label="Separate pgvector PostgreSQL" value={settings.indexConnection} onChange={(value) => updateConnection('indexConnection', value)} />
        <div className="toolbar"><button className="btn" disabled={busy} onClick={() => call('/index/test', { connection: settings.indexConnection }, (response) => `Index database connected${response.connection.vectorVersion ? `; pgvector ${response.connection.vectorVersion}` : '; pgvector is not installed yet'}.`)}>Test index database</button></div>
      </div>
      <div className="card">
        <h3>Ollama models</h3>
        <div className="form-grid">
          <label className="field"><span className="field-label">Base URL</span><input value={settings.ollamaBaseUrl} onChange={(event) => setSettings((current) => ({ ...current, ollamaBaseUrl: event.target.value }))} /></label>
          <label className="field"><span className="field-label">Embedding model</span><input value={runtime.localIndex ? 'bge-m3' : settings.model} readOnly={Boolean(runtime.localIndex)} onChange={(event) => setSettings((current) => ({ ...current, model: event.target.value }))} /></label>
          <label className="field"><span className="field-label">Deep Search model</span><select value={settings.deepSummaryModel} onChange={(event) => setSettings((current) => ({ ...current, deepSummaryModel: event.target.value }))}><option value="qwen2.5:7b">qwen2.5:7b (default)</option><option value="qwen2.5:7b-instruct">qwen2.5:7b-instruct</option><option value="llama3.1:8b">llama3.1:8b</option><option value="llama3.1:8b-instruct">llama3.1:8b-instruct</option><option value="qwen3:14b-q8_0">qwen3:14b-q8_0 (thinking)</option><option value="qwen3:14b-q4_K_M">qwen3:14b-q4_K_M (thinking)</option></select><span className="hint">Selects and classifies stored source text. Qwen 3 uses thinking with 32K context; Qwen 2.5 and Llama use structured responses with 8K context.</span></label>
          <label className="field"><span className="field-label">Deep Search processor</span><select value={settings.summaryHardwarePreference} onChange={(event) => setSettings((current) => ({ ...current, summaryHardwarePreference: event.target.value }))}><option value="auto">Auto (recommended)</option><option value="gpu">Prefer GPU</option><option value="cpu">CPU only</option></select><span className="hint">Auto lets Ollama choose. Prefer GPU requests maximum layer offload; CPU only disables GPU offload.</span></label>
        </div>
        <div className="toolbar" style={{ marginTop: 12 }}><button className="btn" disabled={busy} onClick={() => call('/ollama/test', { ollamaBaseUrl: settings.ollamaBaseUrl, model: settings.model }, (response) => `Ollama connected; ${response.model} returns ${response.dimension} dimensions.`)}>Test Ollama</button><button className="btn" disabled={hardwareBusy} onClick={() => void detectHardware()}>{hardwareBusy ? 'Detecting hardware…' : 'Refresh hardware detection'}</button></div>
        {hardware ? <div className="qa-hardware-panel">
          <div><span>Detected GPU</span><strong>{hardware.host?.accelerators?.length ? hardware.host.accelerators.map((item) => `${item.name}${item.backend ? ` (${item.backend})` : ''}`).join(', ') : 'None detected'}</strong></div>
          <div><span>CPU</span><strong>{hardware.host?.cpu?.name || 'Unknown'} · {hardware.host?.cpu?.logicalCores || '—'} logical cores</strong></div>
          <div><span>Summary model allocation</span><strong>{hardware.runtime?.processor || 'Not loaded yet'}</strong></div>
          <div><span>Recommendation</span><strong>Auto{hardware.gpuAvailable ? ' — GPU is available' : ' — CPU fallback'}</strong></div>
        </div> : null}
        {hardwareError ? <div className="hint" style={{ marginTop: 10 }}>Hardware detection: {hardwareError}</div> : null}
        {settings.summaryHardwarePreference === 'gpu' && hardware && !hardware.gpuAvailable ? <div className="alert warn" style={{ marginTop: 12 }}>No compatible GPU was detected. Ollama may fall back to CPU or reject forced GPU offload.</div> : null}
      </div>
      <div className="card">
        <h3>Corpus mapping</h3>
        {!catalog.length ? <div className="hint">Connect to the source database to choose fields from its catalog.</div> : <>
          <div className="form-grid">
            <label className="field"><span className="field-label">Schema</span><select value={settings.mapping.schema} onChange={(event) => chooseSchema(event.target.value)}>{catalog.map((schema) => <option key={schema.name}>{schema.name}</option>)}</select></label>
            <label className="field"><span className="field-label">Table</span><select value={settings.mapping.table} onChange={(event) => chooseTable(event.target.value)}>{selectedSchema?.tables.map((table) => <option key={table.name}>{table.name}</option>)}</select></label>
            {[['idColumn', 'Unique ID'], ['questionColumn', 'Question'], ['answerColumn', 'Answer']].map(([key, label]) => <label className="field" key={key}><span className="field-label">{label}</span><select value={settings.mapping[key] || ''} onChange={(event) => updateMapping({ [key]: event.target.value })}><option value="">Select…</option>{columns.map((column) => <option value={column.name} key={column.name}>{column.name}{column.primaryKey ? ' (PK)' : ''}</option>)}</select></label>)}
            <label className="field">
              <span className="field-label">Document ID for chunk grouping (optional)</span>
              <select value={settings.mapping.groupColumn || ''} onChange={(event) => updateMapping({ groupColumn: event.target.value })}><option value="">Select…</option>{columns.map((column) => <option value={column.name} key={column.name}>{column.name}{column.primaryKey ? ' (PK)' : ''}</option>)}</select>
              <span className="hint">Use only when several rows are chunks of one document. All chunks of that document must share this value; do not use a category or topic.</span>
            </label>
            <label className="field">
              <span className="field-label">Chunk order within document (optional)</span>
              <select value={settings.mapping.orderColumn || ''} onChange={(event) => updateMapping({ orderColumn: event.target.value })}><option value="">Select…</option>{columns.map((column) => <option value={column.name} key={column.name}>{column.name}{column.primaryKey ? ' (PK)' : ''}</option>)}</select>
              <span className="hint">Use with document grouping to preserve the order of chunks from the same document.</span>
            </label>
          </div>
          <div className="section-title" style={{ marginTop: 14 }}>Metadata columns</div>
          <div className="chip-list" style={{ marginTop: 8 }}>{columns.filter((column) => ![settings.mapping.idColumn, settings.mapping.questionColumn, settings.mapping.answerColumn].includes(column.name)).map((column) => <label className="chip" key={column.name}><input type="checkbox" checked={settings.mapping.metadataColumns.includes(column.name)} onChange={(event) => updateMapping({ metadataColumns: event.target.checked ? [...settings.mapping.metadataColumns, column.name] : settings.mapping.metadataColumns.filter((name) => name !== column.name) })} />{column.name}</label>)}</div>
        </>}
      </div>
      <div className="card">
        <h3>Retrieval and sync defaults</h3>
        <div className="form-grid">
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Result count</span><input type="number" min="1" max="100" value={settings.topK} onChange={(event) => setSettings((current) => ({ ...current, topK: Number(event.target.value) }))} /></label>
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Clear-match threshold</span><input type="number" min="-1" max="1" step="0.01" value={settings.threshold} onChange={(event) => setSettings((current) => ({ ...current, threshold: Number(event.target.value) }))} /></label>
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Verbatim source pool</span><input type="number" min="1" max="15" value={settings.summaryMaxRecords} onChange={(event) => setSettings((current) => ({ ...current, summaryMaxRecords: Number(event.target.value) }))} /></label>
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Maximum selected teachings</span><input type="number" min="1" max="5" value={settings.summaryMaxLines} onChange={(event) => setSettings((current) => ({ ...current, summaryMaxLines: Number(event.target.value) }))} /></label>
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Source page size</span><input type="number" min="25" max="1000" value={settings.fetchSize} onChange={(event) => setSettings((current) => ({ ...current, fetchSize: Number(event.target.value) }))} /></label>
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Embedding batch size</span><input type="number" min="1" max="64" value={settings.embeddingBatchSize} onChange={(event) => setSettings((current) => ({ ...current, embeddingBatchSize: Number(event.target.value) }))} /></label>
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Deep Search candidate limit</span><input type="number" min="1" max="100" value={settings.deepSummaryMaxRecords} onChange={(event) => setSettings((current) => ({ ...current, deepSummaryMaxRecords: Number(event.target.value) }))} /><span className="hint">Complete answer units from this many fused source candidates can enter adjudication.</span></label>
          <label className="field" style={{ gridColumn: 'span 3' }}><span className="field-label">Model request limit (seconds)</span><input type="number" min="60" max="900" step="30" value={settings.deepSummaryTimeoutSeconds} onChange={(event) => setSettings((current) => ({ ...current, deepSummaryTimeoutSeconds: Number(event.target.value) }))} /><span className="hint">One generation per job runs at a time. The selected limit applies to each call; the complete job is capped at 90 minutes.</span></label>
        </div>
        <label className="field" style={{ marginTop: 12, maxWidth: 360 }}><span className="field-label">Default answer mode</span><select value={settings.summaryMode} onChange={(event) => setSettings((current) => ({ ...current, summaryMode: event.target.value, summaryEnabled: event.target.value === 'standard' }))}><option value="off">No Summary</option><option value="standard">Verbatim Selection</option><option value="deep">Deep Search</option></select></label>
        <div className="hint" style={{ marginTop: 10 }}>Both answer modes display only exact stored Swami text. Deep Search adds role-aware complete-answer reading and independent adjudication.</div>
        <div className="hint" style={{ marginTop: 12 }}>Non-secret settings save automatically. Passwords and connection strings are never persisted.</div>
      </div>
    </div>
  );
}

export default function SemanticQaTool({ runtime: providedRuntime }) {
  const [capabilities, setCapabilities] = useState({});
  const runtime = { ...STANDALONE_RUNTIME, ...(providedRuntime || {}), ...capabilities };
  const storageKey = `${runtime.storagePrefix}.settings`;
  const location = useLocation();
  const [settings, setSettings] = useState(() => {
    try { return mergeSettings(JSON.parse(localStorage.getItem(storageKey) || '{}')); }
    catch { return { ...DEFAULT_SETTINGS }; }
  });
  const [catalog, setCatalog] = useState([]);
  const tabs = runtime.serverIndex
    ? [['search', 'Search'], ['browse', 'Browse'], ['index', 'Index']]
    : [['setup', 'Setup'], ['search', 'Search'], ['browse', 'Browse'], ['index', 'Index'], ['settings', 'Settings']];
  const [section, subpage, detail, id] = toolSegments(location.pathname, runtime.homePath);
  const requestedTab = section || location.searchParams.get('tab') || 'search';
  const tab = requestedTab === 'discourses' ? 'browse' : requestedTab;
  const activeTab = tabs.some(([name]) => name === tab) ? tab : 'search';
  const mode = subpage === 'semantic' ? 'semantic' : subpage === 'distance' ? 'distance'
    : settings.searchMode === 'semantic' ? 'semantic' : 'distance';
  const tabUrl = (name) => toolUrl(runtime.homePath, name === 'search' ? ['search', mode] : [name]);
  const setTab = (name) => navigateTo(tabUrl(name));
  const sourceReference = activeTab === 'browse' && subpage === 'sources' ? detail
    : activeTab === 'search' && detail === 'sources' ? id : undefined;
  const knownPage = !section || (section === 'discourses' && !subpage)
    || (section === 'search' && (!subpage || ['distance', 'semantic'].includes(subpage)) && (!detail || (detail === 'sources' && id)))
    || (section === 'browse' && (!subpage || (subpage === 'sources' && detail)))
    || (section === 'index' && (!subpage || (subpage === 'runs' && detail)))
    || (['setup', 'settings'].includes(section) && !subpage);

  useEffect(() => {
    if (section && section !== 'discourses' && !(section === 'search' && !subpage)) return;
    const params = Object.fromEntries(['q', 'type', 'page', 'answer', 'job'].map((key) => [key, location.searchParams.get(key)]));
    navigateTo(toolUrl(runtime.homePath, activeTab === 'search' ? ['search', mode] : [activeTab], params), { replace: true });
  }, [section, subpage, activeTab, mode, location, runtime.homePath]);

  useEffect(() => {
    let active = true;
    api({ apiBasePath: runtime.apiBasePath }, '/capabilities', { method: 'GET', timeoutMs: 5000 })
      .then(({ serverIndex, deepSearchEnabled, localIndex, websiteSnapshot }) => {
        if (active) setCapabilities({ serverIndex, deepSearchEnabled, localIndex, websiteSnapshot });
      })
      .catch(() => { /* Older tool servers may lack capabilities. */ });
    return () => { active = false; };
  }, [runtime.apiBasePath]);

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(stripSecrets(settings))); }
    catch { /* localStorage can be unavailable */ }
  }, [settings, storageKey]);

  let screen;
  if (!knownPage) screen = <div className="card qa-empty-state"><h3>Search Engine page not found</h3><a className="btn" href={tabUrl('search')} onClick={(event) => followLink(event, tabUrl('search'))}>Open Search</a></div>;
  else if (activeTab === 'setup') screen = <SetupScreen runtime={runtime} settings={settings} onNavigate={setTab} onLoadDemo={() => setSettings(mergeSettings(LOCAL_DEMO_SETTINGS))} onLoadUniversal={() => setSettings(mergeSettings(UNIVERSAL_QA_SETTINGS))} />;
  else if (activeTab === 'browse') screen = <CorpusScreen runtime={runtime} settings={settings} onNavigate={setTab} location={location} reference={sourceReference} />;
  else if (activeTab === 'index') screen = runtime.serverIndex
    ? <ManagedIndexScreen runtime={runtime} />
    : <IndexScreen runtime={runtime} settings={settings} runId={subpage === 'runs' ? detail : undefined} />;
  else if (activeTab === 'settings') screen = <SettingsScreen runtime={runtime} settings={settings} setSettings={setSettings} catalog={catalog} setCatalog={setCatalog} />;
  else screen = <SearchScreen runtime={runtime} settings={settings} setSettings={setSettings} onNavigate={setTab} location={location} mode={mode} reference={sourceReference} />;

  return (
    <div className="semantic-qa">
      <div className="panel">
        <div className="panel-header">
          <div><h3 style={{ margin: 0 }}>Search Engine</h3><div className="hint" style={{ marginTop: 5 }}>Semantic and conventional search with grounded summaries and complete source documents.</div></div>
          <nav className="tabs" aria-label="Search Engine sections">{tabs.map(([id, label]) => <a key={id} className="tab" href={tabUrl(id)} aria-current={activeTab === id ? 'page' : undefined} onClick={(event) => followLink(event, tabUrl(id))}>{label}</a>)}</nav>
        </div>
        <div className="panel-body">{screen}</div>
      </div>
    </div>
  );
}

export { STANDALONE_RUNTIME };
