-- AlterTable
ALTER TABLE "notification_settings"
  ADD COLUMN "telegramVerifiedChatId" TEXT,
  ADD COLUMN "telegramCodeHash" TEXT,
  ADD COLUMN "telegramCodeChatId" TEXT,
  ADD COLUMN "telegramCodeExpiresAt" TIMESTAMP(3),
  ADD COLUMN "telegramCodeAttempts" INTEGER NOT NULL DEFAULT 0;

-- Chats that were already receiving notifications keep receiving them.
UPDATE "notification_settings"
SET "telegramVerifiedChatId" = "telegramChatId"
WHERE "telegramChatId" IS NOT NULL;
