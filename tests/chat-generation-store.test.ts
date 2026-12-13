import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { beginRetryGeneration, claimManualMemoryExtractionRetry, claimMemoryExtractionForTurn, claimStaleMemoryExtractionJobs, failExhaustedMemoryExtractionJobs, listMemoryExtractionJobs, recordMemoryExtractionOutcome, setGenerationCitations, settleChatGeneration, stopChatGeneration } from '@/lib/chat-generation-store'
import { stopChatSchema } from '@/lib/validations/chat-stop'
import { classifyCompletion } from '@/lib/chat-completion'

test('stop payload is bounded and cannot supply ownership, model, usage or terminal state', () => {
  const input = { generationId: randomUUID(), text: 'Visible partial text' }
  assert.equal(stopChatSchema.safeParse(input).success, true)
  assert.equal(stopChatSchema.safeParse({ ...input, text: '' }).success, true)
  for (const extra of [{ userId: 'other' }, { modelId: 'other' }, { tokenCount: 100 }, { state: 'active' }]) {
    assert.equal(stopChatSchema.safeParse({ ...input, ...extra }).success, false)
  }
  assert.equal(stopChatSchema.safeParse({ ...input, generationId: '../other' }).success, false)
  assert.equal(stopChatSchema.safeParse({ ...input, text: 'a'.repeat(100_001) }).success, false)
})

function testDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL
  if (!process.env.TEST_DATABASE_HOST) return
  const url = new URL(`postgresql://${process.env.TEST_DATABASE_HOST}:5432`)
  url.username = process.env.TEST_DATABASE_USER ?? ''
  url.password = process.env.TEST_DATABASE_PASSWORD ?? ''
  url.pathname = `/${process.env.TEST_DATABASE_NAME ?? ''}`
  return url.toString()
}
const databaseUrl = testDatabaseUrl()

test('PostgreSQL settles stop and late model callbacks once under ownership and row locks', { skip: !databaseUrl }, async t => {
  assert.ok(databaseUrl)
  assert.ok(['localhost', '127.0.0.1', 'postgres'].includes(new URL(databaseUrl).hostname), 'Use an isolated test database')
  const first = new PrismaClient({ datasourceUrl: databaseUrl })
  const second = new PrismaClient({ datasourceUrl: databaseUrl })
  const run = randomUUID()
  const owner = await first.user.create({ data: { clerkId: `chat-qa-${run}`, email: `${run}@example.invalid` } })
  const foreign = await first.user.create({ data: { clerkId: `chat-other-${run}`, email: `other-${run}@example.invalid` } })
  const reply = { text: 'Complete answer', tokenCount: 33, tokenUsageAvailable: true, completion: classifyCompletion('stop') }
  const start = async () => {
    const conversation = await first.conversation.create({ data: { userId: owner.id, model: 'gemini-4-hydrogen' } })
    const generationId = randomUUID()
    const parent = await first.message.create({ data: { conversationId: conversation.id, role: 'user', content: 'Synthetic QA',
      metadata: { attachments: [], generation: { id: generationId, state: 'active', modelId: conversation.model } },
    } })
    return { identity: { userId: owner.id, conversationId: conversation.id, generationId }, parent }
  }
  const answers = (id: string) => first.message.findMany({ where: { conversationId: id, role: 'assistant' } })
  try {
    await t.test('memory extraction is claimed once on each fifth persisted user turn', async () => {
      const conversation = await first.conversation.create({ data: { userId: owner.id, model: 'gemini-4-hydrogen' } })
      const turnIds: string[] = []
      const baseTime = Date.now()
      for (let index = 1; index <= 4; index++) {
        const message = await first.message.create({ data: {
          conversationId: conversation.id, role: 'user', content: `Turn ${index}`,
          createdAt: new Date(baseTime + index * 1_000),
        } })
        turnIds.push(message.id)
      }
      assert.equal(await claimMemoryExtractionForTurn(owner.id, conversation.id, turnIds[3], first), false)

      const fifth = await first.message.create({ data: {
        conversationId: conversation.id, role: 'user', content: 'Turn 5',
        createdAt: new Date(baseTime + 5_000),
      } })
      const concurrentClaims = await Promise.all([
        claimMemoryExtractionForTurn(owner.id, conversation.id, fifth.id, first),
        claimMemoryExtractionForTurn(owner.id, conversation.id, fifth.id, second),
      ])
      assert.equal(concurrentClaims.filter(Boolean).length, 1)
      const fifthLeaseId = concurrentClaims.find(Boolean) as string
      assert.equal(await claimMemoryExtractionForTurn(owner.id, conversation.id, fifth.id, first), false)
      assert.equal(await recordMemoryExtractionOutcome(owner.id, conversation.id, fifth.id, fifthLeaseId, { status: 'completed', attempts: 3 }, first), true)
      assert.equal(await recordMemoryExtractionOutcome(owner.id, conversation.id, fifth.id, fifthLeaseId, { status: 'failed', attempts: 4, errorType: 'TimeoutError' }, second), false)
      const completedMetadata = await first.message.findUniqueOrThrow({ where: { id: fifth.id } })
      const completedTrigger = (completedMetadata.metadata as { memoryExtractionTrigger: { status: string; attempts: number; completedAt: string } }).memoryExtractionTrigger
      assert.equal(completedTrigger.status, 'completed')
      assert.equal(completedTrigger.attempts, 3)
      assert.ok(completedTrigger.completedAt)
      const emptySuccess = await first.message.create({ data: {
        conversationId: conversation.id,
        role: 'user',
        content: 'Empty extraction is still completed',
        metadata: { memoryExtractionTrigger: { turnNumber: 10, status: 'processing', leaseId: 'empty-lease' } },
      } })
      assert.equal(await recordMemoryExtractionOutcome(owner.id, conversation.id, emptySuccess.id, 'empty-lease', {
        status: 'completed', attempts: 1,
      }, first), true)

      const sixth = await first.message.create({ data: {
        conversationId: conversation.id, role: 'user', content: 'Turn 6',
        createdAt: new Date(baseTime + 6_000),
      } })
      assert.equal(await claimMemoryExtractionForTurn(owner.id, conversation.id, sixth.id, first), false)

      const foreignConversation = await first.conversation.create({ data: { userId: foreign.id, model: 'gemini-4-hydrogen' } })
      const foreignMessage = await first.message.create({ data: {
        conversationId: foreignConversation.id, role: 'user', content: 'Foreign message',
      } })
      assert.equal(await claimMemoryExtractionForTurn(owner.id, foreignConversation.id, foreignMessage.id, first), false)

      const failedConversation = await first.conversation.create({ data: { userId: owner.id, model: 'gemini-4-hydrogen' } })
      const failedTurnIds: string[] = []
      for (let index = 1; index <= 5; index++) {
        const message = await first.message.create({ data: {
          conversationId: failedConversation.id, role: 'user', content: `Failed extraction turn ${index}`,
          createdAt: new Date(baseTime + 10_000 + index * 1_000),
        } })
        failedTurnIds.push(message.id)
      }
      const failedTriggerId = failedTurnIds[4]
      const initialLeaseId = await claimMemoryExtractionForTurn(owner.id, failedConversation.id, failedTriggerId, first)
      assert.ok(initialLeaseId)
      assert.equal(await recordMemoryExtractionOutcome(owner.id, failedConversation.id, failedTriggerId, initialLeaseId, {
        status: 'failed', attempts: 3, errorType: 'TimeoutError',
      }, first), true)
      const failedMetadata = await first.message.findUniqueOrThrow({ where: { id: failedTriggerId } })
      const failedTrigger = (failedMetadata.metadata as { memoryExtractionTrigger: { status: string; attempts: number; errorType: string; failedAt: string } }).memoryExtractionTrigger
      assert.equal(failedTrigger.status, 'failed')
      assert.equal(failedTrigger.attempts, 3)
      assert.equal(failedTrigger.errorType, 'TimeoutError')
      assert.ok(failedTrigger.failedAt)

      const safeJobs = await listMemoryExtractionJobs(owner.id, 50, first)
      const listedFailure = safeJobs.find(job => job.messageId === failedTriggerId)
      assert.equal(listedFailure?.status, 'failed')
      assert.equal('content' in (listedFailure ?? {}), false)
      assert.equal((await listMemoryExtractionJobs(foreign.id, 50, first)).some(job => job.messageId === failedTriggerId), false)
      assert.equal(await claimManualMemoryExtractionRetry(foreign.id, failedTriggerId, second), null)
      const manualClaims = await Promise.all([
        claimManualMemoryExtractionRetry(owner.id, failedTriggerId, first),
        claimManualMemoryExtractionRetry(owner.id, failedTriggerId, second),
      ])
      assert.equal(manualClaims.filter(Boolean).length, 1)
      const manualJob = manualClaims.find(Boolean)!
      assert.equal(await recordMemoryExtractionOutcome(owner.id, failedConversation.id, failedTriggerId, manualJob.leaseId, {
        status: 'completed', attempts: 2,
      }, first), true)
      assert.equal(await claimManualMemoryExtractionRetry(owner.id, failedTriggerId, first), null)

      const recoveryConversation = await first.conversation.create({ data: { userId: owner.id, model: 'gemini-4-hydrogen' } })
      const recoveryMessage = await first.message.create({ data: {
        conversationId: recoveryConversation.id,
        role: 'user',
        content: 'Durable recovery synthetic message',
        metadata: { memoryExtractionTrigger: {
          turnNumber: 5, status: 'processing', attempts: 0, recoveryAttempts: 0,
          leaseId: 'expired-lease', startedAt: new Date(Date.now() - 60_000).toISOString(),
        } },
      } })
      const recoveryClaims = await Promise.all([
        claimStaleMemoryExtractionJobs({ olderThan: new Date(Date.now() - 30_000), limit: 10 }, first),
        claimStaleMemoryExtractionJobs({ olderThan: new Date(Date.now() - 30_000), limit: 10 }, second),
      ])
      const claimedJobs = recoveryClaims.flat().filter(job => job.messageId === recoveryMessage.id)
      assert.equal(claimedJobs.length, 1)
      assert.notEqual(claimedJobs[0].leaseId, 'expired-lease')
      assert.equal(await recordMemoryExtractionOutcome(owner.id, recoveryConversation.id, recoveryMessage.id, 'expired-lease', {
        status: 'completed', attempts: 1,
      }, first), false)
      assert.equal(await recordMemoryExtractionOutcome(owner.id, recoveryConversation.id, recoveryMessage.id, claimedJobs[0].leaseId, {
        status: 'completed', attempts: 1,
      }, second), true)

      const exhaustedConversation = await first.conversation.create({ data: { userId: owner.id, model: 'gemini-4-hydrogen' } })
      const exhaustedMessage = await first.message.create({ data: {
        conversationId: exhaustedConversation.id,
        role: 'user',
        content: 'Exhausted synthetic message',
        metadata: { memoryExtractionTrigger: {
          turnNumber: 5, status: 'processing', recoveryAttempts: 5,
          startedAt: new Date(Date.now() - 60_000).toISOString(), leaseId: 'exhausted-lease',
        } },
      } })
      assert.equal(Number(await failExhaustedMemoryExtractionJobs(new Date(Date.now() - 30_000), 5, first)), 1)
      const exhaustedMetadata = await first.message.findUniqueOrThrow({ where: { id: exhaustedMessage.id } })
      assert.equal((exhaustedMetadata.metadata as { memoryExtractionTrigger: { status: string; errorType: string } }).memoryExtractionTrigger.status, 'failed')
      assert.equal((exhaustedMetadata.metadata as { memoryExtractionTrigger: { status: string; errorType: string } }).memoryExtractionTrigger.errorType, 'RecoveryAttemptsExhausted')
    })

    await t.test('a completed answer wins before Stop and is not overwritten', async () => {
      const { identity } = await start()
      assert.equal(await settleChatGeneration(identity, { reply }, first), 'saved')
      assert.equal(await stopChatGeneration(identity, 'Older visible partial', second), 'settled')
      assert.equal((await answers(identity.conversationId))[0].content, reply.text)
      assert.equal((await first.conversation.findUniqueOrThrow({ where: { id: identity.conversationId } })).totalTokens, 33)
    })
    await t.test('stopped text and citations survive repeated Stop and late complete callbacks', async () => {
      const { identity, parent } = await start()
      const citations = [{ documentId: 'qa-doc', filename: 'QA.pdf', url: '/api/documents/qa-doc/download', similarity: 0.9 }]
      assert.equal(await setGenerationCitations(identity, citations, first), true)
      assert.equal(await stopChatGeneration(identity, 'Kept partial', first), 'saved')
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) => index % 2
        ? settleChatGeneration(identity, { reply }, second) : stopChatGeneration(identity, 'Duplicate stop', first)))
      assert.ok(results.every(result => result === 'settled'))
      const rows = await answers(identity.conversationId)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].content, 'Kept partial')
      const metadata = rows[0].metadata as { completion: { finishReason: string }; citations: unknown; tokenUsageAvailable: boolean }
      assert.equal(metadata.completion.finishReason, 'aborted')
      assert.equal(metadata.tokenUsageAvailable, false)
      assert.deepEqual(metadata.citations, citations)
      assert.equal(await setGenerationCitations(identity, [], second), false)
      assert.equal((await first.conversation.findUniqueOrThrow({ where: { id: identity.conversationId } })).totalTokens, 0)
      assert.equal((await first.message.findUniqueOrThrow({ where: { id: parent.id } })).role, 'user')
    })
    await t.test('concurrent Stop and model completion create one answer and one token increment', async () => {
      const { identity } = await start()
      const results = await Promise.all(Array.from({ length: 12 }, (_, index) => index % 2
        ? settleChatGeneration(identity, { reply }, first) : stopChatGeneration(identity, 'Race partial', second)))
      assert.equal(results.filter(result => result === 'saved').length, 1)
      const rows = await answers(identity.conversationId)
      assert.equal(rows.length, 1)
      assert.equal((await first.conversation.findUniqueOrThrow({ where: { id: identity.conversationId } })).totalTokens, rows[0].tokenCount)
    })
    await t.test('foreign users, conversations and unknown generation IDs cannot finalize a reply', async () => {
      const { identity } = await start()
      for (const wrong of [{ ...identity, userId: foreign.id }, { ...identity, conversationId: randomUUID() }, { ...identity, generationId: randomUUID() }]) {
        assert.equal(await stopChatGeneration(wrong, 'Forbidden', second), 'missing')
        assert.equal(await settleChatGeneration(wrong, { reply }, second), 'missing')
      }
      assert.equal((await answers(identity.conversationId)).length, 0)
    })
    await t.test('empty stop is retryable; active and completed turns cannot be regenerated concurrently', async () => {
      const { identity, parent } = await start()
      const next = { id: randomUUID(), state: 'active', modelId: 'gemini-4-hydrogen' }
      assert.equal(await beginRetryGeneration(owner.id, identity.conversationId, parent.id, next, second), false)
      assert.equal(await stopChatGeneration(identity, '', first), 'saved')
      assert.equal((await answers(identity.conversationId)).length, 0)
      assert.equal(await beginRetryGeneration(foreign.id, identity.conversationId, parent.id, next, second), false)
      assert.equal(await beginRetryGeneration(owner.id, identity.conversationId, parent.id, next, second), true)
      assert.equal(await settleChatGeneration(identity, { reply }, first), 'missing')
      assert.equal(await settleChatGeneration({ ...identity, generationId: next.id }, { reply }, second), 'saved')
      assert.equal(await beginRetryGeneration(owner.id, identity.conversationId, parent.id, { ...next, id: randomUUID() }, first), false)
      assert.equal((await answers(identity.conversationId)).length, 1)
    })
    await t.test('failed token update rolls back the assistant insert and generation settlement', async () => {
      const { identity } = await start()
      await first.conversation.update({ where: { id: identity.conversationId }, data: { totalTokens: 2_147_483_647 } })
      await assert.rejects(settleChatGeneration(identity, { reply }, second))
      assert.equal((await answers(identity.conversationId)).length, 0)
      await first.conversation.update({ where: { id: identity.conversationId }, data: { totalTokens: 0 } })
      assert.equal(await stopChatGeneration(identity, 'Still recoverable', first), 'saved')
    })
  } finally {
    await first.user.deleteMany({ where: { id: { in: [owner.id, foreign.id] } } })
    await Promise.all([first.$disconnect(), second.$disconnect()])
  }
})
