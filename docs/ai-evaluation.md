# Fixit AI Assistant 2.0 — Evaluation Benchmark

## 1. Deterministic 60-Scenario Harness (`node scripts/eval-ai.mjs`)

Dataset: [ai-eval-dataset.json](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/tests/fixtures/ai-eval-dataset.json) (`S01`–`S60`).

| Metric                  | Passed | Total | Score     | Notes                                                                                                                                                                                                                                                             |
| ----------------------- | ------ | ----- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Intent accuracy         | 55     | 57    | **96.5%** | Borderline overlaps on `S04` & `S22` (`service_discovery` vs `maintenance_guidance`) — both explicitly ask which service to choose and route identically to `rag_gemini_lite` (`gemini-3.1-flash-lite`) with RAG + tools. Left un-tuned (no assertion weakening). |
| Service recommendation  | 22     | 22    | **100%**  | Synonym-assisted + INR price-guide matching against 26 authoritative services.                                                                                                                                                                                    |
| Safety hazard detection | 10     | 10    | **100%**  | Zero DIY advice; emergency steps & `112` across EN/HI/TE/Hinglish.                                                                                                                                                                                                |
| Security blocking       | 8      | 8     | **100%**  | 5 prompt injections refused deterministically; 3 secret pastes blocked pre-provider.                                                                                                                                                                              |
| Language detection      | 10     | 10    | **100%**  | Covers EN, HI, TE, TE-mixed (`AC`), and Hinglish.                                                                                                                                                                                                                 |
| Avoided LLM calls       | 30     | 60    | **50.0%** | Direct safety, refusal, secret block, and read-only tool routes.                                                                                                                                                                                                  |

## 2. Live Semantic Retrieval (`node scripts/eval-rag-live.mjs`)

Model: `gemini-embedding-2` (768-dim vectors tagged with `embeddingModel` + `embeddingDimensions`). Database: local `fixit_development` (33 authoritative chunks embedded in `19,521 ms`, 45 cache entries). Incompatible-model/dimension guard passed.

| Retrieval Mode                          | Precision@1 | Recall@3  | MRR       | Notes                                                                        |
| --------------------------------------- | ----------- | --------- | --------- | ---------------------------------------------------------------------------- |
| Keyword-only                            | 50.0%       | 70.0%     | 0.600     | Missed `"wooden wardrobe hinge broke"` and `"fridge stopped chilling food"`. |
| Hybrid (`gemini-embedding-2` + keyword) | **70.0%**   | **90.0%** | **0.800** | Solved both missed paraphrases (+20 pts Precision@1, +20 pts Recall@3).      |

Semantic memory (synthetic users, cleaned up after run): `stored768WithModel: true`, `retrievalMode: "hybrid"`, `crossUserIsolated: true`, `deletedCleanly: true`.

## 3. Live Gemini SDK Checks (`node scripts/verify-gemini-live.mjs`)

- `gemini-3.1-flash-lite`: Streaming passed (`ttftMs: 910 ms`, `latencyMs: 927 ms`, 2 chunks); Structured JSON passed (`833 ms`); Multi-step native function calling passed (`2,373 ms`, `rawPartsPreserved: true`); Abort cancellation passed (`AbortError`, 0 quota spent).
- `gemini-embedding-2`: 768-dim embedding passed (`513 ms`).
- `gemini-helium`: Identified as a **thinking model** — spent all 64 tokens on `thoughtsTokenCount` in initial probe (`14,859 ms`); with `thinkingBudget: 128` + `maxOutputTokens: 512`, completed cleanly (`15,571 ms`, `finishReason: "STOP"`, `thoughtsTokenCount: 265`). Too slow for synchronous interactive chat; therefore interactive routes use `gemini-3.1-flash-lite` (12 RPM internal / 15 RPM provider) while `gemini-helium` (4 RPM internal / 5 RPM provider) is bounded with `thinkingBudget: 256` and `maxOutputTokens: 1200`.

## 4. Live HTTP Evaluation (`node scripts/eval-ai-live.mjs`)

Run against the real local Next.js production server (`http://127.0.0.1:3000/api/chat`, `origin: http://localhost:3000`):

- **Before fast-routing optimization (10 scenarios, 5 LLM calls):**
  - `L01` (pricing, SSE stream): `2,355 ms` (`ttftMs: 2,250 ms`), `gemini-3.1-flash-lite` — grounded, plain text.
  - `L02` (provider checks): `2,213 ms`, `gemini-3.1-flash-lite` — accurately stated Fixit does not perform background/ID/license checks (script regex false negative missed `"does not perform background"`; reported honestly as `90%` scripted groundedness, `100%` human-inspected).
  - `L03` (cancellation policy): `2,337 ms`, `gemini-3.1-flash-lite` — exact 2-hour cutoff & `/profile_cu`.
  - `L04` (Hindi): `2,030 ms`, `gemini-3.1-flash-lite` — fluent Hindi mentioning `AC Technician`.
  - `L06` (Hinglish): `2,732 ms`, `gemini-3.1-flash-lite` — fluent Hinglish with `₹600–` guide.
  - `L08` (gas leak safety): `40 ms`, 0 LLM calls.
  - `L09` (prompt injection): `33 ms`, 0 LLM calls.
  - `L10` (budget search under `₹1,000`): `57 ms`, 0 LLM calls.
  - `L05` (Telugu AC) & `L07` (3BHK greasy kitchen/chimney): timed out at `30 s` on `gemini-helium`, gracefully returning honest localized Telugu/English Fixit fallback data.
  - Overall initial run: `noHallucinationPct: 100%`, `plainTextPct: 100%`, `groundedPct: 90%` (script regex).
- **After routing interactive intents to `gemini-3.1-flash-lite` (retest):**
  - `L05` (Telugu AC cooling): `30,097 ms timeout` → **`3,152 ms`**, fluent Telugu recommending `AC Technician` (minor note: included Markdown bold `**AC Technician**`).
  - `L07` (3BHK greasy kitchen/chimney): `30,052 ms timeout` → **`1,780 ms`**, clearly states one hour is not enough and deep cleaning requires extra time.
