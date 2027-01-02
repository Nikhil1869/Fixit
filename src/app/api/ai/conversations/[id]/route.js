import { requireUser } from "@/lib/current-user";
import { errorResponse, HttpError } from "@/lib/http";
import { deleteConversation, getConversationMessages } from "@/lib/ai/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

export async function GET(_request, context) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const data = await getConversationMessages(String(user._id), id);
    if (!data) throw new HttpError(404, "Conversation not found.");
    return Response.json(
      {
        conversation: {
          id: String(data.conversation._id),
          title: data.conversation.title,
          summary: data.conversation.summary || "",
          messageCount: data.conversation.messageCount || 0,
          updatedAt: data.conversation.updatedAt,
        },
        messages: data.messages.map((m) => ({
          id: String(m._id),
          role: m.role,
          content: m.content,
          evidence: m.evidence || [],
          intent: m.intent || null,
          route: m.route || null,
          model: m.model || null,
          createdAt: m.createdAt,
        })),
      },
      { headers },
    );
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}

export async function DELETE(_request, context) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const removed = await deleteConversation(String(user._id), id);
    if (!removed) throw new HttpError(404, "Conversation not found.");
    return Response.json({ deleted: true }, { headers });
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}
