import React, { useEffect, useMemo, useRef, useState } from 'react';
import { followLink, navigateTo, toolSegments, toolUrl, useLocation } from '../../../src/ui/navigation.mjs';
import { api, streamApi } from './api.js';
import { exportConversationPdf, questionForMessage } from './export.mjs';
import {
  CHAT_MODELS,
  DEFAULT_SETTINGS,
  HARDWARE_OPTIONS,
  TEMPERATURE_PRESETS,
  getModelMeta,
  mergeSettings,
  sortChatModelsByCapability,
  stripSecrets,
} from './settings.mjs';
import { MarkdownContent } from './components/MarkdownContent.jsx';
import { Message } from './components/Message.jsx';
import { OptionsPopover } from './components/OptionsPopover.jsx';
import { SetupView } from './components/SetupView.jsx';
import { Sidebar } from './components/Sidebar.jsx';
import { SourceDrawer } from './components/SourceDrawer.jsx';
import { buildCloudModelIds, isModelInstalledTag, researchStatusDetail } from './components/modelHelpers.jsx';
import './gpt.css';

export const STANDALONE_RUNTIME = {
  toolId: 'gpt', apiBasePath: '/api', homePath: '/', storagePrefix: 'tools.gpt',
};

const WELCOME_SUGGESTIONS = [
  "I'm feeling anxious and bitter after being overlooked at work — what guidance does Swami offer?",
  'Compare Pravritti and Nivritti with practical everyday examples',
  "I had a conflict with a family member and can't let go of anger. How should I handle it spiritually?",
];

export function GptTool({ runtime = STANDALONE_RUNTIME }) {
  const location = useLocation();
  const segments = toolSegments(location.pathname, runtime.homePath);
  const view = segments[0] === 'setup' ? 'setup' : 'chat';
  const conversationId = segments[0] === 'chat' ? segments[1] || '' : '';
  const detail = segments[0] === 'chat' ? segments[2] || '' : '';
  const messageId = segments[0] === 'chat' ? segments[3] || '' : '';
  const citationIndex = segments[0] === 'chat' ? segments[4] || '' : '';
  const chatUrl = (id) => toolUrl(runtime.homePath, id ? ['chat', id] : []);
  const setupUrl = toolUrl(runtime.homePath, ['setup']);

  const storageKey = `${runtime.storagePrefix}.settings.v1`;
  const [settings, setSettings] = useState(() => {
    try { return mergeSettings(JSON.parse(localStorage.getItem(storageKey) || '{}')); }
    catch { return DEFAULT_SETTINGS; }
  });
  const [health, setHealth] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [conversation, setConversation] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [runtimeSaving, setRuntimeSaving] = useState(false);
  const [status, setStatus] = useState(null);
  const [streamingContent, setStreamingContent] = useState('');
  const [streamingSources, setStreamingSources] = useState([]);
  const [streamingConversationId, setStreamingConversationId] = useState(null);
  const [elapsed, setElapsed] = useState(0);
  const [activeTurnId, setActiveTurnId] = useState(null);
  const [failedTurnId, setFailedTurnId] = useState(null);
  const [error, setError] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [expandedInfo, setExpandedInfo] = useState(null);
  const [pendingCloudPrompt, setPendingCloudPrompt] = useState(false);
  const [inlineGeminiKey, setInlineGeminiKey] = useState('');
  const [cloudUsage, setCloudUsage] = useState(null);
  const [discoveredCloudModels, setDiscoveredCloudModels] = useState([]);
  const [showScrollDown, setShowScrollDown] = useState(false);

  const abortRef = useRef(null);
  const transcriptRef = useRef(null);
  const isNearBottomRef = useRef(true);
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
  async function refreshConversations(selectId, queryOverride = null) {
    const q = String(queryOverride ?? searchQuery).trim();
    const path = q ? `/conversations?q=${encodeURIComponent(q)}` : '/conversations';
    const payload = await api(runtime, path);
    setConversations(payload.conversations);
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

  useEffect(() => {
    if (!ready) return undefined;
    const delay = searchQuery.trim() ? 220 : 0;
    const timer = window.setTimeout(() => {
      refreshConversations(null, searchQuery).catch((reason) => setError(reason.message));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [ready, searchQuery]);

  useEffect(() => {
    if (!ready || view !== 'chat') return undefined;
    if (!conversationId) {
      if (!searchQuery.trim() && conversations[0]) navigateTo(chatUrl(conversations[0].id), { replace: true });
      else if (!conversations.length) setConversation(null);
      return undefined;
    }
    if (conversationId === conversation?.id) return undefined;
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
    if (transcript && isNearBottomRef.current) {
      transcript.scrollTo({ top: transcript.scrollHeight, behavior: streamingContent ? 'auto' : 'smooth' });
    }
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
      if (composerWrapRef.current && !composerWrapRef.current.contains(event.target)) setOptionsOpen(false);
    };
    const onKeyDown = (event) => { if (event.key === 'Escape') setOptionsOpen(false); };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [optionsOpen]);

  // Global ChatGPT-style keyboard shortcuts: Alt+N / Ctrl+Shift+O for New Chat, / to focus composer, Esc to close source drawer.
  useEffect(() => {
    if (!ready || view !== 'chat') return undefined;
    const onKeyDown = (event) => {
      const targetTag = String(event.target?.tagName || '').toLowerCase();
      const inField = ['input', 'textarea', 'select'].includes(targetTag) || event.target?.isContentEditable;
      if ((event.altKey && event.key.toLowerCase() === 'n') || ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'o')) {
        event.preventDefault();
        if (!busy) void newConversation();
        return;
      }
      if (event.key === '/' && !inField && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        composerRef.current?.focus();
        return;
      }
      if (event.key === 'Escape' && source) {
        navigateTo(chatUrl(conversationId), { replace: true });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [ready, view, busy, source, conversationId]);

  function handleTranscriptScroll() {
    const el = transcriptRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 120;
    isNearBottomRef.current = near;
    setShowScrollDown(!near && el.scrollHeight > el.clientHeight + 240);
  }

  function scrollToLatest() {
    const el = transcriptRef.current;
    if (!el) return;
    isNearBottomRef.current = true;
    setShowScrollDown(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }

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
    setSearchQuery('');
    navigateTo(chatUrl(payload.conversation.id));
    setSidebarOpen(false);
    await refreshConversations(null, '');
    window.setTimeout(() => composerRef.current?.focus(), 60);
  }

  async function renameConversation(item, nextTitle) {
    const title = String(nextTitle || '').trim();
    if (!title) return;
    await api(runtime, `/conversations/${item.id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    await refreshConversations(item.id);
  }

  async function deleteConversation(item) {
    await api(runtime, `/conversations/${item.id}`, { method: 'DELETE' });
    const remaining = await refreshConversations();
    if (conversationId === item.id) navigateTo(chatUrl(remaining[0]?.id), { replace: true });
  }

  async function runStreamedTurn({ activeConversation, path, body }) {
    const controller = new AbortController();
    abortRef.current = controller;
    let latestTurnId = null;
    try {
      await streamApi(runtime, path, body, {
        signal: controller.signal,
        onEvent: (event) => {
          if (event.turnId) { latestTurnId = event.turnId; setActiveTurnId(event.turnId); }
          if (event.type === 'status') setStatus({ stage: event.stage, message: event.message });
          if (event.type === 'sources_preview' && Array.isArray(event.sources)) setStreamingSources(event.sources);
          if (event.type === 'reset') setStreamingContent('');
          if (event.type === 'delta') setStreamingContent(String(event.content || ''));
          if (event.type === 'answer') {
            setStreamingContent('');
            setStreamingSources([]);
            setConversation((current) => current?.id === activeConversation.id
              ? { ...current, messages: [...(current.messages || []), event.message] } : current);
          }
          if (event.type === 'error') throw new Error(event.error);
        },
      });
      setStatus(null); setStreamingContent(''); setStreamingSources([]); setActiveTurnId(null); setStreamingConversationId(null);
      await refreshConversations(activeConversation.id);
    } catch (reason) {
      if (reason.name !== 'AbortError') {
        setError(reason.message);
        if (latestTurnId) setFailedTurnId(latestTurnId);
      }
      setStatus(null); setStreamingContent(''); setStreamingSources([]); setActiveTurnId(null); setStreamingConversationId(null);
    } finally {
      setBusy(false); abortRef.current = null;
      if (isCloudProvider) void refreshCloudUsage().catch(() => undefined);
    }
  }

  async function sendMessage(forcedQuestion = null, regenerateTurnId = null) {
    const question = String(forcedQuestion ?? input).trim();
    if ((!question && !regenerateTurnId) || busy) return;
    setBusy(true); setError(''); setStreamingContent(''); setStreamingSources([]);
    setStatus({ stage: 'starting', message: 'Preparing Datta Swami GPT' });
    setActiveTurnId(null); setFailedTurnId(null);
    isNearBottomRef.current = true; setShowScrollDown(false);

    let activeConversation = conversation;
    try {
      if (!activeConversation) {
        const created = await api(runtime, '/conversations', { method: 'POST', body: JSON.stringify({ title: question }) });
        activeConversation = { ...created.conversation, messages: [] }; setConversation(activeConversation);
        navigateTo(chatUrl(activeConversation.id));
      }
    } catch (reason) {
      setError(reason.message); setBusy(false); setStatus(null);
      return;
    }

    setStreamingConversationId(activeConversation.id);
    if (!regenerateTurnId) {
      setConversation((current) => ({ ...activeConversation, ...(current || {}), messages: [...(current?.messages || []), { id: `local-${Date.now()}`, role: 'user', content: question, sources: [] }] }));
      setInput('');
    }
    const path = regenerateTurnId ? `/turns/${regenerateTurnId}/regenerate` : `/conversations/${activeConversation.id}/messages`;
    await runStreamedTurn({ activeConversation, path, body: regenerateTurnId ? {} : { content: question } });
  }

  async function editMessage(targetMessageId, updatedContent) {
    if (!conversation?.id || !targetMessageId || !updatedContent.trim() || busy) return;
    setBusy(true); setError(''); setStreamingContent(''); setStreamingSources([]);
    setStatus({ stage: 'starting', message: 'Re-running conversation from edited message' });
    setActiveTurnId(null); setFailedTurnId(null);
    isNearBottomRef.current = true; setShowScrollDown(false);
    setStreamingConversationId(conversation.id);

    const activeConversation = conversation;
    setConversation((current) => {
      if (!current || current.id !== activeConversation.id) return current;
      const idx = (current.messages || []).findIndex((m) => m.id === targetMessageId);
      const prefix = idx >= 0 ? current.messages.slice(0, idx) : (current.messages || []);
      return { ...current, messages: [...prefix, { id: `local-${Date.now()}`, role: 'user', content: updatedContent.trim(), sources: [] }] };
    });

    await runStreamedTurn({
      activeConversation,
      path: `/conversations/${encodeURIComponent(activeConversation.id)}/messages/${encodeURIComponent(targetMessageId)}/edit`,
      body: { content: updatedContent.trim() },
    });
  }

  async function stop() {
    abortRef.current?.abort();
    if (activeTurnId) await api(runtime, `/turns/${activeTurnId}/cancel`, { method: 'POST', body: '{}' }).catch(() => undefined);
  }

  const standaloneClass = runtime.apiBasePath === '/api' ? ' standalone' : '';
  if (view !== 'setup' && health === null && !error) {
    return <div className={`gpt-tool${standaloneClass} chat-mode`}><div className="gpt-shell gpt-loading-shell"><div className="gpt-research-status"><span className="gpt-pulse" /><div><strong>Loading Datta Swami GPT…</strong><small>Connecting to your local corpus &amp; chat history</small></div></div></div></div>;
  }
  if (view === 'setup' || !ready) {
    return <div className={`gpt-tool${standaloneClass}`}><div className="gpt-tool-nav"><button type="button" className="btn" onClick={() => navigateTo(chatUrl(conversation?.id))} disabled={!ready}>Chat</button><a href={setupUrl} className="btn primary" onClick={(event) => followLink(event, setupUrl)}>Setup</a></div><SetupView runtime={runtime} settings={settings} setSettings={setSettings} health={health} busy={busy} error={error} onSave={saveSettings} onRefreshHealth={refreshHealth} /></div>;
  }

  return <div className={`gpt-tool${standaloneClass} chat-mode`}>
    <div className="gpt-shell">
      <Sidebar
        open={sidebarOpen}
        conversations={conversations}
        activeConversationId={conversation?.id}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        chatUrl={chatUrl}
        setupUrl={setupUrl}
        onNewChat={newConversation}
        onRenameConversation={renameConversation}
        onDeleteConversation={deleteConversation}
        onCloseMobile={() => setSidebarOpen(false)}
      />

      <main className="gpt-chat">
        <header className="gpt-chat-head">
          <button type="button" className="gpt-mobile-menu" onClick={() => setSidebarOpen(true)} aria-label="Open chats">☰</button>
          <div className="gpt-chat-title">
            <span className="gpt-eyebrow">Datta Swami GPT · {isCloudProvider ? 'Cloud Gemini + Local Brain' : 'Self-Hosted'}</span>
            <h2>{conversation?.title || 'New conversation'}</h2>
          </div>
          <div className="gpt-chat-head-actions">
            <button type="button" className="gpt-export-chat" disabled={!messages.length || busy} onClick={() => exportConversationPdf({ title: conversation?.title, messages })}>Export chat PDF</button>
            <span className={`gpt-accuracy ${isCloudProvider ? 'cloud' : ''}`}>{isCloudProvider ? `Cloud · ${activeEngineModel}` : `Grounded · ${activeEngineModel}`}</span>
          </div>
        </header>

        <div className="gpt-transcript" ref={transcriptRef} onScroll={handleTranscriptScroll}>
          {!conversation?.messages?.length ? <div className="gpt-welcome">
            <div className="gpt-welcome-mark">DS</div>
            <h2>Talk with Datta Swami GPT</h2>
            <p>Share a life situation, ask a spiritual question, or have a natural back-and-forth conversation — all spiritual guidance is grounded strictly in Shri Datta Swami&apos;s teachings.</p>
            <div className="gpt-suggestions">{WELCOME_SUGGESTIONS.map((text) => <button type="button" key={text} disabled={busy} onClick={() => void sendMessage(text)}>{text}</button>)}</div>
          </div> : null}

          {messages.map((message, messageIndex) => <Message
            key={message.id}
            message={message}
            question={message.role === 'assistant' ? questionForMessage(messages, messageIndex) : ''}
            onSource={(citation) => navigateTo(toolUrl(runtime.homePath, ['chat', conversation.id, 'sources', message.id, message.sources.indexOf(citation)]))}
            onRegenerate={(turnId) => void sendMessage('', turnId)}
            onEditMessage={editMessage}
            isLatestAssistant={message.id === latestAssistant?.id}
            busy={busy}
          />)}

          {busy && streamingConversationId === conversation?.id && streamingContent ? <article className="gpt-message assistant">
            <div className="gpt-avatar" aria-hidden="true">DS</div>
            <div className="gpt-message-body">
              <div className="gpt-message-label">Datta Swami GPT</div>
              <div className="gpt-message-content"><MarkdownContent content={streamingContent} sources={streamingSources} onSource={() => {}} streaming /></div>
            </div>
          </article> : null}

          {busy && streamingConversationId === conversation?.id && !streamingContent ? <div className="gpt-research-status">
            <span className="gpt-pulse" />
            <div><strong>{status?.message || (isCloudProvider ? 'Drafting with Gemini Cloud' : 'Working locally')}</strong><small>{researchStatusDetail(status?.stage, elapsed)}</small></div>
          </div> : null}

          {error ? <div className="alert error gpt-chat-error">
            <span>{error}</span>
            {!busy && conversation?.id && messages.some((m) => m.role === 'user') ? <button type="button" className="btn" onClick={() => {
              setError('');
              if (failedTurnId) { void sendMessage('', failedTurnId); }
              else { const last = [...messages].reverse().find((m) => m.role === 'user'); if (last?.content) void sendMessage(last.content); }
            }}>Retry</button> : null}
          </div> : null}
        </div>

        <div className="gpt-composer-wrap" ref={composerWrapRef}><div className="gpt-composer-anchor">
          {showScrollDown ? <button type="button" className="gpt-scroll-latest" onClick={scrollToLatest} aria-label="Jump to latest message">↓ Latest</button> : null}
          {optionsOpen ? <OptionsPopover
            settings={settings}
            isCloudProvider={isCloudProvider}
            busy={busy}
            runtimeSaving={runtimeSaving}
            expandedInfo={expandedInfo}
            setExpandedInfo={setExpandedInfo}
            pendingCloudPrompt={pendingCloudPrompt}
            setPendingCloudPrompt={setPendingCloudPrompt}
            inlineGeminiKey={inlineGeminiKey}
            setInlineGeminiKey={setInlineGeminiKey}
            availableModels={availableModels}
            installedModelsList={installedModelsList}
            installedOptions={installedOptions}
            uninstalledOptions={uninstalledOptions}
            availableCloudModels={availableCloudModels}
            computeMismatchTip={computeMismatchTip}
            cloudUsage={cloudUsage}
            setupUrl={setupUrl}
            onClose={() => setOptionsOpen(false)}
            onProviderSelect={handleProviderSelect}
            onUpdatePreference={updateRuntimePreference}
          /> : null}

          <div className="gpt-composer">
            <textarea
              ref={composerRef}
              rows="1"
              value={input}
              disabled={busy}
              placeholder="Talk naturally with Datta Swami GPT… (press / to focus, Enter to send)"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void sendMessage(); } }}
            />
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
                {busy ? <button type="button" className="gpt-send stop" onClick={stop} aria-label="Stop">■</button> : <button type="button" className="gpt-send" disabled={!input.trim()} onClick={() => void sendMessage()} aria-label="Send">↑</button>}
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

export default GptTool;
