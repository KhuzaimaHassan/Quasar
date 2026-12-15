import { DefaultChatTransport } from 'ai'

/** The ID is transport state, not render state; each new request clears it. */
export function createChatTransport(
  conversationId: string,
  fetcher: typeof fetch = fetch,
) {
  let generationId: string | null = null
  let responseReceivedAt: number | null = null
  const transport = new DefaultChatTransport({
    api: '/api/chat', headers: { 'x-conversation-id': conversationId },
    fetch: async (input, init) => {
      generationId = null
      responseReceivedAt = null
      const response = await fetcher(input, init)
      generationId = response.headers.get('x-generation-id')
      responseReceivedAt = performance.now()
      return response
    },
  })
  return {
    transport,
    getGenerationId: () => generationId,
    getResponseReceivedAt: () => responseReceivedAt,
    resetResponse: () => { generationId = null; responseReceivedAt = null },
  }
}
