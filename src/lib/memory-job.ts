import { db } from '@/lib/db'
import { extractMemories } from '@/lib/memory-extraction'
import { saveExtractedMemory } from '@/lib/memory-store'
import { retryMemoryOperation } from '@/lib/memory-retry'
import { recordMemoryExtractionOutcome, type StaleMemoryExtractionJob } from '@/lib/chat-generation-store'
import { traceMemoryExtractionJob, type MemoryTraceSummary } from '@/lib/langsmith'

export async function processMemoryExtractionJob(job: StaleMemoryExtractionJob) {
  const jobStartedAt = performance.now()
  let attempts = 0
  let status: 'completed' | 'failed' = 'completed'
  let errorType: string | undefined
  let failureStage: MemoryTraceSummary['failureStage']
  let sourceMessageCount = 0
  let candidateCount = 0
  let savedMemoryCount = 0
  let sourceLoadMs = 0
  let extractionMs = 0
  let memoryWriteMs = 0
  let outcomePersistMs = 0

  try {
    const sourceLoadStart = performance.now()
    const messageResult = await retryMemoryOperation(() => db.message.findMany({
      where: {
        conversationId: job.conversationId,
        role: 'user',
        conversation: { is: { userId: job.userId } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
      select: { id: true, role: true, content: true },
    }))
    sourceLoadMs = performance.now() - sourceLoadStart
    attempts += messageResult.attempts

    if (!messageResult.ok) {
      status = 'failed'
      failureStage = 'source_load'
      errorType = messageResult.errorType
    } else {
      sourceMessageCount = messageResult.value.length
      const extractionStart = performance.now()
      const extractionResult = await retryMemoryOperation(() => extractMemories(messageResult.value.reverse()))
      extractionMs = performance.now() - extractionStart
      attempts += extractionResult.attempts
      if (!extractionResult.ok) {
        status = 'failed'
        failureStage = 'extraction'
        errorType = extractionResult.errorType
      } else {
        candidateCount = extractionResult.value.length
        // Individual idempotent writes prevent a successful fact from being replayed
        // because a different fact's write failed.
        const memoryWriteStart = performance.now()
        for (const fact of extractionResult.value) {
          const saveResult = await retryMemoryOperation(() => saveExtractedMemory(job.userId, fact))
          attempts += saveResult.attempts
          if (!saveResult.ok) {
            status = 'failed'
            failureStage = 'memory_write'
            errorType = saveResult.errorType
          } else if (saveResult.value > 0) {
            savedMemoryCount += 1
          }
        }
        memoryWriteMs = performance.now() - memoryWriteStart
      }
    }

    const outcomePersistStart = performance.now()
    const outcomeResult = await retryMemoryOperation(() => recordMemoryExtractionOutcome(
      job.userId,
      job.conversationId,
      job.messageId,
      job.leaseId,
      { status, attempts, errorType },
    ))
    outcomePersistMs = performance.now() - outcomePersistStart

    const traceSummary: MemoryTraceSummary = {
      triggerType: job.triggerType ?? 'chat',
      status: !outcomeResult.ok ? 'outcome-update-failed' : !outcomeResult.value ? 'lease-lost' : status,
      ...(failureStage ? { failureStage } : !outcomeResult.ok ? { failureStage: 'outcome_update' as const } : {}),
      ...(errorType ? { errorType } : !outcomeResult.ok ? { errorType: outcomeResult.errorType } : {}),
      elapsedMs: performance.now() - jobStartedAt,
      sourceLoadMs,
      extractionMs,
      memoryWriteMs,
      outcomePersistMs,
      sourceMessageCount,
      candidateCount,
      savedMemoryCount,
      attempts: attempts + outcomeResult.attempts,
    }
    await traceMemoryExtractionJob(traceSummary)

    if (!outcomeResult.ok) {
      console.error('[MEMORY_OUTCOME_UPDATE_FAILED]', { type: outcomeResult.errorType, attempts: outcomeResult.attempts })
      return { status: 'outcome-update-failed' as const, attempts, errorType: outcomeResult.errorType }
    }
    if (!outcomeResult.value) return { status: 'lease-lost' as const, attempts }
    if (status === 'failed') console.error('[MEMORY_EXTRACTION_FAILED]', { type: errorType, attempts })
    return { status, attempts, ...(errorType ? { errorType } : {}) }
  } catch (error) {
    await traceMemoryExtractionJob({
      triggerType: job.triggerType ?? 'chat',
      status: 'failed',
      ...(failureStage ? { failureStage } : {}),
      errorType: error instanceof Error ? error.name : 'UnknownError',
      elapsedMs: performance.now() - jobStartedAt,
      sourceLoadMs,
      extractionMs,
      memoryWriteMs,
      outcomePersistMs,
      sourceMessageCount,
      candidateCount,
      savedMemoryCount,
      attempts,
    })
    throw error
  }
}
