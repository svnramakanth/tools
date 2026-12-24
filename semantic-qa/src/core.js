const crypto = require('node:crypto');
const { foldDiacritics, getCanonicalSpiritualTerm, getSpiritualVariants, findMultiWordSpiritualTerms } = require('./spiritualEquivalents');
const { isCitableSwamiUnit } = require('./corpusStructure');

const NO_MATCH_MESSAGE = 'I could not find a clear answer in the existing data.';
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const LEGACY_EMBEDDING_FORMAT = 'legacy-v1';
const LEGACY_GENERIC_EMBEDDING_FORMAT = 'generic-contextual-v4';
const GENERIC_EMBEDDING_FORMAT = 'generic-answer-v5';
const EMBEDDINGGEMMA_FORMAT = 'embeddinggemma-answer-v5';
const LEGACY_EMBEDDINGGEMMA_V4_FORMAT = 'embeddinggemma-asymmetric-v4';
const LEGACY_EMBEDDINGGEMMA_FORMAT = 'embeddinggemma-asymmetric-v2';
const RETRIEVAL_SCHEMA_VERSION = 'answer-unit-v9';

function isAnswerUnitSchemaVersion(version) {
  return version === RETRIEVAL_SCHEMA_VERSION || version === 'answer-unit-v8';
}

const SEARCH_STOP_WORDS = new Set([
  'a', 'about', 'after', 'against', 'an', 'and', 'are', 'as', 'at', 'be', 'before', 'between', 'by',
  'can', 'could', 'did', 'do', 'does', 'during', 'for', 'from', 'has', 'have', 'how', 'i', 'in', 'into',
  'is', 'it', 'me', 'my', 'of', 'on', 'or', 'over', 'please', 'should', 'tell', 'that', 'the', 'this',
  'through', 'to', 'toward', 'towards', 'under', 'until', 'upon', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'whom', 'why', 'will', 'with', 'within', 'without', 'would', 'you', 'your',
]);

function assertIdentifier(value, label = 'identifier') {
  const identifier = String(value || '');
  if (!IDENTIFIER_RE.test(identifier)) {
    const error = new Error(`${label} must be a standard PostgreSQL identifier`);
    error.code = 'INVALID_IDENTIFIER';
    throw error;
  }
  return identifier;
}

function quoteIdentifier(value, label) {
  return `"${assertIdentifier(value, label).replace(/"/g, '""')}"`;
}

function buildEmbeddingText(question, answer) {
  return `Question:\n${String(question)}\n\nAnswer:\n${String(answer)}`;
}

function embeddingFormatForModel(model) {
  return /(^|[/_-])embeddinggemma(?=[:/_-]|$)/i.test(String(model || ''))
    ? EMBEDDINGGEMMA_FORMAT
    : GENERIC_EMBEDDING_FORMAT;
}

function normalizedComparableText(value) {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

function answerWithContext(answer, context) {
  const answerText = String(answer);
  const contextText = String(context || '').trim();
  if (!contextText || normalizedComparableText(contextText) === normalizedComparableText(answerText)) {
    return answerText;
  }
  return `${answerText}\n\nSource context:\n${contextText}`;
}

function isEmbeddingGemmaFormat(format) {
  return format === EMBEDDINGGEMMA_FORMAT
    || format === LEGACY_EMBEDDINGGEMMA_V4_FORMAT
    || format === LEGACY_EMBEDDINGGEMMA_FORMAT;
}

function buildDocumentEmbeddingText(question, answer, { model, formatVersion, context } = {}) {
  const format = formatVersion || embeddingFormatForModel(model);
  const documentText = (
    format === GENERIC_EMBEDDING_FORMAT || format === LEGACY_GENERIC_EMBEDDING_FORMAT
    || format === EMBEDDINGGEMMA_FORMAT || format === LEGACY_EMBEDDINGGEMMA_V4_FORMAT
      ? answerWithContext(answer, context)
      : String(answer)
  );
  if (isEmbeddingGemmaFormat(format)) {
    return `title: ${String(question)} | text: ${documentText}`;
  }
  return buildEmbeddingText(question, documentText);
}

function buildPassageEmbeddingText(passage, { model, formatVersion, title = '', associatedQuestion = '' } = {}) {
  const format = formatVersion || embeddingFormatForModel(model);
  const text = typeof passage === 'object' && passage !== null ? String(passage.text || '') : String(passage || '');

  // Legacy v4 contextual format (retained only when explicitly requested for older indexes)
  if (format === LEGACY_GENERIC_EMBEDDING_FORMAT || format === LEGACY_EMBEDDINGGEMMA_V4_FORMAT) {
    const docTitle = String(title || (typeof passage === 'object' && (passage.title || passage.docTitle)) || '').trim();
    const rawQ = String(associatedQuestion || (typeof passage === 'object' && passage.associatedQuestion) || '').trim();
    const question = rawQ.length > 350 ? rawQ.slice(0, 350) + '...' : rawQ;
    if (isEmbeddingGemmaFormat(format)) {
      const contextPart = question ? ` (Question: ${question})` : '';
      const titlePart = docTitle ? `${docTitle}${contextPart}` : (question ? `Question: ${question}` : '');
      return titlePart ? `title: ${titlePart} | text: ${text}` : `title:  | text: ${text}`;
    }
    const header = [docTitle, question].filter(Boolean).join(' — ');
    return header ? `${header}\n\n${text}` : text;
  }

  // Answer-unit-v9 (v5 embedding format): embed pure Swami answer text symmetrically
  // folded for Latin IAST diacritics (preserving Indic scripts in NFC). Titles and
  // devotee questions live in their own discovery_passages HNSW index so they never
  // dilute answer-passage vectors.
  const cleanText = foldDiacritics(text);
  if (isEmbeddingGemmaFormat(format)) {
    return `title:  | text: ${cleanText}`;
  }
  return cleanText;
}

function buildQueryEmbeddingText(question, { model, formatVersion } = {}) {
  const format = formatVersion || embeddingFormatForModel(model);
  const cleanQ = foldDiacritics(String(question || ''));
  if (isEmbeddingGemmaFormat(format)) {
    return `task: question answering | query: ${cleanQ}`;
  }
  return cleanQ;
}

function tokenizeSearchText(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) || [];
}

function significantTokens(value) {
  return [...new Set(tokenizeSearchText(value).filter((token) => token.length > 1 && !SEARCH_STOP_WORDS.has(token)))];
}

function normalizeRequestedPhrase(value) {
  return normalizedComparableText(value)
    .replace(/^[\s"'‘’“”:,-]+|[\s"'‘’“”?.!,;:-]+$/gu, '')
    .toLocaleLowerCase();
}

function explicitlyQuotedPhrases(value) {
  const expression = /"([^"\n]+)"|“([^”\n]+)”|(?<![\p{L}\p{N}])'([^'\n]+)'(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])‘([^’\n]+)’(?![\p{L}\p{N}])/gu;
  return [...new Set([...String(value || '').matchAll(expression)]
    .map((match) => normalizeRequestedPhrase(match.slice(1).find(Boolean)))
    .filter((phrase) => /[\p{L}\p{N}]/u.test(phrase)))];
}

function requestsLiteralQuote(query) {
  return !/^\s*(?:why|how|what)\b/iu.test(query) || /\b(?:exact\s+(?:words|wording|quote)|where|which\s+(?:source|discourse|passage))\b/iu.test(query);
}

function quotedPhrases(value) {
  const explicit = explicitlyQuotedPhrases(value);
  if (explicit.length) return explicit;
  const phrases = [];
  const add = (candidate) => {
    const phrase = normalizeRequestedPhrase(candidate);
    const words = phrase.match(/[\p{L}\p{N}]+/gu)?.length || 0;
    if (words >= 3 && words <= 15 && !phrases.includes(phrase)) phrases.push(phrase);
  };
  const raw = normalizedComparableText(value);
  for (const match of raw.matchAll(/\b(?:saying|said|phrase|statement|words)\b(?:\s+(?:that|of))?\s+(.+)$/giu)) {
    add(match[1]);
  }
  return phrases;
}

function passageContainsPhrases(passage, phrases) {
  if (!passage || !phrases.length) return false;
  const text = normalizedComparableText(passage.text).toLocaleLowerCase();
  return phrases.every((phrase) => {
    const literal = phrase.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${literal}(?![\\p{L}\\p{M}\\p{N}])`, 'u').test(text);
  });
}

function requestedTaskEvidence(query, queryTokens = significantTokens(query), requireClause = false) {
  if (/\b(?:bla\s+bla|word\s+salad|random\s+text|asdf|qwer|zxcv|gibberish)\b/iu.test(query)) return () => false;
  const literalService = /\b(?:warrant(?:y|ies)|replacement part|timetable|departure time|arrival time)\b/iu.test(query)
    || /\b(?:bus|train|flight|ferry)\b.*\b(?:departs?|arrives?|schedules?)\b/iu.test(query);
  if (!requireClause && !literalService && !/\b(?:temperature|degrees?|watts?|voltage|lumens|diameter|radius|orbital|dosage|boil|cook|bake|heat|warm|cool|freeze|melt|weld|extinguish|ignite|puncture|tyre|tire|gasoline|battery|effluent|scalpel|tuberculosis|insulin|antibiotic|refrigerator|mileage|engine|sahara|desert|chemical|stadium|arena|illuminate|illumination|lighting|appliance|generator|bulbs?|operating\s+theat(?:re|er)|surger(?:y|ies)|hospital|clinic(?:al)?|sunscreen|ultraviolet|radiation|vacuum|meters?|metres?|kilograms?|kilometers?)\b/iu.test(query)) return null;
  const requested = queryTokens.filter(token => !['use', 'using', 'suitable', 'provide', 'based'].includes(token));
  const coverage = conceptCoverageFor(requested);
  return (passage, questions = [], exact = false) => exact
    || questions.some(question => coverage(question) >= 0.85)
    || String(passage || '').split(/(?<=[.!?;])\s+|\n+|\b(?:because|whereas|although|but|instead(?:\s+of)?|rather\s+than|however|on\s+the\s+contrary)\b/iu)
      .some(clause => coverage(clause) >= 0.85);
}

function namedDoctrineEvidence(query) {
  const name = /\b([\p{L}\p{M}]{4,}?(?:ian|ism|ist))\s+(?:teachings?|doctrine|tradition|theology|school)\b/iu.exec(query)?.[1];
  if (!name) return null;
  const term = foldDiacritics(name).toLocaleLowerCase();
  const root = term.replace(/(?:ian|ism|ist)$/u, '');
  const relatedNames = term.endsWith('ian') ? [term, root, `${root}ianism`] : [term, `${root}ism`, `${root}ist`];
  const subjects = new Set(relatedNames.flatMap(value => [value, `${value}s`]));
  return passage => passage.isExact || tokenizeSearchText(foldDiacritics(`${passage.text} ${passage.associatedQuestion}`))
    .some(token => subjects.has(token));
}

function isDisplayablePassage(passage, answer) {
  return passage.contextComplete !== false && passage.storyComplete !== false && isCitableSwamiUnit({
    ...passage,
    author: passage.author || 'Swami',
    displayText: answer,
  });
}

function formatTsqueryTerm(term) {
  if (!term || typeof term !== 'string') return '';
  const clean = term.trim();
  if (!clean) return '';
  if (clean.includes(' ')) {
    const parts = clean.split(/\s+/).filter(Boolean);
    const validParts = parts.map((p) => p.replace(/['\\:!&|()<>*]/g, '')).filter(Boolean);
    if (!validParts.length) return '';
    return validParts.map((p) => `'${p}'`).join(' <-> ');
  }
  const stripped = clean.replace(/['\\:!&|()<>*]/g, '');
  return stripped ? `'${stripped}'` : '';
}

function namedEventFor(query) {
  const event = /\b(?:meaning|significance|interpretation|symbolism)\s+of\s+(?:the\s+)?([\p{L}]{3,}ing)\s+of\s+([\p{L}\p{M}\s-]{3,65})\(([^()]{4,55})\)/iu.exec(query);
  if (!event) return null;
  const [, action, subject, name] = event;
  const words = significantTokens(foldDiacritics(name));
  const object = significantTokens(foldDiacritics(subject)).at(-1);
  return words.length >= 2 && words.length <= 4 && object
    ? { action: foldDiacritics(action).toLocaleLowerCase(), object, name: words.join(' ') } : null;
}

function definedPracticesFor(query) {
  const causal = /^\s*how\s+(?:do|does|can|could|will|would)\s+(.+?)\s+help\s+(?:in|to|with)\s+(.+)$/iu.exec(query);
  if (!causal) return null;
  const definitions = causal[1].split(/\s+and\s+/iu);
  if (definitions.length !== 2) return null;
  const alternatives = definitions.map(text => {
    const definition = /^\s*(.+?)\s+\(([\p{L}\p{M}]{3,24})\)\s*$/u.exec(text);
    if (!definition) return [];
    const [, label, name] = definition;
    const normalize = value => tokenizeSearchText(foldDiacritics(value)).join(' ');
    return [...new Set([name, label, ...getSpiritualVariants(normalize(name))].map(normalize))].filter(Boolean);
  });
  const practices = alternatives.map((terms, index) => terms.filter(term => !alternatives[1 - index].includes(term)));
  const outcome = significantTokens(foldDiacritics(causal[2]));
  return practices.every(practice => practice.length > 0) && outcome.length >= 2
    ? { practices, outcome } : null;
}

const BROAD_LEXICAL_TERMS = new Set([
  'god', 'lord', 'swami', 'soul', 'souls', 'mind', 'life', 'world', 'human', 'beings', 'man', 'good', 'bad',
  'true', 'real', 'spiritual', 'spirituality', 'meaning', 'purpose',
]);

function buildQuorumTsquery(clusters, clusterTokens = []) {
  if (clusters.length <= 1) return clusters[0] || '';
  if (clusters.length === 2) return `${clusters[0]} & ${clusters[1]}`;
  // Factored quorum: keep each cluster at most twice so PostgreSQL stays on the GIN
  // bitmap index (< 20 ms) instead of repeating large synonym clusters in DNF and
  // falling back to a full sequential scan.
  const indexed = clusters.map((expr, index) => ({
    expr,
    index,
    broad: BROAD_LEXICAL_TERMS.has(clusterTokens[index] || ''),
    len: (clusterTokens[index] || '').length,
  }));
  const specific = indexed.filter((item) => !item.broad);
  const chosen = (specific.length >= 3 ? specific : indexed)
    .sort((a, b) => Number(a.broad) - Number(b.broad) || b.len - a.len || a.index - b.index)
    .slice(0, 8)
    .map((item) => item.expr);

  if (chosen.length === 2) return `${chosen[0]} & ${chosen[1]}`;
  if (chosen.length === 3) {
    return `(${chosen[0]} & (${chosen[1]} | ${chosen[2]})) | (${chosen[1]} & ${chosen[2]})`;
  }
  if (chosen.length === 4) {
    return `((${chosen[0]} | ${chosen[1]}) & (${chosen[2]} | ${chosen[3]})) | (${chosen[0]} & ${chosen[1]}) | (${chosen[2]} & ${chosen[3]})`;
  }
  const even = chosen.filter((_, i) => i % 2 === 0);
  const odd = chosen.filter((_, i) => i % 2 === 1);
  return `((${even.join(' | ')}) & (${odd.join(' | ')})) | (${even[0]} & ${even[1]}) | (${odd[0]} & ${odd[1]})`;
}

function buildEnglishLexicalQuery(question) {
  const cleanQuery = foldDiacritics(String(question || ''));
  const tokens = significantTokens(cleanQuery)
    .filter((token) => /^[a-z]{3,}$/u.test(token));
  if (!tokens.length) return '';
  if (tokens.length === 1) return formatTsqueryTerm(tokens[0]);
  const formatted = tokens.map(formatTsqueryTerm).filter(Boolean);
  if (formatted.length <= 1) return formatted[0] || '';
  return formatted.length >= 3 ? buildQuorumTsquery(formatted, tokens) : formatted.join(' & ');
}

function buildLexicalQuery(question, { expandSpiritual = false } = {}) {
  const cleanQuery = foldDiacritics(String(question || ''));
  const tokens = significantTokens(cleanQuery);
  const baseTokens = tokens.length ? tokens : [...new Set(tokenizeSearchText(cleanQuery))];
  if (!expandSpiritual) {
    return baseTokens.join(' OR ');
  }

  // 1. Detect any multi-word spiritual terms in the question (e.g. "holy spirit", "worldly life")
  const multiWordMatches = typeof findMultiWordSpiritualTerms === 'function'
    ? findMultiWordSpiritualTerms(question)
    : [];

  const matchedPhraseWords = new Set();
  const clusters = [];
  const clusterTokens = [];
  const singleClusterTerms = [];

  for (const match of multiWordMatches) {
    const phraseVariants = match.variants || [match.phrase];
    const phraseTokens = match.phrase.split(/\s+/);
    for (const pt of phraseTokens) {
      matchedPhraseWords.add(pt.toLowerCase());
      matchedPhraseWords.add(foldDiacritics(pt).toLowerCase());
    }
    const clusterTerms = new Set();
    for (const v of phraseVariants) {
      if (!v) continue;
      clusterTerms.add(v.toLocaleLowerCase());
      clusterTerms.add(foldDiacritics(v).toLocaleLowerCase());
    }
    const formatted = [...clusterTerms].map(formatTsqueryTerm).filter(Boolean);
    if (formatted.length > 1) {
      clusters.push(`(${formatted.join(' | ')})`);
      clusterTokens.push(match.phrase);
    } else if (formatted.length === 1) {
      clusters.push(formatted[0]);
      clusterTokens.push(match.phrase);
    }
  }

  // 2. Identify remaining single query tokens
  const rawTokens = tokenizeSearchText(question)
    .filter((token) => !tokens.length || !SEARCH_STOP_WORDS.has(foldDiacritics(token).toLowerCase()))
    .filter((token) => !matchedPhraseWords.has(foldDiacritics(token).toLowerCase()));
  const allInputTokens = [...new Set([...baseTokens.filter((t) => !matchedPhraseWords.has(t.toLowerCase())), ...rawTokens])];
  // Deduplicate tokens that collapse to the same folded ASCII form so diacritic + folded duplicates
  // don't consume two separate cluster slots.
  const seenFolded = new Set();
  const inputTokens = [];
  for (const token of allInputTokens) {
    const folded = foldDiacritics(token).toLocaleLowerCase();
    if (seenFolded.has(folded)) continue;
    seenFolded.add(folded);
    inputTokens.push(token);
  }

  for (const token of inputTokens) {
    const clusterTerms = new Set();
    clusterTerms.add(token);
    clusterTerms.add(token.toLocaleLowerCase());
    const folded = foldDiacritics(token).toLocaleLowerCase();
    clusterTerms.add(folded);
    const canonical = getCanonicalSpiritualTerm(token);
    if (canonical) {
      clusterTerms.add(canonical);
      clusterTerms.add(canonical.toLocaleLowerCase());
    }
    const variants = [
      ...getSpiritualVariants(token),
      ...(canonical && canonical !== token ? getSpiritualVariants(canonical) : []),
    ];
    for (const v of variants) {
      if (!v) continue;
      clusterTerms.add(v);
      clusterTerms.add(v.toLocaleLowerCase());
      clusterTerms.add(foldDiacritics(v).toLocaleLowerCase());
    }
    singleClusterTerms.push([...clusterTerms]);
    const multiTerm = inputTokens.length + multiWordMatches.length >= 3;
    const rawFormatted = [...clusterTerms].map(formatTsqueryTerm).filter(Boolean);
    // In multi-term quorum queries, exclude multi-word phrase (<->) variants from single-token
    // synonym clusters so Postgres GIN never rechecks phrase positions across thousands of rows.
    const formatted = multiTerm
      ? rawFormatted.filter((expr) => !expr.includes('<->')).slice(0, 8)
      : rawFormatted;
    const effective = formatted.length ? formatted : rawFormatted.slice(0, 4);
    if (effective.length > 1) {
      clusters.push(`(${effective.join(' | ')})`);
      clusterTokens.push(folded);
    } else if (effective.length === 1) {
      clusters.push(effective[0]);
      clusterTokens.push(folded);
    }
  }

  if (clusters.length === 0) return '';
  if (clusters.length === 1 && multiWordMatches.length === 0 && singleClusterTerms.length === 1) {
    // Single concept: keep standard broad OR format for websearch_to_tsquery and regression tests
    return singleClusterTerms[0].join(' OR ');
  }
  const fullQuery = clusters.length >= 3 ? buildQuorumTsquery(clusters, clusterTokens) : clusters.join(' & ');
  const relationship = definedPracticesFor(question);
  if (relationship) {
    const aliases = relationship.practices.map(terms => `(${terms.map(formatTsqueryTerm).join(' | ')})`);
    return `(${fullQuery}) | (${aliases.join(' & ')})`;
  }
  const event = namedEventFor(question);
  if (!event) return fullQuery;
  const action = [event.action, stemToken(event.action)].filter((value, index, all) => all.indexOf(value) === index);
  return `(${fullQuery}) | (${formatTsqueryTerm(event.name)}) | ((${action.map(formatTsqueryTerm).join(' | ')}) & ${formatTsqueryTerm(event.object)})`;
}

const STEM_INFLECTIONS = Object.freeze({ baked: 'bake', baking: 'bake', cured: 'cure', curing: 'cure', driving: 'drive', drove: 'drive', frozen: 'freeze', freezing: 'freeze', made: 'make', making: 'make', ran: 'run', bought: 'buy', sold: 'sell', fed: 'feed', ate: 'eat', eaten: 'eat', drank: 'drink', drunk: 'drink' });

function stemToken(word) {
  if (!word || typeof word !== 'string') return '';
  const w = word.toLocaleLowerCase();
  if (Object.hasOwn(STEM_INFLECTIONS, w)) return STEM_INFLECTIONS[w];
  if (w.length <= 3) return w;
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('ing') && w.length > 5) {
    const base = w.slice(0, -3);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (w.endsWith('ed') && w.length > 4) {
    const base = w.slice(0, -2);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is') && w.length > 3) {
    return w.slice(0, -1);
  }
  return w;
}

const SMALL_CARDINALS = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const CARDINAL_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const COUNTED_SUBJECT = new RegExp(`\\b(?:([1-9]\\d)|(${CARDINAL_TENS.slice(2).join('|')})(?:[\\s\\p{Pd}]+(${SMALL_CARDINALS.slice(1, 10).join('|')}))?|(${SMALL_CARDINALS.slice(10).join('|')}))\\s+(\\p{L}{2,}s)\\b`, 'giu');

function countedSubjects(text) {
  return [...String(text).matchAll(COUNTED_SUBJECT)].map(([, digits, tens, ones, short, noun]) => {
    const count = Number(digits) || (tens
      ? CARDINAL_TENS.indexOf(tens.toLowerCase()) * 10 + (ones ? SMALL_CARDINALS.indexOf(ones.toLowerCase()) : 0)
      : SMALL_CARDINALS.indexOf(short.toLowerCase()));
    return `${count} ${noun.toLowerCase()}`;
  });
}

function namedEventEvidence(event, text) {
  const words = tokenizeSearchText(foldDiacritics(text));
  const named = ` ${words.join(' ')} `.includes(` ${event.name} `);
  const action = stemToken(event.action);
  const object = stemToken(event.object);
  let actionAt = -Infinity;
  let objectAt = -Infinity;
  let strength = named ? 1 : 0;
  for (const [index, word] of words.entries()) {
    const stem = stemToken(word);
    if (stem === action) actionAt = index;
    else if (stem === object) objectAt = index;
    else continue;
    if (Math.abs(actionAt - objectAt) > 48) continue;
    const context = words.slice(Math.max(0, Math.min(actionAt, objectAt) - 18), index + 36).join(' ');
    if (/\b(?:metaphorically|allegorically|symbolically|interpreted as|represents?|symboli[sz]es?|stands? for)\b/u.test(context)) return 3;
    strength = Math.max(strength, /\b(?:means?|signifies?|depicted as|described as|corresponds? to)\b/u.test(context) ? 2 : 1);
  }
  return strength;
}

// Reserve strict verb-presence gating strictly for concrete physical, mechanical,
// or commercial actions — never everyday/spiritual verbs like make, clean, walk,
// feed, build, burn, heal, pay, or convert.
const CRITICAL_ACTION_VERBS = new Set([
  'heat', 'cook', 'bake', 'warm', 'cool', 'freeze',
  'ignite', 'extinguish', 'weld', 'boil', 'melt',
  'drive', 'fly', 'swim', 'repair', 'fix',
  'buy', 'sell', 'charge', 'cost', 'wash', 'plant',
]);

const PASSAGE_FOCUS_FRAMING = new Set([
  'according', 'actual', 'asked', 'genuine', 'internal', 'mean', 'meaning', 'most', 'purpose', 'question', 'real',
  'said', 'say', 'says', 'spiritual', 'told', 'true',
]);

function publicationLookup(value) {
  return /\b(?:where|how)\b.*\b(?:get|find|receive|access|read|buy|purchase|order|download|obtain)\b.*\b(?:books?|discourses?|publications?|copies|texts?)\b/iu.test(value);
}

function passageFocusFor(query) {
  const focusWords = value => significantTokens(foldDiacritics(value)).filter(word => word.length >= 3
    && !PASSAGE_FOCUS_FRAMING.has(word)).map(stemToken);
  const focus = new Set(focusWords(query).slice(0, 16));
  if (focus.size < 5) return null;
  const activity = /^\s*how\s+(?:does|can|could|would|will|might)\s+(\p{L}{3,}ing)\b/iu.exec(query)?.[1];
  const actionStem = activity ? stemToken(foldDiacritics(activity)) : null;
  return (text, title) => {
    const passageHits = new Set();
    let localHits = 0;
    for (const clause of text.split(/[.!?;\n]+/u)) {
      const hits = new Set(focusWords(clause).filter(word => focus.has(word)));
      localHits = Math.max(localHits, hits.size);
      for (const hit of hits) passageHits.add(hit);
    }
    const titleHits = new Set(focusWords(title).filter(word => focus.has(word)));
    const score = (0.50 * passageHits.size + 0.35 * localHits + 0.15 * titleHits.size) / focus.size;
    // Overlap with the outcome carries less weight without the requested activity.
    return actionStem && !passageHits.has(actionStem) && !titleHits.has(actionStem) ? score / 4 : score;
  };
}

function coverage(needles, haystack) {
  if (!needles.length) return 0;
  const values = new Set(tokenizeSearchText(haystack));
  return needles.filter((token) => values.has(token)).length / needles.length;
}

function conceptCoverageFor(needles) {
  if (!needles.length) return () => 1;
  const concepts = needles.map(needle => {
    const cleanNeedle = needle.toLocaleLowerCase();
    const canonical = getCanonicalSpiritualTerm(needle)?.toLocaleLowerCase();
    const variants = getSpiritualVariants(needle);
    const tokens = new Set([cleanNeedle, canonical, ...variants.flatMap(variant => [variant.toLocaleLowerCase(),
      foldDiacritics(variant).toLocaleLowerCase()])].filter(Boolean));
    const stems = [...new Set([cleanNeedle, canonical, ...variants].filter(Boolean).map(stemToken))];
    return { tokens: [...tokens], stems };
  });
  return (haystack) => {
    const tokens = new Set(tokenizeSearchText(haystack));
    const stems = new Set([...tokens].map(stemToken));
    return concepts.filter(concept => concept.tokens.some(token => tokens.has(token))
      || concept.stems.some(stem => stems.has(stem))).length / concepts.length;
  };
}

function questionIntent(value) {
  const first = tokenizeSearchText(value)[0];
  if (['who', 'where', 'when', 'why', 'how', 'what', 'which'].includes(first)) return first;
  if (['should', 'can', 'could', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'will', 'would', 'may', 'must'].includes(first)) {
    return 'decision';
  }
  return null;
}

function intentSignals(query, row) {
  const intent = questionIntent(query);
  if (!intent) return { positive: 0, conflict: 0 };
  const title = String(row?.question || '').trim();
  const titleIntent = questionIntent(title);
  const beginning = String(row?.answer || '').slice(0, 1200).toLocaleLowerCase();
  const identityBeginning = beginning.slice(0, 500);
  let positive = titleIntent === intent ? 0.55 : 0;
  let conflict = 0;

  if (intent === 'who') {
    if (/^\s*who\s+(?:is|was)\b|\b(?:brief\s+)?biograph(?:y|ical)\b/i.test(title)) {
      positive += 0.55;
    }
    if (/\b(?:god datta incarnated as|avatar of|incarnation of|who is swami)\b/i.test(title)) {
      positive += 0.55;
    }
    if (/^\s*(?:my name is|this is)\b|\b(?:is|was) (?:also )?known as\b|\b(?:was born|is an? (?:author|teacher|professor|founder|incarnation))\b/i.test(identityBeginning)) {
      positive += 0.45;
    }
    // Severe intent conflict: "who" identity question answered by meeting/contact phone info
    if (/\b(?:how to meet|where (?:can i|to) meet|contact details|phone number)\b/i.test(title) ||
        /\b(?:you can contact|phone\s*0-|\bcontact\s+(?:shri|mr|dr)\b|\bcall\s+on\s+phone\b)/i.test(beginning)) {
      conflict = 0.85;
    }
  }
  if (intent === 'where') {
    if (publicationLookup(query)) {
      const item = /\b(?:books?|discourses?|publications?|copies|texts?)\b/iu;
      const access = /\b(?:available|download|website|published online|purchase|order|obtain|can (?:get|read|receive|find|access))\b/iu;
      if (access.test(beginning) && item.test(`${title} ${beginning}`)) positive += 0.65;
      if (publicationLookup(title)) positive += 0.40;
    } else {
      if (/\b(address|located|location|visit|meet|phone|contact|city|village|country)\b/i.test(beginning)) positive += 0.45;
      if (/\b(?:where (?:is|can|to))\b/i.test(title)) positive += 0.40;
    }
  }
  if (intent === 'when' && /\b(?:in|on|during|before|after)\s+(?:the\s+)?(?:year\s+)?\d{2,4}\b/i.test(beginning)) positive += 0.45;
  if (intent === 'how' && /\b(first|next|then|finally|method|process|steps?)\b/i.test(beginning)) positive += 0.35;
  return { positive: Math.min(1, positive), conflict: Math.min(1, conflict) };
}

function chunkPositionPrior(row, titleCoverage, intentPositive) {
  if (!(Number(row?.metadata?.chunk_count) > 1)) return 0;
  const value = Number(row?.metadata?.chunk_index ?? row?.sourceOrder);
  if (!Number.isFinite(value) || value < 1 || (titleCoverage < 0.5 && intentPositive < 0.5)) return 0;
  return 1 / Math.sqrt(value);
}

function scoreCandidate(row, query) {
  const queryTokens = significantTokens(query);
  const dense = Math.max(0, Math.min(1, Number(row.similarity) || 0));
  const lexical = 1 - Math.exp(-6 * Math.max(0, Number(row.lexicalScore) || 0));
  const titleCoverage = coverage(queryTokens, row.question);
  const answerCoverage = coverage(queryTokens, row.answer);
  const sourceContext = row?.metadata?.question_context || row?.metadata?.source_context || '';
  const contextCoverage = coverage(queryTokens, sourceContext);
  const intent = intentSignals(query, row);
  const position = chunkPositionPrior(row, titleCoverage, intent.positive);
  const queryKey = significantTokens(query).join(' ');
  const titleKey = significantTokens(row.question).join(' ');
  const contextKey = significantTokens(sourceContext).join(' ');
  const exactTitle = Boolean(queryKey && queryKey === titleKey);
  const exactContext = Boolean(queryKey && queryKey === contextKey);
  const structuredQa = row?.metadata?.source_type === 'qa' ? 1 : 0;
  const score = (
    0.46 * dense
    + 0.14 * lexical
    + 0.13 * titleCoverage
    + 0.07 * Math.max(answerCoverage, contextCoverage)
    + 0.10 * intent.positive
    + (exactTitle ? 0.08 : 0)
    + (exactContext ? 0.10 : 0)
    + 0.05 * structuredQa
  );
  return {
    ...row,
    similarity: Number(row.similarity),
    lexicalScore: Number(row.lexicalScore) || 0,
    relevanceScore: Math.max(0, Math.min(1, score)),
    rankingSignals: {
      titleCoverage,
      answerCoverage,
      contextCoverage,
      intent: intent.positive,
      position,
      exactContext,
      structuredQa,
    },
  };
}

function isDocumentChunk(row) {
  return row.sourceGroup != null && Number(row?.metadata?.chunk_count) > 1;
}

function rerankMatches(rows, query, limit = 5) {
  const groups = new Map();
  for (const row of rows.map((candidate) => scoreCandidate(candidate, query))) {
    const key = isDocumentChunk(row)
      ? `document:${String(row.sourceGroup)}`
      : `record:${String(row.sourceId)}`;
    const current = groups.get(key);
    if (!current ||
        row.relevanceScore > current.relevanceScore ||
        (row.relevanceScore === current.relevanceScore && row.similarity > current.similarity)) {
      groups.set(key, row);
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.relevanceScore - a.relevanceScore || b.similarity - a.similarity || String(a.sourceId).localeCompare(String(b.sourceId)))
    .slice(0, Math.max(1, Number(limit) || 5));
}

function detectDominantScript(value) {
  const text = String(value || '');
  if (!text) return null;
  const counts = [
    ['TEL', (text.match(/[\u0C00-\u0C7F]/gu) || []).length],
    ['MAM', (text.match(/[\u0D00-\u0D7F]/gu) || []).length],
    ['DEV', (text.match(/[\u0900-\u097F]/gu) || []).length],
    ['TAM', (text.match(/[\u0B80-\u0BFF]/gu) || []).length],
    ['LAT', (text.match(/[A-Za-z]/gu) || []).length],
  ].sort((a, b) => b[1] - a[1]);
  return counts[0][1] >= 2 ? counts[0][0] : null;
}

function rerankPassageMatches(rows, query, limit = 5, threshold = null) {
  const queryScript = detectDominantScript(query);
  const hasSameScriptCandidate = Boolean(queryScript && rows.some((row) => (
    Number(row.similarity) >= 0.35 && detectDominantScript(`${row.passageText || ''} ${row.question || ''}`) === queryScript
  )));
  const explicitPhrases = explicitlyQuotedPhrases(query);
  const literalQuoteLookup = explicitPhrases.length > 0 && requestsLiteralQuote(query);
  const cleanQuery = normalizedComparableText(query).toLocaleLowerCase().replace(/[?.,!;:\s-]+/gu, ' ').trim();
  const queryTokens = significantTokens(cleanQuery);
  const framedTopic = /^\s*(?:a\s+)?(?:question|query)\s+(?:on|about|regarding)\s+(.+?)\s*[?.!]?\s*$/iu.exec(query);
  const broadTopic = framedTopic && significantTokens(framedTopic[1]).length <= 1;
  const topicCoverage = broadTopic ? conceptCoverageFor(significantTokens(framedTopic[1])) : null;
  const checkTask = requestedTaskEvidence(query, queryTokens);
  const checkDoctrine = namedDoctrineEvidence(query);
  const namedEvent = explicitPhrases.length ? null : namedEventFor(query);
  const relationship = explicitPhrases.length ? null : definedPracticesFor(query);
  const outcomeCoverage = relationship ? conceptCoverageFor(relationship.outcome) : null;
  const counts = explicitPhrases.length ? [] : countedSubjects(query);
  const qIntent = questionIntent(query);
  const queryActionVerbs = queryTokens.filter(token => CRITICAL_ACTION_VERBS.has(stemToken(token)));
  const queryCoverage = conceptCoverageFor(queryTokens);
  const actionCoverage = conceptCoverageFor(queryActionVerbs);
  const passageFocus = explicitPhrases.length ? null : passageFocusFor(query);
  const records = new Map();
  for (const row of rows) {
    const key = String(row.sourceId);
    if (!records.has(key)) records.set(key, []);
    records.get(key).push(row);
  }

  const rankedRecords = [];
  for (const sourceRows of records.values()) {
    const cleanTitle = normalizedComparableText(sourceRows[0]?.question || '').toLocaleLowerCase().replace(/[?.,!;:\s-]+/gu, ' ').trim();
    const exactQuestionMatch = Boolean(cleanQuery && cleanTitle && cleanQuery === cleanTitle);
    const titlePhraseMatch = Boolean(
      cleanQuery && cleanTitle && cleanQuery.length >= 8 && (cleanTitle.includes(cleanQuery) || cleanQuery.includes(cleanTitle))
    );
    const titleCoverage = coverage(queryTokens, cleanTitle);

    const mappedPassages = sourceRows.map((row) => {
      const semanticSimilarity = Math.max(0, Math.min(1, Number(row.similarity) || 0));
      const lexicalScore = Number(row.lexicalScore) || 0;
      const discoverySimilarity = Math.max(0, Math.min(1, Number(row.discoverySimilarity) || 0));
      const discoveryExact = row.discoveryExact === true && Boolean(row.answerUnitId) &&
        row.discoveryAnswerUnitId === row.answerUnitId;
      const associatedQuestion = row.associatedQuestion || '';
      // Item 2: Reserve isExact exception for verified question-to-answer-unit match
      const isExact = discoveryExact;

      // Bounded monotonic hybrid lexical fusion (calibrated so lexical breaks ties without overriding exact titles or stronger semantics)
      const rawLexicalScore = Math.max(0, Number(row.lexicalScore) || 0);
      const lexicalBoost = rawLexicalScore > 0 ? 0.09 * (1 - Math.exp(-2.4 * rawLexicalScore)) : 0;

      // Continuous smoothstep blending without cliff at 0.35:
      let effectiveBaseSimilarity;
      let passageTitleBoost = 0;
      let passageLexicalBoost = 0;
      if (isExact) {
        effectiveBaseSimilarity = Math.max(semanticSimilarity, discoverySimilarity);
        passageTitleBoost = 0.12;
        passageLexicalBoost = lexicalBoost;
      } else if (semanticSimilarity < 0.20) {
        // When answer similarity is low, non-exact discovery and titles cannot certify off-topic answers
        effectiveBaseSimilarity = semanticSimilarity;
        passageTitleBoost = 0;
        passageLexicalBoost = 0;
      } else {
        // Smoothstep curve between 0.20 and 0.60
        const t = Math.max(0, Math.min(1, (semanticSimilarity - 0.20) / 0.40));
        const smoothWeight = t * t * (3 - 2 * t);
        // Two-field late fusion: pure-answer embeddings (v9) keep passage similarity
        // uncontaminated by titles, while strong discovery matches (>= 0.72) recover
        // question/title relevance once the answer itself is semantically plausible (>= 0.25).
        const discRamp = Math.max(0, Math.min(1, (semanticSimilarity - 0.25) / 0.25));
        const discWeight = discRamp * discRamp * (3 - 2 * discRamp);
        const strongDiscovery = discoverySimilarity >= 0.72;
        const discoveryTarget = discoverySimilarity * (strongDiscovery ? 0.92 : 0.90);
        const discoveryDelta = Math.max(0, discoveryTarget - semanticSimilarity)
          * (strongDiscovery ? discWeight * 0.65 : smoothWeight * 0.20);
        effectiveBaseSimilarity = semanticSimilarity + discoveryDelta;

        const titleCoverageBoost = titleCoverage >= 0.45 ? titleCoverage * 0.055 * smoothWeight : 0;
        if (exactQuestionMatch) {
          passageTitleBoost = 0.14 * Math.max(smoothWeight, discWeight);
        } else if (titlePhraseMatch) {
          passageTitleBoost = Math.max(0.048 * Math.max(smoothWeight, discWeight), titleCoverageBoost);
        } else if (discoverySimilarity > 0.70) {
          passageTitleBoost = Math.max(titleCoverageBoost, (discoverySimilarity - 0.70) * 0.075 * Math.max(smoothWeight, discWeight));
        } else {
          passageTitleBoost = titleCoverageBoost;
        }
        passageLexicalBoost = lexicalBoost * smoothWeight;
      }

      const scriptAdjustment = (() => {
        if (!queryScript || !hasSameScriptCandidate || semanticSimilarity < 0.20) return 0;
        const t = Math.max(0, Math.min(1, (semanticSimilarity - 0.20) / 0.40));
        const smoothWeight = t * t * (3 - 2 * t);
        const rowScript = detectDominantScript(`${row.passageText || ''} ${row.question || ''}`);
        if (!rowScript || rowScript === queryScript) return 0;
        // Penalize cross-script mismatch without inflating same-script scores above abstention thresholds.
        return -(queryScript === 'LAT' ? 0.03 : 0.08) * smoothWeight;
      })();

      const initialRelevance = Math.max(0, Math.min(1, effectiveBaseSimilarity + passageTitleBoost + passageLexicalBoost + scriptAdjustment));

      return {
        sourceId: row.sourceId,
        passageIndex: Number(row.passageIndex),
        text: row.passageText,
        start: Number(row.passageStart),
        end: Number(row.passageEnd),
        semanticSimilarity,
        lexicalScore,
        lexicalBoost: passageLexicalBoost,
        discoverySimilarity,
        discoveryExact,
        isExact,
        titleBoost: passageTitleBoost,
        answerUnitId: row.answerUnitId || null,
        author: row.author || '',
        unitKind: row.unitKind || '',
        associatedQuestion,
        citationStart: Number(row.citationStart),
        citationEnd: Number(row.citationEnd),
        citationText: row.citationText || row.passageText,
        contextComplete: row.contextComplete !== false,
        storyComplete: row.storyComplete !== false,
        matchChannels: Array.isArray(row.matchChannels) ? row.matchChannels : [],
        relevanceScore: initialRelevance,
      };
    });

    const displayable = new Set(mappedPassages.filter(passage => isDisplayablePassage(passage, sourceRows[0]?.answer)));
    const isDisplayable = passage => displayable.has(passage);
    const onNamedDoctrine = checkDoctrine ? new Set(mappedPassages.filter(checkDoctrine)) : null;
    const practiceEvidence = relationship ? new Map(mappedPassages.map(passage => {
      if (passage.isExact) return [passage, 2];
      const text = ` ${tokenizeSearchText(foldDiacritics(passage.text)).join(' ')} `;
      const coversPractices = relationship.practices.every(terms => terms.some(term => text.includes(` ${term} `)));
      return [passage, coversPractices ? 1 + Number(outcomeCoverage(passage.text) >= 0.66) : 0];
    })) : null;
    const eventEvidence = namedEvent
      ? new Map(mappedPassages.map(passage => [passage, passage.isExact ? 3 : namedEventEvidence(namedEvent, passage.text)])) : null;
    const withCount = counts.length ? new Set(mappedPassages.filter(passage => countedSubjects(passage.text).some(count => counts.includes(count)))) : null;
    const quoted = new Set(explicitPhrases.length ? mappedPassages.filter(passage => passageContainsPhrases(passage, explicitPhrases)) : []);
    const passages = mappedPassages.sort((left, right) => (
      Number(isDisplayable(right)) - Number(isDisplayable(left)) ||
      (literalQuoteLookup ? 0 : Number(right.isExact) - Number(left.isExact)) ||
      Number(quoted.has(right)) - Number(quoted.has(left)) ||
      (topicCoverage ? topicCoverage(right.text) - topicCoverage(left.text) : 0) ||
      (onNamedDoctrine ? Number(onNamedDoctrine.has(right)) - Number(onNamedDoctrine.has(left)) : 0) ||
      (practiceEvidence ? practiceEvidence.get(right) - practiceEvidence.get(left) : 0) ||
      (eventEvidence ? eventEvidence.get(right) - eventEvidence.get(left) : 0) ||
      (withCount ? Number(withCount.has(right)) - Number(withCount.has(left)) : 0) ||
      right.relevanceScore - left.relevanceScore ||
      right.semanticSimilarity - left.semanticSimilarity ||
      right.lexicalScore - left.lexicalScore ||
      left.passageIndex - right.passageIndex
    ));

    if (!passages.length) continue;

    const best = passages[0];
    const countedSubject = withCount?.has(best) === true;
    const eventStrength = eventEvidence?.get(best) || 0;
    const practiceStrength = practiceEvidence?.get(best) || 0;
    const representative = sourceRows.find((row) => Number(row.passageIndex) === best.passageIndex) || sourceRows[0];
    const candidateCorpusText = `${best.text} ${cleanTitle} ${best.associatedQuestion || ''} ${representative.question || ''}`;
    const substantiveCoverage = queryCoverage(candidateCorpusText);
    // Co-occurrence across a long document is not evidence for the requested task.
    const taskSupported = (!broadTopic || best.isExact) && (!onNamedDoctrine || onNamedDoctrine.has(best))
      && (!eventEvidence || eventStrength > 0)
      && (!practiceEvidence || practiceStrength === 2)
      && (!checkTask || checkTask(best.text, [cleanTitle, representative.question].filter(Boolean), best.isExact));
    const authorSupported = isDisplayable(best);

    let unanchoredFactor = 1.0;
    const decisionActionMissing = Boolean(
      (qIntent === 'decision' || queryActionVerbs.length > 0) &&
      queryActionVerbs.length > 0 &&
      actionCoverage(candidateCorpusText) === 0
    );

    const bestScript = detectDominantScript(`${best.text} ${cleanTitle}`);
    const isCrossScript = Boolean(queryScript && bestScript && queryScript !== bestScript);
    if (!best.isExact && !isCrossScript && best.semanticSimilarity < 0.56 && (best.discoverySimilarity || 0) < 0.60 && queryTokens.length >= 2 && (best.lexicalScore === 0 || !best.lexicalScore)) {
      if (decisionActionMissing) {
        unanchoredFactor = 0.15;
      } else if (substantiveCoverage < 0.30 && !countedSubject && !eventStrength) {
        unanchoredFactor = Math.pow(Math.max(0.20, substantiveCoverage / 0.30), 1.3);
      }
    } else if (decisionActionMissing && !best.isExact) {
      unanchoredFactor = 0.15;
    }

    const supportingPassages = passages.filter((passage, index) => (
      index > 0 && isDisplayable(passage) && passage.semanticSimilarity >= Math.max(0.35, best.semanticSimilarity - 0.12)
    )).length;
    const isGrounded = (best.semanticSimilarity >= 0.52 || (best.lexicalScore || 0) > 0 || best.isExact) && substantiveCoverage >= 0.40 && !decisionActionMissing;
    const supportBonus = isGrounded ? Math.min(0.03, supportingPassages * 0.015) : 0;

    const intent = intentSignals(query, { question: cleanTitle || representative.question, answer: best.text });
    const intentAdjustment = (intent.positive * 0.10) - (intent.conflict * 0.25);

    const baseRelevance = (best.relevanceScore * unanchoredFactor) + supportBonus;
    const relevanceScore = Math.max(0, Math.min(1, baseRelevance + intentAdjustment));

    rankedRecords.push({
      ...representative,
      similarity: best.semanticSimilarity,
      lexicalScore: best.lexicalScore,
      relevanceScore,
      matchedPassages: passages.slice(0, 5),
      rankingSignals: {
        supportingPassages,
        lexicalWeight: Number((best.lexicalBoost || 0).toFixed(4)),
        titleWeight: best.titleBoost,
        questionWeight: exactQuestionMatch ? 1 : 0,
        exactQaDiscovery: best.isExact,
        substantiveCoverage: Number(substantiveCoverage.toFixed(4)),
        queryTokenCount: queryTokens.length,
        isCrossScript,
        decisionActionMissing,
        taskSupported,
        authorSupported,
        topicRelevance: topicCoverage && authorSupported
          ? 2 * topicCoverage(best.text) + topicCoverage(best.associatedQuestion) + topicCoverage(representative.question) : 0,
        countedSubject,
        namedEvent: eventStrength,
        definedPractices: practiceStrength,
        passageFocus: passageFocus && authorSupported ? passageFocus(best.text, cleanTitle) : 0,
        intent: intent.positive,
        intentConflict: intent.conflict,
      },
    });
  }

  const groups = new Map();
  for (const row of rankedRecords) {
    const key = isDocumentChunk(row)
      ? `document:${String(row.sourceGroup)}`
      : `record:${String(row.sourceId)}`;
    const current = groups.get(key);
    if (!current || orderMatches([current, row], query, threshold)[0].sourceId === row.sourceId) groups.set(key, row);
  }
  return orderMatches([...groups.values()], query, threshold)
    .slice(0, Math.max(1, Number(limit) || 5));
}

// Use the same guarded passage scores and ordering before database result caps.
function rankPassageRows(rows, query, limit, threshold = null) {
  const originals = new Map(rows.map((row) => [`${row.sourceId}:${row.passageIndex}`, row]));
  const passages = rerankPassageMatches(rows, query, Math.max(1, rows.length), threshold)
    .flatMap((record) => record.matchedPassages.map((passage) => ({
      sourceId: record.sourceId,
      passageIndex: passage.passageIndex,
      similarity: passage.semanticSimilarity,
      relevanceScore: passage.relevanceScore,
      rankingSignals: { exactQaDiscovery: passage.isExact },
      matchedPassages: [passage],
    })));
  return orderMatches(passages, query, threshold).slice(0, limit)
    .map((passage) => originals.get(`${passage.sourceId}:${passage.passageIndex}`))
    .filter(Boolean);
}

function rerankTextMatches(rows, limit = 5) {
  const records = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = String(row.sourceId);
    if (!records.has(key)) records.set(key, []);
    records.get(key).push(row);
  }
  const ranked = [];
  for (const sourceRows of records.values()) {
    const passages = sourceRows.map((row) => ({
      sourceId: row.sourceId,
      passageIndex: Number(row.passageIndex),
      text: row.passageText,
      start: Number(row.passageStart),
      end: Number(row.passageEnd),
      searchScore: Math.max(0, Math.min(1, Number(row.searchScore) || 0)),
      semanticSimilarity: Math.max(0, Math.min(1, Number(row.searchScore) || 0)),
      lexicalScore: Number(row.lexicalScore) || 0,
      trigramSimilarity: Number(row.trigramSimilarity) || 0,
      matchChannels: Array.isArray(row.matchChannels) ? row.matchChannels : [],
      answerUnitId: row.answerUnitId || null,
      author: row.author || '',
      unitKind: row.unitKind || '',
      associatedQuestion: row.associatedQuestion || '',
      citationStart: Number(row.citationStart),
      citationEnd: Number(row.citationEnd),
      citationText: row.citationText || row.passageText,
      contextComplete: row.contextComplete !== false,
      storyComplete: row.storyComplete !== false,
    })).sort((left, right) => (
      right.searchScore - left.searchScore ||
      right.lexicalScore - left.lexicalScore ||
      right.trigramSimilarity - left.trigramSimilarity ||
      left.passageIndex - right.passageIndex
    ));
    if (!passages.length) continue;
    const best = passages[0];
    const representative = sourceRows.find((row) => Number(row.passageIndex) === best.passageIndex) || sourceRows[0];
    ranked.push({
      ...representative,
      similarity: best.searchScore,
      relevanceScore: best.searchScore,
      searchScore: best.searchScore,
      matchedPassages: passages.slice(0, 5),
      matchChannels: [...new Set(passages.flatMap((passage) => passage.matchChannels))],
      retrievalMode: 'search',
      rankingSignals: { algorithm: 'reciprocal-rank-fusion', semanticWeight: 0 },
    });
  }
  const groups = new Map();
  for (const row of ranked) {
    const key = isDocumentChunk(row) ? `document:${String(row.sourceGroup)}` : `record:${String(row.sourceId)}`;
    const current = groups.get(key);
    if (!current || row.relevanceScore > current.relevanceScore) groups.set(key, row);
  }
  return [...groups.values()]
    .sort((left, right) => right.relevanceScore - left.relevanceScore || String(left.sourceId).localeCompare(String(right.sourceId)))
    .slice(0, Math.max(1, Number(limit) || 5));
}

function contentHash(record) {
  const stable = {
    sourceId: String(record.sourceId),
    question: String(record.question),
    answer: String(record.answer),
    metadata: record.metadata || {},
    sourceGroup: record.sourceGroup ?? null,
    sourceOrder: record.sourceOrder ?? null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function toVectorLiteral(values) {
  if (!Array.isArray(values) || !values.length || values.some((value) => !Number.isFinite(Number(value)))) {
    throw new Error('Embedding provider returned an invalid vector');
  }
  return `[${values.map((value) => Number(value)).join(',')}]`;
}

function orderMatches(rows, query = '', threshold = null) {
  const phrases = quotedPhrases(query);
  const explicit = explicitlyQuotedPhrases(query);
  const allowPairedExplanation = !requestsLiteralQuote(query);
  const numericThreshold = threshold != null && Number.isFinite(Number(threshold)) ? Number(threshold) : null;
  const candidates = rows.map((row) => ({
    row,
    score: Number(row.relevanceScore ?? row.similarity),
    accepted: numericThreshold !== null && isAcceptedMatch(row, numericThreshold, explicit, allowPairedExplanation),
    quoteMatch: passageContainsPhrases(row.matchedPassages?.[0], phrases),
    paired: Boolean(row.rankingSignals?.exactQaDiscovery) && (!explicit.length || allowPairedExplanation),
  }));

  return candidates
    .sort((a, b) => {
      if (numericThreshold !== null) {
        if (a.accepted !== b.accepted) return Number(b.accepted) - Number(a.accepted);
        const topicDifference = (b.row.rankingSignals?.topicRelevance || 0) - (a.row.rankingSignals?.topicRelevance || 0);
        if (topicDifference) return topicDifference;
        const practiceDifference = (b.row.rankingSignals?.definedPractices || 0) - (a.row.rankingSignals?.definedPractices || 0);
        if (practiceDifference) return practiceDifference;
        const aEligible = a.score >= numericThreshold;
        const bEligible = b.score >= numericThreshold;
        if (aEligible !== bEligible) return Number(bEligible) - Number(aEligible);
      }
      return (
        Number(b.paired) - Number(a.paired) ||
        Number(b.quoteMatch) - Number(a.quoteMatch) ||
        Number(b.row.rankingSignals?.countedSubject === true) - Number(a.row.rankingSignals?.countedSubject === true) ||
        (b.row.rankingSignals?.namedEvent || 0) - (a.row.rankingSignals?.namedEvent || 0) ||
        (b.score + 0.075 * (b.row.rankingSignals?.passageFocus || 0))
          - (a.score + 0.075 * (a.row.rankingSignals?.passageFocus || 0)) ||
        Number(b.row.similarity) - Number(a.row.similarity) ||
        String(a.row.sourceId).localeCompare(String(b.row.sourceId))
      );
    })
    .map(({ row }, index) => ({ ...row, similarity: Number(row.similarity), relevanceRank: index + 1 }));
}

function isAcceptedMatch(match, threshold, explicitPhrases, allowPairedExplanation) {
  const signals = match.rankingSignals;
  const passage = match.matchedPassages?.[0];
  if (signals?.authorSupported === false) return false;
  if (passage && !isDisplayablePassage(passage, match.answer)) return false;
  const score = Number(match.relevanceScore ?? match.similarity);
  if (!Number.isFinite(score) || score < threshold) return false;
  if (explicitPhrases.length && !allowPairedExplanation) return passageContainsPhrases(passage, explicitPhrases);
  if (signals?.taskSupported === false || signals?.decisionActionMissing) return false;
  if (explicitPhrases.length) {
    return signals?.exactQaDiscovery === true || passageContainsPhrases(passage, explicitPhrases);
  }
  if (match.isExact || signals?.exactQaDiscovery || Number(match.similarity) >= 0.65) return true;
  if ((signals?.countedSubject || signals?.namedEvent || signals?.definedPractices === 2) && Number(match.similarity) >= 0.45) return true;
  const coverage = signals?.substantiveCoverage ?? 1;
  const minCoverage = (signals?.queryTokenCount || 0) >= 6 ? 0.44 : 0.35;
  const similarity = Number(match.similarity) || 0;
  if (signals?.isCrossScript && similarity >= 0.50) return true;
  const discoverySim = Number(match.discoverySimilarity ?? passage?.discoverySimilarity ?? 0);
  return ((match.lexicalScore || 0) >= 0.08 && coverage >= minCoverage && similarity >= 0.46) ||
    ((match.lexicalScore || 0) > 0 && coverage >= 0.50 && similarity >= 0.45) ||
    (score >= 0.55 && (coverage >= minCoverage || (discoverySim >= 0.60 && similarity >= 0.52))) ||
    (coverage >= minCoverage && similarity >= 0.50);
}

function findAcceptedMatch(matches, threshold, query = '') {
  const numericThreshold = Number(threshold);
  const explicit = explicitlyQuotedPhrases(query);
  const allowPairedExplanation = !requestsLiteralQuote(query);
  return (Array.isArray(matches) ? matches : [])
    .find(match => isAcceptedMatch(match, numericThreshold, explicit, allowPairedExplanation)) || null;
}

function buildSearchResponse(rows, threshold, query = '') {
  const numericThreshold = Number(threshold);
  const matches = orderMatches(rows, query, numericThreshold);
  const acceptedMatch = findAcceptedMatch(matches, numericThreshold, query);
  const strongMatch = Boolean(acceptedMatch);
  return {
    strongMatch,
    ...(strongMatch ? {} : { message: NO_MATCH_MESSAGE }),
    ...(strongMatch ? { acceptedMatch } : {}),
    matches,
  };
}

function redactConnection(connection) {
  if (!connection || typeof connection !== 'object') return connection;
  return {
    ...connection,
    password: connection.password ? '[redacted]' : '',
    connectionString: connection.connectionString ? '[provided]' : '',
  };
}

module.exports = {
  NO_MATCH_MESSAGE,
  LEGACY_EMBEDDING_FORMAT,
  LEGACY_GENERIC_EMBEDDING_FORMAT,
  GENERIC_EMBEDDING_FORMAT,
  EMBEDDINGGEMMA_FORMAT,
  LEGACY_EMBEDDINGGEMMA_V4_FORMAT,
  RETRIEVAL_SCHEMA_VERSION,
  isAnswerUnitSchemaVersion,
  assertIdentifier,
  quoteIdentifier,
  buildEmbeddingText,
  embeddingFormatForModel,
  buildDocumentEmbeddingText,
  buildPassageEmbeddingText,
  buildQueryEmbeddingText,
  buildLexicalQuery,
  buildEnglishLexicalQuery,
  stemToken,
  explicitlyQuotedPhrases,
  requestsLiteralQuote,
  passageContainsPhrases,
  requestedTaskEvidence,
  extractRequestedPhrases: quotedPhrases,
  rerankMatches,
  rerankPassageMatches,
  rankPassageRows,
  rerankTextMatches,
  scoreCandidate,
  contentHash,
  toVectorLiteral,
  orderMatches,
  findAcceptedMatch,
  buildSearchResponse,
  redactConnection,
};
