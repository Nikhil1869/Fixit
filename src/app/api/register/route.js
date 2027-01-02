import bcrypt from "bcryptjs";
import { dbConnect } from "@/lib/mongo";
import { User } from "@/model/user-model";
import { registrationSchema } from "@/lib/validation";
import { errorResponse, readJson } from "@/lib/http";
import { rateLimit } from "@/lib/rate-limit";
import { suggestAvailableUsernames } from "@/lib/usernames";

export async function POST(request) {
  let attemptedUsername = "";
  try {
    const data = registrationSchema.parse(await readJson(request));
    attemptedUsername = data.username;
    await dbConnect();
    await rateLimit("register:global", 100, 60 * 60_000);
    await rateLimit("register:" + data.email, 5, 60 * 60_000);
    // Existing duplicate identities fail closed until an explicit migration resolves them.
    await User.init();
    const password = await bcrypt.hash(data.password, 12);
    await User.create({ ...data, password });
    return Response.json({ message: "Account created." }, { status: 201 });
  } catch (error) {
    if (error?.code === 11000) {
      const key = error.keyPattern || error.keyValue || {};
      if (Object.hasOwn(key, "username")) {
        let suggestions = [];
        try {
          suggestions = await suggestAvailableUsernames(
            error.keyValue?.username || attemptedUsername,
            3,
          );
        } catch {
          // Suggestions are best-effort; still return the specific field error.
        }
        return Response.json(
          {
            field: "username",
            message: "That username is already taken. Try a different username.",
            suggestions,
          },
          { status: 409 },
        );
      }
      if (Object.hasOwn(key, "email")) {
        return Response.json(
          {
            field: "email",
            message: "An account with that email already exists. Try signing in instead.",
          },
          { status: 409 },
        );
      }
      return Response.json(
        { message: "An account with that username or email already exists." },
        { status: 409 },
      );
    }
    return errorResponse(error);
  }
}
