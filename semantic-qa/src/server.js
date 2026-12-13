const path = require('node:path');
const fsp = require('node:fs/promises');
const { requireToolDep } = require('../requireToolDep');
const { registerSemanticQaRoutes } = require('./registerRoutes');
const { applyLocalApiAuth, isLoopbackHost } = require('../../src/localAuth');

const express = requireToolDep('express');
const app = express();
const port = Number(process.env.PORT || 8790);
const host = process.env.HOST || '127.0.0.1';
const websiteSnapshot = process.env.SEMANTIC_QA_LOCAL_WEBSITE_SNAPSHOT === '1';
if (websiteSnapshot && !isLoopbackHost(host)) throw new Error('The restored corpus can only run on a loopback host.');
const publicDir = websiteSnapshot && process.env.SEMANTIC_QA_LOCAL_STATIC_DIR
  ? path.resolve(process.env.SEMANTIC_QA_LOCAL_STATIC_DIR)
  : path.join(__dirname, '..', 'public');
const indexPath = path.join(publicDir, 'index.html');

applyLocalApiAuth(app, { apiPrefixes: ['/api'], host, toolName: 'semantic-qa' });
registerSemanticQaRoutes(app, { basePath: '/api' });
app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'API endpoint not found.' }));
app.use(express.static(publicDir));
app.get(/.*/, async (_req, res) => {
  try {
    await fsp.access(indexPath);
    res.sendFile('index.html', { root: publicDir });
  } catch {
    res.status(503).send('UI not built. Run `npm run build` for production, or `npm run dev` for local development.');
  }
});

const server = app.listen(port, host, () => {
  const shownHost = host === '127.0.0.1' ? 'localhost' : host;
  if (!['127.0.0.1', '::1'].includes(host)) console.warn(`WARNING: semantic-qa is listening on non-loopback host ${host}.`);
  console.log(`semantic-qa running on http://${shownHost}:${port}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down semantic-qa...`);
  server.close(() => process.exit(0));
}

process.on('uncaughtException', (err) => {
  console.error('[semantic-qa] Uncaught exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[semantic-qa] Unhandled rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
