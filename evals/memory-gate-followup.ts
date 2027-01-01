import { rankWithFocusedMemoryGate } from '../src/lib/memory-relevance-gate'
import { evaluate } from './memory-synonym-experiment'
import { followupCases, followupMemories } from './memory-gate-followup-data'
import type { Memory } from './memory-relevance'

const scenarios = followupCases.map(item => ({ rows: followupMemories, item }))
const result = evaluate(scenarios, (query, rows) => rankWithFocusedMemoryGate(query, rows) as Memory[])
console.table(result.rows.map((row, index) => ({
  case: row.case,
  expected: followupCases[index].relevant.join(', '),
  selected: row.selected.join(', '),
  recall: row.recall,
  extra: row.falsePositives,
})))
console.log(JSON.stringify({ cases: followupCases.length, ...result.summary }, null, 2))
