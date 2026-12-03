-- Better Auth tables & User auth columns (preserves all existing User UUIDs, roles, and FKs)

ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "emailVerified" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "image" TEXT;

UPDATE "User" SET "emailVerified" = true WHERE "emailVerified" = false;

CREATE TABLE IF NOT EXISTS "better_auth_session" (
  "id" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "token" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "userId" UUID NOT NULL,

  CONSTRAINT "better_auth_session_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "better_auth_session_token_key"
  ON "better_auth_session"("token");

CREATE INDEX IF NOT EXISTS "better_auth_session_userId_idx"
  ON "better_auth_session"("userId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'better_auth_session_userId_fkey'
  ) THEN
    ALTER TABLE "better_auth_session"
      ADD CONSTRAINT "better_auth_session_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "better_auth_account" (
  "id" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "userId" UUID NOT NULL,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "idToken" TEXT,
  "accessTokenExpiresAt" TIMESTAMP(3),
  "refreshTokenExpiresAt" TIMESTAMP(3),
  "scope" TEXT,
  "password" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "better_auth_account_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "better_auth_account_providerId_accountId_key"
  ON "better_auth_account"("providerId", "accountId");

CREATE INDEX IF NOT EXISTS "better_auth_account_userId_idx"
  ON "better_auth_account"("userId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'better_auth_account_userId_fkey'
  ) THEN
    ALTER TABLE "better_auth_account"
      ADD CONSTRAINT "better_auth_account_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "better_auth_verification" (
  "id" TEXT NOT NULL,
  "identifier" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "better_auth_verification_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "better_auth_verification_identifier_idx"
  ON "better_auth_verification"("identifier");
