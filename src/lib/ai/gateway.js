import "server-only";
import { FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel } from "@google/genai";
import { HttpError } from "@/lib/http";
import { AiEmbeddingCache } from "@/model/ai-models";
import { getAiConfig } from "@/lib/ai/config";
import { redactSensitiveText } from "@/lib/ai/safety";
import {
  estimateTokens,
  hashDigest,
  makeQuotaError,
  reconcileTokenBudget,
  recordProviderFailure,
  recordProviderSuccess,
  reserveEmbeddingBudget,
  reserveModelBudget,
  withBackoff,
} from "@/lib/ai/quota";

const clients = new Map();
const availabilityCache = new Map();
const requestEmbeddings = new WeakMap();
let clientFactory = null;

// Test hook only — allows deterministic mocked SDK tests without hitting external networks.
export function __setGatewayClientFactory(factory) {
  clientFactory = factory;
  clients.clear();
  availabilityCache.clear();
}

function getClient(workload = "reasoning") {
  const config = getAiConfig();
  if (!config.configured) {
    throw new HttpError(
      503,
      "Generative AI is unavailable. Configure GEMINI_API_KEY and Gemini model IDs for Free-tier access.",
    );
  }
  const apiKey =
    workload === "embedding"
      ? config.credentials.embedding
      : workload === "fast"
        ? config.credentials.fast
        : config.credentials.reasoning;
  if (!apiKey) {
    throw new HttpError(503, "Google Gemini credential is not configured for this workload.");
  }
  if (clientFactory) return clientFactory({ apiKey, workload, config });
  const cacheKey = `${workload}:${hashDigest(apiKey).slice(0, 12)}`;
  if (!clients.has(cacheKey)) {
    // The application owns retry policy and charges each interactive model dispatch once.
    clients.set(
      cacheKey,
      new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 1 } } }),
    );
  }
  return clients.get(cacheKey);
}

function resolveModel(tier = "reasoning", config = getAiConfig()) {
  if (tier === "embedding") return config.models.embedding;
  if (tier === "fast") return config.models.fast || config.models.reasoning;
  return config.models.reasoning;
}

function extractErrorStatus(error) {
  const candidate = error?.status ?? error?.statusCode ?? error?.code;
  const numeric = Number(candidate);
  if (Number.isFinite(numeric) && numeric >= 400 && numeric < 600) return numeric;
  const msg = String(error?.message || "");
  if (/\b429\b|RESOURCE_EXHAUSTED|quota/i.test(msg)) return 429;
  if (/\b401\b|UNAUTHENTICATED|API_KEY_INVALID/i.test(msg)) return 401;
  if (/\b403\b|PERMISSION_DENIED/i.test(msg)) return 403;
  if (/\b404\b|NOT_FOUND/i.test(msg)) return 404;
  if (/\b503\b|UNAVAILABLE/i.test(msg)) return 503;
  if (/\b504\b|DEADLINE_EXCEEDED/i.test(msg)) return 504;
  return 0;
}

function extractRetryAfter(error) {
  const headerVal = error?.headers?.get?.("retry-after") ?? error?.retryAfter;
  const parsed = Number(headerVal);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(86_400, Math.ceil(parsed));
  const msg = String(error?.message || "");
  const retryMatch = /retry in\s+(\d+(?:\.\d+)?)s/i.exec(msg);
  if (retryMatch) return Math.min(86_400, Math.ceil(Number(retryMatch[1])));
  return 60;
}

async function normalizeGatewayError(error, signal) {
  if (error instanceof HttpError) return error;
  if (signal?.aborted || error?.name === "AbortError") {
    return new HttpError(504, "The AI request timed out or was cancelled.");
  }
  const status = extractErrorStatus(error);
  if (status === 429) {
    const retryAfter = extractRetryAfter(error);
    await recordProviderFailure(429, retryAfter).catch(() => {});
    return makeQuotaError(retryAfter, "provider_limit");
  }
  if (status >= 500 || status === 0) {
    await recordProviderFailure(status || 503).catch(() => {});
  }
  if (status === 401 || status === 403) {
    return new HttpError(
      503,
      "The configured Google Gemini credential or model permission is unavailable.",
    );
  }
  if (status === 404) {
    return new HttpError(
      503,
      "The configured Gemini model ID was not found. Check GEMINI_FAST_MODEL / GEMINI_REASONING_MODEL.",
    );
  }
  if (status === 504) {
    return new HttpError(504, "Google Gemini timed out. Please try again.");
  }
  return new HttpError(503, "Google Gemini is temporarily unavailable. Please try again later.");
}

function buildConfig({
  model,
  systemInstruction,
  tools,
  toolMode = "AUTO",
  temperature = 0.2,
  maxOutputTokens,
  responseMimeType,
  responseJsonSchema,
  abortSignal,
}) {
  const cfg = {
    temperature,
    maxOutputTokens,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(abortSignal ? { abortSignal } : {}),
    ...(responseMimeType ? { responseMimeType } : {}),
    ...(responseJsonSchema ? { responseJsonSchema } : {}),
  };
  if (model === "gemini-helium") {
    cfg.thinkingConfig = { thinkingLevel: ThinkingLevel.MINIMAL };
  } else if (/thinking/i.test(String(model || ""))) {
    cfg.thinkingConfig = { thinkingBudget: 256 };
  }
  if (Array.isArray(tools) && tools.length > 0) {
    cfg.tools = [{ functionDeclarations: tools }];
    const modeMap = {
      AUTO: FunctionCallingConfigMode.AUTO,
      NONE: FunctionCallingConfigMode.NONE,
      ANY: FunctionCallingConfigMode.ANY,
    };
    cfg.toolConfig = {
      functionCallingConfig: {
        mode: modeMap[toolMode] || FunctionCallingConfigMode.AUTO,
      },
    };
  }
  return cfg;
}

function extractUsage(usageMetadata, fallbackInput, fallbackOutput) {
  const inputTokens =
    Number.isInteger(usageMetadata?.promptTokenCount) && usageMetadata.promptTokenCount >= 0
      ? usageMetadata.promptTokenCount
      : fallbackInput;
  const outputTokens =
    Number.isInteger(usageMetadata?.candidatesTokenCount) && usageMetadata.candidatesTokenCount >= 0
      ? usageMetadata.candidatesTokenCount
      : fallbackOutput;
  const thoughtsTokens =
    Number.isInteger(usageMetadata?.thoughtsTokenCount) && usageMetadata.thoughtsTokenCount >= 0
      ? usageMetadata.thoughtsTokenCount
      : 0;
  const totalTokens =
    Number.isInteger(usageMetadata?.totalTokenCount) && usageMetadata.totalTokenCount >= 0
      ? usageMetadata.totalTokenCount
      : inputTokens + outputTokens + thoughtsTokens;
  return { inputTokens, outputTokens, thoughtsTokens, totalTokens };
}

function extractTextAndCalls(response, { trim = true } = {}) {
  let text = "";
  try {
    text = typeof response?.text === "string" ? response.text : "";
  } catch {
    text = "";
  }
  const parts = response?.candidates?.[0]?.content?.parts || [];
  if (!text) {
    text = parts
      .filter((p) => !p?.thought && typeof p?.text === "string")
      .map((p) => p.text)
      .join("");
  }
  const functionCalls = Array.isArray(response?.functionCalls)
    ? response.functionCalls
    : parts.filter((p) => p?.functionCall).map((p) => p.functionCall);
  const cleanCalls = functionCalls
    .filter((call) => call && typeof call.name === "string")
    .map((call) => ({
      name: call.name,
      args: call.args && typeof call.args === "object" ? call.args : {},
      id: typeof call.id === "string" ? call.id : undefined,
    }));
  return { text: trim ? text.trim() : text, functionCalls: cleanCalls, rawParts: parts };
}

export async function generateText({
  tier = "reasoning",
  contents,
  systemInstruction,
  tools,
  toolMode = "AUTO",
  temperature = 0.2,
  maxOutputTokens,
  userId = null,
  signal,
  retry = true,
  onModelCall,
}) {
  const config = getAiConfig();
  const model = resolveModel(tier, config);
  if (!model) throw new HttpError(503, "No Gemini model is configured for this request.");
  const outputCap = Math.min(
    config.limits.maxOutputTokens,
    maxOutputTokens || config.limits.maxOutputTokens,
  );
  const inputEstimate = estimateTokens({ systemInstruction, contents, tools });
  const timeoutSignal = AbortSignal.timeout(config.limits.requestTimeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  if (combinedSignal.aborted)
    throw await normalizeGatewayError(combinedSignal.reason, combinedSignal);
  const reservation = await reserveModelBudget(model, inputEstimate, outputCap, userId);
  const client = getClient(tier);

  try {
    const response = await withBackoff(
      () => {
        combinedSignal.throwIfAborted();
        onModelCall?.();
        return client.models.generateContent({
          model,
          contents,
          config: buildConfig({
            model,
            systemInstruction,
            tools,
            toolMode,
            temperature,
            maxOutputTokens: outputCap,
            abortSignal: combinedSignal,
          }),
        });
      },
      { maxRetries: retry ? 1 : 0, signal: combinedSignal },
    );
    combinedSignal.throwIfAborted();
    await recordProviderSuccess();
    const { text, functionCalls, rawParts } = extractTextAndCalls(response);
    const usage = extractUsage(response?.usageMetadata, inputEstimate, estimateTokens(text));
    await reconcileTokenBudget(reservation, usage.totalTokens);
    return { model, text, functionCalls, rawParts, usage };
  } catch (error) {
    throw await normalizeGatewayError(error, combinedSignal);
  }
}

export async function generateJson({
  tier = "fast",
  contents,
  systemInstruction,
  schema,
  temperature = 0.1,
  maxOutputTokens = 400,
  userId = null,
  signal,
}) {
  const config = getAiConfig();
  const model = resolveModel(tier, config);
  if (!model) throw new HttpError(503, "No Gemini model is configured for structured generation.");
  const inputEstimate = estimateTokens({ systemInstruction, contents, schema });
  const timeoutSignal = AbortSignal.timeout(config.limits.requestTimeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const reservation = await reserveModelBudget(model, inputEstimate, maxOutputTokens, userId);
  const client = getClient(tier);

  try {
    const response = await withBackoff(
      () =>
        client.models.generateContent({
          model,
          contents,
          config: buildConfig({
            model,
            systemInstruction,
            temperature,
            maxOutputTokens,
            responseMimeType: "application/json",
            responseJsonSchema: schema,
            abortSignal: combinedSignal,
          }),
        }),
      { maxRetries: 1, signal: combinedSignal },
    );
    await recordProviderSuccess();
    const { text } = extractTextAndCalls(response);
    const usage = extractUsage(response?.usageMetadata, inputEstimate, estimateTokens(text));
    await reconcileTokenBudget(reservation, usage.totalTokens);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HttpError(502, "Google Gemini returned invalid structured JSON.");
    }
    return { model, data: parsed, usage };
  } catch (error) {
    throw await normalizeGatewayError(error, combinedSignal);
  }
}

export async function* generateStream({
  tier = "reasoning",
  contents,
  systemInstruction,
  tools,
  toolMode = "AUTO",
  temperature = 0.25,
  maxOutputTokens,
  userId = null,
  signal,
  onModelCall,
}) {
  const config = getAiConfig();
  const model = resolveModel(tier, config);
  if (!model) throw new HttpError(503, "No Gemini model is configured for streaming.");
  const outputCap = Math.min(
    config.limits.maxOutputTokens,
    maxOutputTokens || config.limits.maxOutputTokens,
  );
  const inputEstimate = estimateTokens({ systemInstruction, contents, tools });
  const timeoutSignal = AbortSignal.timeout(config.limits.requestTimeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  if (combinedSignal.aborted)
    throw await normalizeGatewayError(combinedSignal.reason, combinedSignal);
  const reservation = await reserveModelBudget(model, inputEstimate, outputCap, userId);
  const client = getClient(tier);

  let fullText = "";
  let functionCalls = [];
  let rawParts = [];
  let usageMetadata = null;

  try {
    combinedSignal.throwIfAborted();
    onModelCall?.();
    const stream = await client.models.generateContentStream({
      model,
      contents,
      config: buildConfig({
        model,
        systemInstruction,
        tools,
        toolMode,
        temperature,
        maxOutputTokens: outputCap,
        abortSignal: combinedSignal,
      }),
    });
    for await (const chunk of stream) {
      if (combinedSignal.aborted) {
        throw new HttpError(504, "The AI stream was cancelled.");
      }
      if (chunk?.usageMetadata) usageMetadata = chunk.usageMetadata;
      const extracted = extractTextAndCalls(chunk, { trim: false });
      if (extracted.rawParts.length) rawParts.push(...extracted.rawParts);
      if (extracted.functionCalls.length) functionCalls.push(...extracted.functionCalls);
      if (extracted.text) {
        fullText += extracted.text;
        yield { type: "delta", text: extracted.text, model };
      }
    }
    combinedSignal.throwIfAborted();
    await recordProviderSuccess();
    const usage = extractUsage(usageMetadata, inputEstimate, estimateTokens(fullText));
    await reconcileTokenBudget(reservation, usage.totalTokens);
    yield { type: "complete", text: fullText.trim(), functionCalls, rawParts, usage, model };
  } catch (error) {
    throw await normalizeGatewayError(error, combinedSignal);
  }
}

export function embedText(text, options = {}) {
  const normalized = redactSensitiveText(text).trim().slice(0, 4000);
  const signal = options.signal;
  if (!signal) return embedNormalized(normalized, options);
  let pending = requestEmbeddings.get(signal);
  if (!pending) {
    pending = new Map();
    requestEmbeddings.set(signal, pending);
  }
  const key = (options.taskType || "RETRIEVAL_DOCUMENT") + ":" + normalized;
  if (!pending.has(key)) pending.set(key, embedNormalized(normalized, options));
  return pending.get(key);
}

async function embedNormalized(
  normalized,
  { taskType = "RETRIEVAL_DOCUMENT", priority = "normal", signal, onModelCall } = {},
) {
  const config = getAiConfig();
  if (!config.configured || !config.models.embedding || signal?.aborted) return null;
  if (!normalized) return null;
  const model = config.models.embedding;
  const expectedDim = config.limits.embeddingDimensions;
  const contentHash = hashDigest(`${taskType}:${expectedDim}:${normalized}`);

  if (config.features.embeddingCache) {
    try {
      const cached = await AiEmbeddingCache.findOne({
        contentHash,
        model,
        dimensions: expectedDim,
      }).lean();
      if (Array.isArray(cached?.embedding) && cached.embedding.length === expectedDim) {
        return { embedding: cached.embedding, model, dimensions: expectedDim, cached: true };
      }
    } catch {
      // Proceed without cache read.
    }
  }

  const timeoutSignal = AbortSignal.timeout(Math.min(10_000, config.limits.requestTimeoutMs));
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    combinedSignal.throwIfAborted();
    await reserveEmbeddingBudget({
      priority,
      tokens: Math.max(16, Math.ceil(normalized.length / 3.5)),
    });
    const client = getClient("embedding");
    const response = await withBackoff(
      () => {
        combinedSignal.throwIfAborted();
        onModelCall?.();
        return client.models.embedContent({
          model,
          contents: normalized,
          config: {
            outputDimensionality: expectedDim,
            taskType,
            abortSignal: combinedSignal,
          },
        });
      },
      { maxRetries: signal ? 0 : 1, signal: combinedSignal },
    );
    const values = response?.embeddings?.[0]?.values || response?.embedding?.values;
    if (!Array.isArray(values) || values.length !== expectedDim) return null;
    await recordProviderSuccess().catch(() => {});
    if (config.features.embeddingCache) {
      await AiEmbeddingCache.findOneAndUpdate(
        { contentHash, model },
        { $set: { dimensions: values.length, embedding: values } },
        { upsert: true },
      ).catch(() => {});
    }
    return { embedding: values, model, dimensions: values.length, cached: false };
  } catch (error) {
    const normalizedError = await normalizeGatewayError(error, combinedSignal);
    if (normalizedError.status === 429) return null;
    return null;
  }
}

export async function detectModelAvailability(tier = "reasoning") {
  const config = getAiConfig();
  const model = resolveModel(tier, config);
  if (!config.configured || !model) return { available: false, model: model || null };
  const cached = availabilityCache.get(model);
  if (cached && cached.expiresAt > Date.now()) {
    return { available: cached.available, model, cached: true };
  }
  try {
    const client = getClient(tier);
    if (typeof client.models?.get !== "function") {
      return { available: true, model, verified: false };
    }
    await client.models.get({ model });
    availabilityCache.set(model, { available: true, expiresAt: Date.now() + 600_000 });
    return { available: true, model, verified: true };
  } catch {
    availabilityCache.set(model, { available: false, expiresAt: Date.now() + 120_000 });
    return { available: false, model, verified: true };
  }
}
