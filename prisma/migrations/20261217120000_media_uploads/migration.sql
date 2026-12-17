CREATE TABLE "media_uploads" (
    "url" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "videoId" TEXT,
    "uploaderUserId" TEXT,
    "guestIdentityId" TEXT,
    "sizeBytes" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "media_uploads_pkey" PRIMARY KEY ("url")
);

CREATE INDEX "media_uploads_createdAt_idx" ON "media_uploads"("createdAt");
