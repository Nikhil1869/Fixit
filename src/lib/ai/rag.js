import "server-only";
import {
  formatPriceRange,
  getAllServiceCategories,
  getServicesByCategory,
} from "@/data/homeservices";
import { AiKnowledgeChunk, AiKnowledgeDoc } from "@/model/ai-models";
import { getAiConfig } from "@/lib/ai/config";
import { embedText } from "@/lib/ai/gateway";
import { hashDigest } from "@/lib/ai/quota";

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "am",
  "was",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "at",
  "by",
  "from",
  "and",
  "or",
  "my",
  "me",
  "i",
  "you",
  "we",
  "it",
  "this",
  "that",
  "what",
  "how",
  "can",
  "do",
  "does",
  "please",
  "want",
  "need",
]);

export function normalizeKeywords(text) {
  const spaced = String(text || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
  const tokens = spaced.match(/[\p{L}\p{N}]{2,}/gu) || [];
  return [...new Set(tokens.filter((t) => !STOP_WORDS.has(t)))].slice(0, 64);
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function buildAuthoritativeDocuments() {
  const docs = [];
  for (const category of getAllServiceCategories()) {
    for (const service of getServicesByCategory(category)) {
      const display = service.name
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
      const range = formatPriceRange(service.priceGuide);
      const aboutExcerpt = String(service.about || "")
        .split(/(?<=[.!?])\s+/)
        .slice(1, 3)
        .join(" ")
        .trim();
      const content = [
        `Service: ${display} (${service.name}). Category: ${category}.`,
        `Description: ${service.description}.`,
        aboutExcerpt ? `Scope: ${aboutExcerpt}` : "",
        range
          ? `Indicative price guide (not a fixed quote): ${range} (${service.priceGuide.unit}). ${service.priceGuide.note}`
          : "No fixed quote is listed; agree price after provider acceptance.",
        "Booking slot: 60-minute visit in Asia/Kolkata within 180 days. Larger jobs may need extra time and a separate arrangement agreed after acceptance.",
        `Service page: /homeservices/service/${service.name}. Booking page: /booking?service=${service.name}.`,
      ]
        .filter(Boolean)
        .join(" ");
      docs.push({
        sourceId: `service:${service.name}`,
        sourceType: "service",
        title: display,
        content,
        metadata: {
          service: service.name,
          category,
          href: `/homeservices/service/${encodeURIComponent(service.name)}`,
          bookingHref: `/booking?service=${encodeURIComponent(service.name)}`,
          minPrice: service.priceGuide?.min ?? null,
          maxPrice: service.priceGuide?.max ?? null,
        },
      });
    }
  }

  docs.push(
    {
      sourceId: "policy:booking_lifecycle",
      sourceType: "booking_guide",
      title: "Booking lifecycle and confirmation",
      content:
        "Browse /homeservices, open a service page, and view open days (DD/MM/YYYY) and hourly slots before signing in. Dates are within 180 days in Asia/Kolkata; each slot is a 60-minute visit and a live snapshot, not a reservation. A submitted request stays pending until a matching provider accepts. Larger jobs may need extra time and a separate arrangement agreed directly with the provider after acceptance. Accepted visits can move to in_progress and completed.",
      metadata: { href: "/homeservices" },
    },
    {
      sourceId: "policy:cancellation",
      sourceType: "policy",
      title: "Cancellation policy",
      content:
        "Customers can cancel a pending request any time before its start time, or cancel an accepted visit at least two hours before its scheduled start time, using Dashboard (/profile_cu). Cancellation releases the active provider slot. No online payment, cancellation fee, or refund flow exists in this portfolio demo.",
      metadata: { href: "/profile_cu" },
    },
    {
      sourceId: "policy:provider_checks_privacy",
      sourceType: "policy",
      title: "Provider checks, contact details, and privacy",
      content:
        "Providers register themselves on Fixit; this portfolio demo does not run background checks, ID checks, or trade-license verification. Pending requests only show matching providers the service, date, time, and city. Customer name, phone number, email, street address, and optional 6-digit PIN code are shared only after a provider accepts. At acceptance, the customer sees the provider's username, phone number, and email on Dashboard (/profile_cu). Safety steps: confirm the provider's details and price after acceptance, consider having someone you trust home, and cancel from Dashboard (at least 2 hours before start) if anything feels off.",
      metadata: { href: "/homeservices" },
    },
    {
      sourceId: "policy:pricing_payments",
      sourceType: "policy",
      title: "Pricing and payments",
      content:
        "Fixit shows indicative INR price guides per service rather than fixed quotes, and does not process online payments in this demo. Final scope, equipment, extra time for larger jobs, and price are agreed directly with the assigned provider after acceptance.",
      metadata: { href: "/homeservices" },
    },
    {
      sourceId: "faq:account_settings",
      sourceType: "faq",
      title: "Account sign-up, login, and settings",
      content:
        "Create a customer account at /signupCustomer or a provider account at /signupEmployee. Signing up automatically signs you in and returns you to your chosen service and slot when applicable. Usernames are checked live while typing and must be unique (letters, numbers, _ . -). Update phone number, address, optional PIN code (customers), or weekly hours (providers) in /settings.",
      metadata: { href: "/settings" },
    },
    {
      sourceId: "faq:reviews_ratings",
      sourceType: "faq",
      title: "Reviews and ratings",
      content:
        "Customer reviews, star ratings, warranties, and provider certifications are not implemented in this Fixit demo.",
      metadata: { href: "/homeservices" },
    },
    {
      sourceId: "safety:high_risk_repairs",
      sourceType: "safety",
      title: "Home maintenance safety boundaries",
      content:
        "Never attempt DIY repairs for gas leaks, sparks, electric shocks, water near electrical boards, fire or smoke, major structural cracks, or mixed chemical fumes. Move to safety, switch off main valves or breakers only if dry and safe, and contact local emergency services (112 in India) or a qualified professional.",
      metadata: {},
    },
  );

  return docs;
}

function chunkText(content, maxChars = 700) {
  if (content.length <= maxChars) return [content];
  const sentences = content.split(/(?<=[.!?])\s+/);
  const chunks = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && current.length + sentence.length + 1 > maxChars) {
      chunks.push(current.trim());
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

export function isCompatibleEmbedding(record, queryEmbedding, queryModel, expectedDim) {
  if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) return false;
  if (!Array.isArray(record?.embedding) || record.embedding.length !== queryEmbedding.length) {
    return false;
  }
  if (expectedDim && queryEmbedding.length !== expectedDim) return false;
  if (record.embeddingDimensions && record.embeddingDimensions !== queryEmbedding.length) {
    return false;
  }
  // Never compute cosine similarity between vectors produced by different models.
  if (!queryModel || !record.embeddingModel || record.embeddingModel !== queryModel) return false;
  return true;
}

export async function syncKnowledgeIndex({
  withEmbeddings = false,
  maxEmbeddings = 6,
  priority = "low",
  signal,
} = {}) {
  const config = getAiConfig();
  if (!config.features.rag) return { indexed: 0, skipped: 0, embedded: 0 };
  const docs = buildAuthoritativeDocuments();
  let indexed = 0;
  let skipped = 0;
  let embedded = 0;

  const existingDocs = await AiKnowledgeDoc.find({}).select("sourceId contentHash").lean();
  const existingMap = new Map(existingDocs.map((d) => [d.sourceId, d.contentHash]));
  const existingChunks = withEmbeddings
    ? await AiKnowledgeChunk.find({})
        .select("sourceId chunkIndex embeddingModel embeddingDimensions")
        .lean()
    : [];
  const chunkMetaMap = new Map(existingChunks.map((c) => [`${c.sourceId}#${c.chunkIndex}`, c]));

  for (const doc of docs) {
    const docHash = hashDigest(`${doc.title}\n${doc.content}\n${JSON.stringify(doc.metadata)}`);
    const chunks = chunkText(doc.content);
    const needsReembed =
      withEmbeddings &&
      Boolean(config.models.embedding) &&
      chunks.some((_, idx) => {
        const meta = chunkMetaMap.get(`${doc.sourceId}#${idx}`);
        return (
          !meta ||
          meta.embeddingModel !== config.models.embedding ||
          meta.embeddingDimensions !== config.limits.embeddingDimensions
        );
      });
    if (existingMap.get(doc.sourceId) === docHash && !needsReembed) {
      skipped += 1;
      continue;
    }
    const savedDoc = await AiKnowledgeDoc.findOneAndUpdate(
      { sourceId: doc.sourceId },
      {
        $set: {
          sourceType: doc.sourceType,
          title: doc.title,
          content: doc.content,
          contentHash: docHash,
          metadata: doc.metadata,
        },
      },
      { upsert: true, returnDocument: "after" },
    );
    await AiKnowledgeChunk.deleteMany({
      sourceId: doc.sourceId,
      chunkIndex: { $gte: chunks.length },
    });
    for (let i = 0; i < chunks.length; i += 1) {
      const text = chunks[i];
      const chunkHash = hashDigest(`${doc.title}\n${text}`);
      const existingMeta = chunkMetaMap.get(`${doc.sourceId}#${i}`);
      const alreadyCurrent =
        existingMeta &&
        existingMeta.embeddingModel === config.models.embedding &&
        existingMeta.embeddingDimensions === config.limits.embeddingDimensions;
      let embedding;
      let embeddingModel;
      let embeddingDimensions;
      if (
        withEmbeddings &&
        !alreadyCurrent &&
        embedded < maxEmbeddings &&
        config.models.embedding
      ) {
        const res = await embedText(`${doc.title}\n${text}`, {
          taskType: "RETRIEVAL_DOCUMENT",
          priority,
          signal,
        });
        if (res?.embedding) {
          embedding = res.embedding;
          embeddingModel = res.model;
          embeddingDimensions = res.dimensions || res.embedding.length;
          if (!res.cached) embedded += 1;
        }
      }
      await AiKnowledgeChunk.findOneAndUpdate(
        { sourceId: doc.sourceId, chunkIndex: i },
        {
          $set: {
            docId: savedDoc._id,
            sourceType: doc.sourceType,
            title: doc.title,
            content: text,
            contentHash: chunkHash,
            keywords: normalizeKeywords(`${doc.title} ${text}`),
            metadata: doc.metadata,
            ...(embedding ? { embedding, embeddingModel, embeddingDimensions } : {}),
          },
        },
        { upsert: true },
      );
      indexed += 1;
    }
  }
  return { indexed, skipped, embedded };
}

function keywordScore(queryKeywords, chunkKeywords, contentLower, titleLower) {
  if (!queryKeywords.length) return 0;
  const set = new Set(chunkKeywords || []);
  let hits = 0;
  for (const term of queryKeywords) {
    if (titleLower.includes(term)) hits += 2;
    else if (set.has(term)) hits += 1.25;
    else if (contentLower.includes(term)) hits += 0.6;
  }
  return hits / (queryKeywords.length * 1.5);
}

export function getAllowedSourceTypesForIntent(intent) {
  switch (intent) {
    case "service_discovery":
    case "service_comparison":
    case "availability_inquiry":
    case "maintenance_guidance":
      return ["service"];
    case "pricing_inquiry":
      return ["service", "policy"];
    case "provider_inquiry":
      return ["policy"];
    case "faq":
      return ["policy", "faq", "booking_guide"];
    case "booking_assistance":
      return ["policy", "booking_guide", "service"];
    case "general_conversation":
      return [];
    default:
      return ["service", "policy", "faq", "booking_guide"];
  }
}

export function filterSupportingCitations(answerText, ragChunks = []) {
  const answerLower = String(answerText || "").toLowerCase();
  if (!answerLower || !Array.isArray(ragChunks) || !ragChunks.length) return [];
  const answerTerms = new Set(normalizeKeywords(answerText));
  const cited = [];
  const seen = new Set();
  for (const chunk of ragChunks) {
    if (!chunk?.sourceId || seen.has(chunk.sourceId)) continue;
    const titleLower = String(chunk.title || "").toLowerCase();
    const titleMatched =
      titleLower.length >= 3 &&
      (answerLower.includes(titleLower) ||
        (chunk.metadata?.service &&
          answerLower.includes(String(chunk.metadata.service).toLowerCase())));
    const chunkKeywords = normalizeKeywords(`${chunk.title || ""} ${chunk.content || ""}`);
    let overlap = 0;
    for (const kw of chunkKeywords) {
      if (answerTerms.has(kw)) overlap += 1;
    }
    const priceHit =
      chunk.metadata?.minPrice &&
      (answerLower.includes(String(chunk.metadata.minPrice)) ||
        answerLower.includes(Number(chunk.metadata.minPrice).toLocaleString("en-IN")));
    const ratio = chunkKeywords.length ? overlap / Math.min(chunkKeywords.length, 10) : 0;
    if (titleMatched || priceHit || (overlap >= 3 && ratio >= 0.35)) {
      seen.add(chunk.sourceId);
      cited.push({
        sourceId: chunk.sourceId,
        title: chunk.title,
        href: chunk.metadata?.href || null,
        relevance: chunk.score ?? null,
      });
    }
  }
  return cited.slice(0, 3);
}

let lastKeywordSyncAt = 0;
let keywordSync;

export async function retrieveKnowledge(
  query,
  {
    limit = 4,
    sourceTypes = null,
    minScore = null,
    useEmbeddings = true,
    signal,
    onEmbeddingCall,
  } = {},
) {
  const config = getAiConfig();
  if (!config.features.rag || signal?.aborted) return [];
  const trimmed = String(query || "").trim();
  if (!trimmed) return [];

  // Lazy incremental sync ensures authoritative catalog/policies are always indexed.
  if (Date.now() - lastKeywordSyncAt > 60_000 && !keywordSync) {
    keywordSync = syncKnowledgeIndex({ withEmbeddings: false })
      .then(() => {
        lastKeywordSyncAt = Date.now();
      })
      .catch(() => {})
      .finally(() => {
        keywordSync = null;
      });
  }
  await keywordSync;
  if (signal?.aborted) return [];

  const filter =
    Array.isArray(sourceTypes) && sourceTypes.length ? { sourceType: { $in: sourceTypes } } : {};
  let chunks = await AiKnowledgeChunk.find(filter).lean();
  if (!chunks.length) {
    // Fallback to in-memory authoritative documents if DB read returned nothing.
    chunks = buildAuthoritativeDocuments().map((doc, idx) => ({
      sourceId: doc.sourceId,
      chunkIndex: idx,
      sourceType: doc.sourceType,
      title: doc.title,
      content: doc.content,
      keywords: normalizeKeywords(`${doc.title} ${doc.content}`),
      metadata: doc.metadata,
    }));
  }

  let queryEmbedding = null;
  let queryModel = "";
  const expectedDim = config.limits.embeddingDimensions;
  if (useEmbeddings && config.features.hybridSearch && config.models.embedding) {
    const hasCompatibleVectors = chunks.some(
      (c) =>
        c.embeddingModel === config.models.embedding &&
        Array.isArray(c.embedding) &&
        c.embedding.length === expectedDim,
    );
    if (hasCompatibleVectors) {
      const embedded = await embedText(trimmed, {
        taskType: "RETRIEVAL_QUERY",
        priority: "high",
        signal,
        onModelCall: onEmbeddingCall,
      });
      queryEmbedding = embedded?.embedding || null;
      queryModel = embedded?.model || config.models.embedding;
    }
  }

  const queryKeywords = normalizeKeywords(trimmed);
  let usedHybrid = false;
  const scored = chunks.map((chunk) => {
    const kw = keywordScore(
      queryKeywords,
      chunk.keywords,
      String(chunk.content || "").toLowerCase(),
      String(chunk.title || "").toLowerCase(),
    );
    const compatible = isCompatibleEmbedding(chunk, queryEmbedding, queryModel, expectedDim);
    if (compatible) usedHybrid = true;
    const vec = compatible ? Math.max(0, cosineSimilarity(queryEmbedding, chunk.embedding)) : 0;
    // Context-aware reranking: boost direct service title matches slightly.
    const titleHit = queryKeywords.some((k) =>
      String(chunk.title || "")
        .toLowerCase()
        .includes(k),
    )
      ? 0.1
      : 0;
    // Do not halve pure semantic paraphrases when exact keyword overlap is zero.
    const base = compatible
      ? Math.max(vec * 0.85, 0.6 * vec + 0.4 * Math.min(1, kw))
      : Math.min(1, kw);
    const score = Math.min(1, base + titleHit);
    return {
      sourceId: chunk.sourceId,
      sourceType: chunk.sourceType,
      title: chunk.title,
      content: chunk.content,
      metadata: chunk.metadata || {},
      score: Number(score.toFixed(4)),
      retrievalMode: compatible ? "hybrid" : "keyword",
    };
  });

  const threshold = minScore !== null ? minScore : usedHybrid ? 0.42 : 0.25;
  const seen = new Set();
  return scored
    .filter((item) => item.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .filter((item) => {
      const key = item.sourceId;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}
