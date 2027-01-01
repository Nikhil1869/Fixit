import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { HttpError } from "@/lib/http";

const schema = new mongoose.Schema({
  _id: String,
  count: { type: Number, default: 0 },
  expiresAt: { type: Date, index: { expires: 0 } },
});
const RateLimit = mongoose.models.RateLimit || mongoose.model("RateLimit", schema);

export function rateLimitBucket(key, windowMs, now = Date.now()) {
  const bucket = Math.floor(now / windowMs);
  return {
    id: createHash("sha256").update(`${key}:${bucket}`).digest("hex"),
    expiresAt: new Date((bucket + 1) * windowMs),
    retryAfter: Math.max(1, Math.ceil(((bucket + 1) * windowMs - now) / 1000)),
  };
}

export async function peekRateLimit(key, limit, windowMs, cost = 1) {
  if (!Number.isSafeInteger(cost) || cost < 1) throw new Error("Invalid rate-limit cost");
  const { id, retryAfter } = rateLimitBucket(key, windowMs);
  const counter = await RateLimit.findById(id).lean();
  const count = counter?.count || 0;
  return {
    allowed: count + cost <= limit,
    remaining: Math.max(0, limit - count),
    retryAfter,
  };
}

export async function refundRateLimit(id, amount) {
  if (!id || !Number.isSafeInteger(amount) || amount < 1) return;
  await RateLimit.updateOne({ _id: id, count: { $gte: amount } }, { $inc: { count: -amount } });
}

export async function chargeRateLimit(id, amount, expiresAt) {
  if (!id || !Number.isSafeInteger(amount) || amount < 1) return;
  try {
    await RateLimit.findOneAndUpdate(
      { _id: id },
      { $inc: { count: amount }, $setOnInsert: { expiresAt } },
      { upsert: true },
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    await RateLimit.updateOne({ _id: id }, { $inc: { count: amount } });
  }
}

// MongoDB-backed fixed windows work across instances; TTL is cleanup, not enforcement.
// A global registration cap bounds abuse without trusting spoofable forwarding headers.
export async function rateLimit(key, limit, windowMs, cost = 1) {
  if (!Number.isSafeInteger(cost) || cost < 1) throw new Error("Invalid rate-limit cost");
  const { id, expiresAt, retryAfter } = rateLimitBucket(key, windowMs);
  const update = {
    $inc: { count: cost },
    $setOnInsert: { expiresAt },
  };
  let counter;
  try {
    counter = await RateLimit.findOneAndUpdate({ _id: id }, update, {
      upsert: true,
      returnDocument: "after",
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    counter = await RateLimit.findOneAndUpdate(
      { _id: id },
      { $inc: { count: cost } },
      { returnDocument: "after" },
    );
  }
  if (!counter || counter.count > limit) {
    const error = new HttpError(429, "Too many attempts. Please try later.");
    error.retryAfter = retryAfter;
    throw error;
  }
  return { id, expiresAt, retryAfter };
}
