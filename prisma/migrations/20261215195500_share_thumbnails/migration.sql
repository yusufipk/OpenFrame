CREATE TABLE "share_thumbnails" (
    "linkId" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "jpeg" BYTEA NOT NULL,
    CONSTRAINT "share_thumbnails_pkey" PRIMARY KEY ("linkId"),
    CONSTRAINT "share_thumbnails_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "share_links"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
