import "server-only";
import { z } from "zod";
import { createPartFromFunctionCall, createPartFromFunctionResponse } from "@google/genai";
import { HttpError } from "@/lib/http";
import { getAiConfig } from "@/lib/ai/config";
import { generateStream, generateText } from "@/lib/ai/gateway";
import {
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

export async function runAgentHarness(
  input,
  { userId = null, role = "guest", signal = null, emit = null } = {},
) {
  const started = Date.now();
  const config = getAiConfig();
  const parsed = chatRequestSchema.parse(input);
  const latestUserText = parsed.messages.at(-1).content;
  const requestHash = hashDigest(`${userId || "guest"}:${latestUserText}`);

  if (containsSecret(latestUserText)) {
    await recordAiUsage({
      userId,
      requestHash,
      status: "error",
      errorCode: "secret_blocked",
      latencyMs: Date.now() - started,
    });
    throw new HttpError(400, "Please remove credentials or connection strings before sending.");
  }

  const language = detectLanguage(latestUserText);
  const consent = userId ? await getUserConsent(userId).catch(() => null) : null;
  const memoryConsent = Boolean(consent?.persistentMemoryEnabled);
  const effectiveShareBookings = Boolean(parsed.shareBookings || consent?.bookingSharingEnabled);
  const priorMessages = parsed.messages.slice(0, -1);
  const classification = classifyIntent(latestUserText, {
    pagePath: parsed.pagePath,
    priorMessages,
  });
  const authContext = {
    userId,
    role,
    conversationId: parsed.conversationId || null,
    shareBookings: effectiveShareBookings,
    memoryConsent,
  };

  let conversation = null;
  if (userId && config.features.memory && config.features.persistentMemory) {
    conversation = await ensureConversation(userId, parsed.conversationId, latestUserText).catch(
      () => null,
    );
    if (conversation) authContext.conversationId = String(conversation._id);
  }

  const health = await getAiHealth(userId).catch(() => ({
    available: false,
    mode: "unavailable",
  }));
  const routePlan = selectRoute(classification, {
    hasAi: Boolean(config.configured && health.available),
    config,
  });

  // Direct deterministic execution (greeting, safety, guardrails, exact commands, follow-ups).
  if (
    routePlan.route === "direct_greeting" ||
    routePlan.route === "direct_safety" ||
    routePlan.route === "direct_refusal" ||
    routePlan.route === "direct_tool"
  ) {
    const direct = await handleDirectIntent({
      classification,
      userMessage: latestUserText,
      language,
      authContext,
      emit,
      signal,
    });
    if (conversation && userId) {
      await appendConversationTurn(userId, String(conversation._id), {
        userMessage: latestUserText,
        assistantMessage: direct.message,
        evidence: direct.evidence,
        intent: classification.intent,
        route: routePlan.route,
        model: direct.model,
      }).catch(() => {});
    }
    await recordAiUsage({
      userId,
      requestHash,
      intent: classification.intent,
      route: routePlan.route,
      model: direct.model,
      latencyMs: Date.now() - started,
      fallbackUsed: direct.mode === "fallback",
      status: "ok",
      toolsUsed: direct.toolsUsed,
    });
    return {
      ...direct,
      intent: classification.intent,
      route: routePlan.route,
      language,
      conversationId: conversation ? String(conversation._id) : undefined,
    };
  }

  // Retrieve authoritative RAG context (intent-filtered) & user-approved memories.
  let ragChunks = [];
  const allowedSourceTypes = getAllowedSourceTypesForIntent(classification.intent);
  if (routePlan.useRag && config.features.rag && allowedSourceTypes.length > 0) {
    emit?.({ type: "status", label: "Retrieving Fixit knowledge…" });
    ragChunks = await retrieveKnowledge(latestUserText, {
      limit: 4,
      sourceTypes: allowedSourceTypes,
      useEmbeddings: Boolean(health.available && config.models.embedding),
      signal,
    }).catch(() => []);
  }

  let memories = [];
  if (userId && memoryConsent && config.features.memory) {
    memories = await retrieveRelevantMemories(userId, latestUserText, { limit: 3, signal }).catch(
      () => [],
    );
  }

  // Public non-personalized response cache (never caches authenticated user responses).
  const cacheEligible = canUsePublicCache(classification.intent, authContext);
  const cKey = cacheEligible
    ? publicCacheKey(classification.intent, latestUserText, classification.pageService, language)
    : null;
  if (cKey && config.features.requestDeduplication) {
    const cached = await getPublicCachedResponse(cKey);
    if (cached?.message) {
      await recordAiUsage({
        userId,
        requestHash,
        intent: classification.intent,
        route: "cache",
        model: cached.model || "cache",
        latencyMs: Date.now() - started,
        cacheHit: true,
        status: "ok",
        ragChunks: ragChunks.length,
      });
      return {
        ...cached,
        mode: cached.mode || "ai",
        intent: classification.intent,
        route: "cache",
        cacheHit: true,
        language,
        conversationId: conversation ? String(conversation._id) : undefined,
      };
    }
  }

  // Deterministic fallback when Gemini is unconfigured, disabled, or quota-exhausted.
  if (!config.configured || !health.available) {
    const budget = classification.budget || parseBudgetConstraint(latestUserText);
    const matched = findMatchingServices(latestUserText, { budget }).slice(0, 3);
    const evidence = matched.map(buildServiceEvidence);
    const fallbackMessage = humanizeInternalPaths(
      buildDeterministicFallback({
        intent: classification.intent,
        language,
        ragChunks,
        evidence,
        serviceName: classification.pageService,
      }),
    );
    const finalMessage =
      health.mode === "limit_reached" || health.mode === "degraded"
        ? `${health.message}\n\n${fallbackMessage}`
        : fallbackMessage;
    await recordAiUsage({
      userId,
      requestHash,
      intent: classification.intent,
      route: "fallback_deterministic",
      model: "deterministic",
      latencyMs: Date.now() - started,
      fallbackUsed: true,
      status: health.mode === "limit_reached" ? "rate_limited" : "ok",
      ragChunks: ragChunks.length,
    });
    return {
      mode: "fallback",
      reason: health.reason || "unavailable",
      retryAfter: health.retryAfter || null,
      message: finalMessage,
      evidence,
      sources: sanitizeSources(filterSupportingCitations(finalMessage, ragChunks)),
      intent: classification.intent,
      route: "fallback_deterministic",
      language,
      conversationId: conversation ? String(conversation._id) : undefined,
    };
  }

  // Gemini execution with bounded tool loop.
  const systemInstruction = buildSystemInstruction({
    language,
    preferredLanguage: consent?.preferredLanguage || "auto",
    role,
    intent: classification.intent,
    responseStyle: classification.responseStyle || "standard",
    pagePath: parsed.pagePath,
    pageService: classification.pageService,
    summary: conversation?.summary || "",
    memories,
    ragChunks,
    shareBookings: effectiveShareBookings,
  });
  const contents = buildGeminiContents(parsed.messages, latestUserText);
  const tools = routePlan.useTools
    ? getGeminiToolDeclarations({ includePrivate: Boolean(userId) })
    : [];
  const evidence = [];
  const toolsUsed = [];
  const seenCalls = new Set();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let activeModel = routePlan.tier === "fast" ? config.models.fast : config.models.reasoning;
  let finalText = "";
  const deadline = Date.now() + config.limits.requestTimeoutMs;
  const maxSteps = Math.min(config.limits.maxToolCalls, 5);

  try {
    for (let step = 0; step <= maxSteps; step += 1) {
      if (Date.now() >= deadline || signal?.aborted) {
        throw new HttpError(504, "The AI request timed out or was cancelled.");
      }
      const allowTools = tools.length > 0 && step < maxSteps;
      let stepResult;
      if ((parsed.stream && step === maxSteps - 1) || (parsed.stream && !allowTools)) {
        let streamed = "";
        for await (const event of generateStream({
          tier: routePlan.tier || "reasoning",
          contents,
          systemInstruction,
          tools: allowTools ? tools : undefined,
          toolMode: allowTools ? "AUTO" : "NONE",
          userId,
          signal,
        })) {
          if (event.type === "delta") {
            streamed += event.text;
            emit?.({ type: "delta", text: event.text });
          } else if (event.type === "complete") {
            stepResult = event;
          }
        }
        if (!stepResult) {
          stepResult = {
            model: activeModel,
            text: streamed.trim(),
            functionCalls: [],
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          };
        }
      } else {
        stepResult = await generateText({
          tier: routePlan.tier || "reasoning",
          contents,
          systemInstruction,
          tools: allowTools ? tools : undefined,
          toolMode: allowTools ? "AUTO" : "NONE",
          userId,
          signal,
        });
      }

      activeModel = stepResult.model || activeModel;
      totalInputTokens += stepResult.usage?.inputTokens || 0;
      totalOutputTokens += stepResult.usage?.outputTokens || 0;

      if (!stepResult.functionCalls?.length || !allowTools) {
        finalText = (stepResult.text || "").trim().slice(0, 4000);
        if (parsed.stream && finalText && allowTools) {
          emit?.({ type: "delta", text: finalText });
        }
        break;
      }

      const callsToRun = stepResult.functionCalls.slice(
        0,
        Math.max(1, maxSteps - toolsUsed.length),
      );
      const modelParts = [];
      const responseParts = [];
      let looped = false;
      for (const call of callsToRun) {
        const sig = hashDigest(`${call.name}:${JSON.stringify(call.args || {})}`);
        if (seenCalls.has(sig)) {
          looped = true;
          continue;
        }
        seenCalls.add(sig);
        emit?.({ type: "status", label: getToolStatusLabel(call.name) });
        toolsUsed.push(call.name);
        const result = await executeTool(call.name, call.args, authContext);
        evidence.push(...buildEvidenceFromTool(call.name, result));
        modelParts.push(createPartFromFunctionCall(call.name, call.args || {}));
        responseParts.push(
          createPartFromFunctionResponse(
            call.id || call.name,
            call.name,
            result.ok ? result.data : { error: result.error },
          ),
        );
      }
      if (looped && !responseParts.length) {
        break;
      }
      // Preserve rawParts when provided so Gemini thought signatures on tool calls stay intact.
      const nextModelParts =
        Array.isArray(stepResult.rawParts) && stepResult.rawParts.length > 0
          ? stepResult.rawParts
          : modelParts;
      contents.push({ role: "model", parts: nextModelParts });
      contents.push({ role: "user", parts: responseParts });
    }

    if (!finalText) {
      throw new HttpError(502, "Google Gemini could not finish an answer. Please try again.");
    }

    const cleanText = humanizeInternalPaths(finalText);
    const sources = sanitizeSources(filterSupportingCitations(finalText, ragChunks));
    const payload = {
      mode: "ai",
      model: activeModel,
      message: cleanText,
      evidence: evidence.slice(0, 6),
      sources,
    };

    if (
      cKey &&
      !evidence.some((e) => e.type === "booking_card" || e.type === "availability_card")
    ) {
      await setPublicCachedResponse(cKey, classification.intent, payload, activeModel);
    }

    if (conversation && userId) {
      await appendConversationTurn(userId, String(conversation._id), {
        userMessage: latestUserText,
        assistantMessage: finalText,
        evidence: payload.evidence,
        intent: classification.intent,
        route: routePlan.route,
        model: activeModel,
      }).catch(() => {});
    }

    if (userId && memoryConsent && classification.intent === "maintenance_guidance") {
      await saveMemory(userId, {
        kind: "episodic",
        key: classification.pageService || "maintenance",
        content: `Asked about ${classification.pageService || "home maintenance"}: ${latestUserText.slice(0, 140)}`,
        provenance: "conversation_inquiry",
        importance: 2,
        signal,
      }).catch(() => {});
    }

    await recordAiUsage({
      userId,
      requestHash,
      intent: classification.intent,
      route: routePlan.route,
      model: activeModel,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      latencyMs: Date.now() - started,
      status: "ok",
      ragChunks: ragChunks.length,
      memoryItems: memories.length,
      toolsUsed,
    });

    return {
      ...payload,
      intent: classification.intent,
      route: routePlan.route,
      language,
      conversationId: conversation ? String(conversation._id) : undefined,
    };
  } catch (error) {
    // Graceful degradation on quota exhaustion / provider outages (never faking AI).
    if (error?.status === 429 || error?.status === 503 || error?.status === 504) {
      await recordAiUsage({
        userId,
        requestHash,
        intent: classification.intent,
        route: routePlan.route,
        model: activeModel,
        latencyMs: Date.now() - started,
        fallbackUsed: true,
        status: error.status === 429 ? "rate_limited" : "error",
        errorCode: String(error.status),
        ragChunks: ragChunks.length,
        toolsUsed,
      });
      if (error.status === 429) {
        throw error;
      }
      const matched = findMatchingServices(latestUserText).slice(0, 3);
      return {
        mode: "fallback",
        reason: "provider_error",
        message: `${error.message}\n\n${buildDeterministicFallback({
          message: latestUserText,
          intent: classification.intent,
          language,
          ragChunks,
          evidence: matched.map(buildServiceEvidence),
          serviceName: classification.pageService,
        })}`,
        evidence: matched.map(buildServiceEvidence),
        sources: ragChunks.map((c) => ({
          sourceId: c.sourceId,
          title: c.title,
          href: c.metadata?.href,
        })),
        intent: classification.intent,
        route: "fallback_deterministic",
        language,
        conversationId: conversation ? String(conversation._id) : undefined,
      };
    }
    await recordAiUsage({
      userId,
      requestHash,
      intent: classification.intent,
      route: routePlan.route,
      model: activeModel,
      latencyMs: Date.now() - started,
      status: signal?.aborted ? "aborted" : "error",
      errorCode: String(error?.status || "error"),
      toolsUsed,
    });
    throw error;
  }
}
