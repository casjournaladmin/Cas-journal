import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth/authorization";
import { auth } from "@/lib/auth/better-auth";
import { resolveRequestOrigin } from "@/lib/auth/oauth";
import { getSafeLoginReturnPath } from "@/lib/auth/submission-entry";
import { getPostLoginDestination } from "@/lib/auth/workspaces";

function externalRedirect(request: NextRequest, path: string) {
  const origin = resolveRequestOrigin(request.headers);
  return NextResponse.redirect(new URL(path, origin));
}

export async function GET(request: NextRequest) {
  const next = getSafeLoginReturnPath(request.nextUrl.searchParams.get("next"));

  try {
    const user = await getCurrentUser();
    if (!user) {
      return externalRedirect(request, "/login?error=google-sign-in-failed");
    }

    if (!user.isActive) {
      await auth.api
        .signOut({ headers: request.headers })
        .catch(() => undefined);
      return externalRedirect(request, "/unauthorized?reason=inactive");
    }

    return externalRedirect(request, getPostLoginDestination(user, next));
  } catch {
    return externalRedirect(request, "/login?error=google-sign-in-failed");
  }
}
