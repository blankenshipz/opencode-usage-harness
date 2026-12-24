# Compression diagnostics

To see the results, run:

```sh
harness-metrics --days 7 --json      # context_compression per root; needs HARNESS_OPENCODE_DB
node "$HOME/.local/share/opencode-usage-harness/current/bin/harness-token-saving-report.mjs" --days 7   # masking per day
```

The V2 compression hook writes best-effort local diagnostics to
`$HARNESS_STATE_DIR/telemetry/compression-diagnostics.jsonl`. The stream is
metadata only: it contains a timestamp, session identifier, event type, skip
reason, local processing duration, character counts, and strategy when one was
prepared. It never records tool input, output, prompts, paths, snapshot
references, commands, secrets, model routing data, or provider usage.

Each record has `version: 1`. `candidate` records use the reason `prepared` or
one of these skip reasons:

- **Call not eligible:** `missing_root_tracking` (the start of the call was not
  tracked), `tool_changed` (the finished call names another tool than the tracked
  one), `not_completed`, `protected_tool` (source, edit and control tools),
  `unsupported_tool`, `non_text_content`.
- **Text not eligible:** `already_projected`, `below_minimum`, `input_over_budget`
  (over 1 MiB), `invalid_unicode`.
- **Projection not used:** `no_useful_projection`, `projection_over_budget`,
  `no_net_saving`.
- **Store did not accept it:**
  - `store_busy`: another process holds the writer lock, or this process's own
    writer queue is full or did not reach the result within 2 seconds. When the
    current write has already run for over 2 seconds, a new result is turned away
    at once. A leftover lock also causes this until it can be removed:
    - One whose process is gone is removed by the next write. One without a
      readable owner is removed after 60 seconds, and one that names a live PID
      but no process identity after 15 minutes.
    - One that its live owner twice failed to remove stays until that process
      writes again or exits.
  - `store_record_limit`, `store_byte_limit`, `disk_reserve`: not enough room.
  - `metadata_over_budget`: the record's metadata would exceed 4 KiB.
  - `snapshot_conflict`: an unusable record for the same result is in the way,
    for example one with corrupt metadata. One without metadata is replaced.
  - `store_not_published`: not stored, with no more specific reason.
- **Error:** `processing_failed`.

A `native_original_retrieval` record is emitted when a
native `read` call successfully reads a `chunks.jsonl` or `original.txt` artifact
at the configured store path. It is an observed call count, not evidence that
the whole original was read or used by a model. It covers persisted snapshots
after restarts without recording their paths. Reads of an original saved by
observation masking (under `masked/`) carry `reason: masked`.

An `original_read_failed` record means that a native `read` of an artifact in
either store did not complete, for example because the original was evicted or
the read was denied. A `store_eviction` record reports how many records (`count`)
one write evicted, with one record per `reason`: `unverifiable`, `expired` (older
than 7 days) or `capacity` (older than 1 hour). Its session is the one that wrote
the new result, not the one that owned the evicted records. See
[the store limits](CONTEXT-COMPRESSION.md#originals-and-bounded-retrieval).

`processing_ms` is local elapsed time for the observed block through projection
and optional snapshot publication (including classification on the first block),
or classification time for an excluded tool. Multiple blocks do not re-count
previous blocks' processing time. Diagnostics append asynchronously and failures, capacity
limits, unavailable observers, or malformed telemetry only reduce measurement
coverage; they do not change tool output, snapshots, inference, billing, or
compression admission. A serialized queue accepts at most 256 pending records.
The current 2 MiB file rotates to `.1` when full, retaining only the current
file and one predecessor; older diagnostics are intentionally discarded so a
long-lived runtime can continue observing later traffic without unbounded
storage. After three failed writes in a row, recording pauses for 60 seconds. If the
file is not a regular file (a symlink, FIFO or socket), recording stops until the
service restarts.

No token estimate is produced. The diagnostic record and `harness-metrics`
explicitly report `token_estimate.status: unavailable` because the shared hook
does not select a tokenizer from a guessed model/provider mapping and adds no
tokenizer dependency. Character reduction remains separate from token, credit,
or dollar savings.

`harness-metrics` reads this stream only within the requested session/time
scope. Its `context_compression` object preserves the existing prepared-result
fields and adds `diagnostics_status` (missing evidence is unavailable), `skipped_reasons`, `processing_overhead_ms`,
`native_original_retrievals`, `token_estimate`, and
`invalid_diagnostic_records`, plus the bounded `diagnostics_retention` value.
It also reports `store_evictions` (records by reason), `original_read_failures`,
`masked_original_retrievals` (not included in `native_original_retrievals`) and
`observed_prepared`: the count and the original and projected characters of
`prepared` diagnostics. `prepared_results` counts only records still in the store,
so it falls as records are evicted; `observed_prepared` does not, but it is limited
to the diagnostics retention. Do not add the two.
The metrics reader reads the current file and `.1`, and does not open originals
or chunk files. It counts only record directories named with 64 lowercase
hexadecimal characters; any other directory in the store is ignored, not reported
in `invalid_records`. A record that has no `metadata.json`, or that is evicted
while the metrics are read, is not counted either. A record that cannot be read
(for example because of its permissions) or whose metadata is invalid adds one to
`invalid_records`, and so does a store that exists but cannot be listed. An
unparseable or invalid diagnostics line adds one to `invalid_diagnostic_records`
and to no other counter; the other lines still count.

`skipped_observed_chars` aggregates available bounded text
lengths by reason; absent lengths are unknown, not evidence of zero output.
`savings_status` explicitly reports no observed savings when no projection was
prepared. These counters never contain source, prompts, paths or model tokens.
Use actual coverage to choose future transforms; do not lower safety thresholds
or compress protected reads just to produce a positive savings number.

## Mask adoption

When [observation masking](../README.md#3-batched-observation-masking) clears a result that was
already compressed, it tries to copy the verified original from the compression store. The
outcome is not in the diagnostics stream above. It is in the `observation_mask_batch` rows of
`$HARNESS_STATE_DIR/telemetry/token-saving.jsonl`:

| Field | Meaning |
|---|---|
| `adopted`, `adoptedChars` | Originals copied from a compression record, and their total length |
| `adoptedForeignSession` | Adopted from a record of another session, for example after a fork |
| `adoptedLegacy` | Adopted from a record written before `projected_digest` existed, so only the length of the projected text was compared |
| `adoptFallback` | The text being replaced was saved instead |
| `adoptFallbackReasons` | Counts by reason: `missing`, `unsafe`, `io`, `metadata`, `length`, `projection`, `digest` |

`missing` usually means that the record was evicted first. `projection` means that the
text in the session is not the text whose `projected_digest` was recorded.

## Structured projections

Besides the lossless strategies (`json-whitespace`, `json-table`,
`exact-repeat-lines`, `path-prefix`, `grep-lines`) and the large-result previews
(`search-preview`, `diff-context-preview`), three lossy strategies cover
structured results from the 4 KiB minimum upward:

- `status-json`: JSON with a `status`/`state`/`outcome`/`phase`/`health`
  field. Long arrays keep their first five entries plus every error entry and
  end with an omitted count and status counts; identical consecutive entries
  fold into one with a repeat count; non-error strings over 240 characters are
  cut. Error fields and failed entries stay verbatim and numbers keep their
  source spelling.
- `grep-groups`: text from a single `rg`, `grep` or `git grep` shell command,
  grouped by file with per-file match counts and the first matches of each
  file; `rg:`/`grep:` and error lines stay verbatim.
- `git-summary`: output of `git status`, `log`, `diff --stat`/`--name-only`
  and similar summary commands, alone or joined with `&&`/`;`/`echo`. Long
  file and commit lists keep their first entries and a count by status;
  branch, summary, `fatal:`/`error:`/`warning:` and conflict lines stay verbatim.
  Commands that can print a patch keep the native result (or the diff preview).

Native `grep` results also get a `search-preview` from 4 KiB. Below 16 KiB a
lossy projection is used only when no lossless strategy is useful, and every
projection must still save at least 512 characters and be at most 85% of the
original. Protected tools are never projected: `read` (edits anchor on its
exact text), the `task_dispatch*`, `task_intent`, `task_outcome`,
`task_artifact` and `task_contract` control records, the `check_prepare` /
`check_status` receipt tools and the `large_file_*` guard tools. CodeMode
`execute` calls that invoke one of these get value-preserving projections only
(`json-whitespace`, `json-table`, `path-prefix`). `edit`/`write`/`patch` are
not protected: their confirmations are too small to project and report as
`unsupported_tool`. `harness_health`, `subscription_quota`, `codex_quota`,
`model_status` and `repo_identity` are treated as JSON.

Lossless projections start at 2 KiB; lossy ones keep the 4 KiB floor. Native
`grep` output from OpenCode 2.0.30 has a blank line after every match; the
parser accepts that layout (earlier it rejected it, so native grep never
projected), and `grep-lines` removes the `  Line ` prefixes and blank
separators without dropping a match. The retrieval marker was shortened to
name only `chunks.jsonl` (`original.txt` sits next to it), since its length
counts against every projection's net saving. Every projection ends with the standard
`[harness compacted …]` marker naming the exact saved original and how to
read it.
