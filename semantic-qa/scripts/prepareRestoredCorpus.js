const { randomBytes } = require('node:crypto');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { mapping, projectWebsite, tables } = require('./websiteCorpus');
const { addWorkload, emptyWorkload, writeWorkload } = require('./snapshotIndexWorkload');

const scratch = path.resolve(__dirname, '../scratch');
const credentialsFile = path.join(scratch, 'usp-postgres-20261203.env');
const appEnvFile = path.join(scratch, 'universal-search-restored.env');
const legacyEnvFile = path.join(scratch, 'universal-search.env');
const reader = 'semantic_snapshot_reader';
const indexer = 'semantic_snapshot_indexer';

function readSettings(filename) {
  if (!existsSync(filename)) return {};
  return Object.fromEntries(readFileSync(filename, 'utf8').split(/\r?\n/u)
    .map((line) => line.match(/^\uFEFF?([A-Z0-9_]+)=(.*)$/u)).filter(Boolean)
    .map((match) => [match[1], match[2].trim().replace(/^(["'])(.*)\1$/u, '$2')]));
}

function passwordFor(existingUrl, role) {
  const password = existingUrl ? new URL(existingUrl).password : '';
  if (password && !/^[0-9a-f]{64}$/u.test(password)) throw new Error('Invalid saved password for ' + role);
  return password || randomBytes(32).toString('hex');
}

async function prepare({ check = false } = {}) {
  const { POSTGRES_PASSWORD } = readSettings(credentialsFile);
  if (!/^[0-9a-f]{64}$/u.test(POSTGRES_PASSWORD || '')) throw new Error('The restored database credentials file is missing or invalid.');
  const previous = readSettings(appEnvFile);
  const legacy = readSettings(legacyEnvFile);
  const readerPassword = passwordFor(previous.SEMANTIC_QA_LOCAL_SOURCE_URL, reader);
  const indexPassword = passwordFor(previous.SEMANTIC_QA_LOCAL_INDEX_URL, indexer);
  const client = new Client({
    host: '127.0.0.1', port: 5434, database: 'postgres', user: 'postgres',
    password: POSTGRES_PASSWORD, connectionTimeoutMillis: 5000, application_name: 'semantic-qa-prepare',
  });
  await client.connect();
  let result;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('semantic_source.corpus_documents'))");
    const data = {};
    for (const [table, columns] of Object.entries(tables)) {
      data[table] = (await client.query('SELECT ' + columns.split(' ').join(', ') + ' FROM public.' + table)).rows;
    }
    if (!data.qna_questions.length || !data.series.length || !data.blogs.length) {
      throw new Error('The expected restored website tables contain no content.');
    }
    result = projectWebsite(data);
    if (check) {
      await client.query('ROLLBACK');
      return result;
    }
    for (const [role, password] of [[reader, readerPassword], [indexer, indexPassword]]) {
      const existing = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role]);
      if (!existing.rowCount) await client.query("CREATE ROLE " + role + " LOGIN PASSWORD '" + password + "'");
      await client.query('GRANT CONNECT ON DATABASE postgres TO ' + role);
    }
    await client.query('CREATE SCHEMA IF NOT EXISTS semantic_source');
    await client.query('CREATE SCHEMA IF NOT EXISTS semantic_qa AUTHORIZATION ' + indexer);
    await client.query('GRANT CREATE ON DATABASE postgres TO ' + indexer);
    await client.query('CREATE TABLE semantic_source.corpus_documents_next (' +
      'document_id text PRIMARY KEY, source_group text NOT NULL, title text NOT NULL, display_text text NOT NULL,' +
      ' source_type text NOT NULL, source_table text NOT NULL, original_record_id text NOT NULL, question_context text NOT NULL,' +
      ' language text NOT NULL, author text NOT NULL, record_date text, published_on_website boolean,' +
      ' reference_only boolean NOT NULL, legacy_aliases jsonb NOT NULL)');
    const columns = ['document_id', 'title', 'display_text', 'source_group', ...mapping.metadataColumns].join(', ');
    for (let offset = 0; offset < result.documents.length; offset += 100) {
      await client.query('INSERT INTO semantic_source.corpus_documents_next (' + columns + ') SELECT ' + columns +
        ' FROM jsonb_populate_recordset(NULL::semantic_source.corpus_documents_next, $1::jsonb)',
      [JSON.stringify(result.documents.slice(offset, offset + 100))]);
    }
    await client.query('DROP TABLE IF EXISTS semantic_source.corpus_documents');
    await client.query('ALTER TABLE semantic_source.corpus_documents_next RENAME TO corpus_documents');
    await client.query('GRANT USAGE ON SCHEMA semantic_source TO ' + reader);
    await client.query('GRANT SELECT ON semantic_source.corpus_documents TO ' + reader);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
  const url = (role, password) => 'postgresql://' + role + ':' + password + '@127.0.0.1:5434/postgres?sslmode=disable';
  const fallback = legacy.SEMANTIC_QA_LOCAL_INDEX_URL;
  const settings = {
    NODE_ENV: 'production',
    SEMANTIC_QA_DEEP_SEARCH_ENABLED: '1',
    SEMANTIC_QA_LOCAL_WEBSITE_SNAPSHOT: '1',
    SEMANTIC_QA_LOCAL_SOURCE_URL: url(reader, readerPassword),
    SEMANTIC_QA_LOCAL_INDEX_URL: url(indexer, indexPassword),
    SEMANTIC_QA_LOCAL_PREVIOUS_INDEX_URL: fallback,
    SEMANTIC_QA_LOCAL_STATIC_DIR: path.join(scratch, 'website-ui').replace(/\\/gu, '/'),
  };
  const lines = Object.entries(settings).filter(([, value]) => value).map(([key, value]) => key + '=' + JSON.stringify(value));
  writeFileSync(appEnvFile, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  writeWorkload(settings.SEMANTIC_QA_LOCAL_STATIC_DIR, addWorkload(emptyWorkload(), result.documents.map((document) => ({
    sourceId: document.document_id, question: document.title, answer: document.display_text, metadata: document,
  }))));
  return result;
}

function printReport(result) {
  const types = {};
  for (const row of result.documents) types[row.source_type] = (types[row.source_type] || 0) + 1;
  console.log(JSON.stringify({
    records: result.documents.length, duplicates: result.duplicateRecords, types,
    unpublished: result.documents.filter((item) => item.published_on_website === false).length,
  }));
}

if (require.main === module) {
  prepare({ check: process.argv.includes('--check') }).then(printReport).catch((error) => {
    console.error(error.message.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/giu, '$1[redacted]@'));
    process.exitCode = 1;
  });
}
