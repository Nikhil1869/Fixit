import "server-only";
import mongoose from "mongoose";
import { randomUUID, createHash } from "node:crypto";
import { chargeRateLimit, peekRateLimit, rateLimit, refundRateLimit } from "@/lib/rate-limit";
import { HttpError } from "@/lib/http";
import { AiResponseCache, AiToolAudit, AiUsageRecord } from "@/model/ai-models";
import { getAiConfig } from "@/lib/ai/config";

export const QUOTA_MESSAGE =
  "The AI assistant has temporarily reached its free usage limit. Please try again later.";
export const BUSY_MESSAGE =
  "The assistant is finishing another reply. Please wait a few seconds and try again.";

// Verified Google AI Studio Free-tier project allowances and conservative internal caps.
// Separate workload credentials share the SAME project-level buckets (never keyed per API key).
export const MODEL_QUOTA_POLICIES = {
  "gemini-3.1-flash-lite": {
    providerRpm: 15,
    rpm: 12,
    rpd: 400,
    tpm: 200_000,
    tpd: 1_500_000,
  },
  "gemini-helium": {
    providerRpm: 5,
    rpm: 4,
    rpd: 16,
    tpm: 120_000,
    tpd: 1_000_000,
  },
  "gemini-embedding-2": {
    providerRpm: 100,
    rpm: 80,
    rpd: 800,
    tpm: 30_000,
    internalTpm: 24_000,
    tpd: 1_000_000,
  },
};

const DEFAULT_MODEL_POLICY = {
  providerRpm: 5,
  rpm: 4,
  rpd: 100,
  tpm: 60_000,
  tpd: 500_000,
};

export function getModelQuotaPolicy(model) {
  const key = String(model || "")
    .trim()
    .toLowerCase();
  return MODEL_QUOTA_POLICIES[key] || DEFAULT_MODEL_POLICY;
}

export const AI_LIMITS = {
  globalMinute: { key: "ai:google:project:global:minute", limit: 16, windowMs: 60_000 },
  globalDay: { key: "ai:google:project:global:day", limit: 500, windowMs: 86_400_000 },
  perUserMinute: { limit: 10, windowMs: 60_000 },
  perAnonymousMinute: { limit: 12, windowMs: 60_000 },
  modelMinute: { limit: 12, windowMs: 60_000 },
  modelDay: { limit: 400, windowMs: 86_400_000 },
  tokensMinute: { key: "ai:google:project:tokens:minute", limit: 120_000, windowMs: 60_000 },
  tokensDay: { key: "ai:google:project:tokens:day", limit: 1_500_000, windowMs: 86_400_000 },
  embeddingMinute: { key: "ai:google:project:embed:minute", limit: 80, windowMs: 60_000 },
  embeddingTokensMinute: {
    key: "ai:google:project:embed:tokens:minute",
    limit: 24_000,
    windowMs: 60_000,
  },
  embeddingDay: {
    key: "ai:google:project:embed:day",
    limit: MODEL_QUOTA_POLICIES["gemini-embedding-2"].rpd,
    windowMs: 86_400_000,
  },
  backgroundEmbedReservePct: 0.75,
  maxQueuedWaiters: 8,
  circuitFailureThreshold: 4,
  circuitOpenMs: 60_000,
};

const controls = () => mongoose.connection.collection("chatcontrols");
const CONTROL_ID = "google";

export function hashDigest(value) {
  return createHash("sha256")
    .update(String(value || ""))
    .digest("hex");
}

export function estimateTokens(input) {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  if (!text) return 0;
  // Indic scripts (Devanagari/Telugu) typically tokenize slightly denser than ASCII.
  const indicChars = (text.match(/[\u0900-\u097F\u0C00-\u0C7F]/g) || []).length;
  const asciiOrOther = text.length - indicChars;
  return Math.ceil(asciiOrOther / 3.8 + indicChars / 1.8) + 64;
}

export function formatWait(seconds) {
  const rounded = Math.max(1, Math.ceil(seconds));
  if (rounded < 60) return `about ${rounded} ${rounded === 1 ? "second" : "seconds"}`;
  if (rounded < 3600) {
    const minutes = Math.ceil(rounded / 60);
    return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  const hours = Math.ceil(rounded / 3600);
  return `about ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

export function quotaMessage(seconds = 60, reason = "minute_limit") {
  if (reason === "busy") return BUSY_MESSAGE;
  if (reason === "circuit_open") {
    return `Advanced AI assistance is temporarily paused after provider errors. Please try again in ${formatWait(seconds)}.`;
  }
  if (reason === "daily_limit") {
    return `The AI assistant has reached today's free usage limit. Please check back in ${formatWait(seconds)}.`;
  }
  if (seconds > 0) {
    return `The AI assistant has temporarily reached its free usage limit. Please try again in ${formatWait(seconds)}.`;
  }
  return QUOTA_MESSAGE;
}

export function makeQuotaError(seconds = 60, reason = "minute_limit") {
  const retryAfter = Math.max(1, Math.ceil(seconds));
  const error = new HttpError(429, quotaMessage(retryAfter, reason));
  error.retryAfter = retryAfter;
  error.reason = reason;
  return error;
}

export async function withAiLease(fn) {
  const now = Date.now();
  const owner = randomUUID();
  try {
    await controls().findOneAndUpdate(
      {
        _id: CONTROL_ID,
        $and: [
          { $or: [{ leaseUntil: { $lte: now } }, { leaseUntil: { $exists: false } }] },
          { $or: [{ cooldownUntil: { $lte: now } }, { cooldownUntil: { $exists: false } }] },
        ],
      },
      { $set: { owner, leaseUntil: now + 45_000, updatedAt: new Date(now) } },
      { upsert: true },
    );
  } catch (error) {
    if (error?.code === 11000) {
      const state = await controls().findOne({ _id: CONTROL_ID });
      if (state?.cooldownUntil > now) {
        throw makeQuotaError((state.cooldownUntil - now) / 1000, "provider_limit");
      }
      throw makeQuotaError(5, "busy");
    }
    throw error;
  }
  try {
    return await fn();
  } finally {
    await controls()
      .updateOne(
        { _id: CONTROL_ID, owner },
        { $set: { leaseUntil: 0, updatedAt: new Date() }, $unset: { owner: "" } },
      )
      .catch(() => {});
  }
}

export async function acquireAiLease(fn, signal, maxWaitMs = 8000, priority = "normal") {
  const effectiveWait = priority === "low" ? Math.min(2000, maxWaitMs) : maxWaitMs;
  const deadline = Date.now() + effectiveWait;
  const sleepMs = priority === "high" ? 200 : 350;
  while (true) {
    signal?.throwIfAborted();
    try {
      return await withAiLease(fn);
    } catch (error) {
      if (error?.status !== 429 || error?.reason !== "busy" || Date.now() >= deadline) {
        throw error;
      }
      if (signal?.aborted) throw error;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, sleepMs);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}

export async function withBackoff(fn, { maxRetries = 1, signal } = {}) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (error) {
      const transient =
        error?.status === 500 ||
        error?.status === 502 ||
        error?.status === 503 ||
        error?.status === 504 ||
        error?.name === "FetchError";
      // Never retry 429 quota exhaustion or client errors.
      if (!transient || attempt >= maxRetries || signal?.aborted) throw error;
      const jitter = Math.floor(Math.random() * 250);
      const delayMs = Math.min(2000, 300 * 2 ** attempt + jitter);
      attempt += 1;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}

export async function recordProviderSuccess() {
  await controls().updateOne(
    { _id: CONTROL_ID },
    {
      $set: { consecutiveFailures: 0, circuitOpenUntil: 0, updatedAt: new Date() },
    },
    { upsert: true },
  );
}

export async function recordProviderFailure(status, retryAfterSeconds = 0) {
  const now = Date.now();
  if (status === 429) {
    const cooldownMs = Math.min(86_400, Math.max(15, retryAfterSeconds || 60)) * 1000;
    await controls().updateOne(
      { _id: CONTROL_ID },
      {
        $max: { cooldownUntil: now + cooldownMs },
        $set: { updatedAt: new Date(now) },
      },
      { upsert: true },
    );
    return;
  }
  const updated = await controls().findOneAndUpdate(
    { _id: CONTROL_ID },
    { $inc: { consecutiveFailures: 1 }, $set: { updatedAt: new Date(now) } },
    { upsert: true, returnDocument: "after" },
  );
  const failures = updated?.consecutiveFailures ?? updated?.value?.consecutiveFailures ?? 0;
  if (failures >= AI_LIMITS.circuitFailureThreshold) {
    await controls().updateOne(
      { _id: CONTROL_ID },
      {
        $max: { circuitOpenUntil: now + AI_LIMITS.circuitOpenMs },
        $set: { consecutiveFailures: 0, updatedAt: new Date(now) },
      },
    );
  }
}

export async function getAiHealth(userId = null, minTokens = 1200) {
  const config = getAiConfig();
  if (!config.enabled) {
    return { available: false, mode: "unavailable", reason: "disabled" };
  }
  if (!config.configured) {
    return { available: false, mode: "unavailable", reason: "not_configured" };
  }
  const now = Date.now();
  const state = await controls().findOne({ _id: CONTROL_ID });
  if (state?.circuitOpenUntil > now) {
    const retryAfter = Math.max(1, Math.ceil((state.circuitOpenUntil - now) / 1000));
    return {
      available: false,
      mode: "degraded",
      reason: "circuit_open",
      retryAfter,
      message: quotaMessage(retryAfter, "circuit_open"),
      circuitOpen: true,
    };
  }
  if (!config.freeTierOnly) {
    return { available: true, mode: "ai", circuitOpen: false };
  }
  const userKey = userId ? `ai:google:user:${userId}` : "ai:google:anonymous";
  const userLimit = userId ? AI_LIMITS.perUserMinute.limit : AI_LIMITS.perAnonymousMinute.limit;
  const checks = [
    { ...AI_LIMITS.globalDay, cost: 1, reason: "daily_limit" },
    { ...AI_LIMITS.tokensDay, cost: minTokens, reason: "daily_limit" },
    { ...AI_LIMITS.globalMinute, cost: 1, reason: "minute_limit" },
    { ...AI_LIMITS.tokensMinute, cost: minTokens, reason: "minute_limit" },
    { key: userKey, limit: userLimit, windowMs: 60_000, cost: 1, reason: "minute_limit" },
  ];
  let blocked = null;
  const consider = (reason, retryAfter) => {
    const seconds = Math.max(1, Math.ceil(retryAfter));
    if (
      !blocked ||
      (reason === "daily_limit" && blocked.reason !== "daily_limit") ||
      (reason === blocked.reason && seconds > blocked.retryAfter) ||
      (blocked.reason !== "daily_limit" && seconds > blocked.retryAfter)
    ) {
      blocked = { reason, retryAfter: seconds };
    }
  };
  if (state?.cooldownUntil > now) {
    consider("provider_limit", (state.cooldownUntil - now) / 1000);
  }
  const results = await Promise.all(
    checks.map((c) =>
      peekRateLimit(c.key, c.limit, c.windowMs, c.cost).then((r) => ({ reason: c.reason, ...r })),
    ),
  );
  for (const res of results) {
    if (!res.allowed) consider(res.reason, res.retryAfter);
  }
  if (blocked) {
    return {
      available: false,
      mode: "limit_reached",
      reason: blocked.reason,
      retryAfter: blocked.retryAfter,
      message: quotaMessage(blocked.retryAfter, blocked.reason),
      circuitOpen: false,
    };
  }
  return { available: true, mode: "ai", circuitOpen: false };
}

export async function reserveModelBudget(model, inputTokens, maxOutputTokens, userId = null) {
  const config = getAiConfig();
  if (inputTokens > config.limits.maxInputTokens) {
    throw new HttpError(
      400,
      "This conversation exceeds the AI context budget. Clear chat or shorten your question.",
    );
  }
  const now = Date.now();
  const state = await controls().findOne({ _id: CONTROL_ID });
  if (state?.circuitOpenUntil > now) {
    throw makeQuotaError((state.circuitOpenUntil - now) / 1000, "circuit_open");
  }
  if (state?.cooldownUntil > now) {
    throw makeQuotaError((state.cooldownUntil - now) / 1000, "provider_limit");
  }
  const policy = getModelQuotaPolicy(model);
  const reservedTokens = inputTokens + maxOutputTokens;
  // Project-aware model buckets: never keyed per API key because Free-tier quotas are project-wide.
  const modelKey = hashDigest(
    String(model || "")
      .trim()
      .toLowerCase(),
  ).slice(0, 16);
  const modelMinKey = `ai:google:project:model:${modelKey}:minute`;
  const modelDayKey = `ai:google:project:model:${modelKey}:day`;
  const userKey = userId ? `ai:google:user:${userId}` : "ai:google:anonymous";
  const userLimit = userId ? AI_LIMITS.perUserMinute.limit : AI_LIMITS.perAnonymousMinute.limit;

  const prechecks = await Promise.all([
    peekRateLimit(
      AI_LIMITS.globalDay.key,
      AI_LIMITS.globalDay.limit,
      AI_LIMITS.globalDay.windowMs,
      1,
    ).then((r) => ({ reason: "daily_limit", ...r })),
    peekRateLimit(modelDayKey, policy.rpd, 86_400_000, 1).then((r) => ({
      reason: "daily_limit",
      ...r,
    })),
    peekRateLimit(
      AI_LIMITS.tokensDay.key,
      AI_LIMITS.tokensDay.limit,
      AI_LIMITS.tokensDay.windowMs,
      reservedTokens,
    ).then((r) => ({ reason: "daily_limit", ...r })),
    peekRateLimit(
      AI_LIMITS.globalMinute.key,
      AI_LIMITS.globalMinute.limit,
      AI_LIMITS.globalMinute.windowMs,
      1,
    ).then((r) => ({ reason: "minute_limit", ...r })),
    peekRateLimit(modelMinKey, policy.rpm, 60_000, 1).then((r) => ({
      reason: "minute_limit",
      ...r,
    })),
    peekRateLimit(
      AI_LIMITS.tokensMinute.key,
      AI_LIMITS.tokensMinute.limit,
      AI_LIMITS.tokensMinute.windowMs,
      reservedTokens,
    ).then((r) => ({ reason: "minute_limit", ...r })),
    peekRateLimit(userKey, userLimit, 60_000, 1).then((r) => ({ reason: "minute_limit", ...r })),
  ]);
  const failed = prechecks.find((p) => !p.allowed);
  if (failed) throw makeQuotaError(failed.retryAfter, failed.reason);

  try {
    await Promise.all([
      rateLimit(
        AI_LIMITS.globalMinute.key,
        AI_LIMITS.globalMinute.limit,
        AI_LIMITS.globalMinute.windowMs,
      ),
      rateLimit(AI_LIMITS.globalDay.key, AI_LIMITS.globalDay.limit, AI_LIMITS.globalDay.windowMs),
      rateLimit(modelMinKey, policy.rpm, 60_000),
      rateLimit(modelDayKey, policy.rpd, 86_400_000),
      rateLimit(userKey, userLimit, 60_000),
    ]);
    const minuteBucket = await rateLimit(
      AI_LIMITS.tokensMinute.key,
      AI_LIMITS.tokensMinute.limit,
      AI_LIMITS.tokensMinute.windowMs,
      reservedTokens,
    );
    const dayBucket = await rateLimit(
      AI_LIMITS.tokensDay.key,
      AI_LIMITS.tokensDay.limit,
      AI_LIMITS.tokensDay.windowMs,
      reservedTokens,
    );
    return { reservedTokens, minuteBucket, dayBucket };
  } catch (error) {
    if (error?.status === 429) throw makeQuotaError(error.retryAfter || 60, "minute_limit");
    throw error;
  }
}

export async function reserveEmbeddingBudget({ priority = "normal", tokens = 120 } = {}) {
  const effectiveMinuteLimit =
    priority === "low"
      ? Math.floor(AI_LIMITS.embeddingMinute.limit * AI_LIMITS.backgroundEmbedReservePct)
      : AI_LIMITS.embeddingMinute.limit;
  const effectiveTpmLimit =
    priority === "low"
      ? Math.floor(AI_LIMITS.embeddingTokensMinute.limit * AI_LIMITS.backgroundEmbedReservePct)
      : AI_LIMITS.embeddingTokensMinute.limit;
  const estTokens = Math.max(1, Math.min(2048, Math.trunc(tokens || 120)));
  const prechecks = await Promise.all([
    peekRateLimit(
      AI_LIMITS.embeddingDay.key,
      AI_LIMITS.embeddingDay.limit,
      AI_LIMITS.embeddingDay.windowMs,
      1,
    ).then((r) => ({ reason: "daily_limit", ...r })),
    peekRateLimit(
      AI_LIMITS.embeddingMinute.key,
      effectiveMinuteLimit,
      AI_LIMITS.embeddingMinute.windowMs,
      1,
    ).then((r) => ({ reason: "minute_limit", ...r })),
    peekRateLimit(
      AI_LIMITS.embeddingTokensMinute.key,
      effectiveTpmLimit,
      AI_LIMITS.embeddingTokensMinute.windowMs,
      estTokens,
    ).then((r) => ({ reason: "minute_limit", ...r })),
  ]);
  const failed = prechecks.find((p) => !p.allowed);
  if (failed) throw makeQuotaError(failed.retryAfter, failed.reason);
  await Promise.all([
    rateLimit(
      AI_LIMITS.embeddingMinute.key,
      effectiveMinuteLimit,
      AI_LIMITS.embeddingMinute.windowMs,
    ),
    rateLimit(
      AI_LIMITS.embeddingTokensMinute.key,
      effectiveTpmLimit,
      AI_LIMITS.embeddingTokensMinute.windowMs,
      estTokens,
    ),
    rateLimit(
      AI_LIMITS.embeddingDay.key,
      AI_LIMITS.embeddingDay.limit,
      AI_LIMITS.embeddingDay.windowMs,
    ),
  ]);
}

export async function getProjectQuotaSnapshot() {
  const config = getAiConfig();
  const models = [config.models.fast, config.models.reasoning, config.models.embedding].filter(
    Boolean,
  );
  const uniqueModels = [...new Set(models)];
  const modelPolicies = {};
  for (const m of uniqueModels) {
    const p = getModelQuotaPolicy(m);
    modelPolicies[m] = { providerRpm: p.providerRpm, internalRpm: p.rpm, internalRpd: p.rpd };
  }
  const [globalMin, globalDay, embedMin, embedTpm, embedDay] = await Promise.all([
    peekRateLimit(AI_LIMITS.globalMinute.key, AI_LIMITS.globalMinute.limit, 60_000, 1),
    peekRateLimit(AI_LIMITS.globalDay.key, AI_LIMITS.globalDay.limit, 86_400_000, 1),
    peekRateLimit(AI_LIMITS.embeddingMinute.key, AI_LIMITS.embeddingMinute.limit, 60_000, 1),
    peekRateLimit(
      AI_LIMITS.embeddingTokensMinute.key,
      AI_LIMITS.embeddingTokensMinute.limit,
      60_000,
      1,
    ),
    peekRateLimit(AI_LIMITS.embeddingDay.key, AI_LIMITS.embeddingDay.limit, 86_400_000, 1),
  ]);
  return {
    scope: "project_wide_model_buckets",
    modelPolicies,
    globalMinuteAllowed: globalMin.allowed,
    globalDayAllowed: globalDay.allowed,
    embeddingMinuteAllowed: embedMin.allowed,
    embeddingTpmAllowed: embedTpm.allowed,
    embeddingDayAllowed: embedDay.allowed,
  };
}

export async function reconcileTokenBudget(reservation, actualTokens) {
  if (!reservation || !Number.isInteger(actualTokens) || actualTokens < 0) return;
  const diff = reservation.reservedTokens - actualTokens;
  if (diff > 0) {
    await Promise.all([
      refundRateLimit(reservation.minuteBucket?.id, diff),
      refundRateLimit(reservation.dayBucket?.id, diff),
    ]);
  } else if (diff < 0) {
    const overage = -diff;
    await Promise.all([
      chargeRateLimit(reservation.minuteBucket?.id, overage, reservation.minuteBucket?.expiresAt),
      chargeRateLimit(reservation.dayBucket?.id, overage, reservation.dayBucket?.expiresAt),
    ]);
  }
}

export async function getPublicCachedResponse(cacheKey) {
  try {
    const hit = await AiResponseCache.findOne({
      cacheKey,
      scope: "public",
      expiresAt: { $gt: new Date() },
    }).lean();
    return hit?.value || null;
  } catch {
    return null;
  }
}

export async function setPublicCachedResponse(cacheKey, intent, value, model, ttlMs = 600_000) {
  try {
    await AiResponseCache.findOneAndUpdate(
      { cacheKey },
      {
        $set: {
          scope: "public",
          intent,
          value,
          model: model || "deterministic",
          expiresAt: new Date(Date.now() + ttlMs),
        },
      },
      { upsert: true },
    );
  } catch {
    // Caching is best-effort; never fail a user response on cache write errors.
  }
}

export async function recordAiUsage(entry) {
  const config = getAiConfig();
  if (!config.features.quotaMonitoring) return;
  try {
    await AiUsageRecord.create({
      userId:
        entry.userId && /^[a-f0-9]{24}$/i.test(String(entry.userId)) ? entry.userId : undefined,
      requestHash: entry.requestHash || undefined,
      intent: entry.intent || undefined,
      route: entry.route || undefined,
      model: entry.model || undefined,
      inputTokens: Math.max(0, Math.trunc(entry.inputTokens || 0)),
      outputTokens: Math.max(0, Math.trunc(entry.outputTokens || 0)),
      totalTokens: Math.max(0, Math.trunc(entry.totalTokens || 0)),
      latencyMs: Math.max(0, Math.trunc(entry.latencyMs || 0)),
      cacheHit: Boolean(entry.cacheHit),
      fallbackUsed: Boolean(entry.fallbackUsed),
      status: entry.status || "ok",
      errorCode: entry.errorCode || undefined,
      ragChunks: Math.max(0, Math.trunc(entry.ragChunks || 0)),
      memoryItems: Math.max(0, Math.trunc(entry.memoryItems || 0)),
      toolsUsed: Array.isArray(entry.toolsUsed) ? entry.toolsUsed.slice(0, 10) : [],
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    });
  } catch {
    // Telemetry must never break assistant replies or leak driver errors.
  }
}

export async function recordToolAudit(entry) {
  try {
    await AiToolAudit.create({
      userId:
        entry.userId && /^[a-f0-9]{24}$/i.test(String(entry.userId)) ? entry.userId : undefined,
      conversationId:
        entry.conversationId && /^[a-f0-9]{24}$/i.test(String(entry.conversationId))
          ? entry.conversationId
          : undefined,
      toolName: String(entry.toolName || "unknown").slice(0, 64),
      role: entry.role || "guest",
      authorized: Boolean(entry.authorized),
      status: entry.status || "ok",
      durationMs: Math.max(0, Math.trunc(entry.durationMs || 0)),
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    });
  } catch {
    // Never leak driver errors or disrupt execution.
  }
}
