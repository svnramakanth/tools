const { searchDistanceCorpus } = require('./distanceSearch');
const { createLexicalRanker } = require('./distanceLexicalRanker');
const { prepareEnglishBodyIndex, clearEnglishBodyCache } = require('./distanceEnglishBody');
const { prepareGroundedPassageIndex, clearEnglishPassageCache } = require('./distanceEnglishPassages');
const model = require('../data/distance-english-lexical-model.json');

function createDistanceSearchService({ search = searchDistanceCorpus, useEnglish = true } = {}) {
  const englishOptions = useEnglish ? {
    corpusGroundedEnglish: true,
    experimentalSingleUnitTitles: true,
    experimentalEnglishBodies: true,
    experimentalEnglishPassages: true,
    lexicalRanker: createLexicalRanker({ ...model, protectStrongQuestion: true }),
  } : null;
  let preparations = new WeakMap();

  function prepare(pool) {
    if (!englishOptions || !pool) return;
    const existing = preparations.get(pool);
    if (existing) return existing.promise;
    const entry = { ready: false };
    // Whole-corpus loads compete for PostgreSQL CPU. Finish each cache before starting the next.
    entry.promise = (async () => {
      await prepareGroundedPassageIndex(pool);
      await prepareEnglishBodyIndex(pool);
      await englishOptions.lexicalRanker.prepare(pool);
      entry.ready = true;
    })().catch(error => {
      if (preparations.get(pool) === entry) preparations.delete(pool);
      throw error;
    });
    preparations.set(pool, entry);
    return entry.promise;
  }

  return {
    invalidate() {
      preparations = new WeakMap();
      clearEnglishPassageCache();
      clearEnglishBodyCache();
      englishOptions?.lexicalRanker.clear();
    },
    prepare,
    async searchDistanceCorpus(pool, request) {
      let rankingFallback;
      if (pool && englishOptions && typeof pool.connect === 'function' && !preparations.get(pool)?.ready) {
        const warmup = prepare(pool).catch(() => {});
        await Promise.race([warmup, new Promise(resolve => setTimeout(resolve, 3000).unref?.())]);
      }
      if (pool && englishOptions && typeof pool.connect === 'function' && !preparations.get(pool)?.ready) {
        rankingFallback = 'english_warming_up';
      } else if (pool && englishOptions) {
        try {
          const result = await search(pool, { ...request, ...englishOptions });
          if (result.timings?.englishGroundingUnavailable) {
            return { ...result, rankingProfile: 'classic', rankingFallback: 'english_grounding_unavailable' };
          }
          return { ...result, rankingProfile: 'english' };
        } catch (error) {
          // The expanded path depends on additional corpus fields. Try classic
          // retrieval for older indexes and transient expansion failures.
          rankingFallback = ['42P01', '42703'].includes(error?.code) ? 'index_incompatible' : 'english_retrieval_failed';
        }
      }
      const result = await search(pool, request);
      return { ...result, rankingProfile: 'classic', ...(rankingFallback ? { rankingFallback } : {}) };
    },
  };
}

module.exports = { createDistanceSearchService };
