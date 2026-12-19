-- Existing memories remain user-wide (workspaceId NULL).
ALTER TABLE "Memory" ADD COLUMN "workspaceId" TEXT;

ALTER TABLE "Memory"
  DROP CONSTRAINT "Memory_userId_scope_key_key";

CREATE INDEX "Memory_userId_workspaceId_idx"
  ON "Memory"("userId", "workspaceId");

CREATE UNIQUE INDEX "Memory_global_user_scope_key_key"
  ON "Memory"("userId", "scope", "key")
  WHERE "workspaceId" IS NULL;

CREATE UNIQUE INDEX "Memory_workspace_user_scope_key_key"
  ON "Memory"("userId", "workspaceId", "scope", "key")
  WHERE "workspaceId" IS NOT NULL;

ALTER TABLE "Memory"
  ADD CONSTRAINT "Memory_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
