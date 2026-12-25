import React from 'react';
import { followLink } from '../../../../src/ui/navigation.mjs';
import {
  CONTEXT_OPTIONS,
  HARDWARE_OPTIONS,
  PROVIDER_OPTIONS,
  TEMPERATURE_PRESETS,
  getCloudModelMeta,
  getModelMeta,
} from '../settings.mjs';
import {
  OptionInfoButton,
  formatModelOptionLabel,
  isModelInstalledTag,
  renderCloudSelectGroups,
} from './modelHelpers.jsx';

export function OptionsPopover({
  settings,
  isCloudProvider,
  busy,
  runtimeSaving,
  expandedInfo,
  setExpandedInfo,
  pendingCloudPrompt,
  setPendingCloudPrompt,
  inlineGeminiKey,
  setInlineGeminiKey,
  availableModels,
  installedModelsList,
  installedOptions,
  uninstalledOptions,
  availableCloudModels,
  computeMismatchTip,
  cloudUsage,
  setupUrl,
  onClose,
  onProviderSelect,
  onUpdatePreference,
}) {
  return <div className="gpt-options-popover" role="dialog" aria-label="Chat runtime options">
    <div className="gpt-popover-head">
      <div><strong>Chat Options</strong><small>{runtimeSaving ? 'Applying…' : 'Click ⓘ on any option to learn more'}</small></div>
      <button type="button" className="gpt-popover-close" onClick={onClose} aria-label="Close options">×</button>
    </div>

    <div className="gpt-opt-group">
      <div className="gpt-opt-row">
        <span className="gpt-opt-label">Provider<OptionInfoButton topic="provider" label="Provider info" title="Compare Local Ollama vs Cloud Gemini API" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
        <div className="gpt-seg-group" role="group" aria-label="Chat provider">{PROVIDER_OPTIONS.map((opt) => {
          const selected = pendingCloudPrompt ? opt.value === 'gemini' : settings.provider === opt.value;
          return <button key={opt.value} type="button" disabled={busy || runtimeSaving} aria-pressed={selected} className={`gpt-seg-btn ${selected ? 'active' : ''}`} onClick={() => onProviderSelect(opt.value)}>{opt.short}</button>;
        })}</div>
      </div>
      {pendingCloudPrompt && !settings.hasGeminiApiKey ? <div className="gpt-inline-key-box">
        <small>Paste one Google AI Studio key (Free Tier or Tier 1) to enable Cloud mode. Your PostgreSQL + <code>bge-m3</code> vector brain stays local.</small>
        <div className="gpt-inline-key-row">
          <input type="password" autoComplete="new-password" aria-label="Google AI Studio API key" placeholder="AIza..." value={inlineGeminiKey} onChange={(event) => setInlineGeminiKey(event.target.value)} />
          <button type="button" className="btn primary" disabled={busy || runtimeSaving || !inlineGeminiKey.trim()} onClick={() => onUpdatePreference({ provider: 'gemini', cloudModel: settings.cloudModel || 'gemini-3-flash-preview', geminiApiKey: inlineGeminiKey.trim(), clearGeminiApiKey: false })}>Save &amp; Switch</button>
        </div>
        <div className="gpt-key-actions">
          <a href={setupUrl} onClick={(event) => { onClose(); followLink(event, setupUrl); }}>Open Setup →</a>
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
        {settings.hasGeminiApiKey ? <div className="gpt-info-item"><small>Gemini API key is saved on the server. Use <a href={setupUrl} onClick={(event) => { onClose(); followLink(event, setupUrl); }}>Setup</a> to replace or clear it.</small></div> : null}
      </div> : null}
    </div>

    {!isCloudProvider ? <>
      <div className="gpt-opt-group">
        <div className="gpt-opt-row">
          <span className="gpt-opt-label">Model<OptionInfoButton topic="model" label="Model info" title="Compare speed, depth & size across local models" expandedInfo={expandedInfo} onToggle={setExpandedInfo} /></span>
          <select className="gpt-opt-select" aria-label="Chat model" value={settings.chatModel} disabled={busy || runtimeSaving} onChange={(event) => onUpdatePreference({ chatModel: event.target.value })}>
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
            <button key={opt.value} type="button" disabled={busy || runtimeSaving} aria-pressed={settings.hardwarePreference === opt.value} className={`gpt-seg-btn ${settings.hardwarePreference === opt.value ? 'active' : ''}`} onClick={() => onUpdatePreference({ hardwarePreference: opt.value })}>{opt.value === 'auto' ? 'Auto' : opt.value === 'gpu' ? 'GPU' : 'CPU'}</button>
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
        <select className="gpt-opt-select" aria-label="Gemini cloud model" value={settings.cloudModel} disabled={busy || runtimeSaving} onChange={(event) => onUpdatePreference({ cloudModel: event.target.value })}>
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
          <button key={tokens} type="button" disabled={busy || runtimeSaving} aria-pressed={Number(settings.contextTokens) === tokens} className={`gpt-seg-btn ${Number(settings.contextTokens) === tokens ? 'active' : ''}`} onClick={() => onUpdatePreference({ contextTokens: tokens })}>{tokens / 1024}K</button>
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
          <button key={preset.value} type="button" disabled={busy || runtimeSaving} aria-pressed={Number(settings.responseTemperature) === preset.value} className={`gpt-seg-btn ${Number(settings.responseTemperature) === preset.value ? 'active' : ''}`} onClick={() => onUpdatePreference({ responseTemperature: preset.value })}>{preset.label.split(' · ')[0]}</button>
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
  </div>;
}
