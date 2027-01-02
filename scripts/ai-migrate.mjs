import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import { loadLocalEnv } from "./lib/load-env.mjs";

loadLocalEnv();

// Additive index initialization for Fixit AI Assistant 2.0 collections only.
// Never modifies or drops existing users, bookings, acceptedbookings, or ratelimits indexes.
const AI_COLLECTION_SCHEMAS = [
  "AiConversation",
  "AiMessage",
  "AiMemory",
  "AiConsent",
  "AiKnowledgeDoc",
  "AiKnowledgeChunk",
  "AiEmbeddingCache",
  "AiResponseCache",
  "AiUsageRecord",
  "AiToolAudit",
];

async function run() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("ABORT: Set MONGODB_URI in your private environment before running ai-migrate.");
    process.exit(1);
  }
  const modelsMod = await import(pathToFileURL(`${process.cwd()}/src/model/ai-models.js`).href);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  const results = [];
  for (const name of AI_COLLECTION_SCHEMAS) {
    const model = modelsMod[name];
    if (!model) continue;
    await model.init();
    const indexes = await model.collection.indexes();
    results.push({ collection: model.collection.name, indexCount: indexes.length });
  }
  console.log(
    JSON.stringify(
      {
        status: "ok",
        database: mongoose.connection.name,
        initializedCollections: results,
        note: "Existing core Fixit collections and indexes were not modified.",
      },
      null,
      2,
    ),
  );
  await mongoose.disconnect();
}

run().catch(async (error) => {
  console.error("ai-migrate failed:", error?.message || error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
