const fs = require('node:fs/promises');
const path = require('node:path');
const { autoFuzzinessMaxEdits, boundedDamerauLevenshtein } = require('../src/distanceSearch');

const latinWord = /^[\p{Script=Latin}\p{M}]{2,48}$/u;
const asciiWord = /^[a-z]+$/u;
const MAX_EXPANSIONS = 128;

function spellingKey(word) {
  return word.normalize('NFKD').replace(/\p{M}/gu, '').replace(/([a-z])\1+/gu, '$1');
}

function hasMarks(word) {
  return /\p{M}/u.test(word.normalize('NFD'));
}

function learnSpellingEdits(csv) {
  const evidence = new Map();
  function collectEdit(from, to, source) {
    if (from.length > 3 || to.length > 4) return;
    const edits = evidence.get(from) || new Map();
    const examples = edits.get(to) || new Set();
    examples.add(source);
    edits.set(to, examples);
    evidence.set(from, edits);
  }
  for (const line of csv.split(/\r?\n/u).slice(1)) {
    const match = /^"([^"]+)","([^"]+)","[^"]*"$/u.exec(line);
    if (!match || !hasMarks(match[1])) continue;
    const source = spellingKey(match[1].toLowerCase());
    for (const variant of match[2].split(',')) {
      const target = spellingKey(variant.trim().toLowerCase());
      if (!asciiWord.test(source) || !asciiWord.test(target) || source === target) continue;
      let first = 0;
      while (source[first] && source[first] === target[first]) first++;
      let end = 0;
      while (source.length - end > first && target.length - end > first
        && source.at(-1 - end) === target.at(-1 - end)) end++;
      if (first + end < 3) continue;
      // Record both available contexts for insertions and deletions. Either
      // neighbor can be the stable part of a correspondence across words.
      if (first === source.length - end || first === target.length - end) {
        if (first > 0) collectEdit(source.slice(first - 1, source.length - end), target.slice(first - 1, target.length - end), source);
        if (end > 0) collectEdit(source.slice(first, source.length - end + 1), target.slice(first, target.length - end + 1), source);
      } else {
        collectEdit(source.slice(first, source.length - end), target.slice(first, target.length - end), source);
      }
    }
  }
  const learned = new Map();
  for (const [from, edits] of evidence) {
    const alternatives = [...edits].filter(([, examples]) => examples.size >= 3)
      .sort((a, b) => b[1].size - a[1].size).slice(0, 3).map(([to]) => to);
    if (alternatives.length) learned.set(from, alternatives);
  }
  return learned;
}

function spellingVariants(word, edits, maxChanges = 2) {
  const variants = new Map([[word, 0]]);
  const spans = [];
  for (let start = 0; start < word.length; start++) {
    for (let end = start + 1; end <= Math.min(start + 4, word.length); end++) {
      const alternatives = edits.get(word.slice(start, end));
      if (alternatives) spans.push({ start, end, alternatives });
    }
  }
  for (const span of spans) {
    for (const alternate of span.alternatives) {
      const variant = word.slice(0, span.start) + alternate + word.slice(span.end);
      if (!variants.has(variant)) variants.set(variant, 1);
    }
    if (variants.size >= MAX_EXPANSIONS) return variants;
  }
  if (maxChanges === 1) return variants;
  for (const first of spans) {
    for (const second of spans) {
      if (second.start < first.end) continue;
      for (const left of first.alternatives) {
        for (const right of second.alternatives) {
          const variant = word.slice(0, first.start) + left + word.slice(first.end, second.start) + right + word.slice(second.end);
          if (!variants.has(variant)) variants.set(variant, 2);
          if (variants.size >= MAX_EXPANSIONS) return variants;
        }
      }
    }
  }
  return variants;
}

function addToIndex(index, key, value) {
  const entries = index.get(key) || [];
  entries.push(value);
  index.set(key, entries);
}

function deletions(key) {
  const forms = [key];
  for (let i = 0; i < key.length; i++) forms.push(key.slice(0, i) + key.slice(i + 1));
  return new Set(forms);
}

function indexNeighbor(index, key, family) {
  const previous = index.get(key);
  if (Array.isArray(previous)) previous.push(family);
  else index.set(key, previous ? [previous, family] : family);
}

function nearbyFamilies(key, vocabulary) {
  const neighbors = new Set();
  let bestCost = Infinity;
  for (const probe of spellingVariants(key, vocabulary.reverseEdits, 1).keys()) {
    for (const short of deletions(probe)) {
      const entry = vocabulary.neighbors.get(short);
      if (!entry) continue;
      for (const family of Array.isArray(entry) ? entry : [entry]) {
        const distance = boundedDamerauLevenshtein(probe, family.key, 1);
        if (distance > 1) continue;
        const cost = distance + (probe === key ? 0 : 0.5);
        if (cost > bestCost) continue;
        if (cost < bestCost) neighbors.clear();
        bestCost = cost;
        neighbors.add(family);
      }
    }
  }
  if (neighbors.size) return [...neighbors];

  // Longer unknown spellings can contain two adjacent or independent edits.
  // Require a shared pair of letters and a unique corpus interpretation.
  const pairs = [...key].slice(1).map((letter, i) => key[i] + letter);
  for (let length = key.length - 2; length <= key.length + 2; length++) {
    for (const family of vocabulary.byLength.get(length) || []) {
      if (pairs.some(pair => family.key.includes(pair)) && boundedDamerauLevenshtein(key, family.key, 2) <= 2) {
        neighbors.add(family);
        if (neighbors.size > 1) return [...neighbors];
      }
    }
  }
  return [...neighbors];
}

function buildIastVocabulary(rows, edits = new Map()) {
  const vocabulary = {
    counts: new Map(), marked: new Map(), roots: new Map(), aliases: new Map(), ascii: new Map(),
    neighbors: new Map(), byLength: new Map(), edits, reverseEdits: new Map(),
  };
  for (const [from, alternatives] of edits) {
    for (const to of alternatives) addToIndex(vocabulary.reverseEdits, to, from);
  }
  for (const { word, ndoc } of rows) {
    const surface = word.normalize('NFC').toLowerCase();
    if (!latinWord.test(surface)) continue;
    const key = spellingKey(surface);
    if (!asciiWord.test(key)) continue;
    vocabulary.counts.set(surface, (vocabulary.counts.get(surface) || 0) + Number(ndoc));
    if (hasMarks(surface)) {
      if (!vocabulary.roots.has(key)) vocabulary.roots.set(key, { key, terms: new Set(), count: 0 });
      const family = vocabulary.roots.get(key);
      family.terms.add(surface);
      family.count += Number(ndoc);
      vocabulary.marked.set(surface, family);
    } else {
      addToIndex(vocabulary.ascii, key, surface);
    }
  }

  const associations = new Map();
  for (const family of vocabulary.roots.values()) {
    for (const [key, cost] of spellingVariants(family.key, edits)) {
      if (!vocabulary.ascii.has(key)) continue;
      const best = associations.get(key);
      if (!best || cost < best.cost) associations.set(key, { cost, families: [family] });
      else if (cost === best.cost) best.families.push(family);
    }
    addToIndex(vocabulary.byLength, family.key.length, family);
    if (autoFuzzinessMaxEdits(family.key)) {
      for (const short of deletions(family.key)) indexNeighbor(vocabulary.neighbors, short, family);
    }
  }
  // An attested plain spelling can resemble several words. Prefer an
  // exact folded root first, then the root requiring the fewest edits.
  for (const [key, { families }] of associations) {
    vocabulary.aliases.set(key, families);
    if (families.length !== 1) continue;
    for (const surface of vocabulary.ascii.get(key)) families[0].terms.add(surface);
  }
  return vocabulary;
}

let learnedEdits;
async function loadIastVocabulary(pool) {
  learnedEdits ||= fs.readFile(path.join(__dirname, '..', 'data', 'spiritual_synonyms.csv'), 'utf8').then(learnSpellingEdits).catch(error => {
    learnedEdits = null;
    if (error.code === 'ENOENT') return new Map();
    throw error;
  });
  const [{ rows }, edits] = await Promise.all([pool.query({
    text: `SELECT word, ndoc FROM ts_stat(
        'SELECT search_vector FROM semantic_qa.records
         WHERE (metadata->>''published_on_website'')::boolean IS NOT FALSE'
      ) WHERE length(word) BETWEEN 2 AND 48`,
    query_timeout: 6000,
  }), learnedEdits]);
  return buildIastVocabulary(rows, edits);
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
  if (!latinWord.test(word)) return null;
  const key = spellingKey(word);
  if (!asciiWord.test(key)) return null;
  if (hasMarks(word)) {
    const family = vocabulary.marked.get(word);
    const plain = family ? [...family.terms].filter(term => !hasMarks(term))
      : [...spellingVariants(key, vocabulary.edits).keys()]
        .filter(alias => !vocabulary.aliases.has(alias)).flatMap(alias => vocabulary.ascii.get(alias) || []);
    const terms = [...new Set([...(family ? [word] : []), ...plain])];
    return terms.length ? { terms, needsConversion: true, ambiguous: false } : null;
  }

  const exactCount = vocabulary.counts.get(word) || 0;
  // Keep only observed aliases in the index. For a spelling that has not
  // occurred, reverse the learned edits on the query and look up its roots.
  const exactRoot = vocabulary.roots.get(key);
  let exactFamilies = vocabulary.aliases.get(key) || (exactRoot ? [exactRoot] : []);
  if (!exactFamilies.length) {
    let minCost = Infinity;
    for (const [root, cost] of spellingVariants(key, vocabulary.reverseEdits)) {
      const family = vocabulary.roots.get(root);
      if (!family || cost > minCost) continue;
      if (cost < minCost) exactFamilies = [];
      minCost = cost;
      exactFamilies.push(family);
    }
  }
  const nearby = !exactFamilies.length && !exactCount && key.length >= 5 ? nearbyFamilies(key, vocabulary) : [];
  // Use an approximate spelling only when the corpus has a single anchored
  // interpretation. Ties defer to the normal distance engine.
  const families = exactFamilies.length ? exactFamilies : (nearby.length === 1 ? nearby : []);
  if (!families.length) return null;
  const attested = [...families].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)).slice(0, 12);
  const evidence = attested.reduce((count, family) => count + family.count, 0);
  const terms = [...new Set([...(exactCount ? [word] : []), ...attested.flatMap(family => [...family.terms])])];
  return { terms, needsConversion: exactCount === 0, ambiguous: exactCount > evidence || attested.length > 1 };
}

module.exports = { buildIastVocabulary, createIastVocabularyCache, learnSpellingEdits, loadIastVocabulary, resolveIastWord, spellingKey };
