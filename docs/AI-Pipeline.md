# AI pipeline

Quasar's Next.js chat route authenticates the account, checks conversation ownership and quota, assembles context, streams model output and persists the result. Agent execution is separate; see [Agents.md](Agents.md).

## Models and defaults

| Model | Access and purpose |
|---|---|
| `gemini-3.5-flash-lite` | New-chat default and background model for memory extraction and titles; production response verified November 17. |
| `gemini-3.6-flash` | Optional server-key chat model; listed on Google's API Free tier. |
| `gemini-3.1-flash-lite` | Optional server-key chat model; listed on Google's API Free tier. |
| `gemini-2.5-pro` | Google BYOK option; scheduled provider routing/deprecation changes should be reviewed separately. |
| `claude-sonnet-5`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001` | Anthropic BYOK options. |
| `gpt-4o` | OpenAI BYOK option. |
| `openai/gpt-oss-20b` | Groq BYOK option; Groq's Free plan has request limits, while paid usage is billed by tokens. Quasar cannot determine the account's Groq plan, so its cost estimate is unavailable. |

Models are stored per conversation. Selecting a new-chat default does not rewrite existing conversations. Legacy IDs `gemini-1.5-flash`, `gemini-3.5-flash`, `gemini-3.8-flash` and `gemini-4-hydrogen` resolve to Flash-Lite at request time because the deployment's Google project previously returned provider errors for them. Gemini 3.6 Flash and 3.1 Flash-Lite are exposed as free-tier alternatives; free-tier listing does not guarantee access or quota on every Google project. `DEFAULT_MODEL_ID` and `BACKGROUND_MODEL_ID` remain independent. Premium options still require an encrypted user key, checked on the server as well as in the picker. There is no automatic fallback or replay of a failed generation.

Google lists free input/output tiers for the models above. This does not mean all Google features are free: grounding may be unavailable or separately limited, and actual model access depends on the configured Google project. See [Google's models](https://ai.google.dev/gemini-api/docs/models) and [pricing](https://ai.google.dev/gemini-api/docs/pricing).

Groq is configured through the OpenAI-compatible Chat Completions endpoint with the user's encrypted Groq BYOK key. `openai/gpt-oss-20b` is listed for Groq's Free plan with limits; the same model has token pricing on the Developer plan. Groq may change models and limits, so check [current models](https://console.groq.com/docs/models), [rate limits](https://console.groq.com/docs/rate-limits) and [billing](https://console.groq.com/docs/billing-faqs). Groq's older Llama free-tier model IDs have been deprecated; Quasar uses the current GPT-OSS 20B ID.

## Request and context

`src/app/api/chat/route.ts` accepts validated UI messages and obtains the model from the owned conversation, not an arbitrary request model. It persists the user turn before generation. An explicit retry may reuse only the latest owned matching user message.

The context contains:

1. A system instruction with the current UTC date and the lack of live web search.
2. Up to ten memories ranked against the current query from the 100 most recent eligible rows. Candidates include user-wide memories and memories from the active workspace, with confidence at least 0.7. Chats without a workspace use user-wide memories only.
3. Retrieved document chunks for the conversation's workspace, when available.
4. The request's conversation messages converted to model-message format, capped to the last 30 entries.

There is no implementation of a per-slot token budget or automatic context-overflow retry. The system instruction asks for complete sections, and requires current-events limitations instead of presenting recalled facts as verified latest news. Supplying today's date does not give a model live knowledge. Uploaded sources support their contents, not their continued currency.

Images sent as chat attachments are model inputs. PDF/DOCX chat attachments remain downloadable files; indexed document question answering uses Documents. See [RAG](RAG.md), [API](API.md) and [Memory](Memory.md).

## Streaming and completion status

The application uses `streamText`, `DefaultChatTransport` and `useChat` from the installed Vercel AI SDK. Provider retries are disabled. Google chat requests use low thinking effort. The generation signal is bounded to 75 seconds; the Next.js route maximum is 90 seconds. Chat does not impose a new small output-token cap. These bounds do not guarantee every long answer can finish in one request.

The client renders the provider's incoming stream directly; it does not add a character-by-character delay. Before the first text delta, the assistant shows a quiet `Thinking` status and caret instead of bouncing dots. While text is streaming, only message bubbles whose visible content or status changed need to rerender, and scroll-follow work is coalesced to one animation frame while preserving a reader's upward scroll position. The scroll container is not a live region, avoiding repeated announcements of the entire growing answer; the short generation statuses remain accessible.

`src/lib/chat-completion.ts` records one terminal outcome per request:

| Outcome | Saved behavior |
|---|---|
| `stop` | Completed assistant text and reported token usage. |
| `length` | Partial text with an output-limit notice. |
| `content-filter` | Partial text with a safety-filter notice; no dedicated Continue action. |
| Error, user stop, timeout | Preserve already received text with an incomplete notice; retain a retryable user-message error if no text arrived. |
| Other/unconfirmed finish | Preserve text with an explicit unconfirmed-completion notice. |

Saved assistant metadata includes `modelId`, `citations`, `completion` (`status`, `finishReason`, safe message) and `tokenUsageAvailable`. The response, conversation token increment and clearing of the corresponding user error commit in one transaction. Overlapping end/error/abort callbacks share a local settlement. In addition, model callbacks and the authenticated Stop endpoint compete under a database lock on the owned user message, keyed by a server-generated generation ID. Only an active generation may create its assistant row and increment tokens; later callbacks cannot overwrite a stopped answer or create a duplicate. No memory extraction is scheduled from an incomplete response.

A provider can report a normal stop for a semantically unfinished answer. This is not reliably detectable from a finish code. Historical replies have no completion metadata and are not retroactively labeled complete or incomplete. The exact cutoff cause of the originally reported answer is unknown.

## Stop persistence

A real serverless preview test showed that aborting browser fetch alone could leave only the question saved: cancellation did not reliably reach the worker's abort callback. The client therefore reads the server-generated `X-Generation-Id` response header and sends its visible partial text to `POST /api/conversations/:id/stop` **before** closing the local stream. The endpoint verifies account/conversation/generation ownership and bounds the text. It shares the same transactional generation claim as model completion. If completion won first, Stop preserves that completed answer; if Stop won, later callbacks are ignored. Citations and model identity come from the server's stored generation context, not the Stop payload.

The generation context is stored in existing user-message JSON metadata (`id`, `state`, `modelId`, `citations`); no migration is needed. States are `active`, `settled` and `failed`. A stop with no text marks the user turn failed/retryable without creating an empty assistant row. After reload, an active pending turn keeps a Stop control available. Retry cannot supersede an active or already settled generation. Stop has its own durable 60/minute account quota so exhausting ordinary chat quota does not immediately prevent stopping.

Stopping finalizes the saved response and closes its client stream; it does not guarantee immediate cancellation of provider computation in another serverless invocation. That worker remains bounded by its generation deadline. If Stop cannot be saved, the client displays a recovery error and leaves the stream running rather than discarding visible text. Before response headers or any text arrive, early local cancellation remains best effort; a subsequently saved pending turn can be stopped explicitly after refresh.

## Continue and retry

The latest saved assistant reply offers **Continue response**, including historical replies whose completion status is unknown. For a safety-filter outcome the dedicated continuation control is omitted. Continue is an explicit new user turn, preserves the original reply and asks the model to resume without repetition. It does not retry automatically, edit old text, replay tools or bypass provider filtering.

The client fetches saved history, confirms the same assistant reply is still latest, restores it into the SDK, and submits one continuation. A synchronous lock and in-flight state prevent repeated clicks while it is running. A changed conversation produces a visible message instead of continuing an older reply. After submission the client explicitly reconciles saved history, including when a quota failure left only an optimistic turn; failed refreshes retain the already loaded answer and show a recovery message. Continuations consume ordinary chat quota and can also fail or reach limits.

**Try again** is the existing recovery path for an orphaned user turn that received no saved assistant text. Error messages remain safe and readable after reopening the chat.

## Usage and observability

When reported, `usage.totalTokens` is saved and added to the conversation total. The displayed number is total usage, not an output-token limit. If an error/abort supplies no final usage, a zero placeholder avoids inventing a count, `tokenUsageAvailable=false` is recorded and the reply says usage is unavailable. Totals can therefore undercount interrupted provider work; they are not billing records.

LangSmith tracing is optional and degrades gracefully. With tracing enabled, each authenticated chat request produces a `chat-request-latency` server run and, after the browser reports its measurements, a `chat-client-experience` child run. Unauthenticated traffic is not sent to LangSmith. The server trace is emitted after generation callbacks finish, so LangSmith network calls do not block the first token or response stream. If tracing is disabled or fails, chat continues normally.

The traces contain bounded durations, outcome, safe model/provider labels, whether workspace retrieval was enabled, an attachment category, and counts for supplied history, retrieved chunks and memories. They do not contain prompts, message text, generated text, attachment content, filenames, credentials, conversation IDs or workspace IDs. One authenticated browser report is accepted per server-issued generation ID; the endpoint verifies the generation belongs to the signed-in user's conversation before associating the metric with its trace.

Server timing fields are durations in milliseconds:

| Field | Meaning |
|---|---|
| `authMs`, `rateLimitMs`, `userLookupMs`, `requestValidationMs`, `conversationLookupMs`, `messagePersistenceMs` | Request admission and durable user-turn setup. |
| `retrievalMs`, `ragDocumentCheckMs`, `ragServiceRequestMs`, `ragResponseParseMs`, `ragQueryEmbeddingMs`, `ragVectorSearchMs`, `ragDbPoolAcquireMs`, `ragVectorSqlMs`, `ragRerankMs` | Workspace RAG total, including the ready-document check, retrieval-service round trip and result parsing. Backend query-embedding, pool-acquisition, vector-SQL and RRF-rerank timings are returned by the authenticated FastAPI retrieval endpoint. These subphases are included within `ragVectorSearchMs`, `ragServiceRequestMs` and `retrievalMs`; do not add them to totals. |

When retrieval succeeds, `ragDbConnectionMode` records only a safe enum (`session_pooler`, `transaction_pooler`, `direct` or `other`) classified from the backend connection host/port. It never records the connection URL, username or password.
| `memoryLookupMs`, `citationResolutionMs`, `citationContextPersistenceMs`, `historyConversionMs`, `contextPreparationMs` | Context and citation preparation. `contextPreparationMs` includes its inner steps, so do not sum overlapping measurements as if they were independent. |
| `providerSetupMs`, `streamConstructionMs` | Key lookup/decryption/provider initialization and AI SDK stream construction. |
| `serverTimeToFirstTextMs` | Server request entry to the first model text delta. Includes request preparation and model startup. |
| `modelTimeToFirstTextMs` | Model stream start to the first text delta observed on the server. |
| `modelTotalMs`, `assistantPersistenceMs`, `memoryTriggerClaimMs`, `responsePersistenceMs`, `totalServerMs` | Model stream duration, assistant-row persistence, the optional memory-trigger claim, full terminal callback persistence, and request entry through generation callback persistence. |

The browser child run records `sendToResponseHeadersMs`, `sendToFirstVisibleTextMs` and `sendToResponseEndMs`. These begin at the send action, so image data-URL preparation before the request is included. The first-visible-text metric includes browser network delivery and rendering time. Early HTTP rejections that do not return a generation header have server measurements but cannot be paired with browser timings.

Use LangSmith's `chat-request-latency` and `chat-client-experience` runs to compare p50 and p95 by `modelId`, `provider`, `ragEnabled`, `attachmentCategory` and `outcome`. If server `retrievalMs` is high, compare `ragServiceRequestMs` with `ragQueryEmbeddingMs`, `ragVectorSearchMs`, `ragDbPoolAcquireMs`, `ragVectorSqlMs` and `ragRerankMs` to locate the backend cost. `ragVectorSearchMs` includes pool wait plus SQL execution and result conversion; the two subphases distinguish connection wait from database query time. If `modelTimeToFirstTextMs` is high, compare provider/model traces; if server timings are low but `sendToFirstVisibleTextMs` is high, investigate network delivery and browser rendering. Memory lookup and RAG retrieval run concurrently; their durations overlap and should not be summed. Memory extraction runs after the chat response and is measured separately in `memory-chat-extraction`, `memory-manual_retry-extraction` and `memory-scheduled_recovery-extraction` LangSmith runs. These traces identify where to investigate; they do not themselves reduce latency. They also do not include full prompt/token traces, intentionally.

## Verification and release

`tests/chat-completion.test.ts` exercises real SDK callbacks with synthetic provider streams for normal stop, output limit, content filtering, partial-stream error, user stop and timeout. It also checks single settlement, empty-failure recovery, safe metadata display and current-events instructions. The generation-store suite uses isolated PostgreSQL to test Stop versus late completion races, ownership, repeated stops, retained citations, empty-stop retry, active/settled retry rejection and transaction rollback. Other suites cover model validation, BYOK restrictions, history conversion, attachments, citations and protected memory writes.

Local mocked/fixture results, authenticated preview checks and production results must be reported separately in [Fix-History.md](Fix-History.md). A provider's free-tier documentation or a successful build does not by itself establish live access for this deployment.
