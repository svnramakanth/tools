const crypto = require('node:crypto');
const { ConfigurablePool } = require('./postgres');

function id() { return crypto.randomUUID(); }
function titleFromMessage(value) {
  const compact = String(value || '').replace(/\s+/gu, ' ').trim();
  return compact.length > 72 ? `${compact.slice(0, 69).trim()}…` : compact || 'New conversation';
}

function isPlaceholderTitle(value) {
  const clean = String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
  return !clean
    || clean === 'new conversation'
    || /^(?:hi|hello|hey|namaste|namaskaram|good (?:morning|afternoon|evening|night)|how are you(?: doing)?|can we talk|i want to talk|who are you|what can you do)[!.,?\s]*$/iu.test(clean);
}

class GptStore {
  constructor() {
    this.holder = new ConfigurablePool({ applicationName: 'local-corpus-gpt-chat' });
    this.initializedFingerprint = '';
    this.initializing = null;
  }

  async configure(connection) { return this.holder.configure(connection); }

  async initialize(connection) {
    const pool = await this.configure(connection);
    const fingerprint = this.holder.fingerprint;
    if (this.initializedFingerprint === fingerprint && fingerprint) {
      return this.health();
    }
    if (!this.initializing) {
      this.initializing = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS gpt.conversations (
            id text PRIMARY KEY,
            title text NOT NULL,
            memory jsonb NOT NULL DEFAULT '{}'::jsonb,
            model_tag text,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS gpt.turns (
            id text PRIMARY KEY,
            conversation_id text NOT NULL REFERENCES gpt.conversations(id) ON DELETE CASCADE,
            status text NOT NULL,
            objective jsonb,
            probes jsonb NOT NULL DEFAULT '[]'::jsonb,
            model_tag text,
            model_digest text,
            model_options jsonb NOT NULL DEFAULT '{}'::jsonb,
            corpus_fingerprint jsonb,
            stats jsonb NOT NULL DEFAULT '{}'::jsonb,
            error text,
            created_at timestamptz NOT NULL DEFAULT now(),
            finished_at timestamptz
          );
          CREATE INDEX IF NOT EXISTS gpt_turns_conversation_id
            ON gpt.turns (conversation_id);
          CREATE TABLE IF NOT EXISTS gpt.messages (
            id text PRIMARY KEY,
            conversation_id text NOT NULL REFERENCES gpt.conversations(id) ON DELETE CASCADE,
            turn_id text REFERENCES gpt.turns(id) ON DELETE CASCADE,
            role text NOT NULL CHECK (role IN ('user', 'assistant')),
            content text NOT NULL,
            status text NOT NULL DEFAULT 'complete',
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS gpt_messages_conversation_created
            ON gpt.messages (conversation_id, created_at, id);
          CREATE INDEX IF NOT EXISTS gpt_messages_turn_id
            ON gpt.messages (turn_id);
          CREATE TABLE IF NOT EXISTS gpt.evidence (
            id text PRIMARY KEY,
            turn_id text NOT NULL REFERENCES gpt.turns(id) ON DELETE CASCADE,
            evidence_key text NOT NULL,
            citation_number integer,
            source_id text NOT NULL,
            source_group text,
            passage_index integer NOT NULL,
            start_offset integer NOT NULL,
            end_offset integer NOT NULL,
            excerpt text NOT NULL,
            title text,
            metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
            locator jsonb NOT NULL DEFAULT '{}'::jsonb,
            channels jsonb NOT NULL DEFAULT '[]'::jsonb,
            scores jsonb NOT NULL DEFAULT '{}'::jsonb,
            adjudication jsonb NOT NULL DEFAULT '{}'::jsonb,
            cited boolean NOT NULL DEFAULT false,
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (turn_id, evidence_key)
          );
          CREATE TABLE IF NOT EXISTS gpt.settings (
            key text PRIMARY KEY,
            value jsonb NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS gpt.benchmark_runs (
            id text PRIMARY KEY,
            model_tag text NOT NULL,
            model_digest text,
            status text NOT NULL,
            seeds jsonb NOT NULL DEFAULT '[]'::jsonb,
            metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
            recommendation text,
            created_at timestamptz NOT NULL DEFAULT now(),
            finished_at timestamptz
          );
          CREATE TABLE IF NOT EXISTS gpt.cloud_usage (
            id text PRIMARY KEY,
            turn_id text,
            model text NOT NULL,
            kind text NOT NULL DEFAULT 'chat',
            status_code integer NOT NULL DEFAULT 200,
            prompt_tokens integer NOT NULL DEFAULT 0,
            output_tokens integer NOT NULL DEFAULT 0,
            estimated_cost_usd double precision NOT NULL DEFAULT 0,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS gpt_cloud_usage_created
            ON gpt.cloud_usage (created_at);
          CREATE INDEX IF NOT EXISTS gpt_cloud_usage_turn_id
            ON gpt.cloud_usage (turn_id);
        `);
        this.initializedFingerprint = fingerprint;
      })().finally(() => {
        this.initializing = null;
      });
    }
    await this.initializing;
    return this.health();
  }

  pool() {
    if (!this.holder.pool) throw new Error('Conversation database is not configured');
    return this.holder.pool;
  }

  async health() {
    const result = await this.pool().query(`SELECT current_database() AS database, current_user AS "user",
      to_regclass('gpt.conversations') IS NOT NULL AS initialized`);
    return result.rows[0];
  }

  async persistSettings(value) {
    await this.pool().query(`INSERT INTO gpt.settings (key, value) VALUES ('runtime', $1::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(value)]);
  }

  async loadSettings() {
    const result = await this.pool().query(`SELECT value FROM gpt.settings WHERE key = 'runtime'`);
    return result.rows[0]?.value || null;
  }

  async listConversations({ query = '' } = {}) {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) {
      const result = await this.pool().query(`
        SELECT c.id, c.title, c.model_tag AS "modelTag", c.created_at AS "createdAt", c.updated_at AS "updatedAt",
               count(m.id)::integer AS "messageCount"
        FROM gpt.conversations c LEFT JOIN gpt.messages m ON m.conversation_id = c.id
        GROUP BY c.id ORDER BY c.updated_at DESC
      `);
      return result.rows;
    }
    const pattern = `%${cleanQuery.replace(/[\\%_]/gu, '\\$&')}%`;
    const result = await this.pool().query(`
      SELECT c.id, c.title, c.model_tag AS "modelTag", c.created_at AS "createdAt", c.updated_at AS "updatedAt",
             count(m.id)::integer AS "messageCount"
      FROM gpt.conversations c LEFT JOIN gpt.messages m ON m.conversation_id = c.id
      WHERE c.title ILIKE $1 ESCAPE '\\'
         OR EXISTS (
           SELECT 1 FROM gpt.messages ms
           WHERE ms.conversation_id = c.id AND ms.content ILIKE $1 ESCAPE '\\'
         )
      GROUP BY c.id ORDER BY c.updated_at DESC
    `, [pattern]);
    return result.rows;
  }

  async createConversation(title = 'New conversation') {
    const conversationId = id();
    const result = await this.pool().query(`INSERT INTO gpt.conversations (id, title) VALUES ($1, $2)
      RETURNING id, title, created_at AS "createdAt", updated_at AS "updatedAt"`, [conversationId, titleFromMessage(title)]);
    return result.rows[0];
  }

  async renameConversation(conversationId, title) {
    const result = await this.pool().query(`UPDATE gpt.conversations SET title = $2, updated_at = now() WHERE id = $1
      RETURNING id, title, updated_at AS "updatedAt"`, [conversationId, titleFromMessage(title)]);
    if (!result.rows[0]) throw Object.assign(new Error('Conversation not found'), { statusCode: 404 });
    return result.rows[0];
  }

  async deleteConversation(conversationId) {
    const result = await this.pool().query('DELETE FROM gpt.conversations WHERE id = $1 RETURNING id', [conversationId]);
    if (!result.rows[0]) throw Object.assign(new Error('Conversation not found'), { statusCode: 404 });
    return { id: conversationId };
  }

  async getConversation(conversationId) {
    const conversation = await this.pool().query(`SELECT id, title, memory, model_tag AS "modelTag",
      created_at AS "createdAt", updated_at AS "updatedAt" FROM gpt.conversations WHERE id = $1`, [conversationId]);
    if (!conversation.rows[0]) throw Object.assign(new Error('Conversation not found'), { statusCode: 404 });
    const messages = await this.pool().query(`
      SELECT m.id, m.turn_id AS "turnId", m.role, m.content, m.status, m.created_at AS "createdAt",
             CASE WHEN m.role = 'assistant'
                  THEN coalesce((SELECT t.stats FROM gpt.turns t WHERE t.id = m.turn_id), '{}'::jsonb)
                  ELSE '{}'::jsonb END AS "researchDetails",
             CASE WHEN m.role = 'assistant'
                  THEN coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'id', e.id, 'key', e.evidence_key, 'citationNumber', e.citation_number,
                    'sourceId', e.source_id, 'sourceGroup', e.source_group, 'passageIndex', e.passage_index,
                    'start', e.start_offset, 'end', e.end_offset, 'excerpt', e.excerpt, 'title', e.title,
                    'metadata', e.metadata, 'locator', e.locator, 'channels', e.channels, 'scores', e.scores,
                    'adjudication', e.adjudication, 'cited', e.cited
                  ) ORDER BY e.citation_number NULLS LAST, e.evidence_key)
                  FROM gpt.evidence e WHERE e.turn_id = m.turn_id), '[]'::jsonb)
                  ELSE '[]'::jsonb END AS sources
      FROM gpt.messages m WHERE m.conversation_id = $1 ORDER BY m.created_at, m.id
    `, [conversationId]);
    return { ...conversation.rows[0], messages: messages.rows };
  }

  async recentContext(conversationId) {
    const conversation = await this.pool().query('SELECT memory FROM gpt.conversations WHERE id = $1', [conversationId]);
    if (!conversation.rows[0]) throw Object.assign(new Error('Conversation not found'), { statusCode: 404 });
    const messages = await this.pool().query(`SELECT role, content FROM gpt.messages
      WHERE conversation_id = $1 AND status = 'complete' ORDER BY created_at DESC, id DESC LIMIT 20`, [conversationId]);
    const evidence = await this.pool().query(`
      SELECT e.evidence_key AS "key", e.source_id AS "sourceId", e.source_group AS "sourceGroup",
             e.passage_index AS "passageIndex", e.start_offset AS start, e.end_offset AS "end",
             e.excerpt, e.title, e.metadata
      FROM gpt.evidence e JOIN gpt.turns t ON t.id = e.turn_id
      WHERE t.conversation_id = $1 AND e.cited ORDER BY e.created_at DESC LIMIT 12
    `, [conversationId]);
    return { memory: conversation.rows[0].memory || {}, messages: messages.rows.reverse(), priorEvidence: evidence.rows };
  }

  async beginTurn(conversationId, question, { reuseUserMessage = false } = {}) {
    const client = await this.pool().connect();
    const turnId = id();
    const userMessageId = reuseUserMessage ? null : id();
    try {
      await client.query('BEGIN');
      const conversation = await client.query('SELECT title FROM gpt.conversations WHERE id = $1 FOR UPDATE', [conversationId]);
      if (!conversation.rows[0]) throw Object.assign(new Error('Conversation not found'), { statusCode: 404 });
      await client.query(`INSERT INTO gpt.turns (id, conversation_id, status) VALUES ($1, $2, 'running')`, [turnId, conversationId]);
      if (reuseUserMessage) {
        // Restore the latest user message status to 'complete' if retrying a previously failed/cancelled turn.
        await client.query(`
          UPDATE gpt.messages SET status = 'complete'
          WHERE id = (
            SELECT id FROM gpt.messages
            WHERE conversation_id = $1 AND role = 'user'
            ORDER BY created_at DESC, id DESC LIMIT 1
          ) AND status <> 'complete'
        `, [conversationId]);
        await client.query('UPDATE gpt.conversations SET updated_at = now() WHERE id = $1', [conversationId]);
      } else {
        await client.query(`INSERT INTO gpt.messages (id, conversation_id, turn_id, role, content)
          VALUES ($1, $2, $3, 'user', $4)`, [userMessageId, conversationId, turnId, question]);
        const count = await client.query(`SELECT count(*)::integer AS count FROM gpt.messages WHERE conversation_id = $1`, [conversationId]);
        if (Number(count.rows[0].count) === 1) {
          await client.query('UPDATE gpt.conversations SET title = $2, updated_at = now() WHERE id = $1', [conversationId, titleFromMessage(question)]);
        } else {
          await client.query('UPDATE gpt.conversations SET updated_at = now() WHERE id = $1', [conversationId]);
        }
      }
      await client.query('COMMIT');
      return { turnId, userMessageId };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async updateTurn(turnId, fields = {}) {
    await this.pool().query(`UPDATE gpt.turns SET objective = coalesce($2::jsonb, objective), probes = coalesce($3::jsonb, probes),
      model_tag = coalesce($4, model_tag), model_digest = coalesce($5, model_digest), model_options = coalesce($6::jsonb, model_options),
      corpus_fingerprint = coalesce($7::jsonb, corpus_fingerprint), stats = coalesce($8::jsonb, stats)
      WHERE id = $1`, [turnId, fields.objective ? JSON.stringify(fields.objective) : null,
      fields.probes ? JSON.stringify(fields.probes) : null, fields.modelTag || null, fields.modelDigest || null,
      fields.modelOptions ? JSON.stringify(fields.modelOptions) : null,
      fields.corpusFingerprint ? JSON.stringify(fields.corpusFingerprint) : null,
      fields.stats ? JSON.stringify(fields.stats) : null]);
  }

  async completeTurn({ turnId, conversationId, answer, memory, modelTag, evidence, stats, suggestedTitle = '', originalQuestion = '' }) {
    const client = await this.pool().connect();
    const assistantMessageId = id();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO gpt.messages (id, conversation_id, turn_id, role, content)
        VALUES ($1, $2, $3, 'assistant', $4)`, [assistantMessageId, conversationId, turnId, answer]);
      if ((evidence || []).length) {
        const rows = evidence.map((item) => ({
          id: id(), evidenceKey: item.key, citationNumber: item.citationNumber || null,
          sourceId: item.sourceId, sourceGroup: item.sourceGroup || null, passageIndex: item.passageIndex,
          startOffset: item.start, endOffset: item.end, excerpt: item.excerpt, title: item.title || null,
          metadata: item.metadata || {}, locator: item.locator || {}, channels: item.channels || [],
          scores: item.scores || {}, adjudication: item.adjudication || {}, cited: Boolean(item.cited),
        }));
        await client.query(`INSERT INTO gpt.evidence
          (id, turn_id, evidence_key, citation_number, source_id, source_group, passage_index, start_offset, end_offset,
           excerpt, title, metadata, locator, channels, scores, adjudication, cited)
          SELECT row.id, $1, row."evidenceKey", row."citationNumber", row."sourceId", row."sourceGroup",
                 row."passageIndex", row."startOffset", row."endOffset", row.excerpt, row.title,
                 row.metadata, row.locator, row.channels, row.scores, row.adjudication, row.cited
          FROM jsonb_to_recordset($2::jsonb) AS row(
            id text, "evidenceKey" text, "citationNumber" integer, "sourceId" text, "sourceGroup" text,
            "passageIndex" integer, "startOffset" integer, "endOffset" integer, excerpt text, title text,
            metadata jsonb, locator jsonb, channels jsonb, scores jsonb, adjudication jsonb, cited boolean
          )`, [turnId, JSON.stringify(rows)]);
      }
      await client.query(`UPDATE gpt.turns SET status = 'complete', stats = $2::jsonb, finished_at = now() WHERE id = $1`, [turnId, JSON.stringify(stats || {})]);
      const cleanSuggested = String(suggestedTitle || '').trim();
      let nextTitle = null;
      if (cleanSuggested && !isPlaceholderTitle(cleanSuggested)) {
        const current = await client.query('SELECT title FROM gpt.conversations WHERE id = $1', [conversationId]);
        const currentTitle = current.rows[0]?.title || '';
        const rawFirstTitle = originalQuestion ? titleFromMessage(originalQuestion) : '';
        if (current.rows[0] && (isPlaceholderTitle(currentTitle) || currentTitle.endsWith('…') || (rawFirstTitle && currentTitle === rawFirstTitle))) {
          nextTitle = titleFromMessage(cleanSuggested);
        }
      }
      if (nextTitle) {
        await client.query(`UPDATE gpt.conversations SET title = $2, memory = $3::jsonb, model_tag = $4, updated_at = now() WHERE id = $1`,
          [conversationId, nextTitle, JSON.stringify(memory || {}), modelTag]);
      } else {
        await client.query(`UPDATE gpt.conversations SET memory = $2::jsonb, model_tag = $3, updated_at = now() WHERE id = $1`,
          [conversationId, JSON.stringify(memory || {}), modelTag]);
      }
      await client.query('COMMIT');
      return { assistantMessageId, ...(nextTitle ? { title: nextTitle } : {}) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async failTurn(turnId, status, error) {
    await this.pool().query(`UPDATE gpt.turns SET status = $2, error = $3, finished_at = now() WHERE id = $1`,
      [turnId, status, String(error || '').slice(0, 4000)]);
    await this.pool().query(`UPDATE gpt.messages SET status = $2 WHERE turn_id = $1 AND role = 'user'`, [turnId, status]);
  }

  async turnQuestion(turnId, conversationId) {
    const direct = await this.pool().query(`SELECT content FROM gpt.messages WHERE turn_id = $1 AND role = 'user' LIMIT 1`, [turnId]);
    if (direct.rows[0]?.content) return direct.rows[0].content;
    return this.latestUserQuestion(conversationId);
  }

  async latestUserQuestion(conversationId) {
    const result = await this.pool().query(`SELECT content FROM gpt.messages WHERE conversation_id = $1 AND role = 'user'
      ORDER BY created_at DESC, id DESC LIMIT 1`, [conversationId]);
    if (!result.rows[0]) throw Object.assign(new Error('No user message to regenerate'), { statusCode: 409 });
    return result.rows[0].content;
  }

  async turnConversation(turnId) {
    const result = await this.pool().query(`SELECT conversation_id AS "conversationId" FROM gpt.turns WHERE id = $1`, [turnId]);
    if (!result.rows[0]) throw Object.assign(new Error('Turn not found'), { statusCode: 404 });
    return result.rows[0].conversationId;
  }

  async truncateFromMessage(conversationId, messageId) {
    const client = await this.pool().connect();
    try {
      await client.query('BEGIN');
      const conv = await client.query('SELECT id FROM gpt.conversations WHERE id = $1 FOR UPDATE', [conversationId]);
      if (!conv.rows[0]) throw Object.assign(new Error('Conversation not found'), { statusCode: 404 });
      const target = await client.query(
        `SELECT id, created_at AS "createdAt", turn_id AS "turnId", role
         FROM gpt.messages WHERE id = $1 AND conversation_id = $2`,
        [messageId, conversationId],
      );
      if (!target.rows[0]) throw Object.assign(new Error('Message not found'), { statusCode: 404 });
      if (target.rows[0].role !== 'user') {
        throw Object.assign(new Error('Only user messages can be edited and re-sent'), { statusCode: 400 });
      }
      const { createdAt, turnId } = target.rows[0];
      await client.query(
        `DELETE FROM gpt.messages
         WHERE conversation_id = $1
           AND (created_at > $2 OR (created_at = $2 AND id >= $3) OR ($4::text IS NOT NULL AND turn_id = $4))`,
        [conversationId, createdAt, messageId, turnId || null],
      );
      await client.query(
        `DELETE FROM gpt.turns t
         WHERE t.conversation_id = $1
           AND NOT EXISTS (SELECT 1 FROM gpt.messages m WHERE m.turn_id = t.id)`,
        [conversationId],
      );
      const remaining = await client.query(`SELECT count(*)::integer AS count FROM gpt.messages WHERE conversation_id = $1`, [conversationId]);
      if (Number(remaining.rows[0]?.count || 0) === 0) {
        await client.query(
          `UPDATE gpt.conversations SET title = 'New conversation', memory = '{}'::jsonb, updated_at = now() WHERE id = $1`,
          [conversationId],
        );
      } else {
        await client.query(
          `UPDATE gpt.conversations SET memory = '{}'::jsonb, updated_at = now() WHERE id = $1`,
          [conversationId],
        );
      }
      await client.query('COMMIT');
      return { conversationId, remainingMessages: Number(remaining.rows[0]?.count || 0) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listBenchmarks() {
    const result = await this.pool().query(`SELECT id, model_tag AS "modelTag", model_digest AS "modelDigest", status, seeds,
      metrics, recommendation, created_at AS "createdAt", finished_at AS "finishedAt"
      FROM gpt.benchmark_runs ORDER BY created_at DESC LIMIT 20`);
    return result.rows;
  }

  async saveBenchmark(run) {
    const runId = run.id || id();
    await this.pool().query(`INSERT INTO gpt.benchmark_runs
      (id, model_tag, model_digest, status, seeds, metrics, recommendation, finished_at)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,CASE WHEN $4 IN ('complete','failed') THEN now() END)
      ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, metrics=EXCLUDED.metrics,
        recommendation=EXCLUDED.recommendation, finished_at=EXCLUDED.finished_at`, [runId, run.modelTag, run.modelDigest || null,
      run.status || 'complete', JSON.stringify(run.seeds || []), JSON.stringify(run.metrics || {}), run.recommendation || null]);
    return { id: runId };
  }

  async recordCloudUsage({ turnId = null, model, kind = 'chat', statusCode = 200, promptTokens = 0, outputTokens = 0, estimatedCostUsd = 0 } = {}) {
    if (!model) return;
    await this.pool().query(`INSERT INTO gpt.cloud_usage
      (id, turn_id, model, kind, status_code, prompt_tokens, output_tokens, estimated_cost_usd)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
      id(), turnId || null, String(model), String(kind || 'chat'),
      Number(statusCode) || 200, Number(promptTokens) || 0, Number(outputTokens) || 0, Number(estimatedCostUsd) || 0,
    ]);
  }

  async getCloudUsageSummary({ windowStartIso, nextResetIso = null, pacificDate = null } = {}) {
    const since = windowStartIso || new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const direct = await this.pool().query(`
      SELECT model,
             COUNT(*) FILTER (WHERE status_code < 400)::integer AS requests,
             COUNT(*) FILTER (WHERE status_code = 429)::integer AS "rateLimited",
             COALESCE(SUM(prompt_tokens), 0)::bigint AS "promptTokens",
             COALESCE(SUM(output_tokens), 0)::bigint AS "outputTokens",
             COALESCE(SUM(estimated_cost_usd), 0)::double precision AS "estimatedCostUsd"
      FROM gpt.cloud_usage
      WHERE created_at >= $1::timestamptz
      GROUP BY model
    `, [since]);
    const fallback = await this.pool().query(`
      SELECT COALESCE(stats->>'modelTag', model_tag, 'unknown') AS model,
             COUNT(*)::integer AS requests,
             COALESCE(SUM(COALESCE((stats->'generation'->>'promptEvalCount')::bigint, 0)), 0)::bigint AS "promptTokens",
             COALESCE(SUM(COALESCE((stats->'generation'->>'evalCount')::bigint, 0) + COALESCE((stats->'generation'->>'thoughtsTokenCount')::bigint, 0)), 0)::bigint AS "outputTokens",
             COALESCE(SUM(COALESCE((stats->'generation'->>'estimatedCostUsd')::double precision, 0)), 0)::double precision AS "estimatedCostUsd"
      FROM gpt.turns t
      WHERE created_at >= $1::timestamptz
        AND stats->>'provider' = 'gemini'
        AND status = 'complete'
        AND NOT EXISTS (SELECT 1 FROM gpt.cloud_usage u WHERE u.turn_id = t.id)
      GROUP BY 1
    `, [since]);
    const byModelMap = new Map();
    const mergeRow = (row, rateLimited = 0) => {
      const key = String(row.model || 'unknown');
      const prev = byModelMap.get(key) || { model: key, requests: 0, rateLimited: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
      prev.requests += Number(row.requests) || 0;
      prev.rateLimited += Number(row.rateLimited ?? rateLimited) || 0;
      prev.promptTokens += Number(row.promptTokens) || 0;
      prev.outputTokens += Number(row.outputTokens) || 0;
      prev.totalTokens = prev.promptTokens + prev.outputTokens;
      prev.estimatedCostUsd = Number((prev.estimatedCostUsd + (Number(row.estimatedCostUsd) || 0)).toFixed(6));
      byModelMap.set(key, prev);
    };
    for (const row of direct.rows) mergeRow(row);
    for (const row of fallback.rows) mergeRow(row, 0);
    const byModel = [...byModelMap.values()].sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens);
    const totals = byModel.reduce((acc, item) => ({
      totalRequests: acc.totalRequests + item.requests,
      totalRateLimited: acc.totalRateLimited + item.rateLimited,
      promptTokens: acc.promptTokens + item.promptTokens,
      outputTokens: acc.outputTokens + item.outputTokens,
      totalTokens: acc.totalTokens + item.totalTokens,
      estimatedCostUsd: Number((acc.estimatedCostUsd + item.estimatedCostUsd).toFixed(6)),
    }), { totalRequests: 0, totalRateLimited: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 });
    return { pacificDate, windowStartIso: since, nextResetIso, ...totals, byModel };
  }

  async close() {
    this.initializedFingerprint = '';
    await this.holder.close();
  }
}

module.exports = { GptStore, titleFromMessage, isPlaceholderTitle };
