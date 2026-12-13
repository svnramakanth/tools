const path = require('node:path');
const { mkdirSync, renameSync, writeFileSync } = require('node:fs');
const db = require('../src/database');
const { buildAnswerPassages, buildDiscoveryTexts, parseRecordAnswerUnits } = require('../src/corpusStructure');
const { mapping } = require('./websiteCorpus');

function addWorkload(totals, records) {
  for (const record of records) {
    const parsed = parseRecordAnswerUnits(record);
    totals.records++;
    totals.answerPassages += buildAnswerPassages(record.answer, parsed.units).length;
    totals.discoveryPassages += buildDiscoveryTexts(record, parsed).length;
  }
  return totals;
}

function emptyWorkload() {
  return { records: 0, answerPassages: 0, discoveryPassages: 0 };
}

function writeWorkload(directory, totals) {
  mkdirSync(directory, { recursive: true });
  const target = path.join(directory, 'index-workload.json');
  const temporary = path.join(directory, '.index-workload-' + process.pid + '.tmp');
  writeFileSync(temporary, JSON.stringify(totals) + '\n', 'utf8');
  renameSync(temporary, target);
  return totals;
}

async function measureLiveSource() {
  const sourceUrl = new URL(process.env.SEMANTIC_QA_LOCAL_SOURCE_URL || '');
  if (sourceUrl.hostname !== '127.0.0.1' || sourceUrl.port !== '5434' || sourceUrl.pathname !== '/postgres') {
    throw new Error('The workload must be measured from the restored local source.');
  }
  const directory = process.env.SEMANTIC_QA_LOCAL_STATIC_DIR || path.resolve(__dirname, '../scratch/website-ui');
  const source = await db.openSourceSnapshot({ connectionString: sourceUrl.toString() }, mapping);
  const totals = emptyWorkload();
  try {
    for (let offset = 0; offset < source.total; offset += 250) {
      addWorkload(totals, await source.readBatch(offset, 250));
    }
  } finally {
    await source.close(true);
  }
  return writeWorkload(directory, totals);
}

if (require.main === module) {
  measureLiveSource().then((result) => console.log(JSON.stringify(result))).catch((error) => {
    console.error(error.message.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/giu, '$1[redacted]@'));
    process.exitCode = 1;
  });
}

module.exports = { addWorkload, emptyWorkload, writeWorkload };
