import { requireUser } from "@/lib/current-user";
import { errorResponse } from "@/lib/http";
import { AiToolAudit, AiUsageRecord } from "@/model/ai-models";
import { getAiConfig, getPublicAiCapabilities } from "@/lib/ai/config";
import { getAiHealth, getProjectQuotaSnapshot } from "@/lib/ai/quota";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

// Returns strictly sanitized own-account usage aggregates and non-secret health status.
export async function GET() {
  try {
    const user = await requireUser();
    const userId = user._id;
    const since = new Date(Date.now() - 86_400_000);
    const config = getAiConfig();
    const [health, quota, usageRows, toolCount] = await Promise.all([
      getAiHealth(String(userId)),
      getProjectQuotaSnapshot(),
      AiUsageRecord.find({ userId, createdAt: { $gte: since } })
        .select("status cacheHit fallbackUsed totalTokens latencyMs route")
        .lean(),
      AiToolAudit.countDocuments({ userId, createdAt: { $gte: since } }),
    ]);
    const total = usageRows.length;
    const ok = usageRows.filter((r) => r.status === "ok").length;
    const rateLimited = usageRows.filter((r) => r.status === "rate_limited").length;
    const cacheHits = usageRows.filter((r) => r.cacheHit).length;
    const fallbacks = usageRows.filter((r) => r.fallbackUsed).length;
    const totalTokens = usageRows.reduce((sum, r) => sum + (r.totalTokens || 0), 0);
    const avgLatencyMs = total
      ? Math.round(usageRows.reduce((sum, r) => sum + (r.latencyMs || 0), 0) / total)
      : 0;
    return Response.json(
      {
        capabilities: getPublicAiCapabilities(config),
        health: { available: health.available, mode: health.mode, reason: health.reason || null },
        quota,
        last24h: {
          requests: total,
          succeeded: ok,
          rateLimited,
          cacheHits,
          fallbacks,
          totalTokens,
          avgLatencyMs,
          toolExecutions: toolCount,
        },
      },
      { headers },
    );
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}
