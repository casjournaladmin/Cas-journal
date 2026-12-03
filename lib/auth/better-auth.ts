import "server-only";

import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";

import { isBreakGlassSuperAdminEmail } from "@/lib/auth/provisioning";
import { prisma } from "@/lib/db/prisma";

function resolveBaseUrl(): string {
  const configured =
    process.env.BETTER_AUTH_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      return parsed.origin;
    } catch {
      // Fall through to localhost
    }
  }
  return "http://localhost:3000";
}

function resolveAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (secret) return secret;
  if (process.env.NODE_ENV !== "production") {
    return "casjournals-dev-better-auth-secret-32chars";
  }
  // Fallback during `next build` static analysis; runtime always sets BETTER_AUTH_SECRET.
  return "casjournals-build-placeholder-secret-32chars";
}

function resolveTrustedOrigins(baseUrl: string): string[] {
  const candidates = [
    baseUrl,
    process.env.NEXT_PUBLIC_APP_URL?.trim(),
    "https://casjournals.org",
    "https://www.casjournals.org",
    "https://staging.casjournals.org",
  ];

  const origins = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      origins.add(new URL(candidate).origin);
    } catch {
      // Ignore malformed URL
    }
  }
  return [...origins];
}

async function ensureUserGlobalRoles(userId: string, email?: string | null) {
  await prisma.userGlobalRole.upsert({
    where: { userId_role: { userId, role: "AUTHOR" } },
    update: {},
    create: { userId, role: "AUTHOR" },
  });

  if (isBreakGlassSuperAdminEmail(email)) {
    await prisma.user.update({
      where: { id: userId },
      data: { isActive: true },
    });
    await prisma.userGlobalRole.upsert({
      where: { userId_role: { userId, role: "SUPER_ADMIN" } },
      update: {},
      create: { userId, role: "SUPER_ADMIN" },
    });
  }
}

export function isGoogleAuthConfigured(): boolean {
  return Boolean(
    process.env.GOOGLE_CLIENT_ID?.trim() &&
    process.env.GOOGLE_CLIENT_SECRET?.trim(),
  );
}

const baseURL = resolveBaseUrl();

export const auth = betterAuth({
  baseURL,
  secret: resolveAuthSecret(),
  trustedOrigins: resolveTrustedOrigins(baseURL),
  onAPIError: {
    errorURL: "/login",
  },
  database: prismaAdapter(prisma, {
    provider: "postgresql",
  }),
  user: {
    modelName: "user",
    fields: {
      name: "displayName",
    },
  },
  session: {
    modelName: "betterAuthSession",
  },
  account: {
    modelName: "betterAuthAccount",
    accountLinking: {
      enabled: true,
      trustedProviders: ["google"],
    },
  },
  verification: {
    modelName: "betterAuthVerification",
  },
  advanced: {
    database: {
      generateId: () => randomUUID(),
    },
    useSecureCookies: baseURL.startsWith("https://"),
    cookiePrefix: "casjournals_auth",
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID?.trim() || "placeholder-client-id",
      clientSecret:
        process.env.GOOGLE_CLIENT_SECRET?.trim() || "placeholder-client-secret",
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const email =
            typeof user.email === "string"
              ? user.email.trim().toLowerCase()
              : user.email;
          const fallbackName =
            typeof email === "string" && email.includes("@")
              ? email.split("@")[0].replace(/[._-]+/g, " ")
              : "Author";
          const displayName =
            typeof user.name === "string" && user.name.trim()
              ? user.name.trim().slice(0, 160)
              : fallbackName;

          return {
            data: {
              ...user,
              email,
              name: displayName,
            },
          };
        },
        after: async (user) => {
          await ensureUserGlobalRoles(user.id, user.email);
        },
      },
    },
    session: {
      create: {
        after: async (session) => {
          const dbUser = await prisma.user.findUnique({
            where: { id: session.userId },
            select: { id: true, email: true },
          });
          if (dbUser) {
            await ensureUserGlobalRoles(dbUser.id, dbUser.email);
          }
        },
      },
    },
  },
  plugins: [nextCookies()],
});
