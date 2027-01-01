import { z } from "zod";
import { dbConnect } from "@/lib/mongo";
import { User } from "@/model/user-model";
import { rateLimit } from "@/lib/rate-limit";
import { errorResponse } from "@/lib/http";
import { USERNAME_MAX_LENGTH, USERNAME_PATTERN, suggestAvailableUsernames } from "@/lib/usernames";

const querySchema = z.object({
  username: z.string().trim().min(1).max(USERNAME_MAX_LENGTH).regex(USERNAME_PATTERN),
});

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request) {
  try {
    const { username } = querySchema.parse({
      username: new URL(request.url).searchParams.get("username") || "",
    });
    await dbConnect();
    await rateLimit("username-check:global", 300, 60_000);
    const exists = Boolean(await User.exists({ username }));
    if (!exists) {
      return Response.json({ available: true, username, suggestions: [] }, { headers });
    }
    const suggestions = await suggestAvailableUsernames(username, 3);
    return Response.json({ available: false, username, suggestions }, { headers });
  } catch (error) {
    const response = errorResponse(error);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
}
