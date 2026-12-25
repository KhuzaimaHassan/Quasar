import { auth } from '@clerk/nextjs/server'
import { NextResponse, after } from 'next/server'
import { db } from '@/lib/db'
import { streamText, createUIMessageStreamResponse, toUIMessageStream, generateText } from 'ai'
import { google } from '@ai-sdk/google'
import { convertToModelMessages } from '@/lib/chat-utils'
import { retrieveContext, buildSystemPrompt, resolveCitations } from '@/lib/rag'
import { BACKGROUND_MODEL_ID, MODEL_CATALOG, resolveModelId } from '@/lib/models'
import { decrypt } from '@/lib/encryption'
import { chatRateLimiter } from '@/lib/rate-limit'
import { RateLimitUnavailableError } from '@/lib/rate-limit-store'
import { getGenerationErrorMessage } from '@/lib/generation-errors'
import { createReplyRecorder } from '@/lib/chat-completion'
import { beginRetryGeneration, claimMemoryExtractionForTurn, setGenerationCitations, settleChatGeneration } from '@/lib/chat-generation-store'
import { processMemoryExtractionJob } from '@/lib/memory-job'
import { getChatMemories } from '@/lib/memory-store'
import type { MemoryGateMetrics } from '@/lib/memory-relevance-gate'
import { chatMessagesSchema, canRetryMessage } from '@/lib/validations/chat'
import { isTracingEnabled, traceChatLatencyRequest } from '@/lib/langsmith'

export const maxDuration = 90

export async function POST(req: Request) {
  const requestId = crypto.randomUUID()
  let stage = 'authentication'
  const requestStartedAt = performance.now()
  const requestStartedAtWallClock = Date.now()
  const timings: Record<string, number | undefined> = {}
  let modelStartedAt: number | undefined
  let firstTextAt: number | undefined
  let streamStarted = false
  let traceScheduled = false
  let traceOutcome: 'completed' | 'incomplete' | 'failed' | 'rejected' | 'aborted' = 'failed'
  let traceFailureType: string | undefined
  let traceEligible = false
  let traceFinishReason: string | undefined
  let traceModelId: string | undefined
  let traceProvider: string | undefined
  let traceRagEnabled = false
  let traceRagDbConnectionMode: 'session_pooler' | 'transaction_pooler' | 'direct' | 'other' | undefined
  let traceAttachmentCategory: 'none' | 'image' | 'document' | 'mixed' | 'other' = 'none'
  let traceRequestMessageCount = 0
  let traceRetrievedChunkCount = 0
  let traceMemoryCount = 0
  let traceMemoryGate: Omit<MemoryGateMetrics, 'gateMs'> | undefined
  const recordDuration = (name: string, startedAt: number) => {
    timings[name] = Math.max(0, performance.now() - startedAt)
  }
  const recordChatTrace = (outcome = traceOutcome) => {
    if (!isTracingEnabled || !traceEligible || traceScheduled) return
    traceScheduled = true
    timings.totalServerMs = Math.max(0, performance.now() - requestStartedAt)
    if (firstTextAt !== undefined) {
      timings.serverTimeToFirstTextMs = firstTextAt - requestStartedAt
      if (modelStartedAt !== undefined) timings.modelTimeToFirstTextMs = firstTextAt - modelStartedAt
    }
    if (modelStartedAt !== undefined && timings.modelTotalMs === undefined) {
      timings.modelTotalMs = performance.now() - modelStartedAt
    }
    try {
      after(() => traceChatLatencyRequest(requestId, requestStartedAtWallClock, {
        outcome,
        failureStage: outcome === 'failed' || outcome === 'rejected' ? stage : undefined,
        errorType: traceFailureType,
        finishReason: traceFinishReason,
        modelId: traceModelId,
        provider: traceProvider,
        ragEnabled: traceRagEnabled,
        ragDbConnectionMode: traceRagDbConnectionMode,
        attachmentCategory: traceAttachmentCategory,
        requestMessageCount: traceRequestMessageCount,
        retrievedChunkCount: traceRetrievedChunkCount,
        memoryCount: traceMemoryCount,
        memoryGate: traceMemoryGate,
        timings,
      }))
    } catch (error) {
      console.warn('[CHAT_LATENCY_TRACE_SCHEDULE_FAILED]', error instanceof Error ? error.name : 'UnknownError')
    }
  }
  let recordFailure: ((message: string) => Promise<void>) | undefined
  try {
    let phaseStartedAt = performance.now()
    const { userId: clerkId } = await auth()
    recordDuration('authMs', phaseStartedAt)
    
    if (!clerkId) {
      traceOutcome = 'rejected'
      return new NextResponse('Unauthorized', { status: 401 })
    }
    traceEligible = true

    stage = 'request_quota'
    phaseStartedAt = performance.now()
    const { success } = await chatRateLimiter.limit(clerkId)
    recordDuration('rateLimitMs', phaseStartedAt)
    if (!success) {
      traceOutcome = 'rejected'
      return new NextResponse('Too Many Requests: You have exceeded the rate limit of 20 requests per minute.', { status: 429 })
    }

    stage = 'user_lookup'
    phaseStartedAt = performance.now()
    const user = await db.user.findUnique({ where: { clerkId } })
    recordDuration('userLookupMs', phaseStartedAt)
    if (!user) {
      traceOutcome = 'rejected'
      return new NextResponse('User not found', { status: 404 })
    }

    stage = 'request_validation'
    phaseStartedAt = performance.now()
    const json = await req.json().catch(() => null);
    if (json && typeof json === 'object' && 'attachments' in json && Array.isArray(json.attachments)) {
      const types: string[] = json.attachments.flatMap((attachment: unknown) => {
        if (!attachment || typeof attachment !== 'object' || !('mimeType' in attachment) || typeof attachment.mimeType !== 'string') return []
        return [attachment.mimeType.toLowerCase()]
      })
      const hasImage = types.some(type => type.startsWith('image/'))
      const hasDocument = types.some(type => ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(type))
      traceAttachmentCategory = hasImage && hasDocument ? 'mixed' : hasImage ? 'image' : hasDocument ? 'document' : types.length ? 'other' : 'none'
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      recordDuration('requestValidationMs', phaseStartedAt)
      traceOutcome = 'rejected'
      return NextResponse.json({ error: 'Invalid chat request.', requestId }, { status: 400 })
    }
    
    const validatedMessages = chatMessagesSchema.safeParse(json.messages)
    if (!validatedMessages.success) {
      recordDuration('requestValidationMs', phaseStartedAt)
      traceOutcome = 'rejected'
      return NextResponse.json({ error: 'Invalid chat messages.', requestId }, { status: 400 })
    }
    const messages = validatedMessages.data;
    traceRequestMessageCount = Math.min(messages.length, 30)
    const url = new URL(req.url);
    const fallbackMessage = messages[messages.length - 1];
    const conversationId = json.conversationId || json.data?.conversationId || url.searchParams.get('conversationId') || req.headers.get('x-conversation-id') || fallbackMessage?.conversationId;

    if (typeof conversationId !== 'string' || !conversationId) {
      recordDuration('requestValidationMs', phaseStartedAt)
      traceOutcome = 'rejected'
      return new NextResponse('A conversation and at least one message are required.', { status: 400 })
    }

    recordDuration('requestValidationMs', phaseStartedAt)
    stage = 'conversation_lookup'
    phaseStartedAt = performance.now()
    const conversation = await db.conversation.findUnique({
      where: { id: conversationId },
    })
    recordDuration('conversationLookupMs', phaseStartedAt)

    if (!conversation || conversation.userId !== user.id) {
      traceOutcome = 'rejected'
      return new NextResponse('Conversation not found', { status: 404 })
    }

    const modelId = resolveModelId(conversation.model)
    const catalogEntry = MODEL_CATALOG.find((model) => model.id === modelId)
    if (!catalogEntry) {
      traceOutcome = 'rejected'
      return new NextResponse('This conversation uses an unavailable model. Select a model from the menu.', { status: 400 })
    }
    traceModelId = catalogEntry.id
    traceProvider = catalogEntry.provider
    traceRagEnabled = Boolean(conversation.workspaceId)

    // Persist the new user message immediately BEFORE calling the model
    const lastMessage = messages[messages.length - 1]
    
    // Flatten its parts to a single string for storage
    let userMessageContent = ''
    if (typeof lastMessage.content === 'string') {
      userMessageContent = lastMessage.content
    } else if (Array.isArray(lastMessage.parts)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      userMessageContent = lastMessage.parts.map((p: any) => p.text || '').join('')
    }

    const attachments = Array.isArray(json.attachments) ? json.attachments : undefined

    stage = 'message_persistence'
    phaseStartedAt = performance.now()
    const retryMessageId = typeof json.retryMessageId === 'string' ? json.retryMessageId : undefined
    const retryMessage = retryMessageId ? await db.message.findFirst({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
    }) : null
    if (retryMessageId && !canRetryMessage(retryMessage, retryMessageId, userMessageContent)) {
      recordDuration('messagePersistenceMs', phaseStartedAt)
      traceOutcome = 'rejected'
      return new NextResponse('The message to retry was not found in this conversation.', { status: 400 })
    }

    const generation = { id: requestId, state: 'active', modelId }
    const persistedUserMessage = retryMessage ?? await db.message.create({
      data: {
        conversationId,
        role: 'user',
        content: userMessageContent,
        tokenCount: 0,
        metadata: { ...(attachments && attachments.length > 0 ? { attachments } : {}), generation },
      },
    })

    const generationIdentity = { userId: user.id, conversationId, generationId: requestId }
    if (retryMessage && !await beginRetryGeneration(user.id, conversationId, persistedUserMessage.id, generation)) {
      recordDuration('messagePersistenceMs', phaseStartedAt)
      traceOutcome = 'rejected'
      return new NextResponse('The previous response is still running or already saved. Reload the chat before retrying.', { status: 409 })
    }
    recordDuration('messagePersistenceMs', phaseStartedAt)
    const recordGenerationFailure = async (message: string) => {
      try {
        await settleChatGeneration(generationIdentity, { error: { message, requestId } })
      } catch {
        console.error('[GENERATION_ERROR_PERSISTENCE_FAILED]', { requestId })
      }
    }
    recordFailure = recordGenerationFailure

    // Retrieval and memory lookup are independent reads. Run them together so a
    // workspace RAG request does not make the user wait for these serially.
    stage = 'context_lookup'
    const retrievalStartedAt = performance.now()
    const memoryLookupStartedAt = performance.now()
    const retrievalPromise = (conversation.workspaceId
        ? retrieveContext(
          conversation.workspaceId,
          userMessageContent,
          (name, durationMs) => { timings[name] = durationMs },
          (mode) => { traceRagDbConnectionMode = mode },
        )
        : Promise.resolve([])).then((chunks) => {
      timings.retrievalMs = Math.max(0, performance.now() - retrievalStartedAt)
      return chunks
    })
    const memoryLookupPromise = getChatMemories(user.id, conversation.workspaceId, userMessageContent, undefined, (metrics) => {
      timings.memoryGateMs = metrics.gateMs
      traceMemoryGate = { mode: metrics.mode, baselineCount: metrics.baselineCount, gatedCount: metrics.gatedCount }
    }).then((memories) => {
        timings.memoryLookupMs = Math.max(0, performance.now() - memoryLookupStartedAt)
        return memories
      })
    const [chunks, topMemories] = await Promise.all([retrievalPromise, memoryLookupPromise])
    traceRetrievedChunkCount = chunks.length
    traceMemoryCount = topMemories.length

    stage = 'context_assembly'
    phaseStartedAt = performance.now()
    const systemPrompt = buildSystemPrompt(chunks, topMemories);
    
    // Resolve citations for display
    stage = 'citation_resolution'
    const citationStartedAt = performance.now()
    const citations = await resolveCitations(chunks);
    recordDuration('citationResolutionMs', citationStartedAt)
    const citationPersistenceStartedAt = performance.now()
    const citationsSaved = await setGenerationCitations(generationIdentity, citations.map(({ documentId, filename, url, similarity }) => ({ documentId, filename, url, similarity })))
    recordDuration('citationContextPersistenceMs', citationPersistenceStartedAt)
    if (!citationsSaved) {
      recordDuration('contextPreparationMs', phaseStartedAt)
      traceOutcome = 'rejected'
      return new NextResponse('This response has already been stopped.', { status: 409 })
    }

    stage = 'history_conversion'
    const historyStartedAt = performance.now()
    let modelMessages = await convertToModelMessages(messages);

    // Short-term history cap (Issue #95, Step 1)
    // We only keep the last 30 messages. For a portfolio project, this simple array slice 
    // is entirely sufficient and avoids the overhead of Redis or token-based compression (per ADR-006).
    // Keep the existing bounded history policy across all supported chat models.
    if (modelMessages.length > 30) {
      modelMessages = modelMessages.slice(-30);
    }
    traceRequestMessageCount = modelMessages.length
    recordDuration('historyConversionMs', historyStartedAt)
    recordDuration('contextPreparationMs', phaseStartedAt)
    
    stage = 'model_initialization'
    phaseStartedAt = performance.now()
    const { provider } = catalogEntry;
    let languageModel;

    if (catalogEntry.requiresKey) {
      // Look up user's API key
      const apiKeyRow = await db.apiKey.findUnique({
        where: {
          userId_provider: {
            userId: user.id,
            provider,
          },
        },
      });

      if (!apiKeyRow) {
        recordDuration('providerSetupMs', phaseStartedAt)
        traceOutcome = 'rejected'
        await recordGenerationFailure(`Add your ${provider} API key in Settings to use ${catalogEntry.label}.`)
        return new NextResponse(`Missing API key for provider: ${provider}. Please configure it in settings.`, { status: 400 });
      }

      try {
        const decryptedKey = decrypt(apiKeyRow.encryptedKey);
        
        if (provider === 'anthropic') {
          const { createAnthropic } = await import('@ai-sdk/anthropic');
          const anthropic = createAnthropic({ apiKey: decryptedKey });
          languageModel = anthropic(modelId);
        } else if (provider === 'openai') {
          const { createOpenAI } = await import('@ai-sdk/openai');
          const openai = createOpenAI({ apiKey: decryptedKey });
          languageModel = openai(modelId);
        } else if (provider === 'groq') {
          const { createOpenAI } = await import('@ai-sdk/openai');
          const groq = createOpenAI({
            apiKey: decryptedKey,
            baseURL: 'https://api.groq.com/openai/v1',
          });
          // Groq exposes the OpenAI-compatible Chat Completions endpoint.
          languageModel = groq.chat(modelId);
        } else if (provider === 'google') {
          const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
          const googleBYOK = createGoogleGenerativeAI({ apiKey: decryptedKey });
          languageModel = googleBYOK(modelId);
        } else {
          return new NextResponse(`Unsupported BYOK provider: ${provider}`, { status: 400 });
        }
      } catch (err) {
        recordDuration('providerSetupMs', phaseStartedAt)
        traceOutcome = 'rejected'
        await recordGenerationFailure(`Unable to use the ${provider} API key. Check its configuration in Settings.`)
        console.error(`[CHAT_ERROR] Failed to initialize BYOK model provider=${provider} model=${modelId}`, err instanceof Error ? err.message : String(err));
        return new NextResponse(`Failed to initialize ${provider} model. Your API key might be invalid.`, { status: 400 });
      }
    } else {
      if (provider === 'google') {
        languageModel = google(modelId);
      } else {
        recordDuration('providerSetupMs', phaseStartedAt)
        traceOutcome = 'rejected'
        return new NextResponse(`Unsupported default provider: ${provider}`, { status: 400 });
      }
    }
    recordDuration('providerSetupMs', phaseStartedAt)

    stage = 'generation'
    // Give slower free-tier responses more room while staying inside this
    // route's Vercel maxDuration.
    const generationTimeout = AbortSignal.timeout(75_000)
    const recorder = createReplyRecorder({
      modelLabel: catalogEntry.label,
      timedOut: () => generationTimeout.aborted,
      recordFailure: recordGenerationFailure,
      async saveReply({ text, tokenCount, tokenUsageAvailable, completion }) {
        const assistantPersistenceStartedAt = performance.now()
        const outcome = await settleChatGeneration(generationIdentity, { reply: { text, tokenCount, tokenUsageAvailable, completion } })
        recordDuration('assistantPersistenceMs', assistantPersistenceStartedAt)
        if (outcome !== 'saved') return

        // Trigger on every fifth persisted user turn, once per turn. Client history
        // length is untrusted and can differ from the server's saved conversation.
        if (completion.status === 'complete') {
          let memoryLeaseId: string | false = false
          const memoryClaimStartedAt = performance.now()
          try {
            memoryLeaseId = await claimMemoryExtractionForTurn(user.id, conversationId, persistedUserMessage.id)
          } catch (err) {
            console.error('[MEMORY_TRIGGER_ERROR]', { type: err instanceof Error ? err.name : 'UnknownError' })
          } finally {
            recordDuration('memoryTriggerClaimMs', memoryClaimStartedAt)
          }

          if (memoryLeaseId) after(() => processMemoryExtractionJob({
            userId: user.id,
            conversationId,
            messageId: persistedUserMessage.id,
            leaseId: memoryLeaseId,
            triggerType: 'chat',
          }).catch((err) => {
            console.error('[MEMORY_JOB_FATAL]', { type: err instanceof Error ? err.name : 'UnknownError' })
          }))
        }

        // Conversation auto-naming
        if (conversation.title === 'New conversation') {
          after(() =>
            generateText({
              model: google(BACKGROUND_MODEL_ID),
              maxOutputTokens: 64,
              maxRetries: 0,
              abortSignal: AbortSignal.timeout(10_000),
              system:
                "Generate an extremely concise title (3-6 words) for this conversation based on the user's first message. Reply ONLY with the raw title text.",
              prompt: userMessageContent,
            })
              .then(async ({ text }) => {
                try {
                  await db.conversation.update({
                    where: { id: conversationId },
                    data: { title: text.trim().replace(/^["']|["']$/g, '') },
                  })
                } catch (err) {
                  console.error('[AUTO_NAMING_DB_ERROR]', err)
                }
              })
              .catch((err) => {
                console.error('[AUTO_NAMING_FATAL_ERROR]', err)
              })
          )
        }
      },
    })
    modelStartedAt = performance.now()
    const result = streamText({
      model: languageModel,
      system: systemPrompt,
      messages: modelMessages,
      maxRetries: 0,
      abortSignal: AbortSignal.any([req.signal, generationTimeout]),
      providerOptions: provider === 'google' ? {
        google: { thinkingConfig: { thinkingLevel: 'low' } },
      } : undefined,
      ...recorder,
      onChunk(event) {
        recorder.onChunk(event)
        if (event.chunk.type === 'text-delta' && firstTextAt === undefined) {
          firstTextAt = performance.now()
        }
      },
      async onFinish(event) {
        traceFinishReason = event.finishReason
        traceOutcome = event.finishReason === 'stop' ? 'completed' : 'incomplete'
        if (modelStartedAt !== undefined) timings.modelTotalMs = performance.now() - modelStartedAt
        const persistStartedAt = performance.now()
        try {
          await recorder.onFinish(event)
        } catch (error) {
          traceOutcome = 'failed'
          traceFailureType = error instanceof Error ? error.name : 'UnknownError'
          throw error
        } finally {
          recordDuration('responsePersistenceMs', persistStartedAt)
          recordChatTrace()
        }
      },
      async onError(event) {
        traceOutcome = 'failed'
        traceFailureType = event.error instanceof Error ? event.error.name : 'UnknownError'
        if (modelStartedAt !== undefined) timings.modelTotalMs = performance.now() - modelStartedAt
        const persistStartedAt = performance.now()
        try {
          await recorder.onError(event)
        } finally {
          recordDuration('responsePersistenceMs', persistStartedAt)
          recordChatTrace()
        }
      },
      async onAbort() {
        traceOutcome = 'aborted'
        traceFinishReason = generationTimeout.aborted ? 'timeout' : 'aborted'
        if (modelStartedAt !== undefined) timings.modelTotalMs = performance.now() - modelStartedAt
        const persistStartedAt = performance.now()
        try {
          await recorder.onAbort()
        } finally {
          recordDuration('responsePersistenceMs', persistStartedAt)
          recordChatTrace()
        }
      },
    })
    recordDuration('streamConstructionMs', modelStartedAt)
    const response = createUIMessageStreamResponse({
      headers: { 'X-Generation-Id': requestId },
      stream: toUIMessageStream({ 
        stream: result.stream,
        onError: (err) => {
          console.error('[STREAM_GENERATION_ERROR]', { requestId, type: err instanceof Error ? err.name : 'UnknownError' })
          return `${getGenerationErrorMessage(err, catalogEntry.label)} Reference: ${requestId}`
        }
      })
    })
    streamStarted = true
    return response
    
  } catch (error) {
    traceOutcome = 'failed'
    traceFailureType = error instanceof Error ? error.name : 'UnknownError'
    console.error('[CHAT_ERROR]', { requestId, stage, type: error instanceof Error ? error.name : 'UnknownError' })
    const persistenceStartedAt = performance.now()
    await recordFailure?.('The chat request could not complete. Please try again later.')
    if (recordFailure) recordDuration('responsePersistenceMs', persistenceStartedAt)
    if (error instanceof RateLimitUnavailableError) {
      return NextResponse.json({ error: error.message, requestId }, { status: 503 })
    }
    return NextResponse.json(
      { error: 'Unable to process the chat request. Please try again shortly.', requestId },
      { status: 500 }
    )
  } finally {
    if (!streamStarted) recordChatTrace(traceOutcome)
  }
}
