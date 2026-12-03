export type StorageDriver = "supabase" | "local";

const SUPABASE_PUBLIC_PUBLISHED_PREFIX_RE =
  /^https?:\/\/[^/]+\.supabase\.co\/storage\/v1\/object\/public\/published-articles\/([^?#]+)/i;

const LOCAL_MEDIA_PREFIX_RE = /^\/api\/media\/([^?#]+)/i;

const EXTENSION_MIME_MAP: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  txt: "text/plain; charset=utf-8",
  json: "application/json",
};

export function getStorageDriver(): StorageDriver {
  const raw = process.env.STORAGE_DRIVER?.trim().toLowerCase();
  return raw === "local" ? "local" : "supabase";
}

export function inferMimeTypeFromPath(objectPath: string): string {
  const ext = objectPath.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_MIME_MAP[ext] ?? "application/octet-stream";
}

export function encodeObjectPathForUrl(objectPath: string): string {
  return objectPath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Extracts the storage objectPath inside `published-articles` from either:
 * - a hardcoded Supabase public object URL, or
 * - a first-party `/api/media/<objectPath>` URL.
 */
export function extractPublishedArticleObjectPath(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  const supabaseMatch = trimmed.match(SUPABASE_PUBLIC_PUBLISHED_PREFIX_RE);
  if (supabaseMatch?.[1]) {
    try {
      return decodeURIComponent(supabaseMatch[1]).replace(/^\/+/, "");
    } catch {
      return supabaseMatch[1].replace(/^\/+/, "");
    }
  }

  const localMatch = trimmed.match(LOCAL_MEDIA_PREFIX_RE);
  if (localMatch?.[1]) {
    try {
      return decodeURIComponent(localMatch[1]).replace(/^\/+/, "");
    } catch {
      return localMatch[1].replace(/^\/+/, "");
    }
  }

  return null;
}

/**
 * Rewrites hardcoded Supabase `published-articles` public URLs (such as
 * `Article.coverImageUrl` and `Announcement.imageUrl`) to first-party
 * `/api/media/<objectPath>` URLs when `STORAGE_DRIVER="local"`.
 * Under `STORAGE_DRIVER="supabase"` (the default), returns the URL unchanged.
 */
export function resolvePublicMediaUrl(
  url: string | null | undefined,
  options?: { driver?: StorageDriver },
): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  const driver = options?.driver ?? getStorageDriver();
  if (driver !== "local") {
    return trimmed;
  }

  const supabaseMatch = trimmed.match(SUPABASE_PUBLIC_PUBLISHED_PREFIX_RE);
  if (supabaseMatch?.[1]) {
    let decoded = supabaseMatch[1];
    try {
      decoded = decodeURIComponent(supabaseMatch[1]);
    } catch {
      // Keep original matched path if malformed percent-encoding exists
    }
    return `/api/media/${encodeObjectPathForUrl(decoded)}`;
  }

  return trimmed;
}
