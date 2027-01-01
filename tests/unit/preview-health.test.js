import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  mongoClient: vi.fn(),
  dbConnect: vi.fn(),
}));
vi.mock("mongoose", () => ({ default: { mongo: { MongoClient: mocks.mongoClient } } }));
vi.mock("@/lib/mongo", () => ({ dbConnect: mocks.dbConnect }));

import { GET } from "@/app/api/health/route";

const database = "fixit_staging";
const user = "fixit_staging_user";
const validGrant = {
  resource: { db: database, collection: "" },
  actions: ["find", "insert", "update", "remove", "createIndex", "listIndexes"],
};

describe("Preview database health", () => {
  let client;
  let authInfo;
  let topology;
  let log;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("VERCEL_ENV", "preview");
    log = vi.spyOn(console, "info").mockImplementation(() => {});
    authInfo = {
      authenticatedUsers: [{ user, db: "admin" }],
      authenticatedUserRoles: [{ role: "readWrite", db: database }],
      authenticatedUserPrivileges: [validGrant],
    };
    topology = {
      setName: "mock-replica",
      logicalSessionTimeoutMinutes: 30,
      isWritablePrimary: true,
    };
    client = {
      options: { dbName: database, credentials: { username: user } },
      connect: vi.fn(),
      db: vi.fn(() => ({
        command: vi.fn(async (request) => (request.connectionStatus ? { authInfo } : topology)),
      })),
      close: vi.fn(),
    };
    mocks.mongoClient.mockImplementation(function () {
      return client;
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("attests only in logs after checking database, identity, privileges, and topology", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^Fixit Preview database attested: [a-f0-9]{64}$/),
    );
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("rejects an unexpected database before connecting", async () => {
    client.options.dbName = "production";
    expect((await GET()).status).toBe(503);
    expect(client.connect).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("rejects a collection-only grant and a grant on a second database", async () => {
    authInfo.authenticatedUserPrivileges = [
      { ...validGrant, resource: { db: database, collection: "one_collection" } },
    ];
    expect((await GET()).status).toBe(503);

    authInfo.authenticatedUserPrivileges = [
      validGrant,
      { ...validGrant, resource: { db: "other_database", collection: "" } },
    ];
    expect((await GET()).status).toBe(503);
    expect(log).not.toHaveBeenCalled();
  });

  it("rejects a connection without a replica-set primary", async () => {
    topology.isWritablePrimary = false;
    expect((await GET()).status).toBe(503);
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps the existing Production ping", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    const ping = vi.fn();
    mocks.dbConnect.mockResolvedValue({ connection: { db: { admin: () => ({ ping }) } } });
    expect((await GET()).status).toBe(200);
    expect(ping).toHaveBeenCalledOnce();
    expect(mocks.mongoClient).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
