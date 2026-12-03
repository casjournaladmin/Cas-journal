import type { NextRequest } from "next/server";

import { updateSession } from "@/lib/supabase/proxy";

export async function proxy(request: NextRequest) {
  return updateSession(request);
}

export const config = {
  matcher: [
    "/account/:path*",
    "/admin/:path*",
    "/auth/:path*",
    "/author/:path*",
    "/editor/:path*",
    "/login/:path*",
    "/notifications/:path*",
    "/submit/:path*",
    "/unauthorized/:path*",
    "/workspaces/:path*",
    "/api/admin/:path*",
    "/api/author/:path*",
    "/api/editor/:path*",
    "/api/notifications/:path*",
    "/api/requests/:path*",
    "/:journal(existentia|concrescence|cjmr|izu|polis)/submit",
    "/:journal(existentia|concrescence|cjmr|izu|polis)/editor/:path*",
  ],
};
