const iastMark = /[āīūṛṝḷḹṅñṭḍṇśṣṃṁḥ]/u;
const iastWord = /^[a-zāīūṛṝḷḹṅñṭḍṇśṣṃṁḥ]{2,48}$/u;
const MAX_SPELLINGS = 256;

// Forward mappings from IAST letters and conventional digraphs to plain Roman
// spellings. They are applied to attested IAST words, never to English words.
const romanization = {
  ā: ['a', 'aa'], ī: ['i', 'ii', 'ee'], ū: ['u', 'uu', 'oo'],
  ṛ: ['r', 'ri', 'ru'], ṝ: ['rr', 'rri'], ḷ: ['l', 'li'], ḹ: ['ll', 'lli'],
  ṅ: ['n', 'ng'], ñ: ['n', 'ny'], ṭ: ['t'], ḍ: ['d'], ṇ: ['n'],
  ś: ['s', 'sh'], ṣ: ['s', 'sh'], ṃ: ['m', 'n'], ṁ: ['m', 'n'], ḥ: ['h'],
  c: ['c', 'ch'], ch: ['ch', 'chh'], jñ: ['jn', 'gn', 'gy', 'jny'],
  ṭh: ['th'], ḍh: ['dh'],
};

function romanSpellings(word) {
  const units = word.match(/jñ|ch|ṭh|ḍh|./gu);
  const choices = units.map(unit => romanization[unit] || [unit]);
  // Enumerate by the number of alternatives used so the common spellings
  // survive the bound even for long compounds.
  const spellings = [choices.map(unit => unit[0]).join('')];
  let paths = [{ values: choices.map(unit => unit[0]), next: 0 }];
  while (paths.length && spellings.length < MAX_SPELLINGS) {
    const more = [];
    for (const { values, next } of paths) {
      for (let i = next; i < choices.length && spellings.length < MAX_SPELLINGS; i++) {
        for (const alternate of choices[i].slice(1)) {
          const variant = values.slice();
          variant[i] = alternate;
          spellings.push(variant.join(''));
          more.push({ values: variant, next: i + 1 });
          if (spellings.length === MAX_SPELLINGS) break;
        }
      }
      if (spellings.length === MAX_SPELLINGS) break;
    }
    paths = more;
  }
  return new Set(spellings);
}

function buildIastVocabulary(rows) {
  const counts = new Map();
  for (const { word, ndoc } of rows) {
    const key = word.normalize('NFC').toLowerCase();
    if (iastWord.test(key)) counts.set(key, (counts.get(key) || 0) + Number(ndoc));
  }
  const marked = new Map();
  const aliases = new Map();
  for (const [word, count] of counts) {
    if (!iastMark.test(word)) continue;
    const spellings = romanSpellings(word);
    const family = { word, count, terms: [word, ...[...spellings].filter(spelling => counts.has(spelling))] };
    marked.set(word, family);
    for (const spelling of spellings) {
      if (spelling.length < 3) continue;
      const families = aliases.get(spelling) || [];
      families.push(family);
      aliases.set(spelling, families);
    }
  }
  return { counts, marked, aliases };
}

async function loadIastVocabulary(pool) {
  // Use the same tokenization as the GIN lookup. The reader only needs access
  // to records, and the vocabulary follows the active indexed revision.
  const { rows } = await pool.query({
    text: `SELECT word, ndoc FROM ts_stat(
        'SELECT search_vector FROM semantic_qa.records
         WHERE (metadata->>''published_on_website'')::boolean IS NOT FALSE'
      ) WHERE length(word) BETWEEN 2 AND 48`,
    query_timeout: 6000,
  });
  return buildIastVocabulary(rows);
}

function createIastVocabularyCache(load) {
  let current;
  return revision => {
    if (current && current.revision === revision && (!current.retryAt || Date.now() < current.retryAt)) return current.result;
    const entry = { revision, retryAt: 0 };
    entry.result = Promise.resolve().then(load).catch(error => {
      entry.retryAt = Date.now() + 30000;
      throw error;
    });
    current = entry;
    return entry.result;
  };
}

function resolveIastWord(word, vocabulary) {
  if (!iastWord.test(word)) return null;
  if (iastMark.test(word)) {
    // Explicit accents identify the family. If the marked form itself is
    // absent, look for its observed ASCII spellings without borrowing
    // similarly spelled IAST words with different marks.
    const terms = vocabulary.marked.get(word)?.terms || [...romanSpellings(word)].filter(spelling => vocabulary.counts.has(spelling));
    return terms.length ? { terms, needsConversion: true, ambiguous: false } : null;
  }
  const families = vocabulary.aliases.get(word);
  if (!families?.length) return null;
  const exactCount = vocabulary.counts.get(word) || 0;
  const attested = [...families].sort((a, b) => b.count - a.count || a.word.localeCompare(b.word)).slice(0, 12);
  const evidence = attested.reduce((count, family) => count + family.count, 0);
  const terms = [...new Set([...(exactCount ? [word] : []), ...attested.flatMap(family => family.terms)])];
  return { terms, needsConversion: exactCount === 0, ambiguous: exactCount > evidence };
}

module.exports = { buildIastVocabulary, createIastVocabularyCache, loadIastVocabulary, resolveIastWord };
