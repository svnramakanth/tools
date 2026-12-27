const { ConfigurablePool } = require('./postgres');
const { SUPPORTED_SCHEMA_VERSIONS, EMBEDDING_FORMATS } = require('./config');

const SPIRITUAL_SYNONYMS = [
  ['gayatri', 'gayathri', 'gayatree'],
  ['savitri', 'savithri', 'savita', 'savitha', 'savitar'],
  ['pravritti', 'pravrutti', 'worldly'],
  ['nivritti', 'nivrutti', 'spiritual'],
  ['shankara', 'sankara', 'samkara', 'shankaracharya'],
  ['datta', 'dattatreya', 'dathatreya', 'swami'],
  ['bhakti', 'bhakthi', 'devotion', 'prema'],
  ['jnana', 'gnana', 'jnanam', 'gnanam', 'wisdom', 'spiritual knowledge'],
  ['karma', 'karmam', 'karmamu', 'action', 'deed'],
  ['karmaphala', 'fruit', 'tyaga', 'sacrifice'],
  ['moksha', 'mukti', 'mukthi', 'liberation', 'salvation', 'kaivalya'],
  ['atma', 'atman', 'athma', 'soul', 'jiva', 'jeeva', 'jivatma'],
  ['maya', 'mula maya', 'illusion', 'ignorance', 'avidya'],
  ['yajna', 'yagna', 'yajnam', 'yagnam', 'sacrifice'],
  ['upanayanam', 'upanayana', 'sacred thread'],
  ['sandhyavandanam', 'sandhyavandana', 'sandhya'],
  ['advaita', 'adwaita', 'monism'],
  ['dvaita', 'dwaita', 'dualism'],
  ['vishishtadvaita', 'visistadvaita'],
  ['satpatra', 'satpaatra', 'satpatram', 'deserving'],
  ['shravana', 'sravana', 'shravanam'],
  ['kirtana', 'keertana', 'kirtanam', 'keertanam'],
  ['shraddha', 'sraddha', 'shraddham'],
  ['parabrahman', 'brahman', 'parabrahma', 'unimaginable god'],
  ['ishwara', 'isvara', 'eeshwara', 'bhagavan', 'creator god'],
  ['avatar', 'avatara', 'incarnation', 'human incarnation'],
  ['sadguru', 'satguru', 'guru', 'preceptor'],
  ['ganesh', 'ganesha', 'ganapati', 'vinayaka'],
  ['idol', 'idols', 'statue', 'statues', 'murti', 'vigraha'],
  ['immersion', 'immerse', 'immersing', 'visarjan', 'visarjanam', 'nimarjanam', 'udvasana', 'udvasanam'],
  ['clay', 'mud', 'earthen', 'parthiva', 'parthivayatana'],
  ['puja', 'pooja', 'worship', 'ritual', 'upacara', 'upacaras'],
  ['dharma', 'dharmam', 'righteousness', 'duty', 'justice'],
  ['adharma', 'injustice', 'unrighteousness', 'sin', 'papa'],
  ['punya', 'merit', 'virtue', 'good'],
  ['seva', 'service', 'karmayoga'],
  ['upadhi', 'medium', 'body'],
  ['vairagya', 'vairagyam', 'detachment', 'dispassion'],
  ['samadhi', 'dhyana', 'meditation'],
  ['sadhana', 'practice', 'effort'],
  ['satsanga', 'satsang', 'satsangam'],
  ['shiva', 'siva', 'sivam', 'mahadeva'],
  ['vishnu', 'visnu', 'narayana'],
  ['krishna', 'krsna', 'govinda', 'vasudeva'],
  ['shakti', 'shakthi', 'sakti', 'energy', 'adiparashakti'],
  ['mantra', 'mantras', 'mantram', 'chant', 'chanting', 'japa'],
  ['brahmin', 'brahmins', 'brahmana', 'varna', 'caste'],
  ['kshatriya', 'vaishya', 'vysya', 'shudra', 'sudra'],
  ['astrology', 'astrologer', 'jyotisha', 'jyotish', 'planet', 'planets', 'horoscope', 'dosha'],
  ['remedy', 'remedies', 'parihara', 'pariharam', 'gemstone'],
  ['eshana', 'eshanas', 'fascination', 'attachment', 'bond', 'bonds'],
  ['rebirth', 'reincarnation', 'punarjanma', 'birth', 'afterlife'],
  ['prarabdha', 'sanchita', 'agami', 'destiny', 'fate'],
  ['reformation', 'repentance', 'realization', 'punishment', 'hell', 'naraka'],
  ['miracle', 'miracles', 'unimaginable', 'supernatural'],
  ['srishti', 'srusti', 'creation', 'universe', 'world'],
  ['drishti', 'drushti', 'vision', 'perspective'],
  ['devata', 'devatha', 'deity', 'demigod'],
  ['navavidha', 'navavidhabhakti'],
  ['prophet', 'muhammad', 'mohammed', 'allah', 'islam', 'quran'],
  ['jesus', 'christ', 'bible', 'christianity', 'jehovah'],
  ['nonveg', 'meat', 'flesh', 'vegetarian', 'food'],
  ['marriage', 'divorce', 'spouse', 'husband', 'wife', 'family'],
  ['anger', 'ego', 'jealousy', 'greed', 'lust', 'krodha', 'kama', 'lobha'],
  ['peace', 'shanti', 'anxiety', 'stress', 'depression', 'fear', 'worry', 'suffering'],
  ['money', 'wealth', 'donation', 'charity', 'dakshina', 'guru dakshina'],
  ['temple', 'pilgrimage', 'coconut', 'prasadam', 'naivedyam', 'offering'],
  ['hanuman', 'aanjaneya', 'anjaney', 'subrahmanya'],
];

const SYNONYM_INDEX = new Map();
for (const group of SPIRITUAL_SYNONYMS) {
  for (const term of group) {
    if (!term.includes(' ')) SYNONYM_INDEX.set(term, group.filter((other) => other !== term && !other.includes(' ')));
  }
}

function foldDiacritics(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/gu, '').normalize('NFKC');
}

const LEXICAL_STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'i', 'me', 'my', 'myself', 'we', 'our', 'you', 'your', 'he', 'his', 'him', 'she', 'her', 'they', 'their', 'them', 'it', 'its',
  'this', 'that', 'these', 'those', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as', 'into', 'about',
  'and', 'or', 'but', 'if', 'so', 'than', 'then', 'can', 'could', 'may', 'might', 'should', 'would', 'will', 'shall',
  'do', 'does', 'did', 'doing', 'have', 'has', 'had', 'what', 'why', 'how', 'when', 'where', 'who', 'whom', 'which',
  'today', 'now', 'here', 'there', 'please', 'tell', 'explain', 'give', 'say', 'says', 'said', 'really', 'very', 'much', 'many', 'also',
  'just', 'only', 'even', 'still', 'always', 'never', 'want', 'need', 'like', 'feel', 'feeling', 'going', 'getting', 'thing', 'things',
  'happen', 'happens', 'happened', 'happening', 'year', 'years', 'month', 'months', 'day', 'days', 'someone', 'something', 'anything',
  'nothing', 'everything', 'everyone', 'without', 'because', 'though', 'although', 'instead', 'tried', 'trying', 'having', 'given',
  'giving', 'become', 'becoming', 'called', 'means', 'meaning', 'not', 'no', 'yes', 'more', 'less', 'most', 'some', 'any', 'all', 'every',
  'according', 'shri', 'sri', 'datta', 'swami', 'swamiji', 'teach', 'teaches', 'teaching', 'teachings',
  'governing', 'spiritual', 'principle', 'principles', 'determines', 'determine', 'answer', 'conditions', 'condition',
  'qualifications', 'qualification', 'exceptions', 'exception', 'relevant', 'counterevidence', 'warnings', 'warning',
  'apparent', 'alternatives', 'alternative', 'concerning',
]);

// Generic high-frequency corpus terms ranked lower when choosing anchor keywords from long queries.
const GENERIC_CORPUS_TERMS = new Set([
  'god', 'lord', 'life', 'world', 'human', 'person', 'people', 'time', 'good', 'bad', 'true', 'real', 'way', 'make', 'take', 'come', 'know', 'mind',
]);

function detectQueryLanguages(query) {
  const text = String(query || '');
  if (/[\u0C00-\u0C7F]/u.test(text)) return ['TEL'];
  if (/[\u0D00-\u0D7F]/u.test(text)) return ['MAM'];
  if (/[\u0900-\u097F]/u.test(text)) return ['HIN', 'SAN'];
  if (/[\u0B80-\u0BFF]/u.test(text)) return ['TAM'];
  return ['ENG', ''];
}

function expandSpiritualQuery(query) {
  const folded = foldDiacritics(query).replace(/\s+/gu, ' ').trim();
  const tokens = folded.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const extras = [];
  for (const token of tokens) {
    const alts = SYNONYM_INDEX.get(token);
    if (alts?.length) extras.push(alts[0]);
  }
  return extras.length ? `${folded} ${[...new Set(extras)].slice(0, 4).join(' ')}` : folded;
}

function selectSalientKeywords(query, maxKeywords = 6) {
  // Include Unicode Marks (\p{M}) so Indic scripts (Devanagari, Telugu, Tamil, etc.) keep vowel signs/viramas intact.
  const tokens = foldDiacritics(query).toLocaleLowerCase().match(/[\p{L}\p{M}\p{N}]{2,}/gu) || [];
  // Drop pure standalone numbers (e.g., "100" in "100 coconuts" or "3" in "3 years") so they don't match unrelated ages/counts.
  const nonNumeric = tokens.filter((t) => !LEXICAL_STOPWORDS.has(t) && !/^\d+$/u.test(t));
  const uniqueKeywords = [...new Set(nonNumeric.length ? nonNumeric : tokens.filter((t) => !LEXICAL_STOPWORDS.has(t)))];
  if (uniqueKeywords.length <= maxKeywords) return uniqueKeywords;
  // Prioritize specific/domain/longer terms across the ENTIRE query (beginning, middle, and end)
  // rather than blindly dropping the middle of long questions.
  const scored = uniqueKeywords.map((kw, index) => {
    const hasSynonym = SYNONYM_INDEX.has(kw) ? 3 : 0;
    const isGeneric = GENERIC_CORPUS_TERMS.has(kw) ? -4 : 0;
    const lengthBonus = Math.min(4, Math.floor(kw.length / 3));
    return { kw, index, score: hasSynonym + isGeneric + lengthBonus };
  });
  return scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, maxKeywords)
    .sort((a, b) => a.index - b.index)
    .map((item) => item.kw);
}

function buildLexicalTsQuery(query) {
  const sampled = selectSalientKeywords(query, 6);
  if (!sampled.length) return '';
  const seenGroupKeys = new Set();
  const groups = [];
  for (const kw of sampled) {
    const cleanKw = kw.replace(/[^\p{L}\p{M}\p{N}]/gu, '');
    if (cleanKw.length < 2 || !/[\p{L}\p{N}]/u.test(cleanKw)) continue;
    const alts = [cleanKw, ...(SYNONYM_INDEX.get(cleanKw) || []).map((a) => a.replace(/[^\p{L}\p{M}\p{N}]/gu, '')).filter((a) => a.length >= 2 && /[\p{L}\p{N}]/u.test(a))];
    const deduped = [...new Set(alts)].slice(0, 8);
    const key = [...deduped].sort().join('|');
    if (seenGroupKeys.has(key)) continue;
    seenGroupKeys.add(key);
    groups.push(`(${deduped.join(' | ')})`);
    if (groups.length >= 5) break;
  }
  if (!groups.length) return '';
  if (groups.length === 1) return groups[0];
  // Require at least 2 independent concept groups to co-occur so single generic words never flood lexical results.
  const pairs = [];
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      pairs.push(`(${groups[i]} & ${groups[j]})`);
    }
  }
  return pairs.join(' | ');
}

function buildEnglishTsQuery(query) {
  // Stemmed English tsquery for search_vector_en / distance_english_vector GIN indexes.
  // Keeps Latin ASCII tokens only; non-Latin queries fall back to simple tsquery.
  const sampled = selectSalientKeywords(query, 6)
    .map((kw) => kw.replace(/[^a-z0-9]/gu, ''))
    .filter((kw) => kw.length >= 2);
  if (!sampled.length) return '';
  const seenGroupKeys = new Set();
  const groups = [];
  for (const kw of sampled) {
    const alts = [kw, ...(SYNONYM_INDEX.get(kw) || []).map((a) => a.replace(/[^a-z0-9]/gu, '')).filter((a) => a.length >= 2)];
    const deduped = [...new Set(alts)].slice(0, 6);
    const key = [...deduped].sort().join('|');
    if (seenGroupKeys.has(key)) continue;
    seenGroupKeys.add(key);
    groups.push(`(${deduped.join(' | ')})`);
    if (groups.length >= 5) break;
  }
  if (!groups.length) return '';
  if (groups.length === 1) return groups[0];
  const pairs = [];
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      pairs.push(`(${groups[i]} & ${groups[j]})`);
    }
  }
  return pairs.join(' | ');
}

function buildParadeQueryText(query) {
  const keywords = selectSalientKeywords(query, 8);
  const expanded = [];
  for (const kw of keywords) {
    expanded.push(kw);
    const alts = SYNONYM_INDEX.get(kw);
    if (alts?.length) expanded.push(alts[0]);
  }
  return [...new Set(expanded)].slice(0, 12).join(' ');
}

function toVectorLiteral(vector) {
  if (!Array.isArray(vector) || !vector.length || vector.some((value) => !Number.isFinite(Number(value)))) {
    throw new Error('Embedding vector is empty or invalid');
  }
  return `[${vector.map((value) => Number(value).toString()).join(',')}]`;
}

function quotedPhrases(value) {
  const found = [];
  const add = (candidate) => {
    const text = String(candidate || '').normalize('NFKC').replace(/\s+/gu, ' ').trim()
      .replace(/^[\s"'‘’“”:,.-]+|[\s"'‘’“”?!,.;:-]+$/gu, '');
    const words = text.match(/[\p{L}\p{N}]+/gu)?.length || 0;
    if (text.length >= 6 && text.length <= 180 && words >= 2 && !found.some((item) => item.toLocaleLowerCase() === text.toLocaleLowerCase())) found.push(text);
  };
  for (const match of String(value || '').matchAll(/"([^"\n]{3,})"|“([^”\n]{3,})”|'([^'\n]{3,})'|‘([^’\n]{3,})’/gu)) {
    add(match.slice(1).find(Boolean));
  }
  return found.slice(0, 5);
}

function contractFingerprint(contract) {
  return {
    retrievalSchemaVersion: contract.retrievalSchemaVersion,
    embeddingFormatVersion: contract.embeddingFormatVersion,
    embeddingModel: contract.embeddingModel,
    embeddingModelDigest: contract.embeddingModelDigest,
    embeddingDimension: Number(contract.embeddingDimension),
    recordCount: Number(contract.recordCount),
    lastSyncedAt: contract.lastSyncedAt ? new Date(contract.lastSyncedAt).toISOString() : null,
  };
}

function sameFingerprint(left, right) { return JSON.stringify(contractFingerprint(left)) === JSON.stringify(contractFingerprint(right)); }

function sameContractSchema(left, right) {
  if (!left || !right) return false;
  return left.retrievalSchemaVersion === right.retrievalSchemaVersion
    && left.embeddingFormatVersion === right.embeddingFormatVersion
    && left.embeddingModel === right.embeddingModel
    && left.embeddingModelDigest === right.embeddingModelDigest
    && Number(left.embeddingDimension) === Number(right.embeddingDimension);
}

function parsePgVector(raw) {
  if (Array.isArray(raw)) return raw.map(Number);
  const text = String(raw || '').trim();
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  const values = text.slice(1, -1).split(',').map(Number);
  return values.length && values.every(Number.isFinite) ? values : null;
}

const REPLY_MARKER = /(?:^|\n)\s*(?:Swami\s+Replied|Answer|Reply)(?:\s*:\s*-?|\s+-)\s*/iu;

function replyMarkerEnd(value) {
  const match = String(value || '').match(REPLY_MARKER);
  return match ? Number(match.index) + match[0].length : -1;
}

function sharedBoundaryLength(previous, next, maximum = 1800) {
  const left = String(previous || '');
  const right = String(next || '');
  const limit = Math.min(maximum, left.length, right.length);
  for (let length = limit; length >= 24; length -= 1) {
    if (left.slice(-length) === right.slice(0, length)) return length;
  }
  return 0;
}

function completeAnswerUnit(records, seed = {}) {
  const ordered = [...(records || [])].sort((left, right) =>
    Number(left.metadata?.chunk_index ?? left.sourceOrder ?? 0) - Number(right.metadata?.chunk_index ?? right.sourceOrder ?? 0) ||
    String(left.sourceId).localeCompare(String(right.sourceId)));
  const markerRecordIndex = ordered.findIndex((record) => replyMarkerEnd(record.answer) >= 0);
  const explicitReply = markerRecordIndex >= 0;
  const segments = [];
  let assembled = '';
  for (let index = explicitReply ? markerRecordIndex : 0; index < ordered.length; index += 1) {
    const record = ordered[index];
    const answer = String(record.answer || '');
    let start = explicitReply && index === markerRecordIndex ? replyMarkerEnd(answer) : 0;
    if (start < 0) start = 0;
    let excerpt = answer.slice(start);
    const overlap = assembled ? sharedBoundaryLength(assembled, excerpt) : 0;
    start += overlap;
    excerpt = excerpt.slice(overlap).replace(/^\s+/u, '');
    start += answer.slice(start).length - answer.slice(start).replace(/^\s+/u, '').length;
    if (!excerpt.trim()) continue;
    const end = start + excerpt.length;
    const segment = {
      ...seed,
      sourceId: record.sourceId,
      sourceGroup: record.sourceGroup || record.sourceId,
      sourceOrder: record.sourceOrder,
      title: record.title || seed.title,
      metadata: record.metadata || seed.metadata || {},
      passageIndex: 0,
      start,
      end,
      excerpt,
      answerBoundary: explicitReply ? 'explicit_reply' : 'document',
    };
    segments.push(segment);
    assembled = assembled ? `${assembled}\n\n${excerpt}` : excerpt;
  }
  return {
    sourceGroup: seed.sourceGroup || ordered[0]?.sourceGroup || ordered[0]?.sourceId,
    title: seed.title || ordered[0]?.title || '',
    answerBoundary: explicitReply ? 'explicit_reply' : 'document',
    completeAnswer: assembled,
    segments,
  };
}

function snapSliceBounds(text, start, end) {
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  if (s > 0 && !/\s/u.test(text[s - 1])) {
    const nextSpace = text.indexOf(' ', s);
    const nextNl = text.indexOf('\n', s);
    const candidates = [nextSpace, nextNl].filter((pos) => pos >= s && pos - s <= 60);
    if (candidates.length) s = Math.min(...candidates) + 1;
  }
  if (e < text.length && !/\s/u.test(text[e])) {
    const prevSpace = text.lastIndexOf(' ', e);
    const prevNl = text.lastIndexOf('\n', e);
    const boundary = Math.max(prevSpace, prevNl);
    if (boundary > s && e - boundary <= 60) e = boundary;
  }
  return s < e ? { start: s, end: e } : { start: Math.max(0, start), end: Math.min(text.length, end) };
}

const DEFAULT_CAPABILITIES = Object.freeze({
  hasParadeBm25: false,
  hasFullText: false,
  hasPassEn: false,
  hasDiscEn: false,
  hasRecordsEn: false,
  hasAnswerUnitEng: false,
  hasRecordTitleEng: false,
});

class CorpusReader {
  constructor({ liveOnly = false, cacheInspectMs = 0 } = {}) {
    this.holder = new ConfigurablePool({ readOnly: true, applicationName: 'local-corpus-gpt-index-reader' });
    this.liveOnly = Boolean(liveOnly);
    this.cacheInspectMs = Math.max(0, Number(cacheInspectMs) || 0);
    this._inspectStatusCache = null;
    this._inspectStatusAt = 0;
    this._capsCache = null;
    this._capsFingerprint = '';
    this._capsCheckedAt = 0;
  }

  async configure(connection) { return this.holder.configure(connection); }
  pool() {
    if (!this.holder.pool) throw new Error('Corpus database is not configured');
    return this.holder.pool;
  }

  async detectCapabilities() {
    // Only inspect schema capabilities on a configured real pool; mocked unit-test pools stay default.
    const fp = this.holder.fingerprint;
    if (!fp) return DEFAULT_CAPABILITIES;
    const now = Date.now();
    if (this._capsCache && this._capsFingerprint === fp && (now - this._capsCheckedAt) < 300_000) {
      return this._capsCache;
    }
    try {
      const { rows: [row] } = await this.pool().query(`
        SELECT
          (EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_search')
            AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_records_bm25_idx')
            AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_passages_bm25_idx')) AS "hasParadeBm25",
          EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'semantic_qa' AND indexname = 'semantic_qa_records_bm25_idx' AND indexdef LIKE '%full_text%') AS "hasFullText",
          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'semantic_qa' AND table_name = 'passages' AND column_name = 'search_vector_en') AS "hasPassEn",
          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'semantic_qa' AND table_name = 'discovery_passages' AND column_name = 'search_vector_en') AS "hasDiscEn",
          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'semantic_qa' AND table_name = 'records' AND column_name = 'search_vector_en') AS "hasRecordsEn",
          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'semantic_qa' AND table_name = 'answer_units' AND column_name = 'distance_english_vector') AS "hasAnswerUnitEng",
          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'semantic_qa' AND table_name = 'records' AND column_name = 'distance_english_title_vector') AS "hasRecordTitleEng"
      `);
      const caps = {
        hasParadeBm25: Boolean(row?.hasParadeBm25),
        hasFullText: Boolean(row?.hasParadeBm25 && row?.hasFullText),
        hasPassEn: Boolean(row?.hasPassEn),
        hasDiscEn: Boolean(row?.hasDiscEn),
        hasRecordsEn: Boolean(row?.hasRecordsEn),
        hasAnswerUnitEng: Boolean(row?.hasAnswerUnitEng),
        hasRecordTitleEng: Boolean(row?.hasRecordTitleEng),
      };
      this._capsCache = caps;
      this._capsFingerprint = fp;
      this._capsCheckedAt = now;
      return caps;
    } catch {
      return DEFAULT_CAPABILITIES;
    }
  }

  async inspect(connection) {
    const pool = await this.configure(connection);
    const now = Date.now();
    let status = (this.cacheInspectMs > 0 && this._inspectStatusCache && (now - this._inspectStatusAt) < this.cacheInspectMs)
      ? this._inspectStatusCache
      : null;
    if (!status) {
      const result = await pool.query(`
        SELECT current_database() AS database, current_user AS "user",
               to_regclass('semantic_qa.corpus') IS NOT NULL AS "hasCorpus",
               to_regclass('semantic_qa.records') IS NOT NULL AS "hasRecords",
               to_regclass('semantic_qa.passages') IS NOT NULL AS "hasPassages",
               to_regclass('semantic_qa.answer_units') IS NOT NULL AS "hasAnswerUnits",
               to_regclass('semantic_qa.discovery_passages') IS NOT NULL AS "hasDiscoveryPassages",
               to_regclass('semantic_qa.source_aliases') IS NOT NULL AS "hasSourceAliases",
               has_schema_privilege(current_user, 'semantic_qa', 'USAGE') AS "schemaUsage",
               CASE WHEN to_regclass('semantic_qa.corpus') IS NULL THEN false
                    ELSE has_table_privilege(current_user, 'semantic_qa.corpus', 'SELECT') END AS "corpusSelect",
               CASE WHEN to_regclass('semantic_qa.records') IS NULL THEN false
                    ELSE has_table_privilege(current_user, 'semantic_qa.records', 'SELECT') END AS "recordsSelect",
               CASE WHEN to_regclass('semantic_qa.passages') IS NULL THEN false
                    ELSE has_table_privilege(current_user, 'semantic_qa.passages', 'SELECT') END AS "passagesSelect",
               CASE WHEN to_regclass('semantic_qa.answer_units') IS NULL THEN false
                    ELSE has_table_privilege(current_user, 'semantic_qa.answer_units', 'SELECT') END AS "answerUnitsSelect",
               CASE WHEN to_regclass('semantic_qa.discovery_passages') IS NULL THEN false
                    ELSE has_table_privilege(current_user, 'semantic_qa.discovery_passages', 'SELECT') END AS "discoveryPassagesSelect",
               CASE WHEN to_regclass('semantic_qa.source_aliases') IS NULL THEN false
                    ELSE has_table_privilege(current_user, 'semantic_qa.source_aliases', 'SELECT') END AS "sourceAliasesSelect"
      `);
      status = result.rows[0];
      if (!status.hasCorpus || !status.hasRecords || !status.hasPassages || !status.hasAnswerUnits || !status.hasDiscoveryPassages || !status.hasSourceAliases) {
        throw Object.assign(new Error('The corpus index is incomplete; corpus, records, passages, answer_units, discovery_passages, and source_aliases are required.'), { statusCode: 409 });
      }
      if (!status.schemaUsage || !status.corpusSelect || !status.recordsSelect || !status.passagesSelect || !status.answerUnitsSelect || !status.discoveryPassagesSelect || !status.sourceAliasesSelect) {
        throw Object.assign(new Error('The configured corpus account needs read-only SELECT access to the semantic_qa index tables.'), { statusCode: 403 });
      }
      if (this.cacheInspectMs > 0) {
        this._inspectStatusCache = status;
        this._inspectStatusAt = now;
      }
    }
    const corpus = await pool.query(`
      SELECT id, embedding_model AS "embeddingModel", embedding_model_digest AS "embeddingModelDigest",
             embedding_dimension AS "embeddingDimension", embedding_format_version AS "embeddingFormatVersion",
             retrieval_schema_version AS "retrievalSchemaVersion", record_count AS "recordCount",
             last_synced_at AS "lastSyncedAt", updated_at AS "updatedAt"
      FROM semantic_qa.corpus WHERE id = 'default'
    `);
    if (!corpus.rows[0]) throw Object.assign(new Error('No active corpus index was found.'), { statusCode: 409 });
    const contract = corpus.rows[0];
    if (!SUPPORTED_SCHEMA_VERSIONS.has(contract.retrievalSchemaVersion)) {
      throw Object.assign(new Error(`GPT supports answer-unit v5–v9 retrieval schemas; the index reports ${contract.retrievalSchemaVersion || 'unknown'}.`), { statusCode: 409 });
    }
    if (contract.embeddingFormatVersion && !EMBEDDING_FORMATS.has(contract.embeddingFormatVersion)) {
      throw Object.assign(new Error(`GPT cannot query embedding format ${contract.embeddingFormatVersion || 'unknown'} safely.`), { statusCode: 409 });
    }
    return { ...status, contract: contractFingerprint(contract) };
  }

  /**
   * Read pre-computed title embeddings from semantic_qa.discovery_passages so
   * source-question reranking requires zero runtime embedding CPU.
   */
  async getTitleEmbeddings(sourceIds) {
    const uniqueIds = [...new Set((sourceIds || []).map(String).filter(Boolean))];
    if (!uniqueIds.length) return new Map();
    const result = await this.pool().query(`
      SELECT DISTINCT ON (source_id) source_id AS "sourceId", embedding::text AS embedding
      FROM semantic_qa.discovery_passages
      WHERE discovery_kind = 'title' AND source_id = ANY($1::text[])
      ORDER BY source_id, discovery_index ASC
    `, [uniqueIds]);
    const vectors = new Map();
    for (const row of result.rows) {
      const vec = parsePgVector(row.embedding);
      if (vec) vectors.set(String(row.sourceId), vec);
    }
    return vectors;
  }

  /**
   * Read pre-computed paired_question (per answer_unit) AND title embeddings from
   * semantic_qa.discovery_passages so multi-Q&A discourses match their specific question.
   */
  async getQuestionEmbeddings(items) {
    const list = Array.isArray(items) ? items : [];
    const sourceIds = [...new Set(list.map((i) => String(i.sourceId || '')).filter(Boolean))];
    const unitIds = [...new Set(list.map((i) => String(i.answerUnitId || '')).filter(Boolean))];
    if (!sourceIds.length) return { byUnit: new Map(), bySource: new Map() };
    const result = await this.pool().query(`
      SELECT source_id AS "sourceId", answer_unit_id AS "answerUnitId",
             discovery_kind AS kind, embedding::text AS embedding
      FROM semantic_qa.discovery_passages
      WHERE (discovery_kind = 'title' AND source_id = ANY($1::text[]))
         OR (discovery_kind = 'paired_question' AND answer_unit_id IS NOT NULL AND answer_unit_id = ANY($2::text[]))
      ORDER BY discovery_index ASC
    `, [sourceIds, unitIds]);
    const byUnit = new Map();
    const bySource = new Map();
    for (const row of result.rows) {
      const vec = parsePgVector(row.embedding);
      if (!vec) continue;
      if (row.kind === 'paired_question' && row.answerUnitId && !byUnit.has(String(row.answerUnitId))) {
        byUnit.set(String(row.answerUnitId), vec);
      }
      if (row.kind === 'title' && row.sourceId && !bySource.has(String(row.sourceId))) {
        bySource.set(String(row.sourceId), vec);
      }
    }
    return { byUnit, bySource };
  }

  /**
   * Filter candidates to records that are currently published and active in
   * semantic_source.usp_live_documents, attaching their latest canonical hrefs.
   * Deliberately does NOT filter on xmin-derived source_revision so URL slug
   * renames or metadata/content edits never blacklist live published content.
   */
  async filterLiveCandidates(items) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return [];
    const sourceIds = [...new Set(list.map((item) => String(item.sourceId || '')).filter(Boolean))];
    if (!sourceIds.length) return [];
    const result = await this.pool().query(`
      SELECT r.source_id AS "sourceId", l.href
      FROM semantic_qa.records r
      JOIN semantic_source.usp_live_documents l
        ON l.source_table = r.metadata->>'source_table'
       AND l.origin = r.metadata->>'original_record_id'
      WHERE r.source_id = ANY($1::text[])
        AND coalesce((r.metadata->>'published_on_website')::boolean, true) = true
    `, [sourceIds]);
    const liveHrefById = new Map(result.rows.map((row) => [String(row.sourceId), row.href || null]));
    return list
      .filter((item) => liveHrefById.has(String(item.sourceId)))
      .map((item) => {
        const href = liveHrefById.get(String(item.sourceId)) || item.href || item.metadata?.destination_url || null;
        return {
          ...item,
          ...(href ? { href, metadata: { ...(item.metadata || {}), href } } : {}),
        };
      });
  }

  async currentContract() {
    const result = await this.pool().query(`SELECT embedding_model AS "embeddingModel",
      embedding_model_digest AS "embeddingModelDigest", embedding_dimension AS "embeddingDimension",
      embedding_format_version AS "embeddingFormatVersion", retrieval_schema_version AS "retrievalSchemaVersion",
      record_count AS "recordCount", last_synced_at AS "lastSyncedAt"
      FROM semantic_qa.corpus WHERE id = 'default'`);
    if (!result.rows[0]) throw new Error('The active corpus contract disappeared');
    return contractFingerprint(result.rows[0]);
  }

  async topicDocuments() {
    const result = await this.pool().query(`
      WITH ranked AS (
        SELECT r.source_id, coalesce(r.source_group, r.source_id) AS document_group,
               r.question, r.metadata, r.embedding::text AS record_embedding,
               row_number() OVER (PARTITION BY coalesce(r.source_group, r.source_id)
                 ORDER BY r.source_order NULLS LAST, r.source_id) AS document_rank
        FROM semantic_qa.records r
      )
      SELECT ranked.source_id AS "sourceId", ranked.document_group AS "sourceGroup", ranked.question AS title,
             ranked.metadata, coalesce(pe.passage_embedding, ranked.record_embedding) AS embedding
      FROM ranked
      LEFT JOIN LATERAL (
        SELECT p.embedding::text AS passage_embedding
        FROM semantic_qa.passages p
        WHERE p.source_id = ranked.source_id
        ORDER BY p.passage_index
        LIMIT 1
      ) pe ON true
      WHERE ranked.document_rank = 1
      ORDER BY ranked.document_group, ranked.source_id
    `);
    return result.rows;
  }

  async topicEvidence(sourceIds) {
    const references = [...new Set((sourceIds || []).map(String).filter(Boolean))];
    if (!references.length) return [];
    const result = await this.pool().query(`
      WITH requested(source_id, rank) AS (
        SELECT source_id, ordinality::integer
        FROM unnest($1::text[]) WITH ORDINALITY AS input(source_id, ordinality)
      )
      SELECT r.source_id AS "sourceId", r.source_group AS "sourceGroup", r.question AS title,
             r.metadata, p.passage_index AS "passageIndex", p.citation_start_offset AS start,
             p.citation_end_offset AS "end", p.citation_text AS excerpt, requested.rank
      FROM requested JOIN semantic_qa.records r USING (source_id)
      JOIN LATERAL (
        SELECT passage_index, citation_start_offset, citation_end_offset, citation_text
        FROM semantic_qa.passages WHERE source_id = requested.source_id
        ORDER BY passage_index LIMIT 1
      ) p ON true
      ORDER BY requested.rank
    `, [references]);
    return result.rows;
  }

  async searchProbe(vector, query, { channelLimit = 40, resultLimit = 60, languages = null, signal } = {}) {
    if (signal?.aborted) throw Object.assign(new Error('Retrieval cancelled'), { name: 'AbortError' });
    const caps = await this.detectCapabilities();
    const pool = this.pool();
    const client = await pool.connect();
    const phrases = quotedPhrases(query);
    const structuredTsQuery = buildLexicalTsQuery(query);
    const lexicalQuery = structuredTsQuery || expandSpiritualQuery(query);
    const isStructuredTsQuery = Boolean(structuredTsQuery);
    const englishTsQuery = buildEnglishTsQuery(query);
    const paradeText = buildParadeQueryText(query);
    const allowedLanguages = Array.isArray(languages) ? languages : detectQueryLanguages(query);
    const queryWordCount = String(query || '').match(/[\p{L}\p{N}]+/gu)?.length || 0;
    const allowFuzzy = !phrases.length && queryWordCount > 0 && queryWordCount <= 4;
    let released = false;
    let aborted = false;
    let cancelTimer = null;
    const release = (destroy = false) => {
      if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null; }
      if (!released) { released = true; client.release(destroy); }
    };
    const onAbort = () => {
      aborted = true;
      const pid = client.processID;
      if (pid && typeof pool.query === 'function') {
        pool.query('SELECT pg_cancel_backend($1)', [pid]).catch(() => undefined);
      }
      cancelTimer = setTimeout(() => release(true), 1000);
    };

    const recordFilter = (alias = 'r') => `
      coalesce((${alias}.metadata->>'published_on_website')::boolean, true) = true
      AND coalesce((${alias}.metadata->>'reference_only')::boolean, false) = false
      AND (cardinality($10::text[]) = 0 OR upper(coalesce(${alias}.metadata->>'language', '')) = ANY($10::text[]))
    `;

    // Build schema-aware English / ParadeDB BM25 channel CTE dynamically so the query runs
    // at full power on ParadeDB pg18 (prod), answer-unit-v9, AND answer-unit-v8 (local).
    let extraLexicalCte = '';
    let extraLexicalUnion = '';
    if (caps.hasParadeBm25 && paradeText) {
      const docField = caps.hasFullText ? 'r.full_text' : 'r.answer';
      // Keep pdb.score() inside pure single-table raw CTEs (no JOIN/window on pdb.score) so
      // ParadeDB 0.28+ uses fast Tantivy Top-K pushdown with zero JoinScan warnings.
      extraLexicalCte = `,
        bm25_passages_raw AS MATERIALIZED (
          SELECT p.source_id, p.passage_index, pdb.score(p) AS sc
          FROM semantic_qa.passages p
          WHERE (p.passage_text ||| $11 OR p.associated_question ||| $11)
          ORDER BY sc DESC LIMIT ($3 * 3)
        ),
        bm25_passages AS MATERIALIZED (
          SELECT b.source_id, b.passage_index,
                 row_number() OVER (ORDER BY b.sc DESC, b.source_id, b.passage_index) AS rank,
                 'bm25_passage'::text AS channel, 1.25::float8 AS weight
          FROM bm25_passages_raw b
          JOIN semantic_qa.records r USING (source_id)
          WHERE ${recordFilter('r')}
          ORDER BY b.sc DESC, b.source_id, b.passage_index LIMIT $3
        ),
        bm25_records_raw AS MATERIALIZED (
          SELECT r.source_id, pdb.score(r) AS sc
          FROM semantic_qa.records r
          WHERE (${docField} ||| $11 OR r.question ||| $11)
          ORDER BY sc DESC LIMIT ($3 * 3)
        ),
        bm25_records_filtered AS MATERIALIZED (
          SELECT br.source_id,
                 row_number() OVER (ORDER BY br.sc DESC, br.source_id) AS rank
          FROM bm25_records_raw br
          JOIN semantic_qa.records r USING (source_id)
          WHERE ${recordFilter('r')}
          ORDER BY br.sc DESC, br.source_id LIMIT $3
        ),
        bm25_records AS MATERIALIZED (
          SELECT br.source_id, p.passage_index, br.rank,
                 'bm25_record'::text AS channel, 0.95::float8 AS weight
          FROM bm25_records_filtered br CROSS JOIN input i
          JOIN LATERAL (
            SELECT candidate.passage_index FROM semantic_qa.passages candidate
            WHERE candidate.source_id = br.source_id
            ORDER BY candidate.embedding <=> i.embedding, candidate.passage_index LIMIT 1
          ) p ON true
        )`;
      extraLexicalUnion = 'UNION ALL SELECT * FROM bm25_passages UNION ALL SELECT * FROM bm25_records';
    } else if (caps.hasAnswerUnitEng && englishTsQuery) {
      extraLexicalCte = `,
        english_units_raw AS MATERIALIZED (
          SELECT au.source_id, au.answer_unit_id,
                 row_number() OVER (
                   ORDER BY (ts_rank_cd(au.distance_english_context_vector, i.en_terms) * 1.4
                           + ts_rank_cd(au.distance_english_vector, i.en_terms)) DESC,
                            au.source_id, au.unit_index
                 ) AS rank
          FROM semantic_qa.answer_units au
          JOIN semantic_qa.records r USING (source_id)
          CROSS JOIN input i
          WHERE i.en_terms::text <> ''
            AND (au.distance_english_vector @@ i.en_terms OR au.distance_english_context_vector @@ i.en_terms)
            AND ${recordFilter('r')}
          ORDER BY (ts_rank_cd(au.distance_english_context_vector, i.en_terms) * 1.4
                  + ts_rank_cd(au.distance_english_vector, i.en_terms)) DESC,
                   au.source_id, au.unit_index LIMIT $3
        ),
        english_units AS MATERIALIZED (
          SELECT eu.source_id, p.passage_index, eu.rank,
                 'english_unit_lexical'::text AS channel, 1.15::float8 AS weight
          FROM english_units_raw eu CROSS JOIN input i
          JOIN LATERAL (
            SELECT candidate.passage_index FROM semantic_qa.passages candidate
            WHERE candidate.source_id = eu.source_id
              AND candidate.answer_unit_id = eu.answer_unit_id
            ORDER BY candidate.embedding <=> i.embedding, candidate.passage_index LIMIT 1
          ) p ON true
        )`;
      extraLexicalUnion = 'UNION ALL SELECT * FROM english_units';
    }

    const passageLexicalCond = caps.hasPassEn
      ? `((i.terms::text <> '' AND p.search_vector @@ i.terms) OR (i.en_terms::text <> '' AND p.search_vector_en @@ i.en_terms))`
      : `(i.terms::text <> '' AND p.search_vector @@ i.terms)`;
    const passageLexicalRank = caps.hasPassEn
      ? `GREATEST(CASE WHEN i.terms::text <> '' THEN ts_rank_cd(p.search_vector, i.terms) ELSE 0 END, CASE WHEN i.en_terms::text <> '' THEN ts_rank_cd(p.search_vector_en, i.en_terms) ELSE 0 END)`
      : `ts_rank_cd(p.search_vector, i.terms)`;

    const titleMatchCond = caps.hasRecordTitleEng
      ? `((i.en_terms::text <> '' AND r.distance_english_title_vector @@ i.en_terms) OR (i.terms::text <> '' AND r.search_vector @@ i.terms))`
      : caps.hasRecordsEn
        ? `((i.en_terms::text <> '' AND r.search_vector_en @@ i.en_terms) OR (i.terms::text <> '' AND r.search_vector @@ i.terms))`
        : `(i.terms::text <> '' AND r.search_vector @@ i.terms)`;
    const titleMatchRank = caps.hasRecordTitleEng
      ? `GREATEST(CASE WHEN i.en_terms::text <> '' THEN ts_rank_cd(r.distance_english_title_vector, i.en_terms) * 1.4 ELSE 0 END, CASE WHEN i.terms::text <> '' THEN ts_rank_cd(r.search_vector, i.terms) ELSE 0 END)`
      : caps.hasRecordsEn
        ? `GREATEST(CASE WHEN i.en_terms::text <> '' THEN ts_rank_cd(r.search_vector_en, i.en_terms) ELSE 0 END, CASE WHEN i.terms::text <> '' THEN ts_rank_cd(r.search_vector, i.terms) ELSE 0 END)`
        : `ts_rank_cd(r.search_vector, i.terms)`;

    const discLexicalCond = caps.hasDiscEn
      ? `((i.terms::text <> '' AND d.search_vector @@ i.terms) OR (i.en_terms::text <> '' AND d.search_vector_en @@ i.en_terms))`
      : `(i.terms::text <> '' AND d.search_vector @@ i.terms)`;
    const discLexicalRank = caps.hasDiscEn
      ? `GREATEST(CASE WHEN i.terms::text <> '' THEN ts_rank_cd(d.search_vector, i.terms) ELSE 0 END, CASE WHEN i.en_terms::text <> '' THEN ts_rank_cd(d.search_vector_en, i.en_terms) ELSE 0 END)`
      : `ts_rank_cd(d.search_vector, i.terms)`;

    try {
      if (signal?.aborted) throw Object.assign(new Error('Retrieval cancelled'), { name: 'AbortError' });
      signal?.addEventListener('abort', onAbort, { once: true });
      await client.query('BEGIN READ ONLY');
      const rawOversample = Math.max(120, Number(channelLimit) * 3);
      const efSearch = Math.min(400, Math.max(140, rawOversample + 20));
      await client.query(`SET LOCAL hnsw.ef_search = ${efSearch}`);
      await client.query('SET LOCAL pg_trgm.word_similarity_threshold = 0.35');
      const result = await client.query(`
        WITH input AS MATERIALIZED (
          SELECT $1::vector AS embedding, $2::text AS text,
                 CASE WHEN $8::boolean THEN to_tsquery('simple'::regconfig, $7) ELSE websearch_to_tsquery('simple'::regconfig, $7) END AS terms,
                 CASE WHEN $9::text <> '' THEN to_tsquery('english'::regconfig, $9) ELSE ''::tsquery END AS en_terms,
                 $4::text[] AS phrases
        ),
        dense_raw AS MATERIALIZED (
          SELECT p.source_id, p.passage_index, p.embedding <=> $1::vector AS dist
          FROM semantic_qa.passages p
          ORDER BY p.embedding <=> $1::vector LIMIT ($3 * 3)
        ),
        dense AS MATERIALIZED (
          SELECT d.source_id, d.passage_index,
                 row_number() OVER (ORDER BY d.dist, d.source_id, d.passage_index) AS rank,
                 'dense'::text AS channel, 2.0::float8 AS weight
          FROM dense_raw d
          JOIN semantic_qa.records r USING (source_id)
          WHERE ${recordFilter('r')}
          ORDER BY d.dist, d.source_id, d.passage_index LIMIT $3
        ),
        passage_lexical AS MATERIALIZED (
          SELECT p.source_id, p.passage_index,
                 row_number() OVER (ORDER BY ${passageLexicalRank} DESC, p.source_id, p.passage_index) AS rank,
                 'passage_lexical'::text AS channel, 1.1::float8 AS weight
          FROM semantic_qa.passages p
          JOIN semantic_qa.records r USING (source_id)
          CROSS JOIN input i
          WHERE ${passageLexicalCond} AND ${recordFilter('r')}
          ORDER BY ${passageLexicalRank} DESC, p.source_id, p.passage_index LIMIT $3
        ),
        exact_phrase AS MATERIALIZED (
          SELECT p.source_id, p.passage_index,
                 row_number() OVER (ORDER BY max(length(phrase)) DESC, length(p.passage_text), p.source_id, p.passage_index) AS rank,
                 'exact_phrase'::text AS channel, 3.5::float8 AS weight
          FROM semantic_qa.passages p
          JOIN semantic_qa.records r USING (source_id)
          CROSS JOIN input i CROSS JOIN LATERAL unnest(i.phrases) phrase
          WHERE position(lower(phrase) in lower(p.passage_text)) > 0 AND ${recordFilter('r')}
          GROUP BY p.source_id, p.passage_index, p.passage_text
          ORDER BY max(length(phrase)) DESC, length(p.passage_text), p.source_id, p.passage_index LIMIT $3
        ),
        title_matches AS MATERIALIZED (
          SELECT r.source_id,
                 row_number() OVER (ORDER BY ${titleMatchRank} DESC, r.source_id) AS rank
          FROM semantic_qa.records r CROSS JOIN input i
          WHERE ${titleMatchCond} AND ${recordFilter('r')}
          ORDER BY ${titleMatchRank} DESC, r.source_id LIMIT $3
        ),
        title_discovery AS MATERIALIZED (
          SELECT t.source_id, p.passage_index, t.rank, 'title_discovery'::text AS channel, 0.9::float8 AS weight
          FROM title_matches t CROSS JOIN input i
          JOIN LATERAL (
            SELECT candidate.passage_index FROM semantic_qa.passages candidate
            WHERE candidate.source_id = t.source_id
            ORDER BY candidate.embedding <=> i.embedding, candidate.passage_index LIMIT 1
          ) p ON true
        ),
        discovery_dense_raw AS MATERIALIZED (
          SELECT d.source_id, d.answer_unit_id, d.discovery_index, d.discovery_kind, d.embedding <=> $1::vector AS dist
          FROM semantic_qa.discovery_passages d
          ORDER BY d.embedding <=> $1::vector LIMIT ($3 * 3)
        ),
        discovery_dense_filtered AS MATERIALIZED (
          SELECT dd.source_id, dd.answer_unit_id, dd.discovery_index,
                 row_number() OVER (ORDER BY dd.dist, dd.source_id, dd.discovery_index) AS rank
          FROM discovery_dense_raw dd
          JOIN semantic_qa.records r USING (source_id)
          WHERE dd.discovery_kind <> 'reference' AND ${recordFilter('r')}
          ORDER BY dd.dist, dd.source_id, dd.discovery_index LIMIT $3
        ),
        discovery_dense AS MATERIALIZED (
          SELECT dd.source_id, p.passage_index, dd.rank,
                 'question_discovery_dense'::text AS channel, 1.45::float8 AS weight
          FROM discovery_dense_filtered dd CROSS JOIN input i
          JOIN LATERAL (
            SELECT candidate.passage_index FROM semantic_qa.passages candidate
            WHERE candidate.source_id = dd.source_id
              AND (dd.answer_unit_id IS NULL OR candidate.answer_unit_id = dd.answer_unit_id)
            ORDER BY candidate.embedding <=> i.embedding, candidate.passage_index LIMIT 1
          ) p ON true
        ),
        discovery_lexical_raw AS MATERIALIZED (
          SELECT d.source_id, d.answer_unit_id, d.discovery_index,
                 row_number() OVER (ORDER BY ${discLexicalRank} DESC, d.source_id, d.discovery_index) AS rank
          FROM semantic_qa.discovery_passages d
          JOIN semantic_qa.records r USING (source_id)
          CROSS JOIN input i
          WHERE d.discovery_kind <> 'reference' AND ${discLexicalCond} AND ${recordFilter('r')}
          ORDER BY ${discLexicalRank} DESC, d.source_id, d.discovery_index LIMIT $3
        ),
        discovery_lexical AS MATERIALIZED (
          SELECT dl.source_id, p.passage_index, dl.rank,
                 'question_discovery_lexical'::text AS channel, 0.85::float8 AS weight
          FROM discovery_lexical_raw dl CROSS JOIN input i
          JOIN LATERAL (
            SELECT candidate.passage_index FROM semantic_qa.passages candidate
            WHERE candidate.source_id = dl.source_id
              AND (dl.answer_unit_id IS NULL OR candidate.answer_unit_id = dl.answer_unit_id)
            ORDER BY candidate.embedding <=> i.embedding, candidate.passage_index LIMIT 1
          ) p ON true
        ),
        fuzzy AS MATERIALIZED (
          SELECT r.source_id, p.passage_index,
                 row_number() OVER (ORDER BY word_similarity(i.text, r.question) DESC, r.source_id) AS rank,
                 'fuzzy'::text AS channel, 0.35::float8 AS weight
          FROM semantic_qa.records r CROSS JOIN input i
          JOIN LATERAL (
            SELECT candidate.passage_index FROM semantic_qa.passages candidate
            WHERE candidate.source_id = r.source_id
            ORDER BY candidate.embedding <=> i.embedding, candidate.passage_index LIMIT 1
          ) p ON true
          WHERE $6::boolean AND length(i.text) >= 8 AND i.text <% r.question AND ${recordFilter('r')}
          ORDER BY word_similarity(i.text, r.question) DESC, r.source_id LIMIT $3
        )${extraLexicalCte},
        channel_rows AS (
          SELECT * FROM dense UNION ALL SELECT * FROM passage_lexical UNION ALL SELECT * FROM exact_phrase
          UNION ALL SELECT * FROM title_discovery UNION ALL SELECT * FROM discovery_dense
          UNION ALL SELECT * FROM discovery_lexical UNION ALL SELECT * FROM fuzzy
          ${extraLexicalUnion}
        ),
        -- DisMax lexical fusion: take the strongest lexical channel + small consensus bonus so
        -- redundant lexical hits on generic keywords never triple-count and overpower dense semantics.
        fused_raw AS MATERIALIZED (
          SELECT source_id, passage_index,
                 coalesce(sum(weight / (60.0 + rank)) FILTER (WHERE channel IN ('dense', 'question_discovery_dense', 'exact_phrase')), 0.0)
                 + coalesce(max(weight / (60.0 + rank)) FILTER (WHERE channel NOT IN ('dense', 'question_discovery_dense', 'exact_phrase')), 0.0)
                 + CASE WHEN count(DISTINCT channel) FILTER (WHERE channel NOT IN ('dense', 'question_discovery_dense', 'exact_phrase')) >= 2
                        THEN 0.004 ELSE 0.0 END AS base_score,
                 array_agg(DISTINCT channel ORDER BY channel) AS channels
          FROM channel_rows GROUP BY source_id, passage_index
        ),
        fused AS MATERIALIZED (
          SELECT fr.source_id, fr.passage_index, fr.channels,
                 1 - (p.embedding <=> i.embedding) AS similarity,
                 CASE
                   WHEN 'exact_phrase' = ANY(fr.channels) THEN fr.base_score
                   WHEN (1 - (p.embedding <=> i.embedding)) < 0.48 THEN fr.base_score * 0.45
                   ELSE fr.base_score * (0.65 + GREATEST(0.0, 1 - (p.embedding <=> i.embedding)))
                 END AS score
          FROM fused_raw fr
          JOIN semantic_qa.passages p USING (source_id, passage_index)
          CROSS JOIN input i
          ORDER BY score DESC, similarity DESC, fr.source_id, fr.passage_index LIMIT $5
        )
        SELECT r.source_id AS "sourceId", r.source_group AS "sourceGroup", r.source_order AS "sourceOrder",
               r.question AS title, r.metadata, p.passage_index AS "passageIndex", p.passage_text AS excerpt,
               p.citation_text AS "citationText", p.citation_start_offset AS "citationStart",
               p.citation_end_offset AS "citationEnd", p.answer_unit_id AS "answerUnitId",
               p.associated_question AS "associatedQuestion",
               p.author, p.unit_kind AS "unitKind", p.context_complete AS "contextComplete",
               p.story_complete AS "storyComplete",
               p.start_offset AS start, p.end_offset AS "end", f.score, f.channels,
               f.similarity,
               ${passageLexicalRank} AS "lexicalScore"
        FROM fused f JOIN semantic_qa.passages p USING (source_id, passage_index)
        JOIN semantic_qa.records r USING (source_id) CROSS JOIN input i
        ORDER BY f.score DESC, f.similarity DESC, r.source_id, p.passage_index
      `, [
        toVectorLiteral(vector),
        foldDiacritics(query),
        Math.max(5, Math.min(120, channelLimit)),
        phrases,
        Math.max(10, Math.min(320, resultLimit)),
        allowFuzzy,
        lexicalQuery,
        isStructuredTsQuery,
        englishTsQuery,
        allowedLanguages,
        ...(caps.hasParadeBm25 && paradeText ? [paradeText] : []),
      ]);
      await client.query('COMMIT');
      return result.rows;
    } catch (error) {
      if (!released) await client.query('ROLLBACK').catch(() => undefined);
      if (aborted || signal?.aborted) throw Object.assign(new Error('Retrieval cancelled'), { name: 'AbortError' });
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      release(aborted);
    }
  }

  fuseProbeResults(probeResults, limit = 60) {
    const map = new Map();
    probeResults.forEach(({ probe, rows }, probeIndex) => rows.forEach((row, rowIndex) => {
      const key = `${row.sourceId}:${row.passageIndex}`;
      const current = map.get(key) || {
        ...row, key, channels: [], probes: [], scores: { fused: 0, denseSimilarity: Number(row.similarity) || 0, lexical: Number(row.lexicalScore) || 0 },
      };
      const probeWeight = (probe?.purpose === 'relationship' || probe?.purpose === 'counterevidence') ? 0.65 : 1.6;
      current.scores.fused += probeWeight / (60 + rowIndex + 1);
      current.scores.denseSimilarity = Math.max(current.scores.denseSimilarity, Number(row.similarity) || 0);
      current.scores.lexical = Math.max(current.scores.lexical, Number(row.lexicalScore) || 0);
      current.channels = [...new Set([...current.channels, ...(row.channels || [])])];
      current.probes.push({ index: probeIndex, text: probe.text, purpose: probe.purpose || 'primary', rank: rowIndex + 1 });
      map.set(key, current);
    }));
    // Reward multi-channel consensus + strong dense similarity without drowning single-probe semantic hits.
    const rankValue = (item) => item.scores.fused * (0.4 + Math.max(0, item.scores.denseSimilarity));
    const sorted = [...map.values()].sort((a, b) => rankValue(b) - rankValue(a) || b.scores.fused - a.scores.fused);
    const groups = new Map();
    const units = new Set();
    return sorted.filter((item) => {
      // Keep at most 1 top passage per answer_unit_id so a single long unit cannot crowd out other teachings.
      const unitId = item.answerUnitId ? String(item.answerUnitId) : '';
      if (unitId && units.has(unitId)) return false;
      const group = String(item.sourceGroup || item.sourceId);
      const count = groups.get(group) || 0;
      if (count >= 3) return false;
      if (unitId) units.add(unitId);
      groups.set(group, count + 1);
      return true;
    }).slice(0, limit).map((item, index) => ({ ...item, retrievalRank: index + 1 }));
  }

  async expandEvidence(item, window = 1, maxChars = 2800) {
    const unitId = item.answerUnitId ? String(item.answerUnitId) : null;
    const result = await this.pool().query(`
      WITH selected AS (
        SELECT p.source_id, p.passage_index, p.answer_unit_id,
               coalesce(p.citation_text, p.passage_text) AS passage_text,
               coalesce(p.citation_start_offset, p.start_offset) AS start_offset,
               coalesce(p.citation_end_offset, p.end_offset) AS end_offset,
               r.question, r.answer, r.metadata, r.source_group, r.source_order
        FROM semantic_qa.passages p JOIN semantic_qa.records r USING (source_id)
        WHERE p.source_id = $1
          AND ($4::text IS NULL OR p.answer_unit_id = $4)
          AND p.passage_index BETWEEN $2::integer - $3::integer AND $2::integer + $3::integer
      )
      SELECT source_id AS "sourceId", passage_index AS "passageIndex", answer_unit_id AS "answerUnitId",
             passage_text AS excerpt, start_offset AS start, end_offset AS "end",
             question AS title, metadata, source_group AS "sourceGroup",
             source_order AS "sourceOrder", answer AS "sourceAnswer"
      FROM selected ORDER BY passage_index
    `, [item.sourceId, item.passageIndex, Math.max(0, Math.min(2, window)), unitId]);
    if (!result.rows.length) return [item];
    const center = result.rows.find((row) => Number(row.passageIndex) === Number(item.passageIndex)) || result.rows[0];
    // Strictly restrict expansion to the same answer_unit_id as the center passage so devotee
    // questions or adjacent unrelated Q&As in multi-topic discourses can NEVER bleed into Swami's text.
    const centerUnitId = center.answerUnitId ? String(center.answerUnitId) : unitId;
    const unitRows = centerUnitId
      ? result.rows.filter((row) => !row.answerUnitId || String(row.answerUnitId) === centerUnitId)
      : result.rows;
    const scopedRows = unitRows.length ? unitRows : [center];
    const sourceAnswer = String(center.sourceAnswer || '');
    const validStarts = scopedRows.map((row) => row.start).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
    const validEnds = scopedRows.map((row) => row.end).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
    const expandedStart = validStarts.length ? Math.min(...validStarts) : 0;
    const expandedEnd = validEnds.length ? Math.max(...validEnds) : sourceAnswer.length;
    const cap = Math.max(800, Number(maxChars) || 2800);
    let start = expandedStart;
    let end = expandedEnd;
    if (end - start > cap) {
      const midpoint = (Number(center.start) + Number(center.end)) / 2;
      const clampedStart = Math.max(expandedStart, Math.min(Math.round(midpoint - cap / 2), expandedEnd - cap));
      const clampedEnd = Math.min(expandedEnd, clampedStart + cap);
      ({ start, end } = snapSliceBounds(sourceAnswer, clampedStart, clampedEnd));
    }
    const excerpt = sourceAnswer.slice(start, end);
    const primary = {
      ...item,
      ...(centerUnitId ? { answerUnitId: centerUnitId } : {}),
      excerpt,
      start,
      end,
      title: center.title,
      metadata: center.metadata || {},
    };

    const chunkIndex = Number(center.metadata?.chunk_index);
    const chunkCount = Number(center.metadata?.chunk_count);
    if (!center.sourceGroup || !Number.isFinite(chunkIndex) || chunkCount <= 1) return [primary];
    const neighborIndexes = [];
    if (Number(item.passageIndex) === 0 && chunkIndex > 1) neighborIndexes.push(chunkIndex - 1);
    const maxPassage = Math.max(...scopedRows.map((row) => Number(row.passageIndex)));
    if (Number(item.passageIndex) >= maxPassage && chunkIndex < chunkCount) neighborIndexes.push(chunkIndex + 1);
    if (!neighborIndexes.length) return [primary];
    const neighbors = await this.pool().query(`
      WITH neighbor_records AS (
        SELECT r.* FROM semantic_qa.records r
        WHERE r.source_group = $1 AND (r.metadata->>'chunk_index')::integer = ANY($2::integer[])
      ), ranked AS (
        SELECT nr.source_id, nr.source_group, nr.source_order, nr.question, nr.metadata,
               p.passage_index, p.answer_unit_id,
               coalesce(p.citation_text, p.passage_text) AS passage_text,
               coalesce(p.citation_start_offset, p.start_offset) AS start_offset,
               coalesce(p.citation_end_offset, p.end_offset) AS end_offset,
               row_number() OVER (PARTITION BY nr.source_id ORDER BY
                 CASE WHEN (nr.metadata->>'chunk_index')::integer < $3 THEN p.passage_index END DESC NULLS LAST,
                 CASE WHEN (nr.metadata->>'chunk_index')::integer > $3 THEN p.passage_index END ASC NULLS LAST) AS rn
        FROM neighbor_records nr JOIN semantic_qa.passages p USING (source_id)
      )
      SELECT source_id AS "sourceId", source_group AS "sourceGroup", source_order AS "sourceOrder",
             question AS title, metadata, passage_index AS "passageIndex", answer_unit_id AS "answerUnitId",
             passage_text AS excerpt, start_offset AS start, end_offset AS "end" FROM ranked WHERE rn = 1
    `, [center.sourceGroup, neighborIndexes, chunkIndex]);
    return [primary, ...neighbors.rows.map((row) => ({
      ...row, key: `${row.sourceId}:${row.passageIndex}`, channels: ['adjacent_chunk'], probes: item.probes || [],
      scores: { ...(item.scores || {}), fused: (item.scores?.fused || 0) * 0.8 }, retrievalRank: item.retrievalRank,
    }))];
  }

  /**
   * Expand distinct top answer units in parallel so Gemini sees full unit-bounded
   * context with exact database offsets instead of tiny fragments or cross-Q&A bleed.
   */
  async expandDistinctSources(candidates, limit = 8, maxChars = 2800) {
    const distinct = [];
    const seenUnits = new Set();
    const seenPassagesByGroup = new Map();
    for (const item of candidates || []) {
      const unitId = item.answerUnitId ? String(item.answerUnitId) : '';
      if (unitId && seenUnits.has(unitId)) continue;
      const group = String(item.sourceGroup || item.sourceId);
      const pIdx = Number(item.passageIndex ?? 0);
      const prev = seenPassagesByGroup.get(group) || [];
      // Allow up to 2 passages/units from a long discourse or Q&A compilation only if they are distinct units or >= 4 passages apart.
      if (prev.length >= 2 || (!unitId && prev.some((existing) => Math.abs(existing - pIdx) < 4))) continue;
      if (unitId) seenUnits.add(unitId);
      prev.push(pIdx);
      seenPassagesByGroup.set(group, prev);
      distinct.push(item);
      if (distinct.length >= limit) break;
    }
    const expanded = await Promise.all(distinct.map(async (item) => {
      const rows = await this.expandEvidence(item, 1, maxChars).catch(() => [item]);
      return rows[0] || item;
    }));
    return expanded;
  }

  async readCompleteAnswers(items) {
    const seeds = [];
    const seen = new Set();
    for (const item of items || []) {
      const identity = String(item.answerUnitId || item.sourceId || item.sourceGroup || '');
      if (!identity || seen.has(identity)) continue;
      seen.add(identity);
      seeds.push(item);
    }
    if (!seeds.length) return [];
    const references = seeds.map((item) => String(item.sourceId));
    const unitIds = seeds.map((item) => (item.answerUnitId ? String(item.answerUnitId) : ''));
    const result = await this.pool().query(`
      WITH requested(reference, requested_unit_id, rank) AS (
        SELECT reference, nullif(requested_unit_id, ''), ordinality::integer
        FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS input(reference, requested_unit_id, ordinality)
      ), resolved AS (
        SELECT requested.reference, requested.rank, coalesce(a.source_id, requested.reference) AS source_id,
               coalesce(requested.requested_unit_id, a.answer_unit_id) AS answer_unit_id
        FROM requested LEFT JOIN semantic_qa.source_aliases a ON a.alias_id = requested.reference
      )
      SELECT resolved.reference, resolved.rank, u.answer_unit_id AS "answerUnitId",
             u.source_id AS "sourceId", r.source_group AS "sourceGroup", r.question AS title,
             r.metadata, u.unit_index AS "unitIndex", u.unit_kind AS "unitKind", u.author,
             u.associated_question AS "associatedQuestion", u.start_offset AS start,
             u.end_offset AS "end", u.unit_text AS excerpt, u.content_hash AS "contentHash",
             u.context_complete AS "contextComplete"
      FROM resolved
      JOIN semantic_qa.answer_units u ON u.source_id = resolved.source_id
        AND (resolved.answer_unit_id IS NULL OR u.answer_unit_id = resolved.answer_unit_id)
      JOIN semantic_qa.records r ON r.source_id = u.source_id
      ORDER BY resolved.rank, u.unit_index
    `, [references, unitIds]);
    const seedByUnit = new Map(seeds.filter((s) => s.answerUnitId).map((item) => [String(item.answerUnitId), item]));
    const seedBySource = new Map(seeds.map((item) => [String(item.sourceId), item]));
    return result.rows.map((row) => {
      const seed = seedByUnit.get(String(row.answerUnitId)) || seedBySource.get(String(row.reference)) || {};
      const segment = {
        ...seed,
        sourceId: row.sourceId,
        sourceGroup: row.sourceGroup || row.sourceId,
        title: row.title,
        metadata: row.metadata || {},
        passageIndex: seed.passageIndex ?? 0,
        start: Number(row.start),
        end: Number(row.end),
        excerpt: row.excerpt,
        answerUnitId: row.answerUnitId,
        author: row.author,
        unitKind: row.unitKind,
        associatedQuestion: row.associatedQuestion,
        contentHash: row.contentHash,
        contextComplete: row.contextComplete,
        answerBoundary: row.unitKind === 'swami_reply' ? 'explicit_reply' : 'swami_teaching',
      };
      return {
        sourceGroup: row.sourceGroup || row.sourceId,
        answerUnitId: row.answerUnitId,
        title: row.title,
        answerBoundary: segment.answerBoundary,
        completeAnswer: row.excerpt,
        segments: [segment],
      };
    });
  }

  async getSource(sourceId, passageIndex = null, exactStart = null, exactEnd = null) {
    const selected = await this.pool().query(`
      WITH resolved AS (
        SELECT coalesce((SELECT source_id FROM semantic_qa.source_aliases WHERE alias_id = $1), $1) AS source_id
      )
      SELECT records.source_id AS "sourceId", source_group AS "sourceGroup",
             question AS title, metadata
      FROM semantic_qa.records records JOIN resolved USING (source_id)
    `, [sourceId]);
    if (!selected.rows[0]) throw Object.assign(new Error('Source not found'), { statusCode: 404 });
    const resolvedSourceId = selected.rows[0].sourceId;
    let liveHref = selected.rows[0].metadata?.href || selected.rows[0].metadata?.destination_url || null;
    if (this.liveOnly) {
      const liveCheck = await this.pool().query(`
        SELECT l.href
        FROM semantic_qa.records r
        JOIN semantic_source.usp_live_documents l
          ON l.source_table = r.metadata->>'source_table'
         AND l.origin = r.metadata->>'original_record_id'
        WHERE r.source_id = $1
          AND coalesce((r.metadata->>'published_on_website')::boolean, true) = true
        LIMIT 1
      `, [resolvedSourceId]);
      if (!liveCheck.rows[0]) throw Object.assign(new Error('Source not found'), { statusCode: 404 });
      liveHref = liveCheck.rows[0].href || liveHref;
    }
    const group = selected.rows[0].sourceGroup;
    const records = await this.pool().query(`
      SELECT source_id AS "sourceId", question AS title, answer, metadata, source_order AS "sourceOrder"
      FROM semantic_qa.records WHERE ($2::text IS NOT NULL AND source_group = $2) OR ($2::text IS NULL AND source_id = $1)
      ORDER BY CASE WHEN coalesce(metadata->>'chunk_index','') ~ '^[0-9]+$' THEN (metadata->>'chunk_index')::integer END NULLS LAST,
               source_order NULLS LAST, source_id
    `, [resolvedSourceId, group]);
    let highlight = null;
    const hasExactRange = exactStart != null && exactEnd != null && exactStart !== '' && exactEnd !== '';
    const requestedStart = hasExactRange ? Number(exactStart) : NaN;
    const requestedEnd = hasExactRange ? Number(exactEnd) : NaN;
    const selectedRecord = records.rows.find((record) => record.sourceId === resolvedSourceId);
    const selectedAnswer = String(selectedRecord?.answer || '');
    if (Number.isInteger(requestedStart) && Number.isInteger(requestedEnd) && requestedStart >= 0 && requestedEnd > requestedStart && requestedEnd <= selectedAnswer.length) {
      highlight = { passageIndex: passageIndex == null ? null : Number(passageIndex), start: requestedStart, end: requestedEnd,
        excerpt: selectedAnswer.slice(requestedStart, requestedEnd), exactAnswerSpan: true };
    } else if (passageIndex != null) {
      const passage = await this.pool().query(`SELECT passage_index AS "passageIndex",
        coalesce(citation_text, passage_text) AS excerpt,
        coalesce(citation_start_offset, start_offset) AS start,
        coalesce(citation_end_offset, end_offset) AS "end"
        FROM semantic_qa.passages WHERE source_id = $1 AND passage_index = $2`,
      [resolvedSourceId, Number(passageIndex)]);
      highlight = passage.rows[0] || null;
    }
    return { ...selected.rows[0], ...(liveHref ? { href: liveHref } : {}), records: records.rows, highlight };
  }

  async validateEvidence(items) {
    const evidence = Array.isArray(items) ? items : [];
    if (!evidence.length) return true;
    const sourceIds = [...new Set(evidence.map((item) => String(item.sourceId)))];
    const result = await this.pool().query(`SELECT source_id AS "sourceId", answer
      FROM semantic_qa.records WHERE source_id = ANY($1::text[])`, [sourceIds]);
    const answers = new Map(result.rows.map((row) => [String(row.sourceId), String(row.answer || '')]));
    for (const item of evidence) {
      const answer = answers.get(String(item.sourceId));
      const start = Number(item.start);
      const end = Number(item.end);
      if (answer == null || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > answer.length ||
          answer.slice(start, end) !== String(item.excerpt || '')) {
        throw Object.assign(new Error(`Evidence span ${item.evidenceId || item.key || item.sourceId} no longer matches the indexed source.`), { statusCode: 409 });
      }
    }
    return true;
  }

  async close() { await this.holder.close(); }
}

module.exports = {
  CorpusReader, SPIRITUAL_SYNONYMS, quotedPhrases, toVectorLiteral, contractFingerprint, sameFingerprint, sameContractSchema, parsePgVector,
  replyMarkerEnd, sharedBoundaryLength, completeAnswerUnit, foldDiacritics, expandSpiritualQuery,
  buildLexicalTsQuery, buildEnglishTsQuery, buildParadeQueryText, detectQueryLanguages,
};
