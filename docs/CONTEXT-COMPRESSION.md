# Recoverable context compression

The V2 task-outcomes plugin installs automatic compression of **new local tool
results** through OpenCode's `tool.execute.after` hook. Installation and updates
use the existing harness plugin distribution; no extra dependency, provider,
proxy, model call, or agent opt-in is needed. Runtimes without this hook keep their
native results. Legacy V1 does not implement automatic compression.

## Model-family independence

Compression is shared OpenCode middleware, not part of the Codex adapter. It
operates on native tool-result text before provider message serialization and
uses no model IDs, reasoning variants, inference APIs, authentication, quota
telemetry or provider tokenizer. The same eligible result receives the same
projection whether the eventual model is Codex, Claude, Gemini, a local model,
or a future family. This is a runtime contract, not a claim of live testing or
subscription support for those providers.

When adding a provider:

1. Keep `installContextCompression` installed once in the shared V2 tool path
   (currently through `task-outcomes`); do not duplicate it in provider adapters.
2. Preserve its projected content, retrieval marker, structured tool output and
   native read permissions through the provider's message conversion. Run the
   hook regression tests and a real tool/retrieval smoke test for that adapter.
3. Reuse the generic retrieval guidance from `config/instructions.json`; replace
   the **separate Codex-specific financial/routing policy** with that provider's
   tested admission and quota adapter. Do not copy the entire current profile
   blindly or merely expand its allowlist.
4. Measure actual token usage and retrieval quality per family. Character savings
   are not universal token savings; tokenization and prompt caching differ. A
   future token estimator belongs behind a model-specific metrics interface,
   not inside the deterministic projection or billing guard.

Projection is independent of whether an installation enables one subscription pool or several; provider authentication and financial admission remain separate.
Provider-hosted tools that bypass OpenCode's local tool hooks need a separately
validated integration; shared compression cannot cover that path automatically.
See the [subscription adapter contract](SUBSCRIPTION-POOLS.md#adapter-contract-before-enabling-a-provider).

See also [compression diagnostics](COMPRESSION-DIAGNOSTICS.md), [passive cache monitoring](CACHE-DRIFT.md), and [conservative diff previews](DIFF-PREVIEWS.md).

## What it does

- JSON whitespace removal preserves raw numbers, escaped strings and duplicate
  keys. Rectangular arrays become explicit columns + rows, retaining every row
  and value in order. These two never drop a record. JSON with a status field can
  instead get a `status-json` preview, which shortens long arrays and strings.
- Plain grep/glob path lists can share a common directory prefix, retaining every
  suffix and match. Recognized native search output (grep from 4 KiB, glob from
  16 KiB) can instead receive a bounded preview: up to 24 files, 64 grep matching lines and
  three lines per file, within 12KiB of preview text. Exact omission counts and
  narrowing guidance make this explicitly incomplete; the exact original must
  be stored successfully before the preview is published. Narrow and unfamiliar
  formats retain their native output. These previews use no model inference.
- Recognized simple test/build shell commands can collapse **exact consecutive**
  repeated lines with explicit counts and source line ranges. Distinct errors,
  timestamps, paths and numbers are not normalized.
- A single `rg`, `grep` or `git grep` shell command can get matches grouped by file,
  and Git summary commands (`git status`, `git log`, `git diff --stat`) a shortened
  list with counts. Both are previews that omit entries; see
  [structured projections](COMPRESSION-DIAGNOSTICS.md#structured-projections).
- Other shell results and the outer CodeMode `execute` result are eligible only for
  the JSON transformations.
- Large plain Git diffs can omit surplus unchanged context with explicit markers, retaining every file, hunk and change. These are labeled non-applyable previews; originals remain available.
- Only model-facing text changes. Structured `.output`, metadata/exit status,
  file/image blocks and nested CodeMode fallback text remain native. Direct
  source reads, edits, patches, unknown tools and harness control tools are
  excluded. Recognized native MCP registrations receive JSON-only compression. Provider-hosted and background completion results are not covered.

Candidates must be 2,048 characters to 1 MiB of UTF-8 (4,096 for projections that
omit values), and save at least 512 characters and 15%, **including retrieval
instructions**. Projected text must
fit within 24 KiB and 1,500 lines. Oversized, malformed, unprofitable or failed
candidates pass through unchanged; native OpenCode truncation still applies.
No claim is made that fewer characters always means proportionally fewer tokens.

## Originals and bounded retrieval

Before publishing a projection the harness atomically stores:

- `original.txt`: exact UTF-8 output received by this hook.
- `chunks.jsonl`: the same text divided into JSON strings, one per line. Join
  decoded strings in order (strip native read's `N: ` line prefixes and ignore
  its header/footer first) to reconstruct the exact original. Each serialized
  line is at most 1,800 code units, below native read's line clamp.
- `metadata.json`: digests of the original, the chunks and the projected text
  (`projected_digest`), strategy, session identifier, timestamp and character
  counts, with no command, prompt or output text.

These private artifacts live under `$HARNESS_STATE_DIR/tool-output-store` (the
normal harness state directory by default), in 0700 directories and 0600 files.
A stable reference incorporates the originating call, block and content digest.
The marker supplies the exact path. Use **native read** with `offset=1, limit=3`
initially; advance the line offset only if necessary. Native read approvals,
external-directory permissions and the harness large-file guard still apply.
There is no custom retrieval tool with a hidden permission bypass. Originals
survive normal restarts; they are snapshots, not evidence of current file state.

Artifacts share the **local history trust boundary**: another session authorized
to read the artifact path can read it. Source permission revocation does not
revoke an existing snapshot. This is not per-session isolation or per-source
reauthorization. Keep the state directory out of Git, sharing and broad indexes,
just as you would conversation history. Do not widen permissions to read it.

The store holds at most 1024 records or 128 MiB, and reserves 256 MiB of free
disk space. Only published records count; `masked/` has its own budget. When
either limit is reached, only as many records as the new one needs are deleted,
in this order:

1. records whose metadata is missing, corrupt, over 4 KiB or not a regular file
   (symlinks and FIFOs are never followed or waited on), or dated more than 24
   hours ahead;
2. records older than 7 days, oldest first;
3. records older than 1 hour, oldest first.

Records less than an hour old are never evicted. If the rest cannot make room,
nothing is deleted, unless a removal fails partway: records already evicted stay
evicted. Either way, new output passes through normally. Under load, a marker
can therefore point to an original that no longer exists after one hour; run the
tool again, and archive originals you need for longer. Results that
observation masking has cleared are not affected: it copies the verified original
into `masked/` at that point, if the record still exists.

Each process reads a record's size and age once and then only lists the store, so
the first write after a start is the slowest. That first read happens before the
writer lock is taken, 8 records at a time. `.pending-*` directories left by a
crash are removed once they are over an hour old, at most 8 per write.

A duplicate of a stored result reuses its record. A record that has lost its
`metadata.json` is replaced. One with corrupt metadata is left alone, and the new
result passes through (`snapshot_conflict`). Metadata is capped at 4 KiB; a result that
would exceed it passes through (`metadata_over_budget`) before anything is evicted.

Concurrent results in one process queue for the store, at most 32 including the one
being written. A result waits at most 2 seconds; after that, or when the queue is full,
it passes through as native output (`store_busy`). Between processes, a
nonblocking writer lock also falls back to native output while busy.

`.writer.lock` records the PID and the start identity of its owner. A lock left by an
unclean exit is removed by a later write:

- at once, when the process is dead or the PID now belongs to another process;
- after 60 seconds, when the lock has no readable PID;
- after 15 minutes, when the PID is alive but the lock records no start identity.

Do not let 0.4.16 and 0.4.17 processes share one state directory: the older release can
remove a newer lock after 60 seconds.

## Observation masking and this store

Compression shortens a new result once. [Observation masking](../README.md#3-batched-observation-masking)
later clears old results from long sessions, and saves its own copy of each under
`tool-output-store/masked/`. For a result that was already compressed, it **adopts** the
original from the compression record: the record must match the text in the session exactly
(`projected_chars`, and `projected_digest` when present), and the original must pass its
digest check. Otherwise it saves the text it is replacing. An adopted original stays
readable after the compression record is evicted.

The masked store has its own 256 MiB limit and removes whole sessions that have been idle
for more than 7 days. Above 75% of the limit it also removes sessions idle for at least 6 hours,
least recently active first, until it is below 50%. The adoption counts are described in
[compression diagnostics](COMPRESSION-DIAGNOSTICS.md#mask-adoption).

## History stability and measurement

Compression happens once when a root tool call completes. It does not rewrite
old messages or change the provider prompt on every request; no periodic context
rewrite or model-based conversation compaction was added. This avoids introducing
additional history churn, but does not guarantee a provider cache-hit rate.
Interrupted nested calls can conservatively skip compression; root tracking is
bounded and never changes tool execution, retries, or subscription admission.

`harness-metrics` includes `context_compression` per root workload: prepared
results, strategies and before/after character counts. It reads metadata only.
These are prepared projections before later native truncation/publication, not
verified token or subscription-credit savings. Evaluate accepted outcomes,
repeated reads, corrections and actual provider usage alongside these counts.

Headroom inspired conservative recoverable compression, not a dependency or
copied implementation. Pinned source references and attribution are in NOTICE.
Further source-scoped retrieval authorization requires a native permission API;
arbitrary MCP compression, semantic pruning and automated history rewriting
remain outside this implementation.

## Compaction and the prompt cache (0.4.12)

In one measured installation, native compactions wrote their whole input to the
cache fresh (about 76k cache-write tokens each, 22% of all cache writes), and the first step
after a compaction rewrote the cache again. The harness **does not change the compaction
request**, for these reasons:

- **The runtime builds the request.** OpenCode 2.0.30 sends the summary request with the
  compaction agent's system prompt and no tools. The cached prefix of a session is its own system
  prompt plus its tool definitions, so the two requests share no prefix. The harness only
  *admits* compactions (`ctx.session.compact` in `mid-run-compaction.mjs`, router idle compaction
  in `task-dispatch.mjs`); it does not compose the summary request.
- **The hooks cannot make it safe.** The `compaction` hook can add system text and edit
  messages (masking and the mid-run preservation note use it), and `http.request` can rewrite the
  body. Reusing the cached prefix would mean replacing the compaction system prompt with the
  session's, adding the session's full tool list with tool use disabled, and moving the summary
  instruction into a final user message, byte-identical to the session's last request up to its
  cache breakpoint. That changes what the runtime's compaction processor receives and parses (a
  tool-use block, a different instruction position) and would have to track every runtime change
  to the summary prompt. It belongs in the runtime, as a reviewed patch, not in a plugin.
- **"Summary + recent" is runtime-owned too.** How much recent history survives a compaction is
  decided by the runtime after the summary returns; a plugin cannot cap it.

What the harness does instead:

- Masking now fires before compaction (see "Observation masking" in the README), so fewer
  sessions reach the compaction threshold, and each compaction's input is the masked history.
- `plugins/v2/compaction-cache-stats.mjs` logs `compaction_cache` rows to
  `telemetry/token-saving.jsonl`: `phase: "request"` at the `compaction` hook (`estimatedTokens`,
  `messages`, `systemParts`) and `phase: "step"` for the next two completed steps of that session
  (`sequence`, `agent`, `input`, `cacheRead`, `cacheWrite`, `output`, `hitRate`,
  `msSinceCompaction`). No message content is logged. These rows measure that cost and
  will show the effect of a future runtime fix.
