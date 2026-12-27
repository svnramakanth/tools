const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ResearchEngine, fallbackObjective, normalizeObjective, validateDraft, unsupportedClaims, pruneUnsupportedDraft,
  acceptedEvidence, shortlistedEvidence, shortlistHasCoreSupport, shortlistCoreSourceCount, mergeSemanticAnchors, adviceEvidence, expansionIds, renderAnswer, simpleDraftSchema, verificationSchemaFor,
  draftSamplingOptions, responseStyleInstruction, evidenceBudgetForContext, answerStartIndex,
  compactAnswerBearingExcerpt, validateExtractiveSelections, validateParagraphSelections, paragraphEvidenceFromBatch, filterVerifiedExtractiveSelections, renderExtractiveAnswer,
  mergeExactEvidence, sourceQuestionEmbeddingText, rerankBySourceQuestion, questionRequestsExamples,
  packCompleteAnswerEvidence, packCompleteAnswerEvidenceBatches, completeAnswerPrompt, completeAnswerParagraphPrompt, chunkItems, mergeSemanticReviewResults,
  filterRelevantCandidates, pruneDistractorCandidates, finalizeStreamedCitations,
} = require('../src/research');
const ollama = require('../src/ollama');

test('fallback planning recognizes comparisons and preserves the complete question', () => {
  const objective = fallbackObjective('Compare teaching A versus teaching B');
  assert.equal(objective.intent, 'comparison');
  assert.equal(objective.probes[0].text, 'Compare teaching A versus teaching B');
});

test('temperature presets change drafting style without permitting unbounded sampling', () => {
  assert.deepEqual(draftSamplingOptions(0.1), { temperature: 0.1, top_p: 0.65, top_k: 20 });
  assert.deepEqual(draftSamplingOptions(0.7), { temperature: 0.7, top_p: 0.95, top_k: 20 });
  assert.equal(draftSamplingOptions(9).temperature, 0.3);
  assert.match(responseStyleInstruction(0.1), /verbatim, word-for-word/u);
  assert.match(responseStyleInstruction(0.7), /interpretive paraphrasing/u);
});

test('12K and 16K context admit progressively more evidence and verbatim answers', () => {
  assert.equal(evidenceBudgetForContext(8192).reviewed, 48);
  assert.equal(evidenceBudgetForContext(8192).completeAnswerBatches, 2);
  assert.equal(evidenceBudgetForContext(12288).candidates, 180);
  assert.equal(evidenceBudgetForContext(8192).selections, 12);
  assert.equal(evidenceBudgetForContext(12288).selections, 20);
  assert.equal(evidenceBudgetForContext(12288).reviewed, 96);
  assert.equal(evidenceBudgetForContext(16384).selections, 24);
  assert.equal(evidenceBudgetForContext(16384).completeAnswerBatches, 4);
});

test('verbatim mode removes a matched source question and preserves the exact indexed answer span', () => {
  const excerpt = '[A devotee asked: May I pray for success?]\nSwami Replied:- Love to God without aspiration for any fruit in return can come only through strong effort or Saadhanaa. Once aspiration for fruit exists, such love is not real and pure.';
  const evidence = [{ evidenceId: 'E1', sourceId: 'discourse:2296', sourceGroup: 'g1', passageIndex: 1,
    start: 200, end: 200 + excerpt.length, excerpt, title: 'How to love God without aspiring for fruit?', metadata: {} }];
  assert.ok(answerStartIndex(excerpt) > 0);
  const selected = validateExtractiveSelections({ answerable: true, selections: [{ evidence_id: 'E1', exact_quote: excerpt }] }, evidence, 8);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].excerpt, 'Love to God without aspiration for any fruit in return can come only through strong effort or Saadhanaa. Once aspiration for fruit exists, such love is not real and pure.');
  assert.equal(selected[0].start, 200 + excerpt.indexOf('Love to God'));
  assert.equal(excerpt.slice(selected[0].start - 200, selected[0].end - 200), selected[0].excerpt);
  const rendered = renderExtractiveAnswer(selected);
  assert.match(rendered.answer, /^Love to God/u);
  assert.match(rendered.answer, /pure\. \[1\]$/u);
  assert.doesNotMatch(rendered.answer, /^###/u);
  assert.doesNotMatch(rendered.answer, /A devotee asked/u);
  assert.equal(rendered.sources[0].adjudication.verbatim, true);
});

test('compact semantic previews start at the recorded answer instead of truncating it behind a long question', () => {
  const excerpt = `${'A long recorded question? '.repeat(30)}\nSwami Replied:- The answer-bearing doctrine begins here and remains visible.`;
  assert.match(compactAnswerBearingExcerpt(excerpt, 90), /^Swami Replied:- The answer-bearing doctrine/u);
});

test('verbatim mode rejects model paraphrases that are not exact corpus substrings', () => {
  const evidence = [{ evidenceId: 'E1', sourceId: 's1', passageIndex: 0, start: 0, end: 90,
    excerpt: 'Love to God without aspiration for any fruit in return is real and pure spiritual love.', title: 'Source', metadata: {} }];
  const selected = validateExtractiveSelections({ answerable: true, selections: [{
    evidence_id: 'E1', exact_quote: 'True devotion means asking God for nothing in return.',
  }] }, evidence, 8);
  assert.deepEqual(selected, []);
});

test('verbatim mode rejects a retrieved question when it contains no answer', () => {
  const excerpt = 'Ambition for a higher position is useful in worldly life. Does it apply in spiritual life also?';
  const evidence = [{ evidenceId: 'E1', sourceId: 's1', passageIndex: 0, start: 0, end: excerpt.length, excerpt, title: 'Question', metadata: {} }];
  assert.deepEqual(validateExtractiveSelections({ answerable: true, selections: [{ evidence_id: 'E1', exact_quote: excerpt }] }, evidence, 4), []);
});

test('verbatim mode rejects a bracketed source question even when it ends with a closing bracket', () => {
  const excerpt = '[A devotee asked: Is it necessary to ask God separately for this benefit?]';
  const evidence = [{ evidenceId: 'E1', sourceId: 's1', passageIndex: 0, start: 0, end: excerpt.length, excerpt, title: 'Question', metadata: {} }];
  assert.deepEqual(validateExtractiveSelections({ answerable: true, selections: [{ evidence_id: 'E1', exact_quote: excerpt }] }, evidence, 4), []);
});

test('verbatim mode rejects incomplete sentence fragments', () => {
  const excerpt = 'If the request is beneficial, the result may be granted,';
  const evidence = [{ evidenceId: 'E1', sourceId: 's1', passageIndex: 0, start: 0, end: excerpt.length, excerpt, title: 'Source', metadata: {} }];
  assert.deepEqual(validateExtractiveSelections({ answerable: true, selections: [{ evidence_id: 'E1', exact_quote: excerpt }] }, evidence, 4), []);
});

test('verbatim citations deduplicate adjacent chunks from the same source group', () => {
  const quote = 'One should follow this complete and directly relevant corpus sentence.';
  const evidence = [
    { evidenceId: 'E1', sourceId: 's:001', sourceGroup: 's', passageIndex: 0, start: 0, end: quote.length, excerpt: quote, title: 'Source', metadata: {} },
    { evidenceId: 'E2', sourceId: 's:002', sourceGroup: 's', passageIndex: 0, start: 0, end: quote.length, excerpt: quote, title: 'Source', metadata: {} },
  ];
  const selected = validateExtractiveSelections({ answerable: true, selections: evidence.map((item) => ({ evidence_id: item.evidenceId, exact_quote: quote })) }, evidence, 4);
  assert.equal(selected.length, 1);
});

test('exact evidence merging keeps distinct relevant paragraphs from one answer and removes only exact duplicates', () => {
  const base = { sourceId: 's1', sourceGroup: 'g1', evidenceId: 'E1' };
  const merged = mergeExactEvidence(
    [{ ...base, excerpt: 'The example began and the result was requested.' }],
    [{ ...base, excerpt: 'A separate relevant paragraph from the same complete answer.' },
      { ...base, excerpt: 'The example began and the result was requested.' },
      { sourceId: 's2', sourceGroup: 'g2', evidenceId: 'E2', excerpt: 'A separate governing principle.' }],
    4,
  );
  assert.deepEqual(merged.map((item) => item.sourceId), ['s1', 's1', 's2']);
  assert.equal(merged[1].excerpt, 'A separate relevant paragraph from the same complete answer.');
});

test('a selected sentence expands to its complete original answer paragraph', () => {
  const paragraph = 'Love to God without aspiration for any fruit in return can come only through strong effort. Once aspiration for fruit exists, such love is not real and pure. If such pure love exists, God Himself will help you with utmost sincerity.';
  const evidence = [{ evidenceId: 'A1', sourceId: 's1', sourceGroup: 'g1', start: 40, end: 40 + paragraph.length,
    excerpt: paragraph, answerBoundary: 'explicit_reply', title: 'Question', metadata: {} }];
  const selected = validateExtractiveSelections({ answerable: true, selections: [{ evidence_id: 'A1', exact_quote: 'God Himself will help you with utmost sincerity.' }] }, evidence, 4);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].excerpt, paragraph);
  assert.equal(selected[0].start, 40);
});

test('multiple non-contiguous paragraphs from one complete answer remain independently citable', () => {
  const excerpt = 'First complete governing paragraph directly answers the user question.\n\nSecond complete and independently relevant paragraph explains another necessary condition.';
  const evidence = [{ evidenceId: 'A1', sourceId: 's1', sourceGroup: 'g1', start: 0, end: excerpt.length,
    excerpt, answerBoundary: 'explicit_reply', title: 'Question', metadata: {} }];
  const selected = validateExtractiveSelections({ answerable: true, selections: [
    { evidence_id: 'A1', exact_quote: 'First complete governing paragraph directly answers the user question.' },
    { evidence_id: 'A1', exact_quote: 'Second complete and independently relevant paragraph explains another necessary condition.' },
  ] }, evidence, 4);
  assert.deepEqual(selected.map((item) => item.excerpt), [
    'First complete governing paragraph directly answers the user question.',
    'Second complete and independently relevant paragraph explains another necessary condition.',
  ]);
  assert.notEqual(selected[0].evidenceId, selected[1].evidenceId);
});

test('server paragraph IDs preserve exact complete-answer text and offsets without model quotation JSON', () => {
  const excerpt = 'First full answer paragraph gives the governing rule with necessary detail.\n\nSecond full answer paragraph adds a distinct and useful qualification.';
  const segment = { evidenceId: 'A1_1', sourceId: 's1', sourceGroup: 'g1', passageIndex: 0, start: 50, end: 50 + excerpt.length,
    excerpt, answerBoundary: 'explicit_reply', title: 'Recorded question?', metadata: {} };
  const paragraphs = paragraphEvidenceFromBatch([segment]);
  assert.deepEqual(paragraphs.map((item) => item.excerpt), [
    'First full answer paragraph gives the governing rule with necessary detail.',
    'Second full answer paragraph adds a distinct and useful qualification.',
  ]);
  assert.equal(paragraphs[1].start, 50 + excerpt.indexOf('Second'));
  const selected = validateParagraphSelections({ answerable: true, selections: [{ evidence_id: 'P2' }, { evidence_id: 'P1' }] }, paragraphs, 4);
  assert.deepEqual(selected.map((item) => item.excerpt), [paragraphs[1].excerpt, paragraphs[0].excerpt]);
  assert.match(completeAnswerParagraphPrompt(paragraphs), /exact_paragraph P1/u);
  assert.doesNotMatch(JSON.stringify({ selections: [{ evidence_id: 'P1' }] }), /governing rule/u);
});

test('complete-answer packing excludes unsolicited experience narratives but allows them when requested', () => {
  const doctrine = { sourceGroup: 'doctrine', answerBoundary: 'explicit_reply', segments: [{ sourceId: 'd1', sourceGroup: 'doctrine', excerpt: 'A complete doctrinal answer.', adjudication: { support_type: 'governing_principle' } }] };
  const secondDoctrine = { sourceGroup: 'doctrine-two', answerBoundary: 'explicit_reply', segments: [{ sourceId: 'd2', sourceGroup: 'doctrine-two', excerpt: 'A second complete doctrinal answer.', adjudication: { support_type: 'direct_answer' } }] };
  const experience = { sourceGroup: 'experience', answerBoundary: 'document', segments: [{ sourceId: 'x1', sourceGroup: 'experience', excerpt: 'A personal promotion experience.', adjudication: { support_type: 'relevant_example' } }] };
  const misclassifiedNarrative = { ...experience, sourceGroup: 'misclassified', segments: [{ ...experience.segments[0], sourceGroup: 'misclassified', adjudication: { support_type: 'direct_answer' } }] };
  const direct = packCompleteAnswerEvidence([experience, misclassifiedNarrative, doctrine, secondDoctrine], { standalone_question: 'May I ask for this benefit?' }, 12288);
  assert.deepEqual(new Set(direct.map((item) => item.sourceGroup)), new Set(['doctrine', 'doctrine-two']));
  const requested = packCompleteAnswerEvidence([experience, doctrine], { standalone_question: 'Give me an example or experience.' }, 12288);
  assert.deepEqual(new Set(requested.map((item) => item.sourceGroup)), new Set(['doctrine', 'experience']));
  assert.equal(questionRequestsExamples('Can you explain the principle?'), false);
  assert.equal(questionRequestsExamples('Give me an example'), true);
  assert.match(completeAnswerPrompt(direct), /COMPLETE ANSWER/u);
});

test('complete-answer packing reads several bounded batches without splitting a source answer', () => {
  const largeText = (label) => `${label} ${'complete doctrinal answer sentence. '.repeat(500)}`;
  const units = Array.from({ length: 4 }, (_, index) => ({
    sourceGroup: `group-${index + 1}`, answerBoundary: 'explicit_reply',
    segments: [{ sourceId: `s${index + 1}`, sourceGroup: `group-${index + 1}`, excerpt: largeText(`Doctrine ${index + 1}.`),
      adjudication: { support_type: 'governing_principle' }, retrievalRank: index + 1 }],
  }));
  const batches = packCompleteAnswerEvidenceBatches(units, { standalone_question: 'What is the principle?' }, 8192, 3);
  assert.equal(batches.length, 3);
  assert.deepEqual(batches.map((batch) => new Set(batch.map((item) => item.sourceGroup)).size), [1, 1, 1]);
  assert.deepEqual(batches.map((batch) => batch[0].evidenceId), ['A1_1', 'A2_1', 'A3_1']);
});

test('protected top semantic anchors are read before lower-confidence shortlist roles', () => {
  const units = [
    { sourceGroup: 'shortlisted', answerBoundary: 'explicit_reply', segments: [{ sourceId: 's1', sourceGroup: 'shortlisted', excerpt: 'A sufficiently long shortlisted answer paragraph.', retrievalRank: 20, adjudication: { support_type: 'direct_answer' } }] },
    { sourceGroup: 'anchor', answerBoundary: 'explicit_reply', segments: [{ sourceId: 's2', sourceGroup: 'anchor', excerpt: 'A sufficiently long protected semantic answer paragraph.', retrievalRank: 4, protectedSemanticAnchor: true, adjudication: { support_type: 'semantic_question_anchor' } }] },
  ];
  const packed = packCompleteAnswerEvidence(units, { standalone_question: 'May I ask for this?' }, 8192);
  assert.equal(packed[0].sourceGroup, 'anchor');
});

test('exact answer relevance is decided by a semantic verification contract, not keyword rules', () => {
  const spiritual = 'If you want to rise to higher spiritual levels, you need not pray to God for that.';
  const career = '[A devotee asked about an interview and success.]\nSwami Replied:- Love to God without aspiration for any fruit in return is real and pure. God Himself will help you with utmost sincerity.';
  const evidence = [
    { evidenceId: 'E1', sourceId: 's1', passageIndex: 0, start: 0, end: spiritual.length, excerpt: spiritual, title: 'Efforts to reach higher spiritual levels', metadata: {}, retrievalRank: 1 },
    { evidenceId: 'E2', sourceId: 's2', passageIndex: 1, start: 100, end: 100 + career.length, excerpt: career, title: 'How to let go of success after a job interview and love God without aspiring for fruit?', metadata: {}, retrievalRank: 15 },
  ];
  const extracted = validateExtractiveSelections({ answerable: true, selections: [
    { evidence_id: 'E1', exact_quote: spiritual }, { evidence_id: 'E2', exact_quote: career },
  ] }, evidence, 6, 'I want a promotion in my job. Can I ask God for a boon?');
  const selected = filterVerifiedExtractiveSelections({ judgments: [
    { evidence_id: extracted[0].evidenceId, support_type: 'irrelevant', reason: 'Different kind of advancement.' },
    { evidence_id: extracted[1].evidenceId, support_type: 'direct_answer', reason: 'Answers the requested relationship.' },
  ] }, extracted, 6);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].sourceId, 's2');
  assert.match(selected[0].excerpt, /^Love to God without aspiration/u);
  assert.equal(selected[0].answerVerification.support_type, 'direct_answer');
});

test('semantic exact-answer verification rejects merely topical citations', () => {
  const question = 'I want promotion in my job can I ask God for boon?';
  const rows = [
    ['E1', 'How to let go of success and love God without aspiring for practical fruit?', 'Swami Replied:- Love to God without aspiration for any fruit in return can come only through strong effort. Once the aspiration for fruit exists, such love is not real and pure.'],
    ['E2', 'DATTA JAYANTI MESSAGE - II', 'God will certainly do miracles if He has a hope about you that the miracles will help you in the spiritual path.'],
    ['E3', 'Divine Experiences', 'I gave up all aspiration for my promotion and dedicated myself to my worldly duty and divine service. Quite surprisingly, I got the promotion, without any complication.'],
    ['E4', 'Satsanga in Mumbai-1', 'When you develop talent in your profession due to long experience, you can enter Yoga while simultaneously doing your professional work.'],
    ['E5', 'Human being and God', 'The right and complete divine spiritual knowledge given by God alone can bring you the success.'],
    ['E6', 'Divine service', 'Some devotees develop skills and arrange their work so that it proceeds automatically with minimal intervention.'],
  ];
  const evidence = rows.map(([evidenceId, title, excerpt], index) => ({
    evidenceId, sourceId: `s${index + 1}`, passageIndex: 0, start: 0, end: excerpt.length,
    excerpt, title, metadata: {}, retrievalRank: index + 1,
  }));
  const extracted = validateExtractiveSelections({ answerable: true, selections: evidence.map((item) => ({
    evidence_id: item.evidenceId, exact_quote: item.excerpt,
  })) }, evidence, 6, question);
  const selected = filterVerifiedExtractiveSelections({ judgments: extracted.map((item) => ({
    evidence_id: item.evidenceId,
    support_type: ['E1', 'E3'].includes(item.originEvidenceId) ? (item.originEvidenceId === 'E1' ? 'governing_principle' : 'relevant_example') : 'irrelevant',
    reason: 'Independent semantic verdict.',
  })) }, extracted, 6);
  assert.deepEqual(selected.map((item) => item.originEvidenceId), ['E1']);
  assert.doesNotMatch(renderExtractiveAnswer(selected).answer, /talent|spiritual knowledge|automatically/iu);
});

test('verified distinct answer types remain available for a developed corpus answer', () => {
  const evidence = [
    { evidenceId: 'Q1', sourceGroup: 'g1', retrievalRank: 1 }, { evidenceId: 'Q2', sourceGroup: 'g2', retrievalRank: 2 }, { evidenceId: 'Q3', sourceGroup: 'g3', retrievalRank: 3 },
  ];
  const selected = filterVerifiedExtractiveSelections({ judgments: [
    { evidence_id: 'Q1', support_type: 'governing_principle', reason: 'Explains the general doctrine.' },
    { evidence_id: 'Q2', support_type: 'qualification', reason: 'Preserves the necessary condition.' },
    { evidence_id: 'Q3', support_type: 'direct_answer', reason: 'Repeats the conclusion through an analogy.' },
  ] }, evidence, 6);
  assert.deepEqual(selected.map((item) => item.evidenceId), ['Q3', 'Q1', 'Q2']);
});

test('final exact answers keep every verified paragraph even when several come from one source group', () => {
  const evidence = [
    { evidenceId: 'Q1', sourceGroup: 'same', retrievalRank: 1 }, { evidenceId: 'Q2', sourceGroup: 'same', retrievalRank: 2 },
    { evidenceId: 'Q3', sourceGroup: 'same', retrievalRank: 3 }, { evidenceId: 'Q4', sourceGroup: 'different', retrievalRank: 4 },
  ];
  const judgments = evidence.map((item) => ({ evidence_id: item.evidenceId, support_type: 'governing_principle', reason: 'Useful doctrine.' }));
  assert.deepEqual(filterVerifiedExtractiveSelections({ judgments }, evidence, 8).map((item) => item.evidenceId), ['Q1', 'Q2', 'Q3', 'Q4']);
});

test('rendered answers expose additional relevant evidence even when the prose did not cite it', () => {
  const evidence = [
    { evidenceId: 'E1', key: 's1:0', sourceId: 's1', passageIndex: 0, start: 0, end: 20, excerpt: 'Primary evidence text.', metadata: {} },
    { evidenceId: 'E2', key: 's2:0', sourceId: 's2', passageIndex: 0, start: 0, end: 23, excerpt: 'Additional relevant text.', metadata: {} },
  ];
  const rendered = renderAnswer({ paragraphs: [{ text: 'Supported answer.', evidence_ids: ['E1'] }] }, evidence, evidence);
  assert.equal(rendered.answer, 'Supported answer. [1]');
  assert.equal(rendered.sources.length, 2);
  assert.deepEqual(rendered.sources.map((source) => source.cited), [true, false]);
  assert.deepEqual(rendered.sources.map((source) => source.citationNumber), [1, 2]);
});

test('objective normalization limits probes and falls back when the model returns none', () => {
  const fallback = normalizeObjective({ probes: [] }, 'What is truth?', {});
  assert.equal(fallback.probes.length, 1);
  const normalized = normalizeObjective({ probes: Array.from({ length: 8 }, (_, index) => ({ text: `q${index}`, purpose: 'primary' })) }, 'q', {});
  assert.equal(normalized.probes.length, 2);
  assert.equal(normalized.probes[0].text, 'q');
  const advice = normalizeObjective({ intent: 'advice', probes: Array.from({ length: 8 }, (_, index) => ({ text: `a${index}`, purpose: 'relationship' })) }, 'May I ask for this?', {});
  assert.equal(advice.probes.length, 4);
});

test('compound direct questions search every requested facet independently', () => {
  const question = 'What is Ganesh Chaturthi? Is it a good practice to immerse the Ganesh idol after worship?';
  const objective = fallbackObjective(question);
  assert.equal(objective.intent, 'direct');
  assert.deepEqual(objective.facets, [
    'What is Ganesh Chaturthi?',
    'Is it a good practice to immerse the Ganesh idol after worship?',
  ]);
  assert.deepEqual(objective.probes.map((probe) => probe.text), [question, ...objective.facets]);
});

test('requests for other relevant citations retain a broad four-probe allowance', () => {
  const objective = normalizeObjective({
    standalone_question: 'What is Ganesh Chaturthi and should its idol be immersed?',
    intent: 'direct',
    facets: ['Meaning of Ganesh Chaturthi', 'Practice of idol immersion'],
    probes: [
      { text: 'Ganapati meaning and symbolism', purpose: 'primary' },
      { text: 'Ganesh idol immersion Udvaasana Visarjanam', purpose: 'relationship' },
      { text: 'Other teachings about permanent Ganesh worship', purpose: 'relationship' },
    ],
  }, 'Show all other relevant citations and sources.', {});
  assert.equal(objective.source_breadth_requested, true);
  assert.equal(objective.probes.length, 4);
});

test('direct advice planning always searches the actual user question first', () => {
  const fallback = fallbackObjective('What is the best way to reach God?');
  assert.equal(fallback.intent, 'advice');
  const objective = normalizeObjective({
    intent: 'direct', standalone_question: 'What is the best way to reach God?',
    probes: [{ text: 'How do major world religions describe God?', purpose: 'comparison_side' }],
  }, 'What is the best way to reach God?', {});
  assert.equal(objective.intent, 'advice');
  assert.deepEqual(objective.probes.map((probe) => probe.text), [
    'What is the best way to reach God?', 'How do major world religions describe God?',
  ]);
});

test('permission-seeking practical questions preserve clean unpolluted probes', () => {
  const objective = fallbackObjective('I want promotion in my job can I ask God for boon?');
  assert.equal(objective.intent, 'advice');
  assert.equal(objective.probes.length, 1);
  assert.equal(objective.probes[0].text, 'I want promotion in my job can I ask God for boon?');
});

test('expanded retrieval forwards the larger per-channel corpus budget', async () => {
  const originalEmbed = ollama.embed;
  const seen = [];
  ollama.embed = async () => ({ embeddings: [[0.5]], metrics: {} });
  try {
    const engine = new ResearchEngine({ corpus: {
      searchProbe: async (_vector, _query, options) => { seen.push(options); return []; },
      fuseProbeResults: () => [],
    } });
    await engine.retrieve([{ text: 'path to God', purpose: 'primary' }], {
      embeddingDimension: 1, embeddingFormatVersion: 'embeddinggemma-asymmetric-v3',
    }, { ollamaBaseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma' }, undefined,
    { channelLimit: 60, resultLimit: 80 });
    assert.equal(seen[0].channelLimit, 60);
    assert.equal(seen[0].resultLimit, 80);
  } finally { ollama.embed = originalEmbed; }
});

test('a timed-out broad probe retries read-only retrieval at a smaller proven budget', async () => {
  const originalEmbed = ollama.embed;
  const seen = [];
  ollama.embed = async () => ({ embeddings: [[0.5]], metrics: {} });
  try {
    const engine = new ResearchEngine({ corpus: {
      searchProbe: async (_vector, _query, options) => {
        seen.push(options);
        if (seen.length === 1) throw new Error('canceling statement due to statement timeout');
        return [];
      },
      fuseProbeResults: () => [],
    } });
    const result = await engine.retrieve([{ text: 'question', purpose: 'primary' }], {
      embeddingDimension: 1, embeddingFormatVersion: 'embeddinggemma-asymmetric-v3',
    }, { ollamaBaseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma' }, undefined,
    { channelLimit: 100, resultLimit: 200, fuseLimit: 260 });
    assert.equal(result.degradedProbes, 1);
    assert.equal(seen[1].channelLimit, 60);
    assert.equal(seen[1].resultLimit, 90);
  } finally { ollama.embed = originalEmbed; }
});

test('source-question reranking uses EmbeddingGemma document format and semantic similarity', () => {
  assert.equal(sourceQuestionEmbeddingText('How should I pray?', 'embeddinggemma-asymmetric-v3'),
    'title: How should I pray? | text: How should I pray?');
  const reranked = rerankBySourceQuestion(
    [{ sourceId: 'passage-first' }, { sourceId: 'question-match' }],
    [1, 0],
    [[0, 1], [1, 0]],
  );
  assert.equal(reranked[0].sourceId, 'question-match');
  assert.equal(reranked[0].scores.questionSimilarity, 1);
});

test('source-question reranking preserves matches for separate compound-question facets', () => {
  const reranked = rerankBySourceQuestion(
    [{ sourceId: 'immersion' }, { sourceId: 'festival-definition' }, { sourceId: 'unrelated' }],
    [[1, 0, 0], [0, 1, 0]],
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  );
  assert.deepEqual(new Set(reranked.slice(0, 2).map((item) => item.sourceId)), new Set(['immersion', 'festival-definition']));
  assert.equal(reranked[0].scores.questionSimilarity, 1);
  assert.equal(reranked[1].scores.questionSimilarity, 1);
});

test('semantic adjudication requires the requested relationship even for broad advice', () => {
  const candidates = [{ evidenceId: 'E1', retrievalRank: 1 }, { evidenceId: 'E2', retrievalRank: 2 }];
  const adjudication = { judgments: [
    { evidence_id: 'E1', directly_answers: true, relationship_matches: false, relevance: 3, stance: 'supports', ambiguous: false },
    { evidence_id: 'E2', directly_answers: false, relationship_matches: false, relevance: 2, stance: 'qualifies', ambiguous: false },
  ] };
  assert.deepEqual(acceptedEvidence(candidates, adjudication, { intent: 'advice' }).map((item) => item.evidenceId), []);
  assert.deepEqual(acceptedEvidence(candidates, adjudication, { intent: 'comparison' }), []);
});

test('semantic shortlisting keeps only model-selected answer-bearing evidence and preserves its support role', () => {
  const candidates = [
    { evidenceId: 'E1', sourceId: 'answer', retrievalRank: 4 },
    { evidenceId: 'E2', sourceId: 'keyword-match', retrievalRank: 1 },
    { evidenceId: 'E3', sourceId: 'example', retrievalRank: 5 },
  ];
  const selected = shortlistedEvidence(candidates, { selections: [
    { evidence_id: 'E3', support_type: 'relevant_example', relevance: 3, reason: 'Directly applicable example.' },
    { evidence_id: 'E1', support_type: 'direct_answer', relevance: 3, reason: 'Answers the requested proposition.' },
  ] }, 12);
  assert.deepEqual(selected.map((item) => item.sourceId), ['answer', 'example']);
  assert.equal(selected[0].adjudication.support_type, 'direct_answer');
});

test('strong direct or governing evidence suppresses unnecessary semantic follow-up searches', () => {
  assert.equal(shortlistHasCoreSupport({ selections: [{ support_type: 'governing_principle', relevance: 3 }] }), true);
  assert.equal(shortlistHasCoreSupport({ selections: [{ support_type: 'relevant_example', relevance: 3 }] }), false);
  assert.equal(shortlistHasCoreSupport({ selections: [{ support_type: 'direct_answer', relevance: 2 }] }), false);
});

test('follow-up suppression requires broad support from four distinct source groups', () => {
  const candidates = Array.from({ length: 4 }, (_, index) => ({ evidenceId: `E${index + 1}`, sourceGroup: `g${index + 1}` }));
  const selections = candidates.map((item) => ({ evidence_id: item.evidenceId, support_type: 'governing_principle', relevance: 3 }));
  assert.equal(shortlistCoreSourceCount({ selections: selections.slice(0, 3) }, candidates), 3);
  assert.equal(shortlistCoreSourceCount({ selections }, candidates), 4);
});

test('candidate review batching preserves every candidate exactly once', () => {
  const values = Array.from({ length: 70 }, (_, index) => `E${index + 1}`);
  const batches = chunkItems(values, 32);
  assert.deepEqual(batches.map((batch) => batch.length), [32, 32, 6]);
  assert.deepEqual(batches.flat(), values);
});

test('targeted follow-up review is merged without repeating initial semantic judgments', () => {
  const initial = { value: { selections: [{ evidence_id: 'E1' }], expand_ids: ['E1'] }, metrics: { batchCount: 3, batches: [{}, {}, {}] } };
  const followup = { value: { selections: [{ evidence_id: 'F1' }], expand_ids: ['F1'] }, metrics: { batchCount: 1, batches: [{}] } };
  const merged = mergeSemanticReviewResults(initial, followup, true);
  assert.deepEqual(merged.value.selections.map((item) => item.evidence_id), ['E1', 'F1']);
  assert.deepEqual(merged.value.expand_ids, ['E1', 'F1']);
  assert.equal(merged.metrics.batchCount, 4);
});

test('top semantic question anchors remain available for exact-answer verification despite shortlist variance', () => {
  const selected = [{ sourceId: 'selected', sourceGroup: 'selected', adjudication: { support_type: 'direct_answer' } }];
  const anchors = [{ sourceId: 'anchor', sourceGroup: 'anchor' }, { sourceId: 'selected:chunk', sourceGroup: 'selected' }];
  const merged = mergeSemanticAnchors(selected, anchors, 4);
  assert.deepEqual(merged.map((item) => item.sourceGroup), ['selected', 'anchor']);
  assert.equal(merged[0].adjudication.support_type, 'direct_answer');
  assert.equal(merged[1].adjudication.support_type, 'semantic_question_anchor');
  assert.equal(merged[1].protectedSemanticAnchor, true);
});

test('standalone practical questions preserve clean unpolluted heuristic probe without a Qwen planning call', async () => {
  const originalChatJson = ollama.chatJson;
  let calls = 0;
  ollama.chatJson = async () => { calls += 1; return { value: {
    standalone_question: 'broader model rewrite', intent: 'advice', language: 'English', entities: ['promotion'], facets: ['underlying spiritual principle'],
    probes: [{ text: 'devotion and desired outcomes', purpose: 'relationship' }], memory: { topic: 'promotion', entities: [], unresolved: [], preferences: [] },
  }, metrics: {} }; };
  try {
    const engine = new ResearchEngine({ corpus: {} });
    const question = 'I want promotion in my job can I ask God for boon?';
    const planned = await engine.plan(question, { messages: [], memory: {} }, { contextTokens: 12288 }, undefined);
    assert.equal(calls, 0);
    assert.equal(planned.objective.standalone_question, question);
    assert.equal(planned.objective.probes[0].text, question);
    assert.equal(planned.objective.probes.length, 1);
  } finally { ollama.chatJson = originalChatJson; }
});

test('broad advice fast path excludes question-only fragments', () => {
  const evidence = adviceEvidence([
    { evidenceId: 'E1', excerpt: 'Is spiritual knowledge the only way?' },
    { evidenceId: 'E2', excerpt: 'The path begins with true spiritual knowledge, develops devotion, and becomes practical through selfless service and sacrifice to God.' },
  ]);
  assert.deepEqual(evidence.map((item) => item.evidenceId), ['E2']);
});

test('broad advice considers a larger source-diverse evidence set', () => {
  const candidates = Array.from({ length: 14 }, (_, index) => ({
    evidenceId: `E${index + 1}`,
    sourceId: `source-${index + 1}`,
    sourceGroup: index < 4 ? 'same-book' : `book-${index}`,
    excerpt: `This passage ${index + 1} gives a complete supported spiritual teaching with enough detail to contribute to a careful synthesis.`,
  }));
  const evidence = adviceEvidence(candidates);
  assert.equal(evidence.length, 12);
  assert.equal(evidence.filter((item) => item.sourceGroup === 'same-book').length, 2);
  assert.ok(new Set(evidence.map((item) => item.sourceGroup)).size >= 11);
});

test('context expansion selects distinct sources instead of duplicate passages', () => {
  assert.deepEqual(expansionIds([
    { evidenceId: 'E1', sourceGroup: 'book-a' },
    { evidenceId: 'E2', sourceGroup: 'book-a' },
    { evidenceId: 'E3', sourceGroup: 'book-b' },
    { evidenceId: 'E4', sourceId: 'single-c' },
  ]), ['E1', 'E3', 'E4']);
});

test('question-like discoveries are expanded before semantic judgment so their recorded answers are visible', async () => {
  const calls = [];
  const engine = new ResearchEngine({ corpus: {
    expandEvidence: async (item) => { calls.push(item.evidenceId); return [{ ...item, excerpt: `${item.excerpt}\nSwami Replied:- This complete answer is now visible.` }]; },
  } });
  const items = [
    { evidenceId: 'E1', sourceId: 's1', title: 'How does this work?', excerpt: 'How does this work?' },
    { evidenceId: 'E2', sourceId: 's2', title: 'Statement', excerpt: 'This is already a complete answer.' },
  ];
  const expanded = await engine.expandQuestionAnswerDiscoveries(items);
  assert.deepEqual(calls, ['E1']);
  assert.match(expanded[0].excerpt, /complete answer/u);
  assert.equal(expanded[1].excerpt, items[1].excerpt);
});

test('draft validation rejects invented evidence IDs and model-authored citation markers', () => {
  const draft = validateDraft({
    answerable: true,
    paragraphs: [{ text: 'Supported statement [E1].', evidence_ids: ['E1', 'E99'] }],
    claims: [{ text: 'Supported statement.', evidence_ids: ['E1', 'E99'] }],
  }, ['E1']);
  assert.equal(draft.answerable, true);
  assert.equal(draft.paragraphs[0].text, 'Supported statement.');
  assert.deepEqual(draft.paragraphs[0].evidence_ids, ['E1']);
  const parenthetical = validateDraft({
    answerable: true,
    paragraphs: [{ text: 'Another supported statement (E1).', evidence_ids: ['E1'] }],
    claims: [{ text: 'Another supported statement.', evidence_ids: ['E1'] }],
  }, ['E1']);
  assert.equal(parenthetical.paragraphs[0].text, 'Another supported statement.');
  const attributed = validateDraft({
    answerable: true,
    paragraphs: [{ text: 'For instance, [E1] and [E2] both clarify the path. [E3] outlines the next step.', evidence_ids: ['E1', 'E2', 'E3'] }],
    claims: [],
  }, ['E1', 'E2', 'E3']);
  assert.equal(attributed.paragraphs[0].text, 'For instance, one passage and another passage both clarify the path. One passage outlines the next step.');
});

test('simple draft schema verifies paragraphs directly without duplicating atomic claims', () => {
  assert.equal(simpleDraftSchema.properties.claims.maxItems, 0);
  assert.equal(simpleDraftSchema.properties.paragraphs.maxItems, 4);
  const draft = validateDraft({
    answerable: true,
    paragraphs: [{ text: 'A bounded supported answer.', evidence_ids: ['E1'] }],
    claims: [],
  }, ['E1']);
  assert.equal(draft.answerable, true);
  const verification = verificationSchemaFor(draft, true);
  assert.equal(verification.properties.claims.maxItems, 0);
  assert.equal(verification.properties.paragraphs.minItems, 1);
  assert.equal(verification.properties.paragraphs.maxItems, 1);
  assert.deepEqual(verification.properties.paragraphs.items.required, ['paragraph_index', 'verdict', 'valid_evidence_ids']);
});

test('unsupported claim detection requires an explicit supported verdict', () => {
  const draft = { claims: [{ text: 'one', evidence_ids: ['E1'] }, { text: 'two', evidence_ids: ['E2'] }] };
  const unsupported = unsupportedClaims(draft, { claims: [
    { claim_index: 0, verdict: 'supported', valid_evidence_ids: ['E1'] },
    { claim_index: 1, verdict: 'insufficient', valid_evidence_ids: [] },
  ] });
  assert.deepEqual(unsupported.map((item) => item.index), [1]);
});

test('verification cannot substitute an invented or unreferenced evidence ID', () => {
  const draft = {
    claims: [{ text: 'claim', evidence_ids: ['E1'] }],
    paragraphs: [{ text: 'paragraph', evidence_ids: ['E1'] }],
  };
  const unsupported = unsupportedClaims(draft, {
    claims: [{ claim_index: 0, verdict: 'supported', valid_evidence_ids: ['E99'] }],
    paragraphs: [{ paragraph_index: 0, verdict: 'supported', valid_evidence_ids: ['E99'] }],
  });
  assert.deepEqual(unsupported.map((item) => item.type), ['claim', 'paragraph']);
});

test('verification salvage retains supported paragraphs instead of discarding the whole answer', () => {
  const draft = {
    answerable: true,
    paragraphs: [{ text: 'Supported.', evidence_ids: ['E1'] }, { text: 'Too broad.', evidence_ids: ['E2'] }],
    claims: [{ text: 'Supported.', evidence_ids: ['E1'] }, { text: 'Too broad.', evidence_ids: ['E2'] }],
  };
  const pruned = pruneUnsupportedDraft(draft, {
    paragraphs: [
      { paragraph_index: 0, verdict: 'supported', valid_evidence_ids: ['E1'] },
      { paragraph_index: 1, verdict: 'insufficient', valid_evidence_ids: [] },
    ],
    claims: [
      { claim_index: 0, verdict: 'supported', valid_evidence_ids: ['E1'] },
      { claim_index: 1, verdict: 'insufficient', valid_evidence_ids: [] },
    ],
  });
  assert.equal(pruned.answerable, true);
  assert.deepEqual(pruned.paragraphs.map((item) => item.text), ['Supported.']);
});

test('citation rendering is deterministic and creates future-compatible locators', () => {
  const draft = { paragraphs: [{ text: 'First.', evidence_ids: ['E2'] }, { text: 'Second.', evidence_ids: ['E1', 'E2'] }] };
  const evidence = [
    { evidenceId: 'E1', sourceId: 's1', passageIndex: 0, start: 0, end: 5, excerpt: 'one', metadata: { book: 'Book', page: 7 } },
    { evidenceId: 'E2', sourceId: 's2', passageIndex: 1, start: 6, end: 10, excerpt: 'two', metadata: {} },
  ];
  const rendered = renderAnswer(draft, evidence);
  assert.equal(rendered.answer, 'First. [1]\n\nSecond. [2][1]');
  assert.equal(rendered.sources[0].sourceId, 's2');
  assert.deepEqual(rendered.sources[1].locator, { book: 'Book', page: 7 });
});


test('conversational citation finalizer renumbers valid citations and strips hallucinated brackets', () => {
  const { finalizeStreamedCitations } = require('../src/research');
  const evidence = [
    { sourceId: 's1', passageIndex: 0, title: 'Doc 1', excerpt: 'A', metadata: {} },
    { sourceId: 's2', passageIndex: 1, title: 'Doc 2', excerpt: 'B', metadata: {} },
    { sourceId: 's3', passageIndex: 0, title: 'Doc 3', excerpt: 'C', metadata: {} },
  ];
  const out = finalizeStreamedCitations('Swami explains X [3] and Y [99] alongside Z [1].', evidence);
  assert.equal(out.answer, 'Swami explains X [1] and Y alongside Z [2].');
  assert.deepEqual(out.sources.map((s) => [s.sourceId, s.citationNumber, s.cited]), [
    ['s3', 1, true],
    ['s1', 2, true],
    ['s2', 3, false],
  ]);
});

test('conversational history and prior evidence carry over across multi-turn prompts', () => {
  const { isMetaConversationTurn, buildHistoryMessages, mergeConversationEvidence, buildConversationalMessages } = require('../src/research');
  const context = {
    messages: [
      { role: 'user', content: 'What is Pravritti?' },
      { role: 'assistant', content: 'Pravritti is righteous worldly life [1].' },
    ],
    priorEvidence: [
      { sourceId: 'discourse:1', passageIndex: 0, start: 0, end: 18, excerpt: 'Righteous conduct.', title: 'Pravritti', metadata: {} },
    ],
  };
  assert.equal(isMetaConversationTurn('Summarize what you just explained in bullet points', context), true);
  assert.equal(isMetaConversationTurn('What did Shankara say about Advaita?', context), false);
  assert.equal(buildHistoryMessages(context, 4000).length, 2);
  const merged = mergeConversationEvidence([], context.priorEvidence, 3, 6);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].fromPriorTurn, true);
  const prompt = buildConversationalMessages({ question: 'Explain point 1', context, evidence: merged });
  assert.equal(prompt.length, 4);
  assert.match(prompt[0].content, /Datta Swami GPT/);
  assert.equal(prompt[1].content, 'What is Pravritti?');
  assert.match(prompt[3].content, /Righteous conduct/);
});

test('ResearchEngine streams grounded conversational turns against answer-unit-v7 bge-m3 contracts', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen3:4b', digest: 'qwen-digest', size: 2500 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.1, 0.2, 0.3]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/api/chat')) {
      return new Response([
        JSON.stringify({ message: { content: 'God enters a human body [1].' }, done: true, eval_count: 6 }),
      ].join('\n') + '\n', { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({
      contract: {
        retrievalSchemaVersion: 'answer-unit-v7',
        embeddingFormatVersion: 'generic-contextual-v4',
        embeddingModel: 'bge-m3',
        embeddingModelDigest: 'bge-digest',
        embeddingDimension: 3,
        recordCount: 6010,
        lastSyncedAt: '2026-12-03T00:00:00Z',
      },
    }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7',
      embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3',
      embeddingModelDigest: 'bge-digest',
      embeddingDimension: 3,
      recordCount: 6010,
      lastSyncedAt: '2026-12-03T00:00:00Z',
    }),
    searchProbe: async () => ([
      {
        sourceId: 'discourse:10', sourceGroup: 'discourse:10', passageIndex: 0,
        start: 0, end: 27, excerpt: 'God enters a human medium.', title: 'Human Incarnation',
        metadata: { source_type: 'discourse' }, similarity: 0.89, lexicalScore: 0.5, channels: ['dense'],
      },
    ]),
    fuseProbeResults: (rowsList) => rowsList.flatMap((r) => r.rows).map((item, i) => ({ ...item, key: `${item.sourceId}:${item.passageIndex}`, retrievalRank: i + 1 })),
    expandDistinctSources: async (items) => items,
    validateEvidence: async () => true,
  };
  const events = [];
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-1',
      question: 'How does God come in human form?',
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: {
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        chatModel: 'qwen3:4b',
        embeddingModel: 'embeddinggemma',
        contextTokens: 16384,
        responseTemperature: 0.5,
        indexConnection: { host: '127.0.0.1', port: 5434, database: 'postgres', user: 'postgres' },
      },
      emit: (type, payload) => events.push({ type, payload }),
    });
    assert.equal(out.answer, 'According to Shri Datta Swami, God enters a human body [1].');
    assert.equal(out.sources[0].sourceId, 'discourse:10');
    assert.equal(out.sources[0].cited, true);
    assert.ok(events.some((e) => e.type === 'delta'));
  } finally {
    global.fetch = originalFetch;
  }
});

test('filterRelevantCandidates drops low-similarity unrelated noise while keeping semantic or grounded lexical matches', () => {
  const filtered = filterRelevantCandidates([
    { sourceId: 'noise:1', similarity: 0.48, lexicalScore: 0.01, channels: ['dense'] },
    { sourceId: 'semantic:2', scores: { denseSimilarity: 0.54, lexical: 0 }, channels: ['dense'] },
    { sourceId: 'lex-low:3', similarity: 0.22, lexicalScore: 0.09, channels: ['passage_lexical'] },
    { sourceId: 'lex-ok:4', similarity: 0.44, lexicalScore: 0.09, channels: ['passage_lexical'] },
    { sourceId: 'title-low:5', similarity: 0.15, lexicalScore: 0, channels: ['title_discovery'] },
    { sourceId: 'exact:6', similarity: 0.30, lexicalScore: 0, channels: ['exact_phrase'] },
  ]);
  assert.deepEqual(filtered.map((item) => item.sourceId), ['semantic:2', 'lex-ok:4', 'exact:6']);
});

test('simple standalone greetings stream instantly without waiting for cold LLM disk load', async () => {
  const engine = new ResearchEngine({ corpus: {}, onCheckpoint: async () => {} });
  const events = [];
  const t0 = Date.now();
  const out = await engine.run({
    turnId: 't-hi',
    question: 'Hello',
    context: { messages: [], priorEvidence: [], memory: {} },
    settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen3:4b', embeddingModel: 'bge-m3', contextTokens: 8192 },
    emit: (type, payload) => events.push({ type, payload }),
  });
  assert.equal(out.stats.instantGreeting, true);
  assert.ok(out.answer.includes('Datta Swami GPT'));
  assert.ok(events.some((e) => e.type === 'delta'));
  assert.ok(Date.now() - t0 < 500);
});

test('finalizeStreamedCitations splits comma-separated multi-citations like [1, 3] into clickable badges', () => {
  const out = finalizeStreamedCitations('See both sources [1, 3].', [
    { sourceId: 's1', excerpt: 'a', metadata: {} },
    { sourceId: 's2', excerpt: 'b', metadata: {} },
    { sourceId: 's3', excerpt: 'c', metadata: {} },
  ]);
  assert.equal(out.answer, 'See both sources [1][2].');
  assert.equal(out.sources.filter((s) => s.cited).length, 2);
  assert.equal(out.sources[1].sourceId, 's3');
});

test('pruneDistractorCandidates preserves strong dense semantic matches (0.50-0.64) while dropping weak < 0.46 noise', () => {
  const pruned = pruneDistractorCandidates([
    { sourceId: 'a', similarity: 0.61, lexicalScore: 0.4, channels: ['dense', 'passage_lexical'] },
    { sourceId: 'b', similarity: 0.57, lexicalScore: 0.03, channels: ['dense', 'question_discovery_lexical'] },
    { sourceId: 'c', similarity: 0.52, lexicalScore: 0.1, channels: ['dense', 'passage_lexical'] },
    { sourceId: 'weakLexNoise', similarity: 0.43, lexicalScore: 0.08, channels: ['passage_lexical'] },
    { sourceId: 'semanticMatch', similarity: 0.54, lexicalScore: 0, channels: ['dense'] },
    { sourceId: 'strongDense', similarity: 0.68, lexicalScore: 0, channels: ['dense'] },
  ]);
  assert.deepEqual(pruned.map((x) => x.sourceId), ['a', 'b', 'c', 'semanticMatch', 'strongDense']);
});

test('buildConversationalMessages system prompt stays domain-general without hardcoded topic examples', () => {
  const { buildConversationalMessages } = require('../src/research');
  const prompt = buildConversationalMessages({
    question: 'Explain Pravritti and Nivritti',
    context: { messages: [], priorEvidence: [] },
    evidence: [{ sourceId: 's1', passageIndex: 0, start: 0, end: 10, excerpt: 'Text.', title: 'Title', metadata: {} }],
  });
  assert.doesNotMatch(prompt[0].content, /Purushasukta|Kakataliyaka|Ganapati as Sadguru/i);
  assert.match(prompt[0].content, /inline bracketed numbers like \[1\]/);
});

test('ResearchEngine streams grounded conversational answers via Gemini Cloud while keeping bge-m3 embeddings local', async () => {
  const originalFetch = global.fetch;
  const hitUrls = [];
  global.fetch = async (url, init) => {
    const u = String(url);
    hitUrls.push(u);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.1, 0.2, 0.3]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      assert.equal(init.headers['x-goog-api-key'], 'AIzaCloudResearchKey1234567890');
      if (u.includes(':streamGenerateContent')) {
        const sse = `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'God incarnates in human form [1].' }] } }],
          usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 25 },
        })}\n\n`;
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"standalone_question":"How does God come in human form?","intent":"explanation","needs_retrieval":true,"anchors":["human incarnation"],"probes":[{"text":"How does God come in human form?","channel":"hybrid"}]}' }] } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7',
      embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3',
      embeddingModelDigest: 'bge-digest',
      embeddingDimension: 3,
      recordCount: 6010,
    } }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7',
      embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3',
      embeddingModelDigest: 'bge-digest',
      embeddingDimension: 3,
      recordCount: 6010,
    }),
    searchProbe: async () => ([
      {
        sourceId: 'discourse:10', sourceGroup: 'discourse:10', passageIndex: 0,
        start: 0, end: 27, excerpt: 'God enters a human medium.', title: 'Human Incarnation',
        metadata: { source_type: 'discourse' }, similarity: 0.89, lexicalScore: 0.5, channels: ['dense'],
      },
    ]),
    fuseProbeResults: (rowsList) => rowsList.flatMap((r) => r.rows).map((item, i) => ({ ...item, key: `${item.sourceId}:${item.passageIndex}`, retrievalRank: i + 1 })),
    expandDistinctSources: async (items) => items,
    validateEvidence: async () => true,
  };
  const events = [];
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-cloud',
      question: 'How does God come in human form?',
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: {
        provider: 'gemini',
        cloudModel: 'gemini-2.5-flash',
        geminiApiKey: 'AIzaCloudResearchKey1234567890',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        embeddingModel: 'bge-m3',
        contextTokens: 16384,
        responseTemperature: 0.5,
      },
      emit: (type, payload) => events.push({ type, payload }),
    });
    assert.equal(out.answer, 'According to Shri Datta Swami, God incarnates in human form [1].');
    assert.equal(out.stats.provider, 'gemini');
    assert.equal(out.stats.modelTag, 'gemini-2.5-flash');
    assert.ok(hitUrls.some((u) => u.endsWith('/api/embed')));
    assert.ok(hitUrls.some((u) => u.includes(':streamGenerateContent')));
    assert.ok(!hitUrls.some((u) => u.endsWith('/api/chat')));
    assert.ok(events.some((e) => e.type === 'delta'));
    assert.equal(out.stats.promptTokens, 800);
    assert.equal(out.stats.outputTokens, 25);
  } finally {
    global.fetch = originalFetch;
  }
});

test('conversational mode abstains when retrieval returns no relevant corpus passages even with prior unrelated context', async () => {
  const { ABSTENTION } = require('../src/research');
  const originalFetch = global.fetch;
  let chatCalled = false;
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen3:4b', digest: 'qwen-digest', size: 2500 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.1, 0.2, 0.3]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/api/chat')) {
      chatCalled = true;
      return new Response(JSON.stringify({ message: { content: 'Paris' }, done: true }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    } }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    }),
    searchProbe: async () => ([
      { sourceId: 'noise:1', sourceGroup: 'noise:1', passageIndex: 0, start: 0, end: 10, excerpt: 'Unrelated.', title: 'Noise', metadata: {}, similarity: 0.2, lexicalScore: 0, channels: ['dense'] },
    ]),
    fuseProbeResults: (rowsList) => rowsList.flatMap((r) => r.rows),
    expandDistinctSources: async () => [],
    validateEvidence: async () => true,
  };
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-abstain',
      question: 'What is the capital of France?',
      context: {
        messages: [{ role: 'user', content: 'What is Pravritti?' }, { role: 'assistant', content: 'Pravritti is worldly ethics [1].' }],
        priorEvidence: [{ sourceId: 'discourse:1', passageIndex: 0, start: 0, end: 18, excerpt: 'Righteous conduct.', title: 'Pravritti', metadata: {} }],
        memory: { topic: 'Pravritti' },
      },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen3:4b', embeddingModel: 'bge-m3', contextTokens: 16384, responseTemperature: 0.5 },
    });
    assert.equal(out.answer, ABSTENTION);
    assert.equal(out.stats.abstained, true);
    assert.deepEqual(out.sources, []);
    assert.equal(chatCalled, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('rewriteForConversation honors needs_retrieval=false and specific topic follow-ups are not hijacked into clustering', async () => {
  const originalChatJson = ollama.chatJson;
  ollama.chatJson = async () => ({
    value: { needs_retrieval: false, standalone_question: 'Convert your earlier answer to Telugu', probes: ['Convert to Telugu'] },
    metrics: {},
  });
  try {
    const engine = new ResearchEngine({ corpus: {} });
    const rewritten = await engine.rewriteForConversation(
      'Can you convert that into Telugu?',
      { messages: [{ role: 'user', content: 'What is devotion?' }, { role: 'assistant', content: 'Devotion is pure love.' }], priorEvidence: [] },
      { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen2.5:7b', contextTokens: 8192 },
    );
    assert.equal(rewritten.needsRetrieval, false);
    assert.equal(rewritten.isFollowUp, true);
  } finally {
    ollama.chatJson = originalChatJson;
  }

  let topicClusterCalled = false;
  let inspectCalled = false;
  const engine2 = new ResearchEngine({
    corpus: {
      inspect: async () => { inspectCalled = true; throw new Error('STOP_AFTER_ROUTING_CHECK'); },
      topicDocuments: async () => { topicClusterCalled = true; return []; },
    },
  });
  await assert.rejects(
    () => engine2.run({
      turnId: 't-topic-followup',
      question: 'Tell me more about item 3 in detail',
      context: { messages: [], priorEvidence: [], memory: { topic: 'corpus-wide recurring topics' } },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen2.5:7b', contextTokens: 8192 },
    }),
    /STOP_AFTER_ROUTING_CHECK/,
  );
  assert.equal(inspectCalled, true);
  assert.equal(topicClusterCalled, false);
});

test('verbatim mode filters irrelevant candidates and runs verifyExactAnswers on extracted paragraphs', async () => {
  const originalFetch = global.fetch;
  let chatCalls = 0;
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen3:4b', digest: 'qwen-digest', size: 2500 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.1, 0.2, 0.3]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/api/chat')) {
      chatCalls += 1;
      const content = chatCalls === 1
        ? JSON.stringify({ answerable: true, selections: [{ evidence_id: 'P1' }, { evidence_id: 'P2' }] })
        : JSON.stringify({ judgments: [
          { evidence_id: 'Q1', support_type: 'direct_answer', reason: 'Directly answers.' },
          { evidence_id: 'Q2', support_type: 'irrelevant', reason: 'Off-topic.' },
        ] });
      return new Response(JSON.stringify({ message: { content }, prompt_eval_count: 100, eval_count: 20 }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const p1 = 'Love to God without aspiration for any fruit in return is pure spiritual devotion.';
  const p2 = 'Unrelated historical mention that does not answer the requested question at all.';
  const full = `${p1}\n\n${p2}`;
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    } }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    }),
    searchProbe: async () => ([
      { sourceId: 's1', sourceGroup: 'g1', passageIndex: 0, start: 0, end: full.length, excerpt: full, title: 'Devotion', metadata: {}, similarity: 0.88, lexicalScore: 0.4, channels: ['dense'] },
    ]),
    fuseProbeResults: (rowsList) => rowsList.flatMap((r) => r.rows),
    readCompleteAnswers: async () => ([{
      sourceGroup: 'g1', answerUnitId: 'u1', title: 'Devotion', answerBoundary: 'explicit_reply', completeAnswer: full,
      segments: [{ sourceId: 's1', sourceGroup: 'g1', passageIndex: 0, start: 0, end: full.length, excerpt: full, title: 'Devotion', metadata: {} }],
    }]),
    validateEvidence: async () => true,
  };
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-verbatim',
      question: 'What is pure devotion?',
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen3:4b', embeddingModel: 'bge-m3', contextTokens: 16384, responseTemperature: 0.1 },
    });
    assert.equal(chatCalls, 2, 'Verbatim mode must run both extractExactAnswers and verifyExactAnswers');
    assert.equal(out.sources.length, 1);
    assert.equal(out.answer, `${p1} [1]`);
    assert.equal(out.stats.abstained, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('real-life personal situation distills corpus-native spiritual probes, omits therapy framing, starts with According to Shri Datta Swami, and appends Pravritti mantra', async () => {
  const { buildConversationalMessages, isMetaConversationTurn, WORLDLY_MANTRA_GUIDANCE } = require('../src/research');
  const { isPlaceholderTitle } = require('../src/store');
  assert.equal(isPlaceholderTitle('Hi'), true);
  assert.equal(isPlaceholderTitle('New conversation'), true);
  assert.equal(isPlaceholderTitle('Workplace unfairness and devotion'), false);
  assert.equal(isMetaConversationTurn("Explain that like I'm 10", { messages: [{ role: 'assistant', content: 'x' }], priorEvidence: [{ sourceId: 's1' }] }), true);
  assert.equal(isMetaConversationTurn('Turn that into daily reminders', { messages: [{ role: 'assistant', content: 'x' }], priorEvidence: [{ sourceId: 's1' }] }), false);
  assert.equal(isMetaConversationTurn('Briefly compare Pravritti and Nivritti.', { messages: [{ role: 'assistant', content: "Namaste! I'm **Datta Swami GPT**." }], priorEvidence: [] }), false);
  assert.equal(isMetaConversationTurn('Briefly compare Pravritti and Nivritti.', { messages: [{ role: 'assistant', content: 'Long prior answer...' }], priorEvidence: [{ sourceId: 's1' }] }), false);
  assert.equal(isMetaConversationTurn('Make that shorter please', { messages: [{ role: 'assistant', content: 'Long prior answer...' }], priorEvidence: [{ sourceId: 's1' }] }), true);

  const originalFetch = global.fetch;
  const searchedQueries = [];
  let chatCallIndex = 0;
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen2.5:7b', digest: 'qwen-digest', size: 4700 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.1, 0.2, 0.3]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/api/chat')) {
      chatCallIndex += 1;
      const body = JSON.parse(init.body);
      if (chatCallIndex === 1) {
        return new Response(JSON.stringify({
          message: {
            content: JSON.stringify({
              turn_kind: 'corpus_guidance',
              knowledge_domain: 'pravritti',
              needs_retrieval: true,
              standalone_question: 'How should I handle workplace unfairness and bitterness spiritually?',
              chat_title: 'Workplace unfairness and devotion',
              probes: ['Nishkama Karma devotion without aspiration for fruit', 'controlling anger jealousy patience workplace'],
              user_situation: 'Passed over for a promotion at work and feeling bitter',
              preferences: ['practical guidance'],
            }),
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      assert.doesNotMatch(body.messages[0].content, /User's life situation:/);
      assert.match(body.messages[0].content, /STRICT SWAMI-ONLY GROUNDING/);
      assert.match(body.messages[0].content, /According to Shri Datta Swami,/);
      return new Response(
        `${JSON.stringify({ message: { content: 'According to Shri Datta Swami, pure devotion has no aspiration for worldly fruit [1].' }, done: true, prompt_eval_count: 420, eval_count: 35 })}\n`,
        { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } },
      );
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    } }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    }),
    searchProbe: async (_vec, query) => {
      searchedQueries.push(query);
      return [{
        sourceId: 'discourse:2296', sourceGroup: 'discourse:2296', passageIndex: 0,
        start: 0, end: 64, excerpt: 'Love to God without aspiration for any fruit in return is pure.',
        title: 'Aspiration-less devotion', metadata: { source_type: 'discourse' },
        similarity: 0.86, lexicalScore: 0.3, channels: ['dense'],
      }];
    },
    fuseProbeResults: (rowsList) => rowsList.flatMap((r) => r.rows).map((item, i) => ({ ...item, key: `${item.sourceId}:${item.passageIndex}`, retrievalRank: i + 1 })),
    expandDistinctSources: async (items) => items,
    validateEvidence: async () => true,
  };
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-life',
      question: 'I worked hard for 3 years, my manager gave the promotion to someone else, and I feel bitter. What spiritual guidance applies?',
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen2.5:7b', embeddingModel: 'bge-m3', contextTokens: 16384, responseTemperature: 0.5 },
    });
    assert.ok(searchedQueries.some((q) => /Nishkama Karma/i.test(q)), 'Must search distilled spiritual principles');
    assert.equal(out.suggestedTitle, 'Workplace unfairness and devotion');
    assert.equal(out.stats.knowledgeDomain, 'pravritti');
    assert.match(out.answer, /^According to Shri Datta Swami,/);
    assert.match(out.answer, /\[1\]/);
    assert.ok(out.answer.includes(WORLDLY_MANTRA_GUIDANCE));

    const followPrompt = buildConversationalMessages({
      question: 'Give me a short summary',
      context: { messages: [], memory: out.memory },
      evidence: [],
      needsRetrieval: false,
      responseDepth: 'brief',
    });
    assert.match(followPrompt[0].content, /concise and faithful/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('personal emotional distress scenario routes straight to Swami corpus retrieval with zero therapy filler and appends Pravritti mantra', async () => {
  const { WORLDLY_MANTRA_GUIDANCE } = require('../src/research');
  const originalFetch = global.fetch;
  let chatCallIndex = 0;
  let searchCalled = false;
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen2.5:7b', digest: 'qwen-digest', size: 4700 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.2, 0.3, 0.4]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/api/chat')) {
      chatCallIndex += 1;
      if (chatCallIndex === 1) {
        return new Response(JSON.stringify({
          message: {
            content: JSON.stringify({
              turn_kind: 'corpus_guidance',
              knowledge_domain: 'pravritti',
              needs_retrieval: true,
              standalone_question: 'How to attain peace of mind during exhaustion and worldly stress?',
              chat_title: 'Peace of mind during stress',
              probes: ['peace of mind stress worldly exhaustion', 'detachment suffering mind control'],
              user_situation: 'Having an exhausting week',
              preferences: [],
            }),
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        `${JSON.stringify({ message: { content: 'According to Shri Datta Swami, peace of mind comes by surrendering the fruit of work to God [1].' }, done: true })}\n`,
        { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } },
      );
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    } }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    }),
    searchProbe: async () => {
      searchCalled = true;
      return [{
        sourceId: 'qa:peace1', sourceGroup: 'qa:peace1', passageIndex: 0,
        start: 0, end: 60, excerpt: 'Peace of mind comes by surrendering the fruit of work to God.',
        title: 'Peace of mind', metadata: { source_type: 'qa' },
        similarity: 0.85, lexicalScore: 0.4, channels: ['dense'],
      }];
    },
    fuseProbeResults: (rowsList) => rowsList.flatMap((r) => r.rows).map((item, i) => ({ ...item, key: `${item.sourceId}:${item.passageIndex}`, retrievalRank: i + 1 })),
    expandDistinctSources: async (items) => items,
    validateEvidence: async () => true,
  };
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-distress',
      question: "I've had a really exhausting week and need peace of mind",
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen2.5:7b', embeddingModel: 'bge-m3', contextTokens: 16384, responseTemperature: 0.5 },
    });
    assert.equal(searchCalled, true);
    assert.equal(out.stats.answerMode, 'straight-swami-knowledge');
    assert.equal(out.stats.knowledgeDomain, 'pravritti');
    assert.equal(out.stats.abstained, false);
    assert.match(out.answer, /^According to Shri Datta Swami,/);
    assert.ok(out.answer.includes(WORLDLY_MANTRA_GUIDANCE));
  } finally {
    global.fetch = originalFetch;
  }
});

test('out-of-scope coding/utility requests abstain immediately without calling LLM or DB search', async () => {
  const { ABSTENTION, isObviouslyOutOfScope } = require('../src/research');
  assert.equal(isObviouslyOutOfScope('Write a Python script to parse CSV files'), true);
  assert.equal(isObviouslyOutOfScope('What is the current weather in Tokyo?'), true);
  assert.equal(isObviouslyOutOfScope('How does Swami explain karma and anger?'), false);

  const originalFetch = global.fetch;
  let chatCalled = false;
  let searchCalled = false;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen2.5:7b', digest: 'qwen-digest', size: 4700 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/chat')) {
      chatCalled = true;
      return new Response(JSON.stringify({ message: { content: 'def foo(): pass' } }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    } }),
    searchProbe: async () => { searchCalled = true; return []; },
  };
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-oos',
      question: 'Write a Python script to scrape prices',
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen2.5:7b', embeddingModel: 'bge-m3', contextTokens: 16384, responseTemperature: 0.5 },
    });
    assert.equal(out.answer, ABSTENTION);
    assert.equal(out.stats.abstained, true);
    assert.equal(out.stats.answerMode, 'out_of_scope');
    assert.equal(chatCalled, false);
    assert.equal(searchCalled, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('uncited conversational spiritual reply triggers grounding repair and cites valid corpus sources', async () => {
  const originalFetch = global.fetch;
  let chatCalls = 0;
  const events = [];
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen2.5:7b', digest: 'qwen-digest', size: 4700 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.5, 0.5, 0.5]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/api/chat')) {
      chatCalls += 1;
      if (chatCalls === 1) {
        // First streamed answer forgets to include any [n] citation.
        return new Response(
          `${JSON.stringify({ message: { content: 'Pure devotion means loving God without expecting anything in return.' }, done: true, prompt_eval_count: 200, eval_count: 15 })}\n`,
          { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } },
        );
      }
      // Second call is repairUncitedAnswer (non-stream JSON) which grounds with [1].
      return new Response(JSON.stringify({
        message: { content: 'Pure devotion means loving God without expecting any fruit in return [1].' },
        done: true,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    } }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    }),
    searchProbe: async () => ([{
      sourceId: 'discourse:2296', sourceGroup: 'discourse:2296', passageIndex: 0,
      start: 0, end: 64, excerpt: 'Love to God without aspiration for any fruit in return is pure.',
      title: 'Aspiration-less devotion', metadata: { source_type: 'discourse' },
      similarity: 0.9, lexicalScore: 0.4, channels: ['dense'],
    }]),
    fuseProbeResults: (rowsList) => rowsList.flatMap((r) => r.rows).map((item, i) => ({ ...item, key: `${item.sourceId}:${item.passageIndex}`, retrievalRank: i + 1 })),
    expandDistinctSources: async (items) => items,
    validateEvidence: async () => true,
  };
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-repair',
      question: 'What is pure devotion?',
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen2.5:7b', embeddingModel: 'bge-m3', contextTokens: 16384, responseTemperature: 0.5 },
      emit: (type, payload) => events.push({ type, payload }),
    });
    assert.equal(chatCalls, 2, 'Uncited spiritual reply must invoke repairUncitedAnswer');
    assert.equal(out.stats.uncitedGuarded, true);
    assert.equal(out.stats.abstained, false);
    assert.match(out.answer, /\[1\]/);
    assert.ok(events.some((e) => e.type === 'sources_preview'), 'Must emit live sources_preview before streaming');
    assert.ok(events.some((e) => e.type === 'reset'), 'Must emit reset when replacing uncited streamed text');
  } finally {
    global.fetch = originalFetch;
  }
});

test('conversational mode cleanly abstains when spiritual retrieval yields zero merged evidence', async () => {
  const { ABSTENTION } = require('../src/research');
  const originalFetch = global.fetch;
  let chatCalled = false;
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'bge-m3:latest', digest: 'bge-digest', size: 1200 },
        { name: 'qwen2.5:7b', digest: 'qwen-digest', size: 2500 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/api/embed')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => [0.1, 0.2, 0.3]) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/api/chat')) {
      chatCalled = true;
      return new Response(JSON.stringify({ message: { content: 'Should not synthesize' }, done: true }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };
  const corpus = {
    inspect: async () => ({ contract: {
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    } }),
    currentContract: async () => ({
      retrievalSchemaVersion: 'answer-unit-v7', embeddingFormatVersion: 'generic-contextual-v4',
      embeddingModel: 'bge-m3', embeddingModelDigest: 'bge-digest', embeddingDimension: 3, recordCount: 100,
    }),
    searchProbe: async () => ([]),
    fuseProbeResults: () => ([]),
    expandDistinctSources: async () => ([]),
    validateEvidence: async () => true,
  };
  const events = [];
  const engine = new ResearchEngine({ corpus, onCheckpoint: async () => {} });
  try {
    const out = await engine.run({
      turnId: 'turn-zero-evidence',
      question: 'What did Swami teach about an obscure unindexed concept?',
      context: { messages: [], priorEvidence: [], memory: {} },
      settings: { ollamaBaseUrl: 'http://127.0.0.1:11434', chatModel: 'qwen2.5:7b', embeddingModel: 'bge-m3', contextTokens: 16384, responseTemperature: 0.5 },
      emit: (type, payload) => events.push({ type, payload }),
    });
    assert.equal(out.answer, ABSTENTION);
    assert.equal(out.stats.abstained, true);
    assert.deepEqual(out.sources, []);
    assert.equal(chatCalled, false);
    assert.ok(events.some((e) => e.type === 'delta' && e.payload.content === ABSTENTION));
  } finally {
    global.fetch = originalFetch;
  }
});
