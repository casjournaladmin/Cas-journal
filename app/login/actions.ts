"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { auth, isGoogleAuthConfigured } from "@/lib/auth/better-auth";
import { getPostLoginCallbackPath } from "@/lib/auth/oauth";
import { getSafeLoginReturnPath } from "@/lib/auth/submission-entry";

export type LoginState = {
  error?: string;
};

function loginErrorPath(returnTo: unknown, error: string) {
  const search = new URLSearchParams({ error });
  const safeReturn = getSafeLoginReturnPath(returnTo);
  if (safeReturn) search.set("next", safeReturn);
  return `/login?${search.toString()}`;
}

export async function signInWithGoogle(formData: FormData) {
  const returnTo = formData.get("returnTo");
  let destination: string | null = null;

  if (isGoogleAuthConfigured()) {
    try {
      const response = await auth.api.signInSocial({
        body: {
          provider: "google",
          callbackURL: getPostLoginCallbackPath(returnTo),
          errorCallbackURL: loginErrorPath(returnTo, "google-sign-in-failed"),
        },
        headers: await headers(),
      });
      if (response?.url) {
        destination = response.url;
      }
    } catch {
      destination = null;
    }
  }

  redirect(
    destination ?? loginErrorPath(returnTo, "google-sign-in-unavailable"),
  );
}

export async function logout() {
  try {
    await auth.api.signOut({
      headers: await headers(),
    });
  } catch {
    // Ignore sign-out errors and clear session redirect cleanly
  }

  if (process.env.NODE_ENV !== "production") {
    try {
      const { cookies } = await import("next/headers");
      const cookieStore = await cookies();
      cookieStore.delete("cas_dev_identity");
    } catch {
      // Ignore cookie deletion failure
    }
  }

  redirect("/login");
}
