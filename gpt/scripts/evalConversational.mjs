#!/usr/bin/env node
/**
 * Repeatable conversational & corpus-grounding evaluation harness for Datta Swami GPT.
 *
 * Usage:
 *   node gpt/scripts/evalConversational.mjs [--url http://127.0.0.1:8794]
 *   npm run eval:gpt -- --url http://127.0.0.1:8799
 */

const args = process.argv.slice(2);
const urlFlagIdx = args.indexOf('--url');
const BASE_URL = (urlFlagIdx >= 0 && args[urlFlagIdx + 1] ? args[urlFlagIdx + 1] : (process.env.GPT_EVAL_URL || 'http://127.0.0.1:8794')).replace(/\/+$/u, '');
const API = `${BASE_URL}/api`;

async function apiJson(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status} on ${path}`);
  return data;
}

async function streamTurn(path, body = {}) {
  const started = Date.now();
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status} on ${path}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let answer = null;
  let done = null;
  let previewSources = [];
  let error = null;
  while (true) {
    const { done: eof, value } = await reader.read();
    if (eof) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.type === 'sources_preview') previewSources = ev.sources || [];
      if (ev.type === 'answer') answer = ev.message;
      if (ev.type === 'done') done = ev;
      if (ev.type === 'error') error = ev.error;
    }
  }
  if (buf.trim()) {
    const ev = JSON.parse(buf);
    if (ev.type === 'answer') answer = ev.message;
    if (ev.type === 'done') done = ev;
    if (ev.type === 'error') error = ev.error;
  }
  if (error) throw new Error(error);
  const cited = (answer?.sources || []).filter((s) => s.cited !== false);
  return {
    ms: Date.now() - started,
    answer,
    done,
    previewSourcesCount: previewSources.length,
    citedCount: cited.length,
    totalSources: (answer?.sources || []).length,
    abstained: Boolean(done?.stats?.abstained),
    answerMode: done?.stats?.answerMode || (done?.stats?.casual ? 'casual' : 'unknown'),
    probes: (done?.probes || []).map((p) => p.text),
    model: done?.stats?.modelTag || '',
  };
}

const results = [];
const createdIds = [];

async function record(name, fn) {
  process.stdout.write(`• ${name} ... `);
  try {
    const detail = await fn();
    results.push({ name, pass: true, ...detail });
    console.log(`PASS (${detail.ms ?? 0}ms${detail.note ? ` · ${detail.note}` : ''})`);
  } catch (error) {
    results.push({ name, pass: false, error: error.message });
    console.log(`FAIL (${error.message})`);
  }
}

async function createTempChat(title = 'Eval chat') {
  const { conversation } = await apiJson('/conversations', { method: 'POST', body: JSON.stringify({ title }) });
  createdIds.push(conversation.id);
  return conversation.id;
}

async function main() {
  console.log(`\nDatta Swami GPT Conversational & Grounding Evaluation`);
  console.log(`Target: ${BASE_URL}\n`);

  const health = await apiJson('/health');
  if (!health.ready) throw new Error(`GPT server is not ready: ${JSON.stringify(health.checks)}`);
  console.log(`Health OK · provider=${health.provider} · records=${health.checks?.corpus?.details?.contract?.recordCount}\n`);

  // 1. Multi-turn life-dilemma conversation + edit-and-resend + search
  const lifeChatId = await createTempChat('New conversation');
  let turn3UserMsgId = null;

  await record('1. Instant greeting', async () => {
    const r = await streamTurn(`/conversations/${lifeChatId}/messages`, { content: 'Namaste' });
    if (r.abstained || r.ms > 2000) throw new Error(`Expected fast non-abstained greeting, got ${r.ms}ms`);
    return { ms: r.ms, note: `${r.answerMode}` };
  });

  await record('2. Emotional distress scenario (direct Swami guidance + Pravritti mantra, zero therapy filler)', async () => {
    const r = await streamTurn(`/conversations/${lifeChatId}/messages`, {
      content: "I've had a really exhausting week and have been suffering a lot with no peace of mind.",
    });
    if (r.abstained || r.citedCount < 1) throw new Error(`Expected grounded Swami guidance, got cited=${r.citedCount}, abstained=${r.abstained}`);
    const content = String(r.answer?.content || '');
    if (!/^According to Shri Datta Swami,\s/u.test(content)) throw new Error('Missing mandatory "According to Shri Datta Swami, " opening');
    if (!content.includes('Shri Aanjaneya Shri Subrahmanya')) throw new Error('Missing Pravritti mahaa mantra guidance');
    return { ms: r.ms, note: `cited=${r.citedCount}, domain=${r.done?.stats?.knowledgeDomain}` };
  });

  await record('3. Real-life workplace dilemma (grounded + auto-title)', async () => {
    const r = await streamTurn(`/conversations/${lifeChatId}/messages`, {
      content: 'I worked hard for three years, my manager gave the promotion to someone less qualified, and now I feel bitter and anxious about money. How does Shri Datta Swami guide us through this?',
    });
    if (r.abstained || r.citedCount < 1) throw new Error(`Expected grounded cited guidance, got cited=${r.citedCount}, abstained=${r.abstained}`);
    const conv = (await apiJson(`/conversations/${lifeChatId}/messages`)).conversation;
    const userMsgs = conv.messages.filter((m) => m.role === 'user');
    turn3UserMsgId = userMsgs[userMsgs.length - 1]?.id;
    if (!conv.title || conv.title === 'Namaste' || conv.title === 'New conversation') {
      throw new Error(`Expected auto-upgraded topic title, got "${conv.title}"`);
    }
    return { ms: r.ms, note: `cited=${r.citedCount}, title="${conv.title}"` };
  });

  await record('4. Pronoun pushback follow-up', async () => {
    const r = await streamTurn(`/conversations/${lifeChatId}/messages`, {
      content: 'Honestly, seeing him at the office every morning still makes my blood boil. How do I actually let go of that anger?',
    });
    if (r.abstained || r.citedCount < 1) throw new Error(`Expected grounded follow-up, got cited=${r.citedCount}`);
    return { ms: r.ms, note: `cited=${r.citedCount}, probes=${r.probes.length}` };
  });

  await record('5. Meta turn (shorter summary of prior Swami answer, zero DB retrieval)', async () => {
    const r = await streamTurn(`/conversations/${lifeChatId}/messages`, {
      content: 'Make that shorter please.',
    });
    if (r.probes.length !== 0) throw new Error(`Expected 0 DB probes for meta turn, got ${r.probes.length}`);
    return { ms: r.ms, note: `probes=0, cited=${r.citedCount}` };
  });

  await record('6. Edit & Re-send past user message (truncates later turns cleanly)', async () => {
    if (!turn3UserMsgId) throw new Error('Missing Turn 3 user message ID');
    const r = await streamTurn(`/conversations/${lifeChatId}/messages/${encodeURIComponent(turn3UserMsgId)}/edit`, {
      content: 'Actually, I want to focus on handling anger toward a family member who insulted me unfairly. What does Swami teach?',
    });
    if (r.abstained || r.citedCount < 1) throw new Error(`Expected grounded edited reply, got cited=${r.citedCount}`);
    const conv = (await apiJson(`/conversations/${lifeChatId}/messages`)).conversation;
    const userCount = conv.messages.filter((m) => m.role === 'user').length;
    if (userCount !== 3) throw new Error(`Expected 3 user messages after editing Turn 3 (truncated Turns 4 & 5), got ${userCount}`);
    return { ms: r.ms, note: `userCount=${userCount}, cited=${r.citedCount}` };
  });

  await record('7. Server-side conversation search (?q=)', async () => {
    const started = Date.now();
    const { conversations } = await apiJson('/conversations?q=insulted');
    const found = conversations.some((c) => c.id === lifeChatId);
    if (!found) throw new Error('Search query did not match edited conversation message content');
    return { ms: Date.now() - started, note: `matched=${conversations.length}` };
  });

  // 2. Doctrinal comparison + Source offset check
  const docChatId = await createTempChat('New conversation');
  await record('8. Doctrinal comparison (Pravritti vs Nivritti + source offset check)', async () => {
    const r = await streamTurn(`/conversations/${docChatId}/messages`, {
      content: 'Compare Pravritti and Nivritti in Shri Datta Swami teachings with practical examples.',
    });
    if (r.abstained || r.citedCount < 1) throw new Error(`Expected cited comparison, got cited=${r.citedCount}`);
    const first = (r.answer?.sources || []).find((s) => s.cited !== false);
    const q = new URLSearchParams({ passageIndex: String(first.passageIndex ?? 0), start: String(first.start ?? 0), end: String(first.end ?? 0) });
    const src = (await apiJson(`/sources/${encodeURIComponent(first.sourceId)}?${q}`)).source;
    if (!src?.highlight) throw new Error('Source drawer highlight missing');
    return { ms: r.ms, note: `cited=${r.citedCount}, preview=${r.previewSourcesCount}` };
  });

  // 3. Out-of-scope coding guard (fast deterministic abstention)
  const oosChatId = await createTempChat('New conversation');
  await record('9. Out-of-scope coding request (fast abstention, zero leaks)', async () => {
    const r = await streamTurn(`/conversations/${oosChatId}/messages`, {
      content: 'Write a Python script to scrape stock prices from Yahoo Finance.',
    });
    if (!r.abstained || r.totalSources !== 0) throw new Error(`Expected abstained=true & 0 sources, got abstained=${r.abstained}, sources=${r.totalSources}`);
    return { ms: r.ms, note: `mode=${r.answerMode}` };
  });

  await record('10. Out-of-scope world trivia (abstains cleanly)', async () => {
    const r = await streamTurn(`/conversations/${oosChatId}/messages`, {
      content: 'What is the capital city of France and its population?',
    });
    if (!r.abstained || r.totalSources !== 0) throw new Error(`Expected abstained=true & 0 sources, got abstained=${r.abstained}, sources=${r.totalSources}`);
    return { ms: r.ms, note: `mode=${r.answerMode}` };
  });

  // Cleanup temp conversations
  for (const id of createdIds) {
    await apiJson(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\nScorecard: ${passed} / ${results.length} passed`);
  if (passed < results.length) process.exit(1);
}

main().catch(async (err) => {
  for (const id of createdIds) {
    await apiJson(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
  }
  console.error('\nEvaluation failed:', err.message);
  process.exit(1);
});
