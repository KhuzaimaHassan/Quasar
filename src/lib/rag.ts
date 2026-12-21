import { buildChatInstructions } from "@/lib/chat-instructions";
import { db } from "@/lib/db";
import { documentDownloadPath } from "@/lib/document-links";

export interface RetrievedChunk {
  id: string;
  content: string;
  similarity: number;
  filename: string;
  chunkIndex: number;
  documentId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata: any;
}

export async function retrieveContext(
  workspaceId: string,
  query: string,
  onTiming?: (phase: 'ragDocumentCheckMs' | 'ragServiceRequestMs' | 'ragResponseParseMs' | 'ragQueryEmbeddingMs' | 'ragVectorSearchMs' | 'ragRerankMs' | 'ragDbPoolAcquireMs' | 'ragVectorSqlMs', durationMs: number) => void,
  onConnectionMode?: (mode: 'session_pooler' | 'transaction_pooler' | 'direct' | 'other') => void,
): Promise<RetrievedChunk[]> {
  try {
    // 1. Cheaply check if the workspace has any ready documents
    const checkStartedAt = performance.now()
    let readyDoc
    try {
      readyDoc = await db.document.findFirst({
        where: {
          workspaceId,
          status: "ready"
        },
        select: { id: true }
      })
    } finally {
      onTiming?.('ragDocumentCheckMs', performance.now() - checkStartedAt)
    }

    if (!readyDoc) {
      return [];
    }

    // 2. Call FastAPI
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    const fastApiUrl = process.env.FASTAPI_SERVICE_URL || "http://127.0.0.1:8000";

    if (!internalSecret) {
      console.warn("INTERNAL_SERVICE_SECRET is not set, skipping retrieval.");
      return [];
    }

    // Add a ~6 second timeout using AbortController.
    // Deliberate tradeoff: Render's free tier sleeps after 15 minutes, causing a 30-60s cold start.
    // We don't want to stall the user's active chat for a minute while waiting for the RAG service to wake up.
    // If it times out, we catch it, log it explicitly, and gracefully degrade so the chat proceeds without RAG context.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    const serviceStartedAt = performance.now()
    let response: Response
    try {
      response = await fetch(`${fastApiUrl}/retrieve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": internalSecret
        },
        body: JSON.stringify({ workspace_id: workspaceId, query, top_k: 5 }),
        signal: controller.signal
      })
    } finally {
      clearTimeout(timeoutId)
      onTiming?.('ragServiceRequestMs', performance.now() - serviceStartedAt)
    }

    if (!response.ok) {
      console.error("FastAPI /retrieve failed:", response.status, await response.text());
      return [];
    }

    const parseStartedAt = performance.now()
    const data = await response.json()
    onTiming?.('ragResponseParseMs', performance.now() - parseStartedAt)
    if (['session_pooler', 'transaction_pooler', 'direct', 'other'].includes(data?.db_connection_mode)) {
      onConnectionMode?.(data.db_connection_mode)
    }
    if (data?.timings_ms && typeof data.timings_ms === 'object') {
      const timingFields = [
        ['embedding_ms', 'ragQueryEmbeddingMs'],
        ['vector_search_ms', 'ragVectorSearchMs'],
        ['rerank_ms', 'ragRerankMs'],
        ['db_pool_acquire_ms', 'ragDbPoolAcquireMs'],
        ['db_query_ms', 'ragVectorSqlMs'],
      ] as const
      for (const [source, target] of timingFields) {
        const duration = data.timings_ms[source]
        if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) onTiming?.(target, duration)
      }
    }
    return data.chunks || [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    if (error.name === "AbortError") {
      console.warn("FastAPI /retrieve timed out (likely a cold start). Gracefully degrading RAG context for this message.");
    } else {
      console.error("Error during retrieveContext:", error);
    }
    return [];
  }
}

export function buildSystemPrompt(chunks: RetrievedChunk[], memories?: { key: string, value: string }[]): string {
  const basePrompt = buildChatInstructions();
  
  let prompt = basePrompt;

  if (memories && memories.length > 0) {
    prompt += "\n\nSaved memory entries (keys are labels; values are saved facts):\n";
    prompt += "Use an entry when it answers the user's question, even if the user describes it with different wording. Never guess a saved value that is not present in these entries.\n";
    for (const mem of memories) {
      prompt += `- ${mem.key}: ${mem.value}\n`;
    }
  }
  
  if (chunks && chunks.length > 0) {
    prompt += "\n\n<context>\n";
    for (const chunk of chunks) {
      prompt += `Source: ${chunk.filename}\n${chunk.content}\n\n`;
    }
    prompt += "</context>\n\nWhen answering, always mention which file your information came from based on the context above.";
  }

  return prompt;
}

export interface Citation {
  documentId: string;
  filename: string;
  url: string;
  similarity: number;
}

export async function resolveCitations(chunks: RetrievedChunk[]): Promise<Citation[]> {
  if (!chunks || chunks.length === 0) {
    return [];
  }

  // Deduplicate chunks by documentId, keeping the highest similarity for each document
  const topChunkPerDoc = new Map<string, RetrievedChunk>();
  for (const chunk of chunks) {
    const existing = topChunkPerDoc.get(chunk.documentId);
    if (!existing || chunk.similarity > existing.similarity) {
      topChunkPerDoc.set(chunk.documentId, chunk);
    }
  }

  const documentIds = Array.from(topChunkPerDoc.keys());

  // Batch query document names; storage capabilities are resolved on click.
  const documents = await db.document.findMany({
    where: {
      id: { in: documentIds }
    },
    select: {
      id: true,
      filename: true
    }
  });

  const citations: Citation[] = [];

  for (const doc of documents) {
    const chunk = topChunkPerDoc.get(doc.id);
    if (chunk) {
      citations.push({
        documentId: doc.id,
        filename: doc.filename,
        url: documentDownloadPath(doc.id),
        similarity: chunk.similarity
      });
    }
  }

  // Sort by similarity descending
  return citations.sort((a, b) => b.similarity - a.similarity);
}
