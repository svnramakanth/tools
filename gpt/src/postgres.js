const { requireToolDep } = require('../requireToolDep');
const { Pool } = requireToolDep('pg');

function resolveSsl(connection = {}) {
  let host = String(connection.host || '').toLowerCase();
  let sslMode = String(connection.sslMode || '').toLowerCase();
  if (String(connection.connectionString || '').trim()) {
    try {
      const parsed = new URL(String(connection.connectionString).trim());
      if (parsed.hostname) host = parsed.hostname.toLowerCase();
      const urlSsl = parsed.searchParams.get('sslmode');
      if (urlSsl) sslMode = urlSsl.toLowerCase();
    } catch { /* Fall back to explicit connection fields. */ }
  }
  const effectiveSslMode = sslMode || 'prefer';
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  if (effectiveSslMode === 'disable' || (effectiveSslMode === 'prefer' && loopback)) return false;
  return effectiveSslMode === 'verify-full' ? { rejectUnauthorized: true } : { rejectUnauthorized: false };
}

function poolConfig(connection = {}, { readOnly = false, applicationName = 'local-corpus-gpt' } = {}) {
  const ssl = resolveSsl(connection);
  const common = {
    max: readOnly ? 4 : 6,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 10000,
    application_name: applicationName,
    ...(readOnly ? { options: '-c default_transaction_read_only=on -c statement_timeout=15000' } : {}),
  };
  if (String(connection.connectionString || '').trim()) {
    return { ...common, connectionString: String(connection.connectionString).trim(), ssl };
  }
  return {
    ...common,
    host: String(connection.host || '127.0.0.1'),
    port: Number(connection.port || 5432),
    user: String(connection.user || ''),
    password: String(connection.password || ''),
    database: String(connection.database || 'postgres'),
    ssl,
  };
}

function connectionFingerprint(connection = {}) {
  return JSON.stringify({
    connectionString: connection.connectionString || '', host: connection.host || '', port: connection.port || 5432,
    user: connection.user || '', password: connection.password || '', database: connection.database || '', sslMode: connection.sslMode || '',
  });
}

class ConfigurablePool {
  constructor(options = {}) {
    this.options = options;
    this.pool = null;
    this.fingerprint = '';
    this.configuring = Promise.resolve();
  }

  async configure(connection) {
    const run = this.configuring.then(async () => {
      const next = connectionFingerprint(connection);
      if (this.pool && next === this.fingerprint) return this.pool;
      const previous = this.pool;
      const created = new Pool(poolConfig(connection, this.options));
      created.on('error', (err) => {
        console.warn('[pg-pool] idle client error:', err?.code || err?.message || 'connection reset');
      });
      this.pool = created;
      this.fingerprint = next;
      if (previous) await previous.end().catch(() => undefined);
      return created;
    });
    this.configuring = run.catch(() => undefined);
    return run;
  }

  async close() {
    await this.configuring.catch(() => undefined);
    const current = this.pool;
    this.pool = null;
    this.fingerprint = '';
    if (current) await current.end().catch(() => undefined);
  }
}

module.exports = { poolConfig, ConfigurablePool };
