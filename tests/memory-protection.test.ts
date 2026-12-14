import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { saveExtractedMemory, saveManualMemory, updateManualMemory } from '@/lib/memory-store';
import { buildSafeMemoryExtractionInput, verifyMemoryEvidence } from '@/lib/memory-extraction';
import { isCredentialLikeMemory, redactCredentialLikeText } from '@/lib/memory-secret-filter';
import { retryMemoryOperation } from '@/lib/memory-retry';
import { getOwnedMemorySource } from '@/lib/memory-source';
import { buildMemoryTraceMetadata } from '@/lib/langsmith';
import { createMemorySchema, extractedMemorySchema, updateMemorySchema } from '@/lib/validations/memory';

const sourceMessageId = randomUUID();
const fact = { scope: 'preference' as const, key: 'language', value: 'TypeScript', confidence: 0.9, sourceMessageId, evidenceQuote: 'I prefer TypeScript' };

test('memory requests cannot opt out of protection or forge extraction metadata', () => {
  const manual = { scope: fact.scope, key: fact.key, value: fact.value };
  assert.equal(createMemorySchema.safeParse(manual).success, true);
  assert.equal(updateMemorySchema.safeParse({ value: 'Python' }).success, true);
  for (const extra of [{ isUserManaged: false }, { confidence: 0.2 }, { userId: 'another-user' }]) {
    assert.equal(createMemorySchema.safeParse({ ...manual, ...extra }).success, false);
    assert.equal(updateMemorySchema.safeParse({ value: 'Python', ...extra }).success, false);
  }
});

test('invalid or low-confidence extracted memories never reach persistence', async () => {
  assert.equal(extractedMemorySchema.safeParse(fact).success, true);
  for (const input of [
    { ...fact, key: '' }, { ...fact, value: '' }, { ...fact, scope: 'unknown' },
    { ...fact, confidence: 0.6 }, { ...fact, confidence: 1.1 },
    { ...fact, confidence: NaN }, { ...fact, isUserManaged: false },
    { ...fact, sourceMessageId: 'foreign-id' }, { ...fact, evidenceQuote: '' },
  ]) {
    let calls = 0;
    const database = { $queryRaw: async () => [{ content: fact.evidenceQuote }], $executeRaw: () => { calls += 1; throw new Error('Unexpected database write'); } } as unknown as Parameters<typeof saveExtractedMemory>[2];
    await assert.rejects(saveExtractedMemory('owner', input as typeof fact, database), { name: 'ZodError' });
    assert.equal(calls, 0);
  }
});

test('credential-like text is redacted before extraction while ordinary discussion remains', () => {
  const secret = 'gsk_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const text = `My preferred language is TypeScript. GROQ_API_KEY=${secret}. I write docs about API keys.`;
  const redacted = redactCredentialLikeText(text);
  assert.match(redacted, /preferred language is TypeScript/);
  assert.match(redacted, /GROQ_API_KEY \[REDACTED CREDENTIAL\]/);
  assert.match(redacted, /docs about API keys/);
  assert.doesNotMatch(redacted, new RegExp(secret));
  assert.equal(isCredentialLikeMemory('preferred_language', 'TypeScript'), false);
  assert.equal(isCredentialLikeMemory('preferred_language', 'I write docs about API keys.'), false);

  const safeInput = buildSafeMemoryExtractionInput([
    { id: randomUUID(), role: 'user', content: text },
    { id: randomUUID(), role: 'assistant', content: `A quoted secret: ${secret}` },
  ]);
  assert.match(safeInput, /preferred language is TypeScript/);
  assert.doesNotMatch(safeInput, new RegExp(secret));
  assert.doesNotMatch(safeInput, /A quoted secret/);
  assert.match(safeInput, /source_message_id=/);
});

test('memory evidence only accepts exact quotes from eligible persisted user messages', () => {
  const userId = randomUUID();
  const assistantId = randomUUID();
  const messages = [
    { id: userId, role: 'user', content: 'I prefer TypeScript for new projects.' },
    { id: assistantId, role: 'assistant', content: 'The user prefers Python.' },
  ];
  const candidates = [
    { ...fact, sourceMessageId: userId, evidenceQuote: 'I prefer TypeScript' },
    { ...fact, sourceMessageId: assistantId, evidenceQuote: 'The user prefers Python' },
    { ...fact, sourceMessageId: randomUUID(), evidenceQuote: 'I prefer TypeScript' },
    { ...fact, sourceMessageId: userId, evidenceQuote: 'I prefer Python' },
  ];
  assert.deepEqual(verifyMemoryEvidence(candidates, messages), [candidates[0]]);
});

test('credential-like extracted memories never reach persistence', async () => {
  for (const input of [
    { ...fact, key: 'api_key', value: 'a user credential' },
    { ...fact, key: 'provider_token', value: 'the token is private' },
    { ...fact, value: 'gsk_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' },
  ]) {
    let calls = 0;
    const database = { $queryRaw: async () => [{ content: fact.evidenceQuote }], $executeRaw: () => { calls += 1; return Promise.resolve(1); } } as unknown as Parameters<typeof saveExtractedMemory>[2];
    assert.equal(await saveExtractedMemory('owner', input, database), 0);
    assert.equal(calls, 0);
  }

  let calls = 0;
  const database = { $queryRaw: async () => [{ content: fact.evidenceQuote }], $executeRaw: () => { calls += 1; return Promise.resolve(1); } } as unknown as Parameters<typeof saveExtractedMemory>[2];
  assert.equal(await saveExtractedMemory('owner', fact, database), 1);
  assert.equal(calls, 1);
});

test('storage rejects mismatched evidence before writing', async () => {
  let writes = 0;
  const database = {
    $queryRaw: async () => [{ content: 'A different persisted statement' }],
    $executeRaw: () => { writes += 1; return Promise.resolve(1); },
  } as unknown as Parameters<typeof saveExtractedMemory>[2];
  assert.equal(await saveExtractedMemory('owner', fact, database), 0);
  assert.equal(writes, 0);
});

test('memory operations retry transient failures with bounded backoff and safe results', async () => {
  let calls = 0;
  const delays: number[] = [];
  const recovered = await retryMemoryOperation(async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('private request content');
    return [];
  }, { wait: async milliseconds => { delays.push(milliseconds); } });
  assert.deepEqual(recovered, { ok: true, value: [], attempts: 3 });
  assert.deepEqual(delays, [200, 400]);

  calls = 0;
  const badRequest = Object.assign(new Error('private provider detail'), { statusCode: 400 });
  const notRetried = await retryMemoryOperation(async () => {
    calls += 1;
    throw badRequest;
  }, { wait: async () => assert.fail('non-retryable failures must not wait') });
  assert.deepEqual(notRetried, { ok: false, errorType: 'Error', attempts: 1 });
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(notRetried), /private provider detail/);

  calls = 0;
  const exhausted = await retryMemoryOperation(async () => {
    calls += 1;
    throw new TypeError('private request content');
  }, { wait: async () => undefined });
  assert.deepEqual(exhausted, { ok: false, errorType: 'TypeError', attempts: 3 });
  assert.equal(calls, 3);
  assert.doesNotMatch(JSON.stringify(exhausted), /private request content/);
});

test('memory LangSmith trace metadata contains aggregate timings and never accepts source content or IDs', () => {
  const base = {
    triggerType: 'scheduled_recovery',
    elapsedMs: 1234.4,
    sourceLoadMs: 20.1,
    extractionMs: 1000.2,
    memoryWriteMs: 0,
    outcomePersistMs: 50.5,
    sourceMessageCount: 10,
    candidateCount: 0,
    savedMemoryCount: 0,
    attempts: 3,
  } as const;
  const syntheticSecret = 'gsk_SYNTHETIC_SECRET_VALUE';
  const metadata = buildMemoryTraceMetadata({
    ...base,
    status: 'failed',
    failureStage: 'extraction',
    errorType: 'TimeoutError',
    sourceText: `I prefer private wording ${syntheticSecret}`,
    userId: 'synthetic-user-id',
    messageId: 'synthetic-message-id',
  } as unknown as Parameters<typeof buildMemoryTraceMetadata>[0]);
  assert.equal(metadata.elapsedMs, 1234);
  assert.equal(metadata.status, 'failed');
  assert.equal(metadata.failureStage, 'extraction');
  assert.equal(metadata.triggerType, 'scheduled_recovery');
  assert.deepEqual(Object.keys(metadata).sort(), [
    'attempts', 'candidateCount', 'component', 'elapsedMs', 'errorType', 'extractionMs',
    'failureStage', 'memoryWriteMs', 'modelId', 'operation', 'outcomePersistMs',
    'savedMemoryCount', 'sourceLoadMs', 'sourceMessageCount', 'status', 'triggerType',
  ].sort());
  assert.doesNotMatch(JSON.stringify(metadata), /messageId|conversationId|userId|content|value|evidenceQuote|private wording|SYNTHETIC_SECRET_VALUE/);
  const successMetadata = buildMemoryTraceMetadata({
    ...base,
    status: 'completed',
    candidateCount: 2,
    savedMemoryCount: 1,
    attempts: 4,
  });
  assert.equal(successMetadata.status, 'completed');
  assert.equal(successMetadata.candidateCount, 2);
  assert.equal(successMetadata.savedMemoryCount, 1);
});

function testDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (!process.env.TEST_DATABASE_HOST) return undefined;
  const url = new URL(`postgresql://${process.env.TEST_DATABASE_HOST}:5432`);
  url.username = process.env.TEST_DATABASE_USER ?? '';
  url.password = process.env.TEST_DATABASE_PASSWORD ?? '';
  url.pathname = `/${process.env.TEST_DATABASE_NAME ?? ''}`;
  return url.toString();
}

const databaseUrl = testDatabaseUrl();
test('PostgreSQL protects manual memories, including concurrent edits and legacy rows', { skip: !databaseUrl }, async t => {
  assert.ok(databaseUrl);
  assert.ok(['localhost', '127.0.0.1', 'postgres'].includes(new URL(databaseUrl).hostname), 'Use an isolated local/CI database, never a hosted account');
  const first = new PrismaClient({ datasourceUrl: databaseUrl });
  const second = new PrismaClient({ datasourceUrl: databaseUrl });
  const run = randomUUID();
  const owner = await first.user.create({ data: { clerkId: `memory-qa-${run}`, email: `${run}@example.invalid` } });
  const other = await first.user.create({ data: { clerkId: `memory-other-${run}`, email: `other-${run}@example.invalid` } });
  try {
    const ownerConversation = await first.conversation.create({ data: { userId: owner.id, model: 'gemini-4-hydrogen' } });
    const otherConversation = await first.conversation.create({ data: { userId: other.id, model: 'gemini-4-hydrogen' } });
    const ownerSource = await first.message.create({ data: { id: sourceMessageId, conversationId: ownerConversation.id, role: 'user', content: 'I prefer TypeScript' } });
    const otherSource = await first.message.create({ data: { conversationId: otherConversation.id, role: 'user', content: 'I prefer TypeScript' } });
    await t.test('migration preserves every old value and confidence while protecting ambiguous origins', async () => {
      const migration = readFileSync('prisma/migrations/20261116090000_protect_user_managed_memories/migration.sql', 'utf8');
      const provenanceMigration = readFileSync('prisma/migrations/20261214110000_memory_provenance/migration.sql', 'utf8');
      await first.$transaction(async tx => {
        // This temporary pre-migration table shadows public.Memory only on this
        // transaction's connection and is dropped automatically on commit.
        // PostgreSQL requires temporary tables to reference temporary tables.
        await tx.$executeRawUnsafe('CREATE TEMPORARY TABLE "messages" ("id" TEXT PRIMARY KEY) ON COMMIT DROP');
        await tx.$executeRawUnsafe('CREATE TEMPORARY TABLE "Memory" ("id" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "confidence" DOUBLE PRECISION NOT NULL) ON COMMIT DROP');
        await tx.$executeRaw`INSERT INTO "Memory" ("id", "value", "confidence") VALUES ('old-auto', 'Unchanged low-confidence fact', 0.65), ('old-manual', 'User correction', 1)`;
        for (const statement of `${migration}\n${provenanceMigration}`.split(';').map(part => part.trim()).filter(Boolean)) {
          await tx.$executeRawUnsafe(statement);
        }
        const rows = await tx.$queryRaw<{ id: string; value: string; confidence: number; isUserManaged: boolean; origin: string; sourceMessageId: string | null; extractorVersion: string | null }[]>`SELECT * FROM "Memory" ORDER BY "id"`;
        assert.deepEqual(rows, [
          { id: 'old-auto', value: 'Unchanged low-confidence fact', confidence: 0.65, isUserManaged: true, origin: 'legacy', sourceMessageId: null, extractorVersion: null },
          { id: 'old-manual', value: 'User correction', confidence: 1, isUserManaged: true, origin: 'legacy', sourceMessageId: null, extractorVersion: null },
        ]);
      });
    });

    await t.test('new automatic facts can update, but a manual correction freezes the value and timestamp', async () => {
      assert.equal(await saveExtractedMemory(owner.id, fact, first), 1);
      const initial = await first.memory.findUniqueOrThrow({ where: { userId_scope_key: { userId: owner.id, scope: fact.scope, key: fact.key } } });
      assert.equal(initial.isUserManaged, false);
      assert.equal(initial.origin, 'extracted');
      assert.equal(initial.sourceMessageId, ownerSource.id);
      assert.match(initial.extractorVersion ?? '', /^memory-v1:/);
      assert.deepEqual(await getOwnedMemorySource(initial.id, owner.id, first), { content: ownerSource.content, createdAt: ownerSource.createdAt });
      assert.equal(await getOwnedMemorySource(initial.id, other.id, second), null);
      assert.equal(await saveExtractedMemory(owner.id, { ...fact, value: 'JavaScript' }, second), 1);
      const updated = await second.memory.findUniqueOrThrow({ where: { id: initial.id } });
      assert.equal(updated.value, 'JavaScript');
      assert.equal(updated.isUserManaged, false);
      const manual = await updateManualMemory(owner.id, initial.id, 'Rust — user’s choice', first);
      assert.equal(manual.confidence, 1);
      assert.equal(manual.isUserManaged, true);
      assert.equal(manual.origin, 'manual');
      assert.equal(manual.sourceMessageId, null);
      assert.equal(await saveExtractedMemory(owner.id, { ...fact, value: 'Outdated inference', confidence: 1 }, second), 0);
      const preserved = await first.memory.findUniqueOrThrow({ where: { id: initial.id } });
      assert.deepEqual(preserved, manual);
      await assert.rejects(updateManualMemory(other.id, initial.id, 'Foreign edit', second), { code: 'P2025' });
    });

    await t.test('manual add/upsert wins against a concurrent first extraction', async () => {
      const key = 'first-write-race';
      await Promise.all([
        saveManualMemory(owner.id, { scope: fact.scope, key, value: 'Manual value' }, first),
        ...Array.from({ length: 12 }, (_, i) => saveExtractedMemory(owner.id, { ...fact, key, value: `Automatic ${i}` }, second)),
      ]);
      const rows = await first.memory.findMany({ where: { userId: owner.id, key } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].value, 'Manual value');
      assert.equal(rows[0].isUserManaged, true);
      assert.equal(rows[0].confidence, 1);
    });

    await t.test('manual edit remains authoritative regardless of concurrent extraction order', async () => {
      const key = 'edit-race';
      await saveExtractedMemory(owner.id, { ...fact, key }, first);
      const row = await first.memory.findUniqueOrThrow({ where: { userId_scope_key: { userId: owner.id, scope: fact.scope, key } } });
      await Promise.all([
        ...Array.from({ length: 12 }, (_, i) => saveExtractedMemory(owner.id, { ...fact, key, value: `Old chat ${i}` }, i % 2 ? first : second)),
        updateManualMemory(owner.id, row.id, 'Corrected by user', second),
      ]);
      const result = await first.memory.findUniqueOrThrow({ where: { id: row.id } });
      assert.equal(result.value, 'Corrected by user');
      assert.equal(result.isUserManaged, true);
      assert.equal(result.confidence, 1);
    });

    await t.test('protection is isolated by user and scope; legacy-shaped inserts default to protected', async () => {
      await saveManualMemory(owner.id, { scope: fact.scope, key: 'shared-key', value: 'Owner preference' }, first);
      assert.equal(await saveExtractedMemory(other.id, { ...fact, sourceMessageId: otherSource.id, key: 'shared-key' }, second), 1);
      assert.equal(await saveExtractedMemory(other.id, { ...fact, key: 'forged-source' }, second), 0);
      assert.equal(await saveExtractedMemory(owner.id, { ...fact, scope: 'project', key: 'shared-key' }, first), 1);
      const legacy = await first.memory.create({ data: { userId: owner.id, scope: 'fact', key: 'legacy-client', value: 'Keep this', confidence: 0.65 } });
      assert.equal(legacy.isUserManaged, true);
      assert.equal(legacy.origin, 'legacy');
      assert.equal(await saveExtractedMemory(owner.id, { ...fact, scope: 'fact', key: legacy.key, value: 'Replacement' }, second), 0);
      assert.equal((await first.memory.findUniqueOrThrow({ where: { id: legacy.id } })).value, 'Keep this');
    });
  } finally {
    await first.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
    await Promise.all([first.$disconnect(), second.$disconnect()]);
  }
});
