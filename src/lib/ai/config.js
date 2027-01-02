import "server-only";

const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,80}$/i;
const DISALLOWED_PAID_PATTERN = /(^|-)(pro|ultra|paid)(?=-|$)/i;

function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw === "true";
}

function intEnv(name, fallback, min, max) {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function cleanModel(name) {
  const value = (process.env[name] || "").trim();
  if (!value) return "";
  if (!MODEL_ID_PATTERN.test(value)) return "";
  return value;
}

function cleanKey(name) {
  const value = (process.env[name] || "").trim();
  return value.length >= 10 ? value : "";
}

export function getAiConfig() {
  const enabled = boolEnv("AI_ENABLED", true);
  const provider = (process.env.AI_PROVIDER || "").trim().toLowerCase();
  const freeTierOnly = boolEnv("AI_FREE_TIER_ONLY", true);
  const allowPaidUsage = boolEnv("AI_ALLOW_PAID_USAGE", false);

  // Authorized credential separation only — never key rotation to evade provider quotas.
  const reasoningApiKey = cleanKey("GEMINI_API_KEY");
  const fastApiKey = cleanKey("GEMINI_FAST_API_KEY") || reasoningApiKey;
  const embeddingApiKey = cleanKey("GEMINI_EMBEDDING_API_KEY") || reasoningApiKey;

  const reasoningModel = cleanModel("GEMINI_REASONING_MODEL");
  const fastModel = cleanModel("GEMINI_FAST_MODEL") || reasoningModel;
  const embeddingModel = cleanModel("GEMINI_EMBEDDING_MODEL");

  const paidBlocked =
    allowPaidUsage ||
    (freeTierOnly &&
      (DISALLOWED_PAID_PATTERN.test(reasoningModel) || DISALLOWED_PAID_PATTERN.test(fastModel)));

  const googleConfigured =
    enabled &&
    provider === "google" &&
    !allowPaidUsage &&
    !paidBlocked &&
    Boolean(reasoningApiKey) &&
    Boolean(reasoningModel);

  return {
    enabled,
    provider: provider || "unconfigured",
    freeTierOnly,
    allowPaidUsage,
    paidBlocked,
    configured: googleConfigured,
    credentials: {
      reasoning: reasoningApiKey,
      fast: fastApiKey,
      embedding: embeddingApiKey,
    },
    models: {
      reasoning: reasoningModel,
      fast: fastModel,
      embedding: embeddingModel,
    },
    features: {
      harness: boolEnv("AI_HARNESS_ENABLED", true),
      directCommands: boolEnv("AI_DIRECT_COMMANDS_ENABLED", true),
      modelRouting: boolEnv("AI_MODEL_ROUTING_ENABLED", true),
      interactiveReasoning: boolEnv("AI_INTERACTIVE_REASONING_ENABLED", true),
      toolCalling: boolEnv("AI_TOOL_CALLING_ENABLED", true),
      memory: boolEnv("AI_MEMORY_ENABLED", true),
      persistentMemory: boolEnv("AI_PERSISTENT_MEMORY_ENABLED", true),
      memoryConsentRequired: boolEnv("AI_MEMORY_CONSENT_REQUIRED", true),
      contextCompression: boolEnv("AI_CONTEXT_COMPRESSION_ENABLED", true),
      rag: boolEnv("AI_RAG_ENABLED", true),
      hybridSearch: boolEnv("AI_HYBRID_SEARCH_ENABLED", true),
      embeddingCache: boolEnv("AI_EMBEDDING_CACHE_ENABLED", true),
      quotaMonitoring: boolEnv("AI_QUOTA_MONITORING_ENABLED", true),
      requestDeduplication: boolEnv("AI_REQUEST_DEDUPLICATION_ENABLED", true),
    },
    limits: {
      maxToolCalls: intEnv("AI_MAX_TOOL_CALLS", 5, 1, 5),
      requestTimeoutMs: intEnv("AI_REQUEST_TIMEOUT_MS", 30000, 1000, 35000),
      maxOutputTokens: 1200,
      maxInputTokens: 6000,
      maxHistoryMessages: 12,
      maxConversationChars: 12000,
      maxUserMessageChars: 1500,
      embeddingDimensions: 768,
    },
  };
}

export function getPublicAiCapabilities(config = getAiConfig()) {
  return {
    provider: "google",
    enabled: config.enabled,
    configured: config.configured,
    freeTierOnly: config.freeTierOnly,
    models: {
      reasoning: config.configured ? config.models.reasoning : null,
      fast: config.configured ? config.models.fast : null,
      embedding: config.configured && config.models.embedding ? config.models.embedding : null,
    },
    features: {
      streaming: true,
      memory: config.features.memory && config.features.persistentMemory,
      memoryConsentRequired: config.features.memoryConsentRequired,
      rag: config.features.rag,
      directCommands: config.features.directCommands,
      languages: ["en", "hi", "te", "hinglish"],
    },
  };
}
