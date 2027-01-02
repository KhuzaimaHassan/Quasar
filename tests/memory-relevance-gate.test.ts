import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rankChatMemories } from '../src/lib/memory-ranking'
import { memoryGateMode, rankWithFocusedMemoryGate, selectChatMemories } from '../src/lib/memory-relevance-gate'
import { rankWithFocusedGate } from '../evals/memory-gate-experiment'
import { holdoutCases, holdoutMemories } from '../evals/memory-holdout-data'
import { gateChallenge } from '../evals/memory-gate-challenge'
import { verificationCases, verificationMemories } from '../evals/memory-gate-verification'
import { extendedCases, extendedMemories } from '../evals/memory-gate-extended-data'
import { selectCandidates } from '../evals/memory-relevance'
import { getChatMemories } from '../src/lib/memory-store'
import { refinementCases, refinementMemories, workspaceFocusCases, workspaceFocusMemories } from '../evals/memory-gate-refinement-data'
import { followupCases, followupMemories } from '../evals/memory-gate-followup-data'

test('production gate matches the earlier offline fixtures', () => {
  for (const [cases, rows] of [
    [holdoutCases, holdoutMemories], [gateChallenge, holdoutMemories],
    [verificationCases, verificationMemories], [extendedCases, extendedMemories],
  ] as const) {
    for (const item of cases) {
      const candidates = selectCandidates(rows, item.workspace)
      const selected = rankWithFocusedMemoryGate(item.query, candidates)
      assert.deepEqual(selected, rankWithFocusedGate(item.query, candidates), item.name)
      assert.ok(selected.every(row => row.workspace === null || row.workspace === item.workspace), item.name)
    }
  }
})

test('gate rollout defaults to baseline and shadow never changes selected memories', () => {
  const candidates = [
    { key: 'database_engine', value: 'PostgreSQL', workspace: 'atlas' },
    { key: 'response_format', value: 'Numbered steps', workspace: null },
  ]
  const query = 'Explain how a database engine works'
  assert.equal(memoryGateMode(undefined), 'off')
  assert.equal(memoryGateMode('unexpected'), 'off')
  assert.equal(memoryGateMode('shadow'), 'shadow')
  assert.equal(memoryGateMode('on'), 'on')
  const baseline = rankChatMemories(query, candidates)
  assert.ok(baseline.length > 0)
  assert.deepEqual(selectChatMemories(query, candidates, 'off'), { memories: baseline, metrics: undefined })
  const shadow = selectChatMemories(query, candidates, 'shadow')
  assert.deepEqual(shadow.memories, baseline)
  assert.equal(shadow.metrics?.gatedCount, 0)
  assert.equal(shadow.metrics?.baselineCount, baseline.length)
  const on = selectChatMemories(query, candidates, 'on')
  assert.deepEqual(on.memories, [])
  assert.equal(on.metrics?.mode, 'on')
})

test('chat retrieval applies the configured gate and reports aggregate metrics', async () => {
  const previous = process.env.MEMORY_RELEVANCE_GATE_MODE
  const database = { memory: { findMany: async () => [
    { key: 'database_engine', value: 'PostgreSQL', workspaceId: 'atlas' },
  ] } } as unknown as Parameters<typeof getChatMemories>[3]
  const metrics: Array<{ mode: string; baselineCount: number; gatedCount: number }> = []
  try {
    process.env.MEMORY_RELEVANCE_GATE_MODE = 'shadow'
    const shadow = await getChatMemories('user-a', 'atlas', 'Explain how a database engine works', database,
      result => metrics.push(result))
    assert.equal(shadow.length, 1)
    assert.equal(metrics[0].mode, 'shadow')
    assert.equal(metrics[0].gatedCount, 0)
    process.env.MEMORY_RELEVANCE_GATE_MODE = 'on'
    const enabled = await getChatMemories('user-a', 'atlas', 'Explain how a database engine works', database,
      result => metrics.push(result))
    assert.deepEqual(enabled, [])
    assert.equal(metrics[1].mode, 'on')
  } finally {
    if (previous === undefined) delete process.env.MEMORY_RELEVANCE_GATE_MODE
    else process.env.MEMORY_RELEVANCE_GATE_MODE = previous
  }
})

test('personal setting requests exclude unrelated topic memories', () => {
  for (const name of ['my application', 'mixed topic', 'question with topic', 'apply two']) {
    const item = refinementCases.find(candidate => candidate.name === name)!
    const candidates = selectCandidates(refinementMemories, item.workspace)
    const selected = rankWithFocusedMemoryGate(item.query, candidates)
    assert.deepEqual(selected.map(memory => candidates.find(row => row === memory)?.id).sort(),
      [...item.relevant].sort(), name)
  }
})

test('workspace questions exclude unrelated global and workspace labels', () => {
  const candidates = [
    { key: 'database_engine', value: 'PostgreSQL', workspace: 'cedar' },
    { key: 'database_label', value: 'Sample label', workspace: null },
    { key: 'project_identifier', value: 'Sample identifier', workspace: null },
    { key: 'project_region', value: 'Lisbon', workspace: 'cedar' },
    { key: 'database_label', value: 'Sample label', workspace: 'cedar' },
  ]
  assert.deepEqual(rankWithFocusedMemoryGate('Which database engine does this project use?', candidates), [candidates[0]])
  assert.deepEqual(rankWithFocusedMemoryGate('Show the database engine for this workspace', candidates), [candidates[0]])
  assert.deepEqual(rankWithFocusedMemoryGate('Which database engine does this project use?', candidates.map(
    memory => ({ ...memory, workspace: null }),
  )), [])
})

test('workspace focus cases select only labeled memories', () => {
  for (const item of workspaceFocusCases) {
    const candidates = selectCandidates(workspaceFocusMemories, item.workspace)
    const selected = rankWithFocusedMemoryGate(item.query, candidates)
    assert.deepEqual(selected.map(memory => candidates.find(row => row === memory)?.id).sort(),
      [...item.relevant].sort(), item.name)
  }
})

test('workspace lists retain each requested fact and indirect deployment questions find location', () => {
  const candidates = selectCandidates(workspaceFocusMemories, 'cedar')
  for (const [query, expected] of [
    ['Which database engine and deployment region does this workspace use?', ['cedar-db', 'region']],
    ['Which deployment region and database engine does this project use?', ['cedar-db', 'region']],
    ['Where is this project deployed?', ['region']],
    ['Where is this workspace hosted?', ['region']],
  ] as const) {
    const selected = rankWithFocusedMemoryGate(query, candidates)
    assert.deepEqual(selected.map(memory => candidates.find(row => row === memory)?.id).sort(),
      [...expected].sort(), query)
  }
  const other = selectCandidates(workspaceFocusMemories, 'maple')
  assert.deepEqual(rankWithFocusedMemoryGate('Where is this project deployed?', other), [])
  const mixed = selectCandidates(refinementMemories, 'cedar')
  const selected = rankWithFocusedMemoryGate('Use my preferred format to state this workspace’s deployment region.', mixed)
  assert.deepEqual(selected.map(memory => mixed.find(row => row === memory)?.id).sort(), ['format', 'region'])
})

test('indirect personal setting queries select only the named setting', () => {
  for (const item of followupCases) {
    const candidates = selectCandidates(followupMemories, item.workspace)
    const selected = rankWithFocusedMemoryGate(item.query, candidates)
    assert.deepEqual(selected.map(memory => candidates.find(row => row === memory)?.id).sort(),
      [...item.relevant].sort(), item.name)
  }
})

test('first-person answer-format questions select format without selecting response length', () => {
  const candidates = selectCandidates(followupMemories, null)
  const selected = rankWithFocusedMemoryGate('How should I format my answers?', candidates)
  assert.deepEqual(selected, [candidates.find(memory => memory.id === 'format')])
  assert.deepEqual(rankWithFocusedMemoryGate('How should I format this CSV?', candidates), [])
})
