import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const context = new AsyncLocalStorage();
vi.mock("server-only", () => ({}));
vi.mock("@/auth", () => ({ auth: async () => context.getStore() || null }));

import { POST as register } from "@/app/api/register/route";
import { GET as checkUsername } from "@/app/api/check-username/route";
import { POST as createBooking } from "@/app/api/booking/route";
import { POST as acceptBooking } from "@/app/api/accepted-booking/route";
import { POST as rejectBooking } from "@/app/api/reject-booking/route";
import { GET as getUser } from "@/app/api/user/route";
import { getBookingsByEmail } from "@/queries/bookings";
import { getAcceptedBookingsByEmail } from "@/queries/accepted-bookings";
import { User } from "@/model/user-model";
import { Booking } from "@/model/booking-model";
import { AcceptedBooking } from "@/model/acceptedBooking-model";
import * as mongo from "@/lib/mongo";
import { rateLimit } from "@/lib/rate-limit";
import { PATCH as changeStatus } from "@/app/api/bookings/[id]/status/route";
import { GET as listBookings } from "@/app/api/bookings/route";
import { PATCH as updateProfile } from "@/app/api/profile/route";
import { availableDates, availableSlots } from "@/lib/availability";
import { auditMigration } from "../../scripts/lib/migration-audit.mjs";
import { executeTool } from "@/lib/ai/tools";
import {
  withAiLease,
  reserveModelBudget,
  recordProviderFailure,
  estimateTokens,
  getAiHealth,
  reconcileTokenBudget,
} from "@/lib/ai/quota";
import { syncKnowledgeIndex, retrieveKnowledge } from "@/lib/ai/rag";
import {
  appendConversationTurn,
  clearAllUserAiMemory,
  deleteSingleMemory,
  ensureConversation,
  getConversationMessages,
  retrieveRelevantMemories,
  saveMemory,
  updateUserConsent,
} from "@/lib/ai/memory";
import { GET as listAiConversations } from "@/app/api/ai/conversations/route";
import {
  GET as getAiConversation,
  DELETE as deleteAiConversation,
} from "@/app/api/ai/conversations/[id]/route";
import {
  GET as getAiMemory,
  PATCH as patchAiMemory,
  DELETE as deleteAllAiMemory,
} from "@/app/api/ai/memory/route";
import { GET as getAiDiagnostics } from "@/app/api/ai/diagnostics/route";
import { AiConversation, AiMemory, AiMessage, AiToolAudit, AiUsageRecord } from "@/model/ai-models";

let replica, customer, otherCustomer, provider, otherProvider, wrongProvider;
const asUser = (user, fn) =>
  context.run(user ? { user: { id: String(user._id), email: user.email } } : null, fn);
const request = (body) =>
  new Request("http://localhost:3000/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
    body: JSON.stringify(body),
  });
const payload = () => ({
  service: "Plumber",
  date: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
  time: "12:00",
  requestId: crypto.randomUUID(),
});
async function create(user = customer, data = payload()) {
  const response = await asUser(user, () => createBooking(request(data)));
  expect(response.status).toBe(201);
  return (await response.json()).bookingId;
}

beforeAll(async () => {
  // Always spawn our own isolated replica set; never read a user-provided DB URI.
  replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    binary: { version: "7.0.24" },
  });
  process.env.MONGODB_URI = replica.getUri("fixit_security_test");
  process.env.AUTH_URL = "http://localhost:3000";
  await mongo.dbConnect();
  await Promise.all([User.init(), Booking.init(), AcceptedBooking.init()]);
});
afterAll(async () => {
  await mongoose.disconnect();
  if (replica) await replica.stop();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  // Only this harness-created database is cleared.
  if (mongoose.connection.name !== "fixit_security_test") throw new Error("Unsafe test database");
  await Promise.all([
    User.deleteMany({}),
    Booking.deleteMany({}),
    AcceptedBooking.deleteMany({}),
    mongoose.connection.collection("ratelimits").deleteMany({}),
    mongoose.connection.collection("chatcontrols").deleteMany({}),
    AiConversation.deleteMany({}),
    AiMessage.deleteMany({}),
    AiMemory.deleteMany({}),
    AiUsageRecord.deleteMany({}),
    AiToolAudit.deleteMany({}),
    mongoose.connection.collection("aiconsents").deleteMany({}),
    mongoose.connection.collection("aiknowledgedocs").deleteMany({}),
    mongoose.connection.collection("aiknowledgechunks").deleteMany({}),
  ]);
  const base = {
    password: await bcrypt.hash("test-password-123", 4),
    phone: "9876543210",
    street: "1 Test Road",
    city: "Hyderabad",
    state: "Telangana",
  };
  [customer, otherCustomer, provider, otherProvider, wrongProvider] = await User.create([
    { ...base, username: "customer", email: "customer@example.test" },
    { ...base, username: "other", email: "other@example.test" },
    {
      ...base,
      username: "provider",
      email: "provider@example.test",
      service: "Plumber",
      category: "HomeServices",
    },
    {
      ...base,
      username: "provider2",
      email: "provider2@example.test",
      service: "Plumber",
      category: "HomeServices",
    },
    {
      ...base,
      username: "electrician",
      email: "electrician@example.test",
      service: "Electrician",
      category: "HomeServices",
    },
  ]);
});

describe("security boundaries and persistence", () => {
  it("initializes a newly registered model during a cold connection without caching an init failure", async () => {
    const isolated = new mongoose.Mongoose();
    try {
      const connecting = isolated.connect(
        replica.getUri("fixit_cold_model_test"),
        mongo.mongoConnectionOptions,
      );
      const ColdModel = isolated.model(
        "ColdModel",
        new mongoose.Schema({ value: { type: String, unique: true } }),
      );
      await Promise.all([connecting, ColdModel.init()]);
      await ColdModel.create({ value: "synthetic" });
      expect(await ColdModel.countDocuments()).toBe(1);
      expect(
        (await ColdModel.collection.indexes()).some(
          (index) => index.unique && index.key.value === 1,
        ),
      ).toBe(true);
    } finally {
      await isolated.disconnect();
    }
  });
  it("AI shares a single lease across concurrent callers and releases it even on failure", async () => {
    let release;
    let acquired;
    const ready = new Promise((resolve) => {
      acquired = resolve;
    });
    const first = withAiLease(async () => {
      acquired();
      await new Promise((resolve) => {
        release = resolve;
      });
    });
    await ready;
    await expect(withAiLease(async () => "second")).rejects.toMatchObject({
      status: 429,
      reason: "busy",
    });
    release();
    await first;
    await expect(
      withAiLease(async () => {
        throw new Error("fixture");
      }),
    ).rejects.toThrow("fixture");
    expect(await withAiLease(async () => "released")).toBe("released");
  });
  it("reports exhausted AI quotas read-only, reconciles tokens, and opens circuit breaker", async () => {
    vi.stubEnv("AI_ENABLED", "true");
    vi.stubEnv("AI_PROVIDER", "google");
    vi.stubEnv("AI_FREE_TIER_ONLY", "true");
    vi.stubEnv("AI_ALLOW_PAID_USAGE", "false");
    vi.stubEnv("GEMINI_API_KEY", "test-only-gemini-key-00001");
    vi.stubEnv("GEMINI_REASONING_MODEL", "gemini-flash-test");
    const reservation = await reserveModelBudget("gemini-flash-test", 200, 300, null);
    await reconcileTokenBudget(reservation, 180);
    const minuteDoc = await mongoose.connection
      .collection("ratelimits")
      .findOne({ _id: reservation.minuteBucket.id });
    expect(minuteDoc.count).toBe(180);
    await rateLimit("ai:google:anonymous", 12, 60000, 11);
    const before = await mongoose.connection.collection("ratelimits").countDocuments();
    const status = await getAiHealth(null);
    expect(status).toMatchObject({
      available: false,
      mode: "limit_reached",
      reason: "minute_limit",
    });
    expect(await mongoose.connection.collection("ratelimits").countDocuments()).toBe(before);
    await recordProviderFailure(429, 90);
    expect(await getAiHealth(String(customer._id))).toMatchObject({
      available: false,
      mode: "limit_reached",
      reason: "provider_limit",
    });
    await mongoose.connection.collection("chatcontrols").deleteMany({});
    for (let i = 0; i < 4; i += 1) await recordProviderFailure(503);
    expect(await getAiHealth(String(customer._id))).toMatchObject({
      available: false,
      mode: "degraded",
      reason: "circuit_open",
    });
    vi.unstubAllEnvs();
  });
  it("AI reserves model budgets, enforces token cap, and indexes/retrieves authoritative RAG", async () => {
    vi.stubEnv("AI_ENABLED", "true");
    vi.stubEnv("AI_PROVIDER", "google");
    vi.stubEnv("GEMINI_API_KEY", "test-only-gemini-key-00001");
    vi.stubEnv("GEMINI_REASONING_MODEL", "gemini-flash-test");
    expect(estimateTokens("How can I book an AC technician?")).toBeLessThan(100);
    await expect(reserveModelBudget("gemini-flash-test", 7000, 500, null)).rejects.toMatchObject({
      status: 400,
    });
    const indexed = await syncKnowledgeIndex({ withEmbeddings: false });
    expect(indexed.indexed).toBeGreaterThanOrEqual(33);
    const skipped = await syncKnowledgeIndex({ withEmbeddings: false });
    expect(skipped.skipped).toBeGreaterThanOrEqual(33);
    const hits = await retrieveKnowledge("background checks privacy phone address", {
      limit: 3,
      useEmbeddings: false,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].sourceId).toBe("policy:provider_checks_privacy");
    vi.unstubAllEnvs();
  });
  it("weighted token reservations cannot exceed the shared application budget", async () => {
    await rateLimit("chat-budget-fixture", 1000, 60000, 700);
    await expect(rateLimit("chat-budget-fixture", 1000, 60000, 400)).rejects.toMatchObject({
      status: 429,
    });
    await expect(rateLimit("chat-budget-fixture", 1000, 60000, -10)).rejects.toThrow(
      "Invalid rate-limit cost",
    );
  });

  it("AI tools enforce auth, role, consent, isolation, read-only rules, and audit logs", async () => {
    const offRes = await executeTool(
      "get_booking_status",
      {},
      {
        userId: String(customer._id),
        role: "customer",
        shareBookings: false,
        memoryConsent: false,
      },
    );
    expect(offRes.ok).toBe(false);
    expect(offRes.error).toContain("sharing is off");

    const anonRes = await executeTool(
      "get_booking_status",
      {},
      {
        userId: null,
        role: "guest",
        shareBookings: true,
      },
    );
    expect(anonRes.ok).toBe(false);

    const providerRes = await executeTool(
      "get_booking_status",
      {},
      {
        userId: String(provider._id),
        role: "provider",
        shareBookings: true,
      },
    );
    expect(providerRes.ok).toBe(false);

    await create(customer);
    await create(otherCustomer, { ...payload(), time: "13:00" });
    const own = await asUser(customer, () =>
      executeTool(
        "get_booking_status",
        {},
        {
          userId: String(customer._id),
          role: "customer",
          shareBookings: true,
        },
      ),
    );
    expect(own.ok).toBe(true);
    expect(own.data.bookings).toHaveLength(1);
    expect(own.data.bookings[0].time).toBe("12:00");

    const injectedArg = await asUser(customer, () =>
      executeTool(
        "get_booking_status",
        { customerId: String(otherCustomer._id) },
        {
          userId: String(customer._id),
          role: "customer",
          shareBookings: true,
        },
      ),
    );
    expect(injectedArg.ok).toBe(false);

    const before = await Booking.find().lean();
    const cancelAttempt = await executeTool(
      "cancel_booking",
      { id: String(before[0]._id) },
      { userId: String(customer._id), role: "customer", shareBookings: true },
    );
    expect(cancelAttempt.ok).toBe(false);
    expect(cancelAttempt.error).toContain("not permitted");
    expect(await Booking.find().lean()).toEqual(before);
    expect(await AiToolAudit.countDocuments({ authorized: false })).toBeGreaterThanOrEqual(4);
  });

  it("persists conversations, rolling summaries, consent-gated isolated memories, and preserves bookings on delete", async () => {
    const bookingId = await create(customer);
    const convo = await ensureConversation(String(customer._id), null, "Deep clean chat");
    for (let i = 0; i < 6; i += 1) {
      await appendConversationTurn(String(customer._id), String(convo._id), {
        userMessage: `Question ${i + 1} about HomeCleaner`,
        assistantMessage: `Reply ${i + 1}`,
        intent: "pricing_inquiry",
        route: "rag_gemini_lite",
        model: "gemini-flash-lite-test",
      });
    }
    const loaded = await getConversationMessages(String(customer._id), String(convo._id));
    expect(loaded.messages).toHaveLength(12);
    expect(loaded.conversation.summary).toContain("Question");
    expect(await getConversationMessages(String(otherCustomer._id), String(convo._id))).toBeNull();

    // Without consent, saveMemory returns null.
    expect(
      await saveMemory(String(customer._id), { kind: "preference", content: "Prefers mornings" }),
    ).toBeNull();
    await updateUserConsent(String(customer._id), {
      persistentMemoryEnabled: true,
      preferredLanguage: "hinglish",
    });
    const mem = await saveMemory(String(customer._id), {
      kind: "preference",
      key: "window",
      content: "Prefers morning plumber visits",
    });
    expect(mem).toBeTruthy();
    expect(
      await saveMemory(String(customer._id), {
        kind: "preference",
        content: "AIzaSy" + "Z".repeat(30),
      }),
    ).toBeNull();

    // Cross-user isolation check.
    await updateUserConsent(String(otherCustomer._id), { persistentMemoryEnabled: true });
    expect(
      await retrieveRelevantMemories(String(otherCustomer._id), "morning plumber"),
    ).toHaveLength(0);
    expect(await retrieveRelevantMemories(String(customer._id), "morning plumber")).toHaveLength(1);

    // Single memory deletion fails for other user, succeeds for owner.
    expect(await deleteSingleMemory(String(otherCustomer._id), String(mem._id))).toBe(false);
    expect(await deleteSingleMemory(String(customer._id), String(mem._id))).toBe(true);

    // API endpoints enforce ownership and return sanitized diagnostics.
    expect((await asUser(customer, () => listAiConversations())).status).toBe(200);
    const otherGet = await asUser(otherCustomer, () =>
      getAiConversation(new Request("http://localhost:3000/api/ai/conversations/x"), {
        params: Promise.resolve({ id: String(convo._id) }),
      }),
    );
    expect(otherGet.status).toBe(404);
    expect(
      (
        await asUser(customer, () =>
          patchAiMemory(
            new Request("http://localhost:3000/api/ai/memory", {
              method: "PATCH",
              headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
              body: JSON.stringify({
                preferredLanguage: "te",
                newMemory: { kind: "preference", content: "Weekend slots preferred" },
              }),
            }),
          ),
        )
      ).status,
    ).toBe(200);
    expect((await asUser(customer, () => getAiMemory())).status).toBe(200);
    expect((await asUser(customer, () => getAiDiagnostics())).status).toBe(200);
    expect(
      (
        await asUser(customer, () =>
          deleteAiConversation(new Request("http://localhost:3000/api/ai/conversations/x"), {
            params: Promise.resolve({ id: String(convo._id) }),
          }),
        )
      ).status,
    ).toBe(200);

    await saveMemory(String(customer._id), { kind: "episodic", content: "Asked about AC" });
    await asUser(customer, () => deleteAllAiMemory());
    await clearAllUserAiMemory(String(customer._id));
    expect(await AiMemory.countDocuments({ userId: customer._id })).toBe(0);
    expect(await AiConversation.countDocuments({ userId: customer._id })).toBe(0);
    // Operational bookings must remain untouched!
    expect(await Booking.findById(bookingId)).not.toBeNull();
  });

  it("AI availability returns live aggregate slots and rejects invented service names", async () => {
    const result = await executeTool(
      "check_service_availability",
      { service: "Plumber", date: payload().date },
      { userId: null, role: "guest", shareBookings: false },
    );
    expect(result.ok).toBe(true);
    expect(result.data.slots).toEqual(await availableSlots("Plumber", payload().date));
    expect(JSON.stringify(result)).not.toContain(provider.email);
    const bad = await executeTool("get_service_details", { service: "InventedService" }, {});
    expect(bad.ok).toBe(false);
    const ac = await executeTool("get_service_details", { service: "ACTechnician" }, {});
    expect(ac.ok).toBe(true);
    expect(ac.data.service.href).toBe("/homeservices/service/ACTechnician");
  });
  it("rejects a signed identity after its account is removed", async () => {
    await User.deleteOne({ _id: customer._id });
    expect((await asUser(customer, () => getUser())).status).toBe(401);
    expect((await asUser(customer, () => createBooking(request(payload())))).status).toBe(401);
  });
  it("keeps the migration index checklist aligned with the real application indexes", async () => {
    await rateLimit("index-readiness", 10, 60000);
    await mongoose.model("RateLimit").init();
    const report = await auditMigration(mongoose.connection.db, mongoose.connection.getClient());
    expect(report.indexChecks).toHaveLength(13);
    expect(report.indexChecks.every((check) => check.pass)).toBe(true);
    expect(report.transaction.readTransaction).toBe(true);
  });
  it("persists authorized lifecycle history, denies other providers and forbids skipped states", async () => {
    const bookingId = await create();
    await asUser(provider, () => acceptBooking(request({ bookingId })));
    const context = { params: Promise.resolve({ id: bookingId }) };
    expect(
      (await asUser(otherProvider, () => changeStatus(request({ status: "in_progress" }), context)))
        .status,
    ).toBe(404);
    expect(
      (await asUser(otherCustomer, () => changeStatus(request({ status: "cancelled" }), context)))
        .status,
    ).toBe(404);
    expect(
      (await asUser(provider, () => changeStatus(request({ status: "completed" }), context)))
        .status,
    ).toBe(409);
    expect(
      (await asUser(provider, () => changeStatus(request({ status: "in_progress" }), context)))
        .status,
    ).toBe(200);
    expect(
      (await asUser(customer, () => changeStatus(request({ status: "cancelled" }), context)))
        .status,
    ).toBe(409);
    expect(
      (await asUser(provider, () => changeStatus(request({ status: "completed" }), context)))
        .status,
    ).toBe(200);
    expect(
      (await asUser(provider, () => changeStatus(request({ status: "completed" }), context)))
        .status,
    ).toBe(200);
    const saved = await Booking.findById(bookingId);
    expect(saved.history.map((h) => h.status)).toEqual([
      "pending",
      "accepted",
      "in_progress",
      "completed",
    ]);
    expect((await AcceptedBooking.findOne({ bookingId })).active).toBe(false);
  });
  it("cancellation releases a slot and preserves history", async () => {
    const bookingId = await create();
    await asUser(provider, () => acceptBooking(request({ bookingId })));
    expect(
      (
        await asUser(customer, () =>
          changeStatus(request({ status: "cancelled" }), { params: { id: bookingId } }),
        )
      ).status,
    ).toBe(200);
    const another = await create(otherCustomer);
    expect(
      (await asUser(provider, () => acceptBooking(request({ bookingId: another })))).status,
    ).toBe(200);
    expect((await Booking.findById(bookingId)).status).toBe("cancelled");
    expect(await AcceptedBooking.countDocuments()).toBe(2);
  });
  it("availability changes are server enforced and profile cannot elevate roles", async () => {
    expect(
      (
        await asUser(customer, () =>
          updateProfile(request({ phone: "9876543210", role: "provider" })),
        )
      ).status,
    ).toBe(400);
    expect(
      (await asUser(provider, () => updateProfile(request({ phone: "9876543210", schedule: [] }))))
        .status,
    ).toBe(200);
    const bookingId = await create();
    expect((await asUser(provider, () => acceptBooking(request({ bookingId })))).status).toBe(409);
    await User.updateOne({ _id: otherProvider._id }, { $set: { schedule: [] } });
    expect(await availableSlots("Plumber", payload().date)).toEqual([]);
    expect((await asUser(customer, () => createBooking(request(payload())))).status).toBe(409);
  });
  it("reports open dates across a range and returns empty when no providers have hours", async () => {
    const start = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const end = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    const open = await availableDates("Plumber", start, end, Date.now(), 3);
    expect(open.openDates).toHaveLength(5);
    expect(open.nextOpenDate).toBe(start);
    expect(Object.keys(open.slotsByDate)).toHaveLength(3);
    expect(open.slotsByDate[start]).toEqual(await availableSlots("Plumber", start));
    expect(await availableDates("HomeCleaner", start, end)).toEqual({
      openDates: [],
      nextOpenDate: null,
    });
    const closedDay = new Date(`${start}T00:00:00Z`).getUTCDay();
    await User.updateMany({ service: "Plumber" }, { $pull: { schedule: { day: closedDay } } });
    const filtered = await availableDates("Plumber", start, end);
    expect(filtered.openDates).not.toContain(start);
    expect(filtered.nextOpenDate).not.toBe(start);
  });
  it("paginates private records and redacts queue contact details", async () => {
    const data = payload();
    await Booking.insertMany(
      Array.from({ length: 25 }, () => ({
        ...data,
        requestId: crypto.randomUUID(),
        customerId: customer._id,
        username: customer.username,
        email: customer.email,
        phone: customer.phone,
        city: customer.city,
      })),
    );
    await create(otherCustomer);
    const read = (user, query = "") =>
      asUser(user, () => listBookings(new Request("http://localhost:3000/api/bookings" + query)));
    const first = await (await read(customer)).json();
    expect(first.bookings).toHaveLength(20);
    expect(first.nextCursor).toBeTruthy();
    const second = await (await read(customer, "?cursor=" + first.nextCursor)).json();
    expect(second.bookings).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    expect(first.bookings.every((b) => String(b.customerId) === String(customer._id))).toBe(true);
    expect((await read(customer, "?scope=queue")).status).toBe(403);
    const queue = await (await read(provider, "?scope=queue")).json();
    expect(queue.bookings[0].email).toBeUndefined();
    expect(queue.bookings[0].phone).toBeUndefined();
    expect(queue.bookings[0].street).toBeUndefined();
  });
  it("rejects anonymous calls to every private endpoint", async () => {
    for (const handler of [createBooking, acceptBooking, rejectBooking, getUser]) {
      expect((await asUser(null, () => handler(request({})))).status).toBe(401);
    }
  });
  it("rejects error-bearing and legacy email-only sessions", async () => {
    expect(
      (
        await context.run({ error: "Configuration", user: { id: String(customer._id) } }, () =>
          getUser(),
        )
      ).status,
    ).toBe(401);
    expect((await context.run({ user: { email: customer.email } }, () => getUser())).status).toBe(
      401,
    );
  });
  it("enforces customer/provider roles before writes", async () => {
    expect((await asUser(provider, () => createBooking(request(payload())))).status).toBe(403);
    expect(
      (
        await asUser(customer, () =>
          acceptBooking(request({ bookingId: String(new mongoose.Types.ObjectId()) })),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await asUser(customer, () =>
          rejectBooking(request({ bookingId: String(new mongoose.Types.ObjectId()) })),
        )
      ).status,
    ).toBe(403);
  });
  it("rejects forged identity and malformed input", async () => {
    expect(
      (
        await asUser(customer, () =>
          createBooking(request({ ...payload(), email: otherCustomer.email })),
        )
      ).status,
    ).toBe(400);
    expect(
      (await asUser(provider, () => acceptBooking(request({ bookingId: { $ne: null } })))).status,
    ).toBe(400);
    expect(await Booking.countDocuments()).toBe(0);
  });
  it("scopes customer reads to the signed ID even when another email is supplied", async () => {
    await create();
    await create(otherCustomer);
    const records = await asUser(customer, () => getBookingsByEmail(otherCustomer.email));
    expect(records).toHaveLength(1);
    expect(String(records[0].customerId)).toBe(String(customer._id));
    expect((await asUser(customer, () => getUser())).status).toBe(200);
    expect(await (await asUser(customer, () => getUser())).text()).not.toContain("password");
  });
  it("deduplicates concurrent creation with the same request ID", async () => {
    const data = payload();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => asUser(customer, () => createBooking(request(data)))),
    );
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.every((r) => [200, 201].includes(r.status))).toBe(true);
    expect(await Booking.countDocuments()).toBe(1);
    expect(
      (await asUser(customer, () => createBooking(request({ ...data, time: "13:00" })))).status,
    ).toBe(409);
  });
  it("atomically lets only one provider accept the same request", async () => {
    const bookingId = await create();
    const responses = await Promise.all(
      [provider, otherProvider].map((u) => asUser(u, () => acceptBooking(request({ bookingId })))),
    );
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await AcceptedBooking.countDocuments()).toBe(1);
    expect((await Booking.findById(bookingId)).status).toBe("accepted");
    const own = await asUser(customer, () => getAcceptedBookingsByEmail(customer.email));
    const others = await asUser(otherCustomer, () => getAcceptedBookingsByEmail(customer.email));
    expect(own).toHaveLength(1);
    expect(others).toHaveLength(0);
  });
  it("prevents the same provider from accepting two bookings at one slot and rolls back the loser", async () => {
    const a = await create();
    const b = await create(otherCustomer);
    const results = await Promise.all(
      [a, b].map((bookingId) => asUser(provider, () => acceptBooking(request({ bookingId })))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await Booking.countDocuments({ status: "pending" })).toBe(1);
    expect(await AcceptedBooking.countDocuments()).toBe(1);
  });
  it("declines only for one provider and refuses wrong-service mutations", async () => {
    const bookingId = await create();
    expect((await asUser(wrongProvider, () => acceptBooking(request({ bookingId })))).status).toBe(
      404,
    );
    expect((await asUser(wrongProvider, () => rejectBooking(request({ bookingId })))).status).toBe(
      404,
    );
    expect((await asUser(provider, () => rejectBooking(request({ bookingId })))).status).toBe(200);
    expect(await asUser(provider, () => getBookingsByEmail(null, "Plumber"))).toHaveLength(0);
    expect(await asUser(otherProvider, () => getBookingsByEmail(null, "Plumber"))).toHaveLength(1);
    expect((await asUser(otherProvider, () => acceptBooking(request({ bookingId })))).status).toBe(
      200,
    );
    expect((await asUser(otherProvider, () => acceptBooking(request({ bookingId })))).status).toBe(
      200,
    );
    expect(await Booking.countDocuments()).toBe(1);
  });
  it("hashes new passwords, enforces unique identity and never logs registration payloads", async () => {
    const log = vi.spyOn(console, "log");
    const data = {
      username: "newuser",
      email: "new@example.test",
      password: "do-not-log-this-password",
      phone: "9876543210",
      street: "1 Test Road",
      city: "Hyderabad",
      state: "Telangana",
    };
    expect((await register(request(data))).status).toBe(201);
    const saved = await User.findOne({ username: data.username }).select("+password");
    expect(await bcrypt.compare(data.password, saved.password)).toBe(true);
    expect(bcrypt.getRounds(saved.password)).toBe(12);
    expect(JSON.stringify(log.mock.calls)).not.toContain(data.password);
    const dupUsername = await register(request({ ...data, email: "different-email@example.test" }));
    expect(dupUsername.status).toBe(409);
    const dupBody = await dupUsername.json();
    expect(dupBody).toMatchObject({
      field: "username",
      message: expect.stringMatching(/username is already taken/i),
    });
    expect(dupBody.suggestions).toHaveLength(3);
    expect(dupBody.suggestions.every((name) => name !== data.username && name.length <= 50)).toBe(
      true,
    );
    const takenCheck = await (
      await checkUsername(
        new Request(`http://localhost:3000/api/check-username?username=${data.username}`),
      )
    ).json();
    expect(takenCheck.available).toBe(false);
    expect(takenCheck.suggestions).toHaveLength(3);
    for (const suggestion of takenCheck.suggestions) {
      expect(await User.exists({ username: suggestion })).toBeNull();
    }
    const freeCheck = await (
      await checkUsername(
        new Request("http://localhost:3000/api/check-username?username=completely_free_name"),
      )
    ).json();
    expect(freeCheck).toEqual({
      available: true,
      username: "completely_free_name",
      suggestions: [],
    });
    const invalidCheck = await checkUsername(
      new Request("http://localhost:3000/api/check-username?username=bad%20name"),
    );
    expect(invalidCheck.status).toBe(400);
    const longTaken = "x".repeat(50);
    await User.create({
      ...data,
      username: longTaken,
      email: "long-taken@example.test",
    });
    const longCheck = await (
      await checkUsername(
        new Request(`http://localhost:3000/api/check-username?username=${longTaken}`),
      )
    ).json();
    expect(longCheck.available).toBe(false);
    expect(longCheck.suggestions).toHaveLength(3);
    expect(longCheck.suggestions.every((name) => name.length <= 50 && name !== longTaken)).toBe(
      true,
    );
    const dupEmail = await register(request({ ...data, username: "differentuser" }));
    expect(dupEmail.status).toBe(409);
    expect(await dupEmail.json()).toMatchObject({
      field: "email",
      message: expect.stringMatching(/email already exists/i),
    });
  });
  it("returns a safe error when the database connection fails", async () => {
    vi.spyOn(mongo, "dbConnect").mockRejectedValue(new Error("private-driver-value"));
    const response = await asUser(customer, () => createBooking(request(payload())));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private-driver-value");
  });
  it("enforces shared rate limits under concurrent requests", async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, () => rateLimit("test:concurrent", 3, 60_000)),
    );
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(
      attempts.filter((r) => r.status === "rejected").every((r) => r.reason.status === 429),
    ).toBe(true);
  });
  it("retains persisted bookings across application database reconnection", async () => {
    const id = await create();
    await mongoose.disconnect();
    await mongo.dbConnect();
    expect((await Booking.findById(id)).email).toBe(customer.email);
  });
});
