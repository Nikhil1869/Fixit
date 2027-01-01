# Fixit AI Assistant 2.0 — Architecture

## Overview

Fixit AI Assistant 2.0 replaces the legacy Groq integration (`openai` SDK + `gpt-tokenizer`) with a modular, Google Gemini-exclusive architecture built on the official `@google/genai` SDK (`^3.12.0`). The assistant remains strictly read-only and operates inside a ₹0 free-tier budget.

```mermaid
flowchart TD
    UI[Chatbot.jsx SSE Client] --> API["/api/chat (GET health / POST JSON or SSE)"]
    API --> AUTH["Auth.js + MongoDB User lookup (role derived server-side)"]
    API --> HARNESS["Agent Harness (src/lib/ai/harness.js)"]
    HARNESS --> SEC["Safety & Secret Filter (safety.js)"]
    HARNESS --> ROUTER["Intent Classifier & Model Router (router.js)"]
    ROUTER -->|Emergency / Injection| DIRECT["Deterministic Safety / Refusal"]
    ROUTER -->|Budget / Compare / Bookings / Memory / FAQ| TOOLS["Read-only Tool Engine (tools.js)"]
    ROUTER -->|RAG + Lite/Reasoning| RAG["Hybrid Knowledge Retrieval (rag.js)"]
    HARNESS --> MEM["Persistent Memory (memory.js)"]
    HARNESS --> CACHE["Public Non-Personalized Cache (AiResponseCache)"]
    HARNESS --> QUOTA["Quota, Lease, Circuit Breaker & Audit (quota.js)"]
    HARNESS --> GW["Google AI Gateway (gateway.js / @google/genai)"]
    GW --> GEMINI["Google Gemini API (Free tier only)"]
    HARNESS -->|Unconfigured / 429 / Outage| FB["Honest Deterministic Fallback (fallback.js)"]
    MEM --> DB[(MongoDB Replica Set)]
    RAG --> DB
    QUOTA --> DB
```

## Module Responsibilities

| Module            | File                                                                                   | Responsibility                                                                                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration     | [config.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/config.js)     | Loads and validates all 25 AI environment variables; enforces `AI_PROVIDER=google`, `AI_FREE_TIER_ONLY`, and blocks paid/pro/ultra models.                                                                              |
| Gateway           | [gateway.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/gateway.js)   | Single entry point for `@google/genai`: `generateText`, `generateJson`, `generateStream`, `embedText`, `detectModelAvailability`, plus test hook `__setGatewayClientFactory`.                                           |
| Quota & Telemetry | [quota.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/quota.js)       | MongoDB lease (`chatcontrols._id="google"`), RPM/RPD/TPM/TPD buckets, Indic-aware token estimation, token reconciliation, 1-retry transient backoff, circuit breaker, public cache, `AiUsageRecord`, and `AiToolAudit`. |
| Safety            | [safety.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/safety.js)     | Secret paste blocking (`AIza`, `sk-`, `gsk_`, `mongodb://`), multilingual household safety hazards (EN/HI/TE/Hinglish), prompt injection patterns, and log redaction.                                                   |
| Language          | [language.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/language.js) | Detects English, Hindi, Telugu, Hinglish, and mixed-script text; emits language instructions and localized fallback prefixes.                                                                                           |
| Router            | [router.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/router.js)     | Deterministic intent classification and execution path selection (`direct_safety`, `direct_refusal`, `direct_tool`, `rag_gemini_lite`, `gemini_reasoning`, `fallback_deterministic`).                                   |
| Context Builder   | [context.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/context.js)   | Grounded system instruction (service-page scope, 1-hour disclaimer, checks/privacy, untrusted-data framing) and token-bounded Gemini `contents`.                                                                        |
| Tools             | [tools.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/tools.js)       | 13 Zod-validated read-only tools with auth/role/consent gates, 6s timeouts, and `AiToolAudit` logging.                                                                                                                  |
| RAG               | [rag.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/rag.js)           | Authoritative catalog (26 services) + 7 verified policy/FAQ/safety documents, incremental SHA-256 chunk indexing, and hybrid vector + keyword retrieval.                                                                |
| Memory            | [memory.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/memory.js)     | Persistent conversations, rolling deterministic summary compression, consent-gated long-term/episodic/semantic memories, cross-user isolation, and deletion preserving operational bookings.                            |
| Fallback          | [fallback.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/fallback.js) | Synonym-assisted service matching, INR budget extraction, service evidence cards, and honest fallback responses when Gemini is unavailable.                                                                             |
| Harness           | [harness.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/harness.js)   | Orchestrates validation, secret/safety checks, routing, direct execution, RAG/memory retrieval, public caching, bounded Gemini tool loop (preserving `rawParts`), streaming, persistence, and graceful degradation.     |

## Dependency Rationale

- **`@google/genai` (`^3.12.0`)**: Official unified Google Gen AI SDK required for Gemini text generation, structured JSON, function calling, SSE streaming, thought-signature-safe `rawParts`, and Gemini Embeddings.
- **Removed**: `openai` and `gpt-tokenizer` (legacy Groq transport and OpenAI Harmony tokenizer). Token budgeting now uses a lightweight Indic-script-aware estimator in `src/lib/ai/quota.js` with zero extra runtime packages.

## Serverless & Vercel Compatibility

- All shared lease, quota, circuit-breaker, cache, conversation, memory, and RAG state lives in MongoDB rather than in-memory globals.
- `/api/chat` runs with `runtime = "nodejs"`, `dynamic = "force-dynamic"`, and `maxDuration = 40`.
- When Gemini is unconfigured, disabled, or quota-exhausted, the application stays functional and serves deterministic catalog/safety/booking-guide assistance clearly tagged as `Fixit data fallback (not AI)`.
