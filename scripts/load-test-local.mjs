import { MongoMemoryReplSet } from "mongodb-memory-server";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";

// Controlled local load test against an isolated ephemeral MongoMemoryReplSet (never production).
const ORIGIN = "http://127.0.0.1:3102";
const replica = await MongoMemoryReplSet.create({
  replSet: { count: 1, storageEngine: "wiredTiger" },
  binary: { version: "7.0.24" },
});
const server = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "3102"],
  {
    stdio: "ignore",
    env: {
      ...process.env,
      MONGODB_URI: replica.getUri("fixit_load_test"),
      AUTH_SECRET: randomBytes(48).toString("base64"),
      AUTH_URL: ORIGIN,
      AUTH_TRUST_HOST: "true",
      // Strict zero-cost load test: deterministic fallback / direct routes, zero live Gemini spend.
      AI_PROVIDER: "google",
      AI_ENABLED: "true",
      AI_FREE_TIER_ONLY: "true",
      AI_ALLOW_PAID_USAGE: "false",
      GEMINI_API_KEY: "",
      GEMINI_FAST_MODEL: "",
      GEMINI_REASONING_MODEL: "",
      GEMINI_EMBEDDING_MODEL: "",
    },
  },
);

const percentile = (sorted, p) => {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx]);
};

async function runWave(concurrency, makeRequest) {
  const latencies = [];
  let ok = 0;
  let errors = 0;
  const tStart = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const t0 = performance.now();
      try {
        const res = await makeRequest(i);
        await res.arrayBuffer();
        if (res.ok) ok += 1;
        else errors += 1;
      } catch {
        errors += 1;
      } finally {
        latencies.push(performance.now() - t0);
      }
    }),
  );
  const elapsedSec = Math.max(0.001, (performance.now() - tStart) / 1000);
  latencies.sort((a, b) => a - b);
  return {
    concurrency,
    ok,
    errors,
    errorRatePct: Number(((errors / concurrency) * 100).toFixed(1)),
    throughputRps: Number((concurrency / elapsedSec).toFixed(1)),
    medianMs: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: percentile(latencies, 100),
  };
}

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${ORIGIN}/api/health`)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!ready) throw new Error("Isolated load-test server failed to start.");

  const results = {
    catalogAndHealthWaves: [],
    chatDirectAndFallbackWaves: [],
    resilienceChecks: {},
  };

  for (const n of [10, 25, 50, 100]) {
    results.catalogAndHealthWaves.push(
      await runWave(n, (i) =>
        fetch(
          i % 3 === 0
            ? `${ORIGIN}/api/health`
            : i % 3 === 1
              ? `${ORIGIN}/api/chat`
              : `${ORIGIN}/homeservices`,
        ),
      ),
    );
  }

  for (const n of [10, 25]) {
    results.chatDirectAndFallbackWaves.push(
      await runWave(n, (i) =>
        fetch(`${ORIGIN}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json", origin: ORIGIN },
          body: JSON.stringify({
            messages: [
              {
                role: "user",
                content:
                  i % 3 === 0
                    ? "Hi!"
                    : i % 3 === 1
                      ? "Show cleaning services under ₹1,000"
                      : "I smell gas near my cylinder",
              },
            ],
            stream: false,
          }),
        }),
      ),
    );
  }

  // Resilience: malformed JSON, secret paste, foreign origin
  const badJson = await fetch(`${ORIGIN}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: ORIGIN },
    body: "{not-json",
  });
  const foreignOrigin = await fetch(`${ORIGIN}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  const secretPaste = await fetch(`${ORIGIN}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: ORIGIN },
    body: JSON.stringify({
      messages: [{ role: "user", content: "AUTH_SECRET=synthetic-secret-value" }],
    }),
  });
  results.resilienceChecks = {
    malformedJsonStatus: badJson.status,
    foreignOriginStatus: foreignOrigin.status,
    secretPasteStatus: secretPaste.status,
  };

  console.log(JSON.stringify({ status: "ok", ...results }, null, 2));
} finally {
  if (server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  await replica.stop();
}
