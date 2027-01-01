# Fixit Production Operations, Security & Recovery Runbook

## 1. Auth Secret Rotation & Session Invalidation

- Fixit uses Auth.js v5 JWT sessions (`strategy: "jwt"`, `maxAge: 8 hours`, `HttpOnly`, `SameSite=Lax`, `Secure` in HTTPS production).
- **Development vs. production separation:** Never reuse `.env.local` secrets in Vercel Production.
- **Rotation impact:** Replacing `AUTH_SECRET` immediately invalidates **all active signed session cookies** (`401` on `/api/bookings`, `/api/profile`, `/api/ai/*`). Existing MongoDB bookings, users, and AI memories are unaffected; users simply sign in again.
- Generate a fresh secret privately (never paste into chat or git):
  ```powershell
  node -e "console.log(require('node:crypto').randomBytes(48).toString('base64'))"
  ```

## 2. Database Topology & Backup/Restore (MongoDB Atlas M0 / Replica Set)

- Multi-document booking transactions (`POST /api/accepted-booking`, cancellation slot release) **require a replica set**. Standalone local MongoDB cannot run multi-document transactions.
- **Atlas M0 Free Tier backup/restore procedure** (M0 lacks automated continuous snapshots):
  1. Export logically to a private encrypted directory outside the repository:
     ```powershell
     mongodump --uri="$env:MONGODB_URI" --archive=fixit-backup-$(Get-Date -Format yyyyMMdd).archive.gz --gzip
     ```
  2. Restore **only into an isolated test database first** (`--nsFrom` / `--nsTo`) and verify counts + `yarn test:migration`.
  3. Never run `mongorestore --drop` against production without explicit authorization.
- **AI migrations:** `node scripts/ai-migrate.mjs` is strictly additive and idempotent across the 10 AI collections only.

## 3. Vercel Hosting & Free-Tier Eligibility

- Vercel Hobby (`₹0`) limits apply: **non-commercial / personal / portfolio use only**. If Fixit transitions to commercial operations, upgrade to Vercel Pro (or self-host) per Vercel's Terms of Service.
- `/api/chat` runs on Node.js (`maxDuration = 40`, Hobby max execution windows apply). Interactive chat routes run on `gemini-3.1-flash-lite` (~2s) to stay well inside serverless timeouts; `gemini-helium` (~10–22s) is reserved for complex planning and bounded with `thinkingBudget: 256` and end-to-end deadline fallback.

## 4. Incident Response & Rollback

| Symptom                       | Immediate Action                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gemini `429` / outage / spike | Set `AI_ENABLED=false` in Vercel Production env vars → redeploy/restart. Deterministic catalog, budget, and safety fallback remain live.                                                          |
| Repeated 5xx from Gemini      | Circuit breaker opens automatically after 4 consecutive failures (`60s` cooldown) and serves fallback without stalling booking workflows.                                                         |
| Compromised `AUTH_SECRET`     | Rotate `AUTH_SECRET` in Vercel Production (invalidates all active cookies immediately); instruct users to sign in again.                                                                          |
| Bad release                   | Promote previous stable deployment (`dpl_3wYhuf3LQwLUe1uwhtVRW3ZzYgVk`) in Vercel Dashboard. Core tables remain compatible because AI 2.0 migrations are additive.                                |
| High MongoDB latency          | Check Atlas M0 connection count (`maxPoolSize: 10`), verify no runaway `AiUsageRecord` queries, and verify TTL indexes on `aiusagerecords`, `aitoolaudits`, `airesponsecaches`, and `aimemories`. |

## 5. Observability

- `/api/chat` attaches an `x-request-id` UUID header and emits privacy-conscious structured JSON logs (request ID, route, status, latency ms — never prompts, emails, URIs, or keys).
- `/api/ai/diagnostics` requires authentication and returns strictly own-account 24h aggregates plus non-secret project quota policies.
