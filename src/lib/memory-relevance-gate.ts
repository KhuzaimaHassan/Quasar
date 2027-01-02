import { rankChatMemories, type ChatMemory } from './memory-ranking'

type GateMemory = ChatMemory & { workspace: string | null }
export type MemoryGateMode = 'off' | 'shadow' | 'on'
export type MemoryGateMetrics = {
  mode: MemoryGateMode
  gateMs: number
  baselineCount: number
  gatedCount: number
}

// Keep normalization aligned with the offline synonym experiment.
const aliases: Readonly<Record<string, string>> = {
  replies: 'response', reply: 'response', responses: 'response', answers: 'response', answer: 'response',
  brief: 'concise', shorter: 'concise', bullets: 'bullet', bulleted: 'bullet', points: 'point',
  unit: 'units', tests: 'test',
  postgres: 'postgresql', javascript: 'javascript', js: 'javascript', typescript: 'typescript', ts: 'typescript',
}

function normalize(text: string) {
  return text.replace(/\btime\s+zone\b/gi, 'timezone').replace(/[\p{L}\p{N}]+/gu, word => {
    const key = word.toLowerCase()
    return Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : word
  })
}

function terms(text: string) {
  return new Set((normalize(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length >= 3))
}

function rankWithAliases(query: string, candidates: GateMemory[]): GateMemory[] {
  const originals = new Map<ChatMemory, GateMemory>()
  const normalized = candidates.map(memory => {
    const entry = { key: normalize(memory.key), value: normalize(memory.value) }
    originals.set(entry, memory)
    return entry
  })
  return rankChatMemories(normalize(query), normalized).map(entry => originals.get(entry)!)
}

const commonTerms = new Set([
  'about', 'answer', 'answers', 'response', 'reply', 'concise', 'bullet', 'point', 'format',
  'style', 'tone', 'writing', 'language', 'default', 'preferred', 'prefer', 'editor', 'code',
  'database', 'engine', 'runtime', 'browser', 'test', 'framework', 'region', 'deployment',
  'units', 'measurement', 'measurements', 'workspace', 'project', 'saved', 'use',
])

function contextGate(query: string, candidates: GateMemory[]): GateMemory[] {
  const words: string[] = normalize(query).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const generalLesson = /^\s*(?:explain|teach|define|describe|how (?:do|can|does)|what is (?:a|an|the))\b/i.test(query)
  const eligible = candidates.filter(memory => {
    const key = terms(memory.key)
    const nearbyPersonal = words.some((word, index) =>
      ['my', 'our', 'this'].includes(word) && words.slice(index + 1, index + 4).some(next => key.has(next)))
    const personal = nearbyPersonal || /\b(?:did|do|have) (?:i|we) (?:save|prefer|choose|pick|set|store|request|use)\b/i.test(query)
    if (generalLesson && !personal) return false
    if (personal) return true
    const styleRequest = /^\s*(?:please\s+)?(?:keep|make)\s+(?:(?:your|the)\s+)?(?:repl(?:y|ies)|responses?|answers?)\b/i.test(query)
    const styleKey = [...key].some(term => ['style', 'format', 'response'].includes(term))
    const locationQuestion = /^\s*where is the\b/i.test(query) && key.size === 2 && [...key].every(term => terms(query).has(term))
    return (styleRequest && styleKey) || locationQuestion ||
      [...terms(memory.value)].some(term => !commonTerms.has(term) && words.includes(term))
  })
  return rankWithAliases(query, eligible)
}

function requestGate(query: string, candidates: GateMemory[]): GateMemory[] {
  const accepted = new Set(contextGate(query, candidates))
  const queryTerms = terms(query)
  const howTo = /^\s*how (?:do|can|does) (?:i|we|one) (?:use|learn|build|write|create|implement)\b/i.test(query)
  const workspaceRequest = /\bthis (?:workspace|project)\b/i.test(query)
  const namedSetting = /^\s*(?:please\s+)?(?:name|show|list|tell me)\b/i.test(query)
  const reminder = /^\s*remind me\b/i.test(query)
  const applyPreferences = /^\s*(?:please\s+)?(?:apply|use|follow) (?:my|our)\b/i.test(query)
  const eligible = candidates.filter(memory => {
    const key = [...terms(memory.key)]
    const keyMatches = key.filter(term => queryTerms.has(term))
    if (howTo && !/\b(?:my|our)\s+\w+/i.test(query)) return false
    return accepted.has(memory) || (keyMatches.length > 0 && (
      (memory.workspace !== null && workspaceRequest) || reminder ||
      (memory.workspace !== null && namedSetting && keyMatches.length === key.length) ||
      (applyPreferences && keyMatches.length === key.length)
    ))
  })
  return rankWithAliases(query, eligible)
}

// Limit personal-setting requests to the setting phrases themselves. Topic
// words later in the request can describe the task without requesting a memory.
function personalSettingHeads(text: string): Set<string> | null {
  const match = text.match(/^(?:please\s+)?(?:use|apply|follow) (?:my|our)\s+(.+)$/
    ) ?? text.match(/^(?:what|which|where) (?:is|are) (?:my|our)\s+(.+)$/)
  if (!match) return null
  const phrase = match[1].split(/\b(?:to|for|in|on|of|about|with|that|which|should|do|did|is|are)\b|[?!.;,]/, 1)[0]
  const heads = phrase.split(/\band\b/).flatMap(part => {
    const words = normalize(part).match(/[\p{L}\p{N}]+/gu) ?? []
    return words.length ? [words[words.length - 1]] : []
  })
  return heads.length ? new Set(heads) : null
}

// Some personal-setting questions describe the subject indirectly, such as
// "What units should my measurements use?" Keep candidate matching tied to
// the named setting, so adjacent keys like response_format do not leak in.
function indirectSettingTerms(text: string): Set<string> | null {
  const shouldUse = text.match(/^(?:what|which)\s+(.+?)\s+should\s+my\s+(.+?)\s+(?:use|follow|have)\b/)
  const personalRecall = text.match(/^(?:what|which)\s+(.+?)\s+(?:do|did)\s+(?:i|we)\s+(?:use|prefer|choose|pick|set|store|request|save)\b/)
  const subject = shouldUse?.[1] ?? personalRecall?.[1]
  if (!subject) return null
  if (shouldUse && /\b(?:project|workspace)\b/.test(shouldUse[2])) return null
  const selectedTerms = terms(subject)
  return selectedTerms.size ? selectedTerms : null
}

// For an explicit project question, match the requested subject. Words such as
// "project" and "workspace" describe the audience and should not select facts.
function workspaceSubject(text: string): string[] | null {
  const question = text.match(/^(?:which|what|where)\s+(.+?)\s+(?:does|do|is|are|powers|runs)\b/)
    ?? text.match(/^(?:please\s+)?(?:name|show|list|tell me)\s+(?:the\s+)?(.+?)\s+(?:for|in|of)\s+(?:this|our) (?:workspace|project)\b/)
  if (!question) return null
  const subject = [...terms(question[1])].filter(term => !['the', 'this', 'our', 'project', 'workspace'].includes(term))
  return subject.length ? subject : null
}

function matchesWorkspaceSubject(memory: GateMemory, subject: string[]): boolean {
  if (memory.workspace === null) return false
  const key = terms(memory.key)
  const head = subject[subject.length - 1]
  return key.has(head) || (key.size === 1 && key.has(subject[0]))
}

// Handle explicit lists independently so the final subject cannot suppress
// earlier requested facts. Limit each match to workspace-scoped keys.
function workspaceFactList(text: string): string[][] | null {
  const match = text.match(/^(?:which|what)\s+(.+?)\s+(?:does|do)\s+(?:this|our)\s+(?:workspace|project)\s+(?:use|have)\b/)
  if (!match || !/\band\b/.test(match[1])) return null
  const subjects = match[1].split(/\band\b/).map(part => [...terms(part)].filter(term => term !== 'the'))
  return subjects.every(subject => subject.length > 0) ? subjects : null
}

/** Focused relevance gating, applied only to already selected candidates. */
export function rankWithFocusedMemoryGate(query: string, candidates: GateMemory[]): GateMemory[] {
  const text = normalize(query).toLowerCase().trim()
  // A first-person format question asks for the saved answer-format
  // preference. Keep it separate from response length and other settings.
  if (/^how should (?:i|we) (?:format|structure|organize) (?:my|our) responses?\b/.test(text)) {
    const formatMemories = candidates.filter(memory => terms(memory.key).has('format'))
    return rankWithAliases(query, formatMemories)
  }
  const mixed = text.match(/^(?:please\s+)?((?:use|apply|follow) (?:my|our) .+?)\s+to\s+(?:state|report|show|tell me)\s+(?:this|our) (?:workspace|project)['’]s\s+(.+?)[?.!]?$/)
  if (mixed) {
    const preference = rankWithFocusedMemoryGate(mixed[1], candidates)
    const fact = rankWithFocusedMemoryGate(`Which ${mixed[2]} does this workspace use?`, candidates)
    const selected = new Set([...preference, ...fact])
    return rankWithAliases(query, candidates.filter(memory => selected.has(memory)))
  }
  const subjects = workspaceFactList(text)
  if (subjects) {
    return rankWithAliases(query, candidates.filter(memory => subjects.some(subject => matchesWorkspaceSubject(memory, subject))))
  }
  // A deployment-location question often uses a verb instead of the saved
  // key's noun form. Match location keys without adding an LLM call.
  if (/^where is (?:this|our) (?:workspace|project) (?:deployed|hosted|located)\b/.test(text)) {
    const locations = candidates.filter(memory => memory.workspace !== null &&
      [...terms(memory.key)].some(term => ['region', 'location'].includes(term)))
    return rankWithAliases('deployment region location', locations)
  }
  if (/^how (?:do|can|does|to)\b/.test(text) && !/^how (?:do|did) (?:i|we) prefer\b/.test(text)) return []
  const indirectTerms = indirectSettingTerms(text)
  if (indirectTerms) {
    const matches = candidates.map(memory => ({ memory,
      overlap: [...terms(memory.key)].filter(term => indirectTerms.has(term)).length }))
      .filter(match => match.overlap > 0)
    if (matches.length) {
      const best = Math.max(...matches.map(match => match.overlap))
      const eligible = matches.filter(match => match.overlap === best).map(match => match.memory)
      return rankWithAliases(query, eligible)
    }
  }
  const recall = /\b(?:did|do|have|had) (?:i|we) (?:save|prefer|choose|pick|set|store|request|use|deploy)\b/.test(text)
    || /^remind me\b/.test(text)
  const instruction = /^(?:please\s+)?(?:use|apply|follow) (?:my|our)\b/.test(text)
    || /^(?:please\s+)?(?:keep|make) (?:your |the )?(?:response|replies|reply|answers?)\b/.test(text)
  const workspaceQuestion = /^(?:which|what|where|is)\b.*\b(?:this|our) (?:workspace|project)\b/.test(text)
    || /^(?:name|show|list|tell me)\b.*\bthis (?:workspace|project)\b/.test(text)
  const settingQuestion = /^(?:what|which|where|is|should)\b/.test(text)
    && (/\b(?:my|our)\b/.test(text)
      || /^(?:where is the|what is the) (?:deployment|project) (?:region|database)\b/.test(text)
      || /^should (?:measurements|responses) use\b/.test(text))
  const namedRequest = /^(?:please\s+)?(?:name|show|list|tell me)\b/.test(text)
  const valueQuestion = /^does (?:the|this|our)\b.*\buse\b/.test(text)
  const preferQuestion = /^how (?:do|did) (?:i|we) prefer\b/.test(text)
  if (!(recall || instruction || workspaceQuestion || settingQuestion || namedRequest || valueQuestion || preferQuestion)) return []
  const requested = new Set(requestGate(query, candidates))
  const queryTerms = terms(text)
  const heads = personalSettingHeads(text)
  const subject = workspaceQuestion && !recall && !instruction && !preferQuestion ? workspaceSubject(text) : null
  const eligible = candidates.filter(memory => (!subject || matchesWorkspaceSubject(memory, subject))
    && (!heads || [...terms(memory.key)].some(term => heads.has(term))) && (requested.has(memory)
    || (recall || instruction || workspaceQuestion || preferQuestion)
      && [...terms(memory.key)].some(term => queryTerms.has(term))
    || valueQuestion && [...terms(memory.key)].every(term => queryTerms.has(term))
      && [...terms(memory.value)].some(term => queryTerms.has(term))))
  return rankWithAliases(query, eligible)
}

export function memoryGateMode(value: string | undefined): MemoryGateMode {
  return value === 'shadow' || value === 'on' ? value : 'off'
}

/** Shadow mode measures the gate while returning the existing baseline. */
export function selectChatMemories(query: string, candidates: GateMemory[], mode: MemoryGateMode) {
  if (mode === 'off') return { memories: rankChatMemories(query, candidates), metrics: undefined }
  const started = performance.now()
  const gated = rankWithFocusedMemoryGate(query, candidates)
  const gateMs = performance.now() - started
  const baseline = mode === 'shadow' ? rankChatMemories(query, candidates) : undefined
  return {
    memories: mode === 'on' ? gated : baseline!,
    metrics: { mode, gateMs, baselineCount: baseline?.length ?? rankChatMemories(query, candidates).length, gatedCount: gated.length },
  }
}
