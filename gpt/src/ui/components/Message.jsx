import React, { useEffect, useRef, useState } from 'react';
import { exportAnswer } from '../export.mjs';
import { MarkdownContent } from './MarkdownContent.jsx';

function ExportMenu({ title, message }) {
  const menuRef = useRef(null);
  const choose = (format) => {
    exportAnswer({ format, title, message });
    menuRef.current?.removeAttribute('open');
  };
  return <details className="gpt-export-menu" ref={menuRef}>
    <summary>Export</summary>
    <div className="gpt-export-options">
      <button type="button" onClick={() => choose('pdf')}><strong>PDF</strong><small>Print or save as PDF</small></button>
      <button type="button" onClick={() => choose('doc')}><strong>DOC</strong><small>Open in Microsoft Word</small></button>
      <button type="button" onClick={() => choose('html')}><strong>HTML</strong><small>Styled standalone page</small></button>
      <button type="button" onClick={() => choose('md')}><strong>MD</strong><small>Markdown with citations</small></button>
      <button type="button" onClick={() => choose('txt')}><strong>TXT</strong><small>Plain text document</small></button>
    </div>
  </details>;
}

export function Message({ message, question, onSource, onRegenerate, onEditMessage, isLatestAssistant, busy = false }) {
  const assistant = message.role === 'assistant';
  const [copied, setCopied] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [showRelated, setShowRelated] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState(message.content || '');
  const editRef = useRef(null);

  const details = message.researchDetails || {};
  const gen = details.generation || {};
  const promptTokens = Number(details.promptTokens || gen.promptEvalCount || 0);
  const outputTokens = Number(details.outputTokens || ((Number(gen.evalCount) || 0) + (Number(gen.thoughtsTokenCount) || 0)) || 0);
  const estimatedCostUsd = Number.isFinite(details.estimatedCostUsd)
    ? details.estimatedCostUsd
    : (Number.isFinite(gen.estimatedCostUsd) ? gen.estimatedCostUsd : null);
  const allSources = Array.isArray(message.sources) ? message.sources : [];
  const citedSources = allSources.filter((item) => item.cited !== false);
  const relatedSources = allSources.filter((item) => item.cited === false);
  const primarySources = citedSources.length ? citedSources : allSources;
  const canEdit = !assistant && Boolean(onEditMessage) && !busy && message.id && !String(message.id).startsWith('local-');

  useEffect(() => {
    if (editing && editRef.current) {
      editRef.current.focus();
      editRef.current.setSelectionRange(editRef.current.value.length, editRef.current.value.length);
    }
  }, [editing]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(message.content || '');
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = message.content || '';
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      } catch { /* Clipboard unavailable. */ }
    }
  }

  function submitEdit() {
    const clean = String(draftText || '').trim();
    if (!clean || busy) return;
    setEditing(false);
    onEditMessage(message.id, clean);
  }

  return <article className={`gpt-message ${message.role}`}>
    <div className="gpt-avatar" aria-hidden="true">{assistant ? 'DS' : 'You'}</div>
    <div className="gpt-message-body">
      <div className="gpt-message-label">{assistant ? 'Datta Swami GPT' : 'You'}</div>
      {editing ? <div className="gpt-edit-box">
        <textarea
          ref={editRef}
          rows="3"
          value={draftText}
          onChange={(event) => setDraftText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { setEditing(false); setDraftText(message.content || ''); }
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submitEdit(); }
          }}
        />
        <div className="gpt-edit-actions">
          <small>Editing re-runs the conversation from this point.</small>
          <div>
            <button type="button" className="btn" onClick={() => { setEditing(false); setDraftText(message.content || ''); }}>Cancel</button>
            <button type="button" className="btn primary" disabled={!draftText.trim() || busy} onClick={submitEdit}>Save &amp; Send</button>
          </div>
        </div>
      </div> : <div className="gpt-message-content"><MarkdownContent content={message.content} sources={message.sources} onSource={onSource} /></div>}

      {!assistant && !editing ? <div className="gpt-message-actions gpt-user-actions">
        <button type="button" onClick={() => void handleCopy()}>{copied ? '✓ Copied' : 'Copy'}</button>
        {canEdit ? <button type="button" onClick={() => { setDraftText(message.content || ''); setEditing(true); }}>Edit</button> : null}
      </div> : null}

      {assistant ? <div className="gpt-message-actions">
        <button type="button" onClick={() => void handleCopy()}>{copied ? '✓ Copied' : 'Copy'}</button>
        <ExportMenu title={question || 'Datta Swami GPT answer'} message={message} />
        {isLatestAssistant ? <button type="button" disabled={busy} onClick={() => onRegenerate(message.turnId)}>Regenerate</button> : null}
        {allSources.length ? <button type="button" className={`gpt-sources-toggle ${sourcesOpen ? 'open' : ''}`} aria-expanded={sourcesOpen} onClick={() => setSourcesOpen((prev) => !prev)}>
          Sources · {citedSources.length ? `${citedSources.length} cited` : `${allSources.length} retrieved`}{citedSources.length && relatedSources.length ? ` (+${relatedSources.length})` : ''} {sourcesOpen ? '▴' : '▾'}
        </button> : null}
      </div> : null}

      {assistant && allSources.length && !sourcesOpen ? <div className="gpt-source-chips" aria-label="Cited corpus sources">
        {primarySources.slice(0, 4).map((source) => <button type="button" className="gpt-source-chip" key={source.key || `${source.sourceId}:${source.citationNumber}`} onClick={() => onSource(source)} title={source.title || source.sourceId}>
          <span>[{source.citationNumber}]</span> {String(source.title || source.sourceId).slice(0, 42)}{String(source.title || source.sourceId).length > 42 ? '…' : ''}
        </button>)}
        {primarySources.length > 4 ? <button type="button" className="gpt-source-chip more" onClick={() => setSourcesOpen(true)}>+{primarySources.length - 4} more</button> : null}
      </div> : null}

      {assistant && allSources.length && sourcesOpen ? <section className="gpt-citations-panel" aria-label="All relevant corpus citations">
        <div className="gpt-citations-heading"><strong>Swami&apos;s teachings referenced</strong><span>{primarySources.length} {primarySources.length === 1 ? 'passage' : 'passages'}</span></div>
        <div className="gpt-citations-list">{primarySources.map((source) => <button type="button" className="gpt-citation-card" key={source.key || `${source.sourceId}:${source.citationNumber}`} onClick={() => onSource(source)}>
          <span className="gpt-citation-number">[{source.citationNumber}]</span>
          <span className="gpt-citation-details"><strong>{source.title || `Source ${source.sourceId}`}</strong><span>{source.excerpt}</span><small>{source.cited ? 'Cited in reply' : 'Retrieved passage'} · {source.sourceId} · Open full teaching</small></span>
        </button>)}</div>
        {citedSources.length > 0 && relatedSources.length > 0 ? <div className="gpt-related-sources">
          <button type="button" className="gpt-related-toggle" onClick={() => setShowRelated((prev) => !prev)}>
            {showRelated ? 'Hide' : 'Show'} {relatedSources.length} additional retrieved {relatedSources.length === 1 ? 'passage' : 'passages'} {showRelated ? '▴' : '▾'}
          </button>
          {showRelated ? <div className="gpt-citations-list">{relatedSources.map((source) => <button type="button" className="gpt-citation-card related" key={source.key || `${source.sourceId}:${source.citationNumber}`} onClick={() => onSource(source)}>
            <span className="gpt-citation-number">[{source.citationNumber}]</span>
            <span className="gpt-citation-details"><strong>{source.title || `Source ${source.sourceId}`}</strong><span>{source.excerpt}</span><small>Related corpus passage · {source.sourceId} · Open full teaching</small></span>
          </button>)}</div> : null}
        </div> : null}
      </section> : null}

      {assistant && (details.probes || details.candidates || details.durationMs || details.modelTag) ? <details className="gpt-research-details"><summary>Response details</summary><div><span>{details.probes || 0} search probes</span><span>{details.accepted || allSources.length || 0} sources passed</span>{details.modelTag ? <span>{details.provider === 'gemini' ? `Cloud · ${details.modelTag}` : `Local · ${details.modelTag}`}</span> : null}{promptTokens || outputTokens ? <span>{promptTokens.toLocaleString()} in / {outputTokens.toLocaleString()} out tokens</span> : null}{estimatedCostUsd != null && details.provider === 'gemini' ? <span>Est. ${estimatedCostUsd.toFixed(5)}</span> : null}{details.durationMs ? <span>{(details.durationMs / 1000).toFixed(1)}s</span> : null}</div></details> : null}
    </div>
  </article>;
}
