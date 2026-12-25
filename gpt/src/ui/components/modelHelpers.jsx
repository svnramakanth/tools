import React from 'react';
import { CLOUD_MODEL_CATALOG, getCloudModelMeta, getModelMeta } from '../settings.mjs';

export function isModelInstalledTag(model, installedList = []) {
  const clean = String(model || '').trim().toLowerCase();
  if (!clean) return false;
  const base = clean.replace(/:latest$/u, '');
  return (installedList || []).some((entry) => {
    const tag = String(entry || '').trim().toLowerCase();
    return tag === clean || tag === `${clean}:latest` || tag.replace(/:latest$/u, '') === base;
  });
}

export function formatModelOptionLabel(model, installed = true) {
  const meta = getModelMeta(model);
  const tagNote = installed ? '' : ' [Install in Setup]';
  const shortDesc = meta.shortLabel.replace(/^Tier \d+\s*·\s*/u, '');
  return `T${meta.tier} · ${model} · ${shortDesc} (${meta.sizeLabel}) — ${meta.useCase}${tagNote}`;
}

export function OptionInfoButton({ topic, label, title, expandedInfo, onToggle }) {
  return <button type="button" className={`gpt-info-btn ${expandedInfo === topic ? 'active' : ''}`} aria-label={label} title={title} onClick={() => onToggle((cur) => (cur === topic ? null : topic))}>
    <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="4.2" r="1.2" /><rect x="7" y="7" width="2" height="6" rx="1" /></svg>
  </button>;
}

export function researchStatusDetail(stage, elapsed) {
  const detail = {
    starting: 'Preparing Datta Swami GPT',
    understanding: 'Resolving follow-up context & intent',
    searching: 'Searching Shri Datta Swami corpus (hybrid vector + lexical)',
    reading: 'Loading complete Swami teachings',
    extracting: 'Selecting exact word-for-word corpus quotes',
    verifying: 'Verifying citations against Shri Datta Swami corpus',
    drafting: 'Streaming grounded response',
    answering: 'Replying directly',
  }[stage] || 'Working locally with Ollama & PostgreSQL';
  return `${detail} · ${elapsed}s elapsed`;
}

export function buildCloudModelIds(...lists) {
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

export function renderCloudSelectGroups(modelIds) {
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
