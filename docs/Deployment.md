# Deployment

## Overview

Quasar uses a split deployment:

| Service | Platform | Trigger |
|---------|----------|---------|
| Next.js frontend + API routes | Vercel | Push to `main` |
| FastAPI backend (RAG + agents) | Docker → Render (Free Tier) | Push to `main` (Render auto-deploy) |
| PostgreSQL + pgvector | Supabase | Managed |
| File storage | Supabase Storage | Managed |

---

## Environments

| Environment | Branch | URL |
|-------------|--------|-----|
| Local | any | `localhost:3000` / `localhost:8000` |
| Preview | feature branches | Vercel preview URL (auto-generated) |
| Staging | `develop` | `staging.quasar.app` (optional) |
| Production | `main` | `https://qausar.vercel.app` |

---

## Environment Variables

### Next.js (`.env.local`)

```env
# Clerk
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_...
CLERK_SECRET_KEY=sk_...
CLERK_WEBHOOK_SECRET=whsec_...

# Database
DATABASE_URL=postgresql://...
DIRECT_URL=postgresql://...

# Security & BYOK Encryption
ENCRYPTION_KEY=...
INTERNAL_SERVICE_SECRET=...

# AI providers
GOOGLE_GENERATIVE_AI_API_KEY=AIza...

# Vercel Cron authentication for stale memory-job recovery
CRON_SECRET=...

# Supabase
NEXT_PUBLIC_SUPABASE_URL=https://...supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJ...
SUPABASE_SERVICE_ROLE_KEY=eyJ...

# FastAPI service (internal)
FASTAPI_SERVICE_URL=http://localhost:8000   # or Render URL in production

# LangSmith (M6)
LANGCHAIN_API_KEY=ls_...
LANGCHAIN_PROJECT=quasar
LANGCHAIN_TRACING_V2=true
```

### FastAPI (`.env`)

```env
DATABASE_URL=postgresql://...
INTERNAL_SERVICE_SECRET=...
GOOGLE_API_KEY=...
GOOGLE_GENERATIVE_MODEL=gemini-3.5-flash-lite
SUPABASE_URL=https://...supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJ...
LANGCHAIN_API_KEY=ls_...
LANGCHAIN_PROJECT=quasar
LANGCHAIN_TRACING_V2=true
```

Never commit either file. Add to `.gitignore`. Set all variables in Vercel dashboard and GitHub Actions secrets.

The Next.js Google SDK reads `GOOGLE_GENERATIVE_AI_API_KEY`; FastAPI reads `GOOGLE_API_KEY`. Configure the appropriate name in each service rather than assuming environment variables are shared. `INTERNAL_SERVICE_SECRET` must match between Vercel and Render. PostgreSQL quotas replace the Upstash dependency (ADR-020); old Upstash environment values are no longer used.

Before this release, apply the additive quota migration with `npx prisma migrate deploy`. Vercel Preview does not apply production migrations automatically. Production Clerk keys must be scoped to Vercel's **Production** environment and use the matching production Clerk instance. `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` is embedded during the build, so changing it requires a fresh deployment; do not hardcode keys in application code.

### Memory protection release

The memory-protection code requires migration `20261116090000_protect_user_managed_memories`. Review/approve the release before changing a shared account database. Apply the committed additive migration with `npx prisma migrate deploy` against the intended database **before deploying the new code**, including a preview that uses that database. Do not use `migrate dev`, `db push` or a reset against production.

The memory-provenance code also requires `20261214110000_memory_provenance`. Review and apply it to the intended database before deploying code that reads/writes provenance. Existing rows receive `origin=legacy` and no source link; the migration does not invent or backfill source evidence. Preview deployments may share the configured database, so verify the target database explicitly.

Workspace memory also requires `20261219100000_memory_workspace_scope`. Apply it before deploying the workspace memory code. Existing rows remain user-wide. The migration adds the workspace relation and replaces the old uniqueness rule with separate indexes for user-wide and workspace rows. The offline relevance evaluation requires no migration.

The migration adds one Boolean column, defaults historical rows to protected and preserves values/confidence. CI verifies it in an isolated PostgreSQL service; a green migration job does not apply it to Supabase. Vercel builds do not apply it automatically either. Do not label the release live until the target migration, deployment and browser checks have all been recorded in [Fix History](Fix-History.md).

For review before rollout, use an isolated migrated test database or a clearly labeled local UI fixture. Keep the review branch unmerged until release approval. Leaving the additive column in place permits old code to run, but old code does not enforce protection against background overwrites.

For PR #128, the owner approved the additive migration on 2026-11-16. It ran in a temporary exact-branch preview build using the database connection already configured in Vercel. The guarded step pinned the reviewed SQL checksum, refused other pending/failed migrations, ran Prisma Migrate and verified history, protected legacy rows, and unchanged value/confidence fingerprints. Only Boolean verification results were logged; credentials were not revealed or exported.

The temporary deployment exclusion, build override and migration runner were removed after that successful migration. Normal preview and production builds do not retain an automatic migration hook. Future migrations still require the reviewed deployment ordering above. See [Fix History](Fix-History.md) and the PR's release verification for the actual preview/merge/production outcomes.

---

## Local Development

### Prerequisites

- Node.js 20+
- Python 3.11+
- Docker Desktop
- PostgreSQL (local or Supabase)

### Setup

```bash
# Clone
git clone https://github.com/your-username/quasar.git
cd quasar

# Frontend
npm install
cp .env.example .env.local
# fill in .env.local
npx prisma migrate dev

# Start Next.js
npm run dev

# Backend (in a separate terminal)
cd backend
python -m venv venv && source venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn main:app --reload --port 8000
```

### Docker Compose (local)

```yaml
# docker-compose.yml
version: '3.9'

services:
  postgres:
    image: pgvector/pgvector:pg16
    environment:
      POSTGRES_DB: quasar
      POSTGRES_USER: quasar
      POSTGRES_PASSWORD: quasar
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data

  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"

  fastapi:
    build: ./backend
    ports:
      - "8000:8000"
    env_file: ./backend/.env
    depends_on:
      - postgres
      - redis

volumes:
  pgdata:
```

```bash
docker compose up postgres redis  # Start dependencies
npm run dev                        # Start Next.js
cd backend && uvicorn main:app --reload  # Start FastAPI
```

---

## FastAPI Docker Image

```dockerfile
# backend/Dockerfile
FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

EXPOSE 8000

CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port $PORT"]
```

Build and test locally:

```bash
cd backend
docker build -t quasar-backend .
docker run -p 8000:8000 --env-file .env quasar-backend
```

---

## GitHub Actions CI/CD

### File structure

```
.github/
  workflows/
    ci.yml         # Runs on pull requests and pushes; Render deploys backend from main
```

### CI (`ci.yml`)

```yaml
name: CI

on:
  pull_request:
    branches: [main, develop]

jobs:
  frontend:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '20' }
      - run: npm ci
      - run: npm run lint
      - run: npm run type-check
      - run: npm run test

  backend:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with: { python-version: '3.11' }
      - run: pip install -r backend/requirements.txt
      - run: cd backend && ruff check .
      - run: cd backend && mypy .
      - run: cd backend && pytest
```

```

### Deploy to Render (Backend)

The backend is deployed using Render's Infrastructure-as-Code (IaC) with `render.yaml`. 

1. **`render.yaml`**: Defined in the root directory. It configures the Docker runtime, root directory (`backend`), health check path (`/health`), and required environment variables.
2. **PORT Binding**: Render injects a `$PORT` environment variable. The Dockerfile `CMD` uses `sh -c` to ensure this variable is expanded at runtime so the container binds to the correct port.
3. **Deployment**: Connect the GitHub repository in the Render Dashboard via the "Blueprint" flow. Render will auto-detect `render.yaml` and deploy on every push to `main`.
4. **Cold starts and request bounds**: Render's free instance can sleep while idle. Retrieval uses a bounded request and may gracefully continue without document context if the backend is unavailable. Ingestion uses one 150-second upstream deadline within the configured 180-second Vercel function budget; there are no automatic ingestion retries. Manual retry is available in Documents.

Vercel deployment is automatic — Vercel's GitHub integration handles it. No extra workflow needed for the frontend.

`vercel.json` schedules `/api/cron/memory-recovery` daily. Set a strong `CRON_SECRET` in Vercel Production; Vercel sends it as a Bearer authorization header for cron invocations. The endpoint rejects requests without the matching secret. Local deployments do not run Vercel Cron automatically. On Vercel Hobby, daily scheduling is the supported cadence; stale processing jobs become eligible after 15 minutes but may wait until the next scheduled invocation to be reclaimed.

---

## Database Migrations in Production

1. CI checks migration consistency; it does not apply migrations to Supabase.
2. Apply reviewed migrations to the intended database explicitly before deploying code that requires them.
3. Keep migrations backwards-compatible (no dropping columns while old code is live). For breaking changes, add → backfill → remove in separate releases.

---

## LangSmith Setup (M6)

```python
# In FastAPI startup
import langsmith
from langsmith import Client

client = Client()

# All LangChain/LangGraph calls are automatically traced
# when LANGCHAIN_TRACING_V2=true is set
```

Access traces at `https://smith.langchain.com/projects/quasar`.

---

## Monitoring

Per ADR-018, LangSmith serves as the primary observability layer for LLM calls, retrieval latency, and multi-step agent execution, superseding separate OpenTelemetry setup.

| Tool | What it monitors |
|------|-----------------|
| LangSmith | LLM call latency, token usage, retrieval & agent step traces (ADR-018) |
| Vercel Analytics | Frontend page load, Core Web Vitals |
| Render Metrics | CPU, memory, and logs for FastAPI container |

---

## Rollback Plan

- **Frontend**: Vercel keeps previous deployment — instant rollback from dashboard.
- **Backend**: Render keeps previous builds — trigger a rollback from the Render dashboard (Manual Deploy -> Deploy a previous commit).
- **Database**: Never run destructive migrations without a prior backup. Supabase provides daily automatic backups.

## Vercel and Supabase region alignment

Production Supabase is hosted in Mumbai (`ap-south-1`). Keep Vercel Functions in Mumbai (`bom1`) so chat requests and database calls avoid a cross-continent round trip. The root `vercel.json` pins the function region; this is a single region, as required by the Hobby plan. A new Vercel deployment is required for the setting to take effect. Confirm the deployed function region in Vercel project settings after deployment.

For serverless Prisma connections, `DATABASE_URL` should use the Supabase transaction pooler on port `6543` with `pgbouncer=true`. Keep `DIRECT_URL` configured for direct database access used by migrations. Do not change either connection string when aligning compute regions.

The persistent FastAPI service uses an asyncpg pool configured with `DATABASE_POOL_MIN_SIZE=1` and `DATABASE_POOL_MAX_SIZE=4` by default. Keep the total maximum across overlapping Render instances below the Supabase pooler's client limit. Supabase shared session mode (port `5432`) assigns a database connection to each client session; a rolling deploy can temporarily run old and new instances together. If adjusting the pool sizes in Render, budget for all instances and leave room for other clients. Do not raise the Supabase connection pool size to mask application over-allocation on the Nano plan.
