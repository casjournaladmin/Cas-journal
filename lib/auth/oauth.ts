import { getSafeLoginReturnPath } from "@/lib/auth/submission-entry";

export function getApplicationUrl() {
  const configured =
    process.env.BETTER_AUTH_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (!configured) throw new Error("NEXT_PUBLIC_APP_URL is required.");

  const url = new URL(configured);
  if (!(["http:", "https:"] as string[]).includes(url.protocol)) {
    throw new Error("NEXT_PUBLIC_APP_URL must use HTTP or HTTPS.");
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

export function resolveRequestOrigin(headerList: Pick<Headers, "get">): string {
  const forwardedHost = headerList
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const host = forwardedHost || headerList.get("host")?.trim();

  if (
    host &&
    !host.startsWith("0.0.0.0") &&
    !host.startsWith("127.0.0.1") &&
    !host.startsWith("localhost")
  ) {
    const forwardedProto = headerList
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim();
    const proto =
      forwardedProto === "http" || forwardedProto === "https"
        ? forwardedProto
        : "https";
    return `${proto}://${host}`;
  }

  if (host && (host.startsWith("localhost") || host.startsWith("127.0.0.1"))) {
    return `http://${host}`;
  }

  return getApplicationUrl().origin;
}

export function getOAuthCallbackUrl(
  returnTo: unknown,
  originOverride?: string | null,
) {
  let base: URL;

  if (originOverride) {
    try {
      const parsed = new URL(originOverride);
      const isLocal =
        parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      const appUrl = getApplicationUrl();
      const isConfiguredHost = parsed.host === appUrl.host;

      if (
        (isLocal || isConfiguredHost) &&
        (parsed.protocol === "http:" || parsed.protocol === "https:")
      ) {
        parsed.pathname = "/";
        parsed.search = "";
        parsed.hash = "";
        base = parsed;
      } else {
        base = appUrl;
      }
    } catch {
      base = getApplicationUrl();
    }
  } else {
    base = getApplicationUrl();
  }

  const callback = new URL("/auth/callback", base);
  const safeReturn = getSafeLoginReturnPath(returnTo);
  if (safeReturn) callback.searchParams.set("next", safeReturn);
  return callback.toString();
}

export function getPostLoginCallbackPath(returnTo: unknown): string {
  const safeReturn = getSafeLoginReturnPath(returnTo);
  if (!safeReturn) return "/auth/complete";
  return `/auth/complete?next=${encodeURIComponent(safeReturn)}`;
}
