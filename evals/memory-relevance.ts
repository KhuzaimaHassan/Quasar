import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { CHAT_MEMORY_LIMIT, MEMORY_CANDIDATE_LIMIT, rankChatMemories, type ChatMemory } from '../src/lib/memory-ranking';

export type Memory = ChatMemory & { id: string; user: string; workspace: string | null; updated: number; confidence: number };
export type Case = { name: string; query: string; workspace: string | null; relevant: string[] };

// Synthetic timestamps represent relative recency. No database or model is contacted.
export const memories: Memory[] = [
  { id: 'language', user: 'user-a', workspace: null, key: 'preferred_language', value: 'TypeScript', updated: 30, confidence: 1 },
  { id: 'style', user: 'user-a', workspace: null, key: 'response_style', value: 'Concise bullet points', updated: 28, confidence: 1 },
  { id: 'db-a', user: 'user-a', workspace: 'alpha', key: 'database', value: 'PostgreSQL', updated: 26, confidence: 0.9 },
  { id: 'db-b', user: 'user-a', workspace: 'beta', key: 'database', value: 'SQLite', updated: 29, confidence: 0.9 },
  { id: 'code', user: 'user-a', workspace: 'alpha', key: 'workspace_scope_browser_test_202612', value: 'WS-LLM-ALPHA-9254', updated: 24, confidence: 1 },
  { id: 'old', user: 'user-a', workspace: 'alpha', key: 'deployment_region', value: 'Mumbai', updated: 1, confidence: 1 },
  { id: 'foreign', user: 'user-b', workspace: 'alpha', key: 'database', value: 'MySQL', updated: 32, confidence: 1 },
  { id: 'low', user: 'user-a', workspace: 'alpha', key: 'database', value: 'MariaDB', updated: 33, confidence: 0.65 },
  { id: 'conflict', user: 'user-a', workspace: 'beta', key: 'preferred_database', value: 'SQLite', updated: 27, confidence: 1 },
];

export const cases: Case[] = [
  { name: 'direct', query: 'What is my preferred language?', workspace: 'alpha', relevant: ['language'] },
  { name: 'paraphrase', query: 'Keep your replies brief and use bullets', workspace: null, relevant: ['style'] },
  { name: 'indirect code', query: 'I saved a test code for this workspace', workspace: 'alpha', relevant: ['code'] },
  { name: 'unrelated', query: 'What is the capital of Japan?', workspace: 'alpha', relevant: [] },
  { name: 'workspace alpha', query: 'Which database do we use?', workspace: 'alpha', relevant: ['db-a'] },
  { name: 'workspace beta', query: 'Which database do we use?', workspace: 'beta', relevant: ['db-b', 'conflict'] },
  { name: 'no workspace', query: 'Which database do we use?', workspace: null, relevant: [] },
  { name: 'multiple', query: 'Use my preferred language and response style', workspace: 'alpha', relevant: ['language', 'style'] },
  { name: 'older memory', query: 'What is the deployment region?', workspace: 'alpha', relevant: ['old'] },
];

// Simulate the eligibility, recency ordering and candidate cap in getChatMemories.
export function selectCandidates(rows: Memory[], workspace: string | null) {
  return rows.filter(row => row.user === 'user-a' && row.confidence >= 0.7 && (row.workspace === null || (workspace !== null && row.workspace === workspace)))
    .sort((a, b) => b.updated - a.updated).slice(0, MEMORY_CANDIDATE_LIMIT);
}

export const crowded = [...memories, ...Array.from({ length: 110 }, (_, i): Memory => ({
  id: `recent-${i}`, user: 'user-a', workspace: 'alpha', key: `hobby_${i}`, value: `Gardening topic ${i}`, updated: 100 + i, confidence: 1,
}))];

function evaluate(rows: Memory[], item: Case) {
  const candidates = selectCandidates(rows, item.workspace);
  const selected = rankChatMemories(item.query, candidates) as Memory[];
  assert.ok(selected.every(row => row.user === 'user-a' && (row.workspace === null || row.workspace === item.workspace)));
  const relevant = new Set(item.relevant);
  const hits = selected.filter(row => relevant.has(row.id)).length;
  return { selected, hits, recall: relevant.size ? hits / relevant.size : null, precision: hits / CHAT_MEMORY_LIMIT };
}

export function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function runBaseline() {
const rounds = 200;
const allDurations: number[] = [];
const results = [...cases.map(item => ({ rows: memories, item })), {
  rows: crowded, item: { name: 'older beyond candidate cap', query: 'What is the deployment region?', workspace: 'alpha', relevant: ['old'] } satisfies Case,
}].map(({ rows, item }) => {
  const result = evaluate(rows, item);
  const durations: number[] = [];
  for (let i = 0; i < rounds + 20; i++) {
    const start = performance.now();
    evaluate(rows, item);
    if (i >= 20) durations.push(performance.now() - start);
  }
  allDurations.push(...durations);
  return { case: item.name, expected: item.relevant.length, selected: result.selected.length, hits: result.hits,
    recall: result.recall, precision: result.precision, medianMs: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95) };
});

const positive = results.filter(row => row.recall !== null);
console.table(results.map(row => ({ ...row, recall: row.recall === null ? 'n/a' : row.recall.toFixed(3),
  precision: row.precision.toFixed(3), medianMs: row.medianMs.toFixed(3), p95Ms: row.p95Ms.toFixed(3) })));
console.log(JSON.stringify({ cases: results.length, recallAt10: positive.reduce((sum, row) => sum + (row.recall ?? 0), 0) / positive.length,
  precisionAt10: results.reduce((sum, row) => sum + row.precision, 0) / results.length,
  medianMs: percentile(allDurations, 0.5), p95Ms: percentile(allDurations, 0.95),
  timing: 'Synthetic candidate filtering and ranking only, milliseconds per evaluation; excludes database and model time.' }, null, 2));
}

if (require.main === module) runBaseline();
