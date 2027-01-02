import {
  formatPriceRange,
  getAllServiceCategories,
  getServiceByName,
  getServicesByCategory,
} from "@/data/homeservices";
import { localizeFallbackPrefix } from "@/lib/ai/language";
import { buildBookingHref, buildServiceHref } from "@/lib/ai/links";

export const formatServiceLabel = (name) =>
  String(name || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

export function allCatalogServices() {
  return getAllServiceCategories().flatMap((category) =>
    getServicesByCategory(category).map((service) => ({ ...service, category })),
  );
}

function parseAmount(raw) {
  const num = Number(String(raw || "").replace(/,/g, ""));
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null;
}

/**
 * Parses INR budget constraints across English, Hindi, Hinglish, and Telugu.
 * Distinguishes strict vs flexible budgets, min/max bounds, and inclusive vs exclusive edges.
 */
export function parseBudgetConstraint(text) {
  const sample = String(text || "").trim();
  if (!sample) return null;

  const isStrict =
    /\b(strict(?:ly)?|exact(?:ly)?|hard cap|cannot exceed|can'?t exceed|must be (?:under|below|within)|only (?:options )?within|at most|no more than|max(?:imum)?)\b/i.test(
      sample,
    );
  const isFlexible = /\b(around|about|roughly|approx(?:imately)?|flexible|maybe)\b/i.test(sample);
  const mode = isStrict ? "strict" : isFlexible ? "flexible" : "standard";

  // Range: "between ₹300 and ₹1,000" or "₹300–₹1,000" / "300 to 1000 rs"
  const rangeMatch =
    /\bbetween\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\s*(?:and|to|–|-)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/i.exec(
      sample,
    ) || /(?:₹|rs\.?|inr)\s*(\d[\d,]*)\s*(?:to|–|-)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/i.exec(sample);
  if (rangeMatch) {
    const a = parseAmount(rangeMatch[1]);
    const b = parseAmount(rangeMatch[2]);
    if (a && b) {
      return {
        minPriceInr: Math.min(a, b),
        maxPriceInr: Math.max(a, b),
        minInclusive: true,
        maxInclusive: true,
        mode,
      };
    }
  }

  let minPriceInr = null;
  let maxPriceInr = null;
  let minInclusive = true;
  let maxInclusive = true;

  // Max bounds (English + Hinglish + Hindi + Telugu)
  const exclMax =
    /\b(?:under|below|less than|cheaper than|strictly below|<)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/i.exec(
      sample,
    ) || /(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\s*(?:से कम|కంటే తక్కువ|se kam)\b/i.exec(sample);
  const inclMax =
    /\b(?:up to|upto|within|at most|no more than|max(?:imum)?|<=|budget(?: of| is)?|limit(?: of)?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/i.exec(
      sample,
    ) ||
    /(?:₹|rs\.?|inr)\s*(\d[\d,]*)\s*(?:ya kam|ke andar|tak|under|max|budget|only|ke neeche)/i.exec(
      sample,
    ) ||
    /(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\s*(?:के अंदर|तक|लोपु|లోపు|వరకు)/i.exec(sample) ||
    /(?:under|below|less than)\s+(\d[\d,]*)\s*(?:rupees|rs\.?|inr|₹)/i.exec(sample);

  if (exclMax) {
    maxPriceInr = parseAmount(exclMax[1]);
    maxInclusive = false;
  } else if (inclMax) {
    maxPriceInr = parseAmount(inclMax[1]);
    maxInclusive = true;
  } else if (isFlexible) {
    const flexMatch =
      /(?:around|about|roughly|approx(?:imately)?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/i.exec(sample);
    if (flexMatch) {
      maxPriceInr = parseAmount(flexMatch[1]);
      maxInclusive = true;
    }
  }

  // Min bounds (English + Hinglish + Hindi)
  const exclMin =
    /\b(?:above|over|more than|greater than|>)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/i.exec(sample) ||
    /(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\s*(?:से ज्यादा|से अधिक|se zyada)\b/i.exec(sample);
  const inclMin =
    /\b(?:at least|minimum|min(?:imum)?|starting(?: at| from)?|>=)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/i.exec(
      sample,
    );
  if (exclMin) {
    minPriceInr = parseAmount(exclMin[1]);
    minInclusive = false;
  } else if (inclMin) {
    minPriceInr = parseAmount(inclMin[1]);
    minInclusive = true;
  }

  if (minPriceInr === null && maxPriceInr === null) return null;
  if (minPriceInr !== null && maxPriceInr !== null && minPriceInr > maxPriceInr) {
    return {
      minPriceInr: maxPriceInr,
      maxPriceInr: minPriceInr,
      minInclusive: true,
      maxInclusive: true,
      mode,
    };
  }
  return { minPriceInr, maxPriceInr, minInclusive, maxInclusive, mode };
}

export function extractMaxBudgetInr(text) {
  return parseBudgetConstraint(text)?.maxPriceInr ?? null;
}

export function checkServiceAgainstBudget(service, constraint) {
  const min = service?.priceGuide?.min;
  const max = service?.priceGuide?.max;
  if (!constraint || !Number.isFinite(min) || !Number.isFinite(max)) return "unknown";

  const fitsMaxHigh =
    constraint.maxPriceInr === null ||
    (constraint.maxInclusive ? max <= constraint.maxPriceInr : max < constraint.maxPriceInr);
  const fitsMaxLow =
    constraint.maxPriceInr === null ||
    (constraint.maxInclusive ? min <= constraint.maxPriceInr : min < constraint.maxPriceInr);
  const fitsMinLow =
    constraint.minPriceInr === null ||
    (constraint.minInclusive ? min >= constraint.minPriceInr : min > constraint.minPriceInr);
  const fitsMinHigh =
    constraint.minPriceInr === null ||
    (constraint.minInclusive ? max >= constraint.minPriceInr : max > constraint.minPriceInr);

  if (fitsMaxHigh && fitsMinLow) return "within_budget";
  if (fitsMaxLow && fitsMinHigh) return "potentially_within_budget";
  return "outside_budget";
}

export function partitionServicesByBudget(services, constraint) {
  const withinBudget = [];
  const potentiallyWithinBudget = [];
  if (!constraint) return { withinBudget: services, potentiallyWithinBudget: [] };
  for (const svc of services) {
    const tier = checkServiceAgainstBudget(svc, constraint);
    if (tier === "within_budget") withinBudget.push(svc);
    else if (tier === "potentially_within_budget" && constraint.mode !== "strict") {
      potentiallyWithinBudget.push(svc);
    }
  }
  return { withinBudget, potentiallyWithinBudget };
}

const SYNONYMS = {
  tap: ["plumber", "plumbingexpert"],
  pipe: ["plumber", "plumbingexpert"],
  sink: ["plumber", "plumbingexpert"],
  drain: ["plumber", "plumbingexpert"],
  leak: ["plumber", "plumbingexpert"],
  leaking: ["plumber", "plumbingexpert"],
  water: ["plumber", "plumbingexpert"],
  paani: ["plumber", "plumbingexpert"],
  ac: ["actechnician"],
  cooling: ["actechnician"],
  air: ["actechnician"],
  fan: ["electrician"],
  wiring: ["electrician"],
  switch: ["electrician"],
  light: ["electrician"],
  bijli: ["electrician"],
  clean: ["homecleaner", "housekeepingstaff", "maidservice"],
  cleaning: ["homecleaner", "housekeepingstaff", "maidservice"],
  dust: ["homecleaner", "housekeepingstaff"],
  kitchen: ["homecleaner"],
  chimney: ["homecleaner"],
  safai: ["homecleaner", "housekeepingstaff", "maidservice"],
  washing: ["appliancerepair"],
  fridge: ["appliancerepair"],
  refrigerator: ["appliancerepair"],
  machine: ["appliancerepair"],
  oven: ["appliancerepair"],
  hair: ["barber", "beautician"],
  facial: ["beautician", "spatherapist"],
  paint: ["painter"],
  pest: ["pestcontrolexpert"],
  cockroach: ["pestcontrolexpert"],
  cockroaches: ["pestcontrolexpert"],
  ant: ["pestcontrolexpert"],
  ants: ["pestcontrolexpert"],
  termite: ["pestcontrolexpert"],
  garden: ["gardeningservice"],
  laundry: ["laundryservice"],
  baby: ["babysitter"],
  kids: ["babysitter"],
  wood: ["carpenter"],
  door: ["carpenter"],
  wardrobe: ["carpenter"],
  furniture: ["carpenter"],
  wedding: ["eventplanner"],
  photo: ["photographer"],
  website: ["webdeveloper"],
  legal: ["legaladvisor"],
  yoga: ["yogatrainer"],
  gym: ["fitnesstrainer"],
  massage: ["massagetherapy"],
};

export function findMatchingServices(
  query,
  { maxPriceInr = null, minPriceInr = null, budget = null, category = null } = {},
) {
  const q = String(query || "").toLowerCase();
  const terms = q.replace(/([a-z])([A-Z])/g, "$1 $2").match(/[\p{L}\p{N}]{2,}/gu) || [];
  const constraint =
    budget ||
    (maxPriceInr !== null || minPriceInr !== null
      ? {
          minPriceInr,
          maxPriceInr,
          minInclusive: true,
          maxInclusive: true,
          mode: "standard",
        }
      : null);

  const boosted = new Set();
  for (const term of terms) {
    for (const mapped of SYNONYMS[term] || []) boosted.add(mapped);
  }
  const hasDomainTerm = boosted.size > 0;

  return allCatalogServices()
    .filter((s) => !category || s.category === category)
    .filter((s) => {
      if (!constraint) return true;
      const status = checkServiceAgainstBudget(s, constraint);
      if (constraint.mode === "strict") return status === "within_budget";
      return status === "within_budget" || status === "potentially_within_budget";
    })
    .map((s) => {
      const nameLower = s.name.toLowerCase();
      const hay =
        `${formatServiceLabel(s.name)} ${s.description} ${s.category} ${s.priceGuide?.note || ""}`.toLowerCase();
      let score = boosted.has(nameLower) ? 4 : 0;
      for (const term of terms) {
        if (nameLower.includes(term)) score += 3;
        else if (hay.includes(term)) score += 1;
      }
      // Prefer full-range budget fits over partial fits when ranking equally relevant matches.
      if (constraint && checkServiceAgainstBudget(s, constraint) === "within_budget") {
        score += 1.5;
      }
      return { service: s, score };
    })
    .filter((item) => {
      if (constraint && !hasDomainTerm && terms.length <= 7) return true;
      return item.score > 0;
    })
    .sort(
      (a, b) =>
        b.score - a.score || (a.service.priceGuide?.min || 0) - (b.service.priceGuide?.min || 0),
    )
    .map((item) => item.service);
}

export function formatBudgetDescription(constraint) {
  if (!constraint) return "";
  const fmt = (v) => `₹${Number(v).toLocaleString("en-IN")}`;
  if (constraint.minPriceInr !== null && constraint.maxPriceInr !== null) {
    return `${fmt(constraint.minPriceInr)}–${fmt(constraint.maxPriceInr)}`;
  }
  if (constraint.maxPriceInr !== null) {
    return `${constraint.maxInclusive ? "up to" : "under"} ${fmt(constraint.maxPriceInr)}`;
  }
  return `${constraint.minInclusive ? "at least" : "over"} ${fmt(constraint.minPriceInr)}`;
}

export function buildServiceEvidence(service, budgetFit = null) {
  return {
    type: "service_card",
    data: {
      service: service.name,
      title: formatServiceLabel(service.name),
      category: formatServiceLabel(service.category || ""),
      description: service.description,
      priceRange: formatPriceRange(service.priceGuide),
      unit: service.priceGuide?.unit || "",
      note: service.priceGuide?.note || "",
      budgetFit,
      href: buildServiceHref(service.name),
      bookingHref: buildBookingHref(service.name),
    },
  };
}

export function buildDeterministicFallback({
  intent,
  language = "en",
  ragChunks = [],
  evidence = [],
  serviceName = null,
}) {
  const prefix = localizeFallbackPrefix(language);
  if (evidence.length > 0) {
    const cards = evidence.filter((e) => e.type === "service_card");
    if (cards.length) {
      const summary = cards
        .slice(0, 4)
        .map(
          (c) =>
            `${c.data.title} (${c.data.priceRange || "guide unavailable"}, ${c.data.unit || "per visit"}): ${c.data.description}`,
        )
        .join("\n");
      return `${prefix}Matching Fixit services:\n${summary}\nThese are indicative price guides, not fixed quotations; final pricing is agreed after a provider accepts.`;
    }
  }
  if (serviceName) {
    const svc = getServiceByName(serviceName);
    if (svc) {
      return `${prefix}${formatServiceLabel(svc.name)} — ${svc.description}. Indicative guide: ${formatPriceRange(svc.priceGuide)} (${svc.priceGuide.unit}). ${svc.priceGuide.note}`;
    }
  }
  if (ragChunks.length > 0) {
    return `${prefix}${ragChunks[0].title}: ${ragChunks[0].content}`;
  }
  if (intent === "faq" || intent === "provider_inquiry") {
    return `${prefix}Providers register themselves on Fixit without background, ID, or license checks in this demo. Pending requests only share your service, date, time, and city; contact details are shared only after a provider accepts.`;
  }
  return `${prefix}Browse the Services catalog for all 26 services and indicative price guides, open a service to check live open slots before signing in, or visit your Dashboard for booking status.`;
}
