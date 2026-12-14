-- Preserve the known origin of new memories while keeping legacy rows explicitly unknown.
ALTER TABLE "Memory"
  ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN "sourceMessageId" TEXT,
  ADD COLUMN "extractorVersion" TEXT;

CREATE INDEX "Memory_sourceMessageId_idx" ON "Memory"("sourceMessageId");

ALTER TABLE "Memory"
  ADD CONSTRAINT "Memory_sourceMessageId_fkey"
  FOREIGN KEY ("sourceMessageId") REFERENCES "messages"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
