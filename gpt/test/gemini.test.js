const test = require('node:test');
const assert = require('node:assert/strict');
const gemini = require('../src/gemini');

test('toGeminiPayload maps system instruction, alternating roles, JSON schema, and Flash/Pro thinking rules', () => {
  const flashOff = gemini.toGeminiPayload({
    model: 'gemini-2.5-flash',
    messages: [
      { role: 'system', content: 'Follow grounded rules.' },
      { role: 'user', content: 'First prompt' },
      { role: 'user', content: 'Additional context' },
      { role: 'assistant', content: 'Reply' },
    ],
    schema: { type: 'object', additionalProperties: false, properties: { answer: { type: 'string' } } },
    think: false,
    options: { temperature: 0.5, num_predict: 900 },
  });
  assert.equal(flashOff.system_instruction.parts[0].text, 'Follow grounded rules.');
  assert.equal(flashOff.contents.length, 2);
  assert.equal(flashOff.contents[0].role, 'user');
  assert.equal(flashOff.contents[0].parts.length, 2);
  assert.equal(flashOff.contents[1].role, 'model');
  assert.equal(flashOff.generation_config.response_mime_type, 'application/json');
  assert.equal(flashOff.generation_config.response_json_schema.additionalProperties, undefined);
  assert.deepEqual(flashOff.generation_config.thinking_config, { thinking_budget: 0, include_thoughts: false });

  const proPayload = gemini.toGeminiPayload({
    model: 'gemini-pro-latest',
    messages: [{ role: 'user', content: 'Analyze' }],
    think: false,
  });
  assert.deepEqual(proPayload.generation_config.thinking_config, { include_thoughts: false });

  const gen3FlashPayload = gemini.toGeminiPayload({
    model: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user', content: 'Fast reply' }],
    think: false,
  });
  assert.deepEqual(gen3FlashPayload.generation_config.thinking_config, { thinking_level: 'MINIMAL', include_thoughts: false });
});

test('chatStream parses SSE chunks, ignores internal thought parts, and computes cost estimate', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    assert.match(url, /models\/gemini-2\.5-flash:streamGenerateContent\?alt=sse$/);
    assert.equal(init.headers['x-goog-api-key'], 'AIzaTestKey12345678901234567890');
    const sse = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hidden chain', thought: true }] } }] })}`,
      '',
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Pure love ' }] } }] })}`,
      '',
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'is selfless [1].' }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400 } })}`,
      '',
    ].join('\n');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const tokens = [];
  try {
    const result = await gemini.chatStream({
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'Hi' }],
      onDelta: (delta) => tokens.push(delta),
    });
    assert.deepEqual(tokens, ['Pure love ', 'is selfless [1].']);
    assert.equal(result.content, 'Pure love is selfless [1].');
    assert.equal(result.metrics.provider, 'gemini');
    assert.equal(result.metrics.promptEvalCount, 1000);
    assert.equal(result.metrics.evalCount, 400);
    assert.equal(result.metrics.estimatedCostUsd, 0.0013);
  } finally {
    global.fetch = originalFetch;
  }
});

test('chatJson handles fenced/structured output and verifies retry on 429', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'retry-after': '0.01' },
      });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"ok":true,"topic":"karma"}' }] } }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 12 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const out = await gemini.chatJson({
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-2.5-flash-lite',
      messages: [{ role: 'user', content: 'Return JSON' }],
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, topic: { type: 'string' } } },
    });
    assert.equal(calls, 2);
    assert.deepEqual(out.value, { ok: true, topic: 'karma' });
  } finally {
    global.fetch = originalFetch;
  }
});

test('pacificQuotaWindow computes exact PST/PDT reset bounds and chat reports onUsage telemetry', async () => {
  const pstWin = gemini.pacificQuotaWindow(new Date('2026-12-15T16:50:00.000Z'));
  assert.equal(pstWin.pacificDate, '2026-12-15');
  assert.equal(pstWin.windowStartIso, '2026-12-15T08:00:00.000Z');
  assert.equal(pstWin.nextResetIso, '2026-12-16T08:00:00.000Z');

  assert.equal(gemini.estimateCostUsd('gemini-3-flash-preview', 4328, 1029), 0.005251);

  const originalFetch = global.fetch;
  const reported = [];
  global.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Namaste' }] } }],
    usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    await gemini.chat({
      apiKey: 'AQ.Ab8RN6TestKey123456789012345678',
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'Hi' }],
      onUsage: (u) => reported.push(u),
    });
    assert.equal(reported.length, 1);
    assert.equal(reported[0].model, 'gemini-3-flash-preview');
    assert.equal(reported[0].promptTokens, 500);
    assert.equal(reported[0].outputTokens, 100);
    assert.equal(reported[0].statusCode, 200);
  } finally {
    global.fetch = originalFetch;
  }
});

test('explainGeminiError distinguishes Pro Free Tier 429 quota from 403 without stale Gemini 2.5 copy', () => {
  const proMsg = gemini.explainGeminiError(429, {
    error: { message: 'You exceeded your current quota, please check your plan and billing details.' },
  }, 'gemini-pro-latest');
  assert.doesNotMatch(proMsg, /2\.5/);
  assert.match(proMsg, /gemini-pro-latest/);
  assert.match(proMsg, /Free Tier quota/i);

  const permMsg = gemini.explainGeminiError(403, { error: { message: 'PERMISSION_DENIED billing required' } }, 'gemini-pro-latest');
  assert.doesNotMatch(permMsg, /2\.5/);
  assert.match(permMsg, /Gemini 3 Flash/);
});

test('chatStream automatically fails over cleanly on 503 high demand across active Flash models', async () => {
  const originalFetch = global.fetch;
  const hitUrls = [];
  const fallbacks = [];
  global.fetch = async (url) => {
    const u = String(url);
    hitUrls.push(u);
    if (u.includes('gemini-3.5-flash-lite')) {
      return new Response(JSON.stringify({ error: { message: 'This model is currently experiencing high demand.' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'retry-after': '0.01' },
      });
    }
    const sse = `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Fallback succeeded.' }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    gemini.clearModelCooldowns();
    const out = await gemini.chatStream({
      apiKey: 'AQ.Ab8RN6TestKey123456789012345678',
      model: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'Hi' }],
      onFallback: (ev) => fallbacks.push(ev),
    });
    assert.equal(out.content, 'Fallback succeeded.');
    assert.equal(out.metrics.model, 'gemini-4-helium');
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].from, 'gemini-3.5-flash-lite');
    assert.equal(fallbacks[0].to, 'gemini-4-helium');
    assert.ok(hitUrls.some((u) => u.includes('gemini-4-helium')));
  } finally {
    global.fetch = originalFetch;
  }
});

test('chatStream fails over on in-stream SSE 503 error chunk before content begins', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('gemini-3.5-flash-lite')) {
      return new Response(`data: ${JSON.stringify({ error: { code: 503, message: 'high demand' } })}\n\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response(`data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Recovered via 3 Flash.' }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
    })}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    gemini.clearModelCooldowns();
    const out = await gemini.chatStream({
      apiKey: 'AQ.Ab8RN6TestKey123456789012345678',
      model: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.equal(out.content, 'Recovered via 3 Flash.');
    assert.equal(out.metrics.model, 'gemini-4-helium');
  } finally {
    global.fetch = originalFetch;
  }
});

test('toGeminiPayload maps gemini-3.8-flash to LOW and verifyApiKey filters non-text Gemini entries', async () => {
  const f38 = gemini.toGeminiPayload({
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'Hi' }],
    think: false,
  });
  assert.deepEqual(f38.generation_config.thinking_config, { thinking_level: 'LOW', include_thoughts: false });

  const f31Lite = gemini.toGeminiPayload({
    model: 'gemini-3.1-flash-lite',
    messages: [{ role: 'user', content: 'Hi' }],
    think: false,
  });
  assert.deepEqual(f31Lite.generation_config.thinking_config, { thinking_level: 'MINIMAL', include_thoughts: false });

  const heliumThink = gemini.toGeminiPayload({
    model: 'gemini-4-helium',
    messages: [{ role: 'user', content: 'Hi' }],
    think: true,
  });
  assert.deepEqual(heliumThink.generation_config.thinking_config, { thinking_level: 'LOW', include_thoughts: false });

  const gemmaJson = gemini.toGeminiPayload({
    model: 'gemma-4-26b-a4b-it',
    messages: [{ role: 'user', content: 'Hi' }],
    think: false,
  });
  assert.deepEqual(gemmaJson.generation_config.thinking_config, { thinking_level: 'MINIMAL', include_thoughts: false });

  const gemmaThink = gemini.toGeminiPayload({
    model: 'gemma-4-31b-it',
    messages: [{ role: 'user', content: 'Hi' }],
    think: true,
  });
  assert.deepEqual(gemmaThink.generation_config.thinking_config, { include_thoughts: false });

  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(String(url), /pageSize=100$/);
    return new Response(JSON.stringify({
      models: [
        { name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const out = await gemini.verifyApiKey({ apiKey: 'AQ.Ab8RN6TestKey123456789012345678' });
    assert.deepEqual(out.models, ['gemini-3-flash-preview', 'gemini-3.8-flash', 'gemini-3.1-flash-lite']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('gemini chatJson throws GEMINI_INVALID_JSON after retry exhaustion and skips thinking_config on legacy models', async () => {
  const legacy = gemini.toGeminiPayload({
    model: 'gemini-2.0-flash',
    messages: [{ role: 'user', content: 'Hi' }],
    think: false,
  });
  assert.equal(legacy.generation_config.thinking_config, undefined);

  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'not valid json at all' }] } }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    await assert.rejects(
      () => gemini.chatJson({
        apiKey: 'AIzaTestKey12345678901234567890',
        model: 'gemini-3-flash-preview',
        messages: [{ role: 'user', content: 'Return JSON' }],
        schema: { type: 'object' },
      }),
      (err) => err?.code === 'GEMINI_INVALID_JSON' && /Gemini could not complete/i.test(err.message),
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('gemini chatStream reports safety-blocked empty streams and fails over on 404 model unavailable', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(
    `data: ${JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' }, candidates: [] })}\n\n`,
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
  try {
    await assert.rejects(
      () => gemini.chatStream({
        apiKey: 'AIzaTestKey12345678901234567890',
        model: 'gemini-pro-latest',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
      /Gemini blocked response \(SAFETY\)/,
    );
  } finally {
    global.fetch = originalFetch;
  }

  const hits = [];
  global.fetch = async (url) => {
    const u = String(url);
    hits.push(u);
    if (u.includes('gemini-3.5-flash-lite')) {
      return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Recovered from 404.' }] } }] })}\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };
  try {
    gemini.clearModelCooldowns();
    const out = await gemini.chatStream({
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    assert.equal(out.content, 'Recovered from 404.');
    assert.ok(hits.some((u) => u.includes('gemini-4-helium')));
  } finally {
    gemini.clearModelCooldowns();
    global.fetch = originalFetch;
  }
});

test('verifyApiKey follows nextPageToken pagination across pages', async () => {
  const originalFetch = global.fetch;
  let pageCalls = 0;
  global.fetch = async (url) => {
    pageCalls += 1;
    if (pageCalls === 1) {
      assert.match(String(url), /pageSize=100$/);
      return new Response(JSON.stringify({
        models: [{ name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'] }],
        nextPageToken: 'page-2-token',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    assert.match(String(url), /pageToken=page-2-token/);
    return new Response(JSON.stringify({
      models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const out = await gemini.verifyApiKey({ apiKey: 'AIzaTestKey12345678901234567890' });
    assert.deepEqual(out.models, ['gemini-3-flash-preview', 'gemini-3.8-flash']);
    assert.equal(pageCalls, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat fails over on 504 timeout and caches overload cooldown for subsequent calls', async () => {
  const originalFetch = global.fetch;
  const hitModels = [];
  global.fetch = async (url, init) => {
    const u = String(url);
    const match = u.match(/models\/([^:]+):/);
    const model = match ? match[1] : 'unknown';
    hitModels.push(model);
    if (model === 'gemini-3.5-flash-lite') {
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => {
          // Match Node 20 fetch() behavior: rejects with signal.reason (not necessarily AbortError)
          reject(init.signal.reason || Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Fast fallback reply.' }] } }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    gemini.clearModelCooldowns();
    const first = await gemini.chat({
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'Hi' }],
      timeoutMs: 30,
    });
    assert.equal(first.content, 'Fast fallback reply.');
    assert.equal(first.metrics.model, 'gemini-4-helium');
    assert.deepEqual(hitModels, ['gemini-3.5-flash-lite', 'gemini-4-helium']);

    // Second call while primary is cooling down skips straight to healthy fallback
    hitModels.length = 0;
    const second = await gemini.chat({
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'Follow-up' }],
      timeoutMs: 30,
    });
    assert.equal(second.content, 'Fast fallback reply.');
    assert.equal(second.metrics.model, 'gemini-4-helium');
    assert.deepEqual(hitModels, ['gemini-4-helium']);
  } finally {
    gemini.clearModelCooldowns();
    global.fetch = originalFetch;
  }
});

test('15-model Free Tier fallback pipeline preserves accuracy tiers and fails over on 400 unsupported thinking config', async () => {
  assert.equal(gemini.FLASH_FALLBACK_ORDER.length, 15);
  assert.equal(gemini.PLANNER_FALLBACK_ORDER.length, 15);
  assert.equal(gemini.FLASH_FALLBACK_ORDER[0], 'gemini-4-helium');
  assert.equal(gemini.FLASH_FALLBACK_ORDER[1], 'gemini-3-flash-preview');
  assert.ok(gemini.FLASH_FALLBACK_ORDER.indexOf('gemini-4-hydrogen') < gemini.FLASH_FALLBACK_ORDER.indexOf('gemini-3.5-flash-lite'));
  assert.ok(gemini.FLASH_FALLBACK_ORDER.indexOf('gemini-3.1-flash-lite') < gemini.FLASH_FALLBACK_ORDER.indexOf('gemma-4-31b-it'));
  assert.ok(gemini.PLANNER_FALLBACK_ORDER.indexOf('gemma-4-26b-a4b-it') < gemini.PLANNER_FALLBACK_ORDER.indexOf('gemini-4-helium'),
    'Planner pool should exhaust high-RPD Flash-Lite and Gemma 4 buckets before touching precious Gemini 4 / Flash quotas');

  const originalFetch = global.fetch;
  const hitModels = [];
  global.fetch = async (url) => {
    const m = String(url).match(/models\/([^:]+):/)?.[1] || 'unknown';
    hitModels.push(m);
    if (m === 'gemma-4-31b-it') {
      return new Response(JSON.stringify({ error: { message: 'Thinking level is not supported for this model.' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    gemini.clearModelCooldowns();
    const out = await gemini.chat({
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemma-4-31b-it',
      messages: [{ role: 'user', content: 'Hi' }],
      fallbackOrder: ['gemma-4-31b-it', 'gemma-4-26b-a4b-it'],
    });
    assert.equal(out.metrics.model, 'gemma-4-26b-a4b-it');
    assert.deepEqual(hitModels, ['gemma-4-31b-it', 'gemma-4-26b-a4b-it']);
  } finally {
    gemini.clearModelCooldowns();
    global.fetch = originalFetch;
  }
});
