"use client";

import { use, useMemo, useRef, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useChat } from "@ai-sdk/react";
import { createChatTransport } from "@/lib/chat-transport";
import { MessageList } from "@/components/chat/MessageList";
import { ChatInput } from "@/components/chat/ChatInput";
import { useMessages, useConversation } from "@/lib/queries/conversations";
import { toInitialMessages, getMessageText, getChatErrorMessage } from "@/lib/chat-utils";
import { TokenBadge } from "@/components/chat/TokenBadge";
import { ModelSwitcher } from "@/components/chat/ModelSwitcher";
import type { UploadedAttachment, PersistedAttachment } from "@/lib/attachment-types";
import { isImageMimeType } from "@/lib/attachment-types";
import { useApiKeys } from "@/lib/queries/api-keys";
import { Provider } from "@/lib/models";
import { useWorkspace } from "@/components/providers/workspace-provider";
import { useWorkspaces } from "@/lib/queries/workspaces";
import { AgentPanel } from "@/components/agents/AgentPanel";
import Link from "next/link";
import { ConversationQueryError } from "@/lib/queries/conversations";
import { CONTINUE_RESPONSE_PROMPT } from "@/lib/chat-completion";

export default function DynamicChatPage({ params }: { params: Promise<{ id: string }> }) {
  // Unwrap the Promise params for Client Components in Next.js 15+
  const resolvedParams = use(params);
  const conversationId = resolvedParams.id;

  const { data: persistedMessages = [], isLoading, error, refetch } = useMessages(conversationId);

  // Mount the actual chat only when initial messages are loaded, so useChat initializes correctly
  if (isLoading) {
    return (
      <div className="flex h-full w-full min-w-0 overflow-hidden">
        <div className="flex flex-1 items-center justify-center bg-muted/10">
          <span role="status" aria-label="Loading conversation" className="w-6 h-6 border-4 border-primary border-t-transparent rounded-full animate-spin"></span>
        </div>
      </div>
    );
  }

  // Keep already loaded text visible when a background/continuation refresh fails.
  if (error && persistedMessages.length === 0) {
    const isNotFound = error instanceof ConversationQueryError && error.status === 404;
    return (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
        <h1 className="text-xl font-semibold">{isNotFound ? 'Conversation not found' : 'Unable to load conversation'}</h1>
        <p className="text-sm text-muted-foreground">
          {isNotFound ? 'This conversation does not exist or is not available to your account.' : 'Your messages could not be loaded. Please try again.'}
        </p>
        {isNotFound ? (
          <Link href="/chat" className="text-primary underline">Back to chats</Link>
        ) : (
          <button type="button" onClick={() => refetch()} className="text-primary underline">Try again</button>
        )}
      </div>
    );
  }

  return <ChatContainer key={conversationId} conversationId={conversationId} persistedMessages={persistedMessages} />;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ChatContainer({ conversationId, persistedMessages }: { conversationId: string, persistedMessages: any[] }) {
  const clientLatencyRef = useRef<{
    startedAt: number;
    generationId?: string;
    responseHeadersAt?: number;
    firstVisibleTextAt?: number;
  } | null>(null);
  const { transport, getGenerationId, getResponseReceivedAt, resetResponse } = useMemo(
    () => createChatTransport(conversationId),
    [conversationId],
  );

  const initMsgs = useMemo(() => toInitialMessages(persistedMessages), [persistedMessages]);

  // Track attachments sent with each message for optimistic rendering
  // Maps a "send index" to the attachments for that send
  const [pendingAttachments, setPendingAttachments] = useState<PersistedAttachment[]>([]);
  const [isContinuing, setIsContinuing] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const stopLock = useRef(false);
  const [continuationError, setContinuationError] = useState<string | null>(null);
  const continuationLock = useRef(false);
  const [requestStartCount, setRequestStartCount] = useState(persistedMessages.length);

  const { messages, setMessages, sendMessage, regenerate, clearError, stop, status, error } = useChat({
    transport,
    messages: initMsgs,
  });

  // Measure from the user's send action through the first rendered text and stream end.
  // Only bounded durations and the server-issued generation ID leave the browser.
  useEffect(() => {
    const current = clientLatencyRef.current;
    const responseReceivedAt = getResponseReceivedAt();
    if (current && current.responseHeadersAt === undefined && responseReceivedAt !== null) {
      current.generationId = getGenerationId() ?? undefined;
      current.responseHeadersAt = responseReceivedAt;
    }
    if (!current || current.responseHeadersAt === undefined) return;

    if (current.firstVisibleTextAt === undefined) {
      const activeAssistant = [...messages].reverse().find(message =>
        message.role === 'assistant' && !persistedMessages.some(saved => saved.id === message.id),
      );
      if (activeAssistant && getMessageText(activeAssistant).length > 0) {
        current.firstVisibleTextAt = performance.now();
      }
    }

    if ((status === 'ready' || status === 'error') && current.generationId) {
      const completedAt = performance.now();
      const payload = {
        generationId: current.generationId,
        sendToResponseHeadersMs: Math.max(0, Math.round(current.responseHeadersAt - current.startedAt)),
        sendToFirstVisibleTextMs: current.firstVisibleTextAt === undefined
          ? null
          : Math.max(0, Math.round(current.firstVisibleTextAt - current.startedAt)),
        sendToResponseEndMs: Math.max(0, Math.round(completedAt - current.startedAt)),
        outcome: status === 'error' ? 'error' as const : current.firstVisibleTextAt === undefined ? 'empty' as const : 'stream_ended' as const,
      };
      clientLatencyRef.current = null;
      void fetch('/api/observability/chat-latency', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(() => undefined);
    }
  }, [getGenerationId, getResponseReceivedAt, messages, persistedMessages, status]);

  // Sync useChat's internal state with the DB when not streaming.
  // This prevents duplicates because useChat assigns temporary client-side IDs to new messages,
  // which won't match the new Prisma UUIDs once they are persisted and refetched.
  const lastSyncedMessages = useRef(persistedMessages);
  useEffect(() => {
    if ((status === 'ready' || status === 'error') && lastSyncedMessages.current !== persistedMessages) {
      setMessages(toInitialMessages(persistedMessages));
      lastSyncedMessages.current = persistedMessages;
    }
  }, [persistedMessages, status, setMessages]);

  const queryClient = useQueryClient();
  const prevStatusRef = useRef(status);

  useEffect(() => {
    const wasActive = prevStatusRef.current === 'streaming' || prevStatusRef.current === 'submitted';
    if (wasActive && (status === 'ready' || status === 'error')) {
      setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ['conversation', conversationId] });
        queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
        queryClient.invalidateQueries({ queryKey: ['conversations'] });
      }, 500);

      // Additional invalidations to catch background LLM operations (e.g., auto-naming)
      // which may take a few seconds to complete on the server after the stream ends.
      setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ['conversation', conversationId] });
        queryClient.invalidateQueries({ queryKey: ['conversations'] });
      }, 3000);
    }
    prevStatusRef.current = status;
  }, [status, conversationId, queryClient]);

  const hasPendingGeneration = persistedMessages.at(-1)?.role === 'user' &&
    persistedMessages.at(-1)?.metadata?.generation?.state === 'active';
  const isSending = status === 'submitted' || status === 'streaming' || isContinuing || isStopping || hasPendingGeneration;

  const handleSend = async (content: string, attachments: UploadedAttachment[]) => {
    resetResponse();
    clientLatencyRef.current = { startedAt: performance.now() };
    setRequestStartCount(persistedMessages.length);
    // Separate images (have .file) from non-images
    // PDF/DOCX chat attachments are downloadable files; document Q&A uses workspace indexing.
    const imageAttachments = attachments.filter(a => isImageMimeType(a.mimeType) && a.file);
    const allAttachmentMeta: PersistedAttachment[] = attachments.map(a => ({
      id: a.id,
      filename: a.filename,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      storagePath: a.storagePath,
      url: a.url,
    }));

    // Store attachments for optimistic rendering
    setPendingAttachments(allAttachmentMeta);

    // Build FileUIPart[] for images so the model can actually see them
    const fileParts: Array<{ type: 'file'; mediaType: string; url: string; filename: string }> = [];
    for (const img of imageAttachments) {
      // Convert the File to a data URL for the AI SDK
      const dataUrl = await fileToDataUrl(img.file!);
      fileParts.push({
        type: 'file',
        mediaType: img.mimeType,
        url: dataUrl,
        filename: img.filename,
      });
    }

    // Call sendMessage with text + files (images only), and pass attachment metadata via body
    if (fileParts.length > 0) {
      sendMessage(
        { text: content || ' ', files: fileParts },
        { body: { conversationId, attachments: allAttachmentMeta } }
      );
    } else {
      sendMessage(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { text: content, files: undefined } as any,
        { body: { conversationId, attachments: allAttachmentMeta.length > 0 ? allAttachmentMeta : undefined } }
      );
    }
  };

  // We filter out any messages from useChat that are already persisted in the database.
  const draftMessages = messages
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((msg: any) => !persistedMessages.some((p: any) => p.id === msg.id))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((msg: any, index: number, array: any[]) => {
      const isLast = index === array.length - 1;
      const isStreamingMessage = isLast && msg.role === 'assistant' && status === 'streaming';

      // For user draft messages, attach the pending attachments from this send
      const attachments = msg.role === 'user' ? pendingAttachments : undefined;

      return {
        id: msg.id,
        role: msg.role,
        content: getMessageText(msg),
        createdAt: msg.createdAt ? new Date(msg.createdAt).toISOString() : new Date().toISOString(),
        isPending: false,
        isStreaming: isStreamingMessage,
        attachments,
      };
    });

  // Vercel AI SDK appends the assistant message when the stream begins.
  // Inject an accessible pre-first-token status while the request is active.
  const lastMessage = draftMessages.length > 0 ? draftMessages[draftMessages.length - 1] : persistedMessages[persistedMessages.length - 1];
  if (isSending && lastMessage?.role === 'user') {
    draftMessages.push({
      id: 'optimistic-pending',
      role: 'assistant',
      content: '',
      createdAt: new Date().toISOString(),
      isPending: true,
      isStreaming: false,
      attachments: undefined,
    });
  }

  // Surface any errors gracefully in the UI instead of hanging silently
  const savedPartialForThisRequest = persistedMessages.length > requestStartCount &&
    persistedMessages.at(-1)?.role === 'assistant' &&
    persistedMessages.at(-1)?.metadata?.completion?.status === 'incomplete';
  if (error && !persistedMessages.at(-1)?.metadata?.generationError && !savedPartialForThisRequest) {
    draftMessages.push({
      id: 'error-stub',
      role: 'assistant',
      content: `Error: ${getChatErrorMessage(error.message || 'Something went wrong.')}`,
      createdAt: new Date().toISOString(),
      isPending: false,
      isStreaming: false,
      attachments: undefined,
    });
  }

  const handleRetry = () => {
    if (persistedMessages.length > 0) {
      const lastMsg = persistedMessages[persistedMessages.length - 1];
      if (lastMsg.role === 'user' && lastMsg.content) {
        resetResponse();
        clientLatencyRef.current = { startedAt: performance.now() };
        setRequestStartCount(persistedMessages.length);
        clearError();
        setMessages(toInitialMessages(persistedMessages));
        regenerate({ body: { conversationId, retryMessageId: lastMsg.id } });
      }
    }
  };

  const handleContinue = async (messageId: string) => {
    if (isSending || continuationLock.current) return;
    continuationLock.current = true;
    setIsContinuing(true);
    setContinuationError(null);
    let submitted = false;
    const loadHistory = () => queryClient.fetchQuery({
      queryKey: ['messages', conversationId],
      queryFn: async () => {
        const res = await fetch(`/api/conversations/${conversationId}/messages`);
        if (!res.ok) throw new Error('Unable to load the saved response. Please try again.');
        return res.json();
      },
      staleTime: 0,
    });
    try {
      // Use saved history, including the partial answer, instead of a stale SDK draft.
      const history = await loadHistory();
      if (history.at(-1)?.id !== messageId || history.at(-1)?.role !== 'assistant') {
        throw new Error('This conversation changed. Continue its latest response instead.');
      }
      clearError();
      setRequestStartCount(history.length);
      setPendingAttachments([]);
      setMessages(toInitialMessages(history));
      submitted = true;
      resetResponse();
      clientLatencyRef.current = { startedAt: performance.now() };
      await sendMessage({ text: CONTINUE_RESPONSE_PROMPT }, { body: { conversationId } });
    } catch (err) {
      setContinuationError(err instanceof Error ? getChatErrorMessage(err.message) : 'Unable to continue this response.');
    } finally {
      // A rejected request may leave an optimistic user turn in the SDK even
      // when the database is unchanged and React Query reuses its cached array.
      if (submitted) {
        try {
          setMessages(toInitialMessages(await loadHistory()));
        } catch {
          setContinuationError('Unable to refresh saved messages. Reload before continuing.');
        }
      }
      continuationLock.current = false;
      setIsContinuing(false);
    }
  };

  const handleStop = async () => {
    if (stopLock.current) return;
    const pending = persistedMessages.at(-1);
    const generationId = getGenerationId() ||
      (pending?.role === 'user' && pending.metadata?.generation?.state === 'active' ? pending.metadata.generation.id : null);
    // Before response headers arrive there is no received text to preserve.
    if (!generationId) { await stop(); return; }
    stopLock.current = true;
    setIsStopping(true);
    setContinuationError(null);
    try {
      const last = messages.at(-1);
      const text = last?.role === 'assistant' ? getMessageText(last) : '';
      const response = await fetch(`/api/conversations/${conversationId}/stop`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generationId, text }),
      });
      if (!response.ok) throw new Error(getChatErrorMessage(await response.text()));
      // Save first: aborting fetch alone does not reliably reach a serverless worker.
      await stop();
      const saved = await queryClient.fetchQuery({
        queryKey: ['messages', conversationId], staleTime: 0,
        queryFn: async () => {
          const res = await fetch(`/api/conversations/${conversationId}/messages`);
          if (!res.ok) throw new Error('The stop was saved, but messages could not be refreshed. Reload this chat.');
          return res.json();
        },
      });
      setMessages(toInitialMessages(saved));
      queryClient.invalidateQueries({ queryKey: ['conversation', conversationId] });
    } catch (err) {
      setContinuationError(err instanceof Error ? err.message : 'Unable to save the stopped response. Please try again.');
    } finally {
      stopLock.current = false;
      setIsStopping(false);
    }
  };

  return (
    <div className="flex h-full w-full min-w-0 overflow-hidden">
      <div className="flex flex-1 flex-col min-w-0 bg-muted/10 h-full relative">
        <ChatHeader conversationId={conversationId} />
        <MessageList draftMessages={draftMessages} persistedMessages={persistedMessages} onRetry={handleRetry} onContinue={handleContinue} onStopPending={handleStop} isSending={isSending} />
        {continuationError && <p role="alert" className="px-4 py-2 text-sm text-destructive">{continuationError}</p>}
        <ChatInput onSend={handleSend} isSending={isSending} onStop={handleStop} canStop={!isStopping && (status === 'submitted' || status === 'streaming' || hasPendingGeneration)} conversationId={conversationId} />
      </div>
    </div>
  );
}

/** Convert a File to a data URL string */
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function ChatHeader({ conversationId }: { conversationId: string }) {
  const { data: conversation } = useConversation(conversationId);
  const { data: apiKeys } = useApiKeys();
  const { activeWorkspace, setActiveWorkspace } = useWorkspace();
  const { data: workspaces } = useWorkspaces();
  
  const lastSyncedConversationId = useRef<string | null>(null);

  // Force workspace synchronization on direct navigation or refresh.
  // We use a ref to ensure this only happens once per conversation ID,
  // preventing a race condition where it fights the WorkspaceSwitcher during navigation.
  useEffect(() => {
    if (conversation?.workspaceId && workspaces?.length) {
      if (lastSyncedConversationId.current !== conversation.id) {
        if (activeWorkspace?.id !== conversation.workspaceId) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const correctWorkspace = workspaces.find((w: any) => w.id === conversation.workspaceId);
          if (correctWorkspace) {
            setActiveWorkspace(correctWorkspace);
          }
        }
        lastSyncedConversationId.current = conversation.id;
      }
    }
  }, [conversation?.id, conversation?.workspaceId, workspaces, activeWorkspace?.id, setActiveWorkspace]);

  if (!conversation) return null;

  const availableProviders = (apiKeys?.map((k: { provider: string }) => k.provider) || []) as Provider[];

  return (
    <header className="@container px-3 sm:px-4 py-2.5 sm:py-3 border-b bg-background/50 backdrop-blur-sm shrink-0 z-10 relative min-w-0">
      <div className="flex flex-col gap-2.5 @3xl:flex-row @3xl:items-center @3xl:justify-between @3xl:gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-xs sm:text-sm font-semibold text-foreground truncate" title={conversation.title || 'New Conversation'}>
            {conversation.title || 'New Conversation'}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0">
          <AgentPanel conversationId={conversationId} workspaceId={conversation.workspaceId} />
          <ModelSwitcher
            conversationId={conversationId}
            currentModel={conversation.model}
            availableProviders={availableProviders}
          />
          <TokenBadge conversationId={conversationId} />
        </div>
      </div>
    </header>
  );
}
