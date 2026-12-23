import assert from 'node:assert/strict';
import { baseline, evaluate, rankWithAliases, type Scenario } from './memory-synonym-experiment';
import { holdoutCases, holdoutMemories } from './memory-holdout-data';

for (const item of holdoutCases) {
  for (const id of item.relevant) {
    const row = holdoutMemories.find(memory => memory.id === id);
    assert.ok(row && row.user === 'user-a' && (row.workspace === null || row.workspace === item.workspace),
      `Invalid expected memory in ${item.name}`);
  }
}

const scenarios: Scenario[] = holdoutCases.map(item => ({ rows: holdoutMemories, item }));
const plain = evaluate(scenarios, baseline);
const aliases = evaluate(scenarios, rankWithAliases);
console.table(holdoutCases.map((item, index) => ({
  case: item.name, expected: item.relevant.join(', '),
  baseline: plain.rows[index].selected.join(', '), aliases: aliases.rows[index].selected.join(', '),
  baselineRecall: plain.rows[index].recall ?? 'n/a', aliasRecall: aliases.rows[index].recall ?? 'n/a',
  baselineExtra: plain.rows[index].falsePositives, aliasExtra: aliases.rows[index].falsePositives,
})));
console.log(JSON.stringify({ cases: scenarios.length, baseline: plain.summary, aliases: aliases.summary,
  timing: 'Local synthetic filtering and ranking, including aliases. Excludes database and model time.' }, null, 2));
