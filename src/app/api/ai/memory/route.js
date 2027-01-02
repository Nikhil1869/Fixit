import { z } from "zod";
import { requireUser } from "@/lib/current-user";
import { errorResponse, readJson } from "@/lib/http";
import {
  clearAllUserAiMemory,
  getUserConsent,
  listUserMemories,
  saveMemory,
  updateUserConsent,
} from "@/lib/ai/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

const patchSchema = z
  .object({
    persistentMemoryEnabled: z.boolean().optional(),
    bookingSharingEnabled: z.boolean().optional(),
    preferredLanguage: z.enum(["auto", "en", "hi", "te", "hinglish"]).optional(),
    preferredWindows: z.array(z.string().trim().min(1).max(60)).max(6).optional(),
    preferredServices: z.array(z.string().trim().min(1).max(60)).max(8).optional(),
    communicationPreference: z.string().trim().max(200).optional(),
    newMemory: z
      .object({
        kind: z.enum(["preference", "episodic", "semantic"]).default("preference"),
        key: z.string().trim().max(120).optional(),
        content: z.string().trim().min(1).max(300),
      })
      .strict()
      .optional(),
  })
  .strict();

export async function GET() {
  try {
    const user = await requireUser();
    const userId = String(user._id);
    const [consent, memories] = await Promise.all([
      getUserConsent(userId),
      listUserMemories(userId, 50),
    ]);
    return Response.json(
      {
        consent,
        memories: memories.map((m) => ({
          id: String(m._id),
          kind: m.kind,
          key: m.key || "",
          content: m.content,
          provenance: m.provenance,
          importance: m.importance,
          updatedAt: m.updatedAt,
          expiresAt: m.expiresAt,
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

export async function PATCH(request) {
  try {
    const user = await requireUser();
    const userId = String(user._id);
    const body = patchSchema.parse(await readJson(request));
    const { newMemory, ...consentPatch } = body;
    const consent = await updateUserConsent(userId, consentPatch);
    let added = null;
    if (newMemory) {
      added = await saveMemory(userId, {
        ...newMemory,
        provenance: "user_confirmed",
        importance: 4,
      });
    }
    return Response.json(
      {
        consent,
        addedMemory: added
          ? { id: String(added._id), kind: added.kind, content: added.content }
          : null,
      },
      { headers },
    );
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}

export async function DELETE() {
  try {
    const user = await requireUser();
    const result = await clearAllUserAiMemory(String(user._id));
    return Response.json(
      {
        cleared: true,
        ...result,
        note: "Operational booking records were not modified.",
      },
      { headers },
    );
  } catch (error) {
    const res = errorResponse(error);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}
