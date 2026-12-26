import { rankWithFocusedMemoryGate } from '../src/lib/memory-relevance-gate'
import { baseline, evaluate } from './memory-synonym-experiment'
import { refinementCases, refinementMemories, reservedCases, reservedMemories } from './memory-gate-refinement-data'
import type { Memory } from './memory-relevance'

const focused = (query: string, candidates: Memory[]) => rankWithFocusedMemoryGate(query, candidates) as Memory[]
for (const [name, cases, rows] of [
  ['development', refinementCases, refinementMemories],
  ['reserved', reservedCases, reservedMemories],
] as const) {
  const scenarios = cases.map(item => ({ rows, item }))
  const plain = evaluate(scenarios, baseline)
  const gated = evaluate(scenarios, focused)
  const differences = gated.rows.flatMap((row, index) => {
    const expected = cases[index].relevant
    const missing = expected.filter(id => !row.selected.includes(id))
    const extra = row.selected.filter(id => !expected.includes(id))
    return missing.length || extra.length ? [{ case: row.case, missing, extra }] : []
  })
  console.log(JSON.stringify({ name, cases: cases.length, baseline: plain.summary,
    gate: gated.summary, differences }, null, 2))
}
