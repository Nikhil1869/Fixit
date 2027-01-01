# Fixit AI Assistant 2.0 — Security & Privacy

## Threat Mitigations

1. **Prompt & Indirect Prompt Injection**
   - System instructions explicitly frame user input, previous replies, retrieved RAG chunks, and tool outputs as untrusted data.
   - `detectPromptInjection()` deterministically refuses instruction overrides, secret/prompt extraction, SQL/code execution, database dumps, and cross-account queries before calling Gemini.
2. **Authorization & Cross-User Isolation**
   - `resolveSessionIdentity()` reloads the authenticated user ID from MongoDB and derives `role` (`provider` if `user.service` exists, else `customer`). Client-supplied roles or IDs are rejected by `.strict()` schemas.
   - Protected tools enforce `requiresAuth`, `role`, `requiresBookingConsent`, and `requiresMemoryConsent` inside `executeTool()`.
   - Conversations (`/api/ai/conversations/[id]`) and memories (`/api/ai/memory/[id]`) filter every read/delete by `{ _id, userId }`.
3. **Cache Isolation**
   - `AiResponseCache` (`scope: "public"`) is read and written **only** when `userId` is null and the intent is non-personalized (`faq`, `pricing_inquiry`, `provider_inquiry`, `service_discovery`). Authenticated requests never read or populate the public cache.
4. **Secret Protection & Log Redaction**
   - `containsSecret()` blocks pasted Google keys (`AIza...`), Groq keys (`gsk_...`), OpenAI keys (`sk-...`), `mongodb://` / `mongodb+srv://` URIs, and `PASSWORD=` / `AUTH_SECRET=` / `GEMINI_API_KEY=` assignments before hitting Gemini or saving memories.
   - `redactForLogs()` strips keys, URIs, emails, and phone numbers.
   - `AiUsageRecord` and `AiToolAudit` store hashes, counts, latencies, and tool names — never raw prompts, emails, or API keys.
5. **Same-Origin & Payload Bounds**
   - `/api/chat`, `POST /api/ai/conversations`, and `PATCH /api/ai/memory` validate input via `readJson()` (same-origin, `application/json`, max 16 KiB) and Zod `.strict()`.
6. **Abuse & Cost Prevention**
   - `AI_FREE_TIER_ONLY=true` and `AI_ALLOW_PAID_USAGE=false` block `pro`, `ultra`, and `paid` model patterns and enforce MongoDB-backed RPM/RPD/TPM/TPD limits, lease serialization, and circuit breakers.
   - No automatic failover to paid providers or billing-enabled APIs.
7. **Household Safety Safeguards**
   - `detectSafetyHazard()` covers gas leaks, electrical/water-and-electricity hazards, fire/smoke, structural damage, and chemical exposure across English, Hindi, Telugu, and Hinglish, returning immediate safety guidance and Indian emergency numbers (`112` / `101` / `108`) with zero DIY repair instructions.

## Free-Tier Privacy Disclosure

The assistant UI clearly informs users:

> Google Gemini processes AI requests. Google may use Free-tier prompts and replies to improve its services, and human reviewers may read them. Keep personal, confidential and sensitive information out of the chat.

Fixit redacts recognized contact details and credential patterns from model context and embeddings. Pattern matching cannot identify every type of personal information. See the [Gemini API terms](https://ai.google.dev/gemini-api/terms).

Users must explicitly opt in before booking summaries or persistent AI memories are stored or shared.
