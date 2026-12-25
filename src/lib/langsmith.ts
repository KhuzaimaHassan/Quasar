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

export type ChatLatencySummary = {
  outcome: 'completed' | 'incomplete' | 'failed' | 'rejected' | 'aborted'
  failureStage?: string
  errorType?: string
  finishReason?: string
  modelId?: string
  provider?: string
  ragEnabled: boolean
  ragDbConnectionMode?: 'session_pooler' | 'transaction_pooler' | 'direct' | 'other'
  attachmentCategory: 'none' | 'image' | 'document' | 'mixed' | 'other'
  requestMessageCount: number
  retrievedChunkCount: number
  memoryCount: number
  memoryGate?: { mode: 'off' | 'shadow' | 'on'; baselineCount: number; gatedCount: number }
  timings: Record<string, number | undefined>
}

const safeMetric = (value: number | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(180_000, Math.round(value))) : undefined

const safeLabel = (value: string | undefined, fallback = 'unknown') =>
  value && /^[A-Za-z0-9._-]{1,64}$/.test(value) ? value : fallback

export function buildChatLatencyMetadata(summary: ChatLatencySummary) {
  const timings = Object.fromEntries(
    Object.entries(summary.timings).flatMap(([key, value]) => {
        const safeValue = key === 'memoryGateMs' && typeof value === 'number' && Number.isFinite(value)
          ? Math.round(Math.max(0, Math.min(180_000, value)) * 1000) / 1000
          : safeMetric(value)
      return safeValue === undefined || !/^[a-zA-Z][a-zA-Z0-9]{0,47}Ms$/.test(key) ? [] : [[key, safeValue]]
    }),
  )
  return {
    component: 'chat',
    operation: 'request_latency',
    outcome: summary.outcome,
    ...(summary.failureStage ? { failureStage: safeLabel(summary.failureStage) } : {}),
    ...(summary.errorType ? { errorType: safeLabel(summary.errorType, 'UnknownError') } : {}),
    ...(summary.finishReason ? { finishReason: safeLabel(summary.finishReason) } : {}),
    ...(summary.modelId ? { modelId: safeLabel(summary.modelId) } : {}),
    ...(summary.provider ? { provider: safeLabel(summary.provider) } : {}),
    ragEnabled: summary.ragEnabled,
    ...(summary.ragDbConnectionMode ? { ragDbConnectionMode: summary.ragDbConnectionMode } : {}),
    attachmentCategory: summary.attachmentCategory,
    requestMessageCount: Math.max(0, Math.min(30, Math.floor(summary.requestMessageCount))),
    retrievedChunkCount: Math.max(0, Math.min(100, Math.floor(summary.retrievedChunkCount))),
    memoryCount: Math.max(0, Math.min(10, Math.floor(summary.memoryCount))),
    ...(summary.memoryGate ? {
      memoryGateMode: summary.memoryGate.mode,
      memoryGateBaselineCount: Math.max(0, Math.min(10, Math.floor(summary.memoryGate.baselineCount))),
      memoryGateSelectedCount: Math.max(0, Math.min(10, Math.floor(summary.memoryGate.gatedCount))),
    } : {}),
    ...timings,
  }
}

/** Full server request trace. Inputs and outputs contain only bounded metadata, never prompts or generated text. */
export async function traceChatLatencyRequest(runId: string, startedAt: number, summary: ChatLatencySummary): Promise<void> {
  if (!isTracingEnabled) return
  const metadata = buildChatLatencyMetadata(summary)
  const elapsedMs = safeMetric(summary.timings.totalServerMs) ?? 0
  try {
    const client = getClient()
    await client.createRun({
      id: runId,
      name: 'chat-request-latency',
      run_type: 'chain',
      project_name: process.env.LANGCHAIN_PROJECT || 'quasar',
      inputs: {},
      start_time: startedAt,
      extra: { metadata, tags: ['chat', 'latency', 'server', summary.outcome] },
    })
    await client.updateRun(runId, {
      outputs: metadata,
      ...(summary.outcome === 'failed' ? { error: `${metadata.failureStage || 'request'}:${metadata.errorType || 'UnknownError'}` } : {}),
      end_time: startedAt + elapsedMs,
      extra: { metadata, tags: ['chat', 'latency', 'server', summary.outcome] },
    })
  } catch (error) {
    console.warn('[LANGSMITH_CHAT_TRACE_FAILED]', error instanceof Error ? error.name : 'UnknownError')
  }
}

/** Client timing event is a child of the server request trace and contains only bounded durations. */
export async function traceChatClientLatency(
  parentRunId: string,
  summary: { sendToResponseHeadersMs: number; sendToFirstVisibleTextMs: number | null; sendToResponseEndMs: number; outcome: 'stream_ended' | 'error' | 'empty'; modelId?: string; ragEnabled: boolean },
): Promise<void> {
  if (!isTracingEnabled) return
  const metadata = {
    component: 'chat',
    operation: 'client_experience',
    outcome: summary.outcome,
    sendToResponseHeadersMs: safeMetric(summary.sendToResponseHeadersMs),
    ...(summary.sendToFirstVisibleTextMs === null ? {} : { sendToFirstVisibleTextMs: safeMetric(summary.sendToFirstVisibleTextMs) }),
    sendToResponseEndMs: safeMetric(summary.sendToResponseEndMs),
    ...(summary.modelId ? { modelId: safeLabel(summary.modelId) } : {}),
    ragEnabled: summary.ragEnabled,
  }
  const runId = crypto.randomUUID()
  const startTime = Date.now() - (safeMetric(summary.sendToResponseEndMs) ?? 0)
  try {
    const client = getClient()
    await client.createRun({
      id: runId,
      name: 'chat-client-experience',
      run_type: 'chain',
      project_name: process.env.LANGCHAIN_PROJECT || 'quasar',
      parent_run_id: parentRunId,
      inputs: {},
      start_time: startTime,
      extra: { metadata, tags: ['chat', 'latency', 'client', summary.outcome] },
    })
    await client.updateRun(runId, { outputs: metadata, end_time: Date.now(), extra: { metadata, tags: ['chat', 'latency', 'client', summary.outcome] } })
  } catch (error) {
    console.warn('[LANGSMITH_CHAT_CLIENT_TRACE_FAILED]', error instanceof Error ? error.name : 'UnknownError')
  }
}
