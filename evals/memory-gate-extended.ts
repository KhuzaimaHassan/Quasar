import { extendedCases, extendedMemories, validationCases, validationMemories } from './memory-gate-extended-data';
import { rankWithFocusedGate, rankWithRequestGate } from './memory-gate-experiment';
import { baseline, evaluate, rankWithAliases } from './memory-synonym-experiment';
import { holdoutCases, holdoutMemories } from './memory-holdout-data';
import { gateChallenge } from './memory-gate-challenge';
import { verificationCases, verificationMemories } from './memory-gate-verification';

const scenarios = extendedCases.map(item => ({ rows: extendedMemories, item }));
const plain = evaluate(scenarios, baseline);
const aliases = evaluate(scenarios, rankWithAliases);
const request = evaluate(scenarios, rankWithRequestGate);
const focused = evaluate(scenarios, rankWithFocusedGate);

console.table(extendedCases.map((item, i) => ({
  case: item.name, expected: item.relevant.join(', '),
  selected: focused.rows[i].selected.join(', '),
  missing: item.relevant.filter(id => !focused.rows[i].selected.includes(id)).join(', '),
  extra: focused.rows[i].selected.filter(id => !item.relevant.includes(id)).join(', '),
})));
console.log(JSON.stringify({ cases: scenarios.length, baseline: plain.summary,
  aliases: aliases.summary, request: request.summary, focused: focused.summary,
  timing: 'Synthetic filtering and ranking only; excludes database and model time.' }, null, 2));

for (const [name, cases, rows] of [
  ['holdout', holdoutCases, holdoutMemories],
  ['challenge', gateChallenge, holdoutMemories],
  ['verification', verificationCases, verificationMemories],
  ['reserved validation', validationCases, validationMemories],
] as const) {
  const result = evaluate(cases.map(item => ({ rows, item })), rankWithFocusedGate);
  const differences = result.rows.flatMap((row, i) => {
    const expected = cases[i].relevant;
    const missing = expected.filter(id => !row.selected.includes(id));
    const extra = row.selected.filter(id => !expected.includes(id));
    return missing.length || extra.length ? [{ case: row.case, missing, extra }] : [];
  });
  console.log(JSON.stringify({ name, cases: cases.length, focused: result.summary, differences }, null, 2));
}
