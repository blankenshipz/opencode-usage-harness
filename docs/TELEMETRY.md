# Completion telemetry

Completion events can reach more than one plugin instance. New completion records
are stored once in `telemetry/completions.sqlite3` beneath `HARNESS_STATE_DIR`, keyed
by session ID and assistant message ID. SQLite enforces uniqueness across concurrent
listeners and restarts. The writer uses Python's standard `sqlite3` module through
a bounded asynchronous subprocess; no extra Python package is required.

Existing `completions.jsonl` files are preserved. New completions are not appended
to that legacy stream. To summarize both sources without counting repeated events:

```sh
node "$HOME/.local/share/opencode-usage-harness/current/bin/completion-telemetry-report.mjs" \
  "$HARNESS_STATE_DIR/telemetry/completions.jsonl"
```

The optional second argument selects a different ledger path. Otherwise it uses
`completions.sqlite3` beside the supplied JSONL path. A missing JSONL file is valid
on a fresh installation. Malformed lines are counted and skipped, and so are
ledger rows whose record cannot be decoded; an unreadable ledger is still an error.
The report returns unique completion counts and token totals; it emits no
prompt/tool text.
When both sources have the same identity, the canonical ledger record wins.

Token totals are not subscription-dollar costs. The report does not prove task
acceptance or attribute account-wide quota changes to a particular chat.
`harness-metrics` continues reading the session database for workload-level metrics;
it does not sum the legacy completion stream.

The report is one JSON object:

| Field | Meaning |
|---|---|
| `source`, `ledger` | The two paths that were read |
| `rows`, `ledgerRows` | Records read from the JSONL file and from the ledger |
| `unique`, `duplicates` | Completions after merging, and records that repeated one |
| `malformed` | Lines and ledger rows that could not be decoded |
| `tokens` | Token totals over the unique completions |

The ledger reader works in pages of up to 1,000 rows, so a large ledger does not have
to fit in one subprocess reply. Reads and writes have an 8-second default timeout. A
writer waits for a locked database, but gives up 2 seconds before that timeout (or at
half of a timeout shorter than 4 seconds), so it reports the lock instead of being killed.

Telemetry is best effort: a failed write is retried once, then logged without raw
provider or subprocess output. Later completions still record. A crash before a
completion is persisted can leave a gap; uniqueness is not a promise of lossless
event delivery. Reloading a plugin during an already-started model step may also
miss that step's completion. Use the session database to investigate missing records.

Deploying changed plugins requires updating any locally maintained release-integrity
manifest. Preserve the existing financial guard and use a planned reload compatible
with your runtime; do not bypass required-plugin checks to make a plugin load.

## File rotation (0.4.12)

`execution-timing.jsonl`, `requests.jsonl`, `quota-throttle.jsonl`, `task-outcomes.jsonl`
and `permission-park.jsonl` are written through one size-capped helper
(`plugins/v2/telemetry-append.mjs`). When the next append would push a file past the
cap (default 8 MiB, `HARNESS_TELEMETRY_MAX_BYTES` overrides), the file is renamed to
`<file>.1`, replacing any older `.1`, so each stream keeps at most two files. Files are
created 0600 in a 0700 directory, and an existing file is tightened to 0600 on the next
append (before this, `quota-throttle.jsonl` was created 0644). Readers that need the full
history should read `<file>.1` before `<file>`. `cache-drift.jsonl` (16 MiB),
`compression-diagnostics.jsonl` (2 MiB) and `token-saving.jsonl` (8 MiB) keep their own
rotation, which already worked the same way.

## Quota used per session burst (0.4.12)

`telemetry/session-quota.jsonl` holds one `phase: "start"` row when a session makes its first model
step after being idle (or first seen) and one `phase: "idle"` row at the next `session.idle`:
`{v, at, event: "session_quota", phase, sessionID, parentID, rootID, agent, provider, model,
burstMs (idle only), weeklyUsed, weeklyResetsAt, sessionUsed, quotaCheckedAt, quotaStale?}`.
Used percents come from the local Claude quota cache (no network call; the subscription guard
refreshes it on each Anthropic request), so they can be up to a minute old; non-Anthropic sessions
have null gauges. The difference between a burst's two rows is an upper bound on its cost: other
clients of the same subscription count too. `parentID`/`rootID` are null when the lineage is not yet
known to the process.

Completion ledger rows (`completions.sqlite3`, `record_json`) now also carry `variant`,
`parent_id` and `root_id` (null when unknown).

## Identical reruns (0.4.12)

When `task_dispatch` admits a prompt whose hash (role + the caller's prompt text, whitespace
normalized; not the harness wrapper) matches an earlier dispatch in the same root that ended
`paused`, `not_started`, `denied`, `cancelled`, `failed`, `timeout`, `awaiting_recovery` or parked,
the dispatch still proceeds, and the result gains a line
`Dispatch note: identical rerun: this <agent> prompt (sha256 <12 hex>) already ran as {...} and ended <state>; ...`
(also `metadata.dispatchNotes`). One `{event: "identical_rerun", rootID, taskId, workKey, agent,
promptHash, prior: {taskId, workKey, childID, generation, outcome}}` row goes to
`telemetry/dispatch-warnings.jsonl`. No prompt text is logged.

## Worker progress in OpenChamber

Foreground `task_dispatch` waits now publish a rate-limited activity summary to
the parent tool card: active worker tool or an observed blocked state. The direct
subagent card consumes `summary`; delegation inside `execute` uses `toolCalls`.
These are the existing rendering surfaces in OpenChamber 2.0.3. No additional
model call is made, and raw prompts, tool arguments, outputs, and errors are not
forwarded into the activity summary.

A quiet parent is not proof of a stalled worker. The indicator reports observed
events, not a watchdog guarantee, and a long-running tool may be legitimately
quiet. Background dispatch returns immediately, so its settled parent card does
not receive this foreground tracker; open the native child session for status.
Already-running dispatch calls retain their existing code until they settle;
the new tracker attaches to subsequent calls after plugin reload.

Agent instructions request concise milestones at natural boundaries, aiming for
roughly five minutes when meaningful progress occurs, with blockers/questions sooner,
and a heads-up before long blocking calls.
This is a communication target, not a timer guarantee: a waiting parent cannot
produce prose until its foreground call returns. Workers' prose remains in their
own sessions. The parent card also shows observed reasoning/responding phases
from start/end events; no reasoning content or text deltas are forwarded. There
is no artificial heartbeat, polling loop, or additional inference for narration.

## Reconnecting to a running worker

The task-outcomes plugin now saves sanitized progress snapshots under
`HARNESS_STATE_DIR/progress-snapshots`. Each snapshot binds an exact parent session,
message, and tool call to its child, including reused older children. It retains
observed activity, reasoning/responding phase, blocked state, and observation time;
it never stores raw tool input/output, assistant prose, or reasoning content.
Terminal events close snapshots. Per-call `.flock` files are removed when their
lock is released (only the holder unlinks, and only its own empty lock inode; a
waiter that locked an unlinked inode reopens the path). At plugin start, empty,
unlocked lock files older than 10 minutes left by earlier releases are pruned. A restored snapshot is **last observed**, not a
heartbeat or proof that the worker is still alive. Checkpoints and the next action
remain in shared task evidence and compact continuation assignments, not inferred
from a tool label.

OpenChamber 2.0.3 needs the optional adapter to restore those snapshots when loading
messages. Install it against your existing authenticated OpenChamber instance:

```sh
python3 integrations/openchamber/install-progress.py \
  --web-root /path/to/node_modules/@openchamber/web \
  --snapshot-dir "$HARNESS_STATE_DIR/progress-snapshots"
```

This backs up the proxy file and adds an authorized message-response overlay. It
does not change authentication, listen addresses, providers, or model requests.
Restart only the OpenChamber web process to load the adapter; preserve the attached
OpenCode service. Other OpenChamber versions fail the installer compatibility check.
Restore the printed proxy backup to remove the adapter. Reapply after an upstream
OpenChamber update only after validating compatibility. The adapter imports this
harness checkout, so keep it in place until uninstalling/reapplying the adapter.
Existing foreground calls can populate snapshots on their next progress event;
a call with no observed event has no reconstructed status. Corrupt/missing snapshots
leave ordinary message rendering unchanged. No periodic model calls are added.

## Handoffs and edit recovery

A new child, changed intent revision/check assignment, or `refreshIntent: true`
receives full intent. An acknowledged same-child continuation receives a compact
reference plus the parent's next action. After context loss, workers must read
`task_intent`; explicit refresh is available when needed. Failed delivery is not
acknowledged. Assignment authority remains revision checked throughout execution.

The edit-recovery wrapper blocks identical deterministic patch failures within a
session. Changed patch text or changed target metadata permits a new native attempt;
malformed patch syntax requires corrected text. Permission/network/timeouts remain
native errors, not cached denials. The bounded memory-only cache stores hashes and
file metadata, not raw patch bodies. This is an efficiency aid, not authorization.
Agent guidance also requires path discovery and refreshed context after mismatches.

Broad fan-out uses a user-facing acceptance table linked to existing intent checks,
with journey, components, owner, evidence, and prerequisites. Scope changes identify
affected rows/workers and preserve valid earlier results. This planning behavior is
instruction guided; it is not a new permission or approval gate.

## Occasional worker milestone notices

The task-outcomes plugin saves a separate, bounded milestone store. Valid child
checkpoints become compact **Worker-reported update** notices in the root chat.
Routine changes are combined within a five-minute window; blockers and requests
for input can surface sooner, with a one-minute limit against bursts. Identical
reports are suppressed. The first meaningful checkpoint can appear immediately.
No checkpoint means no invented heartbeat. These are self-reported checks, not
independent verification or proof that the overall task is complete.

Only check identifiers/statuses and a closed set of role/blocker labels are
included. Raw evidence, prompts, tool output and reasoning are excluded. Notices
are delivered through the authenticated OpenChamber message overlay and SSE stream,
never inserted into OpenCode history, the model context, or a worker inbox. Reading
the store and delivering notices uses no additional model inference. Reconnects
restore recent notices; native pagination cursors remain unchanged.

The server adapter and matching UI patch are both required for timeline display.
For an existing v1 server adapter, use the installation command above with
`--upgrade`. Unknown adapter versions are rejected. Back up the UI assets before
installing a build from the exact OpenChamber 2.0.3 source tag:

```sh
git apply /path/to/opencode-usage-harness/integrations/openchamber/milestone-ui.patch
bun install --frozen-lockfile --ignore-scripts
bun run --cwd packages/sdk build
bun run --cwd packages/ui type-check
bun run --cwd packages/web build
```

Use the upstream-supported build toolchain and deploy `packages/web/dist` to the
web package's `dist`, preserving old hashed assets for already-open browser tabs.
Restart the web service and refresh the browser. Rollback requires restoring both
proxy and UI backups. An upstream update requires compatibility review and a new
build; this is an opt-in integration, not an automatic upstream patch.

Hosted mobile browsers use the same web UI. An already-installed native iOS app
bundles its own UI and requires a matching mobile build/update to show these new
notices. Updating server assets alone does not update that app. Existing worker
activity cards remain available independently of the new timeline notices.

## Dependency and recovery reporting

`task_outcome` optionally accepts `progressState`: `working`, `waiting_dependency`,
or `needs_user_action`. Working and waiting require `status: in_progress`; waiting
also requires 1–8 distinct `dependencySessionIDs` excluding the recording session.
These are self-reported dependency references, not independently verified liveness.
User action requires `status: blocked` with the existing blocker evidence/next action.
Completion still requires the original check receipts; no status label bypasses it.
Legacy callers remain compatible. Waiting updates and implementation-gap reports
use the routine five-minute digest; explicit user action can surface sooner.

Journal guidance batches updates at meaningful check, dependency, scope and handoff
changes. One canonical blocker entry avoids repeatedly rewriting several documents.
After a patch mismatch, refresh the exact section before a smaller corrected patch.
This is guidance, not a new write restriction or a ban on requested documentation.

### Scoped denial receipts

Dispatch records explicit native subagent permission denials and the observed
`misalignment_policy_violation` provider failure under the existing root/task/work
identity. The receipt persists only category, fingerprints and observation time.
`task_dispatch_status` exposes a safe category and recovery action. Ordinary child
prose, test failures, network errors and unavailable quota telemetry are not denial
signals. Receipts start with newly observed failures; historical chats are not
reclassified automatically.

An unchanged denied assignment is not sent again merely because its prompt, model
or time changed. A distinct authorized assignment remains eligible. A retry may
supply `recovery` with `kind` (`scope_changed`, `inputs_changed` or
`authorization_changed`), `scope`, `inputs` (a short list), `authorization`,
`explanation`, and a non-secret `reference` to the new evidence. A repeated
recovery fingerprint is suppressed; changing only its explanation is insufficient.
The evidence is a caller declaration, not independently verified approval. It
permits another native evaluation and never overrides native permissions, provider
policy, ownership, quota admission or financial controls. Do not put secrets in
these fields: the new receipt hashes them, but ordinary tool-call history still
contains the caller's arguments. Never rename the work key to retry a denied effect.

A denial of one file/batch is not proof that every edit is forbidden. Capture the
actual action/resources and available native identifiers once; leave unavailable
rule/issuer details explicitly unknown. Continue unrelated authorized work through
normal checks. A known denial must not be evaded using another tool or worker.

## Release gates and durable diagnostics

The agent guidance targets one concrete end-to-end journey, assigns infrastructure
work to named blockers, and distinguishes component/package checks from deployed
acceptance. It does not drop remaining user requirements or relax safety gates.
Before release validation, finish required shipped documentation, coordinate package
writers, then freeze an explicit input inventory and candidate digest. Write ongoing
progress and gate receipts outside that inventory where the project's packaging
contract permits. A changed artifact requires fresh affected evidence; a previous
passing receipt must never be relabelled to match a new digest.

For expensive local tests/builds, use the opt-in `harness-check` utility or an
existing project runner with equivalent persistence:

```sh
harness-check --label unit-tests --revision SOURCE_OR_CANDIDATE_DIGEST -- python3 -m pytest tests
```

The command executes once. Its stdout/stderr are retained under
`HARNESS_STATE_DIR/check-receipts` (default: `~/.local/state/opencode-usage-harness`)
with a unique run directory and JSON receipt. Files are private, not automatically
committed, uploaded, deleted, or inserted into model context. The receipt does not
store argv or environment values. **Child output may contain secrets:** inspect
bounded relevant excerpts locally and redact anything copied elsewhere. Do not put
secrets into the label or revision. The revision is caller-supplied provenance,
not an independently measured working-tree hash.

This utility does not grant permissions or replace native shell approval. Never
wrap a denied operation to evade its guard. It inherits the calling environment;
use the existing clean launcher and financial admission for any inference workflow.
It is intended for local tests/builds, not a new model-provider execution path.
Retain the original failing receipt through repair and keep later receipts separate.
Use an explicit retention decision for cleanup; there is no automatic deletion.

The runner announces its receipt path before launching and writes an initial
`running` record, then atomically replaces it on completion. SIGINT/SIGTERM are
forwarded to the owned child process group on macOS/Linux. This is best-effort
cancellation, not a process supervisor: a child that ignores signals can keep
running, and killing the wrapper with SIGKILL or losing power can leave a stale
`running` receipt. Inspect the actual process before assuming it is still active.
Raw child return codes are retained separately from conventional shell signal exits.


## Capacity, check tools, and stalled execution

`check_prepare` accepts a label, optional artifact revision, and command argv. It
returns a quoted command for the normal shell tool; it does **not** execute code
or grant approval. Agents can also call `harness-check` directly. This avoids an
alternate command-execution authority and keeps complete diagnostics out of prompts.

Before launching, the runner checks free space on both the working-directory and
receipt filesystems. The default 2 GiB reserve is a minimum, not an estimate of
build size. Increase it for known artifact growth with `--reserve-bytes` or
`HARNESS_MIN_FREE_BYTES`. Low or unavailable capacity produces exit 125 without
launching the command. A receipt is written when storage permits; otherwise a
small structured failure is printed. No files are automatically deleted.

`check_status` (or `harness-check --status RECEIPT`) reports `completed`, `running`,
`owner_missing`, or `unknown`. Versioned receipts retain child PID, process birth
identity, and heartbeat metadata. Only a matching identity establishes the owner;
age alone does not. Legacy/unverifiable receipts remain unknown. Linux uses boot ID plus process start
time; macOS does not expose a sufficiently precise identity through this portable
implementation, so a present PID is conservatively unknown. A missing PID can
still identify an absent leader. Heartbeats are
best effort, not a process supervisor, useful-progress measurement, or promise
that an entire descendant process group is gone when the leader exits.

`harness_health` compares the caller's session (or one of its descendants) with
native `/api/session/active` ownership and the saved database claim. It requires
`HARNESS_OPENCODE_DB` and either `HARNESS_OPENCODE_SERVICE_FILE` pointing to the
local native service registration, or `OPENCODE_SERVER_URL` and
`OPENCODE_SERVER_PASSWORD`. The service password authenticates local management;
it is not a provider API key. Only literal loopback HTTP endpoints are accepted;
redirects/proxies are disabled and credentials are never returned. Public setups
must supply this optional native-service binding; missing or malformed evidence
reports `unknown`, never idle.

A `claim_without_owner` finding is a diagnostic snapshot requiring reconciliation,
not authority to mutate the database or retry work. These tools are checked on
request at meaningful boundaries; they are not a background watchdog. Report the
finding once, preserve ownership and receipts, and use native stop/recovery with
appropriate authorization. There is no automatic restart, replacement, or retry.

## Permission park log

`<state>/telemetry/permission-park.jsonl` records native permission asks that reached a human
(`outcome: "stalled"` on the first tick, `pendingMs` about 0), asks that released a waiting
parent after 30 s (`outcome: "parked"`, `answerable: true`), and since 0.4.0 the auto-approve
denials `ask_hard_denied` (immediate, never pending; `rule` names the hard-deny class) and
`ask_timeout_denied` (15-minute safety net). Session and request IDs are internal; do not copy
them, or raw commands, into reports.

When counting it:

- In [covered projects](SHELL-PERMISSIONS.md#which-projects-are-covered) the log should be quiet
  except `ask_hard_denied` / `ask_timeout_denied`. A stalled or parked line there is a real ask
  that auto-approve did not decide and is worth investigating.
- If you upgraded from a release before 0.4.0, count stalled and parked lines only from the time
  the service restarted on the new release. Earlier lines are from the old, asking profile.
- Lines written before 0.4.3 repeat each ask once per loaded project's plugin instance (2 to 5
  copies). Count distinct `requestID` + `outcome`. Since 0.4.3 the logger
  writes each outcome once per process.
- `ask_hard_denied` lines from the auto-permission hook carry `permissionID: null` (the hook
  runs before a permission ID exists) and are told apart by `callID`.
- Since 0.4.7 every hard deny writes one line in the workrelay 0.6.0 deny-record shape:
  `event` (`ask_hard_denied` or `ask_timeout_denied`), `denyID`, `callID`, `permissionID`,
  `sessionID`, `parentSessionID` (child sessions only), `rule`, `action`, `ts` (ISO-8601, same
  value as `at`) and `source` (`shell_guard`, `auto_permission`, `permission_reevaluate`).
  `denyID` is the tool `callID` when there is one (so workrelay reports the deny once), else the
  permission ID, else a stable hash. Shell-guard denies in `execute.before` (force push, outside
  delete, secret print, and the guard's other refusals) were not logged before 0.4.7; they now appear with `source: "shell_guard"`, `action: "shell"` and `permissionID: null`.
  Deny lines never carry command text. The parent session comes from a read-only session listing
  (`HARNESS_OPENCODE_DB`), cached per process; when it cannot be read the field is omitted.
  Workrelay reads this file as `session_notify.permission_park_log`.
- Since 0.4.7 one park monitor runs per process (shared by every project's plugin instance).
  A timeout reject that fails is retried after 30 s and 2 min; after the third failure one
  `ask_timeout_reply_failed` line (`attempt: 3`, `gaveUp: true`) is written. Before 0.4.8 the ask
  was then dropped for good. Since 0.4.8 it stays tracked (`gaveUp: true` in `pending.json`) and a
  new round of 3 attempts starts after a 15 min cool-down, at most 4 rounds per ask; the line has
  `retry: true` and `retryAfterMs` and is still written once per ask. When the owning project is
  not known from the session directory, a failed reply is retried through the other attached
  projects before it counts as an attempt (`replyDirectoryVia: "other_project"`). Every runtime
  call of the monitor (permission list, reply, session directory, waiter match, parent lookup) is
  bounded by `HARNESS_PARK_CALL_TIMEOUT_MS` (default 10 s) and a timeout counts as a failure, so
  one hung project no longer stalls the monitor for the others. `ask_timeout_denied` and the
  give-up line carry `parentSessionID` for child sessions. `<state>/asks/pending.json` is rewritten on every monitor tick with `heartbeatMs` and
  `pid` (schemaVersion 1), so an `updatedAt` older than a few ticks means the writer stopped.

## Phase completion and measurement quality

Before expensive release gates, prove the smallest requested user journey and run
cheap package inventory, required assets, setup/documentation, and capacity checks.
At completed phase boundaries, selectively compact long conversations around the
current intent/check IDs, artifact revision, relevant files, receipts, unresolved
failures and next action. Keep the same worker ownership; do not compact on a timer
or assume smaller context always means lower subscription usage.

Outcome measurements distinguish missing values from observed zero. Old records
are not rewritten. Checkpoint and full-task completion remain separate, and all
agent-submitted outcomes remain self-reported. Optional result `freshness` (`fresh`, `reused`, `unrun`, or legacy `unknown`) marks
new evidence versus reused or unrun checks. `sourceReceipt` is required exactly
when `freshness` is `reused`; fresh, unrun, and unknown results must omit it.
Reused evidence retains its source reference and still has to satisfy current
artifact identity and acceptance rules.
Unknown metrics must not become zero in downstream reports or success rates.


## Repeated corrections and outcome acceptance

The harness instructions distinguish one-time setup from normal use and ask agents
to verify the requested action, visible result, exit/stop, and return path where
relevant. Setup expiry and test shutdown must not accidentally break everyday use.
Existing safeguards remain applicable; this does not add a universal approval gate.

After two corrections to the same observable behavior, agents should change how
they verify it before patching again. For layout/navigation work, inspect rendered
geometry and affected states rather than relying on additional component tests.
A changed preference updates scope; it is not automatically an implementation
failure. Keep the same owner and reuse unaffected evidence. When the actual target
is inaccessible, disclose that limitation and request the specific missing
observation rather than imply verification or stop all independent work.

Completion reports lead with the user outcome and evidence level. Passing tests,
player registration, successful builds and healthy HTTP endpoints remain narrower
checkpoints when the requested journey has not been demonstrated. Check target
platform and matching backend prerequisites before release builds. These are
procedural instructions, not a new automatic retry counter, visual evaluator, or
permission gate; their effectiveness must be assessed against subsequent outcomes.

## Execution time and convergence

`harness-metrics` now includes a per-root `timing` report. The task-outcomes plugin
passively records native start/end metadata in
`$HARNESS_STATE_DIR/telemetry/execution-timing.jsonl`. It performs no inference,
permission decisions, retries of user work, polling of agents, or automatic restart.
Writes are coalesced with bounded in-memory queues; the file is private on POSIX
filesystems. Records exclude prompt text, tool arguments/results, error messages,
reasoning, credentials and provider state.

Timing distinguishes native model-request steps, tool execution, permission waits
and form waits. Native model-request windows are not a breakdown of network,
provider queueing and model computation. Tool execution can itself contain parent
orchestration waits. Explicit HTTP 429 failures are counted only when exposed by
the native event; quiet periods and generic transport failures are not counted as
throttling. Pure provider latency, retry backoff and independent-review time remain
unknown unless separately evidenced. A zero observed 429 count is not proof that
no rate limiting occurred outside the observer's coverage.

Intervals are unioned per category and overall across the root and descendants.
Categories overlap and must not be added together: a parent waiting on a child can
coincide with that child's work. Native database `ran` to `completed` intervals supplement the stream and preserve
limited historical tool timing; `execute`/`subagent` windows are
labeled orchestration/delegation waits, not pure review. Unknown durations stay
unknown. Loss diagnostics are service-wide; explicit 429 counts are scoped to the root. Missing endpoints, dropped records and partial coverage are surfaced;
restarts and bounded deduplication mean this is best-effort observation, not a
lossless profiler. New observations cannot reconstruct historical model latency.
The file rotates at 8 MiB and keeps one predecessor (see [File rotation](#file-rotation-0412)),
so archive it if you need a longer history.

Instructions use existing progress boundaries for a convergence checkpoint when
small work expands or repeated repairs miss the same behavior. The agent identifies
what is verified, what expanded, the missed assumption and the simplest next step.
There is no new approval, timer, hard deadline, mandatory journal or status-only
model call. Active tool cards remain execution evidence; reported acceptance is
separate and still needs appropriate verification.

Follow-up review carries one canonical findings list forward and inspects changed
code, fixes and affected regression risks. Broader review remains appropriate when
new evidence, cross-cutting risk, required gates or the user justify it. This
replaces repeated whole-project reviews without weakening required checks.

## Bounded log previews

For repetitive output from a **finalized** harness check, request a preview through
normal shell permissions:

```sh
harness-check --preview /path/to/check-receipts/RUN/receipt.json --stream stderr --offset 1 --limit 120
```

`--stream stdout` selects the other retained log. The result identifies the original
file, source line range, next page offset, file size/mtime and character counts.
Only exact consecutive runs of three or more identical lines are collapsed, with
explicit source ranges and repetition counts. If the formatted body would grow,
the original page is returned. Distinct numbers, paths, whitespace and trace lines
are preserved. This is a deterministic view of a page, not a full-log summary,
redaction service, complete failure analysis or evidence that a check passed.

Defaults read 120 source lines; the maximum is 350. Scan work is bounded to 4 MiB,
selected content to about 64 KiB, and serialized output to 32 KiB. A smaller page
returns `next_offset`; use focused native search rather than paging through entire
logs. Oversized individual lines and non-UTF-8 data fail explicitly rather than
being silently rewritten. Preview accepts only regular retained logs under the
configured harness receipt root; symlink logs, running receipts, alternate paths
and trailing commands are rejected. It executes no command and grants no authority.

The original logs and exit-status receipt remain unchanged, with no new cache,
expiry, deletion policy or proxy. Use a normal bounded native read of `source` for
exact text. Logs can contain secrets: the same care as an ordinary log read applies.
No preview is automatically injected into prompts or shared journals. Character
reductions apply to the preview body only, not JSON overhead, tokenizer counts,
subscription quota or dollar savings.

This design draws on Headroom's conservative deduplication and recoverable-original
approach; pinned source references and attribution are in [NOTICE](../NOTICE).
We deliberately use exact repeats and existing durable files rather than its
heuristic sampling, model proxy, automatic effort changes or expiring cache.


## Passive handoff timing

Full and summary `task_dispatch_status` expose each owner's `timing.generations`,
bounded to the latest 16 execution admissions. Records survive restart in the
existing private ownership registry and contain IDs and timestamps, not prompts
or tool output. No automatic continuation, timer, notification or new gate is
introduced. Compaction-only admissions do not count as execution continuations.

- `admittedAt`: the harness accepted the validated execution assignment.
- `acceptedAt`: native dispatch returned without an admission denial. This can
  acknowledge queued work; it does not prove inference started. For synchronous
  dispatch it is observed only on return, not at the actual execution start.
- `completedAt`: the successful idle timestamp from the exact generation-bound
  background receipt, populated when the parent explicitly collects it.
- `collectedAt`: the first successful explicit collection; repeated collection
  does not move this clock.
- `continuationAcceptedAt` / `continuationGeneration`: the next accepted
  execution generation on the same child; compaction alone does not set them.

`completionToCollectionMs`, `collectionToContinuationMs` and
`completionToContinuationMs` separate observed handoff intervals. Missing native
clocks, legacy records and backwards clocks produce `null`, never an invented
zero. The intervals include legitimate waiting for dependencies or decisions;
they are not proof of a stall or an automatic retry instruction. Status only
projects existing timing; it does not collect results or write timing records.
Existing background receipts remain valid without the optional timestamp.


## Recovered native execution receipts

A failed provider call is not automatically a failed final generation. The V2
reader recognizes only native `provider.internal` and `provider.transport`
continuations with absent or 5xx status. It requires the completed failed
assistant's retained `retry` decision (attempt at least 2, valid timestamp and
exactly matching error), the immediately following native interrupted-response
synthetic, unchanged agent/provider/model/variant, then a distinct completed
nonblank `stop` answer immediately followed by one successful idle, with no
later projected message. The exact prompt/hash/generation and
pending-input checks remain unchanged. The reader accepts no user, compaction,
model/agent/location switch or unsuccessful idle boundary. Unknown/malformed
retry evidence fails closed; a matching synthetic text alone is insufficient.

The receipt retains up to eight `recoveredProviderErrors` entries containing only
error ID, recovery ID, type and attempt. Raw error messages, responses and prompts
are not exported. It identifies the final assistant; that row may be a
continuation fragment, so the receipt proves native completion of the admitted
generation, not the completeness of that single text or passing application
checks. Original native failures remain intact. Collection performs no inference,
retry, provider/model switch, approval bypass or retroactive authorization.

This read-only compatibility path depends on OpenCode retaining `assistant.retry`
from its native retry scheduling projection. Older or changed runtimes without
that evidence stay uncollectable; do not infer recovery or invent receipts. The
standalone reader's existing API remains compatible and recovery metadata is
optional.

## Review and outcome preflight

At continuation decision boundaries, read summary status. Each owner's
`nextDispatch.workReview` combines lane and root-task review pressure;
`requiredWhenIdle` lists `hypothesis` and `evidenceReference` when due. Include the
evidence-backed `workReview` in the next idle dispatch rather than discovering
the requirement by rejection. Status never acknowledges a review or launches
work, and the authoritative admission check handles races. Counters and thresholds
are unchanged.

Outcome errors identify indexed fields, expected string limits and actual
length/type without echoing evidence. Dependency waits must supply the real
`dependencySessionIDs`. A `blocker` belongs only to `status=blocked`; in-progress
notes use normal progress evidence. Correct the field pairing, not the reported
outcome merely to pass validation. Missing reused-result references must be
supplied; no auto-generated receipts, silently truncated evidence or relaxed
acceptance rules are introduced.


## Integration-assignment template

At a cross-component planning boundary, call
`task_dispatch_template({kind:"integration"})` once. It returns a compact
`promptTemplate` and mapping to existing intent/dispatch fields. Fill the agreed
producer/consumer representation, schema/version and exact artifact/revision
pins; resolve an unknown contract explicitly before implementing both sides.
Include necessary implementation, serializer, schema and test paths in the
normal authorized scope, plus one executable integration check with observable
assertions and the existing check's verification mode. Identify the next existing
owner/parent/session and exact output revision/receipt, or state the remaining
dependency explicitly.

Continue through a meaningful integrated slice and targeted verification before
another intermediate freeze. Retain immutable acceptance evidence and reuse
unchanged pins and passing checks. A template never creates an assignment,
expands paths, changes models, waives review, or resumes another parent's worker.
The router still makes the normal intent, dispatch, collection and acceptance
calls. Retrieval does not read project/session state, query quota, write a record
or run inference. It is absent from native-agent tool contexts and adds no global
prompt text or mandatory gate. Existing assignments remain valid without it.
