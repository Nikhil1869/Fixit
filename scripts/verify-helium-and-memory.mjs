import { FunctionCallingConfigMode, GoogleGenAI, Type } from "@google/genai";
import mongoose from "mongoose";
import { resolve } from "node:path";
import { registerHooks } from "node:module";
import { loadLocalEnv } from "./lib/load-env.mjs";

loadLocalEnv();

if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)/i.test(process.env.MONGODB_URI || "")) {
  console.error("ABORT: verify-helium-and-memory.mjs only permits a local MongoDB URI.");
  process.exit(1);
}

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
  getUserConsent,
  updateUserConsent,
  saveMemory,
  retrieveRelevantMemories,
  deleteSingleMemory,
  clearAllUserAiMemory,
} = await import("@/lib/ai/memory");
const { AiMemory, AiConsent } = await import("@/model/ai-models");

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const heliumModel = process.env.GEMINI_REASONING_MODEL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { helium: {}, memoryLifecycle: {} };

// 1. Bounded Gemini Helium streaming + thinkingBudget check (1 call; <= 4 RPM internal).
{
  const t0 = Date.now();
  let ttftMs = null;
  let text = "";
  let chunks = 0;
  let usage = null;
  const stream = await ai.models.generateContentStream({
    model: heliumModel,
    contents:
      "In one short sentence, explain why Fixit price guides are estimates, not fixed quotes.",
    config: {
      maxOutputTokens: 1024,
      temperature: 0.1,
      thinkingConfig: { thinkingBudget: 256 },
    },
  });
  for await (const chunk of stream) {
    if (chunk?.usageMetadata) usage = chunk.usageMetadata;
    const piece = typeof chunk?.text === "string" ? chunk.text : "";
    if (piece) {
      if (ttftMs === null) ttftMs = Date.now() - t0;
      chunks += 1;
      text += piece;
    }
  }
  out.helium.stream = {
    ok: text.trim().length > 10,
    ttftMs,
    latencyMs: Date.now() - t0,
    chunks,
    thoughtsTokens: usage?.thoughtsTokenCount || 0,
    totalTokens: usage?.totalTokenCount || 0,
    preview: text.trim().slice(0, 160),
  };
}

await sleep(16_000);

// 2. Bounded Gemini Helium native function calling check (1 call; <= 4 RPM internal).
{
  const t0 = Date.now();
  const res = await ai.models.generateContent({
    model: heliumModel,
    contents: "Use search_services to find cleaning options under INR 1000.",
    config: {
      maxOutputTokens: 1024,
      temperature: 0,
      thinkingConfig: { thinkingBudget: 256 },
      tools: [
        {
          functionDeclarations: [
            {
              name: "search_services",
              description: "Search Fixit catalog services with optional INR max budget.",
              parameters: {
                type: Type.OBJECT,
                properties: {
                  query: { type: Type.STRING },
                  maxPriceInr: { type: Type.INTEGER },
                },
                required: ["query"],
              },
            },
          ],
        },
      ],
      toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
    },
  });
  const call = res?.functionCalls?.[0] || null;
  out.helium.functionCalling = {
    ok: call?.name === "search_services" && Number(call?.args?.maxPriceInr) === 1000,
    latencyMs: Date.now() - t0,
    calledTool: call?.name || null,
    calledArgs: call?.args || null,
    thoughtsTokens: res?.usageMetadata?.thoughtsTokenCount || 0,
    totalTokens: res?.usageMetadata?.totalTokenCount || 0,
  };
}

// 3. Complete synthetic memory lifecycle on local MongoDB (strict cleanup).
await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
const userA = new mongoose.Types.ObjectId().toString();
const userB = new mongoose.Types.ObjectId().toString();
try {
  const blockedWithoutConsent = await saveMemory(userA, {
    kind: "preference",
    content: "Prefer evening visits",
  });
  await updateUserConsent(userA, {
    persistentMemoryEnabled: true,
    preferredLanguage: "hi",
    preferredWindows: ["evening"],
  });
  const consentBefore = await getUserConsent(userA);
  // Preference correction
  await updateUserConsent(userA, {
    preferredLanguage: "te",
    preferredWindows: ["weekend morning"],
  });
  const consentAfter = await getUserConsent(userA);

  const mem1 = await saveMemory(userA, {
    kind: "preference",
    key: "ac_timing",
    content: "I prefer Saturday morning visits for AC servicing",
    provenance: "user_confirmed",
  });
  const hasTtl = Boolean(
    mem1?.expiresAt && new Date(mem1.expiresAt).getTime() > Date.now() + 80 * 86_400_000,
  );
  const hitsA = await retrieveRelevantMemories(userA, "weekend air conditioner timing", {
    limit: 3,
  });

  await updateUserConsent(userB, { persistentMemoryEnabled: true });
  const hitsB = await retrieveRelevantMemories(userB, "weekend air conditioner timing", {
    limit: 3,
  });

  // Single deletion removes memory + its embedded vector
  const deletedOne = await deleteSingleMemory(userA, String(mem1._id));
  const afterDeleteHits = await retrieveRelevantMemories(userA, "weekend air conditioner timing", {
    limit: 3,
  });

  // Clear all & confirm empty
  await saveMemory(userA, { kind: "episodic", content: "Checked plumber cost" });
  const cleared = await clearAllUserAiMemory(userA);
  const remaining = await AiMemory.countDocuments({ userId: { $in: [userA, userB] } });

  out.memoryLifecycle = {
    consentGateBlockedSave: blockedWithoutConsent === null,
    preferenceCorrected:
      consentBefore.preferredLanguage === "hi" &&
      consentAfter.preferredLanguage === "te" &&
      consentAfter.preferredWindows[0] === "weekend morning",
    stored768WithModel:
      mem1?.embeddingDimensions === 768 &&
      mem1?.embeddingModel === process.env.GEMINI_EMBEDDING_MODEL,
    ttlConfigured90d: hasTtl,
    semanticRecallMode: hitsA[0]?.retrievalMode || null,
    semanticRecallFound: hitsA.length === 1,
    crossUserIsolated: hitsB.length === 0,
    singleDeleteRemovedVector: deletedOne && afterDeleteHits.length === 0,
    clearAllRemovedRecords: cleared.deletedMemories >= 1 && remaining === 0,
  };
} finally {
  await AiMemory.deleteMany({ userId: { $in: [userA, userB] } });
  await AiConsent.deleteMany({ userId: { $in: [userA, userB] } });
  await mongoose.disconnect();
}

const ok =
  out.helium.stream.ok &&
  out.helium.functionCalling.ok &&
  Object.values(out.memoryLifecycle).every((v) => v === true || v === "hybrid");
console.log(JSON.stringify({ status: ok ? "ok" : "partial_failure", ...out }, null, 2));
if (!ok) process.exitCode = 1;
