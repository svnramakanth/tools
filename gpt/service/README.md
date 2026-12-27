# usp-ask: Datta Swami GPT service

Headless, **cloud-only** (Gemini) copy of the GPT engine for the website. It is stateless: the website
(USP-Next) owns sign-in, per-user limits and chat storage, and this service only runs one question at a time and
streams the result. It is **never** exposed publicly.

```
Browser ──► USP-Next /api/ask/* (auth, limits, storage) ──► usp-ask /turn (NDJSON)
                                                              ├─► Gemini API          (answers)
                                                              ├─► usp-search /embed   (bge-m3 query vectors)
                                                              └─► Postgres semantic_qa (read-only role)
```

## Endpoints (all need `Authorization: Bearer $USP_ASK_TOKEN`)

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/turn` | `{turnId, question (≤2000), context}` → NDJSON events (strict Straight Swami Knowledge mode only; any legacy `mode` field is ignored) |
| GET | `/source/:sourceId` | Full source text + exact highlighted span (live content only) |
| GET | `/health` | Index contract, embedder, capacity |

## Environment

| Variable | Required | Example / notes |
| --- | --- | --- |
| `USP_ASK_TOKEN` | yes | ≥ 32 random bytes. Same value as `ASK_SERVICE_TOKEN` in USP-Next |
| `USP_ASK_INDEX_URL` | yes | `postgresql://usp_ask_reader:…@<postgres-container>:5432/postgres?sslmode=disable` |
| `GEMINI_API_KEY` | yes | Server-side only. Never sent to the browser |
| `USP_SEARCH_URL` | yes | Private URL of usp-search, e.g. `http://usp-search-model:8790` |
| `USP_SEARCH_TOKEN` | yes | Same token usp-search already uses |
| `USP_ASK_CLOUD_MODEL` | no | default `gemini-3-flash-preview` (falls back across full Flash models before Lite on overload/429) |
| `USP_ASK_PLANNER_MODEL` | no | default `gemini-3.1-flash-lite` (runs query decomposition, Pravritti/Nivritti classification, and 40-candidate passage selection on the separate high-RPD Flash-Lite pool) |
| `USP_ASK_MAX_CONCURRENT` / `USP_ASK_MAX_QUEUE` | no | default `2` / `8` (excess gets HTTP 429 + `Retry-After`) |
| `USP_ASK_MIN_SIMILARITY` | no | override the dense-similarity floor (default 0.49 for `generic-answer-v5`) |
| `PORT` | no | default `8795` |

## Deploy (Coolify, same Docker network as usp-search and Postgres)

1. **Database role** (once, as the DB admin): `CREATE ROLE usp_ask_reader LOGIN PASSWORD '<random>';` then run
   [`setup.sql`](./setup.sql). The role is read-only and can only see `semantic_qa` and `semantic_source.usp_live_documents`.
2. **Redeploy usp-search** with this repository state: it adds the private `POST /embed` lane (own 2 slots, so Ask never
   uses Search's 3 slots; query vectors are cached and shared with Search).
3. **Build** from the **tools repository root**: `docker build -f gpt/service/Dockerfile -t usp-ask-runtime:v1 .`
4. **Run** `usp-ask-runtime:v1` on the `coolify` network, **no published ports**. Suggested limits: 0.5 vCPU / 768 MB.
5. In **USP-Next** set `ASK_SERVICE_URL=http://<usp-ask-container>:8795` and `ASK_SERVICE_TOKEN=<USP_ASK_TOKEN>` and
   deploy (this also applies migration `0007_ask.sql` on start, defaulting to **all signed-in members**, `3/min`, `10/day`, no USD cap for Gemini free tier). You can tighten or pause it anytime in **Admin → Datta Swami GPT**.
6. Check `GET /health` (from inside the network) returns `ok: true` with `answer-unit-v9` / `generic-answer-v5`.

## Operating notes

* The index is kept fresh by usp-search's sync. Ask pins the index schema and only accepts a matching embedding model
  digest, so a changed model fails closed (HTTP 409 from `/embed`) rather than returning wrong results.
* Unpublished or edited pages are filtered out through `semantic_source.usp_live_documents`, exactly like Search.
* Roll back instantly with **Admin → Datta Swami GPT → Off for everyone**; no redeploy needed.
