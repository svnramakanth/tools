const { foldDiacritics } = require('./corpus');

const ABSTENTION = 'I could not find a directly supporting answer in Shri Datta Swami\'s recorded teachings for this question.';

function topicLabelSchema(count) {
  return {
    type: 'object', additionalProperties: false,
    properties: {
      labels: {
        type: 'array', minItems: count, maxItems: count, items: {
          type: 'object', additionalProperties: false,
          properties: { cluster_index: { type: 'integer', minimum: 0 }, label: { type: 'string', maxLength: 90 } },
          required: ['cluster_index', 'label'],
        },
      },
    },
    required: ['labels'],
  };
}

const plannerSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    standalone_question: { type: 'string' }, intent: { type: 'string', enum: ['direct', 'comparison', 'contradiction', 'quotation', 'advice', 'clarification'] },
    language: { type: 'string' }, entities: { type: 'array', items: { type: 'string' }, maxItems: 12 },
    facets: { type: 'array', items: { type: 'string' }, maxItems: 8 },
    probes: {
      type: 'array', minItems: 1, maxItems: 4, items: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string' }, purpose: { type: 'string', enum: ['primary', 'comparison_side', 'relationship', 'counterevidence', 'quotation'] } },
        required: ['text', 'purpose'],
      },
    },
    memory: {
      type: 'object', additionalProperties: false, properties: {
        topic: { type: 'string' }, entities: { type: 'array', items: { type: 'string' }, maxItems: 16 },
        unresolved: { type: 'array', items: { type: 'string' }, maxItems: 8 }, preferences: { type: 'array', items: { type: 'string' }, maxItems: 8 },
      }, required: ['topic', 'entities', 'unresolved', 'preferences'],
    },
  }, required: ['standalone_question', 'intent', 'language', 'entities', 'facets', 'probes', 'memory'],
};

const adjudicationSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    judgments: {
      type: 'array', maxItems: 64, items: {
        type: 'object', additionalProperties: false, properties: {
          evidence_id: { type: 'string' }, directly_answers: { type: 'boolean' }, relationship_matches: { type: 'boolean' },
          relevance: { type: 'integer', minimum: 0, maximum: 3 }, stance: { type: 'string', enum: ['supports', 'opposes', 'qualifies', 'context', 'reconciles', 'irrelevant'] },
          ambiguous: { type: 'boolean' }, reason: { type: 'string' },
        }, required: ['evidence_id', 'directly_answers', 'relationship_matches', 'relevance', 'stance', 'ambiguous', 'reason'],
      },
    },
    requested_searches: {
      type: 'array', maxItems: 2, items: {
        type: 'object', additionalProperties: false, properties: {
          query: { type: 'string' }, purpose: { type: 'string', enum: ['comparison_side', 'relationship', 'counterevidence', 'clarify_term'] },
        }, required: ['query', 'purpose'],
      },
    },
    expand_ids: { type: 'array', maxItems: 3, items: { type: 'string' } },
  }, required: ['judgments', 'requested_searches', 'expand_ids'],
};

const semanticShortlistSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    selections: {
      type: 'array', minItems: 0, maxItems: 24, items: {
        type: 'object', additionalProperties: false,
        properties: {
          evidence_id: { type: 'string' },
          support_type: { type: 'string', enum: ['direct_answer', 'governing_principle', 'relevant_example', 'qualification', 'counterevidence'] },
          relevance: { type: 'integer', minimum: 2, maximum: 3 },
          reason: { type: 'string', maxLength: 100 },
        },
        required: ['evidence_id', 'support_type', 'relevance', 'reason'],
      },
    },
    requested_searches: adjudicationSchema.properties.requested_searches,
    expand_ids: { type: 'array', maxItems: 4, items: { type: 'string' } },
  },
  required: ['selections', 'requested_searches', 'expand_ids'],
};

const draftSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    answerable: { type: 'boolean' }, title: { type: 'string' },
    paragraphs: {
      type: 'array', minItems: 1, maxItems: 8, items: {
        type: 'object', additionalProperties: false, properties: {
          text: { type: 'string', maxLength: 1500 }, evidence_ids: { type: 'array', minItems: 1, items: { type: 'string' }, maxItems: 6 },
        }, required: ['text', 'evidence_ids'],
      },
    },
    claims: {
      type: 'array', minItems: 1, maxItems: 24, items: {
        type: 'object', additionalProperties: false, properties: {
          text: { type: 'string', maxLength: 500 }, evidence_ids: { type: 'array', minItems: 1, items: { type: 'string' }, maxItems: 6 },
        }, required: ['text', 'evidence_ids'],
      },
    },
    memory: plannerSchema.properties.memory,
  }, required: ['answerable', 'title', 'paragraphs', 'claims', 'memory'],
};

const verificationSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    claims: {
      type: 'array', maxItems: 24, items: {
        type: 'object', additionalProperties: false, properties: {
          claim_index: { type: 'integer', minimum: 0 }, verdict: { type: 'string', enum: ['supported', 'contradicted', 'insufficient'] },
          valid_evidence_ids: { type: 'array', items: { type: 'string' } }, reason: { type: 'string', maxLength: 160 },
        }, required: ['claim_index', 'verdict', 'valid_evidence_ids', 'reason'],
      },
    },
    paragraphs: {
      type: 'array', maxItems: 8, items: {
        type: 'object', additionalProperties: false, properties: {
          paragraph_index: { type: 'integer', minimum: 0 }, verdict: { type: 'string', enum: ['supported', 'contradicted', 'insufficient'] },
          valid_evidence_ids: { type: 'array', items: { type: 'string' } }, reason: { type: 'string', maxLength: 160 },
        }, required: ['paragraph_index', 'verdict', 'valid_evidence_ids', 'reason'],
      },
    },
  }, required: ['claims', 'paragraphs'],
};

const simpleDraftSchema = {
  ...draftSchema,
  properties: {
    ...draftSchema.properties,
    paragraphs: {
      ...draftSchema.properties.paragraphs, maxItems: 4,
      items: {
        ...draftSchema.properties.paragraphs.items, properties: {
          ...draftSchema.properties.paragraphs.items.properties,
          text: { type: 'string', maxLength: 900 },
        },
      },
    },
    claims: {
      ...draftSchema.properties.claims, minItems: 0, maxItems: 0,
      items: {
        ...draftSchema.properties.claims.items, properties: {
          ...draftSchema.properties.claims.items.properties,
          text: { type: 'string', maxLength: 280 },
        },
      },
    },
  },
};

const simpleVerificationSchema = {
  ...verificationSchema,
  properties: {
    ...verificationSchema.properties,
    claims: { ...verificationSchema.properties.claims, maxItems: 0 },
    paragraphs: {
      ...verificationSchema.properties.paragraphs,
      maxItems: 4,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          paragraph_index: { type: 'integer', minimum: 0 },
          verdict: { type: 'string', enum: ['supported', 'contradicted', 'insufficient'] },
          valid_evidence_ids: { type: 'array', items: { type: 'string' } },
        },
        required: ['paragraph_index', 'verdict', 'valid_evidence_ids'],
      },
    },
  },
};

const paragraphSelectionSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    answerable: { type: 'boolean' },
    selections: {
      type: 'array', minItems: 0, maxItems: 32, items: {
        type: 'object', additionalProperties: false,
        properties: { evidence_id: { type: 'string' } },
        required: ['evidence_id'],
      },
    },
  },
  required: ['answerable', 'selections'],
};

const extractiveVerificationSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    judgments: {
      type: 'array', minItems: 0, maxItems: 32, items: {
        type: 'object', additionalProperties: false,
        properties: {
          evidence_id: { type: 'string' },
          support_type: { type: 'string', enum: ['direct_answer', 'governing_principle', 'relevant_example', 'qualification', 'irrelevant'] },
          reason: { type: 'string', maxLength: 220 },
        },
        required: ['evidence_id', 'support_type', 'reason'],
      },
    },
  },
  required: ['judgments'],
};

const candidateSelectionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    answerable: { type: 'boolean' },
    selections: {
      type: 'array',
      minItems: 0,
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          candidate_id: { type: 'string' },
          role: { type: 'string', enum: ['direct_answer', 'governing_principle', 'qualification', 'analogy_proof', 'counterevidence'] },
          covers: { type: 'string', maxLength: 100 },
        },
        required: ['candidate_id', 'role', 'covers'],
      },
    },
  },
  required: ['answerable', 'selections'],
};

function verificationSchemaFor(draft, simple = false) {
  const base = simple ? simpleVerificationSchema : verificationSchema;
  const claimCount = (draft.claims || []).length;
  const paragraphCount = (draft.paragraphs || []).length;
  return {
    ...base,
    properties: {
      ...base.properties,
      claims: { ...base.properties.claims, minItems: claimCount, maxItems: claimCount },
      paragraphs: { ...base.properties.paragraphs, minItems: paragraphCount, maxItems: paragraphCount },
    },
  };
}

function compact(value, max = 12000) { return String(value || '').slice(0, max); }

function answerStartIndex(value) {
  const text = String(value || '');
  const marker = text.match(/(?:^|\n)\s*(?:Swami\s+Replied|Answer|Reply)(?:\s*:\s*-?|\s+-)\s*/iu);
  if (marker) {
    const label = marker[0].search(/(?:Swami\s+Replied|Answer|Reply)/iu);
    return marker.index + Math.max(0, label);
  }
  const leading = text.search(/\S/u);
  if (leading >= 0 && text[leading] === '[') {
    const closing = text.indexOf(']', leading + 1);
    if (closing >= 0) {
      const after = text.slice(closing + 1);
      if ((after.match(/[\p{L}\p{N}]+/gu)?.length || 0) >= 10) return closing + 1 + Math.max(0, after.search(/\S/u));
    }
  }
  return Math.max(0, leading);
}

function answerContentStartIndex(value) {
  const text = String(value || '');
  const marker = text.match(/(?:^|\n)\s*(?:Swami\s+Replied|Answer|Reply)(?:\s*:\s*-?|\s+-)\s*/iu);
  if (marker) return Number(marker.index) + marker[0].length;
  return answerStartIndex(text);
}

function compactAnswerBearingExcerpt(value, max = 1100) {
  const text = String(value || '');
  const answerStart = answerStartIndex(text);
  const leading = Math.max(0, text.search(/\S/u));
  return compact(answerStart > leading ? text.slice(answerStart) : text, max);
}

function draftSamplingOptions(value) {
  const temperature = [0.1, 0.3, 0.5, 0.7].includes(Number(value)) ? Number(value) : 0.3;
  const topP = temperature <= 0.1 ? 0.65 : temperature <= 0.3 ? 0.8 : temperature <= 0.5 ? 0.9 : 0.95;
  return { temperature, top_p: topP, top_k: 20 };
}

function responseStyleInstruction(value) {
  const temperature = draftSamplingOptions(value).temperature;
  if (temperature <= 0.1) return 'Use only verbatim, word-for-word corpus text. Do not paraphrase, summarize, infer, introduce, or conclude.';
  if (temperature <= 0.3) return 'Use clear, conservative paraphrasing while keeping the source meaning and distinctions intact.';
  if (temperature <= 0.5) return 'Use fluent, meaningful paraphrasing and synthesis, while adding no idea that the evidence does not support.';
  return 'Use expressive, interpretive paraphrasing to connect the accepted sources, but preserve every factual and doctrinal boundary in the evidence.';
}

function evidenceBudgetForContext(value) {
  const context = Number(value);
  if (context >= 32768) return {
    candidates: 240, reviewed: 128, reviewBatchSize: 64, questionExpansions: 56,
    followupReviewed: 24,
    accepted: 56, selections: 24, verificationCandidates: 32,
    channelLimit: 120, resultLimit: 260, fuseLimit: 320, completeAnswerBatches: 4,
    selectorCandidates: 40, conversationalSources: 10, historyCharBudget: 12000, maxExcerptChars: 2800,
  };
  if (context >= 16384) return {
    candidates: 240, reviewed: 128, reviewBatchSize: 64, questionExpansions: 56,
    followupReviewed: 24,
    accepted: 56, selections: 24, verificationCandidates: 32,
    channelLimit: 120, resultLimit: 260, fuseLimit: 320, completeAnswerBatches: 4,
    selectorCandidates: 34, conversationalSources: 8, historyCharBudget: 8000, maxExcerptChars: 2400,
  };
  if (context >= 12288) return {
    candidates: 180, reviewed: 96, reviewBatchSize: 48, questionExpansions: 40,
    followupReviewed: 24,
    accepted: 40, selections: 20, verificationCandidates: 24,
    channelLimit: 80, resultLimit: 140, fuseLimit: 260, completeAnswerBatches: 3,
    selectorCandidates: 26, conversationalSources: 7, historyCharBudget: 6000, maxExcerptChars: 1900,
  };
  return {
    candidates: 120, reviewed: 48, reviewBatchSize: 48, questionExpansions: 24,
    followupReviewed: 16,
    accepted: 24, selections: 12, verificationCandidates: 16,
    channelLimit: 60, resultLimit: 100, fuseLimit: 180, completeAnswerBatches: 2,
    selectorCandidates: 18, conversationalSources: 5, historyCharBudget: 4000, maxExcerptChars: 1600,
  };
}

function completeParagraphRange(text, start, end) {
  const value = String(text || '');
  let paragraphStart = value.lastIndexOf('\n\n', Math.max(0, start - 1));
  paragraphStart = paragraphStart < 0 ? 0 : paragraphStart + 2;
  let paragraphEnd = value.indexOf('\n\n', Math.max(end, paragraphStart));
  paragraphEnd = paragraphEnd < 0 ? value.length : paragraphEnd;
  while (paragraphStart < paragraphEnd && /\s/u.test(value[paragraphStart])) paragraphStart += 1;
  while (paragraphEnd > paragraphStart && /\s/u.test(value[paragraphEnd - 1])) paragraphEnd -= 1;
  return { start: paragraphStart, end: paragraphEnd, excerpt: value.slice(paragraphStart, paragraphEnd) };
}

function exactEvidenceFromSelection(selection, evidenceById) {
  const item = evidenceById.get(String(selection?.evidence_id || ''));
  if (!item) return null;
  const excerpt = String(item.excerpt || '');
  const supplied = String(selection?.exact_quote || '').trim();
  const candidates = [supplied];
  if ((supplied.startsWith('“') && supplied.endsWith('”')) || (supplied.startsWith('"') && supplied.endsWith('"'))) {
    candidates.push(supplied.slice(1, -1).trim());
  }
  let quote = candidates.find((candidate) => candidate && excerpt.includes(candidate));
  if (!quote) return null;
  let relativeStart = excerpt.indexOf(quote);
  const answerStart = answerContentStartIndex(quote);
  quote = quote.slice(answerStart).trim();
  relativeStart += answerStart;
  relativeStart += String(excerpt.slice(relativeStart)).search(/\S/u);
  relativeStart = excerpt.indexOf(quote, Math.max(0, relativeStart - 2));
  if (relativeStart < 0) return null;
  const paragraph = completeParagraphRange(excerpt, relativeStart, relativeStart + quote.length);
  const eligibleStart = answerContentStartIndex(excerpt);
  relativeStart = Math.max(paragraph.start, eligibleStart);
  while (relativeStart < paragraph.end && /\s/u.test(excerpt[relativeStart])) relativeStart += 1;
  quote = excerpt.slice(relativeStart, paragraph.end).trimEnd();
  const words = quote.match(/[\p{L}\p{N}]+/gu)?.length || 0;
  const questionOnly = /\?\s*$/u.test(quote);
  const bracketedQuestionOnly = /^\s*\[[\s\S]*\?\s*\]\s*$/u.test(quote) && !/(?:Swami\s+Replied|Answer|Reply)(?:\s*:\s*-?|\s+-)/iu.test(quote);
  const completeSentence = /[.!?]["'’”\)\]]?\s*$/u.test(quote);
  if (relativeStart < 0 || words < 8 || questionOnly || bracketedQuestionOnly || !completeSentence) return null;
  const start = Number(item.start) + relativeStart;
  const end = start + quote.length;
  return {
    ...item,
    key: `${item.sourceId}:${item.passageIndex}:${start}-${end}`,
    start,
    end,
    excerpt: quote,
    adjudication: { ...(item.adjudication || {}), verbatim: true, directly_answers: true },
  };
}

function validateExtractiveSelections(value, evidence, limit = 8) {
  if (!value?.answerable) return [];
  const byId = new Map((evidence || []).map((item) => [String(item.evidenceId), item]));
  const usedRanges = new Set();
  const accepted = [];
  for (const selection of Array.isArray(value.selections) ? value.selections : []) {
    const exact = exactEvidenceFromSelection(selection, byId);
    if (!exact) continue;
    const normalized = String(exact.excerpt || '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const rangeIdentity = `${String(exact.sourceGroup || exact.sourceId)}:${normalized}`;
    if (usedRanges.has(rangeIdentity)) continue;
    usedRanges.add(rangeIdentity);
    accepted.push({ ...exact, originEvidenceId: exact.evidenceId, evidenceId: `Q${accepted.length + 1}` });
    if (accepted.length >= limit) break;
  }
  return accepted;
}

function paragraphEvidenceFromBatch(evidence) {
  const paragraphs = [];
  for (const item of evidence || []) {
    const excerpt = String(item.excerpt || '');
    const ranges = [];
    const separator = /\r?\n[ \t]*\r?\n/gu;
    let cursor = 0;
    let match;
    while ((match = separator.exec(excerpt))) {
      ranges.push([cursor, match.index]);
      cursor = match.index + match[0].length;
    }
    ranges.push([cursor, excerpt.length]);
    for (const [rawStart, rawEnd] of ranges) {
      let start = rawStart;
      let end = rawEnd;
      while (start < end && /\s/u.test(excerpt[start])) start += 1;
      while (end > start && /\s/u.test(excerpt[end - 1])) end -= 1;
      const text = excerpt.slice(start, end);
      if ((text.match(/[\p{L}\p{N}]+/gu)?.length || 0) < 8) continue;
      paragraphs.push({
        ...item,
        key: `${item.sourceId}:${item.passageIndex}:${Number(item.start) + start}-${Number(item.start) + end}`,
        start: Number(item.start) + start,
        end: Number(item.start) + end,
        excerpt: text,
        evidenceId: `P${paragraphs.length + 1}`,
        answerParagraphIndex: paragraphs.length + 1,
      });
    }
  }
  return paragraphs;
}

function resolveEvidenceId(rawId, byId, pattern) {
  const clean = String(rawId || '').trim();
  if (!clean) return null;
  if (byId.has(clean)) return byId.get(clean);
  const match = clean.match(pattern);
  if (match && byId.has(match[1])) return byId.get(match[1]);
  return null;
}

/**
 * Interleave exact paragraphs across distinct source groups so one long discourse
 * can never crowd out later top-ranked sources, prioritizing paragraphs that overlap
 * or sit closest to the retrieved passage span within each source.
 */
function buildBalancedParagraphPool(batches, seeds = [], maxParagraphs = 36) {
  const flat = (batches || []).flat();
  if (!flat.length) return [];
  const seedSpansBySource = new Map();
  for (const seed of seeds || []) {
    const sid = String(seed.sourceId || '');
    const start = Number(seed.start);
    const end = Number(seed.end);
    if (!sid || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (!seedSpansBySource.has(sid)) seedSpansBySource.set(sid, []);
    seedSpansBySource.get(sid).push({ start, end });
  }
  const distanceToSeed = (para) => {
    const spans = seedSpansBySource.get(String(para.sourceId || ''));
    if (!spans?.length) return 0;
    const pStart = Number(para.start) || 0;
    const pEnd = Number(para.end) || pStart;
    let best = Infinity;
    for (const s of spans) {
      if (pStart <= s.end && pEnd >= s.start) return 0;
      const d = pEnd < s.start ? (s.start - pEnd) : (pStart - s.end);
      if (d < best) best = d;
    }
    return best;
  };
  const groups = [];
  const byGroup = new Map();
  for (const para of flat) {
    const groupKey = String(para.sourceGroup || para.sourceId || '');
    if (!byGroup.has(groupKey)) {
      const bucket = [];
      byGroup.set(groupKey, bucket);
      groups.push(bucket);
    }
    byGroup.get(groupKey).push(para);
  }
  const orderedGroups = groups.map((bucket) =>
    [...bucket].sort((a, b) => distanceToSeed(a) - distanceToSeed(b) || (Number(a.start) || 0) - (Number(b.start) || 0)));
  const pool = [];
  const limit = Math.max(1, Number(maxParagraphs) || 36);
  for (let round = 0; pool.length < limit; round += 1) {
    let added = false;
    for (const bucket of orderedGroups) {
      if (round < bucket.length) {
        pool.push(bucket[round]);
        added = true;
        if (pool.length >= limit) break;
      }
    }
    if (!added) break;
  }
  return pool.map((item, idx) => ({
    ...item,
    evidenceId: `P${idx + 1}`,
    answerParagraphIndex: idx + 1,
  }));
}

function validateParagraphSelections(value, evidence, limit = 8) {
  if (!value?.answerable) return [];
  const byId = new Map((evidence || []).map((item) => [String(item.evidenceId), item]));
  const used = new Set();
  const selected = [];
  for (const selection of value.selections || []) {
    const item = resolveEvidenceId(selection?.evidence_id, byId, /\b(P\d+)\b/u);
    if (!item) continue;
    const excerpt = String(item.excerpt || '').trim();
    const identity = `${String(item.sourceGroup || item.sourceId)}:${excerpt.normalize('NFKC').replace(/\s+/gu, ' ')}`;
    const words = excerpt.match(/[\p{L}\p{N}]+/gu)?.length || 0;
    const questionOnly = /\?\s*$/u.test(excerpt);
    const bracketedQuestionOnly = /^\s*\[[\s\S]*\?\s*\]\s*$/u.test(excerpt);
    if (used.has(identity) || words < 8 || questionOnly || bracketedQuestionOnly) continue;
    used.add(identity);
    selected.push({
      ...item,
      evidenceId: `Q${selected.length + 1}`,
      originEvidenceId: item.evidenceId,
      adjudication: { ...(item.adjudication || {}), verbatim: true, directly_answers: true },
    });
    if (selected.length >= limit) break;
  }
  return selected;
}

function filterVerifiedExtractiveSelections(value, evidence, limit = 8, { allowExamples = false } = {}) {
  const verdicts = new Map();
  for (const item of value?.judgments || []) {
    const raw = String(item?.evidence_id || '').trim();
    if (!raw) continue;
    verdicts.set(raw, item);
    const shortMatch = raw.match(/\b(Q\d+)\b/u);
    if (shortMatch && !verdicts.has(shortMatch[1])) verdicts.set(shortMatch[1], item);
  }
  const acceptedTypes = new Set(['direct_answer', 'governing_principle', 'qualification', ...(allowExamples ? ['relevant_example'] : [])]);
  const typeRank = new Map(['direct_answer', 'governing_principle', 'qualification', 'relevant_example'].map((type, index) => [type, index]));
  const verified = (evidence || []).map((item) => ({ ...item, answerVerification: verdicts.get(String(item.evidenceId)) || null }))
    .filter((item) => acceptedTypes.has(item.answerVerification?.support_type))
    .sort((left, right) => Number(typeRank.get(left.answerVerification.support_type) ?? 99) - Number(typeRank.get(right.answerVerification.support_type) ?? 99) ||
      Number(left.retrievalRank || 999) - Number(right.retrievalRank || 999));
  return verified.slice(0, limit);
}

function mergeExactEvidence(primary, supplements, limit = 8) {
  const merged = [];
  for (const item of [...(primary || []), ...(supplements || [])]) {
    const normalized = String(item.excerpt || '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const identity = `${String(item.sourceGroup || item.sourceId)}:${normalized}`;
    const existingIndex = merged.findIndex((candidate) =>
      `${String(candidate.sourceGroup || candidate.sourceId)}:${String(candidate.excerpt || '').normalize('NFKC').replace(/\s+/gu, ' ').trim()}` === identity);
    if (existingIndex < 0) merged.push(item);
  }
  return merged.slice(0, limit);
}

function questionRequestsExamples(value) {
  return /\b(example|examples|experience|experiences|case|cases|story|stories|instance|instances)\b/iu.test(String(value || ''));
}

function questionRequestsCitationBreadth(value) {
  return /\b(all|other|additional|more|every|multiple|several)\b[\s\S]{0,40}\b(citation|citations|source|sources|passage|passages|reference|references|extract|extracts)\b|\b(citation|citations|source|sources|passage|passages|reference|references|extract|extracts)\b[\s\S]{0,40}\b(all|other|additional|more|every|multiple|several)\b/iu
    .test(String(value || ''));
}

function compoundQuestionFacets(value) {
  const text = String(value || '').normalize('NFKC').trim();
  const parts = text.split(/(?<=[?])\s+|\s*;\s*/u)
    .map((part) => part.trim()).filter((part) => (part.match(/[\p{L}\p{N}]+/gu)?.length || 0) >= 3);
  if (parts.length < 2) return [];
  return parts.slice(0, 4);
}

function answerEvidenceCharacterBudget(contextTokens) {
  return Math.max(16000, Math.floor(Number(contextTokens || 8192) * 2.8));
}

function eligibleCompleteAnswerUnits(units, objective) {
  const allowExamples = questionRequestsExamples(objective?.standalone_question);
  const roleRank = new Map(['direct_answer', 'governing_principle', 'qualification', 'semantic_question_anchor', 'relevant_example', 'counterevidence'].map((role, index) => [role, index]));
  let eligible = (units || []).filter((unit) => {
    const role = unit.segments[0]?.adjudication?.support_type;
    return allowExamples || role !== 'relevant_example';
  });
  const explicitReplyCount = eligible.filter((unit) => unit.answerBoundary === 'explicit_reply').length;
  if (!allowExamples && explicitReplyCount >= 2) eligible = eligible.filter((unit) => unit.answerBoundary === 'explicit_reply');
  eligible.sort((left, right) => {
    const leftSegment = left.segments[0] || {};
    const rightSegment = right.segments[0] || {};
    const leftProtected = leftSegment.protectedSemanticAnchor ? 1 : 0;
    const rightProtected = rightSegment.protectedSemanticAnchor ? 1 : 0;
    const leftRole = roleRank.get(leftSegment.adjudication?.support_type) ?? 99;
    const rightRole = roleRank.get(rightSegment.adjudication?.support_type) ?? 99;
    return rightProtected - leftProtected || leftRole - rightRole ||
      Number(rightSegment.scores?.questionSimilarity || 0) - Number(leftSegment.scores?.questionSimilarity || 0) ||
      Number(leftSegment.retrievalRank || 999) - Number(rightSegment.retrievalRank || 999);
  });
  return eligible;
}

function trimSegmentToBudget(segment, maxChars) {
  const excerpt = String(segment?.excerpt || '');
  if (excerpt.length <= maxChars) return segment;
  const limit = Math.max(400, maxChars);
  let cut = excerpt.lastIndexOf('\n\n', limit);
  if (cut < Math.floor(limit * 0.4)) cut = Math.max(excerpt.lastIndexOf('. ', limit), excerpt.lastIndexOf('\n', limit));
  const endOffset = cut >= Math.floor(limit * 0.4) ? cut + 1 : limit;
  const sliced = excerpt.slice(0, endOffset).trimEnd();
  if (!sliced) return segment;
  return { ...segment, excerpt: sliced, end: Number(segment.start || 0) + sliced.length };
}

function packCompleteAnswerEvidenceBatches(units, objective, contextTokens, maxBatches = 1) {
  const eligible = eligibleCompleteAnswerUnits(units, objective);
  const budget = answerEvidenceCharacterBudget(contextTokens);
  const batches = [];
  let batchUnits = [];
  let usedCharacters = 0;
  const flush = () => {
    if (!batchUnits.length || batches.length >= maxBatches) return;
    const batchNumber = batches.length + 1;
    const segments = batchUnits.flatMap((unit) => unit.segments)
      .map((item, index) => ({ ...item, evidenceId: `A${batchNumber}_${index + 1}` }));
    batches.push(segments);
    batchUnits = [];
    usedCharacters = 0;
  };
  for (const unit of eligible) {
    let candidateUnit = unit;
    let characters = candidateUnit.segments.reduce((total, segment) => total + String(segment.excerpt || '').length + 160, 0);
    if (characters > budget) {
      const perSegmentBudget = Math.max(400, Math.floor((budget - 160 * candidateUnit.segments.length) / Math.max(1, candidateUnit.segments.length)));
      const trimmedSegments = candidateUnit.segments.map((segment) => trimSegmentToBudget(segment, perSegmentBudget));
      candidateUnit = { ...candidateUnit, segments: trimmedSegments };
      characters = trimmedSegments.reduce((total, segment) => total + String(segment.excerpt || '').length + 160, 0);
    }
    if (usedCharacters + characters > budget) flush();
    if (batches.length >= maxBatches) break;
    batchUnits.push(candidateUnit);
    usedCharacters += characters;
  }
  flush();
  return batches;
}

function packCompleteAnswerEvidence(units, objective, contextTokens) {
  const first = packCompleteAnswerEvidenceBatches(units, objective, contextTokens, 1)[0] || [];
  return first.map((item, index) => ({ ...item, evidenceId: `A${index + 1}` }));
}

function completeAnswerPrompt(evidence) {
  let previousGroup = null;
  return (evidence || []).map((item) => {
    const group = String(item.sourceGroup || item.sourceId);
    const heading = group === previousGroup ? '' : `\n=== COMPLETE ANSWER: ${compact(item.title, 260)} | group=${group} | boundary=${item.answerBoundary || 'unknown'} ===`;
    previousGroup = group;
    return `${heading}\n[answer_segment ${item.evidenceId}; source=${item.sourceId}; start=${item.start}; end=${item.end}]\n${String(item.excerpt || '').trim()}`;
  }).join('\n\n').trim();
}

function completeAnswerParagraphPrompt(evidence) {
  let previousGroup = null;
  return (evidence || []).map((item) => {
    const group = String(item.sourceGroup || item.sourceId);
    const heading = group === previousGroup ? '' : `\n=== COMPLETE ANSWER: ${compact(item.title, 260)} | group=${group} | boundary=${item.answerBoundary || 'unknown'} ===`;
    previousGroup = group;
    return `${heading}\n[exact_paragraph ${item.evidenceId}; source=${item.sourceId}; start=${item.start}; end=${item.end}]\n${String(item.excerpt || '').trim()}`;
  }).join('\n\n').trim();
}

function buildLocator(metadata = {}) {
  return {
    ...(metadata.book ? { book: metadata.book } : {}), ...(metadata.chapter ? { chapter: metadata.chapter } : {}),
    ...(metadata.page ? { page: metadata.page } : {}), ...(metadata.section ? { section: metadata.section } : {}),
  };
}

function renderExtractiveAnswer(evidence) {
  const sources = evidence.map((item, index) => ({
    ...item,
    href: item.href || item.metadata?.href || item.metadata?.destination_url || null,
    citationNumber: index + 1,
    cited: true,
    locator: buildLocator(item.metadata),
  }));
  const answer = sources.map((item) => `${String(item.excerpt || '').trim()} [${item.citationNumber}]`).join('\n\n');
  return { answer, sources };
}

function embeddingText(query, format) {
  const clean = foldDiacritics(String(query || '').trim());
  if (String(format).startsWith('embeddinggemma-asymmetric-')) return `task: question answering | query: ${clean}`;
  return clean;
}

function sourceQuestionEmbeddingText(value, format) {
  const text = String(value || '');
  if (String(format).startsWith('embeddinggemma-asymmetric-')) return `title: ${text} | text: ${text}`;
  return text;
}

function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || !left.length) return 0;
  let dot = 0; let leftNorm = 0; let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = Number(left[index]); const b = Number(right[index]);
    dot += a * b; leftNorm += a * a; rightNorm += b * b;
  }
  return leftNorm > 0 && rightNorm > 0 ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

function rerankBySourceQuestion(candidates, queryVector, titleVectors) {
  const queryVectors = Array.isArray(queryVector?.[0]) ? queryVector : [queryVector];
  const bestSimilarity = (titleVector) => Math.max(...queryVectors.map((vector) => cosineSimilarity(vector, titleVector)));
  const titleRanks = [...(candidates || []).keys()].sort((left, right) =>
    bestSimilarity(titleVectors[right]) - bestSimilarity(titleVectors[left]));
  const rankByIndex = new Map(titleRanks.map((candidateIndex, rank) => [candidateIndex, rank + 1]));
  return (candidates || []).map((candidate, index) => {
    const questionSimilarity = bestSimilarity(titleVectors[index]);
    const passageRank = index + 1;
    const questionRank = rankByIndex.get(index) || candidates.length;
    // Apply only a positive similarity-scaled boost for genuinely matching questions/titles so
    // deep answers inside generic-titled multi-topic discourses are never penalized.
    const qBoost = questionSimilarity >= 0.5
      ? (1 / (60 + questionRank)) * Math.min(1, (questionSimilarity - 0.45) / 0.35)
      : 0;
    return {
      ...candidate,
      scores: {
        ...(candidate.scores || {}),
        questionSimilarity,
        questionRrf: (1 / (60 + passageRank)) + qBoost,
      },
    };
  }).sort((left, right) => Number(right.scores.questionRrf) - Number(left.scores.questionRrf) ||
    Number(right.scores.questionSimilarity) - Number(left.scores.questionSimilarity));
}

function chunkItems(items, size) {
  const chunks = [];
  const width = Math.max(1, Number(size) || 1);
  for (let index = 0; index < (items || []).length; index += width) chunks.push(items.slice(index, index + width));
  return chunks;
}

function mergeSemanticReviewResults(left, right, useShortlist) {
  const field = useShortlist ? 'selections' : 'judgments';
  const merged = [];
  const used = new Set();
  for (const item of [...(left?.value?.[field] || []), ...(right?.value?.[field] || [])]) {
    const identity = String(item?.evidence_id || '');
    if (!identity || used.has(identity)) continue;
    used.add(identity);
    merged.push(item);
  }
  return {
    value: {
      [field]: merged, requested_searches: [],
      expand_ids: [...new Set([...(left?.value?.expand_ids || []), ...(right?.value?.expand_ids || [])])].slice(0, 8),
    },
    metrics: {
      batchCount: Number(left?.metrics?.batchCount || 0) + Number(right?.metrics?.batchCount || 0),
      batches: [...(left?.metrics?.batches || []), ...(right?.metrics?.batches || [])],
    },
  };
}

function evidencePrompt(candidates, excerptLimit = 1100) {
  return candidates.map((item) => [
    `[${item.evidenceId}] title=${compact(item.title, 220)}; source=${item.sourceId}; channels=${(item.channels || []).join(',')}; semantic_role=${item.adjudication?.support_type || 'unreviewed'}`,
    item.metadata?.source_context ? `record_context=${compact(item.metadata.source_context, 160)}` : '',
    compactAnswerBearingExcerpt(item.excerpt, excerptLimit),
  ].filter(Boolean).join('\n')).join('\n\n');
}

function acceptedEvidence(candidates, adjudication, _objective = {}, limit = 12) {
  const judgments = new Map((adjudication?.judgments || []).map((item) => [String(item.evidence_id), item]));
  return candidates.map((candidate) => ({ ...candidate, adjudication: judgments.get(candidate.evidenceId) || null }))
    .filter((candidate) => {
      const judgment = candidate.adjudication;
      if (!judgment || judgment.ambiguous || Number(judgment.relevance) < 2 || judgment.stance === 'irrelevant') return false;
      return Boolean(judgment.directly_answers && judgment.relationship_matches &&
        ['supports', 'opposes', 'qualifies', 'reconciles'].includes(judgment.stance));
    })
    .sort((a, b) => Number(b.adjudication.relevance) - Number(a.adjudication.relevance) || a.retrievalRank - b.retrievalRank)
    .slice(0, limit);
}

function shortlistedEvidence(candidates, shortlist, limit = 12) {
  const byId = new Map((candidates || []).map((item) => [String(item.evidenceId), item]));
  const used = new Set();
  const typeRank = new Map(['direct_answer', 'governing_principle', 'qualification', 'relevant_example', 'counterevidence'].map((type, index) => [type, index]));
  return (shortlist?.selections || []).map((selection) => {
    const id = String(selection?.evidence_id || '');
    if (!id || used.has(id) || !byId.has(id)) return null;
    used.add(id);
    return {
      ...byId.get(id),
      adjudication: {
        directly_answers: true, relationship_matches: true, relevance: Number(selection.relevance),
        stance: selection.support_type === 'counterevidence' ? 'opposes' : selection.support_type === 'qualification' ? 'qualifies' : 'supports',
        ambiguous: false, support_type: selection.support_type, reason: String(selection.reason || ''),
      },
    };
  }).filter(Boolean).sort((left, right) => Number(typeRank.get(left.adjudication.support_type) ?? 99) - Number(typeRank.get(right.adjudication.support_type) ?? 99) ||
    Number(right.adjudication.relevance || 0) - Number(left.adjudication.relevance || 0) ||
    Number(left.retrievalRank || 999) - Number(right.retrievalRank || 999)).slice(0, limit);
}

function mergeSemanticAnchors(selected, anchors, limit = 12) {
  const merged = [];
  for (const item of [...(selected || []), ...(anchors || [])]) {
    const identity = String(item.sourceGroup || item.sourceId);
    if (merged.some((candidate) => String(candidate.sourceGroup || candidate.sourceId) === identity)) continue;
    merged.push(item.adjudication ? item : {
      ...item,
      protectedSemanticAnchor: true,
      adjudication: {
        directly_answers: false, relationship_matches: false, relevance: 0, stance: 'context', ambiguous: true,
        support_type: 'semantic_question_anchor', reason: 'Admitted for exact-answer review by passage and source-question semantic rank.',
      },
    });
    if (merged.length >= limit) break;
  }
  return merged;
}

function shortlistHasCoreSupport(shortlist) {
  return (shortlist?.selections || []).some((selection) => Number(selection?.relevance) >= 3 &&
    ['direct_answer', 'governing_principle'].includes(selection?.support_type));
}

function shortlistCoreSourceCount(shortlist, candidates) {
  const byId = new Map((candidates || []).map((item) => [String(item.evidenceId), item]));
  return new Set((shortlist?.selections || []).filter((selection) => Number(selection?.relevance) >= 3 &&
    ['direct_answer', 'governing_principle'].includes(selection?.support_type))
    .map((selection) => byId.get(String(selection.evidence_id)))
    .filter(Boolean).map((item) => String(item.sourceGroup || item.sourceId))).size;
}

function adviceEvidence(candidates, limit = 12, perSourceGroup = 2) {
  const groups = new Map();
  return candidates.filter((candidate) => {
    const excerpt = String(candidate.excerpt || '');
    const words = excerpt.match(/[\p{L}\p{N}]+/gu)?.length || 0;
    const questionMarks = excerpt.match(/\?/gu)?.length || 0;
    return words >= 15 && excerpt.length >= 90 && !(questionMarks >= 2 && !excerpt.includes('.'));
  }).filter((candidate) => {
    const group = String(candidate.sourceGroup || candidate.sourceId);
    const count = groups.get(group) || 0;
    if (count >= perSourceGroup) return false;
    groups.set(group, count + 1);
    return true;
  }).slice(0, limit).map((candidate) => ({
    ...candidate,
    adjudication: {
      directly_answers: true, relationship_matches: true, relevance: 3, stance: 'supports', ambiguous: false,
      reason: 'Broad-advice fast path; every drafted claim still requires separate excerpt verification.',
    },
  }));
}

function expansionIds(items, limit = 6) {
  const groups = new Set();
  const ids = [];
  for (const item of items) {
    const group = String(item.sourceGroup || item.sourceId);
    if (groups.has(group)) continue;
    groups.add(group);
    ids.push(item.evidenceId);
    if (ids.length >= limit) break;
  }
  return ids;
}

function tableCell(value) {
  return String(value || '').replace(/\|/gu, '\\|').replace(/\s+/gu, ' ').trim();
}

function sanitizeParagraph(text) {
  const marker = String.raw`[([](?:E\s*)?\d+(?:\s*[,;-]\s*(?:E\s*)?\d+)*[)\]]`;
  const reportingVerb = String.raw`(?:states?|explains?|clarif(?:y|ies)|emphasizes?|outlines?|advises?|describes?|teaches?|highlights?|says?|notes?|presents?|supports?|indicates?|adds?|argues?|observes?|warns?|identifies?|recommends?|calls?)`;
  return String(text || '')
    .replace(new RegExp(`${marker}\\s+and\\s+${marker}(?=\\s+(?:both\\s+)?${reportingVerb})`, 'giu'), 'one passage and another passage')
    .replace(new RegExp(`${marker}(?=\\s+${reportingVerb})`, 'giu'), 'one passage')
    .replace(/(^|[.!?]\s+)one passage/gu, '$1One passage')
    .replace(/[([](?:E\s*)?\d+(?:\s*[,;-]\s*(?:E\s*)?\d+)*[)\]]/giu, '')
    .replace(/\s{2,}/gu, ' ')
    .replace(/\s+([,.;:!?])/gu, '$1').trim();
}

function validateDraft(draft, allowedIds) {
  const allowed = new Set(allowedIds);
  const paragraphs = (Array.isArray(draft?.paragraphs) ? draft.paragraphs : []).map((paragraph) => ({
    text: sanitizeParagraph(paragraph?.text),
    evidence_ids: [...new Set((paragraph?.evidence_ids || []).map(String).filter((id) => allowed.has(id)))],
  })).filter((paragraph) => paragraph.text && paragraph.evidence_ids.length);
  const claims = (Array.isArray(draft?.claims) ? draft.claims : []).map((claim) => ({
    text: String(claim?.text || '').trim(),
    evidence_ids: [...new Set((claim?.evidence_ids || []).map(String).filter((id) => allowed.has(id)))],
  })).filter((claim) => claim.text && claim.evidence_ids.length);
  return { ...draft, paragraphs, claims, answerable: Boolean(draft?.answerable && paragraphs.length) };
}

function unsupportedClaims(draft, verification) {
  const verdicts = new Map((verification?.claims || []).map((item) => [Number(item.claim_index), item]));
  const paragraphVerdicts = new Map((verification?.paragraphs || []).map((item) => [Number(item.paragraph_index), item]));
  const supported = (item, referenced) => item?.verdict === 'supported' &&
    (item.valid_evidence_ids || []).some((id) => referenced.includes(String(id)));
  return [
    ...draft.claims.map((claim, index) => ({ claim, index, type: 'claim', verification: verdicts.get(index) }))
      .filter((item) => !supported(item.verification, item.claim.evidence_ids)),
    ...(draft.paragraphs || []).map((paragraph, index) => ({ claim: paragraph, index, type: 'paragraph', verification: paragraphVerdicts.get(index) }))
      .filter((item) => !supported(item.verification, item.claim.evidence_ids)),
  ];
}

function pruneUnsupportedDraft(draft, verification) {
  const claimVerdicts = new Map((verification?.claims || []).map((item) => [Number(item.claim_index), item]));
  const paragraphVerdicts = new Map((verification?.paragraphs || []).map((item) => [Number(item.paragraph_index), item]));
  const keep = (item, verdict) => {
    if (verdict?.verdict !== 'supported') return null;
    const valid = [...new Set((verdict.valid_evidence_ids || []).map(String).filter((id) => item.evidence_ids.includes(id)))];
    return valid.length ? { ...item, evidence_ids: valid } : null;
  };
  const paragraphs = (draft.paragraphs || []).map((item, index) => keep(item, paragraphVerdicts.get(index))).filter(Boolean);
  const claims = (draft.claims || []).map((item, index) => keep(item, claimVerdicts.get(index))).filter(Boolean);
  return { ...draft, paragraphs, claims, answerable: paragraphs.length > 0 };
}

function citationIdentity(item) {
  return String(item?.key || `${item?.sourceId}:${item?.passageIndex}`);
}

function renderAnswer(draft, evidence, relevantEvidence = evidence) {
  const used = [];
  for (const paragraph of draft.paragraphs) {
    for (const evidenceId of paragraph.evidence_ids) if (!used.includes(evidenceId)) used.push(evidenceId);
  }
  const numbers = new Map(used.map((value, index) => [value, index + 1]));
  const answer = draft.paragraphs.map((paragraph) => {
    const citations = paragraph.evidence_ids.filter((id) => numbers.has(id)).map((id) => `[${numbers.get(id)}]`).join('');
    return `${paragraph.text} ${citations}`.trim();
  }).join('\n\n');
  const citedSources = used.map((evidenceId) => {
    const item = evidence.find((candidate) => candidate.evidenceId === evidenceId);
    if (!item) return null;
    return {
      ...item, key: item.key || `${item.sourceId}:${item.passageIndex}`, citationNumber: numbers.get(evidenceId), cited: true,
      locator: buildLocator(item.metadata),
    };
  }).filter(Boolean);
  const seen = new Set(citedSources.map(citationIdentity));
  const additionalSources = [];
  for (const item of relevantEvidence || []) {
    const identity = citationIdentity(item);
    if (!item || seen.has(identity)) continue;
    seen.add(identity);
    additionalSources.push({
      ...item,
      key: item.key || `${item.sourceId}:${item.passageIndex}`,
      citationNumber: citedSources.length + additionalSources.length + 1,
      cited: false,
      locator: buildLocator(item.metadata),
    });
  }
  const sources = [...citedSources, ...additionalSources];
  return { answer, sources };
}

module.exports = {
  ABSTENTION,
  topicLabelSchema,
  plannerSchema,
  adjudicationSchema,
  semanticShortlistSchema,
  draftSchema,
  verificationSchema,
  simpleDraftSchema,
  simpleVerificationSchema,
  paragraphSelectionSchema,
  extractiveVerificationSchema,
  candidateSelectionSchema,
  verificationSchemaFor,
  compact,
  answerStartIndex,
  answerContentStartIndex,
  compactAnswerBearingExcerpt,
  draftSamplingOptions,
  responseStyleInstruction,
  evidenceBudgetForContext,
  completeParagraphRange,
  validateExtractiveSelections,
  paragraphEvidenceFromBatch,
  buildBalancedParagraphPool,
  validateParagraphSelections,
  filterVerifiedExtractiveSelections,
  mergeExactEvidence,
  questionRequestsExamples,
  questionRequestsCitationBreadth,
  compoundQuestionFacets,
  packCompleteAnswerEvidence,
  packCompleteAnswerEvidenceBatches,
  completeAnswerPrompt,
  completeAnswerParagraphPrompt,
  buildLocator,
  renderExtractiveAnswer,
  embeddingText,
  sourceQuestionEmbeddingText,
  cosineSimilarity,
  rerankBySourceQuestion,
  chunkItems,
  mergeSemanticReviewResults,
  evidencePrompt,
  acceptedEvidence,
  shortlistedEvidence,
  mergeSemanticAnchors,
  shortlistHasCoreSupport,
  shortlistCoreSourceCount,
  adviceEvidence,
  expansionIds,
  tableCell,
  validateDraft,
  unsupportedClaims,
  pruneUnsupportedDraft,
  renderAnswer,
};
