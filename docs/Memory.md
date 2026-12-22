# Memory

Quasar uses the last 30 messages as short-term conversation context and stores long-term memories in PostgreSQL. A long-term memory has a category (`preference`, `project`, `style`, or `fact`) and an independent audience: user-wide or one workspace. User-wide memories are available in every chat owned by the user; workspace memories are available only in that workspace. See [fix history](Fix-History.md) for repairs and [ADR-024](Decisions.md#adr-024-user-managed-memories-take-precedence-over-extraction) for the protection policy.

## Extraction and retrieval

After a successful chat response, background extraction is eligible on every fifth persisted user turn in that conversation. The server counts only user rows in the authenticated conversation, ordered by creation time and ID; client request history length does not control the trigger. A transaction locks the user-message row and writes a trigger marker into its metadata, so concurrent completions or retries cannot claim extraction twice for that turn. Incomplete model responses do not trigger extraction. When claimed, extraction loads up to the latest 50 persisted user messages from the authenticated conversation; client-provided assistant messages are not accepted as evidence for user memories. The extractor asks for durable user facts in four categories:

| Scope | Example key/value |
|---|---|
| `preference` | `language: TypeScript` |
| `project` | `stack: Next.js + FastAPI` |
| `style` | `comments: minimal` |
| `fact` | `role: Data Engineer` |

The extractor uses the server's `BACKGROUND_MODEL_ID` and Google key, never the user's BYOK key. Before the LLM call, recognizable credential patterns are redacted from the user-message copy sent for extraction; the persisted conversation remains unchanged. Each candidate must identify a source message ID and exact evidence quote. The server verifies that the source is a persisted user message from the authenticated conversation and that the quote occurs in its redacted text; the model cannot choose an arbitrary source. The quote is not copied into the Memory row. Structured output is validated; confidence must be greater than 0.6 and at most 1. Credential-like keys or values are filtered from model output and rejected again at the automatic memory storage boundary. Manual memory entry is unchanged. Retrieval, model extraction and each individual memory write retry transient failures up to three attempts with 200 ms and 400 ms backoffs. A valid empty fact list counts as a completed extraction; exhausted failures set the trigger marker to `failed`, with a safe error type and attempt count. Successful memory writes are not repeated when a different fact write fails. Failures do not fail or delay the completed chat response.

At prompt construction, the API reads at most 100 candidate memories with confidence at least 0.7, ordered by `lastUpdated` descending, and ranks them against the current user message using deterministic lexical overlap between query terms and each memory's key/value. It injects at most ten candidates with at least one meaningful term match, highest overlap first; recency breaks ties. A query with no eligible terms or no matching memories injects no long-term memory. In a workspace chat, candidates are limited to the authenticated user's global memories plus rows for that conversation's active workspace. A chat with no workspace receives global memories only. The workspace ID is taken from the server-loaded, owned conversation, never from the chat request. An extracted fact between 0.6 and 0.7 can appear in Memory without entering the model prompt.

This is a low-latency lexical baseline: it adds no model call or embedding request, bounds database candidates to 100 and prompt memories to ten, and records only lookup duration and selected count in chat telemetry. The prompt identifies keys as labels and tells the model to use a provided entry when it answers an indirectly worded question, while forbidding guessed saved values. This adds only a short instruction when memories are selected. It can still miss paraphrases and semantic matches with no shared terms (for example, “JS” versus “JavaScript”); it also does not prove answer quality. Synthetic tests cover exact/overlapping terms, no-match omission, stable tie ordering, the ten-memory cap, workspace/global filtering, and indirect-reference prompt guidance. Revisit the scorer only after an evaluation set from representative queries shows a measurable recall or relevance problem.

The extractor does not generate audience scope. When persisting a candidate, the store joins its evidence message to the persisted conversation and derives the workspace from that conversation. It rejects a source if the message is not an owned user message, its evidence quote does not match, or its workspace is not owned by the conversation owner. Existing memories remain user-wide (`workspaceId IS NULL`) after migration.

## Offline relevance evaluation

Run `npm run eval:memory` to evaluate the same lexical ranker used by chat against synthetic examples. The script simulates candidate eligibility, recency ordering and the 100-row cap. It covers direct and indirect queries, paraphrases, unrelated queries, multiple matches, workspace scope and older memories. It checks that selected rows belong to the simulated user and workspace. No database or model is contacted.

The initial 10 cases produced mean Recall@10 of 0.75 across the eight cases with relevant memories. Mean Precision@10 was 0.08 across all ten cases, using ten as the denominator even when fewer memories were selected. The paraphrase about brief replies missed the saved style because the wording shared no terms. The crowded case missed an older relevant memory because it fell outside the 100 most recent candidates. These results describe the synthetic set and do not measure answer quality.

On one local run, median simulated filtering and ranking time was approximately 0.010 ms and p95 was 0.129 ms over 200 repetitions per case after warmup. Timings vary by machine and exclude database, network and model time. Live lookup latency remains available through `memoryLookupMs` in chat traces.

## Protecting user decisions

| Operation | Result |
|---|---|
| Add manually, including an existing scope/key | Save the user's value, confidence 1, `isUserManaged=true` |
| Change a value inline | Save the correction, confidence 1, `isUserManaged=true` |
| Extract a new fact | Insert with `isUserManaged=false` |
| Extract an existing automatic fact | Update its value, confidence and timestamp |
| Extract an existing protected fact | Leave the entire row unchanged, including its timestamp |

New automatic rows also record `origin=extracted`, the supporting user-message ID, and the extractor/model version. Source message timestamps are read from the linked persisted message. New manual rows record `origin=manual`; manually editing an extracted row clears its old source link because the edited value now comes from the user. Historical rows are `origin=legacy` because their source cannot be reconstructed reliably. The Memory page fetches an extracted source only on demand through an authenticated owner-scoped endpoint; it does not copy evidence text into the memory record.

`src/lib/memory-store.ts` owns these writes. Automatic persistence uses one parameterized PostgreSQL `INSERT ... ON CONFLICT ... DO UPDATE ... WHERE "isUserManaged" = false` statement. The predicate is checked under the conflicting row's lock, so an extraction that races a manual add/edit cannot restore the old value after the manual write commits. A separate read followed by an unconditional upsert would not provide this guarantee.

Uniqueness is per audience and category/key: one partial unique index covers `(userId, scope, key)` for global rows, and another covers `(userId, workspaceId, scope, key)` for workspace rows. The migration drops the old unique constraint while retaining every existing row as global. Manual creation accepts an optional workspace ID; the API verifies that workspace belongs to the authenticated user before writing. List, edit, and delete remain owner-scoped; the UI labels each row as user-wide or with its workspace name. Client request schemas do not accept a protection flag or confidence override. Deleting a workspace cascades to its scoped memories; global rows are unaffected.

## UI

The Memory page lists all categories, supports manual add, inline edit, individual delete and Clear all. Protected rows show a **Protected** badge. It also lists recent automatic extraction statuses using only the trigger message ID, conversation ID, timestamp, turn number and processing outcome metadata; it never returns source message text or extracted candidate values. The list is scoped through conversations owned by the authenticated user. Failed jobs can be manually retried once; a PostgreSQL row lock admits one retry, replaces the lease, and clears the prior failure marker. Active, completed, foreign and already retried jobs cannot be retried. Accepted retries run after the response through the same extraction, secret filtering, bounded transient retries, idempotent writes and manual-memory protection as scheduled recovery. React Query refreshes the list after a retry and polls while a job is processing.

Deleting a row or clearing memory does not erase conversation history. Later extraction can learn a deleted fact again from that history. Deleting a source message sets the memory's source link to null; it does not delete the memory itself. This release protects saved values; it does not implement permanent forgetting, deleted-key tombstones, or a control to remove protection.

## Migration and deployment

`20261116090000_protect_user_managed_memories` adds `Memory.isUserManaged BOOLEAN NOT NULL DEFAULT true`. `20261214110000_memory_provenance` adds nullable source and extractor fields plus an `origin` field defaulting existing rows to `legacy`; it adds a source-message foreign key with `ON DELETE SET NULL`. Existing values and confidence scores are preserved. All new automatic inserts explicitly use `isUserManaged=false` and `origin=extracted`.

Apply the protection, provenance, and `20261219100000_memory_workspace_scope` migrations **before** deploying this application version to any database it uses. The workspace-scope migration adds a nullable `Memory.workspaceId`, preserving old rows as global, adds the workspace foreign key/indexes, and replaces the former global-only uniqueness rule with global and workspace partial unique indexes. Preview deployments may share a production database; a feature branch is not proof of database isolation. Follow [Deployment](Deployment.md#memory-protection-release) and never run the integration suite against an account database.

The old application can read the additive column, but rolling back to old code restores its old unconditional overwrite behavior. Do not treat a code rollback as retaining this protection.

## Verification

`tests/memory-protection.test.ts` covers input boundaries and runs database regressions when an isolated `TEST_DATABASE_URL` or the CI `TEST_DATABASE_*` fields are supplied. It refuses hosted database URLs.

The tests exercise evidence validation against exact eligible user messages and reject forged sources or mismatched quotes before writes. PostgreSQL tests exercise automatic insert/update and persisted source provenance, source ownership, protected-row no-op, manual correction and ownership, concurrent manual/automatic first writes and edits, per-user/per-scope isolation, migration preservation, and workspace extraction/retrieval isolation (including two workspaces with the same category/key). Unit tests cover owner checks and the exact chat-memory filters. CI's migration job runs `npm test` against its PostgreSQL service. Without that service the integration case is explicitly skipped, not counted as a passed database check.

For browser checks, use synthetic rows: add a manual value, edit an automatic value, verify the Protected badge and persistence after reload, then check fields and badges at phone/tablet/desktop widths. A browser test with a mocked local API verifies UI behavior only; it does not prove PostgreSQL concurrency or live cloud deployment.

## Privacy limits

The extraction prompt instructs the model to skip credentials and other sensitive security data. Deterministic checks also redact common credential formats before the extraction call and reject recognizable credential-like output before storage. Pattern checks cannot identify every secret format or sensitive personal detail, so users should not submit secrets for memorization. Trigger metadata records processing/completed/failed status, operation attempts, recovery attempts, manual retry count, lease ID and lease start time. A Vercel Cron endpoint requires `CRON_SECRET` and reclaims processing leases older than fifteen minutes, one job per invocation. Its schedule is daily to remain compatible with Vercel Hobby plan cadence; therefore an abandoned job may take up to a day to be discovered. PostgreSQL row locks with `SKIP LOCKED` ensure one recovery worker claims each job; outcomes are accepted only from the current lease holder. After five recovery claims, an expired job is marked as a terminal failure. Jobs contain only message/conversation/user IDs in the worker result; the worker reloads source text from the owned conversation when processing. Recovery and manual retries use bounded retries and run outside the user-facing chat response. Memory errors are logged by type without logging message text, memory values, or database parameters. Optional LangSmith memory traces record aggregate source/candidate/write counts, attempt counts, model ID, outcome, safe error class, and per-stage durations. They exclude source text, extracted values, evidence quotes, and user/conversation/message IDs; trace failures do not change job outcomes.
