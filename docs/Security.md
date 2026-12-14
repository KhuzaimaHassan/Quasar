# Security

## Overview

Quasar handles API keys, user data, and document uploads. This document covers the security practices in place across the stack.

---

## Authentication and Authorisation

### Authentication
User-facing protected Next.js API routes validate the Clerk session server-side. Public routes such as the Clerk webhook and internal FastAPI routes use their route-specific verification mechanisms; do not assume every route uses Clerk `auth()`.

```typescript
// Every API route starts with this
const { userId } = auth();
if (!userId) return new Response('Unauthorized', { status: 401 });
```

### Authorisation (ownership checks)
Every database query that accesses user data must include a `userId` filter. Never trust a resource ID from the client alone — always verify ownership.

```typescript
// WRONG — no ownership check
const workspace = await prisma.workspace.findUnique({ where: { id: params.id } });

// CORRECT — ownership enforced
const workspace = await prisma.workspace.findUnique({
  where: { id: params.id, userId: userId },  // userId from Clerk, not from client
});
if (!workspace) return new Response('Not found', { status: 404 });
```

Return 404 (not 403) when a resource belongs to another user — this avoids leaking the existence of other users' resources.

### Internal Service Trust Boundary (FastAPI)

FastAPI endpoints intended for internal calls validate `X-Internal-Secret` against `INTERNAL_SERVICE_SECRET`. Next.js authenticates the user and performs ownership checks before forwarding requests. The shared-secret check does not provide end-user authentication at FastAPI or by itself restrict network exposure; treat deployment/network exposure separately. Backend routes may also validate document and workspace state for their operations.

---

## API Keys

### How keys are stored
- **Anthropic and OpenAI API keys**: Environment variables only (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`). Never stored in the database. Never sent to the client.
- **User's GitHub OAuth token**: Never stored in Quasar's database. It is resolved fresh from Clerk per use via the `@clerk/nextjs` SDK.

### BYOK Key Storage
User-provided API keys for premium models are stored using application-level AES-256-GCM encryption. They are decrypted exclusively in-memory per-request, and are never returned to the client in plaintext. The frontend only receives masked previews (e.g., `sk-...wxyz`) for display.

### What never goes in the database
- Passwords (Clerk handles this)
- User API keys for Anthropic/OpenAI/Google/Groq
- Supabase service role key
- Any symmetric encryption keys

### .gitignore
Ensure `.env.local`, `.env`, `.env.production` are in `.gitignore`. Never commit secrets. Use `git-secrets` or `pre-commit` hooks to catch accidental key commits.

---

## Input Validation

All API route inputs are validated with **Zod** before reaching any database or LLM call.

```typescript
import { z } from 'zod';

const createWorkspaceSchema = z.object({
  name: z.string().min(1).max(100),
  settings: z.record(z.unknown()).optional().default({}),
});

const body = createWorkspaceSchema.safeParse(await req.json());
if (!body.success) return new Response(JSON.stringify(body.error), { status: 422 });
```

Never pass raw `req.body` or `req.json()` to Prisma without validation.

---

## File Upload Security

### Allowed file types
Only `application/pdf` and `application/vnd.openxmlformats-officedocument.wordprocessingml.document` (DOCX) are accepted. Validate MIME type server-side (not just the filename extension).

### Storage path scoping
Every uploaded file is stored under `workspaces/{workspace_id}/{uuid}-{filename}`. Presigned URLs are scoped to this path — users cannot upload to other workspaces' paths.

### File size limit
Cap uploads at 25 MB on the Supabase Storage bucket policy. Return a clear error if the file exceeds the limit.

---

## MCP Tool Safety

The filesystem tool (`backend/tools/filesystem.py`) stores workspace files through Supabase Storage. It validates workspace-relative paths and rejects traversal and absolute paths. It does not execute arbitrary shell commands.

The `run_command` tool is intentionally not implemented. Running an unisolated shell in the shared FastAPI container would weaken security; per-run container isolation is outside the current deployment design. GitHub and filesystem tools are called through the agent's approval flow.

---

## Agent Safety Constraints

Agents can take real-world actions (commit to GitHub, write files). Safety constraints:

- **Human approval gate** before the Executor performs its planned file writes or GitHub changes.
- **Max 20 tool calls per agent run** — prevent runaway agents.
- **5-minute timeout on all agent runs**.
- **Reviewer node** validates code before Executor runs it.
- **Logging** — every tool call is stored in `agent_runs.tool_calls` for audit.

---

## Data Privacy

### What is stored
- Conversation history (messages) — stored in PostgreSQL.
- Uploaded documents and their chunks — stored in Supabase Storage and PostgreSQL.
- Long-term memories (extracted facts) — stored in PostgreSQL.
- LLM call traces — sent to LangSmith.

### User data deletion
Provide a "delete my account" flow that removes:
1. All messages
2. All conversations
3. All documents and their storage files
4. All chunks
5. All memories
6. The user record

Cascade deletes are set in Prisma schema so deleting the `users` record removes all related data.

### LangSmith data
LLM traces (including message content) are sent to LangSmith. For a portfolio project this is acceptable. For a production system with user data, review LangSmith's data retention policy or use a self-hosted alternative (Langfuse).

Memory provenance links an extracted row to an owned persisted user message; it does not duplicate the evidence quote into the Memory table. The source-view endpoint checks both memory ownership and conversation ownership, returns the source only on request, and disables caching. Optional memory traces in LangSmith contain aggregate counts, timings, outcomes and safe error classes. They exclude source text, extracted values, evidence quotes, and direct user/conversation/message identifiers. LangSmith remains an external service; disabling tracing with `LANGCHAIN_TRACING_V2` prevents these memory runs from being sent.

---

## Rate Limiting

Apply rate limits on:
- `POST /api/chat` — 20 requests per minute per user
- `POST /api/documents/upload-url` — 10 uploads per hour per user
- `POST /api/agents/run` — 5 agent runs per hour per user

The current implementation stores hashed user quota buckets in PostgreSQL and updates them atomically (ADR-020). Upstash is not used at runtime. The following is historical implementation guidance only and is not current:

```typescript
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

const ratelimit = new Ratelimit({
  redis: Redis.fromEnv(),
  limiter: Ratelimit.slidingWindow(20, '1 m'),
});

const { success } = await ratelimit.limit(userId);
if (!success) return new Response('Too many requests', { status: 429 });
```

---

## CORS

The Next.js API routes are only called from the same origin (same Vercel deployment). CORS headers are not needed for Next.js routes.

The FastAPI service is internal (not public-facing). Configure it to only accept requests from the Next.js service's IP in production. In local dev, allow `localhost:3000`.

---

## Dependency Security

- Run `npm audit` as part of CI.
- Run `pip install safety && safety check` for the FastAPI service in CI.
- Enable Dependabot on the GitHub repo for automated dependency update PRs.
- Keep direct dependencies minimal — each extra dependency is an attack surface.
