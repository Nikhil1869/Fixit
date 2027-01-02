import { z } from "zod";
import { requireUser } from "@/lib/current-user";
import { errorResponse, readJson } from "@/lib/http";
import { ensureConversation, listConversations } from "@/lib/ai/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

const createSchema = z
  .object({
    title: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export async function GET() {
  try {
    const user = await requireUser();
    const conversations = await listConversations(String(user._id), 30);
    return Response.json(
      {
        conversations: conversations.map((c) => ({
          id: String(c._id),
          title: c.title,
          messageCount: c.messageCount || 0,
          summary: c.summary || "",
          updatedAt: c.updatedAt,
          createdAt: c.createdAt,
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

export async function POST(request) {
  try {
    const user = await requireUser();
    const body = createSchema.parse(await readJson(request));
    const convo = await ensureConversation(
      String(user._id),
      null,
      body.title || "New conversation",
    );
    return Response.json(
      {
        conversation: {
          id: String(convo._id),
          title: convo.title,
          messageCount: convo.messageCount || 0,
          updatedAt: convo.updatedAt,
          createdAt: convo.createdAt,
        },
      },
      { status: 201, headers },
    );
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}
