import { createHash } from "node:crypto";
import { auth } from "@/auth";
import { dbConnect } from "@/lib/mongo";
import { User } from "@/model/user-model";
import Chatbot from "@/components/Chatbot";

export default async function ChatbotShell() {
  const session = await auth();
  const rawId = !session?.error ? session?.user?.id : null;
  let identity = "guest";
  let role = "guest";
  if (typeof rawId === "string" && /^[a-f0-9]{24}$/i.test(rawId)) {
    try {
      await dbConnect();
      const user = await User.findById(rawId).select("service").lean();
      if (user) {
        identity = String(user._id);
        role = user.service ? "provider" : "customer";
      }
    } catch {
      identity = "guest";
      role = "guest";
    }
  }
  // Remount and discard local chat state when auth identity changes on navigation/refresh.
  const key = createHash("sha256").update(identity).digest("hex");
  return <Chatbot key={key} signedIn={identity !== "guest"} role={role} />;
}
