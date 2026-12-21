import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { getChatMemories, ownsMemoryWorkspace, rankChatMemories, saveExtractedMemory, saveManualMemory, updateManualMemory } from '@/lib/memory-store';
import { buildSafeMemoryExtractionInput, verifyMemoryEvidence } from '@/lib/memory-extraction';
import { isCredentialLikeMemory, redactCredentialLikeText } from '@/lib/memory-secret-filter';
import { retryMemoryOperation } from '@/lib/memory-retry';
import { getOwnedMemorySource } from '@/lib/memory-source';
import { buildMemoryTraceMetadata } from '@/lib/langsmith';
import { createMemorySchema, extractedMemorySchema, updateMemorySchema } from '@/lib/validations/memory';
import { buildSystemPrompt } from '@/lib/rag';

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
  assert.equal(extractedMemorySchema.safeParse({ ...fact, workspaceId: randomUUID() }).success, false);
});

test('manual memory scope accepts only a nullable workspace identity', () => {
  const base = { scope: fact.scope, key: fact.key, value: fact.value };
  assert.equal(createMemorySchema.safeParse({ ...base, workspaceId: null }).success, true);
  assert.equal(createMemorySchema.safeParse({ ...base, workspaceId: randomUUID() }).success, true);
  assert.equal(createMemorySchema.safeParse({ ...base, workspaceId: 'someone-elses-workspace' }).success, false);
});

test('chat receives user-wide plus active-workspace memories only', async () => {
  const calls: unknown[] = [];
  const rows = [
    { key: 'language', value: 'TypeScript', workspaceId: null },
    { key: 'database', value: 'PostgreSQL', workspaceId: 'workspace-a' },
    { key: 'database', value: 'SQLite', workspaceId: 'workspace-b' },
  ];
  const database = { memory: { findMany: async (args: unknown) => {
    calls.push(args);
    const where = (args as { where: { OR?: Array<{ workspaceId: string | null }>; workspaceId?: string | null } }).where;
    return rows.filter(row => where.OR
      ? where.OR.some(scope => scope.workspaceId === row.workspaceId)
      : where.workspaceId === row.workspaceId)
      .map(({ key, value }) => ({ key, value }));
  } } } as unknown as Parameters<typeof getChatMemories>[3];
  assert.deepEqual(await getChatMemories('user-a', 'workspace-a', 'PostgreSQL', database), [{ key: 'database', value: 'PostgreSQL' }]);
  assert.deepEqual(await getChatMemories('user-a', null, 'TypeScript', database), [{ key: 'language', value: 'TypeScript' }]);
  assert.deepEqual(await getChatMemories('user-a', 'workspace-a', 'SQLite', database), []);
  const first = calls[0] as { where: { userId: string; OR: Array<Record<string, unknown>> } };
  assert.equal(first.where.userId, 'user-a');
  assert.deepEqual(first.where.OR, [{ workspaceId: null }, { workspaceId: 'workspace-a' }]);
  const second = calls[1] as { where: Record<string, unknown> };
  assert.equal(second.where.workspaceId, null);
  assert.equal('OR' in second.where, false);
  assert.equal((calls[0] as { take: number }).take, 100);
});

test('query-aware memory ranking selects relevant memories, preserves stable ties, and stays bounded', () => {
  const candidates = [
    { key: 'favorite_database', value: 'PostgreSQL for production' },
    { key: 'preferred_language', value: 'TypeScript' },
    { key: 'unrelated_project', value: 'Mobile design in Figma' },
  ];
  assert.deepEqual(rankChatMemories('How should I configure PostgreSQL for production?', candidates), [candidates[0]]);
  assert.deepEqual(rankChatMemories('Tell me about gardening', candidates), []);
  assert.deepEqual(rankChatMemories('TypeScript', [candidates[1], candidates[1]]), [candidates[1], candidates[1]]);
  assert.equal(rankChatMemories('TypeScript', Array.from({ length: 20 }, (_, index) => ({ key: `language_${index}`, value: 'TypeScript' }))).length, 10);
  assert.deepEqual(rankChatMemories('and how can I use it?', candidates), []);
  const savedTestCode = { key: 'workspace_scope_browser_test_202612', value: 'WS-LLM-ALPHA-9254' };
  assert.deepEqual(rankChatMemories('I saved a test code for this workspace. What is it?', [savedTestCode]), [savedTestCode]);
});

test('memory prompt tells the model to resolve indirect references without guessing', () => {
  const prompt = buildSystemPrompt([], [{ key: 'workspace_scope_browser_test_202612', value: 'WS-LLM-ALPHA-9254' }]);
  assert.match(prompt, /keys are labels; values are saved facts/);
  assert.match(prompt, /even if the user describes it with different wording/);
  assert.match(prompt, /Never guess a saved value/);
  assert.match(prompt, /workspace_scope_browser_test_202612: WS-LLM-ALPHA-9254/);
});

test('manual workspace scope requires a workspace owned by the authenticated user', async () => {
  const database = { workspace: { findFirst: async ({ where }: { where: { id: string; userId: string } }) => where.userId === 'owner' && where.id === 'owned' ? { id: 'owned' } : null } } as unknown as Parameters<typeof ownsMemoryWorkspace>[2];
  assert.deepEqual(await ownsMemoryWorkspace('owner', 'owned', database), { id: 'owned' });
  assert.equal(await ownsMemoryWorkspace('owner', 'foreign', database), null);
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
    const database = { $queryRaw: async () => [{ content: fact.evidenceQuote, workspaceId: null, hasWorkspace: true }], $executeRaw: () => { calls += 1; throw new Error('Unexpected database write'); } } as unknown as Parameters<typeof saveExtractedMemory>[2];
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
    const database = { $queryRaw: async () => [{ content: fact.evidenceQuote, workspaceId: null, hasWorkspace: true }], $executeRaw: () => { calls += 1; return Promise.resolve(1); } } as unknown as Parameters<typeof saveExtractedMemory>[2];
    assert.equal(await saveExtractedMemory('owner', input, database), 0);
    assert.equal(calls, 0);
  }

  let calls = 0;
  const database = { $queryRaw: async () => [{ content: fact.evidenceQuote, workspaceId: null, hasWorkspace: true }], $executeRaw: () => { calls += 1; return Promise.resolve(1); } } as unknown as Parameters<typeof saveExtractedMemory>[2];
  assert.equal(await saveExtractedMemory('owner', fact, database), 1);
  assert.equal(calls, 1);
});

test('storage rejects mismatched evidence before writing', async () => {
  let writes = 0;
  const database = {
    $queryRaw: async () => [{ content: 'A different persisted statement', workspaceId: null, hasWorkspace: true }],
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
    const workspaceA = await first.workspace.create({ data: { userId: owner.id, name: 'Workspace A', slug: `memory-a-${run}` } });
    const workspaceB = await first.workspace.create({ data: { userId: owner.id, name: 'Workspace B', slug: `memory-b-${run}` } });
    const foreignWorkspace = await first.workspace.create({ data: { userId: other.id, name: 'Foreign Workspace', slug: `memory-foreign-${run}` } });
    const workspaceConversation = await first.conversation.create({ data: { userId: owner.id, workspaceId: workspaceA.id, model: 'gemini-4-hydrogen' } });
    const secondWorkspaceConversation = await first.conversation.create({ data: { userId: owner.id, workspaceId: workspaceB.id, model: 'gemini-4-hydrogen' } });
    const foreignWorkspaceConversation = await first.conversation.create({ data: { userId: other.id, workspaceId: foreignWorkspace.id, model: 'gemini-4-hydrogen' } });
    const ownerSource = await first.message.create({ data: { id: sourceMessageId, conversationId: ownerConversation.id, role: 'user', content: 'I prefer TypeScript' } });
    const otherSource = await first.message.create({ data: { conversationId: otherConversation.id, role: 'user', content: 'I prefer TypeScript' } });
    const workspaceSource = await first.message.create({ data: { conversationId: workspaceConversation.id, role: 'user', content: 'Workspace A uses PostgreSQL' } });
    const workspaceBSource = await first.message.create({ data: { conversationId: secondWorkspaceConversation.id, role: 'user', content: 'Workspace B uses SQLite' } });
    const foreignWorkspaceSource = await first.message.create({ data: { conversationId: foreignWorkspaceConversation.id, role: 'user', content: 'Foreign workspace fact' } });
    await t.test('migration preserves every old value and confidence while protecting ambiguous origins', async () => {
      const migration = readFileSync('prisma/migrations/20261116090000_protect_user_managed_memories/migration.sql', 'utf8');
      const provenanceMigration = readFileSync('prisma/migrations/20261214110000_memory_provenance/migration.sql', 'utf8');
      const workspaceMigration = readFileSync('prisma/migrations/20261219100000_memory_workspace_scope/migration.sql', 'utf8');
      await first.$transaction(async tx => {
        // This temporary pre-migration table shadows public.Memory only on this
        // transaction's connection and is dropped automatically on commit.
        // PostgreSQL requires temporary tables to reference temporary tables.
        await tx.$executeRawUnsafe('CREATE TEMPORARY TABLE "messages" ("id" TEXT PRIMARY KEY) ON COMMIT DROP');
        await tx.$executeRawUnsafe('CREATE TEMPORARY TABLE "workspaces" ("id" TEXT PRIMARY KEY) ON COMMIT DROP');
        await tx.$executeRawUnsafe('CREATE TEMPORARY TABLE "Memory" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "scope" TEXT NOT NULL, "key" TEXT NOT NULL, "value" TEXT NOT NULL, "confidence" DOUBLE PRECISION NOT NULL) ON COMMIT DROP');
        await tx.$executeRawUnsafe('CREATE UNIQUE INDEX "Memory_userId_scope_key_key" ON "Memory"("userId", "scope", "key")');
        await tx.$executeRaw`INSERT INTO "Memory" ("id", "userId", "scope", "key", "value", "confidence") VALUES ('old-auto', 'old-user', 'fact', 'auto', 'Unchanged low-confidence fact', 0.65), ('old-manual', 'old-user', 'fact', 'manual', 'User correction', 1)`;
        for (const statement of `${migration}\n${provenanceMigration}\n${workspaceMigration}`.split(';').map(part => part.trim()).filter(Boolean)) {
          await tx.$executeRawUnsafe(statement);
        }
        const rows = await tx.$queryRaw<{ id: string; value: string; confidence: number; isUserManaged: boolean; origin: string; sourceMessageId: string | null; extractorVersion: string | null; workspaceId: string | null }[]>`SELECT * FROM "Memory" ORDER BY "id"`;
        assert.deepEqual(rows, [
          { id: 'old-auto', userId: 'old-user', scope: 'fact', key: 'auto', value: 'Unchanged low-confidence fact', confidence: 0.65, isUserManaged: true, origin: 'legacy', sourceMessageId: null, extractorVersion: null, workspaceId: null },
          { id: 'old-manual', userId: 'old-user', scope: 'fact', key: 'manual', value: 'User correction', confidence: 1, isUserManaged: true, origin: 'legacy', sourceMessageId: null, extractorVersion: null, workspaceId: null },
        ]);
      });
    });

    await t.test('new automatic facts can update, but a manual correction freezes the value and timestamp', async () => {
      assert.equal(await saveExtractedMemory(owner.id, fact, first), 1);
      const initial = await first.memory.findFirstOrThrow({ where: { userId: owner.id, workspaceId: null, scope: fact.scope, key: fact.key } });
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
      const row = await first.memory.findFirstOrThrow({ where: { userId: owner.id, workspaceId: null, scope: fact.scope, key } });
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

    await t.test('workspace memories are derived from owned persisted conversations and isolated at retrieval', async () => {
      const workspaceFact = { ...fact, key: 'database', value: 'PostgreSQL', sourceMessageId: workspaceSource.id, evidenceQuote: 'Workspace A uses PostgreSQL' };
      assert.equal(await saveExtractedMemory(owner.id, workspaceFact, first), 1);
      assert.equal(await saveExtractedMemory(owner.id, { ...workspaceFact, sourceMessageId: foreignWorkspaceSource.id, evidenceQuote: 'Foreign workspace fact' }, first), 0);
      await saveExtractedMemory(owner.id, { ...workspaceFact, value: 'SQLite', sourceMessageId: workspaceBSource.id, evidenceQuote: 'Workspace B uses SQLite' }, first);
      await saveManualMemory(owner.id, { scope: fact.scope, key: 'database', value: 'Global default' }, first);

      const workspaceAMemories = await getChatMemories(owner.id, workspaceA.id, 'database', first);
      const workspaceBMemories = await getChatMemories(owner.id, workspaceB.id, 'database', first);
      const noWorkspaceMemories = await getChatMemories(owner.id, null, 'database', first);
      assert.deepEqual(workspaceAMemories.filter(row => row.key === 'database').map(row => row.value).sort(), ['Global default', 'PostgreSQL'].sort());
      assert.deepEqual(workspaceBMemories.filter(row => row.key === 'database').map(row => row.value).sort(), ['Global default', 'SQLite'].sort());
      assert.deepEqual(noWorkspaceMemories.filter(row => row.key === 'database').map(row => row.value), ['Global default']);
      const scopedRows = await first.memory.findMany({ where: { userId: owner.id, key: 'database' } });
      assert.equal(scopedRows.some(row => row.workspaceId === foreignWorkspace.id), false);
      assert.equal(scopedRows.length, 3);
    });
  } finally {
    await first.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
    await Promise.all([first.$disconnect(), second.$disconnect()]);
  }
});
