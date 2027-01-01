# Fixit AI Assistant 2.0 — Memory Architecture

## Storage Choice

Fixit uses a MongoDB replica set (Mongoose `8.24.9`), not PostgreSQL/`pgvector`. To keep the budget at **₹0** with zero additional services or databases, semantic embeddings are stored as float arrays in MongoDB (`AiMemory.embedding`, `AiKnowledgeChunk.embedding`, `AiEmbeddingCache.embedding`) and ranked using exact cosine similarity in Node (`src/lib/ai/rag.js`). For Fixit's bounded per-user memory windows (latest 60 memories) and compact catalog/policy corpus, exact cosine similarity is fast, deterministic, and compatible with Atlas M0 Free Tier, Vercel serverless, and local `MongoMemoryReplSet`.

## Memory Layers

| Layer                         | Implementation                                                                                                                            | Persistence               | Consent                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------- |
| Working memory                | Bounded message window (max 12 messages / 12,000 chars), active `pagePath`, selected service, recent tool results                         | In-request only           | N/A                                          |
| Short-term memory             | `AiConversation` + `AiMessage` collections, loaded via `/api/ai/conversations`                                                            | MongoDB (signed-in users) | Active session                               |
| Long-term & preference memory | `AiConsent` (`preferredLanguage`, `preferredWindows`, `preferredServices`, `communicationPreference`) + `AiMemory` (`kind: "preference"`) | MongoDB                   | Required (`AI_MEMORY_CONSENT_REQUIRED=true`) |
| Episodic memory               | `AiMemory` (`kind: "episodic"`), saved only when consented (e.g., maintenance inquiries)                                                  | MongoDB (90-day TTL)      | Required                                     |
| Semantic memory               | Optional Gemini Embeddings (`outputDimensionality: 768`) cached in `AiEmbeddingCache`; automatic keyword fallback when unavailable        | MongoDB                   | Required                                     |

## Consolidation & Token Control

When an `AiConversation` reaches `>= 10` messages and `AI_CONTEXT_COMPRESSION_ENABLED=true`, `compressConversationSummary()` builds a deterministic rolling summary from older user turns (keeping the newest 6 messages verbatim). This avoids extra Gemini API calls purely for summarization.

## Consent, Isolation & Deletion

- Every memory query, read, update, and delete filters strictly by authenticated `userId` derived server-side from MongoDB.
- `saveMemory()` refuses to write if `persistentMemoryEnabled` is false (when consent is required) or if `containsSecret()` matches credentials.
- Single deletion (`DELETE /api/ai/memory/:id`) removes the document **including its embedded vector** so it can never be retrieved again.
- Bulk wipe (`DELETE /api/ai/memory`) removes `AiMemory`, `AiMessage`, and `AiConversation` documents for that user and resets memory preferences. **Operational `Booking` and `AcceptedBooking` collections are never modified.**
