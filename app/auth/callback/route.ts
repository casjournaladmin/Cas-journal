import { NextResponse, type NextRequest } from "next/server";

import { resolveRequestOrigin } from "@/lib/auth/oauth";
import { getSafeLoginReturnPath } from "@/lib/auth/submission-entry";

export async function GET(request: NextRequest) {
  const next = getSafeLoginReturnPath(request.nextUrl.searchParams.get("next"));
  const origin = resolveRequestOrigin(request.headers);
  const destination = next
    ? `/auth/complete?next=${encodeURIComponent(next)}`
    : "/auth/complete";
  return NextResponse.redirect(new URL(destination, origin));
}
