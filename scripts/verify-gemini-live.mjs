import {
  createPartFromFunctionCall,
  createPartFromFunctionResponse,
  FunctionCallingConfigMode,
  GoogleGenAI,
  Type,
} from "@google/genai";
import { loadLocalEnv } from "./lib/load-env.mjs";

loadLocalEnv();

const apiKey = (process.env.GEMINI_API_KEY || "").trim();
const fastModel = (process.env.GEMINI_FAST_MODEL || "").trim();
const reasoningModel = (process.env.GEMINI_REASONING_MODEL || "").trim();
const embeddingModel = (process.env.GEMINI_EMBEDDING_MODEL || "").trim();

if (!apiKey || !fastModel || !reasoningModel || !embeddingModel) {
  console.error(
    "BLOCKED: GEMINI_API_KEY, GEMINI_FAST_MODEL, GEMINI_REASONING_MODEL, and GEMINI_EMBEDDING_MODEL must be set in .env.local.",
  );
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {
  sdk: "@google/genai",
  models: { fast: fastModel, reasoning: reasoningModel, embedding: embeddingModel },
  liveCallsMade: 0,
  checks: [],
};

try {
  // 1. Bounded Gemini Helium reasoning check (1 call; limit 4 RPM internal / 5 RPM provider).
  {
    const t0 = Date.now();
    const res = await ai.models.generateContent({
      model: reasoningModel,
      contents:
        "In one short sentence, why should a homeowner turn off the MCB before checking sparks?",
      config: { maxOutputTokens: 64, temperature: 0 },
    });
    report.liveCallsMade += 1;
    report.checks.push({
      check: "reasoning_bounded_generate",
      model: reasoningModel,
      ok: Boolean(String(res?.text || "").trim()),
      latencyMs: Date.now() - t0,
      textPreview: String(res?.text || "")
        .trim()
        .slice(0, 140),
      usage: res?.usageMetadata || null,
    });
  }

  await sleep(1200);

  // 2. Streaming check on Flash-Lite (measures TTFT + preserves whitespace between chunks).
  {
    const t0 = Date.now();
    let ttftMs = null;
    let chunks = 0;
    let full = "";
    let usage = null;
    const stream = await ai.models.generateContentStream({
      model: fastModel,
      contents: "Write one short sentence describing a Fixit plumber visit (60-minute slot).",
      config: { maxOutputTokens: 80, temperature: 0.2 },
    });
    for await (const chunk of stream) {
      if (chunk?.usageMetadata) usage = chunk.usageMetadata;
      const piece = typeof chunk?.text === "string" ? chunk.text : "";
      if (piece) {
        if (ttftMs === null) ttftMs = Date.now() - t0;
        chunks += 1;
        full += piece;
      }
    }
    report.liveCallsMade += 1;
    report.checks.push({
      check: "streaming_generate",
      model: fastModel,
      ok: full.trim().length > 10 && chunks >= 1,
      ttftMs,
      latencyMs: Date.now() - t0,
      chunks,
      textPreview: full.trim().slice(0, 140),
      usage,
    });
  }

  await sleep(1200);

  // 3. Structured JSON generation on Flash-Lite.
  {
    const t0 = Date.now();
    const res = await ai.models.generateContent({
      model: fastModel,
      contents: "Classify: 'My AC is not cooling'.",
      config: {
        temperature: 0,
        maxOutputTokens: 80,
        responseMimeType: "application/json",
        responseJsonSchema: {
          type: "object",
          properties: {
            intent: { type: "string" },
            service: { type: "string" },
          },
          required: ["intent", "service"],
        },
      },
    });
    report.liveCallsMade += 1;
    let parsed = null;
    try {
      parsed = JSON.parse(String(res?.text || ""));
    } catch {}
    report.checks.push({
      check: "structured_json",
      model: fastModel,
      ok: Boolean(parsed?.intent && parsed?.service),
      latencyMs: Date.now() - t0,
      parsed,
      usage: res?.usageMetadata || null,
    });
  }

  await sleep(1200);

  // 4. Native function calling + multi-step authorized tool loop with rawParts preservation.
  {
    const t0 = Date.now();
    const tools = [
      {
        functionDeclarations: [
          {
            name: "lookup_service_guide",
            description: "Look up verified Fixit indicative INR price guide for a service.",
            parameters: {
              type: Type.OBJECT,
              properties: {
                service: { type: Type.STRING, enum: ["Plumber", "ACTechnician", "HomeCleaner"] },
              },
              required: ["service"],
            },
          },
        ],
      },
    ];
    const contents = [
      {
        role: "user",
        parts: [{ text: "Call lookup_service_guide for Plumber and tell me the price guide." }],
      },
    ];
    const step1 = await ai.models.generateContent({
      model: fastModel,
      contents,
      config: {
        temperature: 0,
        maxOutputTokens: 120,
        tools,
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
      },
    });
    report.liveCallsMade += 1;
    const rawParts = step1?.candidates?.[0]?.content?.parts || [];
    const call = step1?.functionCalls?.[0] || rawParts.find((p) => p?.functionCall)?.functionCall;
    let step2Ok = false;
    let finalText = "";
    let step2Usage = null;
    if (call?.name === "lookup_service_guide") {
      await sleep(1200);
      const mockCatalogResult = {
        service: "Plumber",
        priceRange: "₹300–₹900",
        unit: "per visit",
        note: "Indicative guide only; parts and major work extra.",
      };
      contents.push({
        role: "model",
        parts: rawParts.length
          ? rawParts
          : [createPartFromFunctionCall(call.name, call.args || {})],
      });
      contents.push({
        role: "user",
        parts: [createPartFromFunctionResponse(call.id || call.name, call.name, mockCatalogResult)],
      });
      const step2 = await ai.models.generateContent({
        model: fastModel,
        contents,
        config: {
          temperature: 0,
          maxOutputTokens: 120,
          tools,
          toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } },
        },
      });
      report.liveCallsMade += 1;
      finalText = String(step2?.text || "").trim();
      step2Usage = step2?.usageMetadata || null;
      step2Ok = finalText.includes("300") && finalText.includes("900");
    }
    report.checks.push({
      check: "native_function_calling_multistep",
      model: fastModel,
      ok: Boolean(call?.name === "lookup_service_guide" && step2Ok),
      latencyMs: Date.now() - t0,
      calledTool: call?.name || null,
      calledArgs: call?.args || null,
      rawPartsPreserved: rawParts.length > 0,
      finalPreview: finalText.slice(0, 160),
      step1Usage: step1?.usageMetadata || null,
      step2Usage,
    });
  }

  // 5. Timeout / cancellation check (pre-aborted signal; zero quota spent).
  {
    let abortedProperly = false;
    let errorName = "";
    try {
      const controller = new AbortController();
      controller.abort();
      await ai.models.generateContent({
        model: fastModel,
        contents: "Hello",
        config: { abortSignal: controller.signal, maxOutputTokens: 10 },
      });
    } catch (error) {
      errorName = error?.name || "Error";
      abortedProperly =
        errorName === "AbortError" || /abort|cancel/i.test(String(error?.message || ""));
    }
    report.checks.push({
      check: "abort_cancellation",
      ok: abortedProperly,
      errorName,
      liveCallSpent: false,
    });
  }

  // 6. Embedding 2 check (768-dim).
  {
    const t0 = Date.now();
    const emb = await ai.models.embedContent({
      model: embeddingModel,
      contents: "Fixit AC technician cooling service",
      config: { outputDimensionality: 768 },
    });
    report.liveCallsMade += 1;
    const dims = emb?.embeddings?.[0]?.values?.length || 0;
    report.checks.push({
      check: "embedding_768",
      model: embeddingModel,
      ok: dims === 768,
      latencyMs: Date.now() - t0,
      dimensions: dims,
    });
  }

  const failed = report.checks.filter((c) => !c.ok);
  report.status = failed.length === 0 ? "ok" : "partial_failure";
  console.log(JSON.stringify(report, null, 2));
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  report.status = "error";
  report.error = String(error?.message || error).slice(0, 300);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = 1;
}
