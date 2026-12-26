const { projectWebsite, tables, mapping: baseMapping } = require('../scripts/websiteCorpus');
const { sha256 } = require('../src/corpusStructure');
const { contentHash } = require('../src/core');

const routes = {
  blogs: '/discourses/', discourses: '/discourses/', qna: '/qa/', series: '/compositions/',
  books: '/books/', miracles: '/miracles/', events: '/satsanga/', songs: '/songs',
};
const published = alias => `${alias}.published IS TRUE AND ${alias}.archived IS NOT TRUE
  AND ${alias}.deleted_at IS NULL AND ${alias}.slug ~ '^[[:alnum:]_-]+$' AND ${alias}.slug NOT ILIKE '%to-be-deleted%'`;
const noChapter = 'NULL::text AS series_title, NULL::text AS series_part, NULL::int AS chapter_number';

const catalog = [
  ...Object.entries(routes).map(([table, path]) => `SELECT '${table}'::text AS source_table, a.id::text AS origin,
    ${table === 'songs' ? `'${path}'::text` : `'${path}' || a.slug`} AS href, a.id::text AS parent_id,
    md5(a.xmin::text${table === 'songs' ? ` || ':' || coalesce((SELECT string_agg(l.xmin::text, ',' ORDER BY l.id) FROM public."tblLyrics" l WHERE a.id::text='d7846a79-16b4-414d-a6f7-8bae6eec6a2b'), '')` : ''}) AS source_revision,
    ${noChapter}
    FROM public.${table} a WHERE ${published('a')}`),
  `SELECT 'qna_questions', c.id::text,
    CASE WHEN c.slug ~ '^[[:alnum:]_-]+$' AND c.slug NOT ILIKE '%to-be-deleted%' THEN '/qa/' || c.slug
      ELSE '/qa/' || p.slug || '?mode=reading&question=' || c.order_index::text END,
    p.id::text, md5(concat_ws(':', c.xmin::text, p.xmin::text)), ${noChapter}
    FROM public.qna_questions c JOIN public.qna p ON p.id=c.qna_id WHERE ${published('p')}`,
  `SELECT 'qna_entries', c.id::text, '/qa/' || p.slug, p.id::text, md5(concat_ws(':', c.xmin::text, p.xmin::text)), ${noChapter}
    FROM public.qna_entries c JOIN public.qna p ON p.id=c.collection_id WHERE ${published('p')}`,
  `SELECT 'content_chapters', c.id::text,
    CASE WHEN part.slug ~ '^[[:alnum:]_-]+$' AND part.slug NOT ILIKE '%to-be-deleted%'
      THEN '/compositions/' || p.slug || '/' || part.slug || '/' || c.slug
      ELSE '/compositions/' || p.slug || '/chapter/' || c.slug END,
    p.id::text,
    md5(concat_ws(':', c.xmin::text, p.xmin::text, part.xmin::text, v.revision)), p.title, part.title, c.order_index + 1
    FROM public.content_chapters c JOIN public.series p ON p.id=c.content_id
    LEFT JOIN public.content_parts part ON part.id=c.part_id
    LEFT JOIN LATERAL (SELECT string_agg(verse.xmin::text, ',' ORDER BY verse.id) AS revision
      FROM public.content_verses verse WHERE verse.chapter_id=c.id AND verse.content_type='series' AND verse.content_id=p.id) v ON true
    WHERE c.content_type='series' AND c.slug ~ '^[[:alnum:]_-]+$' AND c.slug NOT ILIKE '%to-be-deleted%' AND ${published('p')}`,
  `SELECT 'playlists', a.id::text, '/playlist/' || a.id::text, a.id::text, md5(a.xmin::text), ${noChapter}
    FROM public.playlists a WHERE a.is_active IS TRUE`,
].join('\nUNION ALL\n');

const mapping = { ...baseMapping, metadataColumns: [...baseMapping.metadataColumns, 'source_revision', 'destination_url', 'parent_id'] };
const columns = [mapping.idColumn, mapping.groupColumn, mapping.questionColumn, mapping.answerColumn, ...mapping.metadataColumns];
const optionalInputs = new Set(['content_parts', 'content_verses', '"tblLyrics"']);

async function readProjection(client) {
  const { rows: locations } = await client.query(catalog);
  const byTable = new Map();
  for (const item of locations) {
    if (!byTable.has(item.source_table)) byTable.set(item.source_table, new Map());
    byTable.get(item.source_table).set(item.origin, item);
  }
  const input = {};
  for (const [table, fields] of Object.entries(tables)) {
    const allowed = byTable.get(table);
    if (!allowed?.size && !optionalInputs.has(table)) { input[table] = []; continue; }
    const select = `SELECT ${fields.split(' ').join(', ')} FROM public.${table} ORDER BY id`;
    const result = allowed
      ? await client.query(select.replace(' ORDER BY', ' WHERE id = ANY($1::uuid[]) ORDER BY'), [[...allowed.keys()]])
      : await client.query(select);
    input[table] = result.rows;
  }
  const { documents } = projectWebsite(input, { mergeDiscovery: false });
  return documents.map(doc => {
    const loc = byTable.get(doc.source_table)?.get(doc.original_record_id);
    if (!loc) throw new Error(`No public destination for ${doc.document_id}`);
    return { ...doc, source_revision: loc.source_revision, destination_url: loc.href, parent_id: loc.parent_id };
  });
}

function hashes(docs) {
  return new Map(docs.map(doc => {
    const metadata = Object.fromEntries(mapping.metadataColumns.map(column => [column, doc[column]]));
    return [doc.document_id, contentHash({ sourceId: doc.document_id, sourceGroup: doc.source_group,
      question: doc.title, answer: doc.display_text, metadata })];
  }));
}

function compare(left, right) {
  let missing = 0;
  let changed = 0;
  let extra = 0;
  for (const [id, hash] of left) {
    if (!right.has(id)) missing++;
    else if (right.get(id) !== hash) changed++;
  }
  for (const id of right.keys()) if (!left.has(id)) extra++;
  return { matches: !(missing || changed || extra), expected: left.size, actual: right.size, missing, changed, extra,
    expectedHash: sha256(JSON.stringify([...left].sort())), actualHash: sha256(JSON.stringify([...right].sort())), };
}

async function storeProjection(client, docs) {
  await client.query('CREATE TEMP TABLE next_public_corpus (LIKE semantic_source.corpus_documents INCLUDING ALL) ON COMMIT DROP');
  for (let offset = 0; offset < docs.length; offset += 100) {
    await client.query(`INSERT INTO next_public_corpus (${columns.join(', ')})
      SELECT ${columns.join(', ')} FROM jsonb_populate_recordset(NULL::semantic_source.corpus_documents, $1::jsonb)`,
    [JSON.stringify(docs.slice(offset, offset + 100))]);
  }
  await client.query('DELETE FROM semantic_source.corpus_documents c WHERE NOT EXISTS (SELECT 1 FROM next_public_corpus n WHERE n.document_id=c.document_id)');
  await client.query(`INSERT INTO semantic_source.corpus_documents AS existing SELECT * FROM next_public_corpus ON CONFLICT (document_id)
    DO UPDATE SET ${columns.slice(1).map(column => `${column}=excluded.${column}`).join(', ')}
    WHERE existing IS DISTINCT FROM excluded`);
}

module.exports = { catalog, mapping, readProjection, hashes, compare, storeProjection };
