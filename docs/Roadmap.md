# Roadmap

## Current Milestones (v1.0)

| Milestone | Status | Target |
|-----------|--------|--------|
| M1 — Foundation (auth, DB, UI) | ✅ Done | Week 2 |
| M2 — Chat (streaming, BYOK, attachments, history) | ✅ Done | Week 4 |
| M3 — RAG (ingestion, embeddings, retrieval, citations) | ✅ Done | Week 7 |
| M4 — Memory (short + long-term) | ✅ Done | Week 9 |
| M5 — Agents (MCP + LangGraph) | ✅ Done | Week 12 |
| M6 — Production (evals, CI/CD) | ✅ Done | Week 14 |

Update statuses as you go: 🔲 Not started → 🔄 In progress → ✅ Done → ⚠️ Blocked

---

## v1.0 Feature Freeze

The following features are **in scope for v1.0**. Everything else goes below in the backlog.

- [x] Workspace-based project organisation
- [x] Streaming chat with Gemini as the default free model (optional user-provided Claude/GPT-4 keys via BYOK)
- [x] Document upload + RAG retrieval (PDF, DOCX → pgvector + BM25 re-ranking + citations)
- [x] Short-term conversation memory (M4 — planned)
- [x] Long-term user preference memory (M4 — planned)
- [x] MCP tool integrations (GitHub, filesystem) (M5)
- [x] LangGraph multi-agent pipeline (M5)
- [x] Production RAG evaluation suite (RAGAS 0.4.3 runner in evals/run_eval.py) (M6)
- [x] Token usage and estimated cost dashboard
- [x] Optional LangSmith tracing
- [x] Docker backend and GitHub Actions CI checks; backend deployment is Render auto-deploy from `main`

---

## v1.1 Backlog (Post-launch improvements)

These are improvements to existing features. Pick from this list once v1.0 is shipped and stable.

### RAG Improvements
- [ ] Codebase ingestion — parse and chunk code files by AST boundaries (function/class level)
- [x] Hybrid search — vector similarity + BM25 re-ranking via Reciprocal Rank Fusion (RRF) implemented in M3
- [ ] Cross-encoder re-ranking — replace RRF with sentence-transformers cross-encoder for higher precision
- [ ] Independent BM25 candidate retrieval with a relevance gate — the 2026-11-26 experiment found all 11 expected document sources, but also returned chunks for all 3 out-of-domain queries when lexical candidates were admitted independently.
- [ ] Document preview panel — show source document at the cited page when user clicks a citation
- [ ] Incremental re-ingestion — update only changed chunks when a document is re-uploaded
- [ ] Support for PPTX, XLSX, HTML, Markdown file types
- [ ] Codebase ingestion — parse and chunk code files by AST boundaries (function/class level)

### Known Gaps & Next Up (Milestone 6 Baseline Findings)
- **Retrieval threshold retuned to 0.65**: A paired read-only test on 2026-11-26 improved expected-source hit@5 from 6/11 at `0.70` to 10/11 at `0.65`, with 0/3 negative queries returning chunks. `0.60` also reached 10/11 but returned more candidates (2.43 vs. 1.79 per query on average). The four newly recovered gap cases achieved RAGAS faithfulness 1.0000, answer relevancy 0.8565, context precision 0.9375 and context recall 1.0000 at `0.65`; the `0.70` run returned no context for those cases. See [RAG threshold experiment](RAG.md#similarity-threshold).
- **One known retrieval gap remains**: `resume_teletabib` has a recorded target similarity of `0.5810`, below `0.65`. The threshold was not lowered further because `0.60` produced no additional expected-source hits in this test.
- **Independent BM25 still needs a relevance gate**: BM25-only and vector-plus-independent-BM25 each found 11/11 expected document sources but also returned chunks for all 3 negative queries. The current thresholded vector candidate path remains in place; tune lexical candidate admission before switching to independent hybrid retrieval.
- **Historical baseline**: The August 2026 RAGAS report recorded six known-gap cases and 0.0000 context precision/recall for that suite at the old `0.70` cutoff. Its three negative queries passed at that cutoff. See [`evals/results/eval_report_20260828_155553.md`](../evals/results/eval_report_20260828_155553.md).
- **Negative-Guardrail Refusal Accuracy**: The negative-guardrail suite (3 cases) currently passes 100% refusal accuracy, but an earlier baseline run caught one case where the pipeline answered instead of refusing — worth monitoring if that recurs.
- **Next Milestone Candidate**: Expand the golden set with more workspaces and negative queries, then evaluate page-aware citations and a calibrated independent lexical candidate source. The current `0.65` choice is based on this 14-query test workspace and should be rechecked as coverage grows.

### Chat
- [ ] Conversation branching — fork a conversation from any message
- [ ] System prompt editor — let users write and save custom system prompts per workspace
- [ ] Chat export — export conversation as Markdown or PDF
- [ ] Message reactions (thumbs up/down) for fine-tuning signal

### Memory
- [ ] Memory confidence decay — lower confidence of old memories not recently reinforced
- [ ] Memory import/export — JSON dump of all user memories
- [x] Workspace scoped memory alongside user-wide memory
- [x] Query relevance ranking and offline synthetic evaluation (`npm run eval:memory`)
- [ ] Evaluate improvements to paraphrase recall and older memory selection against the baseline

### Agents
- [ ] Figma MCP tool — "implement this component from Figma" workflow (a read-only helper exists; end-to-end agent integration remains future work)
- [ ] PostgreSQL MCP tool — run read-only SQL against user's own DB
- [ ] Browser MCP tool — web scraping, screenshot, form filling
- [ ] Human-in-the-loop approvals UI — explicit approve/reject before each tool call
- [ ] Agent templates — pre-built agent workflows (e.g., "PR review agent", "doc generation agent")

### Developer Experience
- [x] API key management UI — implemented in M2 as BYOK (Settings page, AES-256-GCM encrypted)
- [ ] Prompt playground — test prompts with different models and parameters side-by-side
- [ ] Cost alerts — notify user when monthly spend exceeds a threshold

---

## v2.0 Ideas (Future)

These are bigger features that require significant architectural work. Capture them here so they don't get lost.

### Voice Mode
Real-time voice conversation using Whisper (STT) and a TTS provider.
- Requires streaming audio pipeline — significantly more complex than text.
- Latency budget: < 800ms to first spoken word.
- Blocker: stable v1.0 first.

### Multi-user Workspaces
Allow multiple users to share a workspace (team collaboration).
- Requires row-level security on all workspace-scoped tables.
- Requires access control layer (owner, editor, viewer roles).
- Requires collaborative UI (presence indicators, live cursors in chat).

### Plugin System
Let third-party developers write MCP tools and publish them to a Quasar plugin directory.
- Requires plugin sandboxing (Deno or WASM).
- Requires a plugin marketplace UI.

### Self-Hosted Deployment
Docker Compose bundle that deploys the entire stack (Next.js + FastAPI + PostgreSQL + Redis) with a single command.
- Target users: companies with data residency requirements.

### Fine-tuning Pipeline
Allow users to fine-tune a model on their conversation history and documents.
- Requires significant ML infrastructure.
- Likely out of scope for a portfolio project.

---

## Won't Build (and Why)

| Feature | Reason |
|---------|--------|
| Mobile app | Web is sufficient for dev tooling; native adds major complexity |
| Real-time collaboration (Google Docs-style) | CRDT/OT is a large independent project |
| Video/audio file RAG | Transcription pipeline adds complexity without proportional learning value |
| Marketplace / monetisation | This is a portfolio project, not a startup |
