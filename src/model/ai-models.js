import mongoose, { Schema } from "mongoose";

const aiConversationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true, maxlength: 120, default: "New conversation" },
    summary: { type: String, default: "", maxlength: 2000 },
    messageCount: { type: Number, default: 0, min: 0 },
    lastSummarizedAt: { type: Date },
  },
  { timestamps: true },
);
aiConversationSchema.index({ userId: 1, updatedAt: -1 });

const aiMessageSchema = new Schema(
  {
    conversationId: { type: Schema.Types.ObjectId, ref: "AiConversation", required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    role: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, required: true, maxlength: 4000 },
    evidence: { type: [Schema.Types.Mixed], default: [] },
    intent: { type: String, maxlength: 64 },
    route: { type: String, maxlength: 64 },
    model: { type: String, maxlength: 100 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
aiMessageSchema.index({ conversationId: 1, createdAt: 1 });
aiMessageSchema.index({ userId: 1, createdAt: -1 });

const aiMemorySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["preference", "episodic", "semantic"], required: true },
    key: { type: String, maxlength: 120 },
    content: { type: String, required: true, maxlength: 600 },
    provenance: { type: String, required: true, maxlength: 120, default: "user_confirmed" },
    importance: { type: Number, min: 1, max: 5, default: 3 },
    contentHash: { type: String, required: true, maxlength: 64 },
    embedding: { type: [Number], default: undefined },
    embeddingModel: { type: String, maxlength: 100 },
    embeddingDimensions: { type: Number, min: 1 },
    expiresAt: { type: Date },
  },
  { timestamps: true },
);
aiMemorySchema.index({ userId: 1, kind: 1, updatedAt: -1 });
aiMemorySchema.index({ userId: 1, contentHash: 1 }, { unique: true });
aiMemorySchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0, partialFilterExpression: { expiresAt: { $type: "date" } } },
);

const aiConsentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    persistentMemoryEnabled: { type: Boolean, default: false },
    bookingSharingEnabled: { type: Boolean, default: false },
    preferredLanguage: {
      type: String,
      enum: ["auto", "en", "hi", "te", "hinglish"],
      default: "auto",
    },
    preferredWindows: { type: [String], default: [] },
    preferredServices: { type: [String], default: [] },
    communicationPreference: { type: String, maxlength: 200, default: "" },
  },
  { timestamps: true },
);

const aiKnowledgeDocSchema = new Schema(
  {
    sourceId: { type: String, required: true, unique: true, maxlength: 160 },
    sourceType: {
      type: String,
      enum: ["service", "policy", "faq", "safety", "booking_guide"],
      required: true,
    },
    title: { type: String, required: true, maxlength: 200 },
    content: { type: String, required: true, maxlength: 6000 },
    contentHash: { type: String, required: true, maxlength: 64 },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

const aiKnowledgeChunkSchema = new Schema(
  {
    docId: { type: Schema.Types.ObjectId, ref: "AiKnowledgeDoc", required: true },
    sourceId: { type: String, required: true, maxlength: 160 },
    chunkIndex: { type: Number, required: true, min: 0 },
    sourceType: {
      type: String,
      enum: ["service", "policy", "faq", "safety", "booking_guide"],
      required: true,
    },
    title: { type: String, required: true, maxlength: 200 },
    content: { type: String, required: true, maxlength: 2000 },
    contentHash: { type: String, required: true, maxlength: 64 },
    keywords: { type: [String], default: [] },
    embedding: { type: [Number], default: undefined },
    embeddingModel: { type: String, maxlength: 100 },
    embeddingDimensions: { type: Number, min: 1 },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);
aiKnowledgeChunkSchema.index({ sourceId: 1, chunkIndex: 1 }, { unique: true });
aiKnowledgeChunkSchema.index({ sourceType: 1 });

const aiEmbeddingCacheSchema = new Schema(
  {
    contentHash: { type: String, required: true, maxlength: 64 },
    model: { type: String, required: true, maxlength: 100 },
    dimensions: { type: Number, required: true, min: 1 },
    embedding: { type: [Number], required: true },
  },
  { timestamps: true },
);
aiEmbeddingCacheSchema.index({ contentHash: 1, model: 1 }, { unique: true });

const aiResponseCacheSchema = new Schema(
  {
    cacheKey: { type: String, required: true, unique: true, maxlength: 128 },
    scope: { type: String, enum: ["public"], required: true, default: "public" },
    intent: { type: String, maxlength: 64 },
    value: { type: Schema.Types.Mixed, required: true },
    model: { type: String, maxlength: 100 },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

const aiUsageRecordSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    requestHash: { type: String, maxlength: 64 },
    intent: { type: String, maxlength: 64 },
    route: { type: String, maxlength: 64 },
    model: { type: String, maxlength: 100 },
    inputTokens: { type: Number, default: 0, min: 0 },
    outputTokens: { type: Number, default: 0, min: 0 },
    totalTokens: { type: Number, default: 0, min: 0 },
    latencyMs: { type: Number, default: 0, min: 0 },
    cacheHit: { type: Boolean, default: false },
    fallbackUsed: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["ok", "error", "rate_limited", "unauthorized", "aborted"],
      required: true,
    },
    errorCode: { type: String, maxlength: 64 },
    ragChunks: { type: Number, default: 0, min: 0 },
    memoryItems: { type: Number, default: 0, min: 0 },
    toolsUsed: { type: [String], default: [] },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
aiUsageRecordSchema.index({ createdAt: -1 });
aiUsageRecordSchema.index({ userId: 1, createdAt: -1 });

const aiToolAuditSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    conversationId: { type: Schema.Types.ObjectId, ref: "AiConversation" },
    toolName: { type: String, required: true, maxlength: 64 },
    role: { type: String, enum: ["guest", "customer", "provider"], required: true },
    authorized: { type: Boolean, required: true },
    status: { type: String, enum: ["ok", "denied", "error"], required: true },
    durationMs: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
aiToolAuditSchema.index({ createdAt: -1 });

export const AiConversation =
  mongoose.models.AiConversation ?? mongoose.model("AiConversation", aiConversationSchema);
export const AiMessage = mongoose.models.AiMessage ?? mongoose.model("AiMessage", aiMessageSchema);
export const AiMemory = mongoose.models.AiMemory ?? mongoose.model("AiMemory", aiMemorySchema);
export const AiConsent = mongoose.models.AiConsent ?? mongoose.model("AiConsent", aiConsentSchema);
export const AiKnowledgeDoc =
  mongoose.models.AiKnowledgeDoc ?? mongoose.model("AiKnowledgeDoc", aiKnowledgeDocSchema);
export const AiKnowledgeChunk =
  mongoose.models.AiKnowledgeChunk ?? mongoose.model("AiKnowledgeChunk", aiKnowledgeChunkSchema);
export const AiEmbeddingCache =
  mongoose.models.AiEmbeddingCache ?? mongoose.model("AiEmbeddingCache", aiEmbeddingCacheSchema);
export const AiResponseCache =
  mongoose.models.AiResponseCache ?? mongoose.model("AiResponseCache", aiResponseCacheSchema);
export const AiUsageRecord =
  mongoose.models.AiUsageRecord ?? mongoose.model("AiUsageRecord", aiUsageRecordSchema);
export const AiToolAudit =
  mongoose.models.AiToolAudit ?? mongoose.model("AiToolAudit", aiToolAuditSchema);
