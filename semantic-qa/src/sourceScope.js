const sourceTypes = require('./sourceTypes.json');
const DISCOURSE_ARCHIVE = 'discourse_archive';
const WEBSITE_DISCOURSES = 'website_discourses';

function sourceTypeOf(sourceId, metadata) {
  return metadata?.source_type || (String(sourceId).startsWith('discourse') ? 'discourse' : 'qa');
}

function isDiscourseSource(sourceType, aliases) {
  return sourceType === 'discourse' ||
    (Array.isArray(aliases) && aliases.some((id) => String(id).startsWith('discourse:')));
}

function matchesSourceType(scope, row) {
  if (scope === 'all') return true;
  const type = row.sourceType || sourceTypeOf(row.sourceId || row.source_id, row.metadata);
  if (scope === WEBSITE_DISCOURSES) return type === 'discourse' || type === 'blog';
  if (scope === DISCOURSE_ARCHIVE) return row.fromDiscourse === true || isDiscourseSource(type, row.metadata?.legacy_aliases);
  return type === scope;
}

function sourceTypePredicate(alias, sourceType) {
  if (sourceType === WEBSITE_DISCOURSES) {
    return `(${sourceTypePredicate(alias, 'discourse')} OR ${sourceTypePredicate(alias, 'blog')})`;
  }
  if (sourceType === DISCOURSE_ARCHIVE) {
    return `(${sourceTypePredicate(alias, 'discourse')} OR EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${alias}.metadata->'legacy_aliases') = 'array'
        THEN ${alias}.metadata->'legacy_aliases' ELSE '[]'::jsonb END) AS legacy(id)
      WHERE legacy.id LIKE 'discourse:%'
    ))`;
  }
  if (sourceType === 'all' || !Object.hasOwn(sourceTypes, sourceType)) return 'true';
  return `coalesce(nullif(${alias}.metadata->>'source_type', ''),
    CASE WHEN ${alias}.source_id LIKE 'discourse%' THEN 'discourse' ELSE 'qa' END) = '${sourceType}'`;
}

function passageSourceTypePredicate(alias, sourceType) {
  if (sourceType === 'all' || (![DISCOURSE_ARCHIVE, WEBSITE_DISCOURSES].includes(sourceType) && !Object.hasOwn(sourceTypes, sourceType))) return 'true';
  return `EXISTS (SELECT 1 FROM semantic_qa.records scope_record
    WHERE scope_record.source_id = ${alias}.source_id AND ${sourceTypePredicate('scope_record', sourceType)})`;
}

module.exports = { DISCOURSE_ARCHIVE, WEBSITE_DISCOURSES, isDiscourseSource, matchesSourceType, sourceTypeOf, sourceTypePredicate, passageSourceTypePredicate };
