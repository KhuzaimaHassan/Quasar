# Architecture

## Overview

Quasar separates the web application, its authenticated API layer, a Python AI backend, and shared data services. The Next.js application and API routes run on Vercel. FastAPI runs as a Docker service on Render and handles document ingestion, retrieval, and LangGraph agent runs. Both services use the shared Supabase PostgreSQL database; files are stored in Supabase Storage.

## System diagram

```text
Browser
  │ HTTPS / streamed chat responses
  ▼
Next.js application and API routes (Vercel)
  ├─ Clerk authentication, ownership checks, quotas, chat/model routing
  ├─ Document and attachment upload orchestration
  └─ Internal authenticated requests ───────────────┐
                                                    ▼
                                       FastAPI service (Render)
                                       ├─ Parse PDF/DOCX; local Tesseract OCR
                                       ├─ Chunk and Gemini-embed documents
                                       ├─ Hybrid retrieval: vector + BM25, RRF
                                       └─ LangGraph planner/coder/reviewer/executor
                                                    │
                 ┌──────────────────────────────────┴─────────────────────┐
                 ▼                                                        ▼
       Supabase PostgreSQL + pgvector                         Supabase Storage
       Prisma data + chunk embeddings                         Documents and files
```

## Application responsibilities

### Next.js frontend and API

The Next.js App Router serves the UI and API routes. The API authenticates requests with Clerk, verifies record ownership, applies durable per-user quotas in PostgreSQL, coordinates uploads, and routes chat requests to the selected provider. Chat streams through the Vercel AI SDK. Provider secrets and user BYOK keys stay server-side; user keys are encrypted at rest.

### FastAPI backend

FastAPI handles internal document ingestion and retrieval, Gemini text embeddings, and LangGraph agent execution. Next.js calls protected backend endpoints using the shared internal service secret. FastAPI uses `asyncpg` for its database operations. Shared tables and migrations are managed with Prisma; document vectors use the PostgreSQL `pgvector` extension.

### Data services

- **PostgreSQL** stores users, workspaces, conversations, documents, chunks, memories, API quotas, and agent-run indexes.
- **pgvector** stores 768-dimensional `gemini-embedding-001` vectors and performs cosine-distance search.
- **Supabase Storage** holds uploaded documents and workspace agent files. Signed URLs are issued through authenticated application routes.
- **LLM providers** include server-key Google Gemini and optional Anthropic/OpenAI/Groq BYOK models. Provider/model availability is deployment configuration, not a guarantee of service availability.
- **LangSmith** tracing is optional and sensitive values are redacted before tracing.

## Chat request flow

1. The browser submits UI messages to `POST /api/chat`.
2. Next.js authenticates the user, checks the conversation belongs to them, and applies the chat quota.
3. The current user message is persisted. The request ranks up to 100 eligible user-wide and active-workspace memories against the query and includes at most ten. It also retrieves workspace documents when available and includes at most the last 30 converted conversation messages. Chats without a workspace receive only user-wide memories.
4. Document retrieval embeds the query, obtains vector candidates above the configured similarity threshold, then combines vector and BM25 ranks with reciprocal rank fusion (RRF). There is no separate learned reranker model.
5. Next.js streams output from the model selected for the conversation and persists the resulting message, citations, completion state, and available token usage.

The 30-message cap is a count limit, not a token budget. There is no automatic context summarization or token-overflow retry. See [AI-Pipeline.md](AI-Pipeline.md) and [Memory.md](Memory.md).

## Document ingestion flow

1. The user uploads a PDF or DOCX through the Documents page. Next.js creates a document record and signed upload URL; the browser uploads bytes to Supabase Storage.
2. Next.js sends an authenticated ingestion request to FastAPI.
3. PyMuPDF extracts selectable PDF text. Pages containing images receive local Tesseract partial OCR. `python-docx` extracts paragraphs; Tesseract OCR is applied to supported raster images embedded in DOCX.
4. Extracted text is split with paragraph/sentence-aware token chunking and overlap.
5. Gemini `gemini-embedding-001` produces 768-dimensional vectors, stored with chunks in PostgreSQL/pgvector.
6. The document becomes `ready`, or `failed` with a surfaced error. Failed/stale documents can be manually retried; retry is not automatic.

OCR is text recognition, not image understanding. It does not send image bytes to a vision model. Direct chat image attachments are sent as model inputs; direct chat PDF/DOCX attachments remain downloadable and are not indexed by this ingestion pipeline. See [RAG.md](RAG.md).

## Agent execution

Agent requests use a FastAPI LangGraph graph: Planner → Coder → Reviewer. The reviewer can route back to the coder within a bounded revision count. Approved plans pause at a human approval interrupt; after approval the Executor writes to the workspace sandbox or selected GitHub repository. There is no Researcher node and arbitrary shell execution (`run_command`) is intentionally absent. LangGraph checkpoints hold graph state in PostgreSQL; `AgentRun` is an index and stores pending approval data, not every state snapshot. Checkpointing does not automatically restart a crashed worker. See [Agents.md](Agents.md).

## Deployment environments

| Environment | Frontend/API | FastAPI | Data |
|---|---|---|---|
| Local | `localhost:3000` | `localhost:8000` | Configured local or shared PostgreSQL and Supabase Storage |
| Vercel preview | Per-branch Vercel URL | Uses configured `FASTAPI_SERVICE_URL`, commonly the shared Render service | Configured shared Supabase services unless separately provisioned |
| Production | `https://qausar.vercel.app` | Render Docker web service | Supabase PostgreSQL/pgvector and Storage |

Vercel preview deployments do not automatically create an isolated backend or database. Follow [Deployment.md](Deployment.md) and [Environment-Setup.md](Environment-Setup.md) when configuring environments.

## Source references

- Chat: `src/app/api/chat/route.ts`, `src/lib/rag.ts`
- Upload and ingestion: `src/lib/queries/documents.ts`, `src/app/api/documents/`, `backend/routers/ingest.py`, `backend/core/parsing.py`
- Chunking, embedding, and retrieval: `backend/core/chunking.py`, `backend/core/embeddings.py`, `backend/core/retrieval.py`, `backend/core/reranking.py`
- Agents: `backend/agents/`, `backend/routers/agents_run.py`
- Deployment: `render.yaml`, `backend/Dockerfile`, `docs/Deployment.md`
