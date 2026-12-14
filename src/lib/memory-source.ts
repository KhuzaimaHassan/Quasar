import { db } from '@/lib/db'

export type OwnedMemorySource = { content: string; createdAt: Date }

export async function getOwnedMemorySource(memoryId: string, userId: string, database = db): Promise<OwnedMemorySource | null> {
  const rows = await database.$queryRaw<OwnedMemorySource[]>`
    SELECT source."content", source."createdAt"
    FROM "Memory" memory
    JOIN "messages" source ON source."id" = memory."sourceMessageId"
    JOIN "conversations" conversation ON conversation."id" = source."conversationId"
    WHERE memory."id" = ${memoryId} AND memory."userId" = ${userId} AND memory."origin" = 'extracted'
      AND conversation."userId" = ${userId} AND source."role" = 'user'
    LIMIT 1
  `
  return rows[0] ?? null
}
