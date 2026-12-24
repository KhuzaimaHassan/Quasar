import { baseline, evaluate, normalize, rankWithAliases, type Scenario } from './memory-synonym-experiment';
import { holdoutCases, holdoutMemories } from './memory-holdout-data';
import { gateChallenge } from './memory-gate-challenge';
import { verificationCases, verificationMemories } from './memory-gate-verification';
import type { Memory } from './memory-relevance';

// Experimental only. Common topic words need a personal or workspace reference.
const commonTerms = new Set([
  'about', 'answer', 'answers', 'response', 'reply', 'concise', 'bullet', 'point', 'format',
  'style', 'tone', 'writing', 'language', 'default', 'preferred', 'prefer', 'editor', 'code',
  'database', 'engine', 'runtime', 'browser', 'test', 'framework', 'region', 'deployment',
  'units', 'measurement', 'measurements', 'workspace', 'project', 'saved', 'use',
]);

function terms(text: string) {
  return new Set((normalize(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length >= 3));
}

function hasPersonalReference(query: string) {
  return /\b(my|mine|our|ours)\b|\b(?:this|our) (?:workspace|project)\b|\b(?:did|do|have|had|should) (?:i|we) (?:save|prefer|use|choose|pick|set|store|deploy|request|run)\b|\b(?:i|we) (?:saved|prefer|use|chose|requested)\b/i.test(query);
}

export function rankWithGate(query: string, candidates: Memory[]): Memory[] {
  const queryTerms = terms(query);
  const personal = hasPersonalReference(query);
  const eligible = candidates.filter(memory => {
    const memoryTerms = terms(`${memory.key} ${memory.value}`);
    const overlap = [...queryTerms].filter(term => memoryTerms.has(term));
    return overlap.length > 0 && (personal || overlap.some(term => !commonTerms.has(term)));
  });
  return rankWithAliases(query, eligible);
}

// A less restrictive variant accepts a direct request for response style or an
// exact two-word memory key in a short question. Both remain experimental.
function rankWithBalancedGate(query: string, candidates: Memory[]): Memory[] {
  const queryTerms = terms(query);
  const personal = hasPersonalReference(query);
  const styleRequest = /^\s*(?:please\s+)?(?:keep|make)\s+(?:(?:your|the)\s+)?(?:repl(?:y|ies)|responses?|answers?)\b/i.test(query);
  const shortQuestion = normalize(query).toLowerCase().trim().match(/^(?:what|where) is the ([\p{L}\p{N}]+) ([\p{L}\p{N}]+)[?!.]?$/u);
  const eligible = candidates.filter(memory => {
    const keyTerms = [...terms(memory.key)];
    const memoryTerms = terms(`${memory.key} ${memory.value}`);
    const overlap = [...queryTerms].filter(term => memoryTerms.has(term));
    if (!overlap.length) return false;
    const styleKey = keyTerms.some(term => ['style', 'format', 'response'].includes(term));
    const exactKeyQuestion = shortQuestion && keyTerms.length === 2 &&
      keyTerms[0] === shortQuestion[1] && keyTerms[1] === shortQuestion[2];
    return personal || overlap.some(term => !commonTerms.has(term)) || (styleRequest && styleKey) || !!exactKeyQuestion;
  });
  return rankWithAliases(query, eligible);
}

// Refined after inspecting challenge failures. Requires a nearby personal
// reference and filters common teaching questions. Evaluate on fresh data next.
export function rankWithContextGate(query: string, candidates: Memory[]): Memory[] {
  const words: string[] = normalize(query).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const generalLesson = /^\s*(?:explain|teach|define|describe|how (?:do|can|does)|what is (?:a|an|the))\b/i.test(query);
  const eligible = candidates.filter(memory => {
    const key = terms(memory.key);
    const nearbyPersonal = words.some((word, index) =>
      ['my', 'our', 'this'].includes(word) && words.slice(index + 1, index + 4).some(next => key.has(next)));
    const personal = nearbyPersonal || /\b(?:did|do|have) (?:i|we) (?:save|prefer|choose|pick|set|store|request|use)\b/i.test(query);
    if (generalLesson && !personal) return false;
    if (personal) return true;
    const styleRequest = /^\s*(?:please\s+)?(?:keep|make)\s+(?:(?:your|the)\s+)?(?:repl(?:y|ies)|responses?|answers?)\b/i.test(query);
    const styleKey = [...key].some(term => ['style', 'format', 'response'].includes(term));
    const locationQuestion = /^\s*where is the\b/i.test(query) && [...key].length === 2 && [...key].every(term => terms(query).has(term));
    return (styleRequest && styleKey) || locationQuestion ||
      [...terms(memory.value)].some(term => !commonTerms.has(term) && words.includes(term));
  });
  return rankWithAliases(query, eligible);
}

// Extend the context gate for explicit workspace and saved-setting requests.
export function rankWithRequestGate(query: string, candidates: Memory[]): Memory[] {
  const accepted = new Set(rankWithContextGate(query, candidates));
  const queryTerms = terms(query);
  const howTo = /^\s*how (?:do|can|does) (?:i|we|one) (?:use|learn|build|write|create|implement)\b/i.test(query);
  const workspaceRequest = /\bthis (?:workspace|project)\b/i.test(query);
  const namedSetting = /^\s*(?:please\s+)?(?:name|show|list|tell me)\b/i.test(query);
  const reminder = /^\s*remind me\b/i.test(query);
  const applyPreferences = /^\s*(?:please\s+)?(?:apply|use|follow) (?:my|our)\b/i.test(query);
  const eligible = candidates.filter(memory => {
    const key = [...terms(memory.key)];
    const keyMatches = key.filter(term => queryTerms.has(term));
    if (howTo && !/\b(?:my|our)\s+\w+/i.test(query)) return false;
    return accepted.has(memory) || (keyMatches.length > 0 && (
      (memory.workspace !== null && workspaceRequest) || reminder ||
      (memory.workspace !== null && namedSetting && keyMatches.length === key.length) ||
      (applyPreferences && keyMatches.length === key.length)
    ));
  });
  return rankWithAliases(query, eligible);
}

// Experimental intent check. Generic topic/value matches alone do not establish
// that a user is asking about a saved setting.
export function rankWithFocusedGate(query: string, candidates: Memory[]): Memory[] {
  const text = normalize(query).toLowerCase().trim();
  // A tutorial question can contain "do I use" without asking for a saved fact.
  if (/^how (?:do|can|does|to)\b/.test(text) && !/^how (?:do|did) (?:i|we) prefer\b/.test(text)) return [];
  const recall = /\b(?:did|do|have|had) (?:i|we) (?:save|prefer|choose|pick|set|store|request|use|deploy)\b/.test(text)
    || /^remind me\b/.test(text);
  const instruction = /^(?:please\s+)?(?:use|apply|follow) (?:my|our)\b/.test(text)
    || /^(?:please\s+)?(?:keep|make) (?:your |the )?(?:response|replies|reply|answers?)\b/.test(text);
  const workspaceQuestion = /^(?:which|what|where|is)\b.*\b(?:this|our) (?:workspace|project)\b/.test(text)
    || /^(?:name|show|list|tell me)\b.*\bthis (?:workspace|project)\b/.test(text);
  const settingQuestion = /^(?:what|which|where|is|should)\b/.test(text)
    && (/\b(?:my|our)\b/.test(text)
      || /^(?:where is the|what is the) (?:deployment|project) (?:region|database)\b/.test(text)
      || /^should (?:measurements|responses) use\b/.test(text));
  const namedRequest = /^(?:please\s+)?(?:name|show|list|tell me)\b/.test(text);
  const valueQuestion = /^does (?:the|this|our)\b.*\buse\b/.test(text);
  if (!(recall || instruction || workspaceQuestion || settingQuestion || namedRequest || valueQuestion
    || /^how (?:do|did) (?:i|we) prefer\b/.test(text))) return [];
  const requested = new Set(rankWithRequestGate(query, candidates));
  const queryTerms = terms(text);
  const eligible = candidates.filter(memory => requested.has(memory)
    || (recall || instruction || workspaceQuestion || /^how (?:do|did) (?:i|we) prefer\b/.test(text))
      && [...terms(memory.key)].some(term => queryTerms.has(term))
    || valueQuestion && [...terms(memory.key)].every(term => queryTerms.has(term))
      && [...terms(memory.value)].some(term => queryTerms.has(term)));
  return rankWithAliases(query, eligible);
}

if (require.main === module) {
const scenarios: Scenario[] = holdoutCases.map(item => ({ rows: holdoutMemories, item }));
const plain = evaluate(scenarios, baseline);
const aliases = evaluate(scenarios, rankWithAliases);
const gated = evaluate(scenarios, rankWithGate);
const balanced = evaluate(scenarios, rankWithBalancedGate);
const challengeScenarios: Scenario[] = gateChallenge.map(item => ({ rows: holdoutMemories, item }));
const challengeAliases = evaluate(challengeScenarios, rankWithAliases);
const challengeStrict = evaluate(challengeScenarios, rankWithGate);
const challengeBalanced = evaluate(challengeScenarios, rankWithBalancedGate);
const contextual = evaluate(scenarios, rankWithContextGate);
const challengeContext = evaluate(challengeScenarios, rankWithContextGate);
const requestGate = evaluate(scenarios, rankWithRequestGate);
const challengeRequest = evaluate(challengeScenarios, rankWithRequestGate);
const verification: Scenario[] = verificationCases.map(item => ({ rows: verificationMemories, item }));
const verificationAliases = evaluate(verification, rankWithAliases);
const verificationContext = evaluate(verification, rankWithContextGate);
const verificationRequest = evaluate(verification, rankWithRequestGate);
console.table(holdoutCases.map((item, i) => ({
  case: item.name, expected: item.relevant.join(', '), baseline: plain.rows[i].selected.join(', '),
  aliases: aliases.rows[i].selected.join(', '), gated: gated.rows[i].selected.join(', '),
  balanced: balanced.rows[i].selected.join(', '),
  context: contextual.rows[i].selected.join(', '),
  request: requestGate.rows[i].selected.join(', '),
  aliasRecall: aliases.rows[i].recall ?? 'n/a', gatedRecall: gated.rows[i].recall ?? 'n/a',
  aliasExtra: aliases.rows[i].falsePositives, gatedExtra: gated.rows[i].falsePositives,
  balancedExtra: balanced.rows[i].falsePositives,
})));
console.log(JSON.stringify({ cases: scenarios.length, baseline: plain.summary, aliases: aliases.summary, gated: gated.summary, balanced: balanced.summary, context: contextual.summary, request: requestGate.summary,
  timing: 'Local synthetic filtering and ranking, including gate. Excludes database and model time.' }, null, 2));
console.table(gateChallenge.map((item, i) => ({ case: item.name, expected: item.relevant.join(', '),
  aliases: challengeAliases.rows[i].selected.join(', '), strict: challengeStrict.rows[i].selected.join(', '),
  balanced: challengeBalanced.rows[i].selected.join(', '), context: challengeContext.rows[i].selected.join(', '),
  request: challengeRequest.rows[i].selected.join(', ') })));
console.log(JSON.stringify({ challengeCases: gateChallenge.length, aliases: challengeAliases.summary,
  strict: challengeStrict.summary, balanced: challengeBalanced.summary, context: challengeContext.summary, request: challengeRequest.summary }, null, 2));
console.table(verificationCases.map((item, i) => ({ case: item.name, expected: item.relevant.join(', '),
  aliases: verificationAliases.rows[i].selected.join(', '), context: verificationContext.rows[i].selected.join(', '),
  request: verificationRequest.rows[i].selected.join(', ') })));
console.log(JSON.stringify({ verificationCases: verification.length, aliases: verificationAliases.summary,
  context: verificationContext.summary, request: verificationRequest.summary }, null, 2));
}
