import { GoogleGenAI } from "@google/genai";
import { loadLocalEnv } from "./lib/load-env.mjs";

loadLocalEnv();

const apiKey = (process.env.GEMINI_API_KEY || "").trim();
const fastModel = (process.env.GEMINI_FAST_MODEL || "").trim();
const reasoningModel = (process.env.GEMINI_REASONING_MODEL || "").trim();
const embeddingModel = (process.env.GEMINI_EMBEDDING_MODEL || "").trim();

if (!apiKey || (!fastModel && !reasoningModel)) {
  console.log(
    JSON.stringify(
      {
        status: "BLOCKED",
        reason:
          "GEMINI_API_KEY and at least one Free-tier model ID (GEMINI_FAST_MODEL / GEMINI_REASONING_MODEL) are not configured in this environment.",
        liveCallsMade: 0,
        costIncurredInr: 0,
        nextStep:
          "Add a Google AI Studio Free-tier GEMINI_API_KEY and verified active model IDs to .env.local, then re-run: node scripts/smoke-gemini.mjs",
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const ai = new GoogleGenAI({ apiKey });
const results = { status: "ok", checks: [], liveCallsMade: 0 };

try {
  const model = fastModel || reasoningModel;
  const started = Date.now();
  const response = await ai.models.generateContent({
    model,
    contents: "Reply with the exact word FIXIT_OK and nothing else.",
    config: { maxOutputTokens: 16, temperature: 0 },
  });
  results.liveCallsMade += 1;
  results.checks.push({
    check: "generateContent",
    model,
    latencyMs: Date.now() - started,
    text: String(response?.text || "").trim(),
    usage: response?.usageMetadata || null,
  });

  if (embeddingModel) {
    const embStart = Date.now();
    const emb = await ai.models.embedContent({
      model: embeddingModel,
      contents: "Fixit plumber tap leak repair service",
      config: { outputDimensionality: 768 },
    });
    results.liveCallsMade += 1;
    results.checks.push({
      check: "embedContent",
      model: embeddingModel,
      latencyMs: Date.now() - embStart,
      dimensions: emb?.embeddings?.[0]?.values?.length || 0,
    });
  } else {
    results.checks.push({
      check: "embedContent",
      status: "skipped",
      reason: "GEMINI_EMBEDDING_MODEL not set",
    });
  }
} catch (error) {
  results.status = "failed";
  results.error = String(error?.message || error).slice(0, 300);
  process.exitCode = 1;
}

console.log(JSON.stringify(results, null, 2));
