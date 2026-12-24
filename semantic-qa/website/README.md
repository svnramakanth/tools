# USP website search

USP-Next serves Advanced Distance Search and Semantic Search through its existing
`/api/search` route. The API calls this private service. Semantic uses the same
passage retrieval, reranking, and embedding model as Semantic QA.

The website's PostgreSQL database contains all three schemas. `public` owns the
application content. `semantic_source.corpus_documents` contains the searchable
public projection. `semantic_qa` holds the generated records, answer units,
passages, discovery vectors, and search indexes. The service's writer role has
read access to the relevant application tables. The reader role reads the index
and the public eligibility view.

Advanced Distance Search combines lexical passage ranking with whole-document
phrase matches and distances to indexed answers and questions. A grounded
semantic match enables broader retrieval. Weak semantic evidence leaves the
lexical order in place. Quoted wording and numbered references use their
dedicated lexical paths. Named series chapters resolve from the published
series and its chapter order. The existing index and embedding model support
these changes. Deploying this ranking upgrade does not require a rebuild.

The service derives its Sanskrit spelling vocabulary from terms in the current
index and caches it by index revision. It folds Unicode accents, learns spelling
edits from the existing transliteration data, and uses bounded edit distance for
unfamiliar spellings with a unique corpus match. It verifies the original text
in the title, question, or answer. In longer questions these matches supplement
the normal distance ranking.

## Admin operations

Open **Admin → Database Operations → Search → Website search index**. Use **Sync changes**
after publishing or editing content. It compares content hashes, removes
ineligible entries, and reuses existing vectors for unchanged inputs. Use
**Verify hashes** to recompute both links in the chain, compare document counts
and SHA-256 digests, check source aliases, and verify that passages and citations
match the source text. Use **Full rebuild** for a
new model or retrieval schema. The rebuild stages its work before replacing the
active index. Search results also check the current website row and revision,
so an unpublished or edited result stops appearing before the next sync.

## Industry-standard ParadeDB (`pg_search` + `pgvector`) hybrid engine

When running PostgreSQL 18 on the `paradedb/paradedb:latest-pg18` image (which bundles
both Rust Tantivy BM25 `pg_search` and `pgvector` inside the same database container,
with ~150 MB extra RAM and zero extra servers), both **Distance** and **Semantic** search
automatically execute through `src/paradeSearch.js`:

1. **ParadeDB Tantivy BM25 (`semantic_qa_records_bm25_idx`):** Multi-field BM25 over
   `question` (title), `parent_title` (parent Q&A topic), `question_context` (question +
   `brief_question` + blog excerpt), `answer`, and `meta_text` (`asked_by`, `devotee_name`)
   with English stemming, ASCII/IAST folding, exact unstemmed aliases, bigram phrase slop,
   OOV-only fuzzy typo tolerance, and domain synonyms (`public.search_synonyms` +
   `public.search_concept_graph`).
2. **ParadeDB Passage BM25 (`semantic_qa_passages_bm25_idx`):** Passage-level BM25 across
   all verbatim answer passages so long discourses and series chapters match at paragraph
   granularity without document-length penalty.
3. **`pgvector` HNSW (`bge-m3`):** Contextual dense passage + discovery retrieval fused
   via DisMax + score-margin adaptive hybrid combination with grounded abstention.

If `pg_search` is not installed yet on a database, the runtime transparently falls back
to the legacy Postgres `tsvector` + `pgvector` path.

## Deployment

1. Use `paradedb/paradedb:latest-pg18` as your PostgreSQL 18 container image so both
   `pg_search` and `vector` extensions are available in one container.
2. Provision `usp_search_writer` and `usp_search_reader` as dedicated login
   roles. Run `setup.sql` against the application database as its administrator.
2. Build from the tools repository root using
   `docker build -f semantic-qa/website/Dockerfile -t usp-search-runtime .`.
   Set `USP_SEARCH_WRITER_URL`, `USP_SEARCH_READER_URL`, and a shared random
   `USP_SEARCH_TOKEN` in the private service environment. The service listens on
   port 8790. Ollama must serve `bge-m3` on localhost port 11434 inside the
   same network namespace. Keep both ports off the public host interfaces.
3. Configure the website runtime with `USP_SEARCH_URL` and the same token.
   Run and verify a full rebuild before setting `USP_SEARCH_ENABLED=true`.
4. To revert central search while retaining the index, set
   `USP_SEARCH_ENABLED=false` and redeploy the website. The admin service stays
   available for repair and verification.

## Comparing search quality across sites

Run `node semantic-qa/benchmark/auditWebsiteSearchByAnswer.js CONTENT_DIRECTORY [RANK_DIRECTORY] [DETAIL_FILE]`
from the tools repository root. `CONTENT_DIRECTORY` contains:

- `queries.json` with a `cases` array of `{key, query, targets, shouldAbstain}` benchmark entries.
- `legacy-target-bodies.jsonl` and `legacy-bodies.jsonl` with `{key, title, body}` rows keyed by legacy source ID. Live bodies take precedence over archived targets.
- `usp-published-bodies.jsonl` with `{id, origin, title, body}` rows from the published website projection.

`RANK_DIRECTORY` defaults to `CONTENT_DIRECTORY`. It contains the `legacy.jsonl`, `distance.jsonl`, and `semantic.jsonl` response logs with `{key, status, results}` rows. Legacy hits include `type` and `tableId`. USP hits include `sourceId` or `id`.

The scorer verifies labeled answer bodies using shared sequences of six words.
IDs resolve results to bodies. Titles are used only to count confirmed matches
with different titles. The shared-corpus score requires a confirmed published
USP match. Paired scores include successful responses from both advanced engines.
Heavily edited and short answers may require manual review. Keep body exports
and response logs out of source control.
