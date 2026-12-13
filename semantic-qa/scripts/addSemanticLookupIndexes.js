const { addSemanticLookupIndexes } = require('../src/database');

const connectionString = process.env.SEMANTIC_QA_LOCAL_INDEX_URL || process.env.SEMANTIC_QA_PUBLIC_INDEX_URL;
if (!connectionString) {
  console.error('Set SEMANTIC_QA_LOCAL_INDEX_URL or SEMANTIC_QA_PUBLIC_INDEX_URL to the existing index owner connection.');
  process.exitCode = 1;
} else {
  addSemanticLookupIndexes({ connectionString }).then(() => {
    console.log('Semantic Search lookup indexes are ready.');
  }).catch((error) => {
    console.error(`Could not create Semantic Search lookup indexes${error.code ? ` (${error.code})` : ''}.`);
    process.exitCode = 1;
  });
}
