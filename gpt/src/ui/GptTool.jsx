import React, { useEffect, useMemo, useRef, useState } from 'react';
import { followLink, navigateTo, toolSegments, toolUrl, useLocation } from '../../../src/ui/navigation.mjs';
import { api, streamApi } from './api.js';
import { exportAnswer, exportConversationPdf, questionForMessage } from './export.mjs';
import {
  PROVIDER_OPTIONS,
  CHAT_MODELS,
  CLOUD_MODEL_CATALOG,
  HARDWARE_OPTIONS,
  CONTEXT_OPTIONS,
  TEMPERATURE_PRESETS,
  INDEX_PRESETS,
  DEFAULT_SETTINGS,
  getModelMeta,
  getCloudModelMeta,
  sortChatModelsByCapability,
  mergeSettings,
  stripSecrets,
} from './settings.mjs';

function isModelInstalledTag(model, installedList = []) {
  const clean = String(model || '').trim().toLowerCase();
  if (!clean) return false;
  const base = clean.replace(/:latest$/u, '');
  return (installedList || []).some((entry) => {
    const tag = String(entry || '').trim().toLowerCase();
    return tag === clean || tag === `${clean}:latest` || tag.replace(/:latest$/u, '') === base;
  });
}

function formatModelOptionLabel(model, installed = true) {
  const meta = getModelMeta(model);
  const tagNote = installed ? '' : ' [Install in Setup]';
  const shortDesc = meta.shortLabel.replace(/^Tier \d+\s*·\s*/u, '');
  return `T${meta.tier} · ${model} · ${shortDesc} (${meta.sizeLabel}) — ${meta.useCase}${tagNote}`;
}
import './gpt.css';

function OptionInfoButton({ topic, label, title, expandedInfo, onToggle }) {
  return <button type="button" className={`gpt-info-btn ${expandedInfo === topic ? 'active' : ''}`} aria-label={label} title={title} onClick={() => onToggle((cur) => (cur === topic ? null : topic))}>
    <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="4.2" r="1.2" /><rect x="7" y="7" width="2" height="6" rx="1" /></svg>
  </button>;
}

export const STANDALONE_RUNTIME = {
  toolId: 'gpt', apiBasePath: '/api', homePath: '/', storagePrefix: 'tools.gpt',
};

function InlineText({ content, sources, onSource }) {
  const byNumber = useMemo(
    () => new Map((sources || []).map((source) => [Number(source.citationNumber), source])),
    [sources],
  );
  return String(content || '').split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[\d+\]|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/gu).map((part, index) => {
    if (!part) return null;
    if (/^`[^`\n]+`$/u.test(part)) return <code key={index}>{part.slice(1, -1)}</code>;
    const match = part.match(/^\[(\d+)\]$/u);
    if (match) {
      const source = byNumber.get(Number(match[1]));
      return source ? <button key={index} type="button" className="gpt-citation" onClick={() => onSource(source)}>{part}</button> : part;
    }
    if (/^\*\*[^*\n]+\*\*$/u.test(part)) {
      return <strong key={index}><InlineText content={part.slice(2, -2)} sources={sources} onSource={onSource} /></strong>;
    }
    if (/^\*[^*\n]+\*$/u.test(part)) {
      return <em key={index}><InlineText content={part.slice(1, -1)} sources={sources} onSource={onSource} /></em>;
    }
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/u);
    if (link) return <a key={index} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>;
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

function MarkdownContent({ content, sources, onSource, streaming = false }) {
  const lines = String(content || '').replace(/\r\n?/gu, '\n').split('\n');
  const blocks = [];
  const inline = (value, key) => <InlineText key={key} content={value} sources={sources} onSource={onSource} />;
  const isTableSeparator = (value) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/u.test(value);
  const cells = (value) => value.trim().replace(/^\||(?<!\\)\|$/gu, '').split(/(?<!\\)\|/gu).map((cell) => cell.replace(/\\\|/gu, '|').trim());
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    if (line.trim().startsWith('```')) {
      const language = line.trim().slice(3).trim();
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith('```')) code.push(lines[index++]);
      index += 1;
      blocks.push(<pre key={`code-${index}`}><code data-language={language || undefined}>{code.join('\n')}</code></pre>);
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(line)) {
      blocks.push(<hr key={`hr-${index}`} />);
      index += 1;
      continue;
    }
    if (line.includes('|') && isTableSeparator(lines[index + 1] || '')) {
      const header = cells(line); index += 2;
      const rows = [];
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) rows.push(cells(lines[index++]));
      blocks.push(<div className="gpt-table-wrap" key={`table-${index}`}><table><thead><tr>{header.map((cell, cellIndex) => <th key={cellIndex}>{inline(cell, cellIndex)}</th>)}</tr></thead><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{inline(cell, cellIndex)}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/u);
    if (heading) {
      const Heading = `h${Math.min(6, heading[1].length + 2)}`;
      blocks.push(<Heading key={`heading-${index}`}>{inline(heading[2], index)}</Heading>); index += 1; continue;
    }
    if (/^\s*[-*]\s+/u.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*[-*]\s+/u.test(lines[index])) items.push(lines[index++].replace(/^\s*[-*]\s+/u, ''));
      blocks.push(<ul key={`list-${index}`}>{items.map((item, itemIndex) => <li key={itemIndex}>{inline(item, itemIndex)}</li>)}</ul>); continue;
    }
    if (/^\s*\d+[.)]\s+/u.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/u.test(lines[index])) items.push(lines[index++].replace(/^\s*\d+[.)]\s+/u, ''));
      blocks.push(<ol key={`ordered-${index}`}>{items.map((item, itemIndex) => <li key={itemIndex}>{inline(item, itemIndex)}</li>)}</ol>); continue;
    }
    if (/^>\s?/u.test(line)) {
      const quote = [];
      while (index < lines.length && /^>\s?/u.test(lines[index])) quote.push(lines[index++].replace(/^>\s?/u, ''));
      blocks.push(<blockquote key={`quote-${index}`}>{inline(quote.join('\n'), index)}</blockquote>); continue;
    }
    const paragraph = [line]; index += 1;
    while (index < lines.length && lines[index].trim() && !/^(#{1,6})\s+|^\s*[-*]\s+|^\s*\d+[.)]\s+|^>|^```|^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(lines[index]) && !(lines[index].includes('|') && isTableSeparator(lines[index + 1] || ''))) paragraph.push(lines[index++]);
    blocks.push(<p key={`paragraph-${index}`}>{inline(paragraph.join('\n'), index)}</p>);
  }
  return <>{blocks}{streaming ? <span className="gpt-stream-cursor" aria-hidden="true">▍</span> : null}</>;
}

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

function Message({ message, question, onSource, onRegenerate, isLatestAssistant, busy = false }) {
  const assistant = message.role === 'assistant';
  const [copied, setCopied] = useState(false);
  const details = message.researchDetails || {};
  const gen = details.generation || {};
  const promptTokens = Number(details.promptTokens || gen.promptEvalCount || 0);
  const outputTokens = Number(details.outputTokens || ((Number(gen.evalCount) || 0) + (Number(gen.thoughtsTokenCount) || 0)) || 0);
  const estimatedCostUsd = Number.isFinite(details.estimatedCostUsd)
    ? details.estimatedCostUsd
    : (Number.isFinite(gen.estimatedCostUsd) ? gen.estimatedCostUsd : null);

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

  return <article className={`gpt-message ${message.role}`}>
    <div className="gpt-avatar" aria-hidden="true">{assistant ? 'DS' : 'You'}</div>
    <div className="gpt-message-body">
      <div className="gpt-message-label">{assistant ? 'Datta Swami GPT' : 'You'}</div>
      <div className="gpt-message-content"><MarkdownContent content={message.content} sources={message.sources} onSource={onSource} /></div>
      {assistant ? <div className="gpt-message-actions">
        <button type="button" onClick={() => void handleCopy()}>{copied ? 'Copied' : 'Copy'}</button>
        <ExportMenu title={question || 'Datta Swami GPT answer'} message={message} />
        {isLatestAssistant ? <button type="button" disabled={busy} onClick={() => onRegenerate(message.turnId)}>Regenerate</button> : null}
        {message.sources?.length ? <span>{message.sources.length} corpus {message.sources.length === 1 ? 'source' : 'sources'}</span> : null}
      </div> : null}
      {assistant && message.sources?.length ? <section className="gpt-citations-panel" aria-label="All relevant corpus citations">
        <div className="gpt-citations-heading"><strong>Grounded corpus sources</strong><span>{message.sources.length} {message.sources.length === 1 ? 'passage' : 'passages'}</span></div>
        <div className="gpt-citations-list">{message.sources.map((source) => <button type="button" className="gpt-citation-card" key={source.key || `${source.sourceId}:${source.citationNumber}`} onClick={() => onSource(source)}>
          <span className="gpt-citation-number">[{source.citationNumber}]</span>
          <span className="gpt-citation-details"><strong>{source.title || `Source ${source.sourceId}`}</strong><span>{source.excerpt}</span><small>{source.cited ? 'Cited in answer' : 'Related corpus passage'} · {source.sourceId} · Open full teaching</small></span>
        </button>)}</div>
      </section> : null}
      {assistant && (details.probes || details.candidates || details.durationMs || details.modelTag) ? <details className="gpt-research-details"><summary>Response details</summary><div><span>{details.probes || 0} search probes</span><span>{details.accepted || message.sources?.length || 0} sources passed</span>{details.modelTag ? <span>{details.provider === 'gemini' ? `Cloud · ${details.modelTag}` : `Local · ${details.modelTag}`}</span> : null}{promptTokens || outputTokens ? <span>{promptTokens.toLocaleString()} in / {outputTokens.toLocaleString()} out tokens</span> : null}{estimatedCostUsd != null && details.provider === 'gemini' ? <span>Est. ${estimatedCostUsd.toFixed(5)}</span> : null}{details.durationMs ? <span>{(details.durationMs / 1000).toFixed(1)}s</span> : null}</div></details> : null}
    </div>
  </article>;
}

function ConnectionFields({ title, value, onChange }) {
  const set = (key, next) => onChange({ ...value, [key]: next });
  return <div className="card gpt-settings-card">
    <h3>{title}</h3>
    <label className="field full"><span className="field-label">Connection string (memory only, optional)</span><input type="password" value={value.connectionString || ''} onChange={(event) => set('connectionString', event.target.value)} /></label>
    <div className="form-grid">
      <label className="field"><span className="field-label">Host</span><input value={value.host} onChange={(event) => set('host', event.target.value)} /></label>
      <label className="field"><span className="field-label">Port</span><input type="number" value={value.port} onChange={(event) => set('port', Number(event.target.value))} /></label>
      <label className="field"><span className="field-label">Database</span><input value={value.database} onChange={(event) => set('database', event.target.value)} /></label>
      <label className="field"><span className="field-label">User</span><input value={value.user} onChange={(event) => set('user', event.target.value)} /></label>
      <label className="field"><span className="field-label">Password (memory only)</span><input type="password" value={value.password || ''} onChange={(event) => set('password', event.target.value)} /></label>
      <label className="field"><span className="field-label">SSL</span><select value={value.sslMode} onChange={(event) => set('sslMode', event.target.value)}><option value="disable">Disable</option><option value="prefer">Prefer</option><option value="require">Require</option><option value="verify-full">Verify full</option></select></label>
    </div>
  </div>;
}

function SetupStatus({ ready, label, detail }) {
  return <div className="gpt-setup-status"><span className={ready ? 'ready' : ''}>{ready ? '✓' : '•'}</span><div><strong>{label}</strong><small>{detail}</small></div></div>;
}

function researchStatusDetail(stage, elapsed) {
  const detail = {
    starting: 'Preparing Datta Swami GPT',
    understanding: 'Resolving follow-up context & intent',
    searching: 'Searching Shri Datta Swami corpus (hybrid vector + lexical)',
    reading: 'Loading complete Swami teachings',
    extracting: 'Selecting exact word-for-word corpus quotes',
    drafting: 'Streaming grounded response',
    answering: 'Replying directly',
  }[stage] || 'Working locally with Ollama & PostgreSQL';
  return `${detail} · ${elapsed}s elapsed`;
}

function buildCloudModelIds(...lists) {
  const catalogIds = CLOUD_MODEL_CATALOG.map((m) => m.id);
  const rank = (id) => {
    const idx = catalogIds.indexOf(id);
    if (idx >= 0) return idx;
    if (/lite/iu.test(id)) return 100;
    if (/flash/iu.test(id)) return 200;
    if (/pro/iu.test(id)) return 300;
    return 400;
  };
  return [...new Set([...catalogIds, ...lists.flat().filter(Boolean)])].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function renderCloudSelectGroups(modelIds) {
  const lite = [];
  const flash = [];
  const other = [];
  for (const id of modelIds) {
    const meta = getCloudModelMeta(id);
    const opt = <option key={id} value={id}>{id} · {meta.shortLabel} ({meta.sizeLabel})</option>;
    if (meta.quotaGroup === 'lite') lite.push(opt);
    else if (meta.quotaGroup === 'flash') flash.push(opt);
    else other.push(opt);
  }
  return <>
    {flash.length ? <optgroup label="Flash · Balanced Quality (20 RPD · 5 RPM Free Tier)">{flash}</optgroup> : null}
    {lite.length ? <optgroup label="Flash-Lite · High Daily Quota (500 RPD · 15 RPM Free Tier)">{lite}</optgroup> : null}
    {other.length ? <optgroup label="Pro & Experimental / Gemini 4 (Tier 1 Billing)">{other}</optgroup> : null}
  </>;
}

function Setup({ runtime, settings, setSettings, health, busy, error, onSave, onRefreshHealth }) {
  const [setupStatus, setSetupStatus] = useState(null);
  const [adminConnection, setAdminConnection] = useState({ connectionString: '', host: '127.0.0.1', port: 5433, user: 'postgres', password: '', database: 'postgres', sslMode: 'disable' });
  const [databaseBusy, setDatabaseBusy] = useState(false);
  const [databaseProvisioned, setDatabaseProvisioned] = useState(false);
  const [pullingModel, setPullingModel] = useState('');
  const [failedModel, setFailedModel] = useState('');
  const [pullProgress, setPullProgress] = useState(null);
  const [geminiVerifyBusy, setGeminiVerifyBusy] = useState(false);
  const [geminiStatus, setGeminiStatus] = useState(null);
  const [setupMessage, setSetupMessage] = useState('');
  const [setupError, setSetupError] = useState('');
  const pullAbort = useRef(null);
  const benchmarks = health?.checks?.benchmarks?.details || [];
  const ollamaDetails = health?.checks?.ollama?.details || {};
  const loadedBytes = (ollamaDetails.loaded || []).reduce((sum, model) => sum + Number(model.size || 0), 0);
  const models = setupStatus?.ollama?.models || ['bge-m3', 'embeddinggemma', 'qwen2.5:3b', 'gemma3:4b', 'qwen3:4b', 'qwen2.5:7b', 'qwen3:8b', 'qwen2.5:14b'].map((model) => ({ model, installed: false }));
  const installedChatOnly = useMemo(
    () => sortChatModelsByCapability(setupStatus?.ollama?.installedChatModels || []),
    [setupStatus],
  );
  const installedChatModels = useMemo(
    () => sortChatModelsByCapability([...installedChatOnly, ...CHAT_MODELS]),
    [installedChatOnly],
  );
  const uninstalledChatOnly = useMemo(
    () => installedChatModels.filter((model) => !isModelInstalledTag(model, installedChatOnly)),
    [installedChatModels, installedChatOnly],
  );
  const isCloud = settings.provider === 'gemini';
  const setupModelMeta = getModelMeta(settings.chatModel);
  const setupCloudMeta = getCloudModelMeta(settings.cloudModel);
  const setupCloudOptions = useMemo(
    () => buildCloudModelIds(setupStatus?.gemini?.models, health?.installedCloudModels, health?.cloudModels),
    [setupStatus?.gemini?.models, health?.installedCloudModels, health?.cloudModels],
  );
  const setupHardwareMeta = HARDWARE_OPTIONS.find((item) => item.value === settings.hardwarePreference) || HARDWARE_OPTIONS[0];
  const installedTagSet = useMemo(() => {
    const raw = [
      ...(setupStatus?.ollama?.installedModels || []),
      ...(setupStatus?.ollama?.installedChatModels || []),
      ...models.filter((entry) => entry.installed).map((entry) => entry.model),
    ];
    return new Set(raw.map((name) => String(name || '').trim().toLowerCase()).filter(Boolean));
  }, [setupStatus, models]);
  const hasInstalledModel = (modelName) => {
    const norm = String(modelName || '').trim().toLowerCase();
    return Boolean(norm && (installedTagSet.has(norm) || installedTagSet.has(`${norm}:latest`) || installedTagSet.has(norm.replace(/:latest$/u, ''))));
  };
  const recommendedMissing = models.filter((entry) => !entry.installed && ['bge-m3', 'qwen2.5:7b'].includes(entry.model)).map((entry) => entry.model);
  const databaseReady = databaseProvisioned || (health?.checks?.chatDatabase?.status === 'ready' && health?.checks?.corpus?.status === 'ready');
  const ollamaReady = health?.checks?.ollama?.status === 'ready';
  const embedOk = hasInstalledModel(settings.embeddingModel);
  const chatOk = Boolean(settings.chatModel && hasInstalledModel(settings.chatModel));
  const modelsReady = embedOk && chatOk;
  const geminiConfigured = Boolean((settings.geminiApiKey && settings.geminiApiKey.trim()) || (settings.hasGeminiApiKey && !settings.clearGeminiApiKey) || setupStatus?.gemini?.configured || health?.checks?.gemini?.details?.hasApiKey);
  const geminiReady = health?.checks?.gemini?.status === 'ready' || Boolean(geminiStatus?.available);
  const ollamaAvailable = Boolean(setupStatus?.ollama?.available);
  const canSaveSetup = !busy && (isCloud
    ? Boolean(settings.cloudModel && geminiConfigured && embedOk)
    : Boolean(settings.chatModel && (!ollamaAvailable || (embedOk && chatOk))));

  async function verifyGeminiKey() {
    setGeminiVerifyBusy(true); setSetupError(''); setSetupMessage('');
    try {
      const payload = await api(runtime, '/setup/gemini/verify', {
        method: 'POST',
        body: JSON.stringify({ apiKey: settings.geminiApiKey || '' }),
      });
      setGeminiStatus({ available: true, modelCount: payload.modelCount });
      setSetupMessage(`Verified Gemini API key (${payload.modelCount} Gemini models reachable). Click "Save & verify setup" below.`);
    } catch (reason) {
      setGeminiStatus({ available: false, error: reason.message });
      setSetupError(reason.message);
    } finally {
      setGeminiVerifyBusy(false);
    }
  }

  async function refreshSetupStatus() {
    const payload = await api(runtime, `/setup/status?ollamaBaseUrl=${encodeURIComponent(settings.ollamaBaseUrl)}`);
    setSetupStatus(payload);
    setAdminConnection((current) => current.user ? current : { ...current, ...payload.database.adminConnection, password: '' });
    if (!settings.chatModel && payload.ollama?.installedChatModels?.length) {
      const preferred = payload.ollama.installedChatModels.find((m) => m.startsWith('qwen2.5:7b'))
        || payload.ollama.installedChatModels.find((m) => m.startsWith('qwen2.5:3b'))
        || payload.ollama.installedChatModels[0];
      if (preferred) setSettings((current) => ({ ...current, chatModel: current.chatModel || preferred }));
    }
    return payload;
  }

  useEffect(() => {
    refreshSetupStatus().catch((reason) => setSetupError(reason.message));
    return () => pullAbort.current?.abort();
  }, [runtime.apiBasePath]);

  function applyIndexPreset(preset) {
    setSettings((current) => ({
      ...current,
      embeddingModel: preset.embeddingModel,
      indexConnection: {
        ...current.indexConnection,
        host: '127.0.0.1',
        port: preset.port,
        database: preset.database,
        user: preset.user,
      },
      chatConnection: {
        ...current.chatConnection,
        host: '127.0.0.1',
        port: preset.port,
      },
    }));
    setAdminConnection((current) => ({ ...current, host: '127.0.0.1', port: preset.port, user: preset.user || current.user }));
    setSetupMessage(`Loaded preset: ${preset.label}. Click "Save and verify setup" below.`);
  }

  async function provisionDatabase() {
    if (!window.confirm('Create the two fixed GPT roles, the spiritual_gpt database, and read-only corpus grants on this local PostgreSQL server?')) return;
    setDatabaseBusy(true); setSetupError(''); setSetupMessage('Connecting to local PostgreSQL…');
    try {
      const payload = await api(runtime, '/setup/database', { method: 'POST', body: JSON.stringify({
        adminConnection,
        indexDatabase: settings.indexConnection.database,
        indexRolePassword: settings.indexConnection.password || '',
        chatRolePassword: settings.chatConnection.password || '',
      }) });
      setDatabaseProvisioned(true);
      setSetupMessage(`Created or verified ${payload.result.indexRole}, ${payload.result.chatRole}, and ${payload.result.chatDatabase}.`);
      await onRefreshHealth().catch(() => undefined);
    } catch (reason) { setSetupError(reason.message); setSetupMessage(''); }
    finally { setDatabaseBusy(false); }
  }

  async function pullOne(model) {
    const controller = new AbortController(); pullAbort.current = controller;
    let streamError = '';
    setFailedModel('');
    setPullingModel(model); setPullProgress({ model, message: 'Preparing download', percent: null });
    try {
      await streamApi(runtime, '/setup/models/pull', { model, ollamaBaseUrl: settings.ollamaBaseUrl }, { signal: controller.signal, onEvent: (event) => {
        if (event.type === 'progress' || event.type === 'status') setPullProgress({ model, message: event.message, percent: event.percent });
        if (event.type === 'error') streamError = event.error;
        if (event.type === 'done') setPullProgress({ model, message: event.message, percent: 100 });
      } });
      if (streamError) throw new Error(streamError);
      await refreshSetupStatus();
      setFailedModel('');
    } catch (reason) {
      if (reason.name !== 'AbortError') {
        setFailedModel(model);
        setPullProgress((current) => ({ ...(current || { model, percent: null }), message: 'Download paused — check connection, then press Retry' }));
      }
      throw reason;
    }
  }

  async function installModels(requested) {
    setSetupError(''); setSetupMessage('');
    try {
      for (const model of requested) await pullOne(model);
      setSetupMessage(`${requested.length === 1 ? requested[0] : 'Models'} installed successfully.`);
      await onRefreshHealth().catch(() => undefined);
    } catch (reason) {
      if (reason.name !== 'AbortError') setSetupError(reason.message);
    } finally { setPullingModel(''); pullAbort.current = null; }
  }

  function updateAdmin(key, value) { setAdminConnection((current) => ({ ...current, [key]: value })); }

  return <div className="gpt-setup">
    <div className="gpt-setup-heading">
      <div><span className="gpt-eyebrow">Datta Swami GPT · Local or Cloud</span><h2>Connect your corpus DB &amp; chat engine</h2><p>Uses Shri Datta Swami&apos;s vector database + local <code>bge-m3</code> embeddings in both modes, paired with either self-hosted Ollama ($0, private) or your own Google Gemini AI Studio key.</p></div>
      <div className={`gpt-readiness ${health?.ready ? 'ready' : ''}`}><span />{health?.ready ? 'Ready' : 'Setup required'}</div>
    </div>
    {error || setupError ? <div className="alert error">{setupError || error}</div> : null}
    {setupMessage ? <div className="alert gpt-setup-success">{setupMessage}</div> : null}

    <div className="card gpt-onboarding">
      <div className="gpt-onboarding-head">
        <div><span className="gpt-eyebrow">Quick Setup</span><h3>Choose your vector database &amp; Local or Cloud LLM</h3><p>Keep everything local with Ollama (<code>qwen3:4b</code> / <code>qwen2.5:7b</code>) or switch to Google Gemini Cloud for faster, deeper multi-passage answers.</p></div>
        <button type="button" className="btn" onClick={() => refreshSetupStatus().catch((reason) => setSetupError(reason.message))}>Refresh status</button>
      </div>
      <div className="gpt-preset-bar">
        <span>Quick DB Presets:</span>
        {INDEX_PRESETS.map((preset) => <button key={preset.id} type="button" className="btn" onClick={() => applyIndexPreset(preset)}>{preset.label}</button>)}
      </div>
      <div className="gpt-setup-steps">
        <section className="gpt-setup-step">
          <span className="gpt-step-number">1</span><h4>Prepare PostgreSQL database &amp; chat history</h4>
          <p>Reads <code>semantic_qa</code> from your selected corpus DB and saves conversations in <code>spiritual_gpt</code>.</p>
          <SetupStatus ready={databaseReady} label={databaseReady ? 'Databases connected' : 'Setup or verification needed'} detail={`${settings.indexConnection.host}:${settings.indexConnection.port}/${settings.indexConnection.database}`} />
          <details className="gpt-advanced"><summary>Administrator &amp; provisioning details</summary>
            <div className="form-grid">
              <label className="field"><span className="field-label">Admin host</span><input value={adminConnection.host} onChange={(event) => updateAdmin('host', event.target.value)} /></label>
              <label className="field"><span className="field-label">Admin port</span><input type="number" value={adminConnection.port} onChange={(event) => updateAdmin('port', Number(event.target.value))} /></label>
              <label className="field"><span className="field-label">Admin user</span><input value={adminConnection.user} onChange={(event) => updateAdmin('user', event.target.value)} /></label>
              <label className="field"><span className="field-label">Admin password</span><input type="password" autoComplete="off" value={adminConnection.password} onChange={(event) => updateAdmin('password', event.target.value)} /></label>
              <label className="field"><span className="field-label">Corpus-role password</span><input type="password" autoComplete="new-password" value={settings.indexConnection.password || ''} onChange={(event) => setSettings((current) => ({ ...current, indexConnection: { ...current.indexConnection, password: event.target.value } }))} /></label>
              <label className="field"><span className="field-label">Chat-role password</span><input type="password" autoComplete="new-password" value={settings.chatConnection.password || ''} onChange={(event) => setSettings((current) => ({ ...current, chatConnection: { ...current.chatConnection, password: event.target.value } }))} /></label>
            </div><small>Creates read-only corpus role &amp; <code>spiritual_gpt</code> database on the selected port.</small>
          </details>
          <button type="button" className="btn primary" disabled={databaseBusy || !adminConnection.user} onClick={provisionDatabase}>{databaseBusy ? 'Provisioning…' : 'Create / verify GPT roles'}</button>
        </section>

        <section className="gpt-setup-step">
          <span className="gpt-step-number">2</span><h4>Install or check local Ollama embeddings &amp; models</h4>
          <p><code>bge-m3</code> searches PostgreSQL locally in <strong>both</strong> Local and Cloud modes. Chat models below are ordered from <strong>Tier 1 (Fastest)</strong> up to <strong>Tier 4 (Deepest)</strong>.</p>
          <div className="gpt-model-installs">{models.map((entry) => {
            const isEmbed = entry.model === 'bge-m3' || entry.model === 'embeddinggemma';
            const meta = !isEmbed ? getModelMeta(entry.model) : null;
            return <div key={entry.model}><span className={entry.installed ? 'installed' : failedModel === entry.model ? 'failed' : ''}>{entry.installed ? '✓' : failedModel === entry.model ? '!' : '↓'}</span><div className="gpt-model-row-info"><strong>{entry.model}</strong><small>{isEmbed ? 'Vector search embedding model' : `${meta.shortLabel} · ${meta.sizeLabel}`}</small></div><button type="button" className="btn" disabled={Boolean(pullingModel) || entry.installed} onClick={() => installModels([entry.model])}>{entry.installed ? 'Installed' : failedModel === entry.model ? 'Retry' : 'Install'}</button></div>;
          })}</div>
          {pullProgress ? <div className="gpt-pull-progress"><div><span>{pullProgress.model}</span><strong>{pullProgress.percent == null ? '…' : `${pullProgress.percent}%`}</strong></div><div className="gpt-progress"><span style={{ width: `${pullProgress.percent || 3}%` }} /></div><small>{pullProgress.message}</small></div> : null}
          <div className="toolbar">{pullingModel ? <button type="button" className="btn" onClick={() => pullAbort.current?.abort()}>Cancel</button> : null}<button type="button" className="btn" disabled={Boolean(pullingModel) || !recommendedMissing.length || !ollamaAvailable} onClick={() => installModels(recommendedMissing)}>{recommendedMissing.length ? 'Install recommended (bge-m3 + qwen2.5:7b)' : 'Recommended models installed'}</button></div>
          {!setupStatus?.ollama?.available ? <small className="gpt-step-warning">Start Ollama first (run <code>ollama serve</code> or launch Ollama desktop app).</small> : null}
        </section>

        <section className="gpt-setup-step">
          <span className="gpt-step-number">3</span><h4>Select provider &amp; active chat model</h4>
          <p>Switch anytime between self-hosted Ollama ($0) and Google Gemini AI Studio (one personal/Tier 1 key). Vector retrieval stays 100% local.</p>
          <div className="gpt-seg-group" role="group" aria-label="Chat provider">{PROVIDER_OPTIONS.map((opt) => (
            <button key={opt.value} type="button" className={`gpt-seg-btn ${settings.provider === opt.value ? 'active' : ''}`} onClick={() => setSettings((current) => ({ ...current, provider: opt.value, cloudModel: current.cloudModel || 'gemini-3-flash-preview' }))}>{opt.short}</button>
          ))}</div>
          {!isCloud ? <>
            <label className="field"><span className="field-label">Local Ollama chat model</span><select value={settings.chatModel} onChange={(event) => setSettings((current) => ({ ...current, chatModel: event.target.value }))}>
              <option value="">Select a model…</option>
              {installedChatOnly.length ? <optgroup label="Installed & Ready (Fastest → Deepest)">{installedChatOnly.map((model) => <option key={model} value={model}>{formatModelOptionLabel(model, true)}</option>)}</optgroup> : null}
              {uninstalledChatOnly.length ? <optgroup label="Not Downloaded Yet (Install in Step 2)">{uninstalledChatOnly.map((model) => <option key={model} value={model}>{formatModelOptionLabel(model, false)}</option>)}</optgroup> : null}
            </select>{settings.chatModel ? <small className="gpt-model-meta"><strong>Use case:</strong> {setupModelMeta.useCase} · <strong>Trade-off:</strong> {setupModelMeta.tradeoff}</small> : null}</label>
            <SetupStatus ready={ollamaReady || modelsReady} label={ollamaReady ? 'Models verified' : modelsReady ? 'Models installed; save next' : 'Select model & verify'} detail={`${settings.embeddingModel} + ${settings.chatModel || 'none'}`} />
          </> : <>
            <label className="field"><span className="field-label">Cloud Gemini model</span><select value={settings.cloudModel} onChange={(event) => setSettings((current) => ({ ...current, cloudModel: event.target.value }))}>
              {renderCloudSelectGroups(setupCloudOptions)}
            </select><small className="gpt-model-meta"><strong>{setupCloudMeta.tierRequirement}:</strong> {setupCloudMeta.useCase} · <strong>Note:</strong> {setupCloudMeta.tradeoff}</small></label>
            <label className="field"><span className="field-label">Google AI Studio API key</span><input type="password" autoComplete="new-password" value={settings.geminiApiKey || ''} placeholder={settings.hasGeminiApiKey && !settings.clearGeminiApiKey ? 'Saved on server — paste new key to replace' : 'Paste AIza... or AQ.... key from aistudio.google.com'} onChange={(event) => setSettings((current) => ({ ...current, geminiApiKey: event.target.value, clearGeminiApiKey: false }))} /><small className="gpt-model-meta">Saved to local <code>gpt/.env.local</code> (not committed to Git). Supports Free Tier and Pay-As-You-Go Tier 1. Local Ollama is still required for <code>bge-m3</code> embeddings.</small></label>
            <div className="gpt-key-actions">
              <button type="button" className="btn" disabled={geminiVerifyBusy || !geminiConfigured} onClick={verifyGeminiKey}>{geminiVerifyBusy ? 'Testing key…' : 'Verify API key'}</button>
              {settings.hasGeminiApiKey && !settings.clearGeminiApiKey ? <button type="button" className="btn" onClick={() => setSettings((current) => ({ ...current, geminiApiKey: '', clearGeminiApiKey: true }))}>Clear saved key</button> : null}
            </div>
            <SetupStatus ready={geminiReady || (geminiConfigured && embedOk)} label={geminiReady ? 'Gemini API + bge-m3 verified' : geminiConfigured ? 'API key present; save & verify next' : 'Paste your Google AI Studio key'} detail={`${settings.embeddingModel} (local) + ${settings.cloudModel}`} />
          </>}
          <button type="button" className="btn primary" disabled={!canSaveSetup} onClick={onSave}>{busy ? 'Verifying…' : 'Save & verify setup'}</button>
        </section>

        <section className="gpt-setup-step">
          <span className="gpt-step-number">4</span><h4>Open Datta Swami GPT</h4>
          <p>Once verified, Chat opens immediately with live token streaming, multi-turn discussion memory, and clickable source passages.</p>
          <pre className="gpt-command">npm --prefix tools/gpt run dev{`\n\n`}npm --prefix tools run start:gpt</pre>
          <SetupStatus ready={health?.ready} label={health?.ready ? 'Datta Swami GPT is ready' : 'Finish steps 1–3 above'} detail="Standalone UI :5178 · API :8793" />
        </section>
      </div>
    </div>

    <div className="gpt-section-heading"><div><span className="gpt-eyebrow">Connection details</span><h3>PostgreSQL, Ollama &amp; Cloud Gemini configuration</h3></div><span>Advanced</span></div>
    <div className="gpt-settings-grid">
      <ConnectionFields title="Read-only corpus index (knowledge brain)" value={settings.indexConnection} onChange={(value) => setSettings((current) => ({ ...current, indexConnection: value }))} />
      <ConnectionFields title="Conversation database (spiritual_gpt)" value={settings.chatConnection} onChange={(value) => setSettings((current) => ({ ...current, chatConnection: value }))} />
    </div>
    <div className="card gpt-settings-card">
      <h3>Model &amp; memory settings</h3>
      <div className="form-grid">
        <label className="field"><span className="field-label">Chat engine provider</span><select value={settings.provider} onChange={(event) => setSettings((current) => ({ ...current, provider: event.target.value, cloudModel: current.cloudModel || 'gemini-3-flash-preview' }))}>{PROVIDER_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label} ({opt.badge})</option>)}</select></label>
        <label className="field"><span className="field-label">Ollama URL (embeddings &amp; local chat)</span><input value={settings.ollamaBaseUrl} onChange={(event) => setSettings((current) => ({ ...current, ollamaBaseUrl: event.target.value }))} /></label>
        <label className="field"><span className="field-label">Embedding model (local vector DB match)</span><input value={settings.embeddingModel} onChange={(event) => setSettings((current) => ({ ...current, embeddingModel: event.target.value }))} /></label>
        {!isCloud ? <>
          <label className="field"><span className="field-label">Local chat model (Fastest → Deepest)</span><select value={settings.chatModel} onChange={(event) => setSettings((current) => ({ ...current, chatModel: event.target.value }))}>
            <option value="">Select a local Ollama model…</option>
            {installedChatOnly.length ? <optgroup label="Installed & Ready (Fastest → Deepest)">{installedChatOnly.map((model) => <option key={model} value={model}>{formatModelOptionLabel(model, true)}</option>)}</optgroup> : null}
            {uninstalledChatOnly.length ? <optgroup label="Not Downloaded Yet (Install in Step 2)">{uninstalledChatOnly.map((model) => <option key={model} value={model}>{formatModelOptionLabel(model, false)}</option>)}</optgroup> : null}
          </select>{settings.chatModel ? <small className="gpt-model-meta"><strong>Use case:</strong> {setupModelMeta.useCase} · <strong>Trade-off:</strong> {setupModelMeta.tradeoff}</small> : null}</label>
          <label className="field"><span className="field-label">Compute (CPU / GPU)</span><select value={settings.hardwarePreference} onChange={(event) => setSettings((current) => ({ ...current, hardwarePreference: event.target.value }))}>{HARDWARE_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}</select><small className="gpt-model-meta">{setupHardwareMeta.hint}</small></label>
          <label className="field"><span className="field-label">Warm cache</span><select value={settings.unloadAfterTurn ? 'unload' : 'keep'} onChange={(event) => setSettings((current) => ({ ...current, unloadAfterTurn: event.target.value === 'unload' }))}><option value="keep">Keep model warm for 45 minutes (recommended)</option><option value="unload">Unload after every reply</option></select></label>
        </> : <>
          <label className="field"><span className="field-label">Gemini Cloud model</span><select value={settings.cloudModel} onChange={(event) => setSettings((current) => ({ ...current, cloudModel: event.target.value }))}>{renderCloudSelectGroups(setupCloudOptions)}</select><small className="gpt-model-meta"><strong>{setupCloudMeta.tierRequirement}:</strong> {setupCloudMeta.useCase}</small></label>
          <label className="field"><span className="field-label">Gemini API key</span><input type="password" autoComplete="new-password" value={settings.geminiApiKey || ''} placeholder={settings.hasGeminiApiKey && !settings.clearGeminiApiKey ? 'Saved on server — paste to replace' : 'AIza... key'} onChange={(event) => setSettings((current) => ({ ...current, geminiApiKey: event.target.value, clearGeminiApiKey: false }))} /></label>
        </>}
        <label className="field"><span className="field-label">Context window</span><select value={settings.contextTokens} onChange={(event) => setSettings((current) => ({ ...current, contextTokens: Number(event.target.value) }))}>{CONTEXT_OPTIONS.map((tokens) => <option key={tokens} value={tokens}>{tokens / 1024}K{tokens === 16384 ? ' · Recommended (long discussions)' : tokens === 32768 ? ' · Maximum memory' : ' · Compact'}</option>)}</select></label>
        <label className="field"><span className="field-label">Response style</span><select value={settings.responseTemperature} onChange={(event) => setSettings((current) => ({ ...current, responseTemperature: Number(event.target.value) }))}>{TEMPERATURE_PRESETS.map((preset) => <option key={preset.value} value={preset.value}>{preset.label} · {preset.description}</option>)}</select></label>
      </div>
      <div className="gpt-model-status">
        <span className={embedOk ? 'ok' : ''}>{settings.embeddingModel} {embedOk ? 'installed' : 'not detected'}</span>
        {!isCloud ? <>
          <span className={chatOk ? 'ok' : ''}>{settings.chatModel || 'No chat model'} {chatOk ? 'installed' : 'not detected'}</span>
          <span className="ok">{setupHardwareMeta.short}</span>
        </> : <>
          <span className={geminiConfigured ? 'ok' : ''}>Cloud · {settings.cloudModel} {geminiConfigured ? '(key set)' : '(needs key)'}</span>
        </>}
        <span>{Number(settings.contextTokens) / 1024}K context window</span>
        <span>{TEMPERATURE_PRESETS.find((preset) => preset.value === settings.responseTemperature)?.label || settings.responseTemperature}</span>
        {!isCloud && loadedBytes ? <span>{(loadedBytes / (1024 ** 3)).toFixed(1)} GB currently loaded in Ollama</span> : null}
      </div>
      {benchmarks.length ? <details className="gpt-benchmark"><summary>Recent model benchmarks</summary>{benchmarks.map((run) => <pre key={run.id}>{JSON.stringify(run, null, 2)}</pre>)}</details> : null}
      <div className="toolbar"><button type="button" className="btn primary" disabled={!canSaveSetup} onClick={onSave}>{busy ? 'Checking…' : 'Save and verify setup'}</button></div>
    </div>
  </div>;
}

function SourceDrawer({ source, runtime, onClose }) {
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

export default function GptTool({ runtime = STANDALONE_RUNTIME }) {
  const { pathname } = useLocation();
  const [section, conversationId, detail, messageId, citationIndex] = toolSegments(pathname, runtime.homePath);
  const view = section === 'setup' ? 'setup' : 'chat';
  const setupUrl = toolUrl(runtime.homePath, ['setup']);
  const chatUrl = (id) => toolUrl(runtime.homePath, id ? ['chat', id] : ['chat']);
  const storageKey = `${runtime.storagePrefix || 'tools.gpt'}.settings`;
  const [settings, setSettings] = useState(() => {
    try { return mergeSettings(JSON.parse(localStorage.getItem(storageKey) || '{}')); } catch { return DEFAULT_SETTINGS; }
  });
  const [health, setHealth] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [conversation, setConversation] = useState(null);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState(null);
  const [streamingContent, setStreamingContent] = useState('');
  const [streamingConversationId, setStreamingConversationId] = useState(null);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [runtimeSaving, setRuntimeSaving] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState(null);
  const [failedTurnId, setFailedTurnId] = useState(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [expandedInfo, setExpandedInfo] = useState(null);
  const [pendingCloudPrompt, setPendingCloudPrompt] = useState(false);
  const [inlineGeminiKey, setInlineGeminiKey] = useState('');
  const [cloudUsage, setCloudUsage] = useState(null);
  const [discoveredCloudModels, setDiscoveredCloudModels] = useState([]);
  const abortRef = useRef(null);
  const transcriptRef = useRef(null);
  const composerRef = useRef(null);
  const composerWrapRef = useRef(null);

  const ready = Boolean(health?.ready);
  const messages = conversation?.messages || [];
  const installedModelsList = useMemo(() => {
    const reported = health?.installedChatModels || health?.chatModels;
    if (Array.isArray(reported)) return sortChatModelsByCapability(reported);
    return settings.chatModel ? [settings.chatModel] : [];
  }, [health?.installedChatModels, health?.chatModels, settings.chatModel]);
  const availableModels = useMemo(() => {
    const serverList = health?.chatModels || [];
    return sortChatModelsByCapability([...(settings.chatModel ? [settings.chatModel] : []), ...installedModelsList, ...serverList, ...CHAT_MODELS]);
  }, [health?.chatModels, installedModelsList, settings.chatModel]);
  const installedOptions = useMemo(
    () => availableModels.filter((model) => isModelInstalledTag(model, installedModelsList)),
    [availableModels, installedModelsList],
  );
  const uninstalledOptions = useMemo(
    () => availableModels.filter((model) => !isModelInstalledTag(model, installedModelsList)),
    [availableModels, installedModelsList],
  );
  const activeModelMeta = getModelMeta(settings.chatModel);
  const availableCloudModels = useMemo(
    () => buildCloudModelIds(discoveredCloudModels, health?.installedCloudModels, health?.cloudModels, settings.cloudModel ? [settings.cloudModel] : []),
    [discoveredCloudModels, health?.installedCloudModels, health?.cloudModels, settings.cloudModel],
  );
  const isCloudProvider = settings.provider === 'gemini';
  const activeEngineModel = isCloudProvider ? (settings.cloudModel || 'gemini-3-flash-preview') : (settings.chatModel || 'select model');
  const activeHardware = HARDWARE_OPTIONS.find((item) => item.value === settings.hardwarePreference) || HARDWARE_OPTIONS[0];
  const activeStyle = TEMPERATURE_PRESETS.find((preset) => preset.value === settings.responseTemperature) || TEMPERATURE_PRESETS[0];
  const computeMismatchTip = !isCloudProvider && settings.chatModel
    ? (activeModelMeta.recommendedCompute === 'cpu' && settings.hardwarePreference === 'gpu'
      ? `Tip: Tier ${activeModelMeta.tier} (${activeModelMeta.sizeLabel}) may exceed low-VRAM GPUs — try CPU + RAM or Auto if replies stall.`
      : activeModelMeta.recommendedCompute === 'gpu' && settings.hardwarePreference === 'cpu'
        ? `Tip: ${activeModelMeta.id} fits easily on GPU for faster replies.`
        : '')
    : '';
  const source = detail === 'sources' ? messages.find((message) => message.id === messageId)?.sources?.[Number(citationIndex)] : null;
  const latestAssistant = useMemo(() => [...(conversation?.messages || [])].reverse().find((message) => message.role === 'assistant'), [conversation]);

  async function refreshHealth() {
    const payload = await api(runtime, '/health'); setHealth(payload); return payload;
  }
  async function refreshCloudUsage() {
    const payload = await api(runtime, '/usage/cloud');
    if (payload?.usage) setCloudUsage(payload.usage);
    return payload?.usage || null;
  }
  async function refreshServerSettings() {
    const payload = await api(runtime, '/settings');
    if (payload?.cloudUsage) setCloudUsage(payload.cloudUsage);
    if (Array.isArray(payload?.installedCloudModels) && payload.installedCloudModels.length) {
      setDiscoveredCloudModels(payload.installedCloudModels);
    } else if (Array.isArray(payload?.cloudModels) && payload.cloudModels.length) {
      setDiscoveredCloudModels(payload.cloudModels);
    }
    setSettings((current) => {
      const merged = mergeSettings(payload.settings || {}, current);
      return {
        ...merged,
        geminiApiKey: '',
        clearGeminiApiKey: false,
        indexConnection: { ...merged.indexConnection, password: current.indexConnection.password || '', connectionString: current.indexConnection.connectionString || '' },
        chatConnection: { ...merged.chatConnection, password: current.chatConnection.password || '', connectionString: current.chatConnection.connectionString || '' },
      };
    });
    return payload;
  }
  async function refreshConversations(selectId) {
    const payload = await api(runtime, '/conversations'); setConversations(payload.conversations);
    if (selectId && selectId === toolSegments(window.location.pathname, runtime.homePath)[1]) {
      const { conversation: refreshed } = await api(runtime, `/conversations/${encodeURIComponent(selectId)}/messages`);
      if (selectId === toolSegments(window.location.pathname, runtime.homePath)[1]) setConversation(refreshed);
    }
    return payload.conversations;
  }

  useEffect(() => {
    Promise.all([refreshHealth(), refreshServerSettings()]).catch((reason) => setError(reason.message));
    return () => abortRef.current?.abort();
  }, []);
  useEffect(() => { if (ready) refreshConversations().catch((reason) => setError(reason.message)); }, [ready]);
  useEffect(() => {
    if (!ready || view !== 'chat') return;
    if (!conversationId) {
      if (conversations[0]) navigateTo(chatUrl(conversations[0].id), { replace: true });
      else setConversation(null);
      return;
    }
    if (conversationId === conversation?.id) return;
    let active = true;
    setConversation(null);
    setError('');
    api(runtime, `/conversations/${encodeURIComponent(conversationId)}/messages`)
      .then((payload) => { if (active) setConversation(payload.conversation); })
      .catch((reason) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [ready, view, conversationId, conversations]);
  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTo({ top: transcript.scrollHeight, behavior: streamingContent ? 'auto' : 'smooth' });
  }, [conversation?.messages, status, streamingContent]);
  useEffect(() => {
    if (!busy) { setElapsed(0); return undefined; }
    const startedAt = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.round((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(170, Math.max(44, el.scrollHeight))}px`;
  }, [input]);
  useEffect(() => {
    if (!optionsOpen) return undefined;
    const onPointerDown = (event) => {
      if (composerWrapRef.current && !composerWrapRef.current.contains(event.target)) {
        setOptionsOpen(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOptionsOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [optionsOpen]);

  async function saveSettings() {
    setBusy(true); setError('');
    try {
      const saved = await api(runtime, '/settings', { method: 'PUT', body: JSON.stringify(settings) });
      const resolved = saved?.settings ? mergeSettings({ ...saved.settings, geminiApiKey: '', clearGeminiApiKey: false }, settings) : settings;
      setSettings(resolved);
      localStorage.setItem(storageKey, JSON.stringify(stripSecrets(resolved)));
      const next = await refreshHealth();
      if (next.ready) { setPendingCloudPrompt(false); navigateTo(chatUrl(conversation?.id)); await refreshConversations(); }
      else setError('Connections were saved, but one or more dependencies are not ready. Review the status cards above.');
    } catch (reason) { setError(reason.message); } finally { setBusy(false); }
  }

  async function updateRuntimePreference(patch) {
    if (busy || runtimeSaving) return;
    const previous = settings;
    const next = mergeSettings(patch, settings);
    setSettings(next); setRuntimeSaving(true); setError('');
    try {
      const saved = await api(runtime, '/settings', { method: 'PUT', body: JSON.stringify(patch) });
      const resolved = saved?.settings ? mergeSettings({ ...saved.settings, geminiApiKey: '', clearGeminiApiKey: false }, next) : next;
      setSettings(resolved);
      localStorage.setItem(storageKey, JSON.stringify(stripSecrets(resolved)));
      setPendingCloudPrompt(false);
      setInlineGeminiKey('');
      void refreshHealth().catch(() => undefined);
    } catch (reason) {
      setSettings(previous); setError(`Could not save the setting: ${reason.message}`);
    } finally { setRuntimeSaving(false); }
  }

  function handleProviderSelect(nextProvider) {
    if (nextProvider === 'gemini' && !settings.hasGeminiApiKey) {
      setPendingCloudPrompt(true);
      setExpandedInfo(null);
      return;
    }
    setPendingCloudPrompt(false);
    void updateRuntimePreference({
      provider: nextProvider,
      ...(nextProvider === 'gemini' ? { cloudModel: settings.cloudModel || 'gemini-3-flash-preview' } : {}),
    });
  }

  async function newConversation() {
    const payload = await api(runtime, '/conversations', { method: 'POST', body: JSON.stringify({ title: 'New conversation' }) });
    navigateTo(chatUrl(payload.conversation.id));
    setSidebarOpen(false);
    await refreshConversations();
  }

  async function renameConversation(item) {
    const title = window.prompt('Rename conversation', item.title);
    if (!title?.trim()) return;
    await api(runtime, `/conversations/${item.id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    await refreshConversations(item.id);
  }

  async function deleteConversation(item) {
    if (!window.confirm(`Delete “${item.title}” and its local chat history?`)) return;
    await api(runtime, `/conversations/${item.id}`, { method: 'DELETE' });
    const remaining = await refreshConversations();
    if (conversationId === item.id) navigateTo(chatUrl(remaining[0]?.id), { replace: true });
  }

  async function sendMessage(forcedQuestion = null, regenerateTurnId = null) {
    const question = String(forcedQuestion ?? input).trim();
    if ((!question && !regenerateTurnId) || busy) return;
    setBusy(true); setError(''); setStreamingContent(''); setStatus({ stage: 'starting', message: 'Preparing Datta Swami GPT' }); setActiveTurnId(null); setFailedTurnId(null);
    const controller = new AbortController(); abortRef.current = controller;
    let latestTurnId = null;
    try {
      let activeConversation = conversation;
      if (!activeConversation) {
        const created = await api(runtime, '/conversations', { method: 'POST', body: JSON.stringify({ title: question }) });
        activeConversation = { ...created.conversation, messages: [] }; setConversation(activeConversation);
        navigateTo(chatUrl(activeConversation.id));
      }
      setStreamingConversationId(activeConversation.id);
      if (!regenerateTurnId) {
        setConversation((current) => ({ ...activeConversation, ...(current || {}), messages: [...(current?.messages || []), { id: `local-${Date.now()}`, role: 'user', content: question, sources: [] }] }));
        setInput('');
      }
      const path = regenerateTurnId ? `/turns/${regenerateTurnId}/regenerate` : `/conversations/${activeConversation.id}/messages`;
      await streamApi(runtime, path, regenerateTurnId ? {} : { content: question }, { signal: controller.signal, onEvent: (event) => {
        if (event.turnId) { latestTurnId = event.turnId; setActiveTurnId(event.turnId); }
        if (event.type === 'status') setStatus({ stage: event.stage, message: event.message });
        if (event.type === 'reset') setStreamingContent('');
        if (event.type === 'delta') {
          setStreamingContent(String(event.content || ''));
        }
        if (event.type === 'answer') {
          setStreamingContent('');
          setConversation((current) => current?.id === activeConversation.id
            ? { ...current, messages: [...(current.messages || []), event.message] } : current);
        }
        if (event.type === 'error') throw new Error(event.error);
      } });
      setStatus(null); setStreamingContent(''); setActiveTurnId(null); setStreamingConversationId(null);
      await refreshConversations(activeConversation.id);
    } catch (reason) {
      if (reason.name !== 'AbortError') {
        setError(reason.message);
        if (latestTurnId) setFailedTurnId(latestTurnId);
      }
      setStatus(null); setStreamingContent(''); setActiveTurnId(null); setStreamingConversationId(null);
    } finally {
      setBusy(false); abortRef.current = null;
      if (isCloudProvider) void refreshCloudUsage().catch(() => undefined);
    }
  }

  async function stop() {
    abortRef.current?.abort();
    if (activeTurnId) await api(runtime, `/turns/${activeTurnId}/cancel`, { method: 'POST', body: '{}' }).catch(() => undefined);
  }

  const standaloneClass = runtime.apiBasePath === '/api' ? ' standalone' : '';
  if (view === 'setup' || !ready) return <div className={`gpt-tool${standaloneClass}`}><div className="gpt-tool-nav"><button type="button" className="btn" onClick={() => navigateTo(chatUrl(conversation?.id))} disabled={!ready}>Chat</button><a href={setupUrl} className="btn primary" onClick={(event) => followLink(event, setupUrl)}>Setup</a></div><Setup runtime={runtime} settings={settings} setSettings={setSettings} health={health} busy={busy} error={error} onSave={saveSettings} onRefreshHealth={refreshHealth} /></div>;

  return <div className={`gpt-tool${standaloneClass} chat-mode`}>
    <div className="gpt-shell">
      <aside className={`gpt-sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="gpt-sidebar-head"><button type="button" className="gpt-new-chat" onClick={newConversation}>＋ New chat</button></div>
        <div className="gpt-conversation-list">{conversations.map((item) => <div key={item.id} className={`gpt-conversation ${conversation?.id === item.id ? 'active' : ''}`}>
          <a href={chatUrl(item.id)} className="gpt-conversation-open" onClick={(event) => { followLink(event, chatUrl(item.id)); setSidebarOpen(false); }}><span>{item.title}</span><small>{item.messageCount || 0} messages</small></a>
          <div className="gpt-conversation-actions"><button type="button" aria-label={`Rename ${item.title}`} title="Rename conversation" onClick={() => renameConversation(item)}>✎</button><button type="button" aria-label={`Delete ${item.title}`} title="Delete conversation" onClick={() => deleteConversation(item)}>×</button></div>
        </div>)}</div>
        <a href={setupUrl} className="gpt-settings-link" onClick={(event) => followLink(event, setupUrl)}>⚙ Setup &amp; models</a>
      </aside>
      {sidebarOpen ? <button type="button" className="gpt-mobile-scrim" aria-label="Close chats" onClick={() => setSidebarOpen(false)} /> : null}
      <main className="gpt-chat">
        <header className="gpt-chat-head"><button type="button" className="gpt-mobile-menu" onClick={() => setSidebarOpen(true)} aria-label="Open chats">☰</button><div className="gpt-chat-title"><span className="gpt-eyebrow">Datta Swami GPT · {isCloudProvider ? 'Cloud Gemini + Local Brain' : 'Self-Hosted'}</span><h2>{conversation?.title || 'New conversation'}</h2></div><div className="gpt-chat-head-actions"><button type="button" className="gpt-export-chat" disabled={!messages.length || busy} onClick={() => exportConversationPdf({ title: conversation?.title, messages })}>Export chat PDF</button><span className={`gpt-accuracy ${isCloudProvider ? 'cloud' : ''}`}>{isCloudProvider ? `Cloud · ${activeEngineModel}` : `Grounded · ${activeEngineModel}`}</span></div></header>
        <div className="gpt-transcript" ref={transcriptRef}>
          {!conversation?.messages?.length ? <div className="gpt-welcome"><div className="gpt-welcome-mark">DS</div><h2>Ask Datta Swami GPT</h2><p>Hold natural multi-turn discussions grounded in Shri Datta Swami&apos;s discourses, Q&amp;A, and scriptures — powered by PostgreSQL vector search with {isCloudProvider ? 'Google Gemini Cloud' : 'local Ollama'}.</p><div className="gpt-suggestions">{['Who is Shri Datta Swami and what is His core philosophy?', 'Compare Pravritti and Nivritti with practical life examples', 'Why do good people suffer and does astrology cancel karma?'].map((text) => <button type="button" key={text} onClick={() => setInput(text)}>{text}</button>)}</div></div> : null}
          {messages.map((message, messageIndex) => <Message key={message.id} message={message} question={message.role === 'assistant' ? questionForMessage(messages, messageIndex) : ''} onSource={(citation) => navigateTo(toolUrl(runtime.homePath, ['chat', conversation.id, 'sources', message.id, message.sources.indexOf(citation)]))} onRegenerate={(turnId) => sendMessage('', turnId)} isLatestAssistant={message.id === latestAssistant?.id} busy={busy} />)}
          {busy && streamingConversationId === conversation?.id && streamingContent ? <article className="gpt-message assistant"><div className="gpt-avatar" aria-hidden="true">DS</div><div className="gpt-message-body"><div className="gpt-message-label">Datta Swami GPT</div><div className="gpt-message-content"><MarkdownContent content={streamingContent} sources={[]} onSource={() => {}} streaming /></div></div></article> : null}
          {busy && streamingConversationId === conversation?.id && !streamingContent ? <div className="gpt-research-status"><span className="gpt-pulse" /><div><strong>{status?.message || (isCloudProvider ? 'Drafting with Gemini Cloud' : 'Working locally')}</strong><small>{researchStatusDetail(status?.stage, elapsed)}</small></div></div> : null}
          {error ? <div className="alert error gpt-chat-error"><span>{error}</span>{!busy && conversation?.id && messages.some((m) => m.role === 'user') ? <button type="button" className="btn" onClick={() => { setError(''); if (failedTurnId) { void sendMessage('', failedTurnId); } else { const last = [...messages].reverse().find((m) => m.role === 'user'); if (last?.content) void sendMessage(last.content); } }}>Retry</button> : null}</div> : null}
        </div>
        <div className="gpt-composer-wrap" ref={composerWrapRef}><div className="gpt-composer-anchor">
          {optionsOpen ? <div className="gpt-options-popover" role="dialog" aria-label="Chat runtime options">
            <div className="gpt-popover-head">
              <div><strong>Chat Options</strong><small>{runtimeSaving ? 'Applying…' : 'Click ⓘ on any option to learn more'}</small></div>
              <button type="button" className="gpt-popover-close" onClick={() => setOptionsOpen(false)} aria-label="Close options">×</button>
            </div>

            <div className="gpt-opt-group">
              <div className="gpt-opt-row">
                <span className="gpt-opt-label">Provider<OptionInfoButton topic="provider" label="Provider info" title="Compare Local Ollama vs Cloud Gemini API" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
                <div className="gpt-seg-group" role="group" aria-label="Chat provider">{PROVIDER_OPTIONS.map((opt) => {
                  const selected = pendingCloudPrompt ? opt.value === 'gemini' : settings.provider === opt.value;
                  return <button key={opt.value} type="button" disabled={busy || runtimeSaving} aria-pressed={selected} className={`gpt-seg-btn ${selected ? 'active' : ''}`} onClick={() => handleProviderSelect(opt.value)}>{opt.short}</button>;
                })}</div>
              </div>
              {pendingCloudPrompt && !settings.hasGeminiApiKey ? <div className="gpt-inline-key-box">
                <small>Paste one Google AI Studio key (Free Tier or Tier 1) to enable Cloud mode. Your PostgreSQL + <code>bge-m3</code> vector brain stays local.</small>
                <div className="gpt-inline-key-row">
                  <input type="password" autoComplete="new-password" aria-label="Google AI Studio API key" placeholder="AIza..." value={inlineGeminiKey} onChange={(event) => setInlineGeminiKey(event.target.value)} />
                  <button type="button" className="btn primary" disabled={busy || runtimeSaving || !inlineGeminiKey.trim()} onClick={() => updateRuntimePreference({ provider: 'gemini', cloudModel: settings.cloudModel || 'gemini-3-flash-preview', geminiApiKey: inlineGeminiKey.trim(), clearGeminiApiKey: false })}>Save &amp; Switch</button>
                </div>
                <div className="gpt-key-actions">
                  <a href={setupUrl} onClick={(event) => { setOptionsOpen(false); followLink(event, setupUrl); }}>Open Setup →</a>
                  <button type="button" className="btn" onClick={() => { setPendingCloudPrompt(false); setInlineGeminiKey(''); }}>Cancel</button>
                </div>
              </div> : null}
              {expandedInfo === 'provider' ? <div className="gpt-info-drawer">
                {PROVIDER_OPTIONS.map((opt) => (
                  <div key={opt.value} className={`gpt-info-item ${settings.provider === opt.value ? 'current' : ''}`}>
                    <strong>{opt.label} · {opt.badge}</strong>
                    <small>{opt.hint}</small>
                  </div>
                ))}
                {settings.hasGeminiApiKey ? <div className="gpt-info-item"><small>Gemini API key is saved on the server. Use <a href={setupUrl} onClick={(event) => { setOptionsOpen(false); followLink(event, setupUrl); }}>Setup</a> to replace or clear it.</small></div> : null}
              </div> : null}
            </div>

            {!isCloudProvider ? <>
              <div className="gpt-opt-group">
                <div className="gpt-opt-row">
                  <span className="gpt-opt-label">Model<OptionInfoButton topic="model" label="Model info" title="Compare speed, depth & size across local models" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
                  <select className="gpt-opt-select" aria-label="Chat model" value={settings.chatModel} disabled={busy || runtimeSaving} onChange={(event) => updateRuntimePreference({ chatModel: event.target.value })}>
                    {installedOptions.length ? <optgroup label="Installed & Ready (Fastest → Deepest)">{installedOptions.map((model) => <option key={model} value={model}>{formatModelOptionLabel(model, true)}</option>)}</optgroup> : null}
                    {uninstalledOptions.length ? <optgroup label="Not Downloaded Yet (Install in Setup)">{uninstalledOptions.map((model) => <option key={model} value={model} disabled={model !== settings.chatModel}>{formatModelOptionLabel(model, false)}</option>)}</optgroup> : null}
                  </select>
                </div>
                {expandedInfo === 'model' ? <div className="gpt-info-drawer">{availableModels.map((model) => {
                  const meta = getModelMeta(model);
                  const installed = isModelInstalledTag(model, installedModelsList);
                  return <div key={model} className={`gpt-info-item ${settings.chatModel === model ? 'current' : ''}`}>
                    <strong>{meta.shortLabel} [{model}] · {meta.sizeLabel} {installed ? '· ✓ Ready' : '· Not installed'}</strong>
                    <small>{meta.useCase} — {meta.tradeoff}</small>
                  </div>;
                })}</div> : null}
              </div>

              <div className="gpt-opt-group">
                <div className="gpt-opt-row">
                  <span className="gpt-opt-label">Compute<OptionInfoButton topic="compute" label="Compute info" title="When to use Auto, GPU, or CPU" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
                  <div className="gpt-seg-group" role="group" aria-label="Compute hardware">{HARDWARE_OPTIONS.map((opt) => (
                    <button key={opt.value} type="button" disabled={busy || runtimeSaving} aria-pressed={settings.hardwarePreference === opt.value} className={`gpt-seg-btn ${settings.hardwarePreference === opt.value ? 'active' : ''}`} onClick={() => updateRuntimePreference({ hardwarePreference: opt.value })}>{opt.value === 'auto' ? 'Auto' : opt.value === 'gpu' ? 'GPU' : 'CPU'}</button>
                  ))}</div>
                </div>
                {computeMismatchTip ? <div className="gpt-opt-warn">{computeMismatchTip}</div> : null}
                {expandedInfo === 'compute' ? <div className="gpt-info-drawer">{HARDWARE_OPTIONS.map((opt) => (
                  <div key={opt.value} className={`gpt-info-item ${settings.hardwarePreference === opt.value ? 'current' : ''}`}><strong>{opt.label}</strong><small>{opt.hint}</small></div>
                ))}</div> : null}
              </div>
            </> : <div className="gpt-opt-group">
              <div className="gpt-opt-row">
                <span className="gpt-opt-label">Gemini<OptionInfoButton topic="cloudModel" label="Gemini model info" title="Compare Free Tier RPD/RPM vs Tier 1 models" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
                <select className="gpt-opt-select" aria-label="Gemini cloud model" value={settings.cloudModel} disabled={busy || runtimeSaving} onChange={(event) => updateRuntimePreference({ cloudModel: event.target.value })}>
                  {renderCloudSelectGroups(availableCloudModels)}
                </select>
              </div>
              {expandedInfo === 'cloudModel' ? <div className="gpt-info-drawer">{availableCloudModels.map((modelId) => {
                const meta = getCloudModelMeta(modelId);
                return <div key={modelId} className={`gpt-info-item ${settings.cloudModel === modelId ? 'current' : ''}`}>
                  <strong>{modelId} · {meta.tierRequirement} · {meta.sizeLabel}</strong>
                  <small>{meta.useCase} — {meta.tradeoff}</small>
                </div>;
              })}</div> : null}
            </div>}

            <div className="gpt-opt-group">
              <div className="gpt-opt-row">
                <span className="gpt-opt-label">Context<OptionInfoButton topic="context" label="Context info" title="What 8K–32K memory means" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
                <div className="gpt-seg-group" role="group" aria-label="Context budget">{CONTEXT_OPTIONS.map((tokens) => (
                  <button key={tokens} type="button" disabled={busy || runtimeSaving} aria-pressed={Number(settings.contextTokens) === tokens} className={`gpt-seg-btn ${Number(settings.contextTokens) === tokens ? 'active' : ''}`} onClick={() => updateRuntimePreference({ contextTokens: tokens })}>{tokens / 1024}K</button>
                ))}</div>
              </div>
              {expandedInfo === 'context' ? <div className="gpt-info-drawer">
                <div className={`gpt-info-item ${Number(settings.contextTokens) === 8192 ? 'current' : ''}`}><strong>8K · Fast</strong><small>Fits quick questions and answers cleanly in less GPU memory for faster replies.</small></div>
                <div className={`gpt-info-item ${Number(settings.contextTokens) === 12288 ? 'current' : ''}`}><strong>12K · Medium</strong><small>Good balance for multi-turn follow-ups with moderate RAM footprint.</small></div>
                <div className={`gpt-info-item ${Number(settings.contextTokens) === 16384 ? 'current' : ''}`}><strong>16K · Balanced (Recommended)</strong><small>Holds 8 full corpus passages plus multi-turn conversation history cleanly.</small></div>
                <div className={`gpt-info-item ${Number(settings.contextTokens) === 32768 ? 'current' : ''}`}><strong>32K · Max Memory</strong><small>Longest conversation memory and up to 10 corpus sources (uses more RAM/CPU).</small></div>
              </div> : null}
            </div>

            <div className="gpt-opt-group">
              <div className="gpt-opt-row">
                <span className="gpt-opt-label">Style<OptionInfoButton topic="style" label="Style info" title="Compare Balanced synthesis vs Exact quotes" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
                <div className="gpt-seg-group" role="group" aria-label="Response style">{TEMPERATURE_PRESETS.map((preset) => (
                  <button key={preset.value} type="button" disabled={busy || runtimeSaving} aria-pressed={Number(settings.responseTemperature) === preset.value} className={`gpt-seg-btn ${Number(settings.responseTemperature) === preset.value ? 'active' : ''}`} onClick={() => updateRuntimePreference({ responseTemperature: preset.value })}>{preset.label.split(' · ')[0]}</button>
                ))}</div>
              </div>
              {expandedInfo === 'style' ? <div className="gpt-info-drawer">{TEMPERATURE_PRESETS.map((preset) => (
                <div key={preset.value} className={`gpt-info-item ${Number(settings.responseTemperature) === preset.value ? 'current' : ''}`}><strong>{preset.label}</strong><small>{preset.description}</small></div>
              ))}</div> : null}
            </div>

            {(isCloudProvider || (cloudUsage?.totalRequests || 0) > 0 || (cloudUsage?.totalRateLimited || 0) > 0) ? (() => {
              const byModel = cloudUsage?.byModel || [];
              const activeRow = byModel.find((item) => item.model === settings.cloudModel);
              const activeCloudMeta = getCloudModelMeta(settings.cloudModel);
              const activeCap = activeCloudMeta?.freeRpd;
              const totTok = Number(cloudUsage?.totalTokens) || 0;
              const tokStr = totTok >= 1e6 ? `${(totTok / 1e6).toFixed(2)}M` : totTok >= 1e3 ? `${(totTok / 1e3).toFixed(1)}K` : String(totTok);
              let resetLabel = 'Midnight PT';
              if (cloudUsage?.nextResetIso) {
                try { resetLabel = new Date(cloudUsage.nextResetIso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch {}
              }
              return <div className="gpt-opt-group gpt-usage-group">
                <div className="gpt-opt-row">
                  <span className="gpt-opt-label">Today<OptionInfoButton topic="cloudUsage" label="Today's Cloud usage info" title="App requests & Free Tier RPD limits (since Midnight PT)" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
                  <div className="gpt-usage-summary">
                    <span><strong>{activeRow?.requests || 0}{activeCap ? ` / ${activeCap}` : ''}</strong> RPD on {settings.cloudModel}</span>
                    <span className="gpt-usage-sep">·</span>
                    <span>{cloudUsage?.totalRequests || 0} app total · {tokStr} tok</span>
                  </div>
                </div>
                <div className="gpt-usage-sub">
                  <span>Resets {resetLabel} (Midnight PT){activeCloudMeta?.freeRpm ? ` · ${activeCloudMeta.freeRpm} RPM` : ''}{cloudUsage?.estimatedCostUsd ? ` · Paid eq. ~$${Number(cloudUsage.estimatedCostUsd).toFixed(4)}` : ''}</span>
                  {cloudUsage?.totalRateLimited ? <span className="gpt-usage-warn">{cloudUsage.totalRateLimited}× 429</span> : null}
                </div>
                {expandedInfo === 'cloudUsage' ? <div className="gpt-info-drawer">
                  {byModel.length ? byModel.map((row) => {
                    const rowMeta = getCloudModelMeta(row.model);
                    const capText = rowMeta?.freeRpd != null ? ` / ${rowMeta.freeRpd} Free RPD` : '';
                    return <div key={row.model} className={`gpt-info-item ${settings.cloudModel === row.model ? 'current' : ''}`}>
                      <strong>{row.model} · {row.requests}{capText}{row.rateLimited ? ` (${row.rateLimited}× 429)` : ''}</strong>
                      <small>{(row.promptTokens || 0).toLocaleString()} in / {(row.outputTokens || 0).toLocaleString()} out tokens · Est. paid eq. ${Number(row.estimatedCostUsd || 0).toFixed(5)}</small>
                    </div>;
                  }) : <div className="gpt-info-item"><small>No Cloud Gemini requests sent yet from Datta Swami GPT in today&apos;s window.</small></div>}
                  <div className="gpt-info-item">
                    <small>Shows requests &amp; tokens sent <strong>from Datta Swami GPT</strong> since Midnight PT ({resetLabel} local). Google AI Studio also counts external tests on the same project — view your exact 28-day bars on <a href="https://aistudio.google.com/rate-limit" target="_blank" rel="noreferrer">AI Studio Rate Limits ↗</a>.</small>
                  </div>
                </div> : null}
              </div>;
            })() : null}
          </div> : null}

          <div className="gpt-composer">
            <textarea ref={composerRef} rows="1" value={input} disabled={busy} placeholder="Message Datta Swami GPT… (follow-ups & discussions supported)" onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendMessage(); } }} />
            <div className="gpt-composer-actions">
              <button type="button" className={`gpt-options-trigger ${optionsOpen ? 'active' : ''}`} aria-expanded={optionsOpen} title="Provider, Model, Context memory & Response style" onClick={() => { const next = !optionsOpen; setOptionsOpen(next); if (next) void refreshCloudUsage().catch(() => undefined); }}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" /><circle cx="5.5" cy="4.5" r="1.4" fill="currentColor" /><circle cx="10.5" cy="8" r="1.4" fill="currentColor" /><circle cx="6.5" cy="11.5" r="1.4" fill="currentColor" /></svg>
                <span>Options</span>
                <span className="gpt-options-summary">· {isCloudProvider ? 'Cloud' : 'Local'} · {activeEngineModel}{!isCloudProvider ? ` · ${activeHardware.value.toUpperCase()}` : ''} · {settings.contextTokens / 1024}K · {activeStyle.label.split(' · ')[0]}</span>
                {computeMismatchTip ? <span className="gpt-options-warn-dot" title={computeMismatchTip} /> : null}
                <span className="gpt-options-caret">{optionsOpen ? '▴' : '▾'}</span>
              </button>
              <div className="gpt-composer-right">
                {runtimeSaving ? <span className="gpt-saving-badge">Applying…</span> : null}
                {busy ? <button type="button" className="gpt-send stop" onClick={stop} aria-label="Stop">■</button> : <button type="button" className="gpt-send" disabled={!input.trim()} onClick={() => sendMessage()} aria-label="Send">↑</button>}
              </div>
            </div>
          </div>
          <div className="gpt-composer-note">{isCloudProvider ? `Cloud Gemini (${activeEngineModel}) · Local ${health?.checks?.corpus?.details?.contract?.embeddingModel || settings.embeddingModel} vector brain` : `Self-Hosted Ollama · ${health?.checks?.corpus?.details?.contract?.embeddingModel || settings.embeddingModel} vector brain`}</div>
        </div></div>
      </main>
      <SourceDrawer source={source} runtime={runtime} onClose={() => navigateTo(chatUrl(conversationId), { replace: true })} />
    </div>
  </div>;
}
