-- AlterTable
ALTER TABLE "notification_settings"
  ADD COLUMN "telegramVerifiedChatId" TEXT,
  ADD COLUMN "telegramCodeHash" TEXT,
  ADD COLUMN "telegramCodeChatId" TEXT,
  ADD COLUMN "telegramCodeExpiresAt" TIMESTAMP(3),
  ADD COLUMN "telegramCodeAttempts" INTEGER NOT NULL DEFAULT 0;

-- A chat that is switched on and named by one account only keeps receiving
-- notifications. Every other chat reads a code back before it gets any.
UPDATE "notification_settings" AS ns
SET "telegramVerifiedChatId" = ns."telegramChatId"
WHERE ns."telegramChatId" IS NOT NULL
  AND ns."telegramEnabled" = true
  AND NOT EXISTS (
    SELECT 1
    FROM "notification_settings" AS other
    WHERE other."telegramChatId" = ns."telegramChatId"
      AND other."id" <> ns."id"
  );
