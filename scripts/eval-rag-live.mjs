import mongoose from "mongoose";
import { resolve } from "node:path";
import { registerHooks } from "node:module";
import { loadLocalEnv } from "./lib/load-env.mjs";

loadLocalEnv();

const srcRoot = resolve(process.cwd(), "src");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return { url: "data:text/javascript,export default {};", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const target = resolve(srcRoot, specifier.slice(2));
      const fileUrl = `file:///${target.replace(/\\/g, "/")}${target.endsWith(".js") ? "" : ".js"}`;
      return nextResolve(fileUrl, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  syncKnowledgeIndex,
  retrieveKnowledge,
  isCompatibleEmbedding,
  cosineSimilarity,
  getAllowedSourceTypesForIntent,
  filterSupportingCitations,
} = await import("@/lib/ai/rag");
const { updateUserConsent, saveMemory, retrieveRelevantMemories, clearAllUserAiMemory } =
  await import("@/lib/ai/memory");
const { AiKnowledgeChunk, AiEmbeddingCache, AiMemory, AiConsent } =
  await import("@/model/ai-models");

// Guardrail: never index or run test records against a remote/production database URI.
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)/i.test(process.env.MONGODB_URI || "")) {
  console.error("ABORT: eval-rag-live.mjs only permits a local MongoDB URI.");
  process.exit(1);
}

const EVAL_QUERIES = [
  {
    q: "water dripping from kitchen pipe",
    intent: "maintenance_guidance",
    expect: "service:Plumber",
  },
  {
    q: "air conditioner blowing warm air",
    intent: "maintenance_guidance",
    expect: "service:ACTechnician",
  },
  {
    q: "cockroach and ant infestation at home",
    intent: "service_discovery",
    expect: "service:PestControlExpert",
  },
  {
    q: "deep sanitize greasy flat and chimney",
    intent: "maintenance_guidance",
    expect: "service:HomeCleaner",
  },
  { q: "wooden wardrobe hinge broke", intent: "maintenance_guidance", expect: "service:Carpenter" },
  {
    q: "fridge stopped chilling food",
    intent: "maintenance_guidance",
    expect: "service:ApplianceRepair",
  },
  {
    q: "can I cancel an accepted visit two hours before",
    intent: "faq",
    expect: "policy:cancellation",
  },
  {
    q: "are workers background checked and ID verified",
    intent: "provider_inquiry",
    expect: "policy:provider_checks_privacy",
  },
  {
    q: "do you accept online payments or fixed quotes",
    intent: "pricing_inquiry",
    expect: "policy:pricing_payments",
  },
  { q: "are there customer star ratings", intent: "faq", expect: "faq:reviews_ratings" },
];

await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
const tIndex = Date.now();
const syncResult = await syncKnowledgeIndex({
  withEmbeddings: true,
  maxEmbeddings: 50,
  priority: "normal",
});
const indexMs = Date.now() - tIndex;

const chunks = await AiKnowledgeChunk.find({})
  .select("sourceId embeddingModel embeddingDimensions embedding")
  .lean();
const embeddedChunks = chunks.filter((c) => Array.isArray(c.embedding) && c.embedding.length > 0);
const dimCheck = embeddedChunks.every(
  (c) =>
    c.embedding.length === 768 &&
    c.embeddingDimensions === 768 &&
    c.embeddingModel === process.env.GEMINI_EMBEDDING_MODEL,
);

// Check incompatible-model guard.
const dummyQueryVec = Array(768).fill(0.01);
const incompatibleBlocked =
  !isCompatibleEmbedding(
    { embedding: dummyQueryVec, embeddingModel: "other-model-v1", embeddingDimensions: 768 },
    dummyQueryVec,
    process.env.GEMINI_EMBEDDING_MODEL,
    768,
  ) &&
  !isCompatibleEmbedding(
    {
      embedding: Array(384).fill(0.01),
      embeddingModel: process.env.GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: 384,
    },
    dummyQueryVec,
    process.env.GEMINI_EMBEDDING_MODEL,
    768,
  ) &&
  cosineSimilarity([1, 0], [1, 0]) === 1;

// Evaluate keyword-only vs hybrid (semantic + keyword).
const runEval = async (useEmbeddings) => {
  let p1 = 0;
  let r3 = 0;
  let rrSum = 0;
  const rows = [];
  let citedCorrect = 0;
  for (const item of EVAL_QUERIES) {
    const allowed = getAllowedSourceTypesForIntent(item.intent);
    const hits = await retrieveKnowledge(item.q, {
      limit: 3,
      sourceTypes: allowed,
      useEmbeddings,
    });
    const ids = hits.map((h) => h.sourceId);
    const rank = ids.indexOf(item.expect);
    if (rank === 0) p1 += 1;
    if (rank >= 0 && rank < 3) {
      r3 += 1;
      rrSum += 1 / (rank + 1);
    }
    if (hits.length) {
      const cited = filterSupportingCitations(hits[0].title + " " + hits[0].content, hits);
      if (cited.some((c) => c.sourceId === item.expect)) citedCorrect += 1;
    }
    rows.push({
      q: item.q,
      expect: item.expect,
      top3: ids,
      mode: hits[0]?.retrievalMode || "none",
      rank: rank >= 0 ? rank + 1 : null,
    });
  }
  return {
    precisionAt1Pct: Number(((p1 / EVAL_QUERIES.length) * 100).toFixed(1)),
    recallAt3Pct: Number(((r3 / EVAL_QUERIES.length) * 100).toFixed(1)),
    citationHitPct: Number(((citedCorrect / EVAL_QUERIES.length) * 100).toFixed(1)),
    mrr: Number((rrSum / EVAL_QUERIES.length).toFixed(3)),
    rows,
  };
};

const keywordEval = await runEval(false);
const hybridEval = await runEval(true);

// Synthetic memory lifecycle, cross-user isolation, and cleanup (never touches core users/bookings).
const synthA = new mongoose.Types.ObjectId().toString();
const synthB = new mongoose.Types.ObjectId().toString();
await updateUserConsent(synthA, { persistentMemoryEnabled: true, preferredLanguage: "hinglish" });
await updateUserConsent(synthB, { persistentMemoryEnabled: true });
const savedMem = await saveMemory(synthA, {
  kind: "preference",
  key: "visit_window",
  content: "I prefer Saturday morning visits for AC maintenance",
  provenance: "synthetic_eval",
});
const memHitsA = await retrieveRelevantMemories(synthA, "weekend air conditioner timing", {
  limit: 3,
});
const memHitsB = await retrieveRelevantMemories(synthB, "weekend air conditioner timing", {
  limit: 3,
});
const memSavedOk = Boolean(
  savedMem?.embeddingDimensions === 768 &&
  savedMem?.embeddingModel === process.env.GEMINI_EMBEDDING_MODEL,
);
const memCrossIsolated = memHitsA.length === 1 && memHitsB.length === 0;
await clearAllUserAiMemory(synthA);
await clearAllUserAiMemory(synthB);
await AiConsent.deleteMany({ userId: { $in: [synthA, synthB] } });
const memCleaned = (await AiMemory.countDocuments({ userId: { $in: [synthA, synthB] } })) === 0;

console.log(
  JSON.stringify(
    {
      status: "ok",
      database: mongoose.connection.name,
      sync: { ...syncResult, elapsedMs: indexMs },
      totalChunks: chunks.length,
      embeddedChunks: embeddedChunks.length,
      embeddingCacheCount: await AiEmbeddingCache.countDocuments(),
      allVectors768AndModelTagged: dimCheck,
      incompatibleModelGuardPassed: incompatibleBlocked,
      keywordRetrieval: {
        precisionAt1Pct: keywordEval.precisionAt1Pct,
        recallAt3Pct: keywordEval.recallAt3Pct,
        citationHitPct: keywordEval.citationHitPct,
        mrr: keywordEval.mrr,
      },
      hybridRetrieval: {
        precisionAt1Pct: hybridEval.precisionAt1Pct,
        recallAt3Pct: hybridEval.recallAt3Pct,
        citationHitPct: hybridEval.citationHitPct,
        mrr: hybridEval.mrr,
      },
      keywordMisses: keywordEval.rows.filter((r) => r.rank !== 1),
      hybridMisses: hybridEval.rows.filter((r) => r.rank !== 1),
      semanticMemory: {
        stored768WithModel: memSavedOk,
        retrievalMode: memHitsA[0]?.retrievalMode || null,
        crossUserIsolated: memCrossIsolated,
        deletedCleanly: memCleaned,
      },
    },
    null,
    2,
  ),
);

await mongoose.disconnect();
