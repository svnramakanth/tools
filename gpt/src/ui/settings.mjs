export const MODEL_CATALOG = [
  {
    id: 'qwen2.5:3b',
    tier: 1,
    sizeLabel: '1.9 GB',
    shortLabel: 'Tier 1 · Fast Everyday (3B)',
    useCase: 'Quick everyday Q&A, greetings & short summaries (~5–15s)',
    tradeoff: 'Fastest speed (fits easily on entry-level GPUs), lighter depth on complex multi-scripture topics',
    recommendedCompute: 'gpu',
  },
  {
    id: 'gemma3:4b',
    tier: 2,
    sizeLabel: '3.3 GB',
    shortLabel: 'Tier 2 · Light Fluent Chat (4B)',
    useCase: 'Natural English phrasing for light discussions (~15–30s)',
    tradeoff: 'Mostly fits low-VRAM GPUs at 8K context; better wording than 3B',
    recommendedCompute: 'auto',
  },
  {
    id: 'qwen3:4b',
    tier: 2,
    sizeLabel: '2.5 GB',
    shortLabel: 'Tier 2 · Compact Thinking (4B)',
    useCase: 'Compact reasoning model with internal step-by-step thinking',
    tradeoff: 'Slower replies (~45–150s) because Qwen3 generates internal reasoning tokens first',
    recommendedCompute: 'auto',
  },
  {
    id: 'qwen2.5:7b',
    tier: 3,
    sizeLabel: '4.7 GB',
    shortLabel: 'Tier 3 · Deep Spiritual Analysis ★ Recommended (7B)',
    useCase: 'Multi-source spiritual questions, scripture comparisons & rich explanations',
    tradeoff: 'Much higher accuracy & nuance; uses GPU + system RAM (~30–160s per deep reply)',
    recommendedCompute: 'auto',
  },
  {
    id: 'qwen2.5:7b-instruct',
    tier: 3,
    sizeLabel: '4.7 GB',
    shortLabel: 'Tier 3 · Deep Strict Follow-Through (7B Instruct)',
    useCase: 'Tighter instruction adherence across structured prompts',
    tradeoff: 'Similar speed and RAM footprint to qwen2.5:7b',
    recommendedCompute: 'auto',
  },
  {
    id: 'llama3.1:8b',
    tier: 3,
    sizeLabel: '4.9 GB',
    shortLabel: 'Tier 3 · Fluent General 8B',
    useCase: 'Clear English storytelling & conversational dialogue',
    tradeoff: 'Needs ~5.5+ GB RAM/VRAM; slower on low-VRAM GPUs',
    recommendedCompute: 'auto',
  },
  {
    id: 'qwen3:8b',
    tier: 3,
    sizeLabel: '5.2 GB',
    shortLabel: 'Tier 3 · Heavy Reasoning 8B',
    useCase: 'Long internal chain-of-thought for multi-angle analysis',
    tradeoff: 'Slow on low-VRAM GPUs due to size + Qwen3 thinking tokens',
    recommendedCompute: 'cpu',
  },
  {
    id: 'qwen2.5:14b',
    tier: 4,
    sizeLabel: '9.0 GB',
    shortLabel: 'Tier 4 · Scholarly Maximum Depth (14B)',
    useCase: 'Deepest analysis of Sanskrit terms, subtle logic & all points in long discourses',
    tradeoff: 'Runs mostly on CPU + system RAM (~3–6 min per reply on CPU) — choose CPU or Auto',
    recommendedCompute: 'cpu',
  },
  {
    id: 'qwen3:14b-q4_K_M',
    tier: 4,
    sizeLabel: '9.3 GB',
    shortLabel: 'Tier 4 · Heavy Thinking 14B Q4',
    useCase: 'Maximum local reasoning depth with Qwen3 thinking',
    tradeoff: 'Very slow on laptops (~5+ min); best run in CPU + RAM mode',
    recommendedCompute: 'cpu',
  },
  {
    id: 'qwen3:14b-q8_0',
    tier: 4,
    sizeLabel: '15.7 GB',
    shortLabel: 'Tier 4 · Studio Precision 14B Q8',
    useCase: 'Near-uncompressed 14B precision for workstations with 24+ GB RAM',
    tradeoff: 'Slowest option (~6–10+ min on CPU); needs ~17 GB free memory',
    recommendedCompute: 'cpu',
  },
];

const MODEL_META_BY_ID = new Map(MODEL_CATALOG.map((entry) => [entry.id, entry]));

export function getModelMeta(modelTag) {
  const clean = String(modelTag || '').trim();
  const base = clean.replace(/:latest$/u, '');
  return MODEL_META_BY_ID.get(clean) || MODEL_META_BY_ID.get(base) || {
    id: clean,
    tier: 3,
    sizeLabel: 'Local',
    shortLabel: clean || 'Custom Local Model',
    useCase: 'Custom installed Ollama model',
    tradeoff: 'Speed depends on parameter size and GPU VRAM fit',
    recommendedCompute: 'auto',
  };
}

export function sortChatModelsByCapability(models = []) {
  return [...new Set((models || []).filter(Boolean))].sort((a, b) => {
    const idxA = MODEL_CATALOG.findIndex((m) => m.id === a || m.id === a.replace(/:latest$/u, ''));
    const idxB = MODEL_CATALOG.findIndex((m) => m.id === b || m.id === b.replace(/:latest$/u, ''));
    const rankA = idxA >= 0 ? idxA : 50;
    const rankB = idxB >= 0 ? idxB : 50;
    return rankA - rankB || a.localeCompare(b);
  });
}

export const CHAT_MODELS = MODEL_CATALOG.map((m) => m.id);

export const PROVIDERS = ['ollama', 'gemini'];

export const PROVIDER_OPTIONS = [
  {
    value: 'ollama',
    label: 'Local (Ollama)',
    short: 'Local',
    badge: 'Self-Hosted · $0',
    hint: 'Runs 100% offline on your laptop using Ollama + local GPU/RAM ($0 cost, complete local privacy).',
  },
  {
    value: 'gemini',
    label: 'Cloud (Gemini API)',
    short: 'Cloud',
    badge: 'Gemini API',
    hint: 'Uses your single Google AI Studio API key for fast cloud synthesis (~$0.003–$0.012/query on Tier 1; local PostgreSQL + bge-m3 vector search still stays on your laptop).',
  },
];

export const CLOUD_MODEL_CATALOG = [
  {
    id: 'gemini-3.5-flash-lite',
    tier: 1,
    quotaGroup: 'lite',
    freeRpd: 500,
    freeRpm: 15,
    sizeLabel: '500 RPD · 15 RPM · ~$0.004/q',
    shortLabel: 'Flash-Lite · 500/day Free ★ High Quota',
    useCase: 'High-volume Free Tier testing & light synthesis (~2–8s)',
    tradeoff: '500 req/day & 15 RPM free ($0.30 in / $2.50 out per 1M paid)',
    tierRequirement: 'Free Tier (500 RPD) or Tier 1',
  },
  {
    id: 'gemini-3.1-flash-lite',
    tier: 1,
    quotaGroup: 'lite',
    freeRpd: 500,
    freeRpm: 15,
    sizeLabel: '500 RPD · 15 RPM · ~1s',
    shortLabel: '3.1 Flash-Lite · 500/day Free (~1s)',
    useCase: 'Fast ~1s everyday answers & separate 500/day bucket (~1–2s)',
    tradeoff: 'Separate 500 req/day & 15 RPM free bucket ($0.30 in / $2.50 out per 1M paid)',
    tierRequirement: 'Free Tier (500 RPD) or Tier 1',
  },
  {
    id: 'gemini-flash-lite-latest',
    tier: 1,
    quotaGroup: 'lite',
    freeRpd: 500,
    freeRpm: 15,
    sizeLabel: '500 RPD · 15 RPM · ~1s',
    shortLabel: 'Flash-Lite Latest Alias · 500/day Free',
    useCase: 'Tracks Google latest Flash-Lite release (~1–2s)',
    tradeoff: 'Light reasoning; high Free Tier quota (shares Flash-Lite family cap)',
    tierRequirement: 'Free Tier (500 RPD) or Tier 1',
  },
  {
    id: 'gemini-3.1-flash-lite-preview',
    tier: 1,
    quotaGroup: 'lite',
    freeRpd: 500,
    freeRpm: 15,
    sizeLabel: '500 RPD · 15 RPM',
    shortLabel: '3.1 Flash-Lite Preview',
    useCase: 'Preview Flash-Lite build with separate endpoint',
    tradeoff: 'Preview stability; high Free Tier cap',
    tierRequirement: 'Free Tier or Tier 1',
  },
  {
    id: 'gemini-3-flash-preview',
    tier: 2,
    quotaGroup: 'flash',
    freeRpd: 20,
    freeRpm: 5,
    sizeLabel: '20 RPD · 5 RPM · ~$0.005/q',
    shortLabel: 'Gemini 3 Flash · Balanced ★ Best Quality Free',
    useCase: 'Daily Datta Swami GPT synthesis with sharp philosophical precision (~3–8s)',
    tradeoff: '20 req/day & 5 RPM on Free Tier ($0.50 in / $3.00 out per 1M paid)',
    tierRequirement: 'Free Tier (20 RPD) or Tier 1',
  },
  {
    id: 'gemini-3.8-flash',
    tier: 2,
    quotaGroup: 'flash',
    freeRpd: 20,
    freeRpm: 5,
    sizeLabel: '20 RPD · 5 RPM',
    shortLabel: 'Gemini 3.8 Flash · Separate 20/day Pool',
    useCase: 'Fast ~2–4s synthesis in its own separate 20 RPD Free Tier bucket',
    tradeoff: '20 req/day & 5 RPM on Free Tier (uses LOW reasoning level)',
    tierRequirement: 'Free Tier (20 RPD) or Tier 1',
  },
  {
    id: 'gemini-3.6-flash',
    tier: 2,
    quotaGroup: 'flash',
    freeRpd: 20,
    freeRpm: 5,
    sizeLabel: '20 RPD · 5 RPM',
    shortLabel: 'Gemini 3.6 Flash · Separate 20/day Pool',
    useCase: 'Additional 20 RPD Free Tier Flash bucket when others hit limits',
    tradeoff: '20 req/day & 5 RPM on Free Tier; may experience preview demand spikes',
    tierRequirement: 'Free Tier (20 RPD) or Tier 1',
  },
  {
    id: 'gemini-3.7-flash',
    tier: 2,
    quotaGroup: 'flash',
    freeRpd: 20,
    freeRpm: 5,
    sizeLabel: '20 RPD · 5 RPM',
    shortLabel: 'Gemini 3.7 Flash',
    useCase: 'Additional Flash generation variant',
    tradeoff: 'Preview Flash quota; check AI Studio Rate Limits for live RPD',
    tierRequirement: 'Free Tier or Tier 1',
  },
  {
    id: 'gemini-3.5-flash',
    tier: 2,
    quotaGroup: 'flash',
    freeRpd: 20,
    freeRpm: 5,
    sizeLabel: '20 RPD · 5 RPM',
    shortLabel: 'Gemini 3.5 Flash',
    useCase: 'Mid-generation Flash model',
    tradeoff: 'Preview Flash quota (~20 RPD Free Tier)',
    tierRequirement: 'Free Tier or Tier 1',
  },
  {
    id: 'gemini-flash-latest',
    tier: 2,
    quotaGroup: 'flash',
    freeRpd: 20,
    freeRpm: 5,
    sizeLabel: '20 RPD · 5 RPM',
    shortLabel: 'Gemini Flash Latest Alias',
    useCase: 'Tracks Google latest Flash release',
    tradeoff: 'Same tight ~20 RPD Free Tier ceiling as Gemini 3 Flash',
    tierRequirement: 'Free Tier or Tier 1',
  },
  {
    id: 'gemini-pro-latest',
    tier: 3,
    quotaGroup: 'pro',
    freeRpd: 0,
    freeRpm: 0,
    sizeLabel: 'Tier 1 Billing · ~$0.021/q',
    shortLabel: 'Pro Latest · Deepest Reasoning',
    useCase: 'Deepest analysis of Sanskrit terms, contradictions & complex multi-passage answers',
    tradeoff: '0 Free Tier quota (returns 429 without billing); $2.00 in / $12.00 out per 1M',
    tierRequirement: 'Pay-As-You-Go Tier 1 Required',
  },
  {
    id: 'gemini-3.1-pro-preview',
    tier: 3,
    quotaGroup: 'pro',
    freeRpd: 0,
    freeRpm: 0,
    sizeLabel: 'Tier 1 Billing · ~$0.021/q',
    shortLabel: 'Gemini 3.1 Pro Preview',
    useCase: 'Flagship Pro preview reasoning',
    tradeoff: '0 Free Tier quota (requires Tier 1 Billing); $2.00 in / $12.00 out per 1M',
    tierRequirement: 'Pay-As-You-Go Tier 1 Required',
  },
  {
    id: 'gemini-4-hydrogen',
    tier: 3,
    quotaGroup: 'gen4',
    freeRpd: null,
    freeRpm: null,
    sizeLabel: 'Gemini 4 Preview',
    shortLabel: 'Gemini 4 Hydrogen',
    useCase: 'Next-generation experimental Gemini 4 model on your key',
    tradeoff: 'Check AI Studio Rate Limits for live quota / billing eligibility',
    tierRequirement: 'Experimental / Check AI Studio',
  },
  {
    id: 'gemini-4-carbon',
    tier: 3,
    quotaGroup: 'gen4',
    freeRpd: 0,
    freeRpm: 0,
    sizeLabel: 'Gemini 4 · Tier 1',
    shortLabel: 'Gemini 4 Carbon',
    useCase: 'Gemini 4 Carbon reasoning tier',
    tradeoff: '0 Free Tier quota on test key (requires Tier 1 Billing)',
    tierRequirement: 'Pay-As-You-Go Tier 1 Required',
  },
  {
    id: 'gemini-4-neon',
    tier: 3,
    quotaGroup: 'gen4',
    freeRpd: 0,
    freeRpm: 0,
    sizeLabel: 'Gemini 4 · Tier 1',
    shortLabel: 'Gemini 4 Neon',
    useCase: 'Gemini 4 Neon tier',
    tradeoff: '0 Free Tier quota on test key (requires Tier 1 Billing)',
    tierRequirement: 'Pay-As-You-Go Tier 1 Required',
  },
];

const CLOUD_META_BY_ID = new Map(CLOUD_MODEL_CATALOG.map((entry) => [entry.id, entry]));

export function getCloudModelMeta(modelId) {
  const clean = String(modelId || '').trim();
  return CLOUD_META_BY_ID.get(clean) || {
    id: clean,
    tier: 2,
    quotaGroup: /pro|carbon|neon|omni/iu.test(clean) ? 'pro' : /lite/iu.test(clean) ? 'lite' : 'flash',
    freeRpd: /lite/iu.test(clean) ? 500 : /flash/iu.test(clean) ? 20 : null,
    freeRpm: /lite/iu.test(clean) ? 15 : /flash/iu.test(clean) ? 5 : null,
    sizeLabel: /lite/iu.test(clean) ? 'Flash-Lite (~500 RPD)' : /flash/iu.test(clean) ? 'Flash (~20 RPD)' : 'Check AI Studio',
    shortLabel: clean || 'Gemini Cloud Model',
    useCase: 'Available Gemini text-chat model on your API key',
    tradeoff: 'Check aistudio.google.com/rate-limit for exact project RPM/RPD',
    tierRequirement: /pro/iu.test(clean) ? 'Tier 1 Billing' : 'Free Tier or Tier 1',
  };
}

export const CLOUD_MODELS = CLOUD_MODEL_CATALOG.map((m) => m.id);

export const HARDWARE_OPTIONS = [
  {
    value: 'auto',
    label: 'Auto (GPU + RAM)',
    short: 'Auto · Smart Mix',
    hint: 'Automatically puts what fits onto GPU and overflows cleanly to system RAM — best everyday choice.',
  },
  {
    value: 'gpu',
    label: 'GPU Preferred (Fastest)',
    short: 'GPU · Fastest',
    hint: 'Forces layers onto GPU VRAM for fastest word streaming (~45+ tok/s on 3B). Heavy 7B–14B models may fail or spill if VRAM is full.',
  },
  {
    value: 'cpu',
    label: 'CPU + System RAM (Safe / 14B)',
    short: 'CPU · High RAM',
    hint: 'Runs purely on CPU + system RAM, freeing GPU memory cleanly. Slower (~3–8 tok/s) but handles big 7B–14B models reliably.',
  },
];

export const CONTEXT_OPTIONS = [8192, 12288, 16384, 32768];
export const TEMPERATURE_PRESETS = [
  { value: 0.5, label: 'Balanced · 0.5', description: 'Natural ChatGPT synthesis grounded across multiple teachings' },
  { value: 0.3, label: 'Focused · 0.3', description: 'Conservative synthesis closely following source wording' },
  { value: 0.7, label: 'Expressive · 0.7', description: 'Richer elaboration connecting concepts and examples' },
  { value: 0.1, label: 'Exact Quotes · 0.1', description: 'Word-for-word corpus quotes only — zero paraphrasing' },
];

export const INDEX_PRESETS = [
  {
    id: 'default-local-5433',
    label: 'Default Local Index (:5433 · universal_qa_index · BGE-M3)',
    port: 5433,
    database: 'universal_qa_index',
    user: 'spiritual_gpt_index_reader',
    embeddingModel: 'bge-m3',
  },
  {
    id: 'local-snapshot-5434',
    label: 'Secondary Local Index (:5434 · BGE-M3 · read-only role)',
    port: 5434,
    database: 'postgres',
    user: 'spiritual_gpt_index_reader',
    embeddingModel: 'bge-m3',
  },
];

export const DEFAULT_SETTINGS = {
  indexConnection: { connectionString: '', host: '127.0.0.1', port: 5433, user: 'spiritual_gpt_index_reader', password: '', database: 'universal_qa_index', sslMode: 'disable' },
  chatConnection: { connectionString: '', host: '127.0.0.1', port: 5433, user: 'spiritual_gpt_app', password: '', database: 'spiritual_gpt', sslMode: 'disable' },
  provider: 'ollama',
  ollamaBaseUrl: 'http://127.0.0.1:11434', embeddingModel: 'bge-m3', chatModel: '',
  cloudModel: 'gemini-3-flash-preview', geminiApiKey: '', clearGeminiApiKey: false, hasGeminiApiKey: false,
  contextTokens: 16384, responseTemperature: 0.5, hardwarePreference: 'auto', unloadAfterTurn: false,
};

function migrateLegacyIndexConnection(connection) {
  if (connection.database === 'universal_qa_source' && connection.user === 'semantic_qa_reader') {
    return { ...connection, database: 'universal_qa_index', user: 'spiritual_gpt_index_reader', password: '', connectionString: '' };
  }
  return connection;
}

export function mergeSettings(value = {}, current = DEFAULT_SETTINGS) {
  const requestedProvider = String(value.provider ?? current.provider ?? 'ollama');
  const requestedCloud = String(value.cloudModel ?? current.cloudModel ?? DEFAULT_SETTINGS.cloudModel).trim();
  const requestedContext = Number(value.contextTokens ?? current.contextTokens);
  const requestedHardware = String(value.hardwarePreference ?? current.hardwarePreference ?? 'auto');
  const clearedKey = Boolean(value.clearGeminiApiKey);
  const nextHasKey = clearedKey
    ? false
    : Boolean(String(value.geminiApiKey || '').trim() || value.hasGeminiApiKey || current.hasGeminiApiKey);
  return {
    ...DEFAULT_SETTINGS, ...current, ...value,
    provider: PROVIDERS.includes(requestedProvider) ? requestedProvider : DEFAULT_SETTINGS.provider,
    cloudModel: (CLOUD_MODELS.includes(requestedCloud) || /^gemini-[a-z0-9._-]+$/iu.test(requestedCloud)) ? requestedCloud : DEFAULT_SETTINGS.cloudModel,
    geminiApiKey: clearedKey ? '' : String(value.geminiApiKey ?? current.geminiApiKey ?? ''),
    clearGeminiApiKey: clearedKey,
    hasGeminiApiKey: nextHasKey,
    hardwarePreference: HARDWARE_OPTIONS.some((h) => h.value === requestedHardware) ? requestedHardware : DEFAULT_SETTINGS.hardwarePreference,
    contextTokens: CONTEXT_OPTIONS.includes(requestedContext) ? requestedContext : DEFAULT_SETTINGS.contextTokens,
    responseTemperature: TEMPERATURE_PRESETS.some((preset) => preset.value === Number(value.responseTemperature ?? current.responseTemperature))
      ? Number(value.responseTemperature ?? current.responseTemperature) : DEFAULT_SETTINGS.responseTemperature,
    unloadAfterTurn: value.unloadAfterTurn == null ? Boolean(current.unloadAfterTurn) : Boolean(value.unloadAfterTurn),
    indexConnection: migrateLegacyIndexConnection({ ...DEFAULT_SETTINGS.indexConnection, ...(current.indexConnection || {}), ...(value.indexConnection || {}) }),
    chatConnection: { ...DEFAULT_SETTINGS.chatConnection, ...(current.chatConnection || {}), ...(value.chatConnection || {}) },
  };
}

export function stripSecrets(settings) {
  const hasGeminiApiKey = Boolean(String(settings?.geminiApiKey || '').trim() || settings?.hasGeminiApiKey);
  return {
    ...settings,
    geminiApiKey: '',
    clearGeminiApiKey: false,
    hasGeminiApiKey,
    indexConnection: { ...settings.indexConnection, password: '', connectionString: '' },
    chatConnection: { ...settings.chatConnection, password: '', connectionString: '' },
  };
}
