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

### Production gate rollout

The focused gate is available through `MEMORY_RELEVANCE_GATE_MODE`. The default `off` preserves the lexical baseline. Set `shadow` to evaluate the focused gate on the same bounded candidates while returning baseline memories. Set `on` to return gated memories. Unrecognized values fall back to `off`. Changing the environment requires a new deployment.

Start with shadow mode and compare `memoryGateMs`, `memoryGateBaselineCount`, `memoryGateSelectedCount` and `memoryLookupMs` in LangSmith's chat request traces. Counts alone cannot measure relevance. Use labeled synthetic queries or an appropriately approved evaluation set to check missed and irrelevant memories, especially indirect requests. The reserved offline set achieved 71.4% recall, so review this tradeoff before enabling `on`. Shadow mode adds local ranking work but makes no extra database or model calls. Roll back by setting the mode to `off` and redeploying.

Run `npm run eval:memory:gate:extended` and `npm test` locally. Tests check parity with the earlier offline fixtures and cover subsequent production refinements. Trace metadata contains counts and timings, not query text or memory values.

#### Personal-setting refinement

The gate now limits explicit personal-setting requests to the setting named in the request. For example, asking to use a writing tone while explaining a database should select the tone, without selecting the database solely because the topic mentions it. A request for a database connection string should not select a database engine based on the word “database” alone.

Run `npm run eval:memory:gate:refinement` for the synthetic comparison. On 24 development queries, the lexical baseline selected 17 irrelevant memories, the previous gate selected 3, and the refined gate selected 0. Both gate versions had Recall@10 of 1.00 on those queries. On 10 reserved queries, the refined gate had Recall@10 of 0.80 and zero irrelevant selections, missing an indirect units request. One local run measured about 0.025 ms median and 0.047 ms p95 for the reserved gate, excluding database and model time.

These examples are synthetic and the development set informed the change. Continue using shadow mode for a measured rollout; the results do not establish live answer quality or latency. The gate remains controlled by `MEMORY_RELEVANCE_GATE_MODE`.

#### Workspace-question refinement

In a production shadow session, the Cedar and Maple database questions each reported three baseline and three gated selections. The trace contains counts only, so the selected identities and the exact cause remain unknown. A synthetic reproduction showed how matching generic words such as “project” or a partial database key can admit unrelated memories.

For explicit workspace questions with a recognizable subject, the gate now requires a workspace-scoped candidate whose key matches the requested subject. For example, a database-engine question can retain `database_engine` while omitting `project_identifier` and `database_label`. The existing candidate lookup still determines the active workspace. Personal-setting requests retain their separate behavior. Unrecognized phrasing falls back to the earlier gate, and indirect wording can still be missed.

Run `npm run eval:memory:gate:refinement` for the workspace-focus comparison. On ten synthetic queries, the earlier offline gate made 13 irrelevant selections and the refined gate made zero, with Recall@10 of 1.00 for both. This is a development set, so the results need fresh validation. Shadow mode continues to use baseline selections for chat responses. Repeat the workspace queries after deploying the change in shadow mode and review aggregate timings and counts before considering activation.

The extractor does not generate audience scope. When persisting a candidate, the store joins its evidence message to the persisted conversation and derives the workspace from that conversation. It rejects a source if the message is not an owned user message, its evidence quote does not match, or its workspace is not owned by the conversation owner. Existing memories remain user-wide (`workspaceId IS NULL`) after migration.

## Offline relevance evaluation

Run `npm run eval:memory` to evaluate the same lexical ranker used by chat against synthetic examples. The script simulates candidate eligibility, recency ordering and the 100-row cap. It covers direct and indirect queries, paraphrases, unrelated queries, multiple matches, workspace scope and older memories. It checks that selected rows belong to the simulated user and workspace. No database or model is contacted.

The initial 10 cases produced mean Recall@10 of 0.75 across the eight cases with relevant memories. Mean Precision@10 was 0.08 across all ten cases, using ten as the denominator even when fewer memories were selected. The paraphrase about brief replies missed the saved style because the wording shared no terms. The crowded case missed an older relevant memory because it fell outside the 100 most recent candidates. These results describe the synthetic set and do not measure answer quality.

On one local run, median simulated filtering and ranking time was approximately 0.010 ms and p95 was 0.129 ms over 200 repetitions per case after warmup. Timings vary by machine and exclude database, network and model time. Live lookup latency remains available through `memoryLookupMs` in chat traces.

### Synonym experiment

Run `npm run eval:memory:synonyms` to compare the lexical baseline with an experimental English alias map. The experiment normalizes query and memory terms before calling the same ranker. It preserves the original memory values in the result. The alias map is used only by the evaluation and does not change live chat.

In one local run, Recall@10 on the original ten cases rose from 0.75 to 0.875. On the expanded fourteen cases it rose from 0.80 to 0.90, and Precision@10 rose from 0.071 to 0.079. The expanded set still produced three irrelevant selections in each version. The older memory outside the 100 candidate limit remained unavailable. The style paraphrase helped motivate the aliases, so these results need validation on new examples.

For the expanded set, median simulated filtering and ranking time was about 0.008 ms for the baseline and 0.019 ms with aliases. p95 was about 0.126 ms and 0.276 ms respectively. These local measurements include normalization and exclude database, network and model time. Timing varies with machine load. Evaluate more independent queries and ambiguous terms before enabling aliases in chat.

### Additional synthetic evaluation

Run `npm run eval:memory:holdout` to compare the fixed alias map with the baseline on 24 additional synthetic queries. The dataset in `evals/memory-holdout-data.ts` includes paraphrases, workspace questions and unrelated prompts containing similar words. It was written after the map was fixed and is a small developer-authored set. It does not represent measured user traffic.

One local run found mean Recall@10 of 0.786 for the baseline and 1.000 with aliases across 14 queries with expected memories. Mean Precision@10 across all 24 queries was 0.050 and 0.063 respectively. The baseline selected six irrelevant memories and aliases selected seven. The added false positive occurred for an HTTP response question. Both versions also selected memories for unrelated writing, editor, language and database questions.

Median simulated filtering and ranking time was 0.010 ms for the baseline and 0.018 ms with aliases. p95 was 0.018 ms and 0.040 ms respectively. These measurements exclude database and model time and vary by machine. The experiment remains offline pending broader evaluation of ambiguous queries.

### Relevance gate experiment

Run `npm run eval:memory:gate` to compare the baseline, aliases and experimental gates. The strict gate requires a personal or workspace reference, or a match outside a list of common terms. The balanced gate also admits a direct request about response style or a short question matching a two-word key. The context and request variants add further query rules. All gates run only in the evaluation, using the simulated workspace candidate filter.

On the 24 previous queries, aliases achieved Recall@10 of 1.00 with seven irrelevant selections. The strict gate achieved 0.857 with zero, and the balanced gate achieved 1.00 with zero. The balanced rules were developed using these examples, so the result is optimistic.

On 16 additional synthetic challenge queries, aliases achieved Recall@10 of 1.00 and Precision@10 of 0.0563 with seven irrelevant selections. The strict gate achieved 0.667 and 0.0375 with four irrelevant selections. The balanced gate achieved 0.889 and 0.0500 with seven. General questions with matching key phrases and personal wording in unrelated questions still produced irrelevant selections.

The context variant was added after inspecting the challenge failures. It checks for nearby personal references, filters common teaching questions and allows some direct style or location questions. On the same 16 queries it reduced irrelevant selections to one, with Recall@10 of 0.667 and Precision@10 of 0.0375. It missed useful project and framework questions. These figures are exploratory because the variant was tuned on the challenge set.

One local challenge run measured p95 filtering and ranking at 0.019 ms for aliases, 0.034 ms for the strict gate, 0.033 ms for the balanced gate and 0.033 ms for the context gate. Timings vary with load and exclude database and model calls. The challenge set is small and developer-authored. No gate is ready for live chat based on these results. Evaluate fresh contextual examples before choosing a gate.

#### Request aware variant

The request variant extends the context gate for explicit workspace questions, named settings and requests to apply multiple preferences. It also filters common how-to questions. On the 16 challenge queries it recovered Recall@10 from 0.667 to 1.00 and reduced irrelevant selections from one to zero. The rules were developed using those failures.

On 20 additional synthetic queries with different memories, aliases scored Recall@10 of 1.00 with eight irrelevant selections. The context gate scored 0.55 with one; the request variant scored 1.00 with zero. Precision@10 for the request variant was 0.055. One local run measured p95 at 0.073 ms for the request variant and 0.048 ms for aliases. Results exclude database, network and model time.

These examples were developer-authored with knowledge of the rules. The request variant uses English phrasing and a small list of common terms, and can miss unfamiliar requests or misclassify general questions. Evaluate independently labeled examples before enabling it in chat. The live ranker is unchanged.

#### Focused gate and extended evaluation

Run `npm run eval:memory:gate:extended` to compare the live lexical baseline, aliases, the request gate and an experimental focused gate. The command also reruns the focused gate on the earlier holdout, challenge and verification sets and a reserved validation set. All examples are synthetic and run locally.

The 32 additional development queries exposed seven irrelevant selections with the request gate. The focused variant requires evidence of a request for a saved setting, an instruction to apply a preference, or a workspace question. It rejects general how-to questions before ranking. On this set, the request and focused variants both achieved Recall@10 of 0.938 and Precision@10 of 0.050, while irrelevant selections fell from seven to zero. The lexical baseline also achieved 0.938 recall with 15 irrelevant selections.

| Set | Queries | Focused Recall@10 | Focused Precision@10 | Irrelevant selections |
|---|---:|---:|---:|---:|
| Earlier holdout | 24 | 1.000 | 0.0625 | 0 |
| Challenge | 16 | 1.000 | 0.0563 | 0 |
| Verification | 20 | 1.000 | 0.0550 | 0 |
| Extended development | 32 | 0.938 | 0.0500 | 0 |
| Reserved validation | 12 | 0.714 | 0.0417 | 0 |

This table records the earlier offline gate experiment, before the current production-gate implementation. It missed indirect timezone and framework requests. The earlier sets informed development, so their perfect recall is optimistic. Recall is averaged over queries with relevant memories, and precision uses ten available slots per query. In one local run focused ranking on the extended set took about 0.04 ms median and 0.11 ms p95; timings vary and exclude database, network and model time. The current gate has a separate regression set below; neither set establishes quality across real user traffic or end-to-end latency.

#### Multi-fact and indirect workspace requests

Production shadow observations showed a two-fact database/region request selecting only one candidate. The focused gate now handles explicit workspace subject lists independently, recognizes common deployment-location wording, and combines an explicit preference instruction with a workspace fact request. Selection remains capped at ten and uses no extra model call. These rules cover specific English forms and may miss other paraphrases.

The synthetic workspace-focus evaluation now includes 13 cases. The focused gate achieved Recall@10 1.00 with zero irrelevant selections on these development examples. The earlier offline gate selected 16 irrelevant memories. That earlier reserved comparison scored 0.80 recall and missed an indirect units request; the follow-up below tests the current production implementation. Run `npm run eval:memory:gate:refinement` and the identity-based tests in `tests/memory-relevance-gate.test.ts`. These results exclude database and model time. Monitor live answer quality after rollout and use `MEMORY_RELEVANCE_GATE_MODE=shadow` to return to baseline selection if needed.

#### Production rollout check, December 31, 2026

After deploying the multi-fact refinement, Vercel showed the merged production build ready. The production `MEMORY_RELEVANCE_GATE_MODE` was set to `on` and the build was redeployed. Five synthetic chat queries were checked in Quasar and matched to their LangSmith `chat-request-latency` traces.

| Query | Baseline candidates | Gated memories | Gate time | Memory lookup | Server first text |
|---|---:|---:|---:|---:|---:|
| Cedar database and deployment region | 3 | 2 | 2.526 ms | 46 ms | 1,456 ms |
| Cedar database engine | 3 | 1 | 8.159 ms | 42 ms | 927 ms |
| Maple database engine | 3 | 1 | 1.855 ms | 19 ms | 819 ms |
| Cedar indirect deployment question | 1 | 1 | 0.277 ms | 15 ms | 598 ms |
| Unrelated Japan question | 0 | 0 | 0.234 ms | 16 ms | 901 ms |

All five traces reported gate mode `on`. Quasar answered the two-fact query with PostgreSQL and Lisbon, returned PostgreSQL in Cedar and SQLite in Maple, answered the indirect deployment question with Lisbon, and returned Tokyo for the unrelated control. This small synthetic sample supports the multi-fact and workspace cases checked here. It does not establish quality across user traffic or all paraphrases. The older offline experiment still misses an indirect measurement-units request; the current implementation's follow-up result is recorded next. Continue monitoring user-facing answer quality, and switch the Vercel production setting to `shadow` and redeploy to restore baseline selection if a regression appears.

#### Current gate follow-up evaluation

Run `npm run eval:memory:gate:followup` to evaluate the production gate directly on 18 fresh synthetic queries. Ten queries have a labeled relevant memory and eight are no-memory controls. The gate selected all ten relevant memories and selected none for the controls (Recall@10 1.00, zero false positives). One run measured 0.030 ms median and 0.111 ms p95 for local filtering and ranking; this excludes database and model time. An earlier 15-query probe missed five of eight relevant cases and selected one unrelated memory. The expanded follow-up adds setting paraphrases and negative controls, so its result is not a same-cohort before/after comparison.

The change recognizes personal setting questions such as “What units should my measurements use?”, matches multiword “time zone” to a saved timezone key, and handles “What did we choose for tests in this project?” while selecting only the best matching setting key. The checks also cover general explanations, generic advice, an unrelated survey length, a sample calendar and workspace isolation. This small, developer-authored set measures gate selection only; it does not verify whether a model uses a selected memory correctly or represent real user traffic. The production gate remains controlled by `MEMORY_RELEVANCE_GATE_MODE` and can be returned to `shadow` with a redeploy.

#### Live paraphrase miss and focused fix

A live query, “How should I format my answers?”, returned no saved preference. Its LangSmith trace showed three baseline candidates, zero gate-selected memories, and 3.1 ms gate time; the full request took 4.49 seconds, with about 3.99 seconds in model generation. The same deployment correctly selected zero memories for an unrelated musical-instrument question. This exposed a missed first-person format phrasing, not a latency issue.

The gate now recognizes first-person questions about formatting, structuring, or organizing the user's answers, responses, or replies. It selects only candidates whose key identifies a format, so a similarly named response-length memory is not included. The follow-up fixture and regression test cover the live phrase and an unrelated CSV-format question. Run `npm run eval:memory:gate:followup` and `npm test` to verify this path. The rule is narrow and still does not establish recall for all natural-language paraphrases.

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
