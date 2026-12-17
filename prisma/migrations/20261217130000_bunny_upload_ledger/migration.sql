-- AlterTable
ALTER TABLE "upload_reservations" ADD COLUMN "outsider" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "bunny_uploads" (
    "videoId" TEXT NOT NULL,
    "billedUserId" TEXT NOT NULL,
    "declaredSizeBytes" BIGINT NOT NULL,
    "reservationId" TEXT,
    "outsider" BOOLEAN NOT NULL DEFAULT false,
    "settledSizeBytes" BIGINT,
    "rejectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bunny_uploads_pkey" PRIMARY KEY ("videoId")
);

-- CreateIndex
CREATE INDEX "bunny_uploads_createdAt_idx" ON "bunny_uploads"("createdAt");
