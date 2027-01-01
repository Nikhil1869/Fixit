import "server-only";
import { z } from "zod";
import { Type } from "@google/genai";
import {
  formatPriceRange,
  getAllServiceCategories,
  getServiceByName,
  getServicesByCategory,
} from "@/data/homeservices";
import { availableDates, availableSlots } from "@/lib/availability";
import { requireUser } from "@/lib/current-user";
import { GET as getBookings } from "@/app/api/bookings/route";
import { User } from "@/model/user-model";
import { dbConnect } from "@/lib/mongo";
import { recordToolAudit } from "@/lib/ai/quota";
import { getUserConsent, retrieveRelevantMemories } from "@/lib/ai/memory";
import { retrieveKnowledge } from "@/lib/ai/rag";
import {
  allCatalogServices,
  checkServiceAgainstBudget,
  findMatchingServices,
} from "@/lib/ai/fallback";
import { buildBookingHref, buildServiceHref } from "@/lib/ai/links";

const SERVICE_NAMES = allCatalogServices().map((s) => s.name);
const CATEGORY_NAMES = getAllServiceCategories();
const serviceEnum = z.enum(SERVICE_NAMES);

const serviceCardSchema = z.object({
  service: z.string(),
  title: z.string(),
  category: z.string(),
  description: z.string(),
  priceRange: z.string().nullable(),
  unit: z.string(),
  note: z.string(),
  budgetFit: z.string().nullable().optional(),
  href: z.string(),
  bookingHref: z.string(),
});

const label = (name) =>
  String(name || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

function toServiceCard(service, budgetFit = null) {
  const category =
    service.category ||
    CATEGORY_NAMES.find((c) => getServicesByCategory(c).some((s) => s.name === service.name)) ||
    "";
  return {
    service: service.name,
    title: label(service.name),
    category: label(category),
    description: service.description,
    priceRange: formatPriceRange(service.priceGuide),
    unit: service.priceGuide?.unit || "",
    note: service.priceGuide?.note || "",
    budgetFit,
    href: buildServiceHref(service.name) || "/homeservices",
    bookingHref: buildBookingHref(service.name) || "/homeservices",
  };
}

function withTimeout(promise, ms = 6000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Tool execution timed out")), ms);
      promise.finally?.(() => clearTimeout(timer));
    }),
  ]);
}

const TOOL_DEFS = {
  search_services: {
    statusLabel: "Searching Fixit services…",
    requiresAuth: false,
    role: "any",
    inputSchema: z
      .object({
        query: z.string().trim().min(1).max(200),
        category: z.enum(CATEGORY_NAMES).optional(),
        minPriceInr: z.number().int().min(1).max(100000).optional(),
        maxPriceInr: z.number().int().min(1).max(100000).optional(),
        strictBudget: z.boolean().optional(),
      })
      .strict(),
    outputSchema: z.object({
      services: z.array(serviceCardSchema),
      withinBudget: z.array(serviceCardSchema).optional(),
      potentiallyWithinBudget: z.array(serviceCardSchema).optional(),
      count: z.number(),
    }),
    declaration: {
      name: "search_services",
      description:
        "Search authoritative Fixit services by keyword, category, and optional indicative INR min/max budget. Separates services wholly within budget from those whose max may exceed it.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING },
          category: { type: Type.STRING, enum: CATEGORY_NAMES },
          minPriceInr: { type: Type.INTEGER },
          maxPriceInr: { type: Type.INTEGER },
          strictBudget: { type: Type.BOOLEAN },
        },
        required: ["query"],
      },
    },
    async run(args) {
      const budget =
        args.minPriceInr != null || args.maxPriceInr != null
          ? {
              minPriceInr: args.minPriceInr ?? null,
              maxPriceInr: args.maxPriceInr ?? null,
              minInclusive: true,
              maxInclusive: true,
              mode: args.strictBudget ? "strict" : "standard",
            }
          : null;
      const matches = findMatchingServices(args.query, {
        category: args.category || null,
        budget,
      }).slice(0, 8);
      const withinBudget = [];
      const potentiallyWithinBudget = [];
      for (const svc of matches) {
        const fit = budget ? checkServiceAgainstBudget(svc, budget) : null;
        const card = toServiceCard(svc, fit);
        if (fit === "potentially_within_budget") potentiallyWithinBudget.push(card);
        else withinBudget.push(card);
      }
      const combined = [...withinBudget, ...potentiallyWithinBudget].slice(0, 6);
      return {
        services: combined,
        withinBudget,
        potentiallyWithinBudget,
        count: combined.length,
      };
    },
  },
  get_service_details: {
    statusLabel: "Loading service details…",
    requiresAuth: false,
    role: "any",
    inputSchema: z.object({ service: serviceEnum }).strict(),
    outputSchema: z.object({
      service: serviceCardSchema,
      slotDurationMinutes: z.number(),
      timingPolicy: z.string(),
      checksAndPrivacy: z.string(),
    }),
    declaration: {
      name: "get_service_details",
      description:
        "Get exact catalog description, indicative price guide, timing, and privacy rules for one service.",
      parameters: {
        type: Type.OBJECT,
        properties: { service: { type: Type.STRING, enum: SERVICE_NAMES } },
        required: ["service"],
      },
    },
    async run(args) {
      const svc = getServiceByName(args.service);
      if (!svc) return { error: "Service not found in catalog." };
      return {
        service: toServiceCard(svc),
        slotDurationMinutes: 60,
        timingPolicy:
          "Each slot books a 60-minute visit in Asia/Kolkata. Larger jobs may take extra time and require a separate arrangement agreed after acceptance.",
        checksAndPrivacy:
          "Providers register themselves without background, ID, or license checks in this demo. Pending requests only share service, date, time, and city; phone, email, address, and optional PIN code are shared only after acceptance, when the customer sees the provider's username, phone, and email in Dashboard.",
      };
    },
  },
  compare_services: {
    statusLabel: "Comparing Fixit services…",
    requiresAuth: false,
    role: "any",
    inputSchema: z.object({ services: z.array(serviceEnum).min(2).max(4) }).strict(),
    outputSchema: z.object({ comparison: z.array(serviceCardSchema) }),
    declaration: {
      name: "compare_services",
      description:
        "Compare 2 to 4 Fixit catalog services side by side (description, indicative guide, notes).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          services: {
            type: Type.ARRAY,
            items: { type: Type.STRING, enum: SERVICE_NAMES },
          },
        },
        required: ["services"],
      },
    },
    async run(args) {
      const unique = [...new Set(args.services)];
      const comparison = unique
        .map((name) => getServiceByName(name))
        .filter(Boolean)
        .map(toServiceCard);
      return { comparison };
    },
  },
  get_service_categories: {
    statusLabel: "Listing service categories…",
    requiresAuth: false,
    role: "any",
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({
      categories: z.array(
        z.object({ category: z.string(), title: z.string(), services: z.array(z.string()) }),
      ),
    }),
    declaration: {
      name: "get_service_categories",
      description: "Return all verified Fixit service categories and the services in each.",
      parameters: { type: Type.OBJECT, properties: {} },
    },
    async run() {
      return {
        categories: CATEGORY_NAMES.map((category) => ({
          category,
          title: label(category),
          services: getServicesByCategory(category).map((s) => s.name),
        })),
      };
    },
  },
  get_provider_details: {
    statusLabel: "Checking provider disclosure info…",
    requiresAuth: false,
    role: "any",
    inputSchema: z.object({ service: serviceEnum }).strict(),
    outputSchema: z.object({
      service: z.string(),
      registeredProvidersCount: z.number(),
      verificationStatus: z.string(),
      disclosurePolicy: z.string(),
    }),
    declaration: {
      name: "get_provider_details",
      description:
        "Return non-personal aggregate provider count and verification/disclosure policy for a service (never returns personal provider contact details).",
      parameters: {
        type: Type.OBJECT,
        properties: { service: { type: Type.STRING, enum: SERVICE_NAMES } },
        required: ["service"],
      },
    },
    async run(args) {
      await dbConnect();
      const count = await User.countDocuments({ service: args.service });
      return {
        service: args.service,
        registeredProvidersCount: count,
        verificationStatus:
          "Providers are self-registered; this demo does not run background, ID, or trade-license verification.",
        disclosurePolicy:
          "A provider's username, phone number, and email are shown to the customer on Dashboard only after the provider accepts the booking.",
      };
    },
  },
  check_service_availability: {
    statusLabel: "Checking live availability…",
    requiresAuth: false,
    role: "any",
    inputSchema: z
      .object({
        service: serviceEnum,
        date: z.iso.date().optional(),
      })
      .strict(),
    outputSchema: z.object({
      service: z.string(),
      timezone: z.string(),
      snapshotOnly: z.boolean(),
      date: z.string().optional(),
      slots: z.array(z.object({ time: z.string(), providers: z.number() })).optional(),
      nextOpenDate: z.string().nullable().optional(),
      openDatesCount: z.number().optional(),
    }),
    declaration: {
      name: "check_service_availability",
      description:
        "Check live aggregate open slots for a service on a YYYY-MM-DD date, or find the next open date when date is omitted. Only call when user asks about times/dates/availability.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          service: { type: Type.STRING, enum: SERVICE_NAMES },
          date: { type: Type.STRING },
        },
        required: ["service"],
      },
    },
    async run(args) {
      if (args.date) {
        const slots = await availableSlots(args.service, args.date);
        return {
          service: args.service,
          date: args.date,
          slots,
          timezone: "Asia/Kolkata",
          snapshotOnly: true,
        };
      }
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
        new Date(),
      );
      const maxDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
        new Date(Date.now() + 30 * 86_400_000),
      );
      const range = await availableDates(args.service, today, maxDate);
      return {
        service: args.service,
        timezone: "Asia/Kolkata",
        snapshotOnly: true,
        nextOpenDate: range.nextOpenDate,
        openDatesCount: range.openDates.length,
        slots: range.nextOpenDate ? await availableSlots(args.service, range.nextOpenDate) : [],
        date: range.nextOpenDate || undefined,
      };
    },
  },
  get_booking_status: {
    statusLabel: "Checking your booking status…",
    requiresAuth: true,
    role: "customer",
    requiresBookingConsent: true,
    inputSchema: z.object({ service: serviceEnum.optional() }).strict(),
    outputSchema: z.object({
      bookings: z.array(
        z.object({
          service: z.string(),
          date: z.string(),
          time: z.string(),
          status: z.string(),
        }),
      ),
      hasMore: z.boolean(),
      note: z.string(),
    }),
    declaration: {
      name: "get_booking_status",
      description:
        "Read the signed-in customer's latest bookings (status summary only, no other user's data). Requires explicit booking sharing permission.",
      parameters: {
        type: Type.OBJECT,
        properties: { service: { type: Type.STRING, enum: SERVICE_NAMES } },
      },
    },
    async run(args) {
      await requireUser("customer");
      const res = await getBookings(new Request("http://internal/api/bookings?scope=mine"));
      if (!res.ok) throw new Error("Unable to read bookings.");
      const data = await res.json();
      const filtered = args.service
        ? data.bookings.filter((b) => b.service === args.service)
        : data.bookings;
      return {
        bookings: filtered.map((b) => ({
          service: b.service,
          date: new Date(b.date).toISOString().slice(0, 10),
          time: b.time,
          status: b.status,
        })),
        hasMore: Boolean(data.nextCursor),
        note: "Latest 20 bookings by creation (Asia/Kolkata). Open Dashboard (/profile_cu) for full history.",
      };
    },
  },
  get_user_bookings: {
    statusLabel: "Fetching your bookings…",
    requiresAuth: true,
    role: "customer",
    requiresBookingConsent: true,
    inputSchema: z
      .object({
        status: z.enum(["pending", "accepted", "in_progress", "completed", "cancelled"]).optional(),
      })
      .strict(),
    outputSchema: z.object({
      bookings: z.array(
        z.object({
          service: z.string(),
          date: z.string(),
          time: z.string(),
          status: z.string(),
        }),
      ),
      hasMore: z.boolean(),
      note: z.string(),
    }),
    declaration: {
      name: "get_user_bookings",
      description:
        "List the signed-in customer's own bookings optionally filtered by status. Requires explicit booking sharing permission.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          status: {
            type: Type.STRING,
            enum: ["pending", "accepted", "in_progress", "completed", "cancelled"],
          },
        },
      },
    },
    async run(args) {
      await requireUser("customer");
      const query = new URLSearchParams({ scope: "mine" });
      if (args.status) query.set("status", args.status);
      const res = await getBookings(new Request(`http://internal/api/bookings?${query}`));
      if (!res.ok) throw new Error("Unable to read bookings.");
      const data = await res.json();
      return {
        bookings: data.bookings.map((b) => ({
          service: b.service,
          date: new Date(b.date).toISOString().slice(0, 10),
          time: b.time,
          status: b.status,
        })),
        hasMore: Boolean(data.nextCursor),
        note: "Latest 20 bookings by creation (Asia/Kolkata). Open Dashboard (/profile_cu) for complete records.",
      };
    },
  },
  get_booking_history: {
    statusLabel: "Checking your booking history…",
    requiresAuth: true,
    role: "customer",
    requiresBookingConsent: true,
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({
      bookings: z.array(
        z.object({
          service: z.string(),
          date: z.string(),
          time: z.string(),
          status: z.string(),
          transitions: z.number(),
        }),
      ),
      hasMore: z.boolean(),
    }),
    declaration: {
      name: "get_booking_history",
      description:
        "Read the signed-in customer's recent booking history and transition count. Requires booking sharing consent.",
      parameters: { type: Type.OBJECT, properties: {} },
    },
    async run() {
      await requireUser("customer");
      const res = await getBookings(new Request("http://internal/api/bookings?scope=mine"));
      if (!res.ok) throw new Error("Unable to read booking history.");
      const data = await res.json();
      return {
        bookings: data.bookings.map((b) => ({
          service: b.service,
          date: new Date(b.date).toISOString().slice(0, 10),
          time: b.time,
          status: b.status,
          transitions: Array.isArray(b.history) ? b.history.length : 0,
        })),
        hasMore: Boolean(data.nextCursor),
      };
    },
  },
  get_service_reviews: {
    statusLabel: "Checking reviews…",
    requiresAuth: false,
    role: "any",
    inputSchema: z.object({ service: serviceEnum }).strict(),
    outputSchema: z.object({ supported: z.boolean(), service: z.string(), message: z.string() }),
    declaration: {
      name: "get_service_reviews",
      description: "Check whether customer reviews or ratings exist for a service.",
      parameters: {
        type: Type.OBJECT,
        properties: { service: { type: Type.STRING, enum: SERVICE_NAMES } },
        required: ["service"],
      },
    },
    async run(args) {
      return {
        supported: false,
        service: args.service,
        message: "Customer reviews and star ratings are not implemented in this Fixit demo.",
      };
    },
  },
  get_faq_answer: {
    statusLabel: "Retrieving Fixit policy…",
    requiresAuth: false,
    role: "any",
    inputSchema: z.object({ question: z.string().trim().min(1).max(200) }).strict(),
    outputSchema: z.object({
      answers: z.array(z.object({ sourceId: z.string(), title: z.string(), content: z.string() })),
    }),
    declaration: {
      name: "get_faq_answer",
      description:
        "Retrieve authoritative Fixit policy, FAQ, pricing, cancellation, or safety guidance.",
      parameters: {
        type: Type.OBJECT,
        properties: { question: { type: Type.STRING } },
        required: ["question"],
      },
    },
    async run(args) {
      const hits = await retrieveKnowledge(args.question, {
        limit: 3,
        sourceTypes: ["policy", "faq", "booking_guide", "safety"],
        useEmbeddings: false,
      });
      return {
        answers: hits.map(({ sourceId, title, content }) => ({ sourceId, title, content })),
      };
    },
  },
  retrieve_relevant_memories: {
    statusLabel: "Checking your saved preferences…",
    requiresAuth: true,
    role: "any",
    requiresMemoryConsent: true,
    inputSchema: z.object({ query: z.string().trim().min(1).max(200) }).strict(),
    outputSchema: z.object({
      memories: z.array(
        z.object({ kind: z.string(), content: z.string(), provenance: z.string() }),
      ),
    }),
    declaration: {
      name: "retrieve_relevant_memories",
      description: "Retrieve the signed-in user's own consent-approved saved AI memories.",
      parameters: {
        type: Type.OBJECT,
        properties: { query: { type: Type.STRING } },
        required: ["query"],
      },
    },
    async run(args, ctx) {
      const items = await retrieveRelevantMemories(ctx.userId, args.query, { limit: 4 });
      return {
        memories: items.map(({ kind, content, provenance }) => ({ kind, content, provenance })),
      };
    },
  },
  get_user_preferences: {
    statusLabel: "Reading your preferences…",
    requiresAuth: true,
    role: "any",
    requiresMemoryConsent: true,
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({
      preferredLanguage: z.string(),
      preferredWindows: z.array(z.string()),
      preferredServices: z.array(z.string()),
      communicationPreference: z.string(),
    }),
    declaration: {
      name: "get_user_preferences",
      description: "Read the signed-in user's saved AI language, window, and service preferences.",
      parameters: { type: Type.OBJECT, properties: {} },
    },
    async run(_args, ctx) {
      const consent = await getUserConsent(ctx.userId);
      return {
        preferredLanguage: consent.preferredLanguage,
        preferredWindows: consent.preferredWindows,
        preferredServices: consent.preferredServices,
        communicationPreference: consent.communicationPreference,
      };
    },
  },
};

export function getGeminiToolDeclarations({ includePrivate = false } = {}) {
  return Object.values(TOOL_DEFS)
    .filter((def) => includePrivate || !def.requiresAuth)
    .map((def) => def.declaration);
}

export function getToolStatusLabel(name) {
  return TOOL_DEFS[name]?.statusLabel || "Looking up information…";
}

export async function executeTool(
  name,
  rawArgs,
  ctx = {
    userId: null,
    role: "guest",
    conversationId: null,
    shareBookings: false,
    memoryConsent: false,
  },
) {
  const started = Date.now();
  const def = Object.hasOwn(TOOL_DEFS, name) ? TOOL_DEFS[name] : null;
  if (!def) {
    await recordToolAudit({
      userId: ctx.userId,
      conversationId: ctx.conversationId,
      toolName: name,
      role: ctx.role || "guest",
      authorized: false,
      status: "denied",
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      error: "This tool is not permitted. Assistant tools are read-only.",
    };
  }

  if (def.requiresAuth && !ctx.userId) {
    await recordToolAudit({
      userId: null,
      conversationId: ctx.conversationId,
      toolName: name,
      role: "guest",
      authorized: false,
      status: "denied",
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      error: "Please sign in as a customer to view your personal records.",
    };
  }
  if (def.role === "customer" && ctx.role !== "customer") {
    await recordToolAudit({
      userId: ctx.userId,
      conversationId: ctx.conversationId,
      toolName: name,
      role: ctx.role || "guest",
      authorized: false,
      status: "denied",
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      error: "Customer account required for this lookup.",
    };
  }
  if (def.requiresBookingConsent && !ctx.shareBookings) {
    await recordToolAudit({
      userId: ctx.userId,
      conversationId: ctx.conversationId,
      toolName: name,
      role: ctx.role || "guest",
      authorized: false,
      status: "denied",
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      error: "Booking sharing is off. Enable it in Privacy & Memory controls, or open Dashboard.",
    };
  }
  if (def.requiresMemoryConsent && !ctx.memoryConsent) {
    await recordToolAudit({
      userId: ctx.userId,
      conversationId: ctx.conversationId,
      toolName: name,
      role: ctx.role || "guest",
      authorized: false,
      status: "denied",
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      error: "Persistent memory consent is off. Enable it in Privacy & Memory controls.",
    };
  }

  try {
    const parsedArgs = def.inputSchema.parse(rawArgs ?? {});
    const rawOutput = await withTimeout(def.run(parsedArgs, ctx), 6000);
    if (rawOutput?.error) {
      await recordToolAudit({
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        toolName: name,
        role: ctx.role || "guest",
        authorized: true,
        status: "error",
        durationMs: Date.now() - started,
      });
      return { ok: false, error: rawOutput.error };
    }
    const validated = def.outputSchema.parse(rawOutput);
    await recordToolAudit({
      userId: ctx.userId,
      conversationId: ctx.conversationId,
      toolName: name,
      role: ctx.role || "guest",
      authorized: true,
      status: "ok",
      durationMs: Date.now() - started,
    });
    return { ok: true, data: validated };
  } catch (error) {
    const isDenied = error?.status === 401 || error?.status === 403;
    await recordToolAudit({
      userId: ctx.userId,
      conversationId: ctx.conversationId,
      toolName: name,
      role: ctx.role || "guest",
      authorized: !isDenied,
      status: isDenied ? "denied" : "error",
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      error: isDenied
        ? "This lookup is not authorized for your current session."
        : "This lookup was invalid or temporarily unavailable. No data was changed.",
    };
  }
}

export function buildEvidenceFromTool(name, result) {
  if (!result?.ok) {
    return [{ type: "notice", data: { error: result?.error || "Lookup unavailable." } }];
  }
  const d = result.data;
  if (name === "search_services") {
    return (d.services || []).slice(0, 4).map((svc) => ({ type: "service_card", data: svc }));
  }
  if (name === "get_service_details") {
    return [{ type: "service_card", data: d.service }];
  }
  if (name === "compare_services") {
    return (d.comparison || []).map((svc) => ({ type: "service_card", data: svc }));
  }
  if (name === "check_service_availability") {
    return [{ type: "availability_card", data: d }];
  }
  if (
    name === "get_booking_status" ||
    name === "get_user_bookings" ||
    name === "get_booking_history"
  ) {
    return [{ type: "booking_card", data: d }];
  }
  return [];
}
