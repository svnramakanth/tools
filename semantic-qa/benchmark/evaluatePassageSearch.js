const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

// Source IDs and excerpts were checked against the restored website projection.
// These prompts are separate from the existing tune and holdout fixtures.
const cases = [
  { id: 'householder-sacrifice', question: 'For a householder, why is giving away money they earned a greater sacrifice than giving their time?',
    source: 'qa:3b0d074a-1c77-4f59-8177-64c2692ac12e', evidence: /bond with the fruit is very strong|money or wealth is the fruit/iu },
  { id: 'service-interest', question: 'May I choose work I am personally interested in when I want to serve God?',
    source: 'qa:ed8931e5-04bb-41a1-aee8-7fbafad3010f', evidence: /in the line in which you are very much interested/iu },
  { id: 'holy-thread', question: 'Which qualities do the strands of the sacred thread stand for?',
    source: 'qa:921f8ddb-ba4d-4f04-b549-ae52d1dcdeb2', evidence: /sattvam, rajas and tamas/iu },
  { id: 'malayalam-parabrahman', question: 'പരബ്രഹ്മനെ ബ്രഹ്മൻ എന്നു പറയുന്നതെന്തുകൊണ്ട്?',
    source: 'blog:07287b1f-d5af-4f5f-a398-80de294161e1', evidence: /പരബ്രഹ്മനും ഏറ്റവും ശ്രേഷ്ഠനാണ്|ഏറ്റവും വലിയ സ്വഭാവം കൊണ്ട് പരബ്രഹ്മനെ ബ്രഹ്മൻ എന്നും വിളിക്കാം/u },
  { id: 'telugu-ramanuja', question: 'రామానుజులు నారాయణ మంత్రమును ఎవరికి ఉపదేశించారు?',
    source: 'blog:4a558d05-33b4-45a1-8ba3-0068746e852a', evidence: /అన్ని కులములకును ఉపదేశించినారు/u },
  { id: 'scanner-control', question: 'What is the warranty procedure for a flatbed document scanner with a broken lid?' },
  { id: 'printer-control', question: 'Where can I buy a replacement toner cartridge for an office printer?' },
  { id: 'timetable-control', question: 'Which bus departs from the central terminal at 6:40 next Saturday?' },
];

const endpoint = String(process.env.SEMANTIC_QA_PASSAGE_API || 'http://127.0.0.1:8790/api').replace(/\/$/u, '');

async function post(path, body) {
  const response = await fetch(`${endpoint}/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await response.json();
  assert.ok(response.ok && data.ok, `${path}: HTTP ${response.status} ${data.error || ''}`);
  return data;
}

async function run() {
  const rows = [];
  const modes = process.argv[2] ? [process.argv[2]] : ['distance', 'semantic'];
  assert.ok(modes.every(mode => ['distance', 'semantic'].includes(mode)), 'Use distance or semantic as the optional search mode');
  for (const searchMode of modes) {
    for (const entry of cases) {
      const started = performance.now();
      let result;
      try {
        result = await post('search', { question: entry.question, searchMode, topK: 10, threshold: 0.49,
          summary: { mode: searchMode === 'semantic' ? 'standard' : 'off' } });
      } catch (error) {
        rows.push({ id: entry.id, mode: searchMode, rank: entry.source ? 0 : null,
          elapsedMs: Math.round(performance.now() - started), error: error.message });
        console.log(JSON.stringify(rows.at(-1)));
        continue;
      }
      const elapsedMs = Math.round(performance.now() - started);
      const passages = result.matches.map(match => searchMode === 'distance' ? match.passageOffset : match.matchedPassages?.[0]);
      const rank = entry.source ? result.matches.findIndex((match, index) => match.sourceId === entry.source
        && entry.evidence.test(passages[index]?.text || '')) + 1 : null;
      let verified = null;
      if (rank) {
        const passage = passages[rank - 1];
        const { document } = await post('documents/get', { reference: entry.source, highlights: [{
          sourceId: entry.source, start: passage.start, end: passage.end, textHash: passage.textHash,
        }] });
        const [highlight] = document.highlights;
        verified = Boolean(highlight && document.text.slice(highlight.start, highlight.end) === passage.text);
      }
      rows.push({ id: entry.id, mode: searchMode, rank, verified, elapsedMs, top: result.matches[0]?.title || result.matches[0]?.question,
        semanticAccepted: result.strongMatch ?? null,
        returnedTeaching: passages.some(passage => Boolean(passage?.text)), profile: result.rankingProfile, fallback: result.rankingFallback });
      console.log(JSON.stringify(rows.at(-1)));
    }
  }
  console.table(rows);
  for (const mode of modes) {
    const results = rows.filter(row => row.mode === mode);
    const positive = results.filter(row => row.rank !== null);
    const controls = results.filter(row => row.rank === null);
    const orderedTimings = results.map(row => row.elapsedMs).sort((a, b) => a - b);
    console.log(JSON.stringify({ mode,
      labelledPassageAt1: positive.filter(row => row.rank === 1 && row.verified).length,
      labelledPassageAt10: positive.filter(row => row.rank > 0 && row.verified).length,
      positives: positive.length, controls: controls.length,
      aboveAcceptanceOnControls: mode === 'semantic' ? controls.filter(row => row.semanticAccepted).length : null,
      controlsWithTeachingResults: controls.filter(row => row.returnedTeaching).length,
      requestErrors: results.filter(row => row.error).length,
      p50Ms: orderedTimings[Math.ceil(results.length / 2) - 1],
      p95Ms: orderedTimings[Math.ceil(results.length * .95) - 1],
    }));
  }
  if (rows.some(row => row.error || row.verified === false)) process.exitCode = 1;
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
