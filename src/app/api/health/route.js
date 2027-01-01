import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/mongo";

export const dynamic = "force-dynamic";

async function attestPreviewDatabase() {
  const database = "fixit_staging";
  const username = "fixit_staging_user";
  const client = new mongoose.mongo.MongoClient(process.env.MONGODB_URI || "", {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
    socketTimeoutMS: 5000,
    maxPoolSize: 1,
  });

  try {
    if (client.options.dbName !== database || client.options.credentials?.username !== username) {
      throw new Error("Unexpected Preview database configuration");
    }

    await client.connect();
    const db = client.db();
    const { authInfo } = await db.command({ connectionStatus: 1, showPrivileges: true });
    const users = authInfo?.authenticatedUsers || [];
    const roles = authInfo?.authenticatedUserRoles || [];
    const privileges = authInfo?.authenticatedUserPrivileges || [];
    const databaseActions = new Set(
      privileges
        .filter(({ resource }) => resource?.db === database && resource.collection === "")
        .flatMap(({ actions }) => actions),
    );
    if (
      users.length !== 1 ||
      users[0].user !== username ||
      roles.length !== 1 ||
      roles[0].role !== "readWrite" ||
      roles[0].db !== database ||
      privileges.some(({ resource }) => resource?.db !== database) ||
      !["find", "insert", "update", "remove", "createIndex", "listIndexes"].every((action) =>
        databaseActions.has(action),
      )
    ) {
      throw new Error("Unexpected Preview database privileges");
    }

    const topology = await db.command({ hello: 1 });
    if (
      !topology.setName ||
      !topology.logicalSessionTimeoutMinutes ||
      !topology.isWritablePrimary
    ) {
      throw new Error("Preview database requires a replica-set primary with sessions");
    }
    // Attest only the replica-set identity. Credentials and the URI never enter the digest or logs.
    const replicaFingerprint = createHash("sha256").update(topology.setName).digest("hex");
    console.info(`Fixit Preview database attested: ${replicaFingerprint}`);
  } finally {
    await client.close();
  }
}

export async function GET() {
  try {
    if (process.env.VERCEL_ENV === "preview") {
      await attestPreviewDatabase();
    } else {
      const connection = await dbConnect();
      await connection.connection.db.admin().ping();
    }
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json(
      { status: "unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
