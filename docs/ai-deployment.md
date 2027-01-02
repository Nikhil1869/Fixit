# Fixit AI Assistant 2.0 — Deployment & Rollback Guide

## Prerequisites

- Node.js `24.x`, Yarn Classic (`1.22.22`), `mongoose@9.14.2` (`mongodb@7.10.1`, 0 prod vulnerabilities).
- Existing MongoDB **replica set** (`MONGODB_URI`, e.g. Atlas M0 Free Tier). Local Windows MongoDB is standalone and does not support transactions.
- Separate `AUTH_SECRET` (`>= 32` random chars) for development and production; rotating invalidates active session cookies (see [ai-operations-runbook.md](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/docs/ai-operations-runbook.md)).
- A **Free-tier** Google AI Studio API key (`GEMINI_API_KEY`) — do **not** attach billing if maintaining a strict ₹0 budget.
- Verified active Free-tier model IDs: `GEMINI_FAST_MODEL=gemini-3.1-flash-lite`, `GEMINI_REASONING_MODEL=gemini-helium`, and `GEMINI_EMBEDDING_MODEL=gemini-embedding-2`. AI Studio lists 500, 20, and 1,000 requests per day, respectively, for the Fixit project. The application caps those models at 400, 16, and 800 requests per day. Check live project quotas in [Google AI Studio](https://aistudio.google.com/rate-limit) before testing.

## Environment Variables (Vercel / `.env.local`)

All variables are **server-only** (never prefix with `NEXT_PUBLIC_`) and bound in [config.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/config.js):

| Variable                           | Default / Example       | Purpose                                                                                                                                    |
| ---------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `AI_ENABLED`                       | `true`                  | Master kill switch. Set `false` to run fallback-only immediately.                                                                          |
| `AI_PROVIDER`                      | `google`                | Exclusive provider lock; non-`google` values fail closed.                                                                                  |
| `AI_FREE_TIER_ONLY`                | `true`                  | Blocks `pro`/`ultra`/`paid` model patterns and enforces app-side budgets.                                                                  |
| `AI_ALLOW_PAID_USAGE`              | `false`                 | Must stay `false` to enable Gemini under the free-tier lock.                                                                               |
| `GEMINI_API_KEY`                   | _(secret)_              | Primary Google AI Studio Free-tier API key.                                                                                                |
| `GEMINI_FAST_API_KEY`              | _(optional)_            | Optional separated credential for lightweight calls (not for quota evasion).                                                               |
| `GEMINI_EMBEDDING_API_KEY`         | _(optional)_            | Optional separated credential for embeddings.                                                                                              |
| `GEMINI_FAST_MODEL`                | _(verify in AI Studio)_ | Lightweight Flash-Lite model ID for FAQ/pricing/provider/general routes.                                                                   |
| `GEMINI_REASONING_MODEL`           | _(verify in AI Studio)_ | Flash model ID for maintenance/availability/multi-tool routes.                                                                             |
| `GEMINI_EMBEDDING_MODEL`           | _(verify in AI Studio)_ | Optional embedding model ID (`outputDimensionality: 768`).                                                                                 |
| `AI_HARNESS_ENABLED`               | `true`                  | Enables harness orchestration.                                                                                                             |
| `AI_DIRECT_COMMANDS_ENABLED`       | `true`                  | Routes deterministic intents without LLM calls.                                                                                            |
| `AI_MODEL_ROUTING_ENABLED`         | `true`                  | Tiers simple vs complex requests between fast/reasoning models.                                                                            |
| `AI_INTERACTIVE_REASONING_ENABLED` | `true`                  | Allows one bounded reasoning attempt for complex multi-service planning. Set to `false` to route all interactive generation to Flash-Lite. |
| `AI_TOOL_CALLING_ENABLED`          | `true`                  | Enables Gemini function calling over read-only tools.                                                                                      |
| `AI_MEMORY_ENABLED`                | `true`                  | Enables memory layer.                                                                                                                      |
| `AI_PERSISTENT_MEMORY_ENABLED`     | `true`                  | Enables MongoDB conversation/memory persistence.                                                                                           |
| `AI_MEMORY_CONSENT_REQUIRED`       | `true`                  | Requires opt-in before saving/retrieving long-term memories.                                                                               |
| `AI_CONTEXT_COMPRESSION_ENABLED`   | `true`                  | Enables deterministic rolling summary compression at 10+ messages.                                                                         |
| `AI_RAG_ENABLED`                   | `true`                  | Enables authoritative catalog/policy RAG.                                                                                                  |
| `AI_HYBRID_SEARCH_ENABLED`         | `true`                  | Combines cosine vector similarity with keyword ranking.                                                                                    |
| `AI_EMBEDDING_CACHE_ENABLED`       | `true`                  | Caches unchanged text embeddings in `AiEmbeddingCache`.                                                                                    |
| `AI_QUOTA_MONITORING_ENABLED`      | `true`                  | Writes sanitized metrics to `AiUsageRecord`.                                                                                               |
| `AI_REQUEST_DEDUPLICATION_ENABLED` | `true`                  | Enables public non-personalized `AiResponseCache`.                                                                                         |
| `AI_MAX_TOOL_CALLS`                | `5`                     | Max tool loop depth (clamped 1–5).                                                                                                         |
| `AI_REQUEST_TIMEOUT_MS`            | `30000`                 | Server-side request deadline in ms (clamped 1,000–35,000).                                                                                 |

> Remove legacy Vercel env vars (`GROQ_API_KEY`, `AI_MODEL`, `AI_BASE_URL`, `AI_FREE_PLAN_CONFIRMED`) only **after** verifying the new Gemini deployment live.

## Additive Migration

Run once against the target database before live traffic:

```powershell
node scripts/ai-migrate.mjs
```

This calls `.init()` strictly on the 10 new AI collections (`aiconversations`, `aimessages`, `aimemories`, `aiconsents`, `aiknowledgedocs`, `aiknowledgechunks`, `aiembeddingcaches`, `airesponsecaches`, `aiusagerecords`, `aitoolaudits`). Existing core Fixit collections and indexes (`users`, `bookings`, `acceptedbookings`, `ratelimits`) are never altered.

## Live Smoke Check & Deployment Steps

1. Confirm `node scripts/smoke-gemini.mjs` returns `status: "ok"`.
2. Add the server-only Gemini & AI feature flags to **Vercel Preview** first (replace legacy `AI_PROVIDER` value with `google`; do **not** delete legacy `GROQ_API_KEY` until Preview/Prod cutover is verified).
   ```powershell
   npx vercel env add AI_ENABLED preview
   npx vercel env add GEMINI_API_KEY preview
   npx vercel env add GEMINI_FAST_MODEL preview
   npx vercel env add GEMINI_REASONING_MODEL preview
   npx vercel env add GEMINI_EMBEDDING_MODEL preview
   npx vercel env add AI_FREE_TIER_ONLY preview
   npx vercel env add AI_ALLOW_PAID_USAGE preview
   ```
   (And update `AI_PROVIDER` to `google` for Preview when ready.)
3. Deploy Preview only (`npx vercel`) — **do not run `npx vercel --prod` without explicit approval**.
4. Verify on the Preview URL: `GET /api/chat` returns `available: true, mode: "ai"`, test guest streaming, customer booking lookup (with consent), safety warning, and fallback (`AI_ENABLED=false`).
5. Run `node scripts/ai-migrate.mjs` against the target database (strictly additive, idempotent across the 10 AI collections).
6. Only after explicit production approval: copy the verified vars to `Production`, run `npx vercel --prod --yes`, verify live, then remove legacy Groq vars (`GROQ_API_KEY`, `AI_MODEL`, `AI_BASE_URL`, `AI_FREE_PLAN_CONFIRMED`).

## Rollback Procedure

- **Fastest (zero redeploy):** Set `AI_ENABLED=false` in Vercel Production env vars and redeploy/restart. Fixit stays live with deterministic catalog/safety fallback.
- **Full deployment rollback:** Promote the previous stable production deployment (`dpl_3wYhuf3LQwLUe1uwhtVRW3ZzYgVk` on `fixit-gold-nine.vercel.app`) in the Vercel Dashboard. All core Fixit tables remain backwards-compatible because AI 2.0 migrations are strictly additive.
