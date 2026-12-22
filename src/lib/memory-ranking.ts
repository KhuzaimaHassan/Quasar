export const MEMORY_CANDIDATE_LIMIT = 100;
export const CHAT_MEMORY_LIMIT = 10;

export type ChatMemory = { key: string; value: string };

const MEMORY_QUERY_STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'and', 'are', 'because', 'been', 'before', 'being', 'but',
  'can', 'could', 'did', 'does', 'doing', 'for', 'from', 'have', 'how', 'into', 'just', 'like',
  'make', 'more', 'most', 'not', 'our', 'should', 'some', 'than', 'that', 'their', 'them', 'then',
  'there', 'these', 'they', 'this', 'those', 'through', 'use', 'using', 'very', 'was', 'were', 'what',
  'when', 'where', 'which', 'while', 'who', 'will', 'with', 'would', 'your', 'you', 'the', 'nor',
  'yet', 'all', 'any', 'both', 'each', 'few', 'many', 'much', 'other', 'own', 'same', 'such', 'only',
  'too', 'now', 'why',
]);

function memoryTerms(text: string): Set<string> {
  return new Set((text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(term => term.length >= 3 && !MEMORY_QUERY_STOP_WORDS.has(term))
    .slice(0, 128));
}

/** Deterministic lexical baseline: unmatched memories are omitted from the prompt. */
export function rankChatMemories(query: string, candidates: readonly ChatMemory[], limit = CHAT_MEMORY_LIMIT): ChatMemory[] {
  const queryTerms = memoryTerms(query);
  if (queryTerms.size === 0 || limit <= 0) return [];

  return candidates
    .map((memory, index) => {
      const terms = memoryTerms(`${memory.key.replaceAll('_', ' ')} ${memory.value}`);
      let overlap = 0;
      for (const term of queryTerms) if (terms.has(term)) overlap += 1;
      const score = overlap === 0 ? 0 : overlap / Math.sqrt(queryTerms.size * terms.size);
      return { memory, index, score };
    })
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, Math.min(limit, CHAT_MEMORY_LIMIT))
    .map(({ memory }) => memory);
}
