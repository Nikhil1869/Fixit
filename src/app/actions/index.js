"use server";

import { signIn, signOut } from "@/auth";

export async function doSignOut() {
  await signOut({ redirectTo: "/" });
}

export async function doCredentialSignIn(formData) {
  try {
    const response = await signIn("credentials", {
      username: formData.get("username"),
      password: formData.get("password"),
      redirect: false,
    });
    if (typeof response === "string") {
      const parsed = new URL(response, "http://localhost");
      if (parsed.searchParams.has("error")) {
        return {
          error: { message: "Unable to sign in. Check your credentials or try again later." },
        };
      }
    }
    return { ok: true };
  } catch (error) {
    return { error: { message: "Unable to sign in. Check your credentials or try again later." } };
  }
}
