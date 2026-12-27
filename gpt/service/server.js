const { createAskServiceApp, sanitizeError } = require('./app');

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function start() {
  const { app, corpus } = createAskServiceApp({
    token: requiredEnv('USP_ASK_TOKEN'),
    indexConnection: requiredEnv('USP_ASK_INDEX_URL'),
    geminiApiKey: requiredEnv('GEMINI_API_KEY'),
    embedServiceUrl: requiredEnv('USP_SEARCH_URL'),
    embedServiceToken: requiredEnv('USP_SEARCH_TOKEN'),
    cloudModel: String(process.env.USP_ASK_CLOUD_MODEL || 'gemini-3-flash-preview').trim(),
    plannerModel: String(process.env.USP_ASK_PLANNER_MODEL || '').trim(),
    contextTokens: Number(process.env.USP_ASK_CONTEXT_TOKENS || 32768),
    minSimilarity: process.env.USP_ASK_MIN_SIMILARITY != null && process.env.USP_ASK_MIN_SIMILARITY !== ''
      ? Number(process.env.USP_ASK_MIN_SIMILARITY)
      : null,
    maxConcurrent: Number(process.env.USP_ASK_MAX_CONCURRENT || 2),
    maxQueue: Number(process.env.USP_ASK_MAX_QUEUE || 8),
  });

  const port = Number(process.env.PORT || 8795);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Datta Swami GPT service (usp-ask) listening on 0.0.0.0:${port} (cloud-only)`);
  });

  const shutdown = () => {
    server.close(() => {
      void corpus.close().finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

try {
  start();
} catch (error) {
  console.error('usp-ask failed to start:', sanitizeError(error));
  process.exit(1);
}
