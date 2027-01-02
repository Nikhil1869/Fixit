import "server-only";
import mongoose from "mongoose";
import { AiConsent, AiConversation, AiMemory, AiMessage } from "@/model/ai-models";
import { getAiConfig } from "@/lib/ai/config";
import { embedText } from "@/lib/ai/gateway";
import { hashDigest } from "@/lib/ai/quota";
import { cosineSimilarity, isCompatibleEmbedding, normalizeKeywords } from "@/lib/ai/rag";
import { containsSecret } from "@/lib/ai/safety";

const SUMMARY_THRESHOLD = 10;
const MEMORY_TTL_MS = 90 * 86_400_000;
const isObjectId = (id) => /^[a-f0-9]{24}$/i.test(String(id || ""));

export async function getUserConsent(userId) {
  if (!isObjectId(userId)) {
    return {
      persistentMemoryEnabled: false,
      bookingSharingEnabled: false,
      preferredLanguage: "auto",
      preferredWindows: [],
      preferredServices: [],
      communicationPreference: "",
    };
  }
  const doc = await AiConsent.findOne({ userId }).lean();
  return {
    persistentMemoryEnabled: Boolean(doc?.persistentMemoryEnabled),
    bookingSharingEnabled: Boolean(doc?.bookingSharingEnabled),
    preferredLanguage: doc?.preferredLanguage || "auto",
    preferredWindows: Array.isArray(doc?.preferredWindows) ? doc.preferredWindows : [],
    preferredServices: Array.isArray(doc?.preferredServices) ? doc.preferredServices : [],
    communicationPreference: doc?.communicationPreference || "",
  };
}

export async function updateUserConsent(userId, patch) {
  if (!isObjectId(userId)) throw new Error("Invalid user ID");
  const safeSet = {};
  if (typeof patch.persistentMemoryEnabled === "boolean") {
    safeSet.persistentMemoryEnabled = patch.persistentMemoryEnabled;
  }
  if (typeof patch.bookingSharingEnabled === "boolean") {
    safeSet.bookingSharingEnabled = patch.bookingSharingEnabled;
  }
  if (["auto", "en", "hi", "te", "hinglish"].includes(patch.preferredLanguage)) {
    safeSet.preferredLanguage = patch.preferredLanguage;
  }
  if (Array.isArray(patch.preferredWindows)) {
    safeSet.preferredWindows = patch.preferredWindows
      .filter((v) => typeof v === "string")
      .map((v) => v.trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 6);
  }
  if (Array.isArray(patch.preferredServices)) {
    safeSet.preferredServices = patch.preferredServices
      .filter((v) => typeof v === "string")
      .map((v) => v.trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 8);
  }
  if (typeof patch.communicationPreference === "string") {
    safeSet.communicationPreference = patch.communicationPreference.trim().slice(0, 200);
  }
  const updated = await AiConsent.findOneAndUpdate(
    { userId },
    { $set: safeSet },
    { upsert: true, returnDocument: "after" },
  ).lean();
  return getUserConsent(String(updated.userId));
}

export async function ensureConversation(userId, conversationId, titleHint = "New conversation") {
  if (!isObjectId(userId)) return null;
  if (isObjectId(conversationId)) {
    const found = await AiConversation.findOne({ _id: conversationId, userId }).lean();
    if (found) return found;
  }
  const title =
    String(titleHint || "New conversation")
      .trim()
      .slice(0, 80) || "New conversation";
  const created = await AiConversation.create({ userId, title });
  return created.toObject();
}

export async function listConversations(userId, limit = 20) {
  if (!isObjectId(userId)) return [];
  return AiConversation.find({ userId })
    .select("_id title summary messageCount updatedAt createdAt")
    .sort({ updatedAt: -1 })
    .limit(Math.min(50, limit))
    .lean();
}

export async function getConversationMessages(userId, conversationId, limit = 40) {
  if (!isObjectId(userId) || !isObjectId(conversationId)) return null;
  const convo = await AiConversation.findOne({ _id: conversationId, userId }).lean();
  if (!convo) return null;
  const messages = await AiMessage.find({ conversationId: convo._id, userId })
    .sort({ createdAt: 1 })
    .limit(Math.min(100, limit))
    .lean();
  return { conversation: convo, messages };
}

export async function deleteConversation(userId, conversationId) {
  if (!isObjectId(userId) || !isObjectId(conversationId)) return false;
  const convo = await AiConversation.findOne({ _id: conversationId, userId }).lean();
  if (!convo) return false;
  await Promise.all([
    AiMessage.deleteMany({ conversationId: convo._id, userId }),
    AiConversation.deleteOne({ _id: convo._id, userId }),
  ]);
  return true;
}

export async function appendConversationTurn(
  userId,
  conversationId,
  { userMessage, assistantMessage, evidence = [], intent, route, model },
) {
  const config = getAiConfig();
  if (!config.features.memory || !config.features.persistentMemory) return null;
  if (!isObjectId(userId) || !isObjectId(conversationId)) return null;
  const convo = await AiConversation.findOne({ _id: conversationId, userId }).lean();
  if (!convo) return null;

  await AiMessage.insertMany([
    {
      conversationId: convo._id,
      userId,
      role: "user",
      content: String(userMessage).slice(0, 1500),
      intent,
      route,
    },
    {
      conversationId: convo._id,
      userId,
      role: "assistant",
      content: String(assistantMessage).slice(0, 4000),
      evidence: Array.isArray(evidence) ? evidence.slice(0, 6) : [],
      intent,
      route,
      model,
    },
  ]);

  const titleUpdate =
    convo.messageCount === 0
      ? { title: String(userMessage).trim().slice(0, 72) || "Conversation" }
      : {};
  const updated = await AiConversation.findOneAndUpdate(
    { _id: convo._id, userId },
    { $inc: { messageCount: 2 }, $set: titleUpdate },
    { returnDocument: "after" },
  ).lean();

  if (config.features.contextCompression && updated && updated.messageCount >= SUMMARY_THRESHOLD) {
    await compressConversationSummary(String(userId), String(updated._id)).catch(() => {});
  }
  return updated;
}

// Deterministic rolling summarization avoids spending extra Gemini calls on every threshold.
export async function compressConversationSummary(userId, conversationId) {
  if (!isObjectId(userId) || !isObjectId(conversationId)) return "";
  const allMessages = await AiMessage.find({ conversationId, userId })
    .sort({ createdAt: 1 })
    .select("role content createdAt")
    .lean();
  if (allMessages.length <= 6) return "";
  const older = allMessages.slice(0, allMessages.length - 6);
  const bullets = older
    .filter((m) => m.role === "user")
    .slice(-8)
    .map((m) => `- Asked: ${m.content.replace(/\s+/g, " ").slice(0, 110)}`);
  const summary = bullets.join("\n").slice(0, 1800);
  await AiConversation.updateOne(
    { _id: conversationId, userId },
    { $set: { summary, lastSummarizedAt: new Date() } },
  );
  return summary;
}

export async function saveMemory(
  userId,
  {
    kind = "episodic",
    key = "",
    content,
    provenance = "conversation",
    importance = 3,
    signal,
    withEmbedding = true,
  },
) {
  const config = getAiConfig();
  if (!config.features.memory || !config.features.persistentMemory || signal?.aborted) return null;
  if (!isObjectId(userId)) return null;
  const consent = await getUserConsent(userId);
  if (config.features.memoryConsentRequired && !consent.persistentMemoryEnabled) return null;
  const cleaned = String(content || "")
    .trim()
    .slice(0, 600);
  if (!cleaned || containsSecret(cleaned)) return null;

  const contentHash = hashDigest(`${kind}:${cleaned.toLowerCase()}`);
  let embedding;
  let embeddingModel;
  let embeddingDimensions;
  if (withEmbedding && config.models.embedding && config.features.hybridSearch) {
    const res = await embedText(cleaned, {
      taskType: "RETRIEVAL_DOCUMENT",
      priority: "normal",
      signal,
    });
    if (res?.embedding) {
      embedding = res.embedding;
      embeddingModel = res.model;
      embeddingDimensions = res.dimensions || res.embedding.length;
    }
  }
  if (signal?.aborted) return null;
  const expiresAt = new Date(Date.now() + MEMORY_TTL_MS);
  const saved = await AiMemory.findOneAndUpdate(
    { userId, contentHash },
    {
      $set: {
        kind,
        key: String(key || "").slice(0, 120),
        content: cleaned,
        provenance: String(provenance || "conversation").slice(0, 120),
        importance: Math.min(5, Math.max(1, Math.trunc(importance || 3))),
        expiresAt,
        ...(embedding ? { embedding, embeddingModel, embeddingDimensions } : {}),
      },
    },
    { upsert: true, returnDocument: "after" },
  ).lean();
  return saved;
}

export async function retrieveRelevantMemories(
  userId,
  query,
  { limit = 4, minScore = 0.15, signal, onEmbeddingCall } = {},
) {
  const config = getAiConfig();
  if (!config.features.memory || !config.features.persistentMemory) return [];
  if (!isObjectId(userId)) return [];
  const consent = await getUserConsent(userId);
  if (config.features.memoryConsentRequired && !consent.persistentMemoryEnabled) return [];

  const memories = await AiMemory.find({
    userId: new mongoose.Types.ObjectId(userId),
    $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }],
  })
    .sort({ updatedAt: -1 })
    .limit(60)
    .lean();
  if (!memories.length) return [];

  let queryEmbedding = null;
  let queryModel = "";
  const expectedDim = config.limits.embeddingDimensions;
  if (config.features.hybridSearch && config.models.embedding) {
    const hasCompatibleVectors = memories.some(
      (m) =>
        m.embeddingModel === config.models.embedding &&
        Array.isArray(m.embedding) &&
        m.embedding.length === expectedDim,
    );
    if (hasCompatibleVectors) {
      const embedded = await embedText(query, {
        taskType: "RETRIEVAL_QUERY",
        priority: "high",
        signal,
        onModelCall: onEmbeddingCall,
      });
      queryEmbedding = embedded?.embedding || null;
      queryModel = embedded?.model || config.models.embedding;
    }
  }

  const queryKeywords = normalizeKeywords(query);
  const now = Date.now();
  return memories
    .map((m) => {
      const mKeywords = new Set(normalizeKeywords(`${m.key || ""} ${m.content}`));
      const overlap = queryKeywords.length
        ? queryKeywords.filter((k) => mKeywords.has(k)).length / queryKeywords.length
        : 0.25;
      const compatible = isCompatibleEmbedding(m, queryEmbedding, queryModel, expectedDim);
      const vec = compatible ? Math.max(0, cosineSimilarity(queryEmbedding, m.embedding)) : 0;
      const ageDays = Math.max(0, (now - new Date(m.updatedAt || now).getTime()) / 86_400_000);
      const recency = 1 / (1 + ageDays / 30);
      const importanceBoost = (m.importance || 3) / 5;
      const base = compatible ? 0.55 * vec + 0.45 * overlap : overlap;
      const score = base * 0.75 + recency * 0.15 + importanceBoost * 0.1;
      return {
        id: String(m._id),
        kind: m.kind,
        key: m.key || "",
        content: m.content,
        provenance: m.provenance,
        importance: m.importance,
        embeddingModel: m.embeddingModel || null,
        embeddingDimensions: m.embeddingDimensions || null,
        retrievalMode: compatible ? "hybrid" : "keyword",
        updatedAt: m.updatedAt,
        score: Number(score.toFixed(4)),
      };
    })
    .filter((item) => item.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function listUserMemories(userId, limit = 50) {
  if (!isObjectId(userId)) return [];
  return AiMemory.find({ userId })
    .select("_id kind key content provenance importance updatedAt createdAt expiresAt")
    .sort({ updatedAt: -1 })
    .limit(Math.min(100, limit))
    .lean();
}

export async function deleteSingleMemory(userId, memoryId) {
  if (!isObjectId(userId) || !isObjectId(memoryId)) return false;
  const result = await AiMemory.deleteOne({ _id: memoryId, userId });
  return result.deletedCount > 0;
}

// Clears AI conversations, messages, memories (including embeddings), and AI consent preferences.
// Operational Booking and AcceptedBooking records are NEVER touched.
export async function clearAllUserAiMemory(userId) {
  if (!isObjectId(userId)) return { deletedMemories: 0, deletedConversations: 0 };
  const [memories, messages, conversations] = await Promise.all([
    AiMemory.deleteMany({ userId }),
    AiMessage.deleteMany({ userId }),
    AiConversation.deleteMany({ userId }),
  ]);
  await AiConsent.updateOne(
    { userId },
    {
      $set: {
        persistentMemoryEnabled: false,
        preferredWindows: [],
        preferredServices: [],
        communicationPreference: "",
      },
    },
  );
  return {
    deletedMemories: memories.deletedCount || 0,
    deletedMessages: messages.deletedCount || 0,
    deletedConversations: conversations.deletedCount || 0,
  };
}
