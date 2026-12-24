import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { CHAT_MEMORY_LIMIT, rankChatMemories } from '../src/lib/memory-ranking';
import { cases, crowded, memories, percentile, selectCandidates, type Case, type Memory } from './memory-relevance';

// Experimental English aliases. Keep this map outside the live chat path.
const aliases: Readonly<Record<string, string>> = {
  replies: 'response', reply: 'response', responses: 'response', answers: 'response', answer: 'response',
  brief: 'concise', shorter: 'concise', bullets: 'bullet', bulleted: 'bullet', points: 'point',
  postgres: 'postgresql', javascript: 'javascript', js: 'javascript', typescript: 'typescript', ts: 'typescript',
};

export function normalize(text: string) {
  return text.replace(/[\p{L}\p{N}]+/gu, word => {
    const key = word.toLowerCase();
    return Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : word;
  });
}

export function rankWithAliases(query: string, candidates: Memory[]): Memory[] {
  const originals = new Map<object, Memory>();
  const normalized = candidates.map(memory => {
    const entry = { key: normalize(memory.key), value: normalize(memory.value) };
    originals.set(entry, memory);
    return entry;
  });
  return rankChatMemories(normalize(query), normalized).map(entry => originals.get(entry)!);
}

export type Scenario = { rows: Memory[]; item: Case };
const extraMemories: Memory[] = [
  { id: 'js', user: 'user-a', workspace: 'alpha', key: 'runtime_language', value: 'JavaScript', updated: 20, confidence: 1 },
];
const expanded: Scenario[] = [
  ...cases.map(item => ({ rows: memories, item })),
  { rows: crowded, item: { name: 'older beyond candidate cap', query: 'What is the deployment region?', workspace: 'alpha', relevant: ['old'] } },
  { rows: [...memories, ...extraMemories], item: { name: 'language abbreviation', query: 'What is the JS runtime language?', workspace: 'alpha', relevant: ['js'] } },
  { rows: memories, item: { name: 'database abbreviation', query: 'Is our database Postgres?', workspace: 'alpha', relevant: ['db-a'] } },
  { rows: memories, item: { name: 'unrelated writing', query: 'Write a concise answer to this history exam question', workspace: null, relevant: [] } },
  { rows: memories, item: { name: 'unrelated API', query: 'Explain HTTP response status codes', workspace: null, relevant: [] } },
];

type Ranker = (query: string, candidates: Memory[]) => Memory[];
export const baseline: Ranker = (query, candidates) => rankChatMemories(query, candidates) as Memory[];

export function evaluate(scenarios: Scenario[], rank: Ranker) {
  const durations: number[] = [];
  const rows = scenarios.map(({ rows: memoriesForCase, item }) => {
    const run = () => {
      const selected = rank(item.query, selectCandidates(memoriesForCase, item.workspace));
      assert.ok(selected.every(row => row.user === 'user-a' && (row.workspace === null || row.workspace === item.workspace)));
      return selected;
    };
    const selected = run();
    const relevant = new Set(item.relevant);
    const hits = selected.filter(row => relevant.has(row.id)).length;
    for (let i = 0; i < 220; i++) {
      const start = performance.now();
      run();
      if (i >= 20) durations.push(performance.now() - start);
    }
    return { case: item.name, selected: selected.map(row => row.id), hits, recall: relevant.size ? hits / relevant.size : null,
      precision: hits / CHAT_MEMORY_LIMIT, falsePositives: selected.length - hits };
  });
  const positives = rows.filter(row => row.recall !== null);
  return { rows, summary: {
    recallAt10: positives.reduce((sum, row) => sum + (row.recall ?? 0), 0) / positives.length,
    precisionAt10: rows.reduce((sum, row) => sum + row.precision, 0) / rows.length,
    falsePositives: rows.reduce((sum, row) => sum + row.falsePositives, 0),
    medianMs: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95),
  } };
}

if (require.main === module) {
const original = evaluate(expanded.slice(0, 10), baseline);
const originalAliases = evaluate(expanded.slice(0, 10), rankWithAliases);
const full = evaluate(expanded, baseline);
const fullAliases = evaluate(expanded, rankWithAliases);
console.table(full.rows.map((row, index) => ({ case: row.case, baseline: row.selected.join(', '),
  aliases: fullAliases.rows[index].selected.join(', '), baselineRecall: row.recall,
  aliasRecall: fullAliases.rows[index].recall })));
console.log(JSON.stringify({ originalBaseline: original.summary, originalAliases: originalAliases.summary,
  expandedBaseline: full.summary, expandedAliases: fullAliases.summary,
  timing: 'Synthetic filtering and ranking including alias normalization. Excludes database and model time.' }, null, 2));
}
