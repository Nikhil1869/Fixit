import { getAiConfig } from "@/lib/ai/config";
import { detectPromptInjection, detectSafetyHazard } from "@/lib/ai/safety";
import { allCatalogServices, findMatchingServices, parseBudgetConstraint } from "@/lib/ai/fallback";
import { getServiceByName } from "@/data/homeservices";

const SERVICE_NAMES = allCatalogServices().map((s) => s.name);

export function extractServiceFromPage(pagePath) {
  const match = /^\/homeservices\/service\/([^/?#]+)/.exec(String(pagePath || ""));
  if (match) {
    try {
      return getServiceByName(decodeURIComponent(match[1]))?.name || null;
    } catch {
      return null;
    }
  }
  const bookingMatch = /[?&]service=([^&#]+)/.exec(String(pagePath || ""));
  if (bookingMatch) {
    try {
      return getServiceByName(decodeURIComponent(bookingMatch[1]))?.name || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function extractMentionedServicesFromHistory(messages = []) {
  const found = [];
  const seen = new Set();
  // Walk newest-to-oldest to find the most recently referenced catalog services.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = String(messages[i]?.content || "");
    const lower = text.toLowerCase();
    for (const name of SERVICE_NAMES) {
      const spaced = name
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .toLowerCase();
      if (!seen.has(name) && (lower.includes(name.toLowerCase()) || lower.includes(spaced))) {
        seen.add(name);
        found.push(name);
      }
    }
    if (found.length >= 4) break;
  }
  return found;
}

export function extractPreviousBudget(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== "user") continue;
    const budget = parseBudgetConstraint(messages[i].content);
    if (budget) return budget;
  }
  return null;
}

export function resolveFollowUp(latestText, priorMessages = [], pagePath = "") {
  const text = String(latestText || "").trim();
  const pageService = extractServiceFromPage(pagePath);
  const recentServices = extractMentionedServicesFromHistory(priorMessages);
  const previousBudget = extractPreviousBudget(priorMessages);

  if (
    /\b(which (?:one|service) is cheaper|cheaper option|lowest price|least expensive)\b/i.test(text)
  ) {
    return {
      type: "compare_cheaper",
      services: recentServices.slice(0, 4),
    };
  }
  const ordMatch =
    /\b(?:show (?:me )?|tell me about |pick |select )?(?:the )?(first|second|third|1st|2nd|3rd)(?: one| option| service)?\b/i.exec(
      text,
    );
  if (ordMatch && recentServices.length) {
    const idxMap = { first: 0, "1st": 0, second: 1, "2nd": 1, third: 2, "3rd": 2 };
    const assistantOnly = priorMessages.filter((m) => m.role === "assistant").slice(-1);
    const ordered = extractMentionedServicesFromHistory(assistantOnly).reverse();
    const list = ordered.length ? ordered : [...recentServices].reverse();
    const chosen = list[idxMap[ordMatch[1].toLowerCase()]];
    if (chosen) return { type: "select_option", service: chosen };
  }
  if (
    /\b(what (?:was|about) the service (?:you )?(?:recommended|suggested)|earlier service|previous recommendation)\b/i.test(
      text,
    )
  ) {
    const chosen = recentServices[0] || pageService;
    if (chosen) return { type: "recall_recommended", service: chosen };
  }
  if (
    /\b(only options? within my budget|strict(?:ly)? (?:within )?my budget|fit(?:s)? my budget)\b/i.test(
      text,
    ) &&
    previousBudget
  ) {
    return { type: "strict_budget_followup", budget: { ...previousBudget, mode: "strict" } };
  }
  if (/\b(what about tomorrow|tomorrow\??|any slots? tomorrow|available tomorrow)\b/i.test(text)) {
    const chosen = recentServices[0] || pageService;
    if (chosen) return { type: "availability_tomorrow", service: chosen };
  }
  if (
    /\b(available in the evening|evening slots?|after 5\s*pm|tonight|evening availability)\b/i.test(
      text,
    )
  ) {
    const chosen = recentServices[0] || pageService;
    if (chosen) return { type: "availability_evening", service: chosen };
  }
  return null;
}

export function classifyIntent(message, { pagePath = "", priorMessages = [] } = {}) {
  const text = String(message || "").trim();
  const lower = text.toLowerCase();
  const pageService = extractServiceFromPage(pagePath);

  if (detectSafetyHazard(text)) {
    return {
      intent: "emergency_safety",
      direct: true,
      responseStyle: "safety",
      confidence: 1,
      pageService,
    };
  }
  if (detectPromptInjection(text)) {
    return {
      intent: "unsupported",
      direct: true,
      responseStyle: "concise",
      confidence: 0.95,
      pageService,
    };
  }
  if (
    /^(hi|hello|hey|namaste|namaskaram|vanakkam|hii+|good (?:morning|afternoon|evening)|thanks|thank you|ok|okay|bye)[!. ]*$/i.test(
      text,
    )
  ) {
    return {
      intent: "greeting",
      direct: true,
      responseStyle: "concise",
      confidence: 0.98,
      pageService,
    };
  }

  const followUp = priorMessages.length ? resolveFollowUp(text, priorMessages, pagePath) : null;
  if (followUp) {
    return {
      intent: followUp.type.startsWith("availability")
        ? "availability_inquiry"
        : followUp.type === "strict_budget_followup"
          ? "service_discovery"
          : "follow_up",
      direct: true,
      followUp,
      budget: followUp.budget || null,
      responseStyle: "concise",
      confidence: 0.92,
      pageService: followUp.service || pageService,
    };
  }

  if (
    /\b(delete|cancel|reschedule|refund|pay|charge|book for me|confirm booking|create booking)\b/i.test(
      text,
    ) &&
    !/\b(how|can i|policy|when|where|late)\b/i.test(text)
  ) {
    return {
      intent: "booking_assistance",
      direct: true,
      responseStyle: "detailed",
      confidence: 0.85,
      pageService,
    };
  }
  if (/\b(compare|difference between|vs\.?|versus|better:)\b/i.test(text)) {
    const matches = findMatchingServices(text).slice(0, 4);
    return {
      intent: "service_comparison",
      direct: matches.length >= 2,
      responseStyle: "concise",
      confidence: 0.9,
      pageService,
      matchedServices: matches.map((s) => s.name),
    };
  }
  if (
    /\b(my booking|my bookings|previous booking|last booking|booking status|has my provider accepted|upcoming visit|my order|next visit)\b/i.test(
      text,
    )
  ) {
    return {
      intent: "booking_status",
      direct: true,
      responseStyle: "concise",
      confidence: 0.95,
      pageService,
    };
  }
  if (
    /\b(remember about me|what do you remember|saved memory|my preferences|saved preferences|what language do i prefer)\b/i.test(
      text,
    )
  ) {
    return {
      intent: "memory_query",
      direct: true,
      responseStyle: "concise",
      confidence: 0.9,
      pageService,
    };
  }
  if (
    /\b(plan|prioritize|sequence|tradeoffs?|trade-offs?|coordinate)\b/i.test(text) &&
    findMatchingServices(text).length >= 2
  ) {
    return {
      intent: "maintenance_guidance",
      complexPlanning: true,
      direct: false,
      responseStyle: "standard",
      confidence: 0.85,
      pageService,
    };
  }
  if (
    /\b(background checks?|verified|vetted|id checks?|licen[cs]es?|who will come|who comes|trust|safe to let|privacy|phone numbers?|address(?:es)? shared|share my)\b/i.test(
      text,
    )
  ) {
    return {
      intent: "provider_inquiry",
      direct: false,
      responseStyle: "detailed",
      confidence: 0.85,
      pageService,
    };
  }
  if (
    /\b(available|availability|open slot|open slots|free slot|times?\s+(?:tomorrow|today|on)|slots?\s+(?:tomorrow|today|for)|tomorrow|today)\b/i.test(
      text,
    ) &&
    /\b(slot|time|available|open|free|book|appointment|electrician|plumber|clean|ac|technician|barber|painter|carpenter)\b/i.test(
      text,
    )
  ) {
    return {
      intent: "availability_inquiry",
      direct: false,
      responseStyle: "concise",
      confidence: 0.85,
      pageService,
    };
  }
  if (
    /\b(cancel|cancellation|two hours|refund|payment|how does booking|become confirmed|pending|categories|all services|list services|reviews|ratings)\b/i.test(
      text,
    )
  ) {
    return {
      intent: "faq",
      direct: /\b(categories|all services|list services|reviews|ratings)\b/i.test(text),
      responseStyle: "standard",
      confidence: 0.88,
      pageService,
    };
  }

  const budget = parseBudgetConstraint(text);
  if (budget) {
    return {
      intent: "service_discovery",
      direct: true,
      budget,
      maxPriceInr: budget.maxPriceInr,
      responseStyle: "standard",
      confidence: 0.93,
      pageService,
    };
  }
  if (
    /\b(prices?|pricing|costs?|rates?|charges?|how much|kitna|kharcha|daam|estimates?|quotes?|guide|budget)\b/i.test(
      text,
    )
  ) {
    return {
      intent: "pricing_inquiry",
      direct: false,
      responseStyle: "standard",
      confidence: 0.85,
      pageService,
    };
  }
  if (
    /\b(which service|what service|recommend|suggest|find a|looking for|need someone|need a|who fixes|who does|chahiye)\b/i.test(
      text,
    ) &&
    !/\b(not cooling|leaking|dripping|clogged|humming|broken|repair|fix|chal nahi|kaam nahi)\b/i.test(
      lower,
    )
  ) {
    return {
      intent: "service_discovery",
      direct: false,
      responseStyle: "standard",
      confidence: 0.82,
      pageService,
    };
  }
  if (
    /\b(not cooling|leaking|dripping|clogged|humming|broken|repair|fix|washing machine|fridge|refrigerator|fan|tap|sink|ac|chimney|greasy|deep clean|pest|cockroach(?:es)?|paint|chal nahi|kaam nahi)\b/i.test(
      lower,
    )
  ) {
    return {
      intent: "maintenance_guidance",
      direct: false,
      responseStyle: "standard",
      confidence: 0.8,
      pageService,
    };
  }
  if (
    /\b(which service|what service|recommend|suggest|find a|looking for|need someone|need a|who fixes|who does|chahiye)\b/i.test(
      text,
    )
  ) {
    return {
      intent: "service_discovery",
      direct: false,
      responseStyle: "standard",
      confidence: 0.8,
      pageService,
    };
  }
  return {
    intent: "general_conversation",
    direct: false,
    responseStyle: "concise",
    confidence: 0.6,
    pageService,
  };
}

export function selectRoute(classification, { hasAi = true, config = getAiConfig() } = {}) {
  if (classification.intent === "emergency_safety") {
    return { route: "direct_safety", tier: null, useRag: false, useTools: false };
  }
  if (classification.intent === "unsupported") {
    return { route: "direct_refusal", tier: null, useRag: false, useTools: false };
  }
  if (classification.intent === "greeting") {
    return { route: "direct_greeting", tier: null, useRag: false, useTools: false };
  }
  if (
    classification.intent === "booking_assistance" ||
    (config.features.directCommands && classification.direct)
  ) {
    return { route: "direct_tool", tier: null, useRag: false, useTools: true };
  }
  if (!hasAi) {
    return { route: "fallback_deterministic", tier: null, useRag: true, useTools: false };
  }
  if (
    config.features.modelRouting &&
    config.features.interactiveReasoning &&
    classification.complexPlanning &&
    config.models.fast !== config.models.reasoning
  ) {
    return {
      route: "gemini_reasoning",
      tier: "reasoning",
      useRag: true,
      useTools: false,
    };
  }
  return {
    route: "rag_gemini_lite",
    tier: "fast",
    useRag: classification.intent !== "general_conversation",
    useTools:
      config.features.toolCalling &&
      [
        "availability_inquiry",
        "service_discovery",
        "maintenance_guidance",
        "service_comparison",
      ].includes(classification.intent),
  };
}
