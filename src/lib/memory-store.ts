import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { extractedMemorySchema, type CreateMemoryInput } from '@/lib/validations/memory';
import type { ExtractedFact } from '@/lib/memory-extraction';
import { isCredentialLikeMemory, redactCredentialLikeText } from '@/lib/memory-secret-filter';
import { BACKGROUND_MODEL_ID } from '@/lib/models';
import type { Memory } from '@prisma/client';
import { MEMORY_CANDIDATE_LIMIT } from '@/lib/memory-ranking';
import { memoryGateMode, selectChatMemories, type MemoryGateMetrics } from '@/lib/memory-relevance-gate';
export { rankChatMemories } from '@/lib/memory-ranking';

type MemoryDatabase = Pick<typeof db, 'memory' | '$executeRaw' | '$queryRaw'>;

export function ownsMemoryWorkspace(userId: string, workspaceId: string, database: Pick<typeof db, 'workspace'> = db) {
  return database.workspace.findFirst({ where: { id: workspaceId, userId }, select: { id: true } });
}

export function saveManualMemory(userId: string, input: CreateMemoryInput, database: MemoryDatabase = db) {
  const { scope, key, value, workspaceId = null } = input;
  const write = workspaceId
    ? database.$queryRaw<Memory[]>`
      INSERT INTO "Memory" ("id", "userId", "workspaceId", "scope", "key", "value", "confidence", "isUserManaged", "origin", "createdAt", "lastUpdated")
      VALUES (${randomUUID()}, ${userId}, ${workspaceId}, ${scope}, ${key}, ${value}, 1, true, 'manual', NOW(), NOW())
      ON CONFLICT ("userId", "workspaceId", "scope", "key") WHERE "workspaceId" IS NOT NULL DO UPDATE
      SET "value" = EXCLUDED."value", "confidence" = 1, "isUserManaged" = true, "origin" = 'manual',
        "sourceMessageId" = NULL, "extractorVersion" = NULL, "lastUpdated" = NOW()
      RETURNING *
    `
    : database.$queryRaw<Memory[]>`
      INSERT INTO "Memory" ("id", "userId", "workspaceId", "scope", "key", "value", "confidence", "isUserManaged", "origin", "createdAt", "lastUpdated")
      VALUES (${randomUUID()}, ${userId}, NULL, ${scope}, ${key}, ${value}, 1, true, 'manual', NOW(), NOW())
      ON CONFLICT ("userId", "scope", "key") WHERE "workspaceId" IS NULL DO UPDATE
      SET "value" = EXCLUDED."value", "confidence" = 1, "isUserManaged" = true, "origin" = 'manual',
        "sourceMessageId" = NULL, "extractorVersion" = NULL, "lastUpdated" = NOW()
      RETURNING *
    `;
  return write.then(rows => rows[0]);
}

export function updateManualMemory(userId: string, id: string, value: string, database: MemoryDatabase = db) {
  return database.memory.update({
    where: { id, userId },
    data: { value, confidence: 1, isUserManaged: true, origin: 'manual', sourceMessageId: null, extractorVersion: null },
  });
}

export async function getChatMemories(userId: string, workspaceId: string | null, query: string, database: MemoryDatabase = db,
  reportGate?: (metrics: MemoryGateMetrics) => void) {
  const candidates = await database.memory.findMany({
    where: {
      userId,
      confidence: { gte: 0.7 },
      ...(workspaceId
        ? { OR: [{ workspaceId: null }, { workspaceId }] }
        : { workspaceId: null }),
    },
    orderBy: { lastUpdated: 'desc' },
    take: MEMORY_CANDIDATE_LIMIT,
    select: { key: true, value: true, workspaceId: true },
  });
  const result = selectChatMemories(query, candidates.map(({ key, value, workspaceId }) => ({
    key, value, workspace: workspaceId ?? null,
  })), memoryGateMode(process.env.MEMORY_RELEVANCE_GATE_MODE));
  if (result.metrics) reportGate?.(result.metrics);
  return result.memories.map(({ key, value }) => ({ key, value }));
}

export async function saveExtractedMemory(userId: string, input: ExtractedFact, database: MemoryDatabase = db) {
  const fact = extractedMemorySchema.parse(input);
  // Keep this check at the storage boundary in case another caller bypasses extraction.
  if (isCredentialLikeMemory(fact.key, fact.value)) return 0;
  const sourceRows = await database.$queryRaw<{ content: string; workspaceId: string | null; hasWorkspace: boolean }[]>`
    SELECT source."content", conversation."workspaceId",
      (conversation."workspaceId" IS NULL OR workspace."id" IS NOT NULL) AS "hasWorkspace"
    FROM "messages" source
    JOIN "conversations" conversation ON conversation."id" = source."conversationId"
    LEFT JOIN "workspaces" workspace ON workspace."id" = conversation."workspaceId" AND workspace."userId" = conversation."userId"
    WHERE source."id" = ${fact.sourceMessageId} AND source."role" = 'user' AND conversation."userId" = ${userId}
    LIMIT 1
  `;
  if (!sourceRows[0] || !sourceRows[0].hasWorkspace || !redactCredentialLikeText(sourceRows[0].content).includes(fact.evidenceQuote)) return 0;
  // The conflict predicate is checked while PostgreSQL holds the row lock.
  // A read-then-upsert check would allow an in-flight extraction to undo an edit.
  const extractorVersion = `memory-v1:${BACKGROUND_MODEL_ID}`
  const source = sourceRows[0];
  if (source.workspaceId) return database.$executeRaw`
    INSERT INTO "Memory" AS memory
      ("id", "userId", "workspaceId", "scope", "key", "value", "confidence", "isUserManaged", "origin", "sourceMessageId", "extractorVersion", "createdAt", "lastUpdated")
    SELECT ${randomUUID()}, ${userId}, conversation."workspaceId", ${fact.scope}, ${fact.key}, ${fact.value}, ${fact.confidence}, false, 'extracted', source."id", ${extractorVersion}, NOW(), NOW()
    FROM "messages" source
    JOIN "conversations" conversation ON conversation."id" = source."conversationId"
    JOIN "workspaces" workspace ON workspace."id" = conversation."workspaceId" AND workspace."userId" = conversation."userId"
    WHERE source."id" = ${fact.sourceMessageId} AND source."role" = 'user' AND conversation."userId" = ${userId}
      AND conversation."workspaceId" = ${source.workspaceId} AND workspace."id" = ${source.workspaceId}
    ON CONFLICT ("userId", "workspaceId", "scope", "key") WHERE "workspaceId" IS NOT NULL DO UPDATE
    SET "value" = EXCLUDED."value", "confidence" = EXCLUDED."confidence", "origin" = 'extracted',
      "sourceMessageId" = EXCLUDED."sourceMessageId", "extractorVersion" = EXCLUDED."extractorVersion", "lastUpdated" = NOW()
    WHERE memory."isUserManaged" = false
  `;
  return database.$executeRaw`
    INSERT INTO "Memory" AS memory
      ("id", "userId", "workspaceId", "scope", "key", "value", "confidence", "isUserManaged", "origin", "sourceMessageId", "extractorVersion", "createdAt", "lastUpdated")
    SELECT ${randomUUID()}, ${userId}, NULL, ${fact.scope}, ${fact.key}, ${fact.value}, ${fact.confidence}, false, 'extracted', source."id", ${extractorVersion}, NOW(), NOW()
    FROM "messages" source
    JOIN "conversations" conversation ON conversation."id" = source."conversationId"
    WHERE source."id" = ${fact.sourceMessageId} AND source."role" = 'user' AND conversation."userId" = ${userId}
      AND conversation."workspaceId" IS NULL
    ON CONFLICT ("userId", "scope", "key") WHERE "workspaceId" IS NULL DO UPDATE
    SET "value" = EXCLUDED."value", "confidence" = EXCLUDED."confidence", "origin" = 'extracted',
      "sourceMessageId" = EXCLUDED."sourceMessageId", "extractorVersion" = EXCLUDED."extractorVersion", "lastUpdated" = NOW()
    WHERE memory."isUserManaged" = false
  `;
}
