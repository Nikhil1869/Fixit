import { randomUUID } from "node:crypto";
import { auth } from "@/auth";
import { dbConnect } from "@/lib/mongo";
import { User } from "@/model/user-model";
import { errorResponse, HttpError, readJson } from "@/lib/http";
import { getAiConfig, getPublicAiCapabilities } from "@/lib/ai/config";
import { getAiHealth, QUOTA_MESSAGE } from "@/lib/ai/quota";
import { chatRequestSchema, runAgentHarness } from "@/lib/ai/harness";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 40;

const jsonHeaders = { "Cache-Control": "private, no-store" };

async function resolveSessionIdentity() {
  const session = await auth();
  const id = session?.user?.id;
  if (session?.error || typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id)) {
    return { userId: null, role: "guest" };
  }
  await dbConnect();
  const user = await User.findById(id).select("service").lean();
  if (!user) return { userId: null, role: "guest" };
  return { userId: String(user._id), role: user.service ? "provider" : "customer" };
}

export async function GET() {
  const config = getAiConfig();
  const capabilities = getPublicAiCapabilities(config);
  let identity = { userId: null, role: "guest" };
  try {
    await dbConnect();
    identity = await resolveSessionIdentity();
  } catch {
    identity = { userId: null, role: "guest" };
  }
  const session = { signedIn: Boolean(identity.userId), role: identity.role };
  if (!config.configured) {
    return Response.json(
      {
        available: false,
        mode: "unavailable",
        reason: config.enabled ? "not_configured" : "disabled",
        capabilities,
        session,
      },
      { headers: jsonHeaders },
    );
  }
  try {
    const health = await getAiHealth(identity.userId);
    return Response.json({ ...health, capabilities, session }, { headers: jsonHeaders });
  } catch {
    return Response.json(
      { available: false, mode: "unavailable", reason: "db_unavailable", capabilities, session },
      { headers: jsonHeaders },
    );
  }
}

export async function POST(request) {
  const requestId = randomUUID();
  const startedAt = Date.now();
  const logOutcome = (status, mode, route, result) => {
    console.info(
      JSON.stringify({
        event: "ai_chat_request",
        requestId,
        status,
        mode,
        route,
        latencyMs: Date.now() - startedAt,
        model: result?.model,
        fallbackFrom: result?.fallbackFrom,
        metrics: result?.metrics,
      }),
    );
  };
  let raw;
  try {
    raw = await readJson(request);
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }

  let input;
  try {
    input = chatRequestSchema.parse(raw);
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }

  const wantsStream =
    Boolean(input.stream) || (request.headers.get("accept") || "").includes("text/event-stream");
  const config = getAiConfig();
  const deadlineMs = startedAt + config.limits.requestTimeoutMs;
  const run = async (clientSignal, emit) => {
    let identity = { userId: null, role: "guest" };
    try {
      await dbConnect();
      if (!clientSignal.aborted) identity = await resolveSessionIdentity();
    } catch {
      // Allow graceful fallback response even when database is temporarily unreachable.
    }
    return runAgentHarness(
      { ...input, stream: wantsStream },
      { ...identity, clientSignal, deadlineMs, emit, requestStartedMs: startedAt },
    );
  };

  if (wantsStream) {
    const encoder = new TextEncoder();
    const cancelled = new AbortController();
    const clientSignal = AbortSignal.any([request.signal, cancelled.signal]);
    const stream = new ReadableStream({
      cancel() {
        cancelled.abort();
      },
      async start(controller) {
        const sendEvent = (event, payload) => {
          if (clientSignal.aborted) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`),
            );
          } catch {
            // Client disconnected.
          }
        };
        try {
          sendEvent("status", { label: "Preparing your request…" });
          const result = await run(clientSignal, (ev) => {
            if (ev.type === "status") sendEvent("status", { label: ev.label });
            else if (ev.type === "delta") sendEvent("delta", { text: ev.text });
          });
          sendEvent("done", result);
          logOutcome(200, result.mode, result.route, result);
        } catch (error) {
          const status = error?.status || 503;
          logOutcome(status, "error", "stream");
          const retryAfter = Math.max(1, Math.ceil(error?.retryAfter || 60));
          sendEvent("error", {
            status,
            message:
              error instanceof HttpError
                ? error.message
                : status === 429
                  ? QUOTA_MESSAGE
                  : "The assistant is temporarily unavailable. Please try again.",
            reason: error?.reason || (status === 429 ? "minute_limit" : "error"),
            retryAfter: status === 429 ? retryAfter : undefined,
          });
        } finally {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-cache, no-transform",
        "x-request-id": requestId,
      },
    });
  }

  try {
    const result = await run(request.signal);
    logOutcome(200, result.mode, result.route, result);
    return Response.json(result, { headers: { ...jsonHeaders, "x-request-id": requestId } });
  } catch (error) {
    if (error?.status === 429) {
      const retryAfter = Math.max(1, Math.ceil(error.retryAfter || 60));
      const reason = error.reason || "minute_limit";
      const message = error instanceof HttpError && error.reason ? error.message : QUOTA_MESSAGE;
      logOutcome(429, "limit_reached", reason);
      return Response.json(
        { message, mode: "limit_reached", reason, retryAfter },
        {
          status: 429,
          headers: { ...jsonHeaders, "Retry-After": String(retryAfter), "x-request-id": requestId },
        },
      );
    }
    logOutcome(error?.status || 500, "error", "json");
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    res.headers.set("x-request-id", requestId);
    return res;
  }
}
