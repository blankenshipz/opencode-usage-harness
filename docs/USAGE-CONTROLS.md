# Outcome-focused usage controls

These controls reduce avoidable orchestration and context work without treating
subscription tokens as API dollars. Financial admission, native permissions,
provider policy and the 350-line broad-read guard remain independent.

## Effective model selection

Every dispatch passes the selected role's current model reference to native
OpenCode, including continuations. OpenCode otherwise retains an existing child's
model even when the configured role changes. A dispatch `model` override persists
across that work key; `resetModel: true` returns to configured selection. A direct
UI model change observed after a known harness selection is retained as an override.
Legacy sessions lack override provenance: their next dispatch adopts the configured
role unless `model` is explicitly supplied. This does not rewrite running sessions
or the primary router's model.

Dispatch metadata and `task_dispatch_status` expose configured, selected and
previously observed model, selection source and quota pace. Selected means requested
from native execution, not proof of a completed model response; completion telemetry
is the evidence for actual inference.

Include `routing: {complexity: 'routine'|'standard'|'complex', risk: 'normal'|'high'}`
at meaningful handoffs. A cached quota read is used only at those boundaries.
When a reported window is ahead of pace (defined below) or a short window has at most
10% remaining, explicitly routine/normal-risk builder or deep-debugger work may use
the quick-builder's configured model, within the same provider. Role permissions
and ownership stay unchanged. Missing/stale telemetry retains the configured
selection; the separate financial guard still denies inference when admission
cannot be established. High-risk work and explicit overrides are not demoted.
Behind-pace capacity does not automatically create work or reviews: the parent
can choose stronger reasoning where the expected improvement warrants it.

A window counts as ahead of pace when its usage is projected over 100% at the reset.
In the first 5% of a window (15 minutes of a 5-hour window, 8.4 hours of a week) that
average is too noisy to project, so usage must instead be more than ten percentage
points ahead of elapsed time, unless the provider reports a burn rate. Weekly windows
also count as ahead when the burn over the last 3 hours (at least 30 minutes of
samples, stored at most every 2 minutes) exceeds the sustainable rate to the reset.
If the clock is set back, so that a reading is more than 5 seconds older than the last
stored sample, the samples of that window are dropped and the 30 minutes start again.

The weekly samples are saved to `burn-pacing/samples.json` in the state directory
(mode 0600; window labels, timestamps and used percentages only), so this check works
straight after a restart. The plugin runtime writes the file; `subscription-quota.mjs
--gate` only reads it. Samples older than 3 hours and windows past their reset are
dropped when it is loaded, and a file that is missing, corrupt, over 512 KiB, a symlink
or readable by group or others is ignored. `HARNESS_BURN_PERSIST=off` disables loading
and saving. Samples are not tied to an account. If the first reading after a restart is
more than 2 points plus 5 points per hour of downtime above the last saved sample, the
restored samples are dropped and the check needs 30 minutes of new ones; the
projection and the 90% hold still apply meanwhile. `--gate` never saves samples, so
while the runtime is stopped it repeats this comparison on every run. The gate
uses the 3-hour burn only in the first 12 hours of a weekly window, and only when the
provider reports no burn rate. After a discard in that period it uses the 12-hour floor
until the runtime is back and has saved 30 minutes of new samples. Later in the week it
uses the week average, so a discard does not affect it. The 90% hold always applies. A
switch to another account of the same provider can still mix both accounts for up to 3
hours if its weekly reset falls within an hour of the old one and its usage is within
that bound, or if it happens without a restart. To clear the samples, stop the runtime,
delete the file and start it again.

## Background completion and review

A native idle state alone does not complete a harness assignment. For newly
admitted background work, the parent can call `task_dispatch_collect` with the
recorded `taskId`, `workKey`, child `sessionID` and admission `generation`. This
read-only native inspection records a harness completion receipt only when the
exact dispatched prompt has a terminal visible answer and a successful idle
boundary. It does not send a prompt, resume inference or accept the overall task.

Pending input, newer execution, compaction, cancellation or failed execution must
not turn an older successful answer into the current result. Review admission
rechecks the collected generation before using it as author provenance. Existing
legacy background records without a generation binding cannot be retroactively
certified by this tool; inspect their evidence explicitly rather than redispatching
solely to obtain a completion flag. Status inspection never collects or starts work.

## Cumulative work and compact continuation

The cooperative ten-minute/30-model-step slice remains. It asks the worker to
give a concise progress update on the current execution; it never forces a return or kills tools. Lifetime
prepared-step and continuation counts survive redispatch. After 120 steps or six
continuations per work key, the next idle-worker admission requires
`workReview: {hypothesis, evidenceReference}`. The whole root/task also aggregates
all recorded lanes and requires reassessment after 240 steps or 12 continuations
since its last review. The parent supplies this from retained evidence; it is not
an additional human permission gate. Acknowledgment advances the review baseline,
not lifetime totals. These are model-step proxies, not token or financial budgets.
Legacy records initialize from their known current slice, not fabricated history.
Long uninterrupted runs still rely on cooperative checkpoint return; there is no
hard mid-request cancellation or guaranteed spending ceiling.

Context observations use the newest completed valid assistant usage after the
latest successful compaction. Input plus cache-read/write counters are included;
these are context measurements, not charged allowance. A streaming placeholder
cannot overwrite a valid observation with zero. Missing or invalid usage stays
unknown. The latest assistant identity remains independent for exact compaction
binding. The lookup scans at most 64 recent assistant messages.

Full and summary status expose `selfContext` for the caller and `context` for each
owned child, with observation identity/time, pressure and a safe next action.
The checkpoint status includes the same high-context advisory. High pressure and
compaction eligibility start at `min(absolute, 80% of the known window)` observed
input tokens, or at the absolute threshold when no window is known. The absolute
threshold defaults to 120,000 tokens and is configurable: `HARNESS_COMPACTION_TOKENS`
(environment, wins), else `configure.py --compaction-tokens N` (persisted as
`compaction_tokens` in `config/configure-choices.json`), else 120,000. A very large
window (for example 872k usable input tokens, whose 80% is ~698k) therefore no longer
defers pressure; status reports the effective `threshold` and `thresholdBasis`
(`absolute_tokens` or `window_ratio`). Before another substantial
continuation, collect current results, retain a concise checkpoint, then use
`compact:true` on the same child when `eligibleForCompaction` is true. Active tools
or descendants, pending admission, stale intent, denied work, an uncollected or
mismatched generation, and another responsible parent prevent that recommendation
from being ready. Context-pressure fields are advice, not new execution permission or a token-based
admission gate. Explicit compaction of a background execution must first preserve
its exact current-generation terminal receipt; compaction cannot erase uncollected
proof. A verified source-evidence snapshot survives an admitted compaction failure
for explicit same-child recovery. A missing or mismatched snapshot requires
inspection; a compaction-only generation is never relabeled as a task result.
Compaction cannot rebind stale intent: deliver the correction through the same
child first. A final completed task needs no compaction.

### Mid-run compaction of a running child

A long-running managed child no longer has to finish and be collected before it
can be compacted. When a running child's observed context reaches the trigger
above, the harness admits one native same-session compaction from the child's
own model-request preparation hook. OpenCode 2.0.30 queues it as a steered inbox
control and runs it only at the next step boundary: after the current model step
and all of its tool calls have settled, before the next model request. It never
runs mid-stream or while a tool call is pending. Additional gates: the record's
current generation is running with current intent and no denial or cancellation;
no explicit parent compaction is in progress (that compaction-wait lock wins);
native state shows the child active with no running tools and no active
descendants; only one mid-run compaction is pending at a time; a later one needs
a new completed observation after the previous compaction and growth of at least
a quarter of the trigger over the first post-compaction observation; a failed
compaction stops further attempts for that generation; at most 8 per generation
and 2 admission failures.

The native summary request receives the preserved assignment as system data: the
handoff brief (bounded copy), the `task_intent` continuation reference, recorded
check results, the latest checkpoint and the previous completion receipt. After the
compaction completes, every later model request of that generation carries the
same frozen continuation, so none of it depends on the summary keeping it.
Compaction IDs are derived from the generation's completion marker, and the
completion and terminal receipt readers accept exactly those compaction rows
inside the generation's chain. Any other compaction still invalidates the
receipt. If the step that admitted the compaction was the final answer, the
compaction runs after it; the receipt still binds that answer. Status shows
`midRunCompaction` (count, pending/last ID and status), never the brief.
`HARNESS_MID_RUN_COMPACTION=off` disables new mid-run admissions. Each compaction
is a model request against the provider's account-wide quota, which other agents
outside this harness also use.

Status never collects, compacts or resumes work. Explicit native same-session
compaction of an idle child must be admitted by the existing parent with the
retained checkpoint; its ordinary authorization still applies. Wait for the matching durable outcome
and idle state, then continue the same worker with refreshed full intent. Do not
interrupt tools, clone a worker, retry a failed compaction unchanged, or manufacture
work to obtain savings. Compaction consumes account-wide quota shared with agents
outside this harness. Root `selfContext` makes pressure visible without inventing
a cross-parent compaction route; only managed running children are compacted
mid-run, as described above.

Keep one bounded lane root → worker. Use a coordinator only for genuinely parallel
or multi-component integration. Batch intent/receipt bookkeeping at meaningful
changes, preserve passing checks, and send reviewers changed findings and evidence.

## Historical copies and migrations

Transcript copies are not interchangeable with the original worker tree. After a
migration, explicitly link a preserved copy to its canonical session:

```sh
harness-session-link --server http://127.0.0.1:3000 --api-base /api \
  --historical ses_example_copy --canonical ses_example_original \
  --token-file /private/path/to/client-token
# Inspect the dry-run result, then repeat with --apply.
```

The helper only accepts loopback servers, checks session identity/directory and
historical inactivity, saves a private metadata backup, and merges
`metadata.harnessMigration`. The token file must be private; credentials and chat
content are not emitted. Existing Basic server authentication can instead use
`OPENCODE_SERVER_PASSWORD` from a secure runtime environment. Never put it in a
shell command or repository.

Marked copies remain readable. Dispatch and model-request hooks reject execution
there and identify the canonical session. This does not merge transcripts, migrate
worker ownership, reparent children, or automatically resume the original. The
operator must carry over a concise context handoff and preserve original workers.
Quiesce submissions to the historical chat while applying the marker. The API
has no atomic idle/version precondition: inactivity checks are snapshots, and a
concurrent submission can still race the metadata PATCH. The helper rechecks
activity and metadata but does not claim atomic migration.
The marker is an operator-maintained recovery aid, not an adversarial security
boundary. Unmarked old copies cannot be identified reliably from title alone.

## What remains

Measure accepted outcomes and account-wide quota deltas over ordinary work before
claiming savings. The live guard and quota view support ChatGPT/Codex OAuth and the
[Claude OAuth adapter](CLAUDE-SUBSCRIPTION.md), and
[routing between them](NATIVE-AND-MULTI-POOL.md) is opt-in. Atomic quota reservations
and adapters for other providers remain future work. Native API integration needs the
required-plugin runtime patch; stock OpenCode is not certified by these unit tests.

## Capability validation and real denials

Match the assignment to tools before dispatch. `harness-reviewer`, scout and
architect are file-reading roles without shell execution. Requested tests or an
executable review require a shell-capable worker; preserve any explicit provider,
model and supported effort choice regardless of the worker role.

`TASK_DISPATCH_CAPABILITY_MISMATCH` identifies invalid role selection before this
call starts a child or attempts native execution. For a new, unadmitted assignment,
the parent may correct the role within the authorized scope and run the normal
admission path. Do not remove required capabilities or relax permissions. This is
not a recovery route around a previous denial: native permission, provider and
financial denials remain blocking, recorded owners retain their exact identity,
and continuing an existing child still requires its stored agent and parent.

## Shared quota gate

`node <prefix>/current/bin/subscription-quota.mjs --gate` prints exactly `ok`, `slow` or `hold` from the cached Claude quota snapshot (no network call) and always exits 0. `slow` = weekly usage projected over 100% at reset; `hold` = used at least 90%, or projected over 115% once at least 35% is used (0.4.12: before that, a busy first day projected from the 12-hour floor held new builders for days; it is now `slow`). A missing or stale snapshot fails open (`ok`) with a note on stderr. External launchers should call it before starting work. Each quota sample's projection, level and decision is logged to `<state>/telemetry/quota-throttle.jsonl`, at most one row per provider and minute. In the first 12 hours of a weekly window the projection uses the used percent averaged over at least 12 hours, so the gauge and the brake work right after a reset; a quota sample from before the reset is logged as the fresh window (`reason: window_expired`, rate source `fresh_window`). Those two values appear only in this telemetry: for such a snapshot the gate prints `ok`, and `--why` gives `ok (reason no_window)`, because the cache reader clears a reset that has passed.

Add `--why` to see what the answer rests on. It prints one line on stderr, for example `quota gate: slow (used 42%, projected 108.3% at reset 2026-12-28T09:00:00.000Z, rate source trailing_burn)`; stdout and the exit code stay the same. The rate source is `provider` (reported burn rate), `week_average`, `trailing_burn` (last 3 hours, only in the first 12 hours of a window) or `fresh_window_floor` (the 12-hour floor). Without a usable weekly window, including when the snapshot predates the reset, the line gives only the reason (`no_window`).

**Brake levels inside the harness (0.4.12).** Level 1 (`slow`) caps new builder children to one active per root and routes each new `senior-builder`, `builder-high` or `builder` child one tier down within its provider: senior-builder and builder-high to the `builder` role's model, builder to the `quick-builder` role's model (not for `risk: high` or `complexity: complex`). Since 0.4.13 the lower tier must also pass the availability checks the dispatcher applies to its own route: with routing policy v1 enabled, a scoped quota for that model that is exhausted (within the reserve), locked, past its reset or ambiguous skips the demotion, and so does a strict task fit (complex or high-risk work with supported preferred candidates) that the lower tier is not one of; the child then keeps its configured tier. Level 2 (`hold`) refuses new builder children unless the user asked for user priority (next paragraph). Running and continued children keep their model; explicit models, overrides, required independent reviews and compaction are never demoted. The router sees a `Dispatch note: weekly quota brake level N ...` line in the handoff result (`metadata.dispatchNotes`). `HARNESS_THROTTLE_DEMOTION=off` turns demotion off; `HARNESS_BUDGET_BRAKE=off` turns off the brake and demotion.

**User priority (0.4.19).** `routing.priority: "user"` in a dispatch is the router's claim. It lifts the brake and the demotion only when the latest user message of the root conversation has its own line `routing.priority: user` (any case, `=` and quotes accepted). The line can be typed by the user or added by the launcher that submits the prompt; OpenCode stores both as user messages. Quoted (`>`) and fenced text, synthetic reminders and assistant text do not count, and an older message does not cover work after a newer one. A failed lookup counts as no. An ignored claim is stated in the refusal or in the `Dispatch note`. Before 0.4.19 the router could set the field itself. The check covers what the router passes to the dispatch tools; it does not stop an agent with shell access from submitting a prompt of its own.

**Remembered refusals (0.4.19).** A brake refusal is kept in the ownership state (`brakeRefusals`), one per root and provider. For ten minutes, or until the weekly reset if that is sooner, it stands in when the brake has no quota reading: a dispatch without `routing`, or a failed quota read. A fresh reading always wins, so a lower level admits work at once.

**Refusal log (0.4.12).** Every real refusal appends one row to `quota-throttle.jsonl`: `{at, event: "denied", reason, code, level, agent, rootID, taskId, provider, unverifiedPriority?, remembered?, projected?, active?, maxActive?}`. The budget brake uses reason `weekly_budget_brake` and code `QUOTA_BUDGET_BRAKE` (the thrown error's `code` too; before this both used `QUOTA_PACE_THROTTLED`); the pace throttle uses `quota_pace_ahead` / `QUOTA_PACE_THROTTLED`. Demotions are `event: "demoted"` rows with `from`/`to`. Rows without `event` are the sampler's per-minute hypothetical `decision` rows.
