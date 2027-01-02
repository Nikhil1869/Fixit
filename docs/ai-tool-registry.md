# Fixit AI Assistant 2.0 — Tool Registry

All tools live in [tools.js](file:///c:/Users/HP/Downloads/Fixit/Fixit-master/src/lib/ai/tools.js). Every tool is **strictly read-only**, validates input and output using Zod schemas, executes under a 6-second timeout, and records an entry in `AiToolAudit` (`userId`, `conversationId`, `toolName`, `role`, `authorized`, `status`, `durationMs`).

| Tool Name                    | Auth      | Role       | Consent         | Purpose                                                                                                             |
| ---------------------------- | --------- | ---------- | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `search_services`            | Public    | Any        | None            | Keyword, category, and max indicative INR price filter over the 26 catalog services.                                |
| `get_service_details`        | Public    | Any        | None            | Exact description, indicative price guide, 60-min timing policy, and provider check/privacy notes.                  |
| `compare_services`           | Public    | Any        | None            | Side-by-side comparison of 2–4 verified services.                                                                   |
| `get_service_categories`     | Public    | Any        | None            | Lists all 4 categories and their verified service names.                                                            |
| `get_provider_details`       | Public    | Any        | None            | Aggregate registered provider count and verification/disclosure policy (no personal provider contacts).             |
| `check_service_availability` | Public    | Any        | None            | Live aggregate open slots for a `YYYY-MM-DD` date or next open date within 30 days (`Asia/Kolkata`, snapshot only). |
| `get_booking_status`         | Signed-in | `customer` | `shareBookings` | Latest 20 own-account bookings (service, date, time, status only). Delegates to `GET /api/bookings`.                |
| `get_user_bookings`          | Signed-in | `customer` | `shareBookings` | Own-account bookings filtered by optional lifecycle status.                                                         |
| `get_booking_history`        | Signed-in | `customer` | `shareBookings` | Own-account bookings with lifecycle transition counts.                                                              |
| `get_service_reviews`        | Public    | Any        | None            | Honestly reports that customer reviews/ratings are not implemented in this demo.                                    |
| `get_faq_answer`             | Public    | Any        | None            | Keyword retrieval over authoritative `policy`, `faq`, `booking_guide`, and `safety` documents.                      |
| `retrieve_relevant_memories` | Signed-in | Any        | `memoryConsent` | Semantic/keyword retrieval restricted to the caller's own consented `AiMemory` records.                             |
| `get_user_preferences`       | Signed-in | Any        | `memoryConsent` | Reads caller's own `AiConsent` language, window, service, and communication preferences.                            |

## Execution Guardrails

- Client-supplied `userId`, `customerId`, `role`, or `email` arguments fail strict Zod parsing (`.strict()`).
- Unknown or mutating tool names (e.g., `cancel_booking`) are immediately denied and logged in `AiToolAudit`.
- Maximum tool-call depth is capped by `AI_MAX_TOOL_CALLS` (1–5, default 5).
- Duplicate tool calls with identical `(name, args)` signatures trigger loop protection in `harness.js`.
- Gemini `rawParts` are preserved across tool turns so model thought signatures remain intact.
