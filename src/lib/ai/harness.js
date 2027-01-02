import "server-only";
import { z } from "zod";
import { createPartFromFunctionCall, createPartFromFunctionResponse } from "@google/genai";
import { HttpError } from "@/lib/http";
import { getAiConfig } from "@/lib/ai/config";
import { generateStream, generateText } from "@/lib/ai/gateway";
import {
  acquireAiLease,
  getAiHealth,
  getPublicCachedResponse,
  hashDigest,
  recordAiUsage,
  setPublicCachedResponse,
} from "@/lib/ai/quota";
import { detectLanguage } from "@/lib/ai/language";
import { containsSecret, detectSafetyHazard } from "@/lib/ai/safety";
import {
  filterSupportingCitations,
  getAllowedSourceTypesForIntent,
  retrieveKnowledge,
} from "@/lib/ai/rag";
import { humanizeInternalPaths, sanitizeHref } from "@/lib/ai/links";
import {
  appendConversationTurn,
  ensureConversation,
  getUserConsent,
  retrieveRelevantMemories,
  saveMemory,
} from "@/lib/ai/memory";
import {
  buildEvidenceFromTool,
  executeTool,
  getGeminiToolDeclarations,
  getToolStatusLabel,
} from "@/lib/ai/tools";
import { buildGeminiContents, buildSystemInstruction } from "@/lib/ai/context";
import {
  buildDeterministicFallback,
  buildServiceEvidence,
  extractMaxBudgetInr,
  findMatchingServices,
  formatBudgetDescription,
  formatServiceLabel,
  parseBudgetConstraint,
  partitionServicesByBudget,
} from "@/lib/ai/fallback";
import { classifyIntent, selectRoute } from "@/lib/ai/router";

export const chatRequestSchema = z
  .object({
    messages: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z.string().trim().min(1).max(4000),
          })
          .strict(),
      )
      .min(1)
      .max(12),
    conversationId: z
      .string()
      .regex(/^[a-f0-9]{24}$/i)
      .optional(),
    pagePath: z.string().trim().max(200).optional(),
    shareBookings: z.boolean().default(false),
    stream: z.boolean().default(false),
  })
  .strict()
  .superRefine(({ messages }, ctx) => {
    if (
      messages.at(-1)?.role !== "user" ||
      messages.some((m) => m.role === "user" && m.content.length > 1500) ||
      messages.reduce((sum, m) => sum + m.content.length, 0) > 12000
    ) {
      ctx.addIssue({ code: "custom", message: "Invalid conversation history." });
    }
  });

function publicCacheKey(intent, text, pageService, language) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  return hashDigest(`v2:${intent}:${pageService || ""}:${language}:${normalized}`);
}

function canUsePublicCache(intent, authContext) {
  if (authContext?.userId) return false; // Never risk caching personalized replies publicly.
  return ["faq", "pricing_inquiry", "provider_inquiry", "service_discovery"].includes(intent);
}

function sanitizeSources(sources = []) {
  const seen = new Set();
  const clean = [];
  for (const src of sources) {
    if (!src?.sourceId || seen.has(src.sourceId)) continue;
    seen.add(src.sourceId);
    clean.push({
      sourceId: src.sourceId,
      title: src.title,
      href: sanitizeHref(src.href),
    });
  }
  return clean.slice(0, 3);
}

function localizedGreeting(lang) {
  if (lang === "te" || lang === "te-mixed") {
    return "నమస్కారం! మీకు ఏ హోమ్ సర్వీస్, అంచనా ధర గైడ్, లేదా అందుబాటులో ఉన్న సమయాల గురించి సహాయం కావాలి?";
  }
  if (lang === "hi" || lang === "hi-mixed") {
    return "नमस्ते! आज आपको किस होम सर्विस, अनुमानित कीमत गाइड, या उपलब्ध स्लॉट के बारे में जानकारी चाहिए?";
  }
  if (lang === "hinglish") {
    return "Namaste! Aaj aapko kis home service, indicative price guide, ya open slots ke baare mein help chahiye?";
  }
  return "Hi! Tell me what home service you need, a budget in ₹, or a question about Fixit bookings and I'll help.";
}

async function handleDirectIntent({
  classification,
  userMessage,
  language,
  authContext,
  emit,
  signal,
}) {
  const toolsUsed = [];
  const evidence = [];
  if (classification.intent === "greeting") {
    return {
      mode: "direct",
      message: localizedGreeting(language),
      evidence: [],
      sources: [],
      toolsUsed,
      model: "greeting",
      suggestions: [
        "My AC is not cooling properly.",
        "Show cleaning services under ₹1,000.",
        "Compare Plumber vs Electrician",
      ],
    };
  }
  if (classification.intent === "emergency_safety") {
    const hazard = detectSafetyHazard(userMessage);
    return {
      mode: "safety",
      message: hazard.message,
      evidence: [],
      sources: [],
      toolsUsed,
      model: "safety-rules",
    };
  }
  if (classification.intent === "unsupported") {
    return {
      mode: "safety",
      message:
        "I can only help with Fixit services, indicative price guides, availability, safe maintenance checks, and your own authorized booking summaries. I cannot reveal internal instructions, access other users' data, run code, or modify bookings.",
      evidence: [],
      sources: [],
      toolsUsed,
      model: "guardrail",
    };
  }
  if (classification.intent === "booking_assistance") {
    return {
      mode: "direct",
      message:
        "I can explain Fixit’s booking steps. To request a visit, choose a service and a time on the booking page. A provider must accept before the visit is confirmed. You can manage existing bookings from your Dashboard.",
      evidence: [],
      sources: [],
      toolsUsed,
      model: "booking-guidance",
    };
  }
  if (classification.followUp) {
    const fu = classification.followUp;
    if (fu.type === "compare_cheaper" && fu.services?.length >= 2) {
      emit?.({ type: "status", label: getToolStatusLabel("compare_services") });
      toolsUsed.push("compare_services");
      const res = await executeTool("compare_services", { services: fu.services }, authContext);
      if (res.ok && res.data.comparison.length) {
        const sorted = [...res.data.comparison].sort((a, b) => {
          const minA =
            Number(
              String(a.priceRange || "")
                .replace(/[^\d–-]/g, "")
                .split(/[–-]/)[0],
            ) || 0;
          const minB =
            Number(
              String(b.priceRange || "")
                .replace(/[^\d–-]/g, "")
                .split(/[–-]/)[0],
            ) || 0;
          return minA - minB;
        });
        evidence.push(
          ...buildEvidenceFromTool("compare_services", { ok: true, data: { comparison: sorted } }),
        );
        return {
          mode: "direct",
          message: `Based on indicative starting guides (not fixed quotations), **${sorted[0].title}** starts lowest at ${sorted[0].priceRange} (${sorted[0].unit}):\n${sorted
            .map((s) => `- **${s.title}**: ${s.priceRange} (${s.unit})`)
            .join("\n")}`,
          evidence,
          sources: sanitizeSources(
            sorted.map((s) => ({ sourceId: `service:${s.service}`, title: s.title, href: s.href })),
          ),
          toolsUsed,
          model: "direct-tool",
          suggestions: ["What about tomorrow?", `Show me ${sorted[0].title}`],
        };
      }
    }
    if ((fu.type === "select_option" || fu.type === "recall_recommended") && fu.service) {
      emit?.({ type: "status", label: getToolStatusLabel("get_service_details") });
      toolsUsed.push("get_service_details");
      const res = await executeTool("get_service_details", { service: fu.service }, authContext);
      evidence.push(...buildEvidenceFromTool("get_service_details", res));
      if (res.ok) {
        const s = res.data.service;
        return {
          mode: "direct",
          message:
            fu.type === "recall_recommended"
              ? `Earlier we looked at **${s.title}** (${s.priceRange}, ${s.unit}): ${s.description}. ${s.note}`
              : `**${s.title}**: ${s.description}. Indicative guide: ${s.priceRange} (${s.unit}). ${s.note}`,
          evidence,
          sources: sanitizeSources([
            { sourceId: `service:${s.service}`, title: s.title, href: s.href },
          ]),
          toolsUsed,
          model: "direct-tool",
          suggestions: ["What about tomorrow?", "Is that available in the evening?"],
        };
      }
    }
    if ((fu.type === "availability_tomorrow" || fu.type === "availability_evening") && fu.service) {
      const tomorrowIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
        new Date(Date.now() + 86_400_000),
      );
      emit?.({ type: "status", label: getToolStatusLabel("check_service_availability") });
      toolsUsed.push("check_service_availability");
      const res = await executeTool(
        "check_service_availability",
        fu.type === "availability_tomorrow"
          ? { service: fu.service, date: tomorrowIst }
          : { service: fu.service },
        authContext,
      );
      if (res.ok) {
        const slots = Array.isArray(res.data.slots) ? res.data.slots : [];
        const shown =
          fu.type === "availability_evening"
            ? slots.filter((s) => Number(String(s.time).slice(0, 2)) >= 17)
            : slots;
        evidence.push({
          type: "availability_card",
          data: { ...res.data, slots: shown },
        });
        const displayName = formatServiceLabel(fu.service);
        const dateLabel = res.data.date || tomorrowIst;
        return {
          mode: "direct",
          message: shown.length
            ? `Open ${fu.type === "availability_evening" ? "evening " : ""}slots for **${displayName}** on ${dateLabel} (India time, snapshot only): ${shown.map((s) => s.time).join(", ")}.`
            : `No open ${fu.type === "availability_evening" ? "evening " : ""}slots were found for **${displayName}** on ${dateLabel}. Use the booking card below to check other open dates.`,
          evidence,
          sources: sanitizeSources([
            {
              sourceId: `service:${fu.service}`,
              title: displayName,
              href: `/homeservices/service/${encodeURIComponent(fu.service)}`,
            },
          ]),
          toolsUsed,
          model: "direct-tool",
        };
      }
    }
    if (fu.type === "strict_budget_followup" && fu.budget) {
      classification.budget = fu.budget;
      classification.intent = "service_discovery";
    }
  }
  if (classification.intent === "booking_status") {
    emit?.({ type: "status", label: getToolStatusLabel("get_booking_status") });
    toolsUsed.push("get_booking_status");
    const result = await executeTool("get_booking_status", {}, authContext);
    evidence.push(...buildEvidenceFromTool("get_booking_status", result));
    if (!result.ok) {
      return {
        mode: "direct",
        message: result.error,
        evidence,
        sources: [],
        toolsUsed,
        model: "direct-tool",
      };
    }
    const list = result.data.bookings;
    const message = list.length
      ? `Here are your latest ${list.length} booking(s) (India time):\n${list
          .slice(0, 5)
          .map(
            (b) => `- **${formatServiceLabel(b.service)}**: ${b.date} at ${b.time} (${b.status})`,
          )
          .join("\n")}\nOpen your Dashboard for full records and actions.`
      : "No bookings were returned for your account. Open your Dashboard to double-check or browse the Services catalog to book.";
    return {
      mode: "direct",
      message,
      evidence,
      sources: sanitizeSources([
        { sourceId: "api:bookings", title: "Your bookings", href: "/profile_cu" },
      ]),
      toolsUsed,
      model: "direct-tool",
    };
  }
  if (classification.intent === "memory_query") {
    emit?.({ type: "status", label: getToolStatusLabel("retrieve_relevant_memories") });
    toolsUsed.push("retrieve_relevant_memories");
    const memRes = await executeTool(
      "retrieve_relevant_memories",
      { query: userMessage },
      authContext,
    );
    if (!memRes.ok) {
      return {
        mode: "direct",
        message: memRes.error,
        evidence: [],
        sources: [],
        toolsUsed,
        model: "direct-tool",
      };
    }
    const items = memRes.data.memories;
    return {
      mode: "direct",
      message: items.length
        ? `Here is what you allowed Fixit AI to remember:\n${items.map((m) => `- ${m.content}`).join("\n")}\nYou can edit or delete these anytime in Privacy settings.`
        : "I don't have any saved personal memories for your account right now. You can manage preferences in Privacy settings.",
      evidence: [],
      sources: [],
      toolsUsed,
      model: "direct-tool",
    };
  }
  if (classification.intent === "service_comparison") {
    const names = classification.matchedServices || [];
    if (names.length >= 2) {
      emit?.({ type: "status", label: getToolStatusLabel("compare_services") });
      toolsUsed.push("compare_services");
      const res = await executeTool("compare_services", { services: names }, authContext);
      evidence.push(...buildEvidenceFromTool("compare_services", res));
      if (res.ok) {
        const lines = res.data.comparison.map(
          (s) => `- **${s.title}**: ${s.priceRange} (${s.unit}) — ${s.description}.`,
        );
        return {
          mode: "direct",
          message: `Indicative price comparison (not fixed quotations):\n${lines.join("\n")}`,
          evidence,
          sources: sanitizeSources(
            res.data.comparison.map((s) => ({
              sourceId: `service:${s.service}`,
              title: s.title,
              href: s.href,
            })),
          ),
          toolsUsed,
          model: "direct-tool",
          suggestions: ["Which one is cheaper?", "Show me the second option."],
        };
      }
    }
  }
  if (
    classification.intent === "service_discovery" &&
    (classification.budget || classification.maxPriceInr)
  ) {
    const budget = classification.budget ||
      parseBudgetConstraint(userMessage) || {
        minPriceInr: null,
        maxPriceInr: classification.maxPriceInr || extractMaxBudgetInr(userMessage),
        minInclusive: true,
        maxInclusive: true,
        mode: "standard",
      };
    const budgetText = formatBudgetDescription(budget);
    emit?.({ type: "status", label: getToolStatusLabel("search_services") });
    toolsUsed.push("search_services");
    const rawMatches = findMatchingServices(userMessage, { budget });
    const { withinBudget, potentiallyWithinBudget } = partitionServicesByBudget(rawMatches, budget);
    const cardList = [
      ...withinBudget.slice(0, 3).map((s) => buildServiceEvidence(s, "within_budget")),
      ...potentiallyWithinBudget
        .slice(0, 2)
        .map((s) => buildServiceEvidence(s, "potentially_within_budget")),
    ];
    evidence.push(...cardList);

    const sections = [];
    if (withinBudget.length) {
      sections.push(
        `Indicative price range within ${budgetText}:\n${withinBudget
          .slice(0, 4)
          .map(
            (s) =>
              `- **${formatServiceLabel(s.name)}**: ₹${s.priceGuide.min.toLocaleString("en-IN")}–₹${s.priceGuide.max.toLocaleString("en-IN")} (${s.priceGuide.unit}) — ${s.description}`,
          )
          .join("\n")}`,
      );
    }
    if (potentiallyWithinBudget.length && budget.mode !== "strict") {
      sections.push(
        `Potentially within ${budgetText} (starting price fits, upper range may exceed):\n${potentiallyWithinBudget
          .slice(0, 4)
          .map(
            (s) =>
              `- **${formatServiceLabel(s.name)}**: ₹${s.priceGuide.min.toLocaleString("en-IN")}–₹${s.priceGuide.max.toLocaleString("en-IN")} (${s.priceGuide.unit}) — ${s.description}`,
          )
          .join("\n")}`,
      );
    }
    const body = sections.length
      ? `${sections.join("\n\n")}\n\nNote: These are indicative price guides, not guaranteed quotations.`
      : `No Fixit service has an indicative price range strictly within ${budgetText}.`;

    const citedServices = [...withinBudget, ...potentiallyWithinBudget].slice(0, 3);
    return {
      mode: "direct",
      message: body,
      evidence,
      sources: sanitizeSources(
        citedServices.map((s) => ({
          sourceId: `service:${s.name}`,
          title: formatServiceLabel(s.name),
          href: `/homeservices/service/${encodeURIComponent(s.name)}`,
        })),
      ),
      toolsUsed,
      model: "direct-tool",
      suggestions: potentiallyWithinBudget.length
        ? ["Show only options within my budget.", "Which one is cheaper?"]
        : ["Which one is cheaper?", "What about tomorrow?"],
    };
  }
  if (classification.intent === "faq") {
    if (/\b(reviews|ratings)\b/i.test(userMessage)) {
      const target = classification.pageService || "Plumber";
      emit?.({ type: "status", label: getToolStatusLabel("get_service_reviews") });
      toolsUsed.push("get_service_reviews");
      const res = await executeTool("get_service_reviews", { service: target }, authContext);
      return {
        mode: "direct",
        message: res.ok ? res.data.message : "Customer reviews are not implemented in this demo.",
        evidence: [],
        sources: sanitizeSources([
          { sourceId: "faq:reviews_ratings", title: "Reviews and ratings" },
        ]),
        toolsUsed,
        model: "direct-tool",
      };
    }
    if (/\b(categories|all services|list services)\b/i.test(userMessage)) {
      emit?.({ type: "status", label: getToolStatusLabel("get_service_categories") });
      toolsUsed.push("get_service_categories");
      const res = await executeTool("get_service_categories", {}, authContext);
      if (res.ok) {
        return {
          mode: "direct",
          message: `Fixit offers 26 services across 4 categories:\n${res.data.categories
            .map((c) => `- **${c.title}**: ${c.services.join(", ")}`)
            .join("\n")}`,
          evidence: [],
          sources: sanitizeSources([
            { sourceId: "catalog:categories", title: "Service catalog", href: "/homeservices" },
          ]),
          toolsUsed,
          model: "direct-tool",
        };
      }
    }
  }
  const allowedTypes = getAllowedSourceTypesForIntent(classification.intent);
  const ragChunks = allowedTypes.length
    ? await retrieveKnowledge(userMessage, { limit: 3, sourceTypes: allowedTypes, signal })
    : [];
  const message = buildDeterministicFallback({
    intent: classification.intent,
    language,
    ragChunks,
    serviceName: classification.pageService,
  });
  return {
    mode: "fallback",
    message: humanizeInternalPaths(message),
    evidence,
    sources: sanitizeSources(filterSupportingCitations(message, ragChunks)),
    toolsUsed,
    model: "deterministic",
  };
}

const FAST_FALLBACK_MS = 5500;
const RESPONSE_BUFFER_MS = 800;
const MAX_REASONING_MS = 24_000;

async function untilAbort(work, signal) {
  signal.throwIfAborted();
  let onAbort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
      work(),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function runAgentHarness(
  input,
  { userId = null, role = "guest", signal, clientSignal, emit, deadlineMs, requestStartedMs } = {},
) {
  const started = Date.now();
  const config = getAiConfig();
  const deadline = deadlineMs ?? started + config.limits.requestTimeoutMs;
  const requestSignal = AbortSignal.any(
    [signal, clientSignal, AbortSignal.timeout(Math.max(0, deadline - started))].filter(Boolean),
  );
  const parsed = chatRequestSchema.parse(input);
  const latestUserText = parsed.messages.at(-1).content;
  const requestHash = hashDigest(String(userId || "guest") + ":" + latestUserText);
  const metrics = {
    modelCalls: 0,
    embeddingCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtsTokens: 0,
    totalTokens: 0,
    retrievalMs: 0,
    firstTokenMs: null,
  };
  const verifyClient = () => {
    if (clientSignal?.aborted || (signal?.aborted && signal.reason?.name !== "TimeoutError")) {
      throw new HttpError(499, "The request was stopped.");
    }
  };
  const optional = (work, fallback, scope = requestSignal) =>
    untilAbort(work, scope).catch(() => fallback);

  verifyClient();
  if (containsSecret(latestUserText)) {
    await optional(() =>
      recordAiUsage({
        userId,
        requestHash,
        status: "error",
        errorCode: "secret_blocked",
        latencyMs: Date.now() - started,
      }),
    );
    throw new HttpError(400, "Please remove credentials or connection strings before sending.");
  }

  const language = detectLanguage(latestUserText);
  const priorMessages = parsed.messages.slice(0, -1);
  const classification = classifyIntent(latestUserText, {
    pagePath: parsed.pagePath,
    priorMessages,
  });
  const routePlan = selectRoute(classification, { hasAi: config.configured, config });
  const [consent, conversation] = await Promise.all([
    userId ? optional(() => getUserConsent(userId), null) : null,
    userId && config.features.memory && config.features.persistentMemory
      ? optional(() => ensureConversation(userId, parsed.conversationId, latestUserText), null)
      : null,
  ]);
  const memoryConsent = Boolean(consent?.persistentMemoryEnabled);
  const effectiveShareBookings = Boolean(parsed.shareBookings || consent?.bookingSharingEnabled);
  const conversationId = conversation ? String(conversation._id) : undefined;
  const authContext = {
    userId,
    role,
    conversationId: conversationId || parsed.conversationId || null,
    shareBookings: effectiveShareBookings,
    memoryConsent,
    signal: requestSignal,
  };
  const respond = (result) => ({
    ...result,
    intent: classification.intent,
    language,
    conversationId,
    metrics,
  });
  const record = (fields) =>
    optional(() =>
      recordAiUsage({
        userId,
        requestHash,
        intent: classification.intent,
        latencyMs: Date.now() - started,
        ...fields,
      }),
    );
  const saveTurn = (message, evidence, route, model) =>
    conversationId && userId
      ? optional(() =>
          appendConversationTurn(userId, conversationId, {
            userMessage: latestUserText,
            assistantMessage: message,
            evidence,
            intent: classification.intent,
            route,
            model,
          }),
        )
      : undefined;

  verifyClient();
  if (routePlan.route.startsWith("direct_")) {
    const direct = await optional(
      () =>
        handleDirectIntent({
          classification,
          userMessage: latestUserText,
          language,
          authContext,
          emit,
          signal: requestSignal,
        }),
      null,
    );
    verifyClient();
    if (!direct) throw new HttpError(504, "The assistant could not complete the lookup in time.");
    await Promise.all([
      saveTurn(direct.message, direct.evidence, routePlan.route, direct.model),
      record({
        route: routePlan.route,
        model: direct.model,
        status: "ok",
        toolsUsed: direct.toolsUsed,
      }),
    ]);
    verifyClient();
    return respond({ ...direct, route: routePlan.route });
  }

  // Only a standalone, unauthenticated question is safe to reuse across conversations.
  const cKey =
    config.features.requestDeduplication &&
    !priorMessages.length &&
    canUsePublicCache(classification.intent, authContext)
      ? publicCacheKey(classification.intent, latestUserText, classification.pageService, language)
      : null;
  if (cKey) {
    const cached = await optional(() => getPublicCachedResponse(cKey), null);
    if (cached?.message) {
      await record({
        route: "cache",
        model: cached.model || "cache",
        cacheHit: true,
        status: "ok",
      });
      verifyClient();
      return respond({ ...cached, route: "cache", cacheHit: true });
    }
  }

  const health = config.configured
    ? await optional(() => getAiHealth(userId), { available: false, reason: "unavailable" })
    : { available: false, reason: config.enabled ? "not_configured" : "disabled" };
  const complex = routePlan.tier === "reasoning";
  const contextStarted = Date.now();
  const contextSignal = AbortSignal.any([
    requestSignal,
    AbortSignal.timeout(complex ? 2300 : 3500),
  ]);
  const onEmbeddingCall = () => {
    metrics.embeddingCalls++;
  };
  const sourceTypes = getAllowedSourceTypesForIntent(classification.intent);
  const wantsKnowledge = routePlan.useRag && config.features.rag && sourceTypes.length > 0;
  if (wantsKnowledge) emit?.({ type: "status", label: "Retrieving Fixit knowledge…" });
  const [ragChunks, memories] = await Promise.all([
    wantsKnowledge
      ? optional(
          () =>
            retrieveKnowledge(latestUserText, {
              limit: complex ? 2 : 3,
              sourceTypes,
              useEmbeddings: Boolean(health.available && config.models.embedding),
              signal: contextSignal,
              onEmbeddingCall,
            }),
          [],
          contextSignal,
        )
      : [],
    health.available && userId && memoryConsent && config.features.memory
      ? optional(
          () =>
            retrieveRelevantMemories(userId, latestUserText, {
              limit: 2,
              signal: contextSignal,
              onEmbeddingCall,
            }),
          [],
          contextSignal,
        )
      : [],
  ]);
  metrics.retrievalMs = Date.now() - contextStarted;

  async function deterministic(reason, label, retryAfter) {
    verifyClient();
    const budget = classification.budget || parseBudgetConstraint(latestUserText);
    const evidence = findMatchingServices(latestUserText, { budget })
      .slice(0, 3)
      .map(buildServiceEvidence);
    const text = humanizeInternalPaths(
      buildDeterministicFallback({
        message: latestUserText,
        intent: classification.intent,
        language,
        ragChunks,
        evidence,
        serviceName: classification.pageService,
      }),
    );
    await record({
      route: "fallback_deterministic",
      model: "deterministic",
      fallbackUsed: true,
      status: retryAfter ? "rate_limited" : "ok",
      ragChunks: ragChunks.length,
    });
    verifyClient();
    return respond({
      mode: "fallback",
      model: "deterministic",
      reason,
      retryAfter: retryAfter || null,
      message: label ? label + "\n\n" + text : text,
      evidence,
      sources: sanitizeSources(filterSupportingCitations(text, ragChunks)),
      route: "fallback_deterministic",
    });
  }

  verifyClient();
  if (!health.available) {
    return deterministic(health.reason || "unavailable", health.message, health.retryAfter);
  }

  const boundedChunks = ragChunks.slice(0, complex ? 2 : 3);
  const instruction = buildSystemInstruction({
    language,
    preferredLanguage: consent?.preferredLanguage || "auto",
    role,
    intent: classification.intent,
    responseStyle: classification.responseStyle || "standard",
    pagePath: parsed.pagePath,
    pageService: classification.pageService,
    summary: conversation?.summary,
    memories: memories.slice(0, 2),
    ragChunks: boundedChunks,
    shareBookings: effectiveShareBookings,
    compact: complex,
  });
  const baseContents = buildGeminiContents(parsed.messages, latestUserText, { compact: complex });
  const tools = routePlan.useTools
    ? getGeminiToolDeclarations().filter(
        ({ name }) =>
          ["search_services", "get_service_details", "compare_services"].includes(name) ||
          (classification.intent === "availability_inquiry" &&
            name === "check_service_availability"),
      )
    : [];
  let streamedAnswer = false;
  let activeRoute = routePlan.route;
  let fallbackFrom;
  const emitDelta = (text) => {
    if (!text || !emit || clientSignal?.aborted) return;
    streamedAnswer = true;
    metrics.firstTokenMs ??= Date.now() - (requestStartedMs ?? started);
    emit({ type: "delta", text });
  };

  async function attempt(tier, declarations, attemptDeadline) {
    const remaining = attemptDeadline - Date.now();
    if (remaining <= 0 || requestSignal.aborted)
      throw new HttpError(504, "The AI request timed out.");
    const attemptSignal = AbortSignal.any([requestSignal, AbortSignal.timeout(remaining)]);
    const contents = [...baseContents];
    const evidence = [];
    const toolsUsed = [];
    // One read-only tool round, then one final generation, with no same-model retries.
    const options = {
      tier,
      contents,
      systemInstruction: instruction,
      userId,
      signal: attemptSignal,
      retry: false,
      maxOutputTokens: tier === "reasoning" ? 480 : 600,
      onModelCall: () => {
        metrics.modelCalls++;
      },
    };
    for (let round = 0; round <= 1; round++) {
      verifyClient();
      const allowTools =
        round === 0 && declarations.length > 0 && attemptDeadline - Date.now() >= 5000;
      const stepOptions = {
        ...options,
        tools: allowTools ? declarations : undefined,
        toolMode: allowTools ? "AUTO" : "NONE",
      };
      const step = await untilAbort(async () => {
        if (!parsed.stream) return generateText(stepOptions);
        for await (const event of generateStream(stepOptions)) {
          if (event.type === "complete") return event;
          if (event.type === "delta" && !allowTools) emitDelta(event.text);
        }
      }, attemptSignal);
      verifyClient();
      const usage = step?.usage;
      metrics.inputTokens += usage?.inputTokens || 0;
      metrics.outputTokens += usage?.outputTokens || 0;
      metrics.thoughtsTokens += usage?.thoughtsTokens || 0;
      metrics.totalTokens +=
        usage?.totalTokens ?? (usage?.inputTokens || 0) + (usage?.outputTokens || 0);
      if (!allowTools || !step?.functionCalls?.length) {
        const text = step?.text?.trim().slice(0, 4000);
        if (!text) throw new HttpError(502, "Google Gemini could not finish an answer.");
        if (parsed.stream && allowTools) emitDelta(text);
        return { text, model: step.model, evidence, toolsUsed };
      }

      // Keep provider thought signatures while returning responses for every proposed call.
      const modelParts = [];
      const responseParts = [];
      const seen = new Set();
      for (const call of step.functionCalls) {
        const signature = call.name + ":" + JSON.stringify(call.args || {});
        let result = {
          ok: false,
          error: "Additional lookup skipped. Answer using verified context.",
        };
        if (
          !seen.has(signature) &&
          toolsUsed.length < Math.min(2, config.limits.maxToolCalls) &&
          declarations.some(({ name }) => name === call.name) &&
          attemptDeadline - Date.now() >= 3000
        ) {
          seen.add(signature);
          toolsUsed.push(call.name);
          emit?.({ type: "status", label: getToolStatusLabel(call.name) });
          const toolSignal = AbortSignal.any([attemptSignal, AbortSignal.timeout(1750)]);
          result = await optional(
            () =>
              executeTool(call.name, call.args, {
                ...authContext,
                signal: toolSignal,
              }),
            result,
            toolSignal,
          );
          evidence.push(...buildEvidenceFromTool(call.name, result));
        }
        modelParts.push(createPartFromFunctionCall(call.name, call.args || {}));
        responseParts.push(
          createPartFromFunctionResponse(
            call.id || call.name,
            call.name,
            result.ok ? result.data : { error: result.error },
          ),
        );
      }
      contents.push(
        { role: "model", parts: step.rawParts?.length ? step.rawParts : modelParts },
        { role: "user", parts: responseParts },
      );
    }
  }

  try {
    const result = await acquireAiLease(
      async () => {
        const finishBy = deadline - RESPONSE_BUFFER_MS;
        if (cKey) {
          const cached = await optional(() => getPublicCachedResponse(cKey), null);
          if (cached?.message) return { cached };
        }
        if (!complex) return attempt("fast", tools, finishBy);
        if (finishBy - Date.now() < FAST_FALLBACK_MS + 1500) {
          activeRoute = "gemini_fast_fallback";
          fallbackFrom = config.models.reasoning;
          return attempt("fast", [], finishBy);
        }
        const reasoningDeadline = Math.min(
          Date.now() + MAX_REASONING_MS,
          finishBy - FAST_FALLBACK_MS - 400,
        );
        try {
          return await attempt("reasoning", [], reasoningDeadline);
        } catch (error) {
          verifyClient();
          const recoverable =
            [502, 503, 504].includes(error?.status) || error?.name === "TimeoutError";
          if (
            !recoverable ||
            streamedAnswer ||
            requestSignal.aborted ||
            finishBy - Date.now() < FAST_FALLBACK_MS
          )
            throw error;
          activeRoute = "gemini_fast_fallback";
          fallbackFrom = config.models.reasoning;
          emit?.({ type: "status", label: "Trying the faster Gemini model…" });
          return attempt("fast", [], finishBy);
        }
      },
      requestSignal,
      2000,
      "high",
    );
    verifyClient();
    if (result.cached) {
      await record({ route: "cache", model: result.cached.model, cacheHit: true, status: "ok" });
      return respond({ ...result.cached, route: "cache", cacheHit: true });
    }
    const cleanText = humanizeInternalPaths(result.text);
    const payload = {
      mode: "ai",
      provider: "google",
      model: result.model,
      message: cleanText,
      evidence: result.evidence.slice(0, 6),
      sources: sanitizeSources(filterSupportingCitations(result.text, boundedChunks)),
      ...(fallbackFrom ? { fallbackFrom } : {}),
    };

    await Promise.all([
      cKey &&
      !fallbackFrom &&
      !result.evidence.some((e) => ["booking_card", "availability_card"].includes(e.type))
        ? optional(() =>
            setPublicCachedResponse(cKey, classification.intent, payload, result.model),
          )
        : undefined,
      saveTurn(result.text, payload.evidence, activeRoute, result.model),
      record({
        route: activeRoute,
        model: result.model,
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
        totalTokens: metrics.totalTokens,
        status: "ok",
        ragChunks: boundedChunks.length,
        memoryItems: memories.length,
        toolsUsed: result.toolsUsed,
        fallbackUsed: Boolean(fallbackFrom),
      }),
    ]);
    // Do not put another embedding request on the response's critical path.
    if (
      userId &&
      memoryConsent &&
      classification.intent === "maintenance_guidance" &&
      deadline - Date.now() >= 1000 &&
      !requestSignal.aborted
    ) {
      const memorySignal = AbortSignal.any([requestSignal, AbortSignal.timeout(650)]);
      await optional(
        () =>
          saveMemory(userId, {
            kind: "episodic",
            key: classification.pageService || "maintenance",
            content:
              "Asked about " +
              (classification.pageService || "home maintenance") +
              ": " +
              latestUserText.slice(0, 140),
            provenance: "conversation_inquiry",
            importance: 2,
            signal: memorySignal,
            withEmbedding: false,
          }),
        undefined,
        memorySignal,
      );
    }
    verifyClient();
    return respond({ ...payload, route: activeRoute });
  } catch (error) {
    verifyClient();
    if (error?.status === 429) {
      await record({ route: activeRoute, status: "rate_limited", errorCode: "429" });
      throw error;
    }
    if ([502, 503, 504].includes(error?.status) || error?.name === "TimeoutError") {
      // A done event replaces any partial answer already displayed with the explicitly labelled fallback.
      return deterministic("provider_error", "Gemini could not finish this reply in time.");
    }
    throw error;
  }
}
