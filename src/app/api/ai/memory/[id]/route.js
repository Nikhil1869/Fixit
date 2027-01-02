import { requireUser } from "@/lib/current-user";
import { errorResponse, HttpError } from "@/lib/http";
import { deleteSingleMemory } from "@/lib/ai/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

export async function DELETE(_request, context) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const deleted = await deleteSingleMemory(String(user._id), id);
    if (!deleted) throw new HttpError(404, "Memory entry not found.");
    return Response.json({ deleted: true }, { headers });
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}
