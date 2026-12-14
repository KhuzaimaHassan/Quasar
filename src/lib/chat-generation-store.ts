import type { Prisma } from '@prisma/client'
import { db } from './db'
import { classifyCompletion, type SavedReply } from './chat-completion'
import { randomUUID } from 'node:crypto'

type Identity = { userId: string; conversationId: string; generationId: string }
type JsonRecord = Prisma.JsonObject
const record = (value: Prisma.JsonValue): JsonRecord => value && typeof value === 'object' && !Array.isArray(value) ? value : {}

async function lockGeneration(tx: Prisma.TransactionClient, identity: Identity) {
  const rows = await tx.$queryRaw<{ id: string; metadata: Prisma.JsonValue }[]>`
    SELECT m."id", m."metadata" FROM "messages" m
    JOIN "conversations" c ON c."id" = m."conversationId"
    WHERE c."userId" = ${identity.userId} AND c."id" = ${identity.conversationId}
      AND m."role" = 'user' AND m."metadata"->'generation'->>'id' = ${identity.generationId}
    FOR UPDATE OF m
  `
  return rows.length === 1 ? rows[0] : undefined
}

export async function beginRetryGeneration(
  userId: string, conversationId: string, messageId: string,
  generation: { id: string; state: string; modelId: string }, database = db,
) {
  return database.$transaction(async tx => {
    const rows = await tx.$queryRaw<{ metadata: Prisma.JsonValue }[]>`
      SELECT m."metadata" FROM "messages" m JOIN "conversations" c ON c."id" = m."conversationId"
      WHERE m."id" = ${messageId} AND m."role" = 'user' AND c."id" = ${conversationId} AND c."userId" = ${userId}
      FOR UPDATE OF m
    `
    if (!rows[0]) return false
    const metadata = record(rows[0].metadata)
    const previous = record(metadata.generation ?? null)
    if (previous.state === 'active' || previous.state === 'settled') return false
    await tx.message.update({ where: { id: messageId }, data: { metadata: { ...metadata, generation, generationError: null } as Prisma.InputJsonObject } })
    return true
  })
}

/** Claim the one memory-extraction trigger for each fifth persisted user turn. */
export async function claimMemoryExtractionForTurn(
  userId: string, conversationId: string, messageId: string, database = db,
) {
  return database.$transaction(async tx => {
    const rows = await tx.$queryRaw<{ id: string; createdAt: Date; metadata: Prisma.JsonValue }[]>`
      SELECT m."id", m."createdAt", m."metadata"
      FROM "messages" m
      JOIN "conversations" c ON c."id" = m."conversationId"
      WHERE m."id" = ${messageId} AND m."conversationId" = ${conversationId}
        AND m."role" = 'user' AND c."userId" = ${userId}
      FOR UPDATE OF m
    `
    const message = rows[0]
    if (!message) return false as const

    const metadata = record(message.metadata)
    if (metadata.memoryExtractionTrigger) return false as const

    const counts = await tx.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS count
      FROM "messages" candidate
      JOIN "conversations" c ON c."id" = candidate."conversationId"
      WHERE candidate."conversationId" = ${conversationId}
        AND candidate."role" = 'user' AND c."userId" = ${userId}
        AND (candidate."createdAt", candidate."id") <= (${message.createdAt}, ${message.id})
    `
    const turnNumber = Number(counts[0]?.count ?? 0)
    if (turnNumber === 0 || turnNumber % 5 !== 0) return false as const

    const leaseId = randomUUID()

    await tx.message.update({
      where: { id: message.id },
      data: { metadata: { ...metadata, memoryExtractionTrigger: { turnNumber, status: 'processing', attempts: 0, recoveryAttempts: 0, leaseId, startedAt: new Date().toISOString() } } as Prisma.InputJsonObject },
    })
    return leaseId
  })
}

export type StaleMemoryExtractionJob = {
  messageId: string
  conversationId: string
  userId: string
  leaseId: string
  triggerType?: 'chat' | 'manual_retry' | 'scheduled_recovery'
}

export type MemoryExtractionJobStatus = {
  messageId: string
  conversationId: string
  createdAt: Date
  turnNumber: number
  status: 'processing' | 'completed' | 'failed'
  attempts: number
  recoveryAttempts: number
  manualRetries: number
  errorType?: string
}

/** Return only safe status metadata for jobs in this user's conversations. */
export async function listMemoryExtractionJobs(userId: string, limit = 20, database = db): Promise<MemoryExtractionJobStatus[]> {
  const boundedLimit = Math.min(Math.max(limit, 1), 50)
  const rows = await database.$queryRaw<{ messageId: string; conversationId: string; createdAt: Date; trigger: Prisma.JsonValue }[]>`
    SELECT m."id" AS "messageId", m."conversationId", m."createdAt",
      m."metadata"->'memoryExtractionTrigger' AS trigger
    FROM "messages" m
    JOIN "conversations" c ON c."id" = m."conversationId"
    WHERE c."userId" = ${userId} AND m."role" = 'user'
      AND m."metadata" ? 'memoryExtractionTrigger'
    ORDER BY m."createdAt" DESC, m."id" DESC
    LIMIT ${boundedLimit}
  `
  return rows.flatMap(row => {
    const trigger = record(row.trigger)
    if (trigger.status !== 'processing' && trigger.status !== 'completed' && trigger.status !== 'failed') return []
    return [{
      messageId: row.messageId,
      conversationId: row.conversationId,
      createdAt: row.createdAt,
      turnNumber: typeof trigger.turnNumber === 'number' ? trigger.turnNumber : 0,
      status: trigger.status,
      attempts: typeof trigger.attempts === 'number' ? trigger.attempts : 0,
      recoveryAttempts: typeof trigger.recoveryAttempts === 'number' ? trigger.recoveryAttempts : 0,
      manualRetries: typeof trigger.manualRetries === 'number' ? trigger.manualRetries : 0,
      ...(typeof trigger.errorType === 'string' ? { errorType: trigger.errorType } : {}),
    }]
  })
}

/** Atomically admit one manual retry for a terminal failure owned by the caller. */
export async function claimManualMemoryExtractionRetry(userId: string, messageId: string, database = db): Promise<StaleMemoryExtractionJob | null> {
  return database.$transaction(async tx => {
    const rows = await tx.$queryRaw<{ id: string; conversationId: string; metadata: Prisma.JsonValue }[]>`
      SELECT m."id", m."conversationId", m."metadata"
      FROM "messages" m JOIN "conversations" c ON c."id" = m."conversationId"
      WHERE m."id" = ${messageId} AND m."role" = 'user' AND c."userId" = ${userId}
      FOR UPDATE OF m
    `
    const message = rows[0]
    if (!message) return null
    const metadata = record(message.metadata)
    const trigger = record(metadata.memoryExtractionTrigger ?? null)
    const manualRetries = typeof trigger.manualRetries === 'number' ? trigger.manualRetries : 0
    if (trigger.status !== 'failed' || manualRetries >= 1) return null
    const leaseId = randomUUID()
    await tx.message.update({
      where: { id: message.id },
      data: { metadata: {
        ...metadata,
        memoryExtractionTrigger: {
          ...trigger,
          status: 'processing',
          manualRetries: manualRetries + 1,
          recoveryAttempts: 0,
          leaseId,
          startedAt: new Date().toISOString(),
          errorType: null,
          failedAt: null,
        },
      } as Prisma.InputJsonObject },
    })
    return { messageId: message.id, conversationId: message.conversationId, userId, leaseId }
  })
}

/** Reclaim expired processing leases; SKIP LOCKED ensures one worker wins each row. */
export async function claimStaleMemoryExtractionJobs(
  options: { olderThan: Date; limit?: number; maxRecoveryAttempts?: number }, database = db,
): Promise<StaleMemoryExtractionJob[]> {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100)
  const maxAttempts = Math.max(options.maxRecoveryAttempts ?? 5, 1)
  return database.$queryRaw<StaleMemoryExtractionJob[]>`
    WITH candidates AS (
      SELECT m."id", m."conversationId", c."userId", m."metadata"
      FROM "messages" m
      JOIN "conversations" c ON c."id" = m."conversationId"
      WHERE m."role" = 'user'
        AND m."metadata"->'memoryExtractionTrigger'->>'status' = 'processing'
        AND (
          m."metadata"->'memoryExtractionTrigger'->>'startedAt' IS NULL
          OR (m."metadata"->'memoryExtractionTrigger'->>'startedAt')::timestamptz < ${options.olderThan}
        )
        AND COALESCE((m."metadata"->'memoryExtractionTrigger'->>'recoveryAttempts')::int, 0) < ${maxAttempts}
      ORDER BY m."createdAt" ASC, m."id" ASC
      FOR UPDATE OF m SKIP LOCKED
      LIMIT ${limit}
    ), claimed AS (
      UPDATE "messages" m
      SET "metadata" = jsonb_set(
        candidates."metadata",
        '{memoryExtractionTrigger}',
        candidates."metadata"->'memoryExtractionTrigger' || jsonb_build_object(
          'leaseId', gen_random_uuid()::text,
          'startedAt', NOW()::text,
          'recoveryAttempts', COALESCE((candidates."metadata"->'memoryExtractionTrigger'->>'recoveryAttempts')::int, 0) + 1
        )
      )
      FROM candidates
      WHERE m."id" = candidates."id"
      RETURNING m."id" AS "messageId", m."conversationId", candidates."userId",
        m."metadata"->'memoryExtractionTrigger'->>'leaseId' AS "leaseId"
    )
    SELECT * FROM claimed
  `
}

export async function failExhaustedMemoryExtractionJobs(
  olderThan: Date, maxRecoveryAttempts = 5, database = db,
) {
  return database.$transaction(async tx => {
    const rows = await tx.$queryRaw<{ id: string; metadata: Prisma.JsonValue }[]>`
      SELECT m."id", m."metadata"
      FROM "messages" m
      WHERE m."role" = 'user'
        AND m."metadata"->'memoryExtractionTrigger'->>'status' = 'processing'
        AND (m."metadata"->'memoryExtractionTrigger'->>'startedAt' IS NULL
          OR (m."metadata"->'memoryExtractionTrigger'->>'startedAt')::timestamptz < ${olderThan})
        AND COALESCE((m."metadata"->'memoryExtractionTrigger'->>'recoveryAttempts')::int, 0) >= ${maxRecoveryAttempts}
      ORDER BY m."createdAt" ASC, m."id" ASC
      FOR UPDATE OF m SKIP LOCKED
    `

    for (const row of rows) {
      const metadata = record(row.metadata)
      const trigger = record(metadata.memoryExtractionTrigger ?? null)
      const { leaseId: _leaseId, ...triggerWithoutLease } = trigger
      await tx.message.update({
        where: { id: row.id },
        data: { metadata: {
          ...metadata,
          memoryExtractionTrigger: {
            ...triggerWithoutLease,
            status: 'failed',
            errorType: 'RecoveryAttemptsExhausted',
            failedAt: new Date().toISOString(),
          },
        } as Prisma.InputJsonObject },
      })
    }
    return rows.length
  })
}

export async function recordMemoryExtractionOutcome(
  userId: string,
  conversationId: string,
  messageId: string,
  leaseId: string,
  outcome: { status: 'completed' | 'failed'; attempts: number; errorType?: string },
  database = db,
) {
  return database.$transaction(async tx => {
    const rows = await tx.$queryRaw<{ id: string; metadata: Prisma.JsonValue }[]>`
      SELECT m."id", m."metadata"
      FROM "messages" m
      JOIN "conversations" c ON c."id" = m."conversationId"
      WHERE m."id" = ${messageId} AND m."conversationId" = ${conversationId}
        AND m."role" = 'user' AND c."userId" = ${userId}
      FOR UPDATE OF m
    `
    const message = rows[0]
    if (!message) return false

    const metadata = record(message.metadata)
    const trigger = record(metadata.memoryExtractionTrigger ?? null)
    if (trigger.status !== 'processing' || trigger.leaseId !== leaseId) return false

    const memoryExtractionTrigger: Prisma.InputJsonObject = {
      ...trigger,
      status: outcome.status,
      attempts: outcome.attempts,
      ...(outcome.status === 'completed' ? { completedAt: new Date().toISOString() } : { failedAt: new Date().toISOString() }),
      ...(outcome.errorType ? { errorType: outcome.errorType } : {}),
    }
    await tx.message.update({
      where: { id: message.id },
      data: { metadata: { ...metadata, memoryExtractionTrigger } as Prisma.InputJsonObject },
    })
    return true
  })
}

export async function setGenerationCitations(identity: Identity, citations: Prisma.InputJsonValue[], database = db) {
  return database.$transaction(async tx => {
    const row = await lockGeneration(tx, identity)
    if (!row) return false
    const metadata = record(row.metadata)
    const generation = record(metadata.generation ?? null)
    if (generation.state !== 'active') return false
    await tx.message.update({ where: { id: row.id }, data: { metadata: { ...metadata, generation: { ...generation, citations } } as Prisma.InputJsonObject } })
    return true
  })
}

/** Stop endpoint and model callbacks compete under the same owned user-row lock. */
export async function settleChatGeneration(
  identity: Identity,
  outcome: { reply?: SavedReply; error?: { message: string; requestId: string } },
  database = db,
): Promise<'saved' | 'settled' | 'missing'> {
  return database.$transaction(async tx => {
    const row = await lockGeneration(tx, identity)
    if (!row) return 'missing'
    const metadata = record(row.metadata)
    const generation = record(metadata.generation ?? null)
    if (generation.state !== 'active') return 'settled'
    if (typeof generation.modelId !== 'string') return 'missing'
    const reply = outcome.reply
    if (reply) {
      await tx.message.create({ data: {
        conversationId: identity.conversationId, role: 'assistant', content: reply.text, tokenCount: reply.tokenCount,
        metadata: {
          modelId: generation.modelId, generationId: identity.generationId,
          citations: Array.isArray(generation.citations) ? generation.citations : [],
          completion: reply.completion, tokenUsageAvailable: reply.tokenUsageAvailable,
        } as Prisma.InputJsonObject,
      } })
      await tx.conversation.update({ where: { id: identity.conversationId }, data: { totalTokens: { increment: reply.tokenCount } } })
    }
    await tx.message.update({ where: { id: row.id }, data: { metadata: {
      ...metadata, generation: { ...generation, state: reply ? 'settled' : 'failed' },
      generationError: reply ? null : outcome.error ?? { message: 'No complete response received.', requestId: identity.generationId },
    } as Prisma.InputJsonObject } })
    return 'saved'
  })
}

export function stopChatGeneration(identity: Identity, text: string, database = db) {
  return settleChatGeneration(identity, text.trim() ? { reply: {
    text, tokenCount: 0, tokenUsageAvailable: false, completion: classifyCompletion('aborted'),
  } } : { error: { message: 'Generation was stopped before a complete response was received.', requestId: identity.generationId } }, database)
}
