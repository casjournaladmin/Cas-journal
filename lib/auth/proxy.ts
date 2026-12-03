import { NextResponse, type NextRequest } from "next/server";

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

export function shouldRefreshAuthSession(pathname: string): boolean {
  if (
    pathname.startsWith("/api/media") ||
    pathname.startsWith("/api/articles") ||
    pathname.startsWith("/api/issues") ||
    pathname.startsWith("/api/storage") ||
    pathname.startsWith("/api/auth/") ||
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
  // Public and crawlable routes are never touched by proxy.ts and never receive auth cookies.
  if (!shouldRefreshAuthSession(request.nextUrl.pathname)) {
    return NextResponse.next({ request });
  }

  return NextResponse.next({ request });
}
