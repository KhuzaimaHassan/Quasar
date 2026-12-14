import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { extractedMemorySchema, type CreateMemoryInput } from '@/lib/validations/memory';
import type { ExtractedFact } from '@/lib/memory-extraction';
import { isCredentialLikeMemory, redactCredentialLikeText } from '@/lib/memory-secret-filter';
import { BACKGROUND_MODEL_ID } from '@/lib/models';

type MemoryDatabase = Pick<typeof db, 'memory' | '$executeRaw' | '$queryRaw'>;

export function saveManualMemory(userId: string, input: CreateMemoryInput, database: MemoryDatabase = db) {
  const { scope, key, value } = input;
  return database.memory.upsert({
    where: { userId_scope_key: { userId, scope, key } },
    update: { value, confidence: 1, isUserManaged: true, origin: 'manual', sourceMessageId: null, extractorVersion: null },
    create: { userId, scope, key, value, confidence: 1, isUserManaged: true, origin: 'manual' },
  });
}

export function updateManualMemory(userId: string, id: string, value: string, database: MemoryDatabase = db) {
  return database.memory.update({
    where: { id, userId },
    data: { value, confidence: 1, isUserManaged: true, origin: 'manual', sourceMessageId: null, extractorVersion: null },
  });
}

export async function saveExtractedMemory(userId: string, input: ExtractedFact, database: MemoryDatabase = db) {
  const fact = extractedMemorySchema.parse(input);
  // Keep this check at the storage boundary in case another caller bypasses extraction.
  if (isCredentialLikeMemory(fact.key, fact.value)) return 0;
  const sourceRows = await database.$queryRaw<{ content: string }[]>`
    SELECT source."content"
    FROM "messages" source
    JOIN "conversations" conversation ON conversation."id" = source."conversationId"
    WHERE source."id" = ${fact.sourceMessageId} AND source."role" = 'user' AND conversation."userId" = ${userId}
    LIMIT 1
  `;
  if (!sourceRows[0] || !redactCredentialLikeText(sourceRows[0].content).includes(fact.evidenceQuote)) return 0;
  // The conflict predicate is checked while PostgreSQL holds the row lock.
  // A read-then-upsert check would allow an in-flight extraction to undo an edit.
  const extractorVersion = `memory-v1:${BACKGROUND_MODEL_ID}`
  return database.$executeRaw`
    INSERT INTO "Memory" AS memory
      ("id", "userId", "scope", "key", "value", "confidence", "isUserManaged", "origin", "sourceMessageId", "extractorVersion", "createdAt", "lastUpdated")
    SELECT ${randomUUID()}, ${userId}, ${fact.scope}, ${fact.key}, ${fact.value}, ${fact.confidence}, false, 'extracted', source."id", ${extractorVersion}, NOW(), NOW()
    FROM "messages" source
    JOIN "conversations" conversation ON conversation."id" = source."conversationId"
    WHERE source."id" = ${fact.sourceMessageId} AND source."role" = 'user' AND conversation."userId" = ${userId}
    ON CONFLICT ("userId", "scope", "key") DO UPDATE
    SET "value" = EXCLUDED."value", "confidence" = EXCLUDED."confidence", "origin" = 'extracted',
      "sourceMessageId" = EXCLUDED."sourceMessageId", "extractorVersion" = EXCLUDED."extractorVersion", "lastUpdated" = NOW()
    WHERE memory."isUserManaged" = false
  `;
}
