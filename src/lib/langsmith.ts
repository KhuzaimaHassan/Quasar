import { Client } from 'langsmith'
import { BACKGROUND_MODEL_ID } from '@/lib/models'

export const isTracingEnabled =
  (process.env.LANGCHAIN_TRACING_V2 === 'true' || process.env.LANGCHAIN_TRACING_V2 === '1') &&
  Boolean(process.env.LANGCHAIN_API_KEY)

let clientInstance: Client | null = null
function getClient(): Client {
  if (!clientInstance) {
    clientInstance = new Client({
      apiKey: process.env.LANGCHAIN_API_KEY,
      apiUrl: process.env.LANGCHAIN_ENDPOINT || 'https://api.smith.langchain.com',
      timeout_ms: 2000,
      callerOptions: { maxRetries: 0 },
    })
  }
  return clientInstance
}

/**
 * Redacts secrets and sensitive fields from trace metadata
 */
export function sanitizeTraceMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {}
  const sensitiveKeys = ['key', 'secret', 'token', 'password', 'authorization']

  for (const [k, v] of Object.entries(metadata)) {
    const isSensitive = sensitiveKeys.some(s => k.toLowerCase().includes(s) && !k.toLowerCase().includes('count'))
    if (isSensitive) {
      sanitized[k] = '[REDACTED]'
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      sanitized[k] = sanitizeTraceMetadata(v as Record<string, unknown>)
    } else {
      sanitized[k] = v
    }
  }

  return sanitized
}

export type MemoryTraceSummary = {
  triggerType: 'chat' | 'manual_retry' | 'scheduled_recovery'
  status: 'completed' | 'failed' | 'lease-lost' | 'outcome-update-failed'
  failureStage?: 'source_load' | 'extraction' | 'memory_write' | 'outcome_update'
  errorType?: string
  elapsedMs: number
  sourceLoadMs: number
  extractionMs: number
  memoryWriteMs: number
  outcomePersistMs: number
  sourceMessageCount: number
  candidateCount: number
  savedMemoryCount: number
  attempts: number
}

export function buildMemoryTraceMetadata(summary: MemoryTraceSummary) {
  const safeErrorType = summary.errorType && /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(summary.errorType)
    ? summary.errorType
    : summary.errorType ? 'UnknownError' : undefined
  return {
    component: 'memory',
    operation: 'background_extraction',
    triggerType: summary.triggerType,
    status: summary.status,
    ...(summary.failureStage ? { failureStage: summary.failureStage } : {}),
    ...(safeErrorType ? { errorType: safeErrorType } : {}),
    modelId: BACKGROUND_MODEL_ID,
    elapsedMs: Math.max(0, Math.round(summary.elapsedMs)),
    sourceLoadMs: Math.max(0, Math.round(summary.sourceLoadMs)),
    extractionMs: Math.max(0, Math.round(summary.extractionMs)),
    memoryWriteMs: Math.max(0, Math.round(summary.memoryWriteMs)),
    outcomePersistMs: Math.max(0, Math.round(summary.outcomePersistMs)),
    sourceMessageCount: summary.sourceMessageCount,
    candidateCount: summary.candidateCount,
    savedMemoryCount: summary.savedMemoryCount,
    attempts: summary.attempts,
  }
}

/** Sends memory job health metrics only: never message text, facts, or user/job IDs. */
export async function traceMemoryExtractionJob(summary: MemoryTraceSummary): Promise<void> {
  if (!isTracingEnabled) return
  const runId = crypto.randomUUID()
  const metadata = buildMemoryTraceMetadata(summary)
  const startedAt = Date.now() - metadata.elapsedMs
  try {
    const client = getClient()
    await client.createRun({
      id: runId,
      name: `memory-${summary.triggerType}-extraction`,
      run_type: 'chain',
      project_name: process.env.LANGCHAIN_PROJECT || 'quasar',
      inputs: { sourceMessageCount: metadata.sourceMessageCount },
      start_time: startedAt,
      extra: { metadata, tags: ['memory', 'background', 'extraction', summary.triggerType] },
    })
    await client.updateRun(runId, {
      outputs: metadata,
      ...(summary.status === 'failed' || summary.status === 'outcome-update-failed'
        ? { error: `${metadata.failureStage || 'job'}:${metadata.errorType || 'UnknownError'}` }
        : {}),
      end_time: Date.now(),
      extra: { metadata, tags: ['memory', 'background', 'extraction', summary.triggerType, summary.status] },
    })
  } catch (error) {
    console.warn('[LANGSMITH_MEMORY_TRACE_FAILED]', error instanceof Error ? error.name : 'UnknownError')
  }
}

/**
 * Executes an LLM generation with LangSmith tracing enabled when configured.
 * Gracefully degrades to direct execution if tracing fails or is unconfigured.
 */
export async function traceChatGeneration<T>(
  name: string,
  executor: () => Promise<T> | T,
  metadata?: Record<string, unknown>
): Promise<T> {
  if (!isTracingEnabled) {
    return await executor()
  }

  const runId = crypto.randomUUID()
  let client: Client
  try {
    client = getClient()
  } catch {
    console.warn('[LANGSMITH_UNAVAILABLE] Continuing without tracing')
    return await executor()
  }
  const startTime = Date.now()

  try {
    await client.createRun({
      id: runId,
      name,
      run_type: 'llm',
      project_name: process.env.LANGCHAIN_PROJECT || 'quasar',
      inputs: metadata ? sanitizeTraceMetadata(metadata) : {},
      start_time: startTime,
      extra: {
        metadata: metadata ? sanitizeTraceMetadata(metadata) : {},
        tags: ['chat', 'nextjs-api'],
      },
    })
  } catch (err) {
    console.warn('[LANGSMITH_CREATE_RUN_ERROR]', err)
  }

  try {
    const result = await executor()
    try {
      await client.updateRun(runId, {
        outputs: { success: true, latencyMs: Date.now() - startTime },
        end_time: Date.now(),
      })
    } catch (err) {
      console.warn('[LANGSMITH_UPDATE_RUN_ERROR]', err)
    }
    return result
  } catch (err) {
    try {
      await client.updateRun(runId, {
        error: err instanceof Error ? err.message : String(err),
        end_time: Date.now(),
      })
    } catch (updateErr) {
      console.warn('[LANGSMITH_UPDATE_RUN_ERROR]', updateErr)
    }
    throw err
  }
}
