import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

import {
  getSupabaseEnvironment,
  hasSupabaseEnvironment,
} from "@/lib/supabase/config";

const SESSION_REFRESH_PREFIXES = [
  "/account",
  "/admin",
  "/auth",
  "/author",
  "/editor",
  "/login",
  "/notifications",
  "/submit",
  "/unauthorized",
  "/workspaces",
  "/api/admin",
  "/api/author",
  "/api/editor",
  "/api/notifications",
  "/api/requests",
];

const JOURNAL_AUTH_SHORTCUT_RE =
  /^\/(?:existentia|concrescence|cjmr|izu|polis)\/(?:submit|editor)(?:\/|$)/;

export function shouldRefreshSupabaseSession(pathname: string): boolean {
  if (
    pathname.startsWith("/api/media") ||
    pathname.startsWith("/api/articles") ||
    pathname.startsWith("/api/issues") ||
    pathname.startsWith("/api/storage") ||
    pathname === "/api/health"
  ) {
    return false;
  }

  if (JOURNAL_AUTH_SHORTCUT_RE.test(pathname)) {
    return true;
  }

  return SESSION_REFRESH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export async function updateSession(request: NextRequest) {
  if (!shouldRefreshSupabaseSession(request.nextUrl.pathname)) {
    return NextResponse.next({ request });
  }

  if (!hasSupabaseEnvironment()) {
    return NextResponse.next({ request });
  }

  const allCookies = request.cookies.getAll();
  const hasDevCookie =
    process.env.NODE_ENV !== "production" &&
    allCookies.some((c) => c.name === "cas_dev_identity");
  if (hasDevCookie) {
    return NextResponse.next({ request });
  }

  const hasAuthCookie = allCookies.some((c) => c.name.startsWith("sb-"));
  if (!hasAuthCookie) {
    return NextResponse.next({ request });
  }

  let response = NextResponse.next({ request });
  const { url, publishableKey } = getSupabaseEnvironment();
  const supabase = createServerClient(url, publishableKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        cookiesToSet.forEach(({ name, value }) => {
          request.cookies.set(name, value);
        });
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => {
          response.cookies.set(name, value, options);
        });
        Object.entries(headers).forEach(([name, value]) => {
          response.headers.set(name, value);
        });
      },
    },
  });

  try {
    await supabase.auth.getUser();
  } catch {
    // Silently continue if Supabase auth network call fails or times out in middleware
  }

  return response;
}
