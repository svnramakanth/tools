import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, streamApi } from '../api.js';
import {
  CHAT_MODELS,
  CONTEXT_OPTIONS,
  HARDWARE_OPTIONS,
  INDEX_PRESETS,
  PROVIDER_OPTIONS,
  TEMPERATURE_PRESETS,
  getCloudModelMeta,
  getModelMeta,
  sortChatModelsByCapability,
} from '../settings.mjs';
import {
  buildCloudModelIds,
  formatModelOptionLabel,
  isModelInstalledTag,
  renderCloudSelectGroups,
} from './modelHelpers.jsx';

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

export function SetupView({ runtime, settings, setSettings, health, busy, error, onSave, onRefreshHealth }) {
  const [setupStatus, setSetupStatus] = useState(null);
  const [adminConnection, setAdminConnection] = useState({ connectionString: '', host: '127.0.0.1', port: 5433, user: 'postgres', password: '', database: 'postgres', sslMode: 'disable' });
  const [databaseBusy, setDatabaseBusy] = useState(false);
  const [databaseProvisioned, setDatabaseProvisioned] = useState(false);
  const [confirmProvision, setConfirmProvision] = useState(false);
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
      indexConnection: { ...current.indexConnection, host: '127.0.0.1', port: preset.port, database: preset.database, user: preset.user },
      chatConnection: { ...current.chatConnection, host: '127.0.0.1', port: preset.port },
    }));
    setAdminConnection((current) => ({ ...current, host: '127.0.0.1', port: preset.port, user: preset.user || current.user }));
    setSetupMessage(`Loaded preset: ${preset.label}. Click "Save and verify setup" below.`);
  }

  async function provisionDatabase() {
    setConfirmProvision(false);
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
          {confirmProvision ? <div className="toolbar">
            <button type="button" className="btn primary" disabled={databaseBusy} onClick={() => void provisionDatabase()}>Confirm provisioning</button>
            <button type="button" className="btn" onClick={() => setConfirmProvision(false)}>Cancel</button>
          </div> : <button type="button" className="btn primary" disabled={databaseBusy || !adminConnection.user} onClick={() => setConfirmProvision(true)}>{databaseBusy ? 'Provisioning…' : 'Create / verify GPT roles'}</button>}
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
          <SetupStatus ready={health?.ready} label={health?.ready ? 'Datta Swami GPT is ready' : 'Finish steps 1–3 above'} detail="Standalone UI :5178 · API :8794" />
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
