import { db } from '@/lib/db'
import { extractMemories } from '@/lib/memory-extraction'
import { saveExtractedMemory } from '@/lib/memory-store'
import { retryMemoryOperation } from '@/lib/memory-retry'
import { recordMemoryExtractionOutcome, type StaleMemoryExtractionJob } from '@/lib/chat-generation-store'

export async function processMemoryExtractionJob(job: StaleMemoryExtractionJob) {
  let attempts = 0
  let status: 'completed' | 'failed' = 'completed'
  let errorType: string | undefined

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
  attempts += messageResult.attempts

  if (!messageResult.ok) {
    status = 'failed'
    errorType = messageResult.errorType
  } else {
    const extractionResult = await retryMemoryOperation(() => extractMemories(messageResult.value.reverse()))
    attempts += extractionResult.attempts
    if (!extractionResult.ok) {
      status = 'failed'
      errorType = extractionResult.errorType
    } else {
      // Individual idempotent writes prevent a successful fact from being replayed
      // because a different fact's write failed.
      for (const fact of extractionResult.value) {
        const saveResult = await retryMemoryOperation(() => saveExtractedMemory(job.userId, fact))
        attempts += saveResult.attempts
        if (!saveResult.ok) {
          status = 'failed'
          errorType = saveResult.errorType
        }
      }
    }
  }

  const outcomeResult = await retryMemoryOperation(() => recordMemoryExtractionOutcome(
    job.userId,
    job.conversationId,
    job.messageId,
    job.leaseId,
    { status, attempts, errorType },
  ))

  if (!outcomeResult.ok) {
    console.error('[MEMORY_OUTCOME_UPDATE_FAILED]', { type: outcomeResult.errorType, attempts: outcomeResult.attempts })
    return { status: 'outcome-update-failed' as const, attempts, errorType: outcomeResult.errorType }
  }
  if (!outcomeResult.value) return { status: 'lease-lost' as const, attempts }
  if (status === 'failed') console.error('[MEMORY_EXTRACTION_FAILED]', { type: errorType, attempts })
  return { status, attempts, ...(errorType ? { errorType } : {}) }
}
