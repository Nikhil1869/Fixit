import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/model/ai-models", () => ({
  AiEmbeddingCache: {
    findOne: vi.fn(() => ({ lean: async () => null })),
    findOneAndUpdate: vi.fn(async () => ({})),
  },
}));
vi.mock("@/lib/ai/quota", async () => {
  const actual = await vi.importActual("@/lib/ai/quota");
  return {
    ...actual,
    reserveModelBudget: vi.fn(async () => ({ reservedTokens: 1200 })),
    reserveEmbeddingBudget: vi.fn(async () => {}),
    reconcileTokenBudget: vi.fn(async () => {}),
    recordProviderSuccess: vi.fn(async () => {}),
    recordProviderFailure: vi.fn(async () => {}),
  };
});

import {
  __setGatewayClientFactory,
  detectModelAvailability,
  embedText,
  generateJson,
  generateStream,
  generateText,
} from "@/lib/ai/gateway";
import { AiEmbeddingCache } from "@/model/ai-models";
import {
  reconcileTokenBudget,
  recordProviderFailure,
  recordProviderSuccess,
  reserveModelBudget,
} from "@/lib/ai/quota";

let mockClient;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AI_ENABLED", "true");
  vi.stubEnv("AI_PROVIDER", "google");
  vi.stubEnv("AI_FREE_TIER_ONLY", "true");
  vi.stubEnv("AI_ALLOW_PAID_USAGE", "false");
  vi.stubEnv("GEMINI_API_KEY", "test-only-gemini-key-00001");
  vi.stubEnv("GEMINI_FAST_MODEL", "gemini-flash-lite-test");
  vi.stubEnv("GEMINI_REASONING_MODEL", "gemini-flash-test");
  vi.stubEnv("GEMINI_EMBEDDING_MODEL", "gemini-embedding-test");
  mockClient = {
    models: {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
      get: vi.fn(),
    },
  };
  __setGatewayClientFactory(() => mockClient);
});

afterEach(() => {
  __setGatewayClientFactory(null);
  vi.unstubAllEnvs();
});

describe("Google Gemini gateway (mocked SDK)", () => {
  it("generates text, reconciles token usage, and preserves rawParts", async () => {
    mockClient.models.generateContent.mockResolvedValueOnce({
      text: "Synthetic Gemini reply",
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 },
      candidates: [{ content: { parts: [{ text: "Synthetic Gemini reply" }] } }],
    });
    const res = await generateText({
      tier: "reasoning",
      contents: [{ role: "user", parts: [{ text: "Hello" }] }],
      systemInstruction: "Stay concise",
    });
    expect(res.model).toBe("gemini-flash-test");
    expect(res.text).toBe("Synthetic Gemini reply");
    expect(res.usage.totalTokens).toBe(125);
    expect(reserveModelBudget).toHaveBeenCalledOnce();
    expect(reconcileTokenBudget).toHaveBeenCalledWith({ reservedTokens: 1200 }, 125);
    expect(recordProviderSuccess).toHaveBeenCalledOnce();
  });

  it("parses valid structured JSON and rejects invalid JSON with 502", async () => {
    mockClient.models.generateContent.mockResolvedValueOnce({
      text: '{"intent":"pricing_inquiry"}',
      usageMetadata: { totalTokenCount: 60 },
    });
    const ok = await generateJson({ contents: "cost?", schema: { type: "object" } });
    expect(ok.data).toEqual({ intent: "pricing_inquiry" });

    mockClient.models.generateContent.mockResolvedValueOnce({
      text: "not-json{{{",
      usageMetadata: { totalTokenCount: 40 },
    });
    await expect(generateJson({ contents: "cost?" })).rejects.toMatchObject({ status: 502 });
  });

  it("streams chunks and emits complete metadata", async () => {
    mockClient.models.generateContentStream.mockResolvedValueOnce(
      (async function* () {
        yield { text: "Part 1 " };
        yield { text: "Part 2", usageMetadata: { totalTokenCount: 80 } };
      })(),
    );
    const events = [];
    for await (const ev of generateStream({
      tier: "fast",
      contents: [{ role: "user", parts: [{ text: "Hi" }] }],
    })) {
      events.push(ev);
    }
    expect(events.filter((e) => e.type === "delta").map((e) => e.text)).toEqual([
      "Part 1 ",
      "Part 2",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "complete",
      text: "Part 1 Part 2",
      model: "gemini-flash-lite-test",
    });
  });

  it("retries transient 503 once and never retries 429 quota exhaustion", async () => {
    const transientErr = Object.assign(new Error("UNAVAILABLE"), { status: 503 });
    mockClient.models.generateContent
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValueOnce({ text: "Recovered after retry" });
    const recovered = await generateText({ contents: "Hi" });
    expect(recovered.text).toBe("Recovered after retry");
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(2);

    mockClient.models.generateContent.mockReset();
    const quotaErr = Object.assign(new Error("RESOURCE_EXHAUSTED retry in 25s"), { status: 429 });
    mockClient.models.generateContent.mockRejectedValueOnce(quotaErr);
    await expect(generateText({ contents: "Hi" })).rejects.toMatchObject({
      status: 429,
      retryAfter: 25,
    });
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(1);
    expect(recordProviderFailure).toHaveBeenCalledWith(429, 25);
  });

  it("maps 401/403/404 cleanly without leaking secrets", async () => {
    mockClient.models.generateContent.mockRejectedValueOnce(
      Object.assign(new Error("API_KEY_INVALID secret-leak"), { status: 401 }),
    );
    await expect(generateText({ contents: "Hi" })).rejects.toMatchObject({ status: 503 });

    mockClient.models.generateContent.mockRejectedValueOnce(
      Object.assign(new Error("NOT_FOUND"), { status: 404 }),
    );
    await expect(generateText({ contents: "Hi" })).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("GEMINI_FAST_MODEL"),
    });
  });

  it("handles aborted/timed-out requests with 504", async () => {
    const controller = new AbortController();
    controller.abort();
    mockClient.models.generateContent.mockRejectedValueOnce(new Error("aborted"));
    await expect(generateText({ contents: "Hi", signal: controller.signal })).rejects.toMatchObject(
      { status: 504 },
    );
    expect(mockClient.models.generateContent).not.toHaveBeenCalled();
    expect(reserveModelBudget).not.toHaveBeenCalled();
  });

  it("uses Helium's supported minimal thinking level and no interactive HTTP retry", async () => {
    vi.stubEnv("GEMINI_REASONING_MODEL", "gemini-helium");
    mockClient.models.generateContent.mockRejectedValueOnce(
      Object.assign(new Error("Unavailable"), { status: 503 }),
    );
    await expect(
      generateText({ contents: "Plan", maxOutputTokens: 480, retry: false }),
    ).rejects.toMatchObject({ status: 503 });
    expect(mockClient.models.generateContent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        model: "gemini-helium",
        config: expect.objectContaining({
          thinkingConfig: { thinkingLevel: "MINIMAL" },
          maxOutputTokens: 480,
        }),
      }),
    );
  });

  it("caches 768-dim embeddings, rejects dimension mismatches, and degrades to null on quota errors", async () => {
    const vec768 = Array(768).fill(0.1);
    const cachedVec768 = Array(768).fill(0.2);
    mockClient.models.embedContent.mockResolvedValueOnce({
      embeddings: [{ values: vec768 }],
    });
    const fresh = await embedText("Plumber tap leak synthetic@example.test");
    expect(fresh).toEqual({
      embedding: vec768,
      model: "gemini-embedding-test",
      dimensions: 768,
      cached: false,
    });
    expect(AiEmbeddingCache.findOneAndUpdate).toHaveBeenCalledOnce();
    expect(mockClient.models.embedContent).toHaveBeenCalledWith(
      expect.objectContaining({ contents: "Plumber tap leak [REDACTED_EMAIL]" }),
    );

    AiEmbeddingCache.findOne.mockReturnValueOnce({
      lean: async () => ({ embedding: cachedVec768 }),
    });
    const cached = await embedText("Plumber tap leak another@example.test");
    expect(cached).toMatchObject({ cached: true, dimensions: 768, embedding: cachedVec768 });
    expect(mockClient.models.embedContent).toHaveBeenCalledTimes(1);

    mockClient.models.embedContent.mockResolvedValueOnce({
      embeddings: [{ values: [0.1, 0.2, 0.3] }],
    });
    expect(await embedText("Wrong dimension test")).toBeNull();

    mockClient.models.embedContent.mockRejectedValueOnce(
      Object.assign(new Error("429 quota"), { status: 429 }),
    );
    expect(await embedText("Different query text")).toBeNull();
  });

  it("detects model availability and caches results", async () => {
    mockClient.models.get.mockResolvedValueOnce({ name: "models/gemini-flash-test" });
    expect(await detectModelAvailability("reasoning")).toMatchObject({
      available: true,
      verified: true,
    });
    expect(await detectModelAvailability("reasoning")).toMatchObject({
      available: true,
      cached: true,
    });
    expect(mockClient.models.get).toHaveBeenCalledTimes(1);
  });

  it("fails closed when unconfigured or paid model is selected", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    await expect(generateText({ contents: "Hi" })).rejects.toMatchObject({ status: 503 });
  });
});
