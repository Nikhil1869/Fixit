import { redirect } from "next/navigation";
import { requireUser } from "@/lib/current-user";
import { HttpError } from "@/lib/http";
import { withNextPath } from "@/lib/safe-redirect";

export async function requirePageUser(role, nextPath) {
  try {
    return await requireUser(role);
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      redirect(withNextPath("/signin", nextPath));
    }
    if (error instanceof HttpError && error.status === 403) redirect("/homeservices");
    throw error;
  }
}
