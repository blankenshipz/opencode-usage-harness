# Changelog

## 0.4.19 - 2026-12-31

### Behavior change to check before upgrading

- **`routing.priority: "user"` needs the user.** A router could set it and pass the weekly brake. It now counts only when the latest user message has its own line `routing.priority: user`. Launchers that relied on the router setting the field must add that line to the prompt they submit.

### Weekly brake

- **Refusals are remembered.** After a brake refusal, a dispatch the brake has no quota reading for (no `routing`, or a failed quota read) is refused too, for ten minutes per root and provider. A fresh reading below the brake admits work at once.
- **Ignored claims are visible**: in the refusal text, in the demotion note, and as `unverifiedPriority` in `quota-throttle.jsonl`.

### Shell permissions

- **Fewer false refusals of inline Python and Node code.** A program that changed any file had every string with a slash judged as a delete target, so a script that searched for a route (`"/refinish"`) or an import (`"../components/..."`) was refused. When every call in the program is known and every changed file is a plain literal, only those files are judged. Any doubt (aliases, computed names, unknown calls, shell commands, other languages) is judged as before. Secret reads are checked as before. Both engines.
- **`shutil.rmtree("..")` in inline code is refused.** A target without a slash was not judged before; in a program of that simple kind it is now.

## 0.4.18 - 2026-12-30

### Behavior changes to check before upgrading

- **`no_push_deploy` is enforced again.** From 0.4.0 to 0.4.17 the flag was saved but ignored. A project that still has it now refuses every push, publish and deploy. Remove it with `configure.py --replace --full-auto-allow-deploy DIR` if that is not wanted.
- **`harness-router` moves from STRONG to BALANCED** with the next `configure.py --replace`, which a deploy runs. `--router-tier STRONG` keeps the previous model.

### Shell permissions

- **`no_push_deploy`** (`--full-auto-no-deploy DIR`): `git push` in any form, `gh pr create|merge`, releases, package and image publishing, and deploy commands are denied under the new rule `publish`, also when chained, wrapped, aliased or run through `sh -c`.
- **`no_push_main_or_deploy`** (`--full-auto-no-push-main DIR`), new: refuses deploys, `sudo`, `ssh` and pushes that reach `main` or `master`, and allows pushes of feature branches. A push without a branch is judged by the current branch and the push settings; when these cannot be determined it does not run, and the agent is asked to name the branch.
- **Flags follow the repository.** A session in a linked git worktree has the flags of the listed project it was created from. `--full-auto-allow-deploy` removes both flags.
- **Managed worktrees.** OpenCode's worktrees in `<xdg data>/opencode/worktree/` are no longer blocked as part of the protected install, so `git status`, tests and builds work there. The rest of the install stays closed, also through `..` and symlinks.
- **Legacy engine.** Protected paths are also resolved the way the kernel does it (`link/../x`). Both flags work on this engine too.

### Tests

- The public source audit passes again: a test fixture used a private LAN address.

### Router tier

- **`--router-tier BALANCED|STRONG`**, saved as `router_tier`. The default is BALANCED: routers on STRONG cost more than the builders they directed.
- **`harness-router-high`**, new: the same role on STRONG, selected per session. A BALANCED router is told to send hard judgment calls to STRONG roles and to recommend this agent when orchestration itself stays unclear.

## 0.4.17 - 2026-12-23

### Token savings

- **Compression store keeps accepting results (M1).** A full store now also evicts records older than one hour, oldest first, after unverifiable and week-old ones. Records under an hour old are never evicted; if the rest cannot make room, nothing is deleted, unless a removal fails partway: records already evicted stay evicted. The limit is 1024 records (was 256) or 128 MiB. One record that cannot be deleted no longer blocks the write.
- **Shorter writer lock.** Record sizes and ages are cached per process, so a write lists the store once instead of reading every record. The first-write scan runs before the lock, 8 records at a time.
- **Concurrent results are compressed.** Concurrent results in one process no longer skip compression with `store_busy`; they queue (at most 32).
- **Projection digest.** Record metadata has a new `projected_digest`, the SHA-256 of the exact text given to the model.
- **Leftover `.pending-*` directories** older than an hour are removed, at most 8 per write.
- **Masks keep their originals (L-a).** When masking clears an already-compressed result, it copies the verified original into the mask store instead of pointing at the compression record. Evicting that record no longer changes the masked prefix after a restart. If the record is missing, fails verification or covers only one block of the result, the replaced text is saved instead. A record is adopted only when its `projected_chars` (and `projected_digest`, when present) match the result text exactly; reads refuse symlinks, FIFOs and oversize files, and a symlinked store root. Masks made by earlier versions may still be dropped once.
- **Abandoned mask-state temp files** older than an hour are pruned.
- **Upgrade note.** A compression marker can now point to a missing original after one hour under load, rather than seven days.
- **Upgrade note, writer lock.** `.writer.lock` now holds the PID and a process start identity. A 0.4.16 process sharing the store cannot parse it and may remove such a lock once it is 60 seconds old; a write takes far less.

### Telemetry

- **Diagnostics.** New `store_eviction` and `original_read_failed` records; reads of masked originals are counted. `harness-metrics` adds `store_evictions`, `original_read_failures`, `masked_original_retrievals` and `observed_prepared`. Existing keys keep their meaning.
- **Mask adoption.** `observation_mask_batch` adds `adopted`, `adoptedChars`, `adoptedForeignSession`, `adoptFallback` and `adoptFallbackReasons`; `harness-token-saving-report.mjs` sums `adopted` and `adoptFallback` per day.
- **Adoption detail.** `adoptFallbackReasons` reports read errors such as `EMFILE` or `EACCES` as `io` instead of `unsafe`. `observation_mask_batch` adds `adoptedLegacy`, the adopted records without a `projected_digest`.
- **New skip reason.** `metadata_over_budget`: the record's metadata would exceed the 4 KiB that readers accept.
- **Diagnostics recover.** A failed write no longer stops compression diagnostics until restart. Three failures in a row pause them for 60 seconds; a symlink or other non-regular target still disables them.

### Tests

- **Compression to masking.** New tests run the pipeline end to end and race adoption against eviction.
- **Symlinks (L-c).** Tests cover symlinked compression records and files, and a symlinked mask store for both writing and pruning.

### Hardening

- **Bounded store reads.** `metadata.json` and duplicate-snapshot reads refuse symlinks, FIFOs and oversize files. Records with such metadata are evicted first; a FIFO there used to block the writer while it held the lock.
- **Bounded mask reads.** Mask-store metadata (4 KiB) and mask state (16 MiB) are read the same way, so a FIFO can no longer stall pruning or a session's requests.
- **Writer lock.** A lock left by a process whose PID was reused is recognized by its start identity and removed; a lock that names a live PID without an identity is removed after 15 minutes. Lock reads are bounded, and a writer removes only its own lock. Removing its own lock is tried twice; one that still cannot be removed is recovered by this process's next write. A PID above 2^31-1 counts as unreadable.
- **Writer queue.** A result waits at most 2 seconds for earlier writes, then passes through uncompressed (`store_busy`). Paths that resolve to the same store share one queue. A result that timed out releases its memory at once instead of when its turn comes.
- **Unusable duplicates.** A duplicate record without `metadata.json` is replaced. If the replacement cannot be published, the old record is put back, by a later write if necessary, so markers that point to it keep working. One that is corrupt or missing another file is skipped as `snapshot_conflict` instead of failing the write. A Unix socket at `metadata.json` makes a record unverifiable, so it can be evicted; it used to stay forever and fail duplicate writes.
- **Metadata cap.** The compression and mask stores refuse to write metadata over 4 KiB, before evicting or creating anything.
- **Pruning keeps originals after a transient error.** A mask original whose metadata cannot be read for a reason such as `EMFILE` is kept in that pass. It used to count as an orphan and could be deleted while its session was active. After a lasting error (`EACCES`, `EPERM` or `EIO`) it is removed once it is 7 days old, unless a session active in that time refers to it or such a session's state cannot be read. Both this and the age of an idle state file are checked again just before removal, so a session that resumes during a prune keeps its masks and originals. An original that cannot be removed no longer counts as an evicted session on every pass.
- **Bounded metrics reads.** `harness-metrics` reads compression metadata and diagnostics without following symlinks, blocking on a FIFO or exceeding the size limit, and counts only directories with a 64-hex record name. Each record is read through a handle on its directory, so replacing it with a symlink mid-read cannot redirect the read. A record or store that cannot be read counts in `invalid_records` instead of being left out, and a record evicted during the read is not counted. A deeply nested line no longer crashes the command, an invalid byte no longer discards the whole diagnostics file, and an event with an invalid `processing_ms` counts only as invalid.
- **Mask state after a transient error.** When a session's mask state cannot be read for a reason such as `EMFILE`, that request goes out unmasked and the next one reads it again. An empty set used to be remembered, and the next batch then overwrote the saved masks. A failed count of the mask store's size is likewise repeated on the next save instead of treating the store as empty, which let it grow past its limit.
- **Diagnostics writes do not follow links.** Compression diagnostics are appended through a handle opened without following a symlink or blocking on a FIFO, so swapping the file just before a write cannot change another file. Such a target disables diagnostics, as before.

### Documentation

- Compression candidates start at 2,048 characters (4,096 for projections that omit values), not 4,096 as the README and compression guide said.

### Quota pacing

- **Burn guard after a restart.** Weekly burn samples are saved to `burn-pacing/samples.json` in the state directory (0600, at most 64 windows of 96 samples, written atomically) and loaded on first use. A restarted process no longer waits 30 minutes before the trailing burn guard works. A missing, corrupt, oversized, symlinked or group/other-readable file is ignored. `HARNESS_BURN_PERSIST=off` turns it off.
- **Restored samples from another account.** Restored burn samples are dropped when the first reading after a restart is more than 2 points plus 5 points per hour above the last saved one (another account, or a very fast burn while the process was down). The trailing guard then restarts its 30-minute warm-up instead of reporting a false "ahead".
- **Burn sample directory.** Each save resets `burn-pacing/` to 0700 and removes temporary files older than 10 minutes that a crash left there.
- **Clock set back.** When a reading is more than 5 seconds older than the last burn sample, the samples of that window are dropped and the 30-minute warm-up restarts. Before, a step back could inflate the 3-hour burn into a false "ahead", or switch the guard off until the clock caught up.
- **Why the gate says so.** `subscription-quota.mjs --gate --why` also prints the used percent, the projection at reset and the rate source on stderr. Stdout and the exit code are unchanged.
- **The explanation cannot change the answer.** `--gate --why` writes the explanation after the answer is fixed, and a failed stderr write is ignored.
- **Gate documentation.** `USAGE-CONTROLS.md` now says when the gate uses the 3-hour burn (only in the first 12 hours of a week, and only without a provider burn rate). It also says that a snapshot from before the reset gives `ok (reason no_window)`; `window_expired` and `fresh_window` appear only in the quota telemetry.

### Telemetry

- **Completion ledger under contention.** The writer waits for a locked database for its whole time budget, including while the database is first switched to WAL, instead of failing after 5 seconds or immediately. The concurrent-writer test no longer depends on machine load.
- **Completion ledger writer slack.** The writer stops 2 seconds (or half of a short timeout) before the kill timer, so a slow interpreter start no longer gets it killed mid-wait.
- **Completion ledger budget floor.** The write budget is never below 1 ms, whatever timeout is passed. The budget and the kill timer now come from the same normalized timeout, so a numeric string works and a timeout above 2^31-1 ms no longer kills the writer after 1 ms.
- **Large completion ledgers.** Reading accepts pages of up to 64 MiB instead of failing with "ledger read failed" above 1 MiB, and `readCompletionLedger` takes a `timeout` (default still 8 seconds). Reader and writer normalize it the same way, to a whole number of milliseconds from 1 to 2^31-1: a numeric string or a fraction works, and `0` now means 1 ms in the reader instead of no limit.
- **Corrupt completion ledger rows.** A ledger row whose record cannot be decoded is counted as malformed and skipped, where one such row used to make `completion-telemetry-report.mjs` fail. An unreadable database or a missing table is still an error.

### Deploy safety

- **Configuration is checked before the switch.** `configure.py --check` validates models, routing policy, persisted choices and the Claude auth plugin and writes nothing. `deploy` and `rollback` run it for the target release first and refuse with exit 7 ("nothing was changed"), where they used to switch, fail and restore (exit 5). `--dry-run` runs it too. A release whose `configure.py` has no `--check` is not checked.
- **Configuration check override.** `--skip-configure-check` skips the configuration check for `deploy` and `rollback`. A configuration that `configure.py` rejects then fails after the switch and is restored (exit 5).
- **Dry run of an unverified release.** `--dry-run --skip-validate` does not run the release's `configure.py`, and says so. The note adds that the real deploy will check the configuration.
- **Configuration check detection and message.** `--check` support is detected with either quote style, and the refusal message is printed without control characters.
- **Installer lock.** A `harness-manage` command that finds the prefix lock held prints the holder's PID and command and gives up after 300 seconds (`HARNESS_INSTALL_LOCK_WAIT`), instead of waiting silently without limit. The holder line is cleared on release, and releasing the lock twice is a no-op. Releasing ignores only operating system errors; any other error is reported, and the lock is still released.
- **Interrupted pointer-only rollback.** Ctrl-C, SIGTERM or SIGHUP while `rollback` swaps `current` and `previous` puts the original pair back. Before, both could end up on the same release, and the next rollback refused with "nothing to roll back to". A failed link replacement no longer leaves a temporary `.current.*` or `.previous.*` link behind. A SIGTERM or SIGHUP that was already ignored at the start (SIGHUP under `nohup`) stays ignored, in `deploy` too, so a hangup no longer aborts either command.
- **Gateway that did not stop.** `--restart` warns when the old gateway is still running 10 seconds after SIGTERM, or cannot be signalled for lack of permission; both used to be silent. The exit code is unchanged, and nothing is killed with SIGKILL.
- **Backup pruning cannot stop a deploy.** An old backup that cannot be read or deleted (for example one left by another user) is named in a warning and skipped, where it used to abort every deploy with a traceback. The backup marker is deleted last, so a partly deleted backup is tried and reported again by the next deploy.
- **Rollback with an unreadable backup.** `rollback --workrelay-dir` refuses with exit 7 when a backup it cannot read may be newer than the one that records the workrelay HEAD, instead of failing with a traceback. Pass `--workrelay-ref` to choose the commit.
- **`CDPATH` is ignored.** `deploy-live.sh`, `rollback-live.sh` and `recover-live.sh` no longer resolve a relative `--prefix` to another directory when `CDPATH` is exported, and `install-git-hooks.sh` no longer fails when run by a relative path.

### Tests

- Burn persistence: an implausible jump after a restart, a plausible rise, the allowance growing with the downtime, and no jump rule without a restart. Also directory mode and leftover temporary files, equal-label windows across a restart, and two processes saving at once.
- Installer lock: a second process really holds the lock, is named in the message, and the lock is taken once it exits.
- `test_codex_quota.py` no longer depends on process start-up time: concurrent readers are released by a gate instead of a 0.2 s sleep, the lock timeout uses a fake clock, and RPC deadlines leave room for a slow interpreter start.
- The gateway PID test waits until its child processes are running, so it no longer fails when `/proc/<pid>/cmdline` is still empty.
- `--gate --why`: the `trailing_burn` and `fresh_window_floor` rate sources, an expired window, and a stderr whose write throws (this fails without the fix). The `/dev/full` case stays as a regression guard only.
- Burn persistence: the two processes saving at once now provably overlap, and neither outlives the test when the other cannot be started.
- Rollback: the refusal is tested for a backup of the same age as the match and for one whose age cannot be read, also as root.
- Deploy: dry runs assert that the release was verified, and a failed verification never runs `configure.py`.

### Hard-deny v2 (7-layer pure-JS bash AST classifier)

- **7-layer bash AST hard-deny pipeline (`plugins/v2/hard-deny/`).** Replaces regex-based shell matching with a pure Node ESM parser and classifier: L0–L1 bash tokenizer and AST parser (`shell-syntax.mjs`), L2 abstract value & variable/loop/expansion evaluator (`shell-values.mjs`), L3 wrapper/sink/command-carrier/credential-printer specs (`command-specs.mjs`) and inline-script analysis (`inline-code.mjs`), L4 path/secret/git-metadata region checks (`regions.mjs`), L5 policy rules H/X/S/O with 250ms time budget and fail-closed totality (`classify.mjs`), and L6 decision adapter (`index.mjs`).
- **Engine toggle and rewrite-deny messaging (`plugins/v2/full-auto.mjs`).** Defaults `hardDenyCheck` to the v2 engine; set `HARNESS_HARD_DENY_ENGINE=legacy` to select the 0.4.3 classifier. `ASK` (`rule === 'opaque'`) outcomes now emit a rewrite-deny message asking the agent to re-issue plain commands with literal paths instead of recording a policy blocker.
- **1361-case golden corpus and test suites.** Adds `tests/fixtures/hard-deny-corpus.txt` (836 DENY, 133 ASK, 392 ALLOW), fixture and differential test helpers, and syntax/value/corpus test suites.
- **Adversarial review findings closed.** Git aliases from `-c`, `git config` or `GIT_CONFIG_*` are expanded with the arguments and directory they are called with; `process["env"]`, destructured `process`/`Bun`, awk `ENVIRON` output and Perl `open` without parentheses are recognized; `find -name` listings are checked against the files on disk; `**` is expanded under `globstar`; `core.alternateRefsCommand` and `GIT_PROXY_COMMAND` count as commands.
- **Delta review findings closed.** `find` tests placed after the first action, or in a negated group, no longer narrow what is judged; a tree that is missing or too large to walk asks unless the name pattern ends in a source extension; more spellings of the `process`/`Deno` environment are recognized (`node -p process`, `import("process")`, comments, `process.report`, `throw`, computed names); a secret path in inline code asks even when no known reader is found; `jq` programs that print `env`/`$ENV` and `rg -g` globs that reach secret files are denied; long git alias bodies ask instead of overrunning the time budget; `awk` may print a non-secret `ENVIRON["NAME"]`.
- **Second delta review findings closed.** After `env |` or `$ENV |`, `jq` may use one non-secret member or `keys`/`length` and nothing else in that stage (`env|.HOME,.GITHUB_TOKEN` is denied). `rg` with a pattern that matches every line is checked against the files on disk that it would print: hidden files and those covered by `.gitignore`, `.ignore` or `.rgignore` are left out, the last matching `-g` glob decides, and a project that cannot be inspected asks. String literals in inline code are scanned in linear time, and a `%`-literal without an end asks.
- **Wave 6 search bypasses closed.** `rg` and recursive `grep` are checked against the files on disk for every pattern that matches nearly every line (at most one literal character in a top-level alternative, such as `\w`, `[a-z]`, `e` or `x|`) and for `-v`/`--invert-match`/`--passthru`: `grep -rv zzzz .` in a project with a `.env` is denied. The `rg` check also covers `.gitignore` rules that `rg` 14 does not apply when a subdirectory is searched, `!` rules under `--no-ignore-vcs`/`-dot`/`-parent`, an `--ignore-file` that is unreadable or has `!` rules, an unignored `node_modules`, and rules such as `sub//`, which match nothing. `rg -L`/`--follow` and `grep -R` judge a symlinked file by its target as well, and ask when they would enter a symlinked directory.
- **Wave 6 search tools and false-positive trims.** `rgrep`, `ugrep`, `ug` and `ack` are judged like `grep -r`, and `ag` like `rg`. `diff -r` without `-q` reads both directories with everything below them, so `diff -r . ../backup` in a project with a `.env` is denied. Grouped alternatives (`(a|e)`), optional groups and `\p{L}` count as matching every line, `git grep --no-index -v` is checked like `grep -rv`, and `rg --no-ignore-vcs` with such a pattern is also checked against `node_modules`. For `rg`, `.git/info/exclude`, single-level braces (`*.{pem,key}`) and backslash escapes in ignore files are now understood, so files they hide no longer cause a denial; a rule `rg` may read differently hides nothing. `find -name '*.md'` and other document patterns (`markdown`, `mdx`, `rst`, `adoc`), and `-iname '*.TS'`, no longer ask in a tree that is too large to check.
- **Wave 7 search patterns.** More spellings of a pattern that matches nearly every line are recognized: characters written by their code (`\x65`, `\u0065`, `\145`, `\N{U+65}`), `\Q…\E`, `\K`, `\<`, `\b{start}`, grep's `\+` and `\?`, atomic groups, comments, `(?x)`, and `rg -e=e`, which searches for `e`. `git grep --untracked -v` is checked like `grep -rv`. `rg` with a pattern that cannot be resolved (`rg "$x"`, `rg -f file`) asks when it would reach a secret file on disk. The parser rejects `a | ! b`, as bash does.
- **Wave 7 search trees and false-positive trims.** `rg --no-require-git` applies `.gitignore` outside a repository, both for the files it hides and for those a `!` rule shows. `rg -u`, `--unrestricted` and `--no-ignore` with a pattern that matches nearly every line are also checked against `node_modules`. The program after `yq e`, `eval`, `ea` or `eval-all` is checked, so `yq e -n 'env'` is denied and `yq e '.env.X' ci.yml` is allowed. `diff -r` of two existing directories is denied only for secret files that both have; with `-N`, `-P`, `--ignore-file-name-case` or a directory that does not exist, every secret file still counts.
- **Wave 8 search patterns.** `rg -f -` reads its patterns from stdin and searches the directory; `git grep --not` and parenthesised expressions under `--untracked`/`--no-index` are checked like `-v`; PCRE-only spellings (callouts, `\g<1>`, `(?&n)`, `(*atomic:…)`, `(?'n'…)`, `(?^:…)`, `(*SKIP)`, conditionals) and grep's `\(zz\)\?e` count as matching every line. `\+` and `\?` are quantifiers only for basic-regexp greps, a leading `=` is dropped only for `-e`, and `git grep -l -v` prints names only, so `rg 'i\+\+'`, `rg '=>'` and `grep -rnE '\?\?' .` are allowed again. Patterns that `rg -f -` cannot resolve ask, and `git grep -O`, which opens whole files, is not taken for a names-only search. The parser rejects `<(` and `>(` inside `${…}`, and repeated searches of one tree in a command walk it once.
- **Wave 8 directory diffs and yq.** `diff a b` on two directories (also `sdiff` and `--from-file`/`--to-file`) is checked for secret files at the top level that both have; with `-N`, `-P` or `--ignore-file-name-case`, a secret file in either one counts. `git diff --no-index` reads both trees unless its options print names or statistics only (`--stat -p` prints contents). yq options that take a value (`-o`, `-p`, `-I`, `--expression`, `-f`) no longer hide the program, and `yq -i --from-file` is checked for the files it overwrites; `envsubst` with a secret variable name and `load("…")` (or `load_str`, `strload`, …) of a secret file are denied, and a computed `load()` asks. Names given to `--exclude`, `--exclude-dir` and `diff -x` are no longer judged as files that are read, for `grep`, `diff`, `tar` and `rsync`.
- **Wave 8 review findings closed.** `git grep` options that a later `--no-…` takes back (`-l --no-name-only`, `-q --no-quiet`, `-E --no-extended-regexp`) no longer count. `grep --exclude` leaves out only files, `--exclude-dir` only directories, and a `grep`/`diff -x` pattern with a slash nothing, as in the real tools; an `--exclude` before an `--include` is not relied on. The options of `grep`, `diff`, `git grep` and `git diff` that take a value are listed, so that value (`--group-separator -E`, `-I --stat`) is not read as an option, nor `--word-diff` as `--word-diff-regex`; `yq --string-interpolation` takes no value. In `git diff --no-index`, `-s` drops the formats before it, so `--name-only -s -p` prints contents. `rg -f -` keeps an empty last pattern line, and empty input matches nothing. `diff` counts files, directories and links that the same command creates, and a second directory that does not exist (yet) makes every secret file in the first one count. `diff` with thousands of operands is checked in linear time and within the time budget.
- **Wave 8 delta review findings closed.** `diff -L` takes a label, so `diff -L --exclude=key.pem a b` and `diff -L -q a b` are judged as the content comparisons they are; it was the one value-taking option of GNU diff 3.10 missing from the list, and a label is no longer taken for a file. Something created at a path that cannot be resolved (`touch "$(…)/key.pem"`, `touch docs/${f##*/}`, `xargs -I{} touch docs/{}`, `find -exec`, `parallel`, `cp`, `mv`, `ln`, `install`, `tee -a`, `>>`, or in a directory that is not known) may be any file in a later `diff` or `diff -r`, so comparing a directory that holds secret files is denied after it. The exception is a name that has no slash (`log-$$`) in a directory without links of that name: it counts only there. `$dir/{}` with several values of `$dir` is filled in by `xargs` and `find -exec`, and asks when it is part of a program. With `parallel` and items that are not known (`ls $dir | parallel cat $dir/{}`), such a word asks where it is read or written. The same holds when it is attached to an option (`--env-file=$dir/{}`, `-f$dir/{}`): the value of that option is judged, and a `--include` or `-g` glob spelled that way leaves no file out. An exclude or a `!` glob with several possible values (`for x in key.pem zzz; do tar cf - --exclude=$x ops; done`, also `rsync`, `ag --ignore` and `rg -g`) leaves nothing out, because each iteration applies only one of them. A read in a directory named by an item that is not known asks (`parallel env -C$dir/{} cat a.txt`, `sudo --chdir=`); with a single known start (`xargs -I{} env -C ~/{}`), only a recursive search that could print secret files does.
- **Wave 8 fifth delta review findings closed.** A `tar --exclude` counts only for the operands after it, and not after `--anchored` or, when it has wildcards, after `--no-wildcards`; `--add-file` names a file that is read, and the value of another option (`--label --exclude=x`) is no exclude. An `rsync --exclude` after an `--include` or filter that may let a secret file through is not relied on. `xargs -I`, `-n`, `-L` and `parallel` with several known items are judged one command at a time as well, so `printf 'key.pem\nzzz\n' | xargs -I{} tar cf - --exclude={} ops` is denied. In a directory named by an item that is not known, a container mount of a relative path and a script with a secret-like name ask, the known starting directories are kept through a further `env -C`, and `bash .env` is denied in any directory that is not known.
- **Wave 10 option values, tar, git and yq.** Options from `TAR_OPTIONS`, a `tar` word that is one option or another in a loop, and chained `-C` are judged as `tar` applies them; `xargs -I`/`-d`/`-0` and `parallel` take whole lines (or the whole input) as items, `xargs -s` may split them, and `parallel eval` runs its text; long mount and argument lists stay within the time budget. An option with an attached value that is not known (`awk -F"$sep"`, `grep -rA$N`) is judged like the spaced form. `awk -i`/`-E` and `git grep -f` files and the `git grep -O` command are checked; `git diff` with a path outside the repository is judged like `--no-index`; `yq` `eval("…")`, a computed `eval`, a split `envsubst` name and `--shell-key-separator` are recognized; `docker --mount` is judged like `-v`, and mounting `~/{}` asks. No longer stopped: `rsync --include='src/***' --exclude='*'` when `src` holds no secret file, and `python3 -c`, `node -e` or `perl -e` in a loop when every program text is known.
- **Wave 10 review findings closed.** A secret in `curl -w`/`--write-out` is printed, so it is denied in every spelling. Other `curl` and `wget` options with a secret in the same word (`-A"$API_TOKEN"`) are denied, except the credentials `curl -H` and `-u`. `xargs` with a `-n` that is not known judges each item alone as well, and the options after a word such as `-P"$n"` still count. `-n` (other than `-n1`), `-L` or `-l` next to `xargs -I`/`-i`/`--replace` may cancel it, so the command is judged with the items appended as well, and `--max-lines` without `=` no longer hides the command after it. `git diff` of two paths is judged like `--no-index` when `GIT_DIR` or `--git-dir` is not a repository, or the current directory is inside `.git` or a bare repository. Many `rsync` includes with many sources stay within the time budget.
- **Wave 11 xargs options and git repositories.** Every `xargs` option is read as `xargs` does: clusters (`-ri`, `-ti`), abbreviations (`--repl`), `--eof` without a value, options after `-P$k`, and an option word from a loop. The last of `-I`/`-i`/`--replace` and `-n`/`-L`/`-l` counts, so `xargs -L1 -I{} cat docs/{}` is allowed. `git diff` of two paths is also judged like `--no-index` with an empty `GIT_DIR`, with `--bare`, with a `GIT_OBJECT_DIRECTORY` or `GIT_COMMON_DIR` that is not usable, and when `GIT_CEILING_DIRECTORIES` hides the repository; with a work tree other than its own (`GIT_WORK_TREE=. git -C docs diff -- ops`), the tracked files it prints are judged. No longer stopped: `git diff` after `env -u GIT_DIR`, and `git --work-tree=..` in a bare repository outside a checkout.
- **Wave 11 review findings closed.** `git --bare` does not replace a `GIT_DIR` that a failed `unset` (of a readonly variable) may have left, so `git --bare --work-tree=. reset --hard`, `checkout -f`, `checkout -- .` and `clean -fdx` ask after one. `git diff` with a work tree that does not contain the current directory takes its operands from the top of that work tree (`git --work-tree=docs diff -- ops` is denied, `-- docs` allowed). A `GIT_CEILING_DIRECTORIES` that is only partly known may hide the repository.
- **Wave 11 delta review finding closed.** A shell alias (`!git …`) and a child shell (`bash -c`) also keep a `GIT_DIR` or `GIT_WORK_TREE` that a failed `unset` may have left, so `git reset --hard`, `checkout -f`, `checkout -- .` and `clean -fdx` ask there too, as they do when run directly. `env -u`, `--git-dir` and `--work-tree` still replace it.
- **Wave 11 second delta review finding closed.** A `GIT_DIR` or `GIT_WORK_TREE` that a failed `unset` may have left no longer hides an outside repository named in the same command: after `unset GIT_DIR`, `git -C <outside> reset --hard`, `clean -fdx`, `checkout -- .` and `stash clear` are denied, directly and through `awk`, `bash -c`, inline code or a shell alias.
- **Wave 11 third delta review findings closed.** `--bare` after a directory that could not be resolved (for example `-C $x` or `cd $x`) no longer hides an outside `--work-tree` or `--git-dir` named in the same command: `git -C $x --work-tree=<outside> --bare reset --hard`, `cd $x && git --bare --work-tree=<outside> checkout -f` and `git -C $x --git-dir=<outside>/.git reset --hard` are denied, directly and through `awk`. A directory that is not resolved still asks, and the directories that are known are judged as well.

## 0.4.16 - 2026-12-22

### Quota pacing

- **Burn guard under heavy dispatch (T1-A).** Weekly burn samples are stored at most every 2 minutes (up to 96), so frequent calls no longer shrink the history below 30 minutes and switch the guard off.
- **Burn sample store (L-a, L-b).** Entries without a sample in the last 3 hours expire, and a full store evicts expired entries first, then the least recently sampled one, instead of the first inserted. Equal-label windows in one poll stay separate when their usage differs by less than one point.
- **No false "ahead" right after a reset (T1-B).** In the first 5% of a window, `quotaPace` no longer projects from the window-to-date average unless the provider reports a burn rate. It uses the older rule there: more than ten points ahead of pace.

### Token savings

- **Compression store no longer stops for good (C1).** At 256 records or 128 MiB, records older than 7 days (or with missing or corrupt metadata) are evicted, oldest first, until the new one fits. `masked/` and leftover `.pending-*` directories no longer use up record slots. If too few records are old enough, nothing is deleted and new results still pass through. A compression marker more than a week old can now point to an original that no longer exists; when observation masking clears such a result, it saves the text it replaces instead of reusing the dead path.
- **Stale writer lock (C2).** A `.writer.lock` whose PID is dead, or that has no readable PID and is over 60 seconds old, is removed instead of disabling compression until someone deletes it.
- **Compression metrics (C3).** `harness-metrics` counts all 10 strategies. `status-json`, `search-preview`, `grep-lines`, `grep-groups` and `git-summary` were reported as invalid records.
- **Long child reports keep their ending (T2-E).** A final report over 16,000 characters is returned as its first 10,000 and last 6,000 characters with the truncation note in between, so a closing verdict is no longer lost.

### Configuration

- **Invalid persisted choices (N2).** `configure-choices.json` with valid JSON but invalid values exits 2 with "nothing was changed", like unreadable JSON. It used to exit 1.

### Tests

- Every `tests/*.test.mjs` imports `setup-isolation.mjs` first, so running one file directly no longer writes to the live state directory. A test enforces this.
- The path-escape cases in `v2-permission-waits.test.mjs` work at any temp directory depth (N1), and a new test checks that `VERSION`, `package.json` and the changelog agree.

## 0.4.15 - 2026-12-22

Fixes from the Fable pre-deploy review of 0.4.14 (one Medium, five Lows and a nit). No hard-deny or permission decision changes: `plugins/v2/full-auto.mjs` and `plugins/v2/shell-guard.mjs` are byte-identical to 0.4.14, and no file pinned by the workrelay bridge changed. Combined suites: Node 883 tests, Python 351 tests, all passing.

### Deploy safety and recovery

- **Model validation no longer blocks rollback or recovery (M1).** `rollback` only warns when the running service's `/api/model` lacks a configured tier, because the running release may be the broken one. New `deploy --allow-missing-models` does the same, and `scripts/recover-live.sh` passes it when the installer supports it. A normal deploy still exits 7. `docs/MAINTENANCE-RECOVERY.md` documents "stop the service, then roll back" for the 0.4.14 installer.
- **Permission repair without the owner-read bit (L3).** `repair-permissions` tightens paths such as a 0040 file or a 0070 directory, which it could not open before. It uses an `O_PATH` descriptor checked against device, inode, owner and type, and never follows a symlink. It still only removes bits, so such a path ends at 0000. The gateway permission check now reports a directory or file its owner cannot access (exit 7) instead of accepting 0000.
- **Directory fsync (L7).** The parent directory is fsynced after the atomic replace of the bridge config and of the other files deploy writes. It is best effort where a filesystem does not support it.

### Configuration

- **Symlinked `routing-policy.json` (L5).** `configure.py --replace` keeps the link and no longer changes the mode of its target. `--no-routing-policy` removes the link only. A dangling link is an error, not a missing policy.
- **Invalid input files (L6).** A malformed or invalid installed policy, `--routing-policy` file, `--models` file or `configure-choices.json` exits 2 with one message and no traceback, before any write. **Deploy effect, since 0.4.14:** an invalid installed `routing-policy.json` makes deploy fail cleanly (restore, exit 5); it used to be dropped silently. Fix the file, or run `configure.py` with `--routing-policy FILE` or `--no-routing-policy`.

### Quota pacing

- **Stable weekly window keys (L4).** The `source` of an Anthropic weekly window is built from the limit's own kind, model and name fields instead of `limit:<index>` or `seven_day`. Reordering `limits`, or a poll without `seven_day`, no longer resets or mixes burn samples. Windows with equal labels are told apart by their reset time. Samples are kept in memory only, so there is nothing to migrate.

### Docs

- **README.** Without a gateway only the permission checks are skipped; guard pins are still checked.

## 0.4.14 - 2026-12-22

Guard pin checks, box-restore recovery, routing policy preservation, pacing fixes and current Claude model references (branches dec22-ha and dec22-hb). No hard-deny or permission decision changes: `plugins/v2/full-auto.mjs` and `plugins/v2/shell-guard.mjs` are byte-identical to 0.4.13. Combined suites: Node 881 tests, Python 340 tests, all passing.

**Upgrade note.** `plugins/v2/anthropic-subscription.mjs` changed (a comment only), so its hash differs from 0.4.13. A bridge that pins `provider_guard_file_hashes.anthropic.subscription` to the 0.4.13 file makes deploy exit 7 until the reviewed release is accepted with `--repin-guard`; a rollback to 0.4.13 needs new pins too.

### Deploy safety and recovery

- **Guard pin check (H1, H2).** `deploy` and `rollback` (also with `--dry-run`) compare the guard hashes pinned in `workrelay-bridge.json` with the release and exit 7 naming the pins that differ. `--repin-guard` writes the new hashes in the same atomic replace as `guard_entry`; it is never automatic.
- **Warm check covers the guard (H3).** After the switch, the pins are re-hashed against the bridge on disk and every project must have exactly one active `subscription.guard`; otherwise deploy exits 4 ("guard check failed") without rolling back.
- **Permission repair (M3).** New `install.py repair-permissions` and `deploy --fix-permissions` remove group and other bits from the gateway's private paths, only when you own them and never through a symlink.
- **Recovery script.** New `scripts/recover-live.sh` verifies the current release, repairs permissions and redeploys it with a restart after a box restore. `deploy-live.sh` and `rollback-live.sh` accept `--repin-guard` and `--fix-permissions`. See "After a box restore" in `docs/MAINTENANCE-RECOVERY.md`.
- **Model validation.** With the service running, the deploy preflight checks the four tiers in `models.json` against `/api/model` and exits 7 when a provider, model or variant is missing. It only warns when the service is stopped, the catalog is unreadable, or the bridge `model` is not one of the tier references. New `src/model_validation.py`.
- **Exit 9 message.** When a restore fails after the restart had begun, the message also says that the services may be stopped.

### Configuration

- **Routing policy survives `--replace`.** `configure.py --replace` re-validates and keeps an installed `routing-policy.json` (deploy runs it without policy flags, which used to remove the policy). An invalid installed policy is an error and nothing is changed, so a deploy over one fails (restore, exit 5) instead of silently dropping it. The new `--no-routing-policy` backs up and removes it.
- **Backups.** Routing policy backups are 0600, and only the newest 10 `opencode.backup-*.json` files are kept.

### Quota pacing

- **Weekly window keys.** Anthropic weekly windows carry a `source` (`seven_day` or `limit:<index>`), so two windows with equal labels keep separate burn samples.
- **Demotion target.** Throttle demotion checks the lower tier's scoped quota with or without routing policy v1, so a child is not moved to an exhausted pool.

### Models, docs and fixes

- **Claude model references.** The example routing policy, docs and tests use `claude-haiku-5-5`, `claude-sonnet-5-6`, `claude-opus-5-6` and `claude-fable-5-2`. `docs/SETUP.md` has an example Claude-only tier mapping and a model upgrade checklist. There are still no built-in model defaults; an installed `models.json` or routing policy is not changed by the upgrade.
- **`harness-check` signal race.** The `running:` line is printed after the signal handlers are installed. A SIGTERM or Ctrl-C sent right after that line could kill the wrapper and leave its receipt at "running"; it also made `test_interrupt_retains_receipt_and_normalizes_signal_exit` flaky on a loaded host.

## 0.4.13 - 2026-12-10

Fixes from the Fable review of 0.4.12 (SHIP WITH NOTES): the three Medium items and two Lows. No hard-deny or permission decision changes. Combined suites: Node 879 tests, Python 298 tests, all passing.

- **Burn-pacing key (M1).** `plugins/v2/burn-pacing.mjs` keys trailing-burn samples on provider + scope + duration + the window's `kind`, `bucket`, `name`, `model` and `model_family` (`windowKey`). In 0.4.12 two weekly windows of one provider with the same scope and duration (several Codex buckets, or a second Anthropic account-scope weekly limit) shared one sample list and cleared each other's samples, so no burn rate was ever produced. Normalized Codex windows now carry `bucket` and `name`, and the legacy `quota.buckets` path in `quotaPace` tags each window with its bucket. Tests: two-window cases in `tests/v2-burn-pacing.test.mjs`.
- **`rollback-live.sh` installer (M2).** Uses the installer of the `current` release when it has `verify` and passes it; falls back to the newest verified release only when current's installer has no `verify` command; refuses (exit 2) when current has `verify` but fails it. `--installer PATH` still overrides. It prints the installer and why it was chosen. A staged-but-undeployed newer release no longer drives an emergency rollback. Tests in `tests/test_deploy_safety.py`.
- **Demotion target availability (M3).** `throttleDemotion` skips the demotion unless the lower tier passes the checks `selectDispatchModel` applies to its own route (new `routeUnavailableReason` in `plugins/v2/dispatch-routing.mjs`): a strict task fit admits only supported preferred candidates, and with routing policy v1 enabled a scoped quota that is ambiguous, exhausted (within the reserve), locked or past its reset makes the lower tier unusable. The child keeps its configured tier. Tests in `tests/v2-quota-throttle.test.mjs`.
- **Restore error handling (Low).** In `install.py deploy`, `restored` is set only after the restore succeeded; a restore that raises (an `OSError`, say) is not retried and is reported as "restore FAILED" with the backup directory and new exit 9 (`DEPLOY_RESTORE_FAILED_EXIT`) instead of a traceback (an interrupting signal keeps its 128+signal exit). SIGTERM, SIGHUP and Ctrl-C are ignored while the restore runs, so a second signal cannot leave it half done. Tests in `tests/test_deploy_safety.py`.
- **Rollback without `--workrelay-dir` (Low).** `rollback` and `rollback-live.sh` print a warning on stderr that workrelay was not rolled back.
- Not changed: the other Lows of the review (detached workrelay, deploy failing when HEAD is ahead of the ref, stale `gateway.pid` with a live non-gateway process, first-write rotation of `execution-timing.jsonl`, the cross-process rotation race, the identical-rerun note's wording, scripts outside the staged release, bash 3.2 empty arrays).

## 0.4.12 - 2026-12-10

Test isolation, deploy safety and cost quick wins (branches dec10-ha and dec10-hb). Combined suites: Node 876 tests, Python 290 tests, all passing.

### Test isolation and deploy safety

Test isolation and deploy safety (Fable dec8 reviews a5-tests and a2-deploy). No hard-deny or permission decision changes.

- **Test isolation (a5 H1).** `npm test` runs `node --import ./tests/setup-isolation.mjs --test tests/*.test.mjs`: every test process gets a fresh `HARNESS_STATE_DIR` under the OS temp dir, removed at exit, and the run refuses to start when an inherited `HARNESS_STATE_DIR` or `HARNESS_OPENCODE_DB` is outside the temp dir. The Python suite does the same through `tests/__init__.py`, which every `tests/test_*.py` imports first. New `tests/v2-test-isolation.test.mjs` and `tests/test_isolation.py` assert that no module resolves its state path outside temp, that every Python test module imports the guard, and that the refusal works. CI runs `npm test`. Operator action, not done here: the live park log still holds earlier fixture rows (`ses_t`, `ses_r37`).
- **Preflight tests (a5 H2).** `test_release_preflight` stages from a temp copy of the installer's `ROOT_FILES`/`ROOT_DIRS` (a worktree's `.git` file or a local `.claude/` no longer break it; the installer stays fail-closed) and takes the fake-quota shebang from `node -p process.execPath` (the `/usr/local/bin/node` wrapper exports `NODE_USE_SYSTEM_CA`). The 8 known failures are gone.
- **codex_quota (a5 M1).** `_rpc` maps an `OSError` on a write to app-server (it exited or closed stdin between replies) to `QuotaRPCError("unexpected_eof")` instead of a raw `BrokenPipeError`; the test stub reads stdin to EOF, which removes the flake.
- **Test portability (a5 L1).** `v2-paths` compares the package root with the checkout's own path, not its directory name; the deny-records test no longer depends on `HOME`; the `harness-check` tests no longer depend on host free disk space (`HARNESS_MIN_FREE_BYTES=0`).
- **Deploy: failed restart (a2 H1).** After a failed service or gateway start, deploy restores the switch and config, then restarts the service and gateway on the restored release: exit 5; new exit 8 when that restart fails too (service and/or gateway down).
- **Deploy: interruption (a2 M1, L1).** From the first pointer change to the end of the restart, any exception, Ctrl-C, SIGTERM or SIGHUP restores links, config and workrelay HEAD, then propagates (`harness-manage` exits 128+signal, 130 for Ctrl-C). Bridge JSON is validated in preflight (exit 7). `routing-policy.json` is backed up and restored, and a restore removes config files the failed deploy created. Restores are atomic (temp file + `os.replace`, mode kept); `previous` is switched before `current` and restored after it, so an interrupted switch leaves `current` on the old release.
- **Deploy: workrelay (a2 H2, M2).** A requested workrelay update that fails, or whose HEAD is not the ref afterwards, fails the deploy with exit 5 before any restart (it used to print a message and exit 0). Each backup records the workrelay HEAD (`workrelay-head.txt` and the marker). `rollback --workrelay-dir DIR` checks the recorded pre-deploy HEAD out with `git checkout --detach <sha>` (or `--workrelay-ref SHA`), only in that checkout, so a rollback restores the exact pre-deploy harness + workrelay pair; without a record it refuses (exit 7).
- **Deploy: gateway pid (a2 L2).** `gateway.pid` is signalled only when `/proc/<pid>/cmdline` shows the gateway.
- **Backups (a2 L4, M4 in part).** New backup directories are 0700 with 0600 files and a `.harness-deploy-backup` marker; `--keep-backups N` (default 20, `0` keeps all) prunes only marked backups, never older unmarked ones. Same-second deploys get distinct directories. Off-box backups (M4) are not addressed.
- **Manifests (a2 L5).** Release manifests record `source_commit` (`--source-commit SHA`, else the HEAD of a `--source` git checkout, else `null`). New `install.py verify <release>`.
- **Live scripts (a2 M3, L6).** `scripts/deploy-live.sh` and `scripts/rollback-live.sh`: `set -euo pipefail`, clean environment, `--resume-command ''`, projects from the arguments, `--dry-run`. `rollback-live.sh` runs the newest release installer that passes `verify` (or `--installer PATH`), never `current/install.py`.
- Tests: new `tests/test_deploy_safety.py` (the five a5 M2 partial-failure paths with a state-mutating runner, SIGTERM, workrelay HEAD record/verify/restore with real git, retention, gateway pid identity, `source_commit`, live scripts). Python 290 tests, Node 850 tests, all passing.

### Cost quick wins (Dec 8 b1/a3 reviews)

- **Observation masking triggers on real context (b1 H1).** The trigger compares against the last completed step's input + cache read + cache write (from `session.step.ended`) when known, else the chars/4 estimate times `observationMasking.estimateCalibration` (default 1.7). The effective trigger is capped at `compactionMargin` (0.75) x the compaction threshold, so masking fires before compaction. Batch telemetry adds `tokenBasis`, `estimatedTokens`, `configuredTriggerTokens`. Tests: `tests/v2-dec10-masking-trigger.test.mjs`.
- **Trailing-burn samples survive reset jitter (a3 H1).** `plugins/v2/burn-pacing.mjs` keys samples on provider + scope + duration and remembers the reset; a reset that moves by more than 1 h (or a drop in used%) starts a new sample list. `rateSource: trailing_burn` is reachable again in the first 12 h of a week.
- **Telemetry rotation (a3 M5, L3).** New `plugins/v2/telemetry-append.mjs`: one size-capped append (rename to `.1` at 8 MiB, `HARNESS_TELEMETRY_MAX_BYTES`) used by the execution-timing, requests (subscription guard), quota-throttle, task-outcomes and permission-park writers. `quota-throttle.jsonl` is now created 0600. Tests: `tests/v2-telemetry-append.test.mjs`.
- **Brake/throttle refusals are logged (a3 M1, b1 M4).** Each refusal appends `{event:'denied', reason, code, level, agent, rootID, taskId, provider}` to `quota-throttle.jsonl`. The budget brake now throws code `QUOTA_BUDGET_BRAKE` (was `QUOTA_PACE_THROTTLED`); the pace throttle keeps `QUOTA_PACE_THROTTLED`.
- **Throttle levels change routing (a3 H3, M2, M3).** At brake level >= 1 new senior-builder/builder-high children use the builder model and new builder children the quick-builder model, within the same provider (`throttleDemotion`); continuations, explicit models, user priority, required reviews and compaction are untouched, and builder -> quick-builder is skipped for high risk or complex work. The router gets a `Dispatch note` line. Level 2 from projection alone now needs at least 35% used (the 12 h floor no longer holds a busy first day), and `used >= 90%` is level 2 as the comments and docs said. Tests in `tests/v2-task-dispatch.test.mjs` and `tests/v2-quota-throttle.test.mjs` (two older assertions updated to the new levels).
- **Quota used per session (b1 M5, a3 M4).** New `plugins/v2/session-quota.mjs`: one `start` and one `idle` row per session work burst in `session-quota.jsonl` with weekly/5-hour used% from the local quota cache, parentID and rootID. Completion ledger rows add `variant`, `parent_id`, `root_id`. Tests: `tests/v2-session-quota.test.mjs`.
- **Compaction cache stats (b1 H3).** The compaction request is built by the OpenCode runtime (compaction system prompt, no tools), so the harness cannot make it reuse the session's cached prefix without rewriting the runtime's request; why is in `docs/CONTEXT-COMPRESSION.md` ("Compaction and the prompt cache"). New `plugins/v2/compaction-cache-stats.mjs` logs `compaction_cache` rows (request size, then input/cache read/cache write/output and hit rate of the next two steps) to `token-saving.jsonl`. Tests: `tests/v2-compaction-cache-stats.test.mjs`.
- **Identical reruns are flagged.** `task_dispatch` warns (never blocks) when a prompt identical to one that already failed, timed out, was cancelled or parked in the same root is dispatched again: a `Dispatch note` in the router-visible result and an `identical_rerun` row in `dispatch-warnings.jsonl`. Records keep `promptRun {hash, generation, at}`. Tests in `tests/v2-task-dispatch.test.mjs`.

## 0.4.11 — hard-deny decisions reverted to 0.4.3 behavior (2026-12-07)

**Hard-deny decisions are those of 0.4.3 again.** The hard-deny classifier changes of 0.4.6-0.4.10 are withdrawn; hardening is deferred to a separate project. **Policy unchanged**: auto-approve everything except force pushes / history rewrites, deletes outside the project or `/tmp`, and printing or exfiltrating secrets.

- **Classifier restored.** `plugins/v2/full-auto.mjs` is the 0.4.3 file and the classifier code in `plugins/v2/shell-guard.mjs` (`analyzeShellCommand`, `scanShell`, `readWord` and helpers) is 0.4.3's, so `hardDenyCheck`, `fullAutoShellCheck` and `analyzeShellCommand` decide exactly as on 0.4.3. Withdrawn: the credential-directory list (`plugins/v2/credential-dirs.mjs` removed), ANSI-C `$'...'` decoding, `trap` bodies, `>& FILE`, awk/sed program inspection, here-string and heredoc substitution scanning, xargs feeder/wrapper handling, loop-variable and write-loop tracking, `cd`/`pushd`/mount tracking, trace detection, public-material and metadata exemptions, output options, environment prints and the added secret names.
- **Tool-level credential check restored.** `credentialPath` in `plugins/v2/auto-permission.mjs` and the search-tool directory list are 0.4.3's (the 0.4.6 shared credential list changed read/grep/glob hard denies).
- **Verification.** A one-off comparison ran 0.4.3 and 0.4.11 over 2,569 distinct commands (every example in the Fable 0.4.5-0.4.9 reviews and every string in the 0.4.6-0.4.10 hard-deny, auto-permission, full-auto and shell-guard tests), each in a git fixture and with no cwd: 5,138 cases through `hardDenyCheck`, `fullAutoShellCheck`, `analyzeShellCommand` and `decideFullAutoExternal`, 0 differences in decisions, rule names or reasons; 708 tool-level path cases, 0 decision differences.
- **Kept from 0.4.4-0.4.10** (no decision changes):
  - 0.4.4: `harness-manage rollback` deploys the previous release; gateway 0700 permission preflight (deploy exit 7); warm check requires `releases/<name>/`.
  - 0.4.5: preflight covers `gateway/managed` and the bridge state directory; no gateway, no gateway check; JSON warm check with mixed-load detection; clean-env (`env -i`) service and gateway restarts; probes never start the service; rollback messages.
  - 0.4.6: allows for non-path tools are logged as `full_auto_non_path_tool` (reason only).
  - 0.4.7: idle gate fails closed (exit 3, unknown status is busy); deny records for workrelay 0.6.x (`plugins/v2/deny-records.mjs`: shell-guard, auto-permission and re-evaluate denies, `denyID`/`callID`/`parentSessionID`, no command text); resume hook failure is deploy exit 6; preflight Lows; quota gauge after a weekly reset (`weeklyStatus`); one park monitor per process.
  - 0.4.8 part B: park monitor bounded calls, retry after give-up with cool-down, idle gate fails closed on session-DB errors, deny-record `parentSessionID` negative cache.
- Tests: removed `tests/v2-hard-deny-047.test.mjs`, `-048`, `-049`, `-0410`; `tests/v2-hard-deny.test.mjs` is the 0.4.3 file. `npm test` 846/846; Python 263 with the 8 known `test_release_preflight` failures.

## 0.4.10 — Fable 0.4.9 go/no-go fixes: shell classifier H1-H3, write loops, `$'...'` here-strings (2026-12-07)

Fixes from the Dec 7 Fable go/no-go review of 0.4.9, shell classifier only (`plugins/v2/full-auto.mjs`, `plugins/v2/shell-guard.mjs`). **Policy unchanged**: auto-approve everything except force pushes / history rewrites, deletes outside the project or `/tmp`, and printing or exfiltrating secrets.

- **xargs behind an unrecognised wrapper (H1, regression vs 0.4.3 from 0.4.9).** When the command xargs runs is not a known reader, searcher, `sed`, interpreter or known quiet tool (`kill`, `wc`, `pip`, `go`, `eslint`, `prettier`, `ruff`, ...), its remaining words are scanned as on 0.4.3, both for the push/delete/shell/reader rule and for the secret-listing rule (`xargsRunKind`): `xargs flock l cat`, `xargs strace -f cat`, `xargs flock l git push`, `xargs -I{} npx sh -c {}`, `xargs watch -n1 curl -T ...`, `chronic`, `unshare`, `chroot`, `setpriv`, `systemd-run`, `faketime`, `runuser`, `su -c`, `script -qc`, `fakeroot`, `docker run ... cat` are denied again. The subcommand after `docker|podman|kubectl|npm|yarn|pnpm` is skipped, so `xargs docker rm`, `xargs kubectl delete`, `xargs npm rm` stay allowed.
- **Loop variable reassigned by a builtin (H2).** The builtin is found with `builtinIndex`, so `IFS= read -r f` and `command read f` reassign the loop variable; `printf -v NAME` and `getopts OPTSTRING NAME` make it unknown (`for f in a.txt; do printf -v f .env; cat "$f"; done` is denied). The same change removes the false deny of `while IFS= read -r f; do cat "$f"; done < files.txt`.
- **`git mv .env e.md` (H3, since 0.4.6).** `mv` is no longer a git metadata subcommand; renaming a secret is judged like `mv`/`cp`.
- **Loops that write or rename (Medium, false deny since 0.4.7).** A write or delete target built from loop variables is judged per value (`forValues`, literal assignments), with `${v%pat}`, `${v%%pat}`, `${v#pat}`, `${v##pat}` applied for literal patterns: `for f in *.md; do sed -i ... "$f"; done`, `mv "$f" "${f%.txt}.md"`, `cp "$f" "$f.bak"`, `rm "$f"` are allowed again. A `read` variable fed by `git ls-files` or `find` with relative roots is a name under the cwd (`git ls-files '*.ts' | while read f; do sed -i ... "$f"; done`). Unknown values (`$(cat list)`, `read` from another feeder, `printf -v`) stay denied, as do values outside the project (`/etc`, `~`).
- **Low.** `blankSingleQuoted` handles `$'...'` (`\'` does not close it): `cat <<< $'it\'s'"$(cat .env)"` is denied, `cat <<< $'it\'s $(cat .env)'` stays literal.
- Not changed: the other Medium and Low items of the review (readers over an unknown listing, repos that track a secret-looking name, `bun`/`deno --env-file` with `test`, never-denied shapes).
- Tests: new `tests/v2-hard-deny-0410.test.mjs` (89): every example of H1, H2, H3, the write-loop Medium and the `$'...'` Low with the review's expected decision, plus allow guards (`xargs docker rm`, `xargs npx prettier --check`, `xargs kubectl delete`, quiet tools behind `flock`) and deny guards (write loops over `/etc`, `~`, unknown listings, `${f#.}` to an absolute path), in an on-disk git fixture and a plain directory.

## 0.4.9 — Fable 0.4.8 review fixes: shell classifier N1, N2, M1-M4 and Lows (2026-12-07)

Fixes from the Dec 7 Fable review of 0.4.8, shell classifier only (`plugins/v2/full-auto.mjs`, `plugins/v2/shell-guard.mjs`). **Policy unchanged**: auto-approve everything except force pushes / history rewrites, deletes outside the project or `/tmp`, and printing or exfiltrating secrets.

- **Regression vs 0.4.3 closed (N1).** A reader operand that still holds a command substitution, backticks, a positional or special parameter (`$1`, `$@`, `$*`) or a `${...}` operator after known variables are substituted is undeterminable and denied again (`cat "$(echo .env)"`, `cat .e$(echo nv)`, `head $(ls -A)`, `cat "$1"`, `source "$1"`, `cp "$1" /tmp/x`). `f=\`cmd\`` is no longer read as an empty literal. A `for` variable reassigned or `read` in the loop body is unknown. Arithmetic `$((...))`, `$(pwd)` and `$(git rev-parse --show-toplevel)` (with a known cwd) are resolved first.
- **xargs false denies removed (N2).** What xargs/parallel runs counts as a reader only if it prints or copies file contents: the 0.4.7 dumper list plus `cat`, `pr`, `fold`, `rev`, `fmt`, `gzip`/`bzip2`/`xz`/`zstd`, and interpreters running inline code. `kill`, `docker`, `kubectl`, `pip`, `go`, `npm`, linters and formatters are quiet. `grep`/`rg`/`ag`/`ack` deny only when the feeder is known to list a secret name (`find -name '.env*'`, `ls -a` or a git listing with `.env` on disk or in the index, `git ls-files -o` without `--exclude-standard`). The old "xargs feeds git/rm/cat/sh/curl/..." rule looks at the command xargs runs, not at every argument (`xargs docker rm` runs docker). `.env.example`, `.env.sample` and `.env.template` are not secret names.
- **Loops over ordinary lists (M1).** `for` globs are expanded on disk (a glob that matches nothing names no file; a non-dot glob cannot match `.env`), `for f in $(listing)` is judged like an xargs feeder, `while read f; ...; done < list` reads the names in an existing list file inside the project (unknown if missing or written earlier in the command), and `grep -q`/`-l`/`-L` print no contents.
- **Env sourcing and stdin scripts (M3).** `node --env-file=.env /dev/stdin`/`-` and `deno run --env-file=.env -` run stdin, not a script file, so `.env` is a read again. `SHELLOPTS=` assignments and a non-literal option to `set` or a shell (`set -$X`, `set $OPTS`, `bash $OPTS -c`) count as a trace when an env file is sourced.
- **cd and mounts (M2).** `K=$HOME/.kube; cd $K` (definition regex stops at `;&|)`), `builtin cd`, `command cd`, `CDPATH=dir cd rel`; `cd ~ && fd PATTERN -x cat` (implicit `.`); `docker run --mount type=bind,source=...` and a mount of home or above (`-v ~:/h`); `script --comm` (abbreviated `--command`).
- **Here-strings (M4).** Single-quoted text is blanked only outside double quotes (`cat <<< "it's $(cat .env) it's"`); a `$(...)` holding `case` is scanned to the end of the text; backtick bodies are unescaped before scanning (nested backticks).
- **Lows.** `popd` and `dirs` are metadata (`pushd ~ && ls && popd` is allowed). Not changed: dynamic `cd` directly under home, credential-directory mounts, piped awk/sed programs, the 0.4.7 leftovers, `xargs python3 dump.py`, park-monitor ask fan-out.
- Tests: new `tests/v2-hard-deny-049.test.mjs` (344): every example in the review (allow examples allow, deny examples deny) in an on-disk git fixture that tracks `.env.example` and has an untracked `.env`; a regression guard where the 0.4.8 corpus, the N2 and M1 lists and 31 more everyday commands must allow in that fixture and in a plain directory; `commandTraces` for M3.

## 0.4.8 — Fable 0.4.7 review fixes: shell classifier H1-H5 and M1-M3, park monitor and idle gate M4-M6 (2026-12-07)

### Part A: hard-deny review fixes (H1-H5, M1-M3)

Fixes from the Dec 7 Fable review of 0.4.7, shell classifier only (`plugins/v2/full-auto.mjs`, `plugins/v2/shell-guard.mjs`). **Policy unchanged**: auto-approve everything except force pushes / history rewrites, deletes outside the project or `/tmp`, and printing or exfiltrating secrets.

- **False denies removed (H1).** A dynamic operand is judged by its literal prefix (before the first `$`/backtick, with `$HOME`, `~`, `~user`, `$PWD` and known variables expanded): it is denied only while the prefix can still lead into a credential directory (`~/$x`, `/home/$USER/...`, `~/.s$x`), not once it has diverged (`/home/box/proj/$name`). A word that starts dynamic is judged by its variable's definitions (recursively), a substitution's text, and credential names in the literal remainder. `export`/`declare`/`typeset`/`local`/`readonly` are assignments (`export KUBECONFIG=~/.kube/config`, `export PATH="$HOME/.local/bin:$PATH"`). `xargs`/`parallel` are judged by their feeder, not a reader list (replaces `XARGS_DUMPERS`, also M2): `seq`; `echo`/`printf`/`ls` names expanded on disk; `find` with `-name`/`-path` filters that cannot select a secret; `git ls-files`/`diff --name-only`/`grep -l`/`show --name-only` against the tracked files (read per check); filters without file operands pass names through. What xargs runs is exempt when it prints nothing of the files: metadata verbs, `sed -i` without `p`/`w`/`e`/`r`, an interpreter running a script file. Reader operands from `for` variables are expanded over their literal or glob list; `read` variables take their pipe feeder's names; `mktemp` variables are scratch paths. `tar czf out.tgz -C build .` is no longer "the whole repository".
- **Recursive search from a credential directory (H2).** `rg`/`ag`/`ack` get the implicit `.` with at most one positional (none with `-e`/`-f`), `grep -r` with exactly one; option values are skipped; stdin searches (pipe, redirect, here-string) have none.
- **cd forms (H3).** `cd`/`pushd` targets expand `$HOME`, `${HOME}`, `~user` and literal variables (`K=~/.kube` now tilde-expands); after a `cd`/`pushd` that stays dynamic or untracked and can reach a credential directory, any non-metadata command is denied. `env -C`/`--chdir` runs the command there. `fd -x/-X/--exec/--exec-batch` recurse like `find -exec`. Colon-joined words are split (`-v ~/.kube:/k`). A process substitution listing credential files feeds a list consumer (`tar -T <(find ~/.kube)`). Symlinks created earlier in the command are followed (`ln -s /home/box h && tar c -h h/.kube`). `script -c CMD` is checked as a nested command.
- **Trace detection by words (H4).** `set` with any `-x`/`-v` cluster or `-o xtrace|verbose` in any argument, `shopt -so verbose`, shells with `-x`/`-v` clusters, `-o xtrace|verbose` or `--verbose` among their options (skipping `-O`, `--rcfile`, `--norc`, ...). `--env-file` is exempt only when a script file runs, not with `-e`/`-p`/`eval`.
- **Here-strings and heredocs (H5, pre-existing since 0.4.3).** `$(...)`, backticks and `<(...)` in a `<<<` word and in heredoc bodies with an unquoted delimiter are scanned as nested commands (`scanShell`, so `analyzeShellCommand`, `fullAutoShellCheck` and `hardDenyCheck` all see them). Quoted delimiters and single-quoted here-strings stay literal.
- **Medium.** M1: `function NAME {` and `coproc [NAME]` are stripped before the command, `command -p` options are skipped for `trap`/`eval`; awk `-W` takes a value (`-W source=` is a program), long options match by unambiguous prefix (`--sour=`), a program read from stdin (`-f -`, `/dev/stdin`) is the heredoc/here-string body or a deny when piped; same for `sed -f /dev/stdin`; awk pipes into `env sh` or an interpreter without inline code or a script are a shell pipe. M2: see H1 (feeder decides; `xargs grep|pr|fold|rev|fmt|gzip -c`, `parallel cat` over `.env*` names deny). M3: literal variables are expanded before the `+`/`:` branch test; pushing `$(git branch --show-current)` is denied after a `checkout`/`switch`/`branch` to a non-literal, `-` or `@{...}` name, any `symbolic-ref` write or `worktree` in the same command.
- Tests: new `tests/v2-hard-deny-048.test.mjs` (192): every H1 example and part 2a's 51-command corpus must allow; every deny example in the review; guard allows/denies for the new rules; on-disk and tracked-file fixtures; `commandTraces`; `expansionCommands`.
### Part B: park monitor bounded calls, retry after give-up, idle gate DB errors fail closed (M4-M6)

Fixes from the Dec 7 Fable review of 0.4.7: M4, M5 (park monitor) and M6 (idle gate), plus two Lows. No permission policy or classifier changes; asks are never approved and the 15-minute ask-timeout deny is unchanged. Version not bumped.

- **Park monitor: one hung call no longer stops it for every project (M4).** Every runtime call the monitor awaits (`permission.list`, the reject reply, the session-directory lookup, `whenParked` matches, the parent lookup) is raced against `HARNESS_PARK_CALL_TIMEOUT_MS` (default 10 s; `withTimeout`, `ParkCallTimeout`); a timeout counts as a failure. Projects are listed in parallel and a project whose list times out is skipped for the rest of that sweep (a failed sweep still never prunes). Waiter matches run in parallel, so a hung match does not hold the release of another parent.
- **Park monitor retries after giving up (M5).** After 3 failed reject attempts the ask is no longer dropped and never tracked again: it stays tracked, `pending.json` marks it `gaveUp: true`, and a new round of 3 attempts starts after a 15 min cool-down (`REJECT_COOLDOWN_MS`), at most 4 rounds per ask (`REJECT_MAX_ROUNDS`). The give-up line (`ask_timeout_reply_failed`, `gaveUp: true`, `retry`, `retryAfterMs`) is still written once per ask. When the ask's owner is not known from its session directory, a failed reply is tried through every other attached project (in parallel, each bounded) before it counts as an attempt (`replyDirectoryVia: "other_project"`); a known owning project is never bypassed. The registry key moves to `opencode-usage-harness.park-monitor.v2` (behaviour change).
- **Idle gate: a session-DB error is unknown (M6).** The deploy probe wrapper in `install.py` also catches `sqlite3.Error` and `OSError` and reports "idle state unknown ... could not read the opencode session database (<type>: <message>)", exit 3 unless `--force`, at the initial check and at every "before switch"/"before restart" re-check, instead of a traceback after the switch.
- **Lows.** Timeout deny records (`ask_timeout_denied`, and the give-up line) carry `parentSessionID` for child sessions (lazy `deny-records.parentSessionFor`). `parentSessionFor` has a per-session negative cache (`PARENT_MISS_TTL_MS`, 60 s): a session missing from a listing no longer spawns the session reader on every deny, while a not-yet-seen session still triggers a listing.
- Tests: `tests/v2-park-monitor-process.test.mjs` +6 and one rewritten (hung list/reply/directory/match with a short timeout, a hung reply retried, the 3-attempt test now checks the cool-down and 4-round cap with one log line, a later round succeeds, reply through another project, known owner never bypassed, parent on timeout records), registry key `.v2`, the reload test's projects now list their asks; `tests/v2-ask-timeout.test.mjs` updated to keep-and-retry; `tests/v2-deny-records.test.mjs` +1 (negative cache); `tests/test_deploy.py` +1 (locked/corrupt DB and `PermissionError` refuse with exit 3 and no traceback, also at the "before switch" re-check).

## 0.4.7 — idle gate fails closed, deny records, resume hook exit 6, hard-deny review fixes, quota gauge after reset, one park monitor (2026-12-07)

Fixes from the Dec 7 Fable reviews of 0.4.5 and 0.4.6 and the Dec 6 review, for workrelay 0.6.0. **Policy unchanged**: auto-approve everything except force pushes / history rewrites, deletes outside the project or `/tmp`, and printing or exfiltrating secrets; the 15-minute ask-timeout deny is unchanged. No deploy in this release.

### Deploy, idle gate and deny records (Fable 0.4.5 M1, L1-L6; Dec 6 M1 harness part, M3)

Fixes from the Dec 7 Fable review of 0.4.5 (M1, L1-L6) and the Dec 6 review (M1 harness part, M3), for workrelay 0.6.0. No permission policy or classifier changes.

- **Idle gate fails closed (Fable 0.4.5 M1).** `opencode service status` is three-state: exit 0 with `stopped` is stopped, exit 0 with the service URL is running, anything else (exit 127 off the clean `PATH`, 124 timeout, 125 `cd` failed, unrecognized output) raises. Any probe error (status, pending asks, session database) now counts as busy: deploy refuses with exit 3 and "idle state unknown, refusing to switch or restart (fix it, or --force): ...", before the switch and before `--restart`. Before, a failing status counted as "not running" and pending asks were not checked. Without `--restart`, an unknown status skips the warm check (exit 4) instead of calling `opencode api`.
- **Hard denies are logged as workrelay deny records (Fable dec6 M3).** New `plugins/v2/deny-records.mjs`. Every shell-guard deny in `execute.before` (hard denies and the guard's other refusals), every auto-permission hook deny and every re-evaluate reject appends one line to `permission-park.jsonl` (`session_notify.permission_park_log`) with `event`, `denyID`, `callID`, `permissionID`, `sessionID`, `parentSessionID` (child sessions, from a cached read-only session listing), `rule`, `action`, `ts` and `source`; no command text. `denyID` = the tool callID when present, else the permission ID, else a stable hash. `permissionID` is unchanged (null for the hook paths). `ask_timeout_denied` lines gain `denyID`, `callID` and `ts`. Logging never changes a decision.
- **Resume hook result is no longer swallowed (Fable dec6 M1, harness part).** The hook runs only after `--restart` (nothing is interrupted otherwise). A non-zero exit, or an unavailable `--help`, prints the workrelay exit meaning (2 error before any root ran, 3 scope denied, 4 service unavailable, 5 partial), the per-status row counts (never session IDs) and the command to re-run, and deploy exits **6** (new: deployed and loaded, resume hook failed; nothing reverted). Exit 4 (release not loaded) takes precedence. `rollback` reports exit 6 the same way. The MAINTENANCE-RECOVERY claim that the 0.4.1 hook exit 2 was "service not up yet" is corrected: it was workrelay's transport allowlist, fixed in workrelay 0.6.0.
- Preflight Lows (Fable 0.4.5 L2-L5): `<root>` and the gateway's parent are walked as ancestors (a user-owned symlinked `<root>` is refused, as `mcp.mjs` does); the bridge's `managed_supervisor_file`, when present, must be a 0600 regular file owned by you; a relative bridge `state_dir` falls back to `<root>/workrelay-state`; `opencode api` calls run with cwd `<root>`.
- Tests: `tests/v2-deny-records.test.mjs` (7); `tests/test_deploy.py` +11 (status exit 127/124/125/other output refuse, warm check with unknown status, api cwd, symlinked root, capability mode, ancestor walk to `/` with no floor (L6), resume exit codes 2/3/4/5 -> 6, no-restart skip, disabled/no owner, rollback exit 6); the fake runner now answers with real 2.0.30 status output (L1). `tests/test_vendored_release.py` fake runner answers `service status` with a URL.

### Hard-deny classifier (Fable 0.4.6 review H1-H4, M1-M5)

Fixes from the Dec 7 Fable review of 0.4.6: H1-H4 and M1-M5. **Policy unchanged**: auto-approve everything except force pushes / history rewrites, deletes outside the project or `/tmp`, and printing or exfiltrating secrets.

- **Credential directories, inverted (H1, H2).** Any command except a metadata/use list (`ls`, `stat`, `test`, `du`, `chmod`, `mkdir`, `find` without `-exec`, `ssh`/`ssh-add`/`ssh-keygen`, `echo`, hashes, deletes judged by the delete rule) is a `secret` deny when a word, `--opt=`/`key=` value, `@file`, `file://` URL, input redirect (`< f`, `$(< f)`, `done < f`) or path literal in inline interpreter code can name a non-public file inside a credential directory. Option values that only use a credential (`--kubeconfig`, `-i`, `--config`, ...) are exempt for non-readers. Globs are matched per component (brackets, `?`, braces expanded), `~user` counts as home, literal and `for` variables are expanded, and an operand that stays dynamic is denied when it or its variable's definition names a home or credential directory. Recursive readers (grep `--recurs` and other long-option prefixes, `cp --recur`, tar/bsdtar by mode from the first argument or dash options, `pax -w`, `cpio`, `find -exec <any non-metadata command>`, `git grep/diff --no-index`, `python -m tarfile|zipfile|shutil|http.server`) are denied on an ancestor. `xargs`, `parallel`, `read` loops, `tar -T`, `cpio`, `zip -@` and shells fed by a pipeline that lists a credential directory are denied. Wrappers (`timeout N`, `stdbuf`, `setsid`, `exec`, `busybox`, `nice -n`, ...) are skipped to find the command word; `pushd` is tracked like `cd`.
- **The four constructs (H3).** Leading shell keywords (`{`, `!`, `if`/`then`/`do`/`else`, `while`, `time`) are stripped; `trap` and `eval` are found after assignments and `command`/`builtin`. `$'...'` decoding stops at the first NUL, as bash does. awk: every `-e`/`--source` program, `-i`/`-l` values skipped, whole concatenated expressions after `|` and before `| getline`, pipes into a shell word, `getline < FILE` reads and `@name(` indirect calls are checked; `goawk`; `xargs`/`find -exec` commands are re-checked as commands. sed: every `-e`/`--expr` script (GNU option parse), bracket expressions in patterns, bare `e` and `s///e` on a partial pattern deny (`--sandbox` exempt).
- **False-deny removals tightened (H4).** The dotenv exemption needs `dotenv` as the command word (or after `npx`/`bunx`/`pnpm exec|dlx`/`yarn`/`npm exec`), refuses `-p`/`--debug` and re-checks the command it runs. `. .env` is not exempt with `set -v`, `-o verbose`, xtrace, a DEBUG trap or `bash -v/-x`, also from an outer command. Public material rejects paths with `..` and cert names containing `key`/`priv`/`secret`.
- **Medium.** M1: `find | xargs rm` is exempt only with allowlisted find predicates and xargs options, realpath-checked roots, no `git ls-files --format`, and case-insensitive git-internal names for `-iname`; directory globs in deletes are expanded on disk and every match must resolve inside the project. M2: branch names starting with `+`/`:` are denied, and pushing `$(git branch --show-current)` resolves the branch. M3: `git branch -d --forc`. M4: `trap` and `eval` bodies keep the outer literal and `mktemp` variables (`T=$(mktemp -d); trap 'rm -rf "$T"' EXIT` is allowed). M5: `--incl=`, `rg -g<glob>`, `rg --type-add`, and `xargs head|tail|base64|...` over names that can be secrets.
- Tests: new `tests/v2-hard-deny-047.test.mjs` (every example in the review, symlink fixture, `+main` git fixture). `rm -rf **/__pycache__` is now a deny in the 0.4.6 test root (it holds `homelink -> /home/box`) and is allowed in a clean root.

### Quota gauge and park monitor (Dec 6 review M6, M2)

Fixes from the Dec 6 Fable review: M6 (quota gauge after a weekly reset) and M2 (park monitor once per process). No permission policy or classifier changes; auto-approve and the 15-minute ask-timeout deny are unchanged.

- **Quota gauge is not blind after a weekly reset (M6).** New `weeklyStatus` in `plugins/v2/quota-throttle.mjs`. Before 12 h of the window elapsed (after every reset, and after a restart lost the in-memory burn samples) the rate is the week-to-date average over max(elapsed, 12 h): a lower bound on the real rate that equals the existing 12 h average at the boundary, so a projection above 100% is certainly ahead. A snapshot whose reset already passed is rolled forward to the fresh window (used 0, `stale: true`, `reason: window_expired`). Without any projection, used >= 90% alone is level 2. `quota-throttle.jsonl` rows always carry `used` and `resetsAt` when the weekly window is known, plus `rateSource` and, for null rows, `reason` (`no_window`, `read_failed`, `window_expired`). Rows are deduped per provider and minute across plugin instances (process-wide registry `opencode-usage-harness.quota-sample.v1`).
- **One park monitor per process (M2).** `parkMonitor` lives in `globalThis[Symbol.for('opencode-usage-harness.park-monitor.v1')]`, shared by every project's plugin instance and across a release reload in the same process (a shape change needs a new key). Each `installParkYield` attaches its directory, reply and list functions; one timer runs the sweep and is handed to the next instance when its owner stops. The timeout reject goes to the project that owns the ask's session (directory from the read-only session listing; then the instance that listed it, the default, the last attached project). One reject attempt at a time per ask, retries after 30 s and 2 min, and after 3 failures the ask is dropped, logged once (`ask_timeout_reply_failed`, `attempt: 3`, `gaveUp: true`) and never tracked again. A tracked ask that two consecutive fully successful listings no longer return (missed `permission.replied`) is dropped. `asks/pending.json` is written by that one monitor on every tick and gains `heartbeatMs` and `pid` (schemaVersion stays 1), so a stale `updatedAt` means the writer stopped.
- Tests: `tests/v2-quota-throttle.test.mjs` +2 (fake clock around a reset: rolled-forward snapshot, real values minutes after the reset, brake level 2 three hours in on a heavy start, continuity at 12 h, no null `used` rows, per-minute dedupe across module instances); new `tests/v2-park-monitor-process.test.mjs` (6: shared registry across module instances and a reload, one timer with handover, reject from the owning directory only, missed reply pruned, failing list never prunes, 200 ticks give 3 attempts and one line, heartbeat file); `tests/v2-ask-timeout.test.mjs` retry test updated to the backoff and cap.

## 0.4.6 — hard-deny fail-opens closed, fewer false denies (2026-12-07)

Fixes from the Dec 6 Fable review of 0.4.3: H1, H2, M4, M5, L3, M8 (partial) and the M7 log reason. **Policy unchanged**: auto-approve everything except force pushes / history rewrites, deletes outside the project or `/tmp`, and printing or exfiltrating secrets. No deploy in this release.

- **Credential directories are hard-denied (H1).** New `plugins/v2/credential-dirs.mjs` holds one list (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.docker`, `~/.kube`, `~/.claude`, `~/.gnupg`, `~/.password-store`, `~/.config/gcloud`, `~/.azure`, `~/.local/share/keyrings`, browser profile roots, `~/.config/rclone`) used by the shell classifier and by the tool-level `credentialPath`. Readers, copiers, archivers and uploaders naming one (directly, after `cd`, or through a partial glob) are a `secret` deny, and so are recursive commands over any parent (`grep -r foo <home>`, `tar czf /tmp/h.tgz <home>`, `cp -r`, `rsync -a`, `scp -r`, `zip -r`, `find ... -exec cat`). `grep -r`/`rg` `--include`/`-g` filters that select secret names are denied. Public files (`~/.ssh/*.pub`, `known_hosts`, `authorized_keys`, `config`; non-credential `~/.claude` files) stay readable; listing is allowed.
- **Four unparsed constructs are parsed (H2).** `trap` bodies are checked like `eval`; ANSI-C `$'...'` words are decoded before classification; `>& FILE` is a truncating redirect; awk `system()`, `print | "cmd"`, `"cmd" | getline` and sed `e`, `s///e` are re-checked as shell commands in all three classes (non-literal parts become a placeholder, so they deny only where the class needs a literal), and awk `print > "FILE"`, sed `w FILE` are writes, sed `r FILE` a read.
- **False hard denies of ordinary work removed (M4).** `.env` housekeeping (`test -f`, `[ -f .env ]`, `ls -la`, `touch`, `chmod`, `rm`, `echo "K=V" > .env` inside the project, `echo ".env" >> .gitignore`, `git check-ignore`/`status`), env loaders (`node --env-file=.env`, `dotenv -e .env`, `set -a; . ./.env; set +a` without xtrace), public material (`cert.pem`, `openssl x509 -in cert.pem`, `public.key`, `docs/SECRETS.md`, `tests/fixtures/credentials.json`), pushing the current branch by `$(git branch --show-current)` / `$(git rev-parse --abbrev-ref HEAD)`, in-project deletes (`for f in *.tmp; do rm "$f"; done`, `ROOT=$(pwd); rm -rf "$ROOT/build"`, `$(git rev-parse --show-toplevel)/build`, `rm -rf **/__pycache__`, `find . -name '*.orig' | xargs rm -f`, `git ls-files -o | xargs rm -f`), `git rebase --abort|--continue|--skip|--quit` and `git branch -d`. `git branch -D`, `git rebase <upstream>` and `git pull --rebase` stay denied (policy question left to the operator). `isSecretPath` itself is unchanged, so permissive-mode asks are as before.
- **Output options (M5).** `curl -o/--output/--output-dir/-O`, `wget -O/-P`, `sort -o`, `gpg -o`, `openssl -out` and `patch` targets outside the project or `/tmp` are overwrite (delete-class) denies.
- **Environment prints (M8, partial).** ruby `ENV.to_h`, php `getenv()`/`print_r`, awk `ENVIRON` dumps, `jq -n env`/`$ENV`, `kubectl config view --raw`. Not done: `docker run -e NAME ... env`, `set -x` with a secret expansion.
- **Secret names (L3).** `.htpasswd`, `wp-config.php`, `gcp-key.json`-style names, `rclone.conf`, `.my.cnf`, `accessTokens.json`, keyrings, Firefox `logins.json`/`key4.db`, `.m2/settings.xml`, `.gradle/gradle.properties`, `.claude.json`.
- **Non-path tools logged accurately (M7, reason only).** websearch, question, todowrite, task, skill and MCP tools are logged as `full_auto_non_path_tool` instead of `full_auto_edit_inside_project_or_tmp`. Decisions are unchanged: a query that starts with `/` or `..` is still denied as `edit_outside_project`. Whether non-path tools should skip the path check stays an open policy question.
- Tests: `tests/v2-hard-deny.test.mjs` +205 (every Fable H1/H2/M4/M5/M8/L3 command, plus each H2 construct in each of the three classes, plus allowed counterparts); `tests/v2-auto-permission.test.mjs` +1 (reason names, unchanged decisions, shared credential list). All earlier hard-deny tests pass unchanged.
- Not done: H3 docs/code beyond 0.4.4, M1-M3, M6, L1 (the 8 `test_release_preflight` failures), L2, L4-L7.

## 0.4.5 — gateway preflight matches the gateway, clean service restarts (2026-12-07)

Fixes from the Dec 7 Fable review of 0.4.4 (M1–M4, L1, L3, L4, L5). No permission policy or classifier changes.

- **Gateway preflight checks what the gateway checks (Fable M1).** In addition to `<root>`, the gateway's parent, `gateway`, `gateway/issuer` and `gateway/secrets`, deploy and rollback now check `gateway/managed` (the managed-control capability) and the bridge state directory (`state_dir` from `workrelay-bridge.json`, default `<root>/workrelay-state`) for 0700 when they exist: the Dec 2 box restore reset them to 0755 and managed control failed with "Managed control unavailable or denied". Private directories must be owned by you; the gateway directories are checked with `lstat`, so a symlink is refused. `gateway/mcp.json` is stat'ed (never read) and must be a regular file owned by you with no group/other bits (`chmod 600`). Every ancestor, as written and resolved, must be owned by you or root and not group/other-writable (`chmod go-w`), as in workrelay's `mcp.mjs`. Still read-only: no chmod, no file opened.
- **No gateway, no gateway check (Fable M2).** With no gateway directory and no `--gateway-dir`, the preflight returns nothing, so a bridge-only setup with a 0755 `<root>` (for example `~/.local/share`) no longer exits 7.
- **Warm check parses `/api/plugin` (Fable M4).** The response is parsed as JSON and `releases/<name>/plugins` paths are counted by exact release name. A project that also loads plugins from another release is a mixed load: it counts as not loaded (exit 4) and is named with "mixed load" on stderr.
- **Clean environment for service restarts.** `opencode service stop`/`start` and `gateway/start-gateway.sh` run via `env -i` with only `HOME`, `USER`, `LOGNAME`, `LANG`, `TERM` and a fixed `PATH` (plus the directory of the `opencode` binary), then `<root>/env.sh` sourced by `bash --noprofile --norc`, with cwd `<root>` (the gateway script used to run from the gateway directory). An auto-started service with a polluted environment and cwd `$HOME` made headerless native requests time out. `--norc` matters: a non-interactive bash whose stdin is a socket otherwise sources `~/.bashrc`. Deploy's own `opencode api` calls use the same clean environment, and the default runner gives commands `/dev/null` as stdin.
- **Probes never start the service.** The idle probe runs `opencode service status` first. A service that is not running counts as having no pending asks and `opencode api` is not called; busy sessions are still read from the database. Without `--restart`, the warm check also checks status first and, if the service is down, exits 4 without calling the API ("warm check not run (it would start the service)").
- **Rollback messages (Fable L1, L4).** On exit 4 rollback says it switched to the previous release but not every project loads it, and that nothing was reverted. Without `--restart`, the guidance says the bridge and gateway pick up `guard_entry` only on restart.
- **Docs (Fable M3, L5).** README and MAINTENANCE-RECOVERY say that `rollback` runs the *current* release's code: when `current` is older than 0.4.4, `rollback` only swaps pointers, so go forward with `harness-manage deploy <release> --restart`. The 0700 rule applies to `<root>` and the private directories; ancestors only need to be non-group/other-writable.
- Tests (`tests/test_deploy.py`, +13): managed and bridge state dir at 0755 refused in deploy and dry run with modes unchanged; `state_dir` taken from the bridge config; no gateway with a 0755 root passes for deploy and rollback; symlinked gateway and 0640 `mcp.json` refused; missing `mcp.json` refused; group-writable ancestor refused; the only-stats test now also blocks `io.open`, `os.fdopen`, `Path.open`, `Path.read_text`, `Path.read_bytes` and `Path.chmod` (Fable L3); mixed `/api/plugin` load exits 4; exact release-name counting; restart commands run as `env -i` with exactly the allowed variables and cwd `<root>`; the clean wrapper, run for real with a polluted caller environment, drops it; the probe calls only `service status` when the service is down; the warm check without `--restart` does not call the API on a stopped service; rollback exit-4 message.
- Not done: Fable L2 (a rollback test over releases staged with manifest validation), because staging from the working tree hits the known `.claude` source-entry failure. The warm check does not yet compare the loaded count with the number of plugins in the generated `opencode.json`.

## 0.4.4 — real rollback, gateway permission preflight (2026-12-07)

No permission policy or classifier changes. The hard-deny fail-opens from the Dec 6 Fable review (H1, H2) are not in this release.

- **`harness-manage rollback` switches the release the service loads (Fable review H3).** Before, it only swapped the `current` and `previous` symlinks. The generated native config lists plugins by resolved release path and the bridge `guard_entry` is a resolved path too, so after a rollback `status` showed the previous release while the service kept loading the new one. `rollback` now reads `previous` and, when a bridge config, generated native config or gateway exists under `<root>`, runs exactly `deploy <previous>` with the same options: preflight, idle check, backup, `current`/`previous` swap, `guard_entry`, `configure.py --replace` from the previous release, optional `--restart`, warm check and resume hook. It accepts every deploy option (`--dry-run`, `--restart`, `--wait`, `--project`, ...), prints `rollback: <current> -> <previous>` and the equivalent deploy command, and returns the deploy's exit code. Without `--restart` it prints restart guidance. A bare install with none of those files still just swaps the pointers. **The supported live rollback is `harness-manage deploy <previous-release> --restart`**; `rollback --restart` now does the same thing.
- **Deploy preflight: gateway directory permissions.** The workrelay gateway refuses to start ("private MCP configuration unavailable") unless its parent chain and private directories have no group/other bits. A box restore on Dec 2 reset them to 0755 and the gateway was down for days. `deploy` (and `--dry-run`, and so `rollback`) now checks `<root>`, the gateway's parent, `<root>/gateway`, `<root>/gateway/issuer` and `<root>/gateway/secrets` (paths follow `--root`/`--gateway-dir`). Any group/other bit fails with exit 7 before anything changes, naming each directory with its mode and the fix (`chmod 700 <dir>`). The check uses `stat` only: it never changes a mode and never reads a file. When the gateway is configured (its directory exists or `--gateway-dir` is given) a missing `issuer`/`secrets` is an error; otherwise missing directories are skipped.
- **Warm check.** Behaviour confirmed and kept: after a deploy (restart or not) every target project must report the release in `/api/plugin`, or deploy exits 4 and names the projects; the CLI returns that code. Two tightenings: the release match now requires `releases/<name>/`, so rolling back to `0.4.1` cannot be satisfied by a loaded `0.4.10`; and with `--force` and no projects, deploy says on stderr that plugin loading was not verified.
- `deploy --dry-run` prints the configure step as `releases/<name>/configure.py`.
- Docs: README "Update and roll back" and MAINTENANCE-RECOVERY ("Live rollback", preflight, exit codes) state that the live rollback is `deploy <previous> --restart` and what `rollback` now does.
- Tests (`tests/test_deploy.py`): rollback runs the previous release's real `configure.py` and the test asserts every generated plugin URI and the bridge `guard_entry` name the previous release, that `current`/`previous` swap (and swap back on a second rollback), that `--dry-run` changes nothing, restart guidance without `--restart`, busy refusal, pointer-only fallback, CLI options. Gateway preflight: 0755 and group-bit-only dirs refused in deploy and dry run with each dir named and modes unchanged, private dirs pass, missing dir with a configured gateway refused, unconfigured gateway skipped, and the check opens no file and changes no mode. Warm check: one missing project exits 4, prefix release names do not match, `main` returns the code.

## 0.4.3 — deploy warm check waits for the service, park log written once per ask, deterministic dispatch test (2026-11-25)

No permission policy changes. Auto-approve and the three hard-deny rules (history rewrites, deletes outside the project or `/tmp`, secrets) are unchanged, and so is the 15-minute auto-deny.

**Why the park log looked like auto-approve was still stalling.** A cross-stream review counted "73 stalled and 50 parked since Nov 22" in `permission-park.jsonl` and read it as stalls continuing under auto-approve. A recount of the live telemetry found no missed auto-approve:
- The window started at midnight Nov 22. 0.4.1 went live at 17:50 America/New_York that day.
- All 123 stalled/parked lines fall between 07:19 and 17:38 ET, on 0.3.4.
- Those 123 lines are only 17 distinct asks. Every project's plugin instance logged every ask, 2 to 5 times each that day.
- `stalled` is written on the first tick, with `pendingMs` 0. It means "a human was asked", not "hung".
- After go-live the log holds only 3 `ask_hard_denied` lines. All are `credential_path` reads, denied at once and never pending.
- After go-live there are 0 stalled, 0 parked and 0 `decline_to_auto` decisions in `auto-permission.jsonl`.
- Replaying the 21 pre-go-live `decline_to_auto` asks through the 0.4.1 policy gives 16 allows and 5 hard denies. None would ask.

So nothing in the policy needed fixing, and this release does not claim a stall fix.

- **Park log written once per ask outcome (`park-yield.mjs`).** One `opencode serve` process loads a separate plugin module instance per project. Each instance has its own park monitor and sees every `permission.asked` event. `parkLogger` now keeps a process-wide registry, the same pattern as execution-timing, keyed by log file, session, request or permission or call ID, outcome or event, and rule and action. Each ask's `stalled`, `parked` and `ask_timeout_*` line is therefore written once. Hard denies (`permissionID` null) are told apart by `callID`, and records without any ID are always written. The monitors' behaviour is unchanged: each still tracks the ask, releases its waiting parents and runs the timeout deny.
- **Deploy warm check waits for the restarted service (`install.py`).** `warm_and_verify` made its two `GET /api/plugin` calls immediately after `opencode service start`. On the 0.4.1 deploy that gave a false exit 4: the service was not up yet, and a minute later every project had loaded the release. The check now retries every 2 s, for up to 60 s in total, until `/api/plugin` returns parseable JSON. It then calls once more so the response reports the loaded plugins, and keeps polling until the release path appears: within the shared 60 s, and for at least 10 s per project once that project's `/api/plugin` has answered, so a service that comes up late in the window does not leave later projects with only two calls (Fable review M1). Each call keeps its 30 s timeout, so the worst case is somewhat over 60 s but bounded. Exit 4 means a project still does not load the release after the wait. Sleep and clock come from `deploy()`, so tests run instantly. The workrelay resume hook runs after this step, so on a successful warm check it starts only once the service answers. On exit 4 the hook still runs, as in 0.4.2. The 0.4.1 hook exit 2 was most likely the same cause. The hook itself is unchanged and not retried.
- **`v2-external-dispatch` "global writer admission serializes destination and granted source" is deterministic.** In the destination-first order, the test raced both calls. In about half the runs the destination's child session existed before the source was checked. The source was then refused by the destination-quiescence check, a correct refusal but not the lease this test covers. The first call is now held inside the native subagent after its admission has reserved the global lease, and the second call must be refused with `global overlapping writer lease` without reaching native. The lease assertion is unchanged, plus a check that the denied call never reaches native. 15 of 15 runs pass. The old test failed intermittently; the failure rate seen during this work came from mixed and full-suite runs, and a later run of the file alone did not reproduce it (0 of 12).
- **Docs:**
  - TELEMETRY: new "Permission park log" section.
  - SHELL-PERMISSIONS: new "Reading `permission-park.jsonl` after 0.4.1" section.
  - README: the permission paragraph says to count from the 0.4.1 go-live (2026-11-22 17:50 America/New_York) rather than midnight, to count distinct asks, and that after go-live only `ask_hard_denied` / `ask_timeout_denied` are expected.
  - MAINTENANCE-RECOVERY and README describe the warm-check wait and the resume hook ordering.
- Tests:
  - `tests/test_deploy.py`: the service is down for the first N calls, never comes up, reports stale plugins, or has a shared deadline across projects, a service that comes up late in the window with a later project still reporting stale plugins (per-project report budget), and a bounded report budget when the release never appears, all with a fake clock. `tests/test_vendored_release.py` uses a fake clock too.
  - `tests/v2-park-yield.test.mjs`: two module instances of `park-yield.mjs` write one line per outcome; distinct hard denies (different call, or same call with a different rule) and ID-less records are kept.

## 0.4.2 — documentation only (2026-11-23)

No code changes.

- README: the permission section now matches 0.4.0 (auto-approve for every project, hard denies instead of asks, 15-minute auto-deny, `permission-park.jsonl` records and the workrelay `permission_auto_denied` event). Removed stale 0.3.x claims that full-auto still asks for pushes, `sudo`, service changes and protected reads, and that `--full-auto-no-deploy` makes pushes ask.
- README: added `harness-senior-builder` to the role table, the `stage`/`deploy --dry-run`/`deploy --wait --restart` flow with the resume hook, a quota gate section, and a pointer to workrelay's "Using from Grok Bot" workflow.

## 0.4.1 — vendored adapter in the release manifest, dry run verifies like a real deploy (r40d)

The 0.4.0 deploy failed at release verification after its dry run had passed: staging copied the live claude-auth adapter into the release afterwards, its `node_modules/.bin` symlinks were not in `manifest.json`, and `deploy --dry-run` did not run verification.

- **`stage`/`install`/`update --vendor-claude-auth DIR`** carries a built opencode-claude-auth tree as `plugins/v2/claude-auth`. Symlinks are copied as symlinks. The manifest records the tree under `vendored` as a single digest over every directory, file (sha256 and mode) and symlink target. Every symlink must be relative and stay inside the tree, otherwise staging is refused. A changed file, or an added or removed entry, fails verification. Restaging the same version with a different adapter is refused.
- **`deploy --dry-run` runs the same preflight as a real deploy:** the project check, strict verification of the release, and verification of the `current` and `previous` pointers. Only the idle probe and the switch are skipped. Plan line `0.` reports the result; `--skip-validate` says that verification was skipped.
- **Releases installed before 0.4.1:** a hand-vendored adapter at `plugins/v2/claude-auth` that the manifest does not record is accepted only for the existing `current`/`previous` pointers (deploy, rollback, status), and only if its symlinks are confined to it. A release that is being staged or deployed must record it.
- **Verification ignores `__pycache__/*.pyc`** that Python writes at runtime inside a release (live 0.3.4 had `src/__pycache__`). Any other file there is still unknown payload. Unknown-file errors now name up to three paths and point at `--vendor-claude-auth` when the path is inside the adapter.
- **Test flake:** `v2-structured-json-read` "rejects mutation after opening and symlink retargets" failed when its same-size rewrite landed within one coarse kernel timestamp tick. This was not a regression; the plugin was unchanged. The test now moves mtime explicitly. A same-size rewrite within one tick is a documented limit of the stat-stamp check.
- New `tests/test_vendored_release.py`, which reproduces the r40c failure: the dry run and the real deploy now fail with the same error.

## 0.4.0 — auto-approve by default, guard fixes, review quality, quota gate (r40)

Zach's decision (2026-11-22): "let's not need approvals, let's bias to auto-approve mode". This overrides the ask-timeout and Harny-as-approver items of the parity plan (`parity-plan.md` 4.4, 5.1).

- **Auto-approve is the default for every project** (yrdsale, demodirector, wncscanner, garage-audio, ocharness and any unlisted project), including `git push` and deploys. The guard no longer asks. `--full-auto-no-deploy` / `no_push_deploy` is still parsed but is a no-op.
- **Hard denies, immediate, no human wait.** Each denial says which rule fired and tells the agent to record a resumable blocker with the exact command, continue other work and not retry variants:
  1. force pushes and history rewrites (`push --force`, `--force-with-lease`, `--mirror`, `--delete`, `+refspec`, `filter-branch`, `filter-repo`, `rebase`, `reset --hard` to anything but `HEAD`, `commit --amend` of a pushed commit);
  2. deletes outside the project roots or `/tmp`, and raw disk/device writes (`dd of=/dev/…`, `mkfs`, `wipefs`);
  3. reading, printing or exfiltrating secrets (`.env*`, `*.pem`, `*.key`, token and `auth.json` files, the 0.3.4 protected locations). The garage-server `/opt/wncscanner-docker/.env` read-only exemption is unchanged.
- **Safety net:** an ask that somehow stays pending is auto-denied (never approved) after 15 minutes (`HARNESS_ASK_TIMEOUT_MS`), and recorded as a resumable blocker.
- **Guard fixes:** a top-level `cd T` to an existing directory inside the project keeps `T` as the working directory across `;` and newlines (`cd mobile; tsc > ../.review/x` is inside the project; 470.8 of 597.8 wait minutes since 0.3.3). The `read` tool may read a single OpenCode `xdg/data/opencode/tool-output/tool_*` file. One decision per call: the native rule no longer asks again for a call the guard already decided.
- **Review quality:** builders self-check before review (re-read the diff, re-run bound checks at the final HEAD, answer a risk checklist); task intents carry `risks`; the env card injects `.review/lessons.md`. New `senior-builder` role (Opus) for high-risk work and after a second `needs_fixes`, never while the weekly brake is on. Reviewer and verifier rounds 2+ run on Sonnet unless the task is high-risk.
- **Weekly brake and shared gate:** "ahead" now means projected over 100% at reset; while ahead, builder effort is not raised. Every quota sample is logged to `state/telemetry/quota-throttle.jsonl`. `node bin/subscription-quota.mjs --gate` prints `ok`, `slow` or `hold` from the cached snapshot with no network call (fails open), for `cc` and lane launchers.
- **Attribution:** commits made by agents get `Agent:`, `Harness-Role:` and `Workrelay-Session:` trailers (`plugins/v2/agent-attribution.mjs`, `scripts/git-hooks/prepare-commit-msg`). Author and committer are unchanged.
- **Ops:** `harness-manage deploy` switches releases only when no ask is pending and no session is busy (`--wait`, `--restart`, `--dry-run`), then warms plugins and triggers the workrelay resume. The `dispatch_runtime.py` timeout is 20 s with one retry (was 5 s).

### Fable review fixes (r40b, before release)

The first 0.4.0 build (`b2897a9`) was not tagged or deployed: Fable found 8 High and 9 Medium issues, most of them hard-deny bypasses.
- **Hard denies come from the parsed command.** They no longer come from reason text that echoes the command. `hardDenyCheck` returns structured `{rule, reason}` entries (`history`, `delete`, `secret`) emitted where each segment's words are inspected. It fails closed when a push, delete or secret-read target cannot be determined. Fixes H1-H6, H8, M1 and M2:
  - `git push -f`, `--force-with-lease` and `origin +main` are denied;
  - `cat .en*`, `rm -rf $HOME/x` and history rewrites are denied;
  - the "truncating redirect" phrase no longer bypasses anything;
  - `rm -rf /tmp/x` and `systemctl restart token-service` are no longer false denies.

  See `docs/SHELL-PERMISSIONS.md` and `tests/v2-hard-deny.test.mjs`.
- **Native asks keep backstopping the guard (H7).** Only the same call's shell ask is answered `once`. `external_directory` asks and secret-named asks are rejected at once with the resumable-blocker message.
- **No pending asks under full-auto (M4).** `decideFullAutoExternal` denies credential paths and edits outside the project or `/tmp`, and allows everything else.
- **15-minute safety net (M3).**
  - A failed reject is retried.
  - Asks pending across a reload are found through `permission.list`.
  - The reject function is kept per project.
  - Timeouts and hard denies write `ask_timeout_denied` and `ask_hard_denied` to `permission-park.jsonl`, and the workrelay notifier reports them as `permission_auto_denied`.
- **Unlisted-project fallback (M5).** The fallback is realpath-resolved and refuses `/`, `/home`, `/workspace`, `/opt`, `/etc`, `/usr`, `/var`, `/tmp` and anything containing `$HOME`, `$HOME/work` or `/workspace`.
- **Not fixed: M6.** After `cd X;`, later segments are judged in `X` only, so a `cd` that fails at runtime is not modelled.

### Second Fable review fixes (r40c, before release)

The second 0.4.0 build (`2d599f9`) was not tagged or deployed: the second Fable review found five High classifier gaps. All are fixed in `hardExtras2` (`plugins/v2/full-auto.mjs`), with about 110 new cases in `tests/v2-hard-deny.test.mjs`.
- **Secret prints:** bare `env` (also `env | sort`, `env | grep -v secret`), `export -p`, `declare -p`, `printenv SECRET_NAME`, `echo`/`printf`/here-strings of secret-named variables (`$GH_PAT`, `$DATABASE_URL`, `${!X}`), secret variables in a curl URL or body, `< /proc/self/environ`, `gh auth status --show-token`, `git credential fill`, shell history files and `/etc/shadow`. Secret names are judged by name parts (`TOKEN_COUNT`, `KEYBOARD`, `total_tokens` stay allowed); `curl -H "Authorization: Bearer $TOKEN"` stays allowed.
- **Secret reads/uploads:** brace expansion (`cat .en{v,}`); curl `-F f=@file`, `-F "f=<file"`, `--data-urlencode x@file`, `-T file`, `--data @file`, stdin uploads (`-T -`, `@-`) fed by `< .env`, and non-literal upload names. Reader globs are matched against secret file names (`cat *.md` is no longer a false deny).
- **Symlinks:** a write or delete after `ln -s` to a target outside the project is denied; `cd` targets and `..` are resolved physically (realpath), so pre-existing symlinks are judged by where they point.
- **Interpreters and git environment:** inline code of `python -c`/heredoc, `node -e`, `ruby -e`, `perl -e/-E`, `php -r`, `deno eval`, `bun -e` is inspected for shell-outs (string literals re-checked as commands, a non-literal shell-out is denied), deletes/overwrites (path literals judged; no literal: deny) and environment prints; aliases are re-checked; `GIT_DIR`/`GIT_WORK_TREE` outside the project, `GIT_CONFIG_*`, `--work-tree`/`--git-dir`, `-c` and `git config` of `alias.*`, `remote.*.push`/`mirror`, `push.default`, `pull.rebase` are denied; an unknown git subcommand is looked up as an alias and re-checked.
- **Overwrites outside the project or `/tmp`:** `cp`/`mv`/`install`/`ln -f` destinations (incl. `-t DIR`), `tee` (not `-a`), `sed -i`, `perl -i`, `dd of=`, `truncate`. `dd of=/tmp/x` is no longer a false deny.
- **M6 (partial):** a `cd` keeps later `;` segments in the target only if the directory exists and is enterable now; a cd to a missing directory judges both directories.
- **Workrelay:** the committed test temp directory `tests/.bound-attestation-*/` is removed and ignored (no credentials in it).
- **Third review (Fable round 3) fixes:** unquoted backtick substitutions as delete/write/push targets are denied; destructive git (`clean`, `reset --hard`, `checkout -- .`, `restore`, `stash drop/clear`, `worktree remove`) in a repository outside the project, reached by `cd` or `-C`, is denied; `rm -f *.log` at the project root is allowed again. Also: secret aliases (`X=$API_KEY; echo $X`), `grep -r`/`rg -uu` over the whole tree with a secret-like pattern, `curl -v` with a secret header, `.vault-token`/`.envrc`/`.dev.vars`/`*.tfvars`/`kubeconfig`, `tar -C`/`unzip -d` outside the project, `git fetch +a:b`, `git branch -M`, `git tag -f`, `gh repo delete`, `env -C` outside the project and computed paths in interpreter deletes are denied; `$key`/`$pass`, `${API_KEY:+set}`, `$(mktemp)` variables, `$(pwd)/x` and `tar x -C .` are allowed.
- Known limits are listed in the README ("Hard-deny known limits").

## 0.3.4 — protected reads, source files named like secrets (r37)

Two fixes from the r36 log review.

- **Protected locations ask under full-auto** (`plugins/v2/full-auto.mjs` `protectedLocation`, used by `auto-permission.mjs` `credentialPath` and the full-auto shell check). The 0.3.3 read-only rule (`full_auto_read_only_external`) allowed reading these without asking; no session did. Read tools and read-only shell (`cat`, `sqlite3 … .dump`, `ls`, `cp`, `<` input, `cd` into them, also behind literal variables and `bash -c`) now ask for:
  - browser profile data: files named `Cookies`, `Login Data`, `Login Data For Account`, `Web Data`, `Local State` (and `-journal`/`-wal`/`-shm`), Chrome profile directories (`Default`, `Profile N`, `Guest Profile`, `System Profile`) under a `chrom*`/`user-data`/`*-profile*` directory, and anything under a directory that holds a `Local State` file;
  - `/home/box/work/agent-profiles/**` and any `*profile*` path under `/workspace/browser-probe`;
  - the harness install `/home/box/work/ocharness/**` (`workrelay-bridge.json`, `gateway/`, `claude-config/`, `xdg/` with the OpenCode DB, `state/`), plus the configured state dir (and its parent install when it is named `state`), `$OCH`, `$CLAUDE_CONFIG_DIR` and `HARNESS_PROTECTED_DIRS` (colon list).
  - Still readable: `<state>/check-receipts/**` (sessions read their own test receipts), the harness code `<install>/harness/**` (sessions run `harness/releases/<v>/src/check_receipt.py`) and OpenCode shell-output files `<install>/xdg/data/opencode/shell/**`.
  - `grep`/`codesearch` on a directory that contains a protected location or a credential directory (`/home/box/work`, `/workspace`, `~`) ask too.
  - The garage-server `.env` exemption is unchanged.
- **Source files named like secrets are code** (`shell-guard.mjs` `isSecretPath`, `configure.py` `SECRET_CODE_SHELL_ALLOW`): a dotted name containing `secret`/`credentials` with a code extension (`.py .ts .tsx .js .jsx .mjs .cjs .kt .swift .go .rb .java`, not a dotfile) is not a secret path, so `git add mobile/src/__tests__/screens/AgentSearchCredentials.test.tsx` and `backend/app/agent_search/credentials.py` auto-allow with no native second ask. This was all 4 asks since 0.3.3. Native permissive rules gain allows for `*credentials*.<ext>` and `*secret*.<ext>` after the secret asks; the other secret asks (`*.env*`, `*.pem*`, `*.key*`, `*auth.json*`, …) are repeated after them, so `cat .env x.py` still asks natively. `.env*`, `credentials.json`, `client_secret.json`, `secrets.yaml`, `*.pem`, `*.key`, bare `credentials`, `.secrets.py` and anything under `secret*/`/`credentials*/` directories still ask. The guard now also re-asks when a whole command the rules allow names a real secret path (`cat credentials.json x.py`).
- Tests: new `tests/v2-protected-reads.test.mjs` (replays the 2 r36 commands through the guard and the native rules; protected reads by read/glob/grep/list and shell; check-receipts still allowed); native rule cases in `tests/test_configure.py`.

## 0.3.3 — permission waits (r35)

72 permission asks cost 40.8 h of waiting in r34. Replaying all 72 through 0.3.3 logic: 67 would auto-allow, 5 still ask (see `docs/SHELL-PERMISSIONS.md`, "0.3.3").

- **Full-auto shell check** (`plugins/v2/full-auto.mjs`):
  - literal shell variables are expanded before path checks (`D=/repo/.review/x; cmd > $D/out`, `for i in 1 2; ... > out$i`). A write target whose unknown variable follows a literal directory strictly inside the project (`.review/verify-$TS/revision.txt`) is judged by that directory. Deletes still need literal (or literally assigned) targets;
  - per-segment working directory: after a top-level `cd T`, segments joined by `&&` (and `&& ( … )` subshells) run in T only, so `cd backend && (ruff . > ../.review/x)` is inside the project. `;`, newline, `||` and `&` fall back to the union of directories, as before;
  - relative redirects that resolve into `/tmp` (`cd /tmp/opencode/x && cmd > out`) are scratch writes;
  - **new asks:** `sudo`/`doas`/`su`/`pkexec` and system service changes (`systemctl` verbs other than reads, `service X <verb>` other than `status`), local or over ssh, for every unit. Before 0.3.3 full-auto allowed these;
  - **new per-project `no_push_deploy`** (`configure.py --full-auto-no-deploy DIR`; set for yrdsale, Phase 1 rule): `git push` (any form), `gh pr create|merge`, `gh release create`, `railway|fly|vercel|eas|netlify|heroku|… deploy/up/submit/…`, `docker push`, `npm publish`, `scp`/`rsync` to a host all ask.
- **Secret paths** (`shell-guard.mjs`): report files of a secret *scan* (`secret-scan.txt`, `secret-hits-lines.txt`, `secrets_scan-*.out`) are not secret paths; `secrets.txt`, `client_secret.json` and anything under a `secret*` directory still are. This was 7 verifier asks.
- **Auto-permission** (`plugins/v2/auto-permission.mjs`):
  - the `background_process` decline now means a real background job (`cmd &`, `nohup`, `setsid`, `disown`, `$!`). It used to match any `&`, so `&&` chains and `2>&1 | tee .review/…` were declined (10 of 10 logged declines);
  - full-auto `external_directory` rule: read-only tools (`read`, `glob`, `grep`, `list`, …) may look outside the project anywhere except credential/secret paths and other projects' uncommitted files (a sibling git repo's path must be tracked and clean, checked with read-only `git --no-optional-locks status`). A shell call's `external_directory` ask (e.g. OpenCode resolving `cd ../web` against the session root) is allowed when the full-auto shell check is clean and the command names no other project. Edits outside the project still ask.
- **Park and yield** (`plugins/v2/park-yield.mjs`): the stall is logged on the first tick after the ask (was 3 min), ticks run every 10 s (was 60 s) and run at once on a new ask, and a foreground parent is released after 30 s (was 5 min) with the blocked result, so it keeps working on other tasks while the ask waits for a human.
- Tests: new `tests/v2-permission-waits.test.mjs`; updated sudo expectations in `tests/v2-full-auto.test.mjs` and the tick interval in `tests/v2-park-yield.test.mjs`.

## 0.3.2 — garage-server read-only .env / wncscanner-stack full-auto exemption

- **Standing permission rule** (operator: "always allow read-only access to /opt/wncscanner-docker/.env and the wncscanner-stack service"), implemented as a full-auto exemption in `plugins/v2/full-auto.mjs`, like the docker `--env-file` one, not as an OpenCode "always" pattern. Under full-auto, `ssh garage-server` (or `user@garage-server`, plain options only) may read exactly `/opt/wncscanner-docker/.env` with `cat`/`less`/`grep`/`stat`/`readlink`, alongside other read-only checks in the same remote command. Other secret files, writes/redirects/copies/edits of the file, substitutions, output redirected or piped into anything but text filters, other hosts, `-F/-J/-p/-o HostName`, `sudo`, nested shells and local reads still ask. See `docs/SHELL-PERMISSIONS.md`.
- **wncscanner-stack changes ask** (tightening, all hosts): `systemctl` verbs other than `cat/status/show/is-*/list-*` on `wncscanner-stack[.service]`, and writes to its unit file or drop-ins. Full-auto allowed `ssh garage-server 'systemctl restart wncscanner-stack'` before 0.3.2.
- **Shell scanner:** backticks inside a quoted word (`curl -H "x: `cat .env`"`) are now scanned as nested commands, like `$(...)`. Before, full-auto allowed such reads.
- **Shell scanner:** a line break after `|`, `|&`, `&&` or `||` now keeps the operator, so `curl x |` + newline + `bash` asks.
- Review fixes (Fable, r33): the exemption now requires both sides to be one line with no shell keywords/grouping and no file redirect anywhere (closes multi-line pipe/group and `exec >` bypasses); `less` only without options or `+` commands; systemctl option values are skipped when finding the verb and any change verb asks; `service wncscanner-stack <verb>`, glob/brace unit names and slash-less unit-file names are covered; `diff`/`file` removed from unit-file readers.
- Tests: new cases in `tests/v2-full-auto.test.mjs` (the example command, still-ask cases, full-auto only, docker `--env-file` unchanged).

## 0.3.1 — masking telemetry and pruning, TTL breaker gate, pending-file cleanup, OAuth revoked fix

- **Observation-masking telemetry** (`observation-masking.mjs`): `observation_mask_batch` now records `charsRemoved`, `tokensRemoved` (`tokensCleared` is kept), `tokensBefore` and the thresholds in effect (`triggerTokens`, `minBatchTokens`, `keepRecentTurns`). `observation_mask_stopped` is logged once per session when masking stops at the 5000-id cap (`id_cap`) or the 256 MiB store cap (`store_cap`).
- **Masked-store pruning:** session-granular eviction of `tool-output-store/masked` and `observation-masking/`. It evicts sessions idle for more than 7 days, orphans older than 7 days, and stale `.pending-*` directories. Above 75% of the cap it evicts the least recently active sessions idle for at least 6 hours, down to 50%. It runs at startup, every 6 hours, and early when the store is full. Logged as `observation_mask_pruned`. Sessions in use refresh their state mtime.
- **Report:** new `bin/harness-token-saving-report.mjs` with per-day totals of masking savings, stops and prunes, 1h-TTL events, breaker trips and fallbacks, and auth recovery. `harness-daily-rollup.mjs` adds a `tokenSaving` section.
- **1h TTL gated on the circuit breaker** (known gap from 0.3.0): the breaker is shared per process and persisted for 24 hours in `<state>/token-saving/ttl-breaker.json`. While it is tripped, parents use the default 5m TTL and the 5m cache-keep window, and one `parent_cache_ttl_fallback` is logged per trip and process.
- **Permission-pending files:** `state/permission-pending/<loc>.json` is deleted when its pending map becomes empty. At startup, files that are already empty are swept. Each file is moved aside atomically and restored if it gained an entry in the meantime, so a file with pending entries is never deleted. A sweep that removes files logs `pending_files_swept`.
- **Claude OAuth "access token has been revoked"** (2026-11-21T02:06:40Z): the root cause was in the vendored adapter. The credential refresh that OpenCode runs through the adapter did not update the adapter's 30-second request cache, so requests were signed with the token the refresh had just revoked. New `compat/claude-auth-3.0.0-auth-recovery.patch` (plus its baseline):
  - the refresh now updates the cache;
  - a 401 gets exactly one retry, for the same account only;
  - a `claude_auth_recovery` event is logged without token values.

  The OpenCode runtime is unchanged.
- Tests: `tests/v2-r32-masking-telemetry.test.mjs`, new cases in `tests/v2-token-saving.test.mjs` and `tests/v2-permission-reevaluate.test.mjs`, and the adapter test `src/harness-auth-recovery.test.ts` (in the patch).

## 0.3.0 — token-saving strategies (cache-aware continuations, 1h parent TTL, observation masking, effort map)

All four are on by default. They are configured in `<state>/config/token-saving.json` (hot-reload) with `HARNESS_TOKEN_SAVING` / `HARNESS_CACHE_KEEP` / `HARNESS_PARENT_CACHE_TTL` / `HARNESS_OBSERVATION_MASKING` / `HARNESS_EFFORT_MAP` `=off` kill switches, and log decisions to `<state>/telemetry/token-saving.jsonl`. See README "Token-saving strategies" (sources, caveats, how to measure). Research: r29.

- **K, cache-aware continuations** (`dispatch-routing.mjs`): a continuation keeps the child's current model when the child is running, or when its last completed response is younger than 5 min (1 h for router/coordinator roles). This covers tier demotion, pacing and policy re-selection. The suppression is recorded as `routing.source="cache_keep"` and `routing.cacheKeep`, and logged as `model_switch_suppressed`. Explicit `model`, `resetModel` and required cross-family reviews still switch. Right after a completed same-child compaction the route is re-evaluated like a new dispatch (`routing.postCompactionReroute`).
- **B, 1h prompt-cache TTL for parents** (`parent-cache-ttl.mjs`). This supersedes the 0.2.x note "1h cache TTL not enabled": the context hook still cannot set the request cache policy, but the runtime's `session.http.request` hook sees the final Anthropic body. For router/coordinator `primary` requests the existing `cache_control` breakpoints are rewritten to `ttl:"1h"` (same positions and count). Workers stay at 5m. Fail-safe: no hook, non-JSON body, or the subscription adapter already applied → unchanged and logged once; a TTL-related 400 → turned off for the process.
- **A, batched observation masking** (`observation-masking.mjs`): above about 80k estimated context tokens, old tool results (not calls, not the last 8 turns, not control records) are replaced by placeholders that point to originals saved under `tool-output-store/masked/`. This happens only in batches of at least 30k tokens. The masked set persists per session and is re-applied byte-identically. `cache-drift` reports the batch as `masking_boundary` (also accepted by `harness-metrics`).
- **C, effort from routing complexity**: new dispatches on the configured or paced model use scout/quick-builder → `low`, STRONG/MAXIMUM → `high`, `routine` → `low` and `complex` → `high` (`standard` keeps the configured effort). Only a same-model variant listed in the catalog is used. High-risk work is never lowered, and explicit models, policy candidates, reviews and continuations are unchanged. Recorded in `routing.effortMap`.
- Tests: `tests/v2-token-saving.test.mjs`, plus a masking-reason test in `tests/test_cache_drift_metrics.py`.
- Review fixes (83b7b78): masking accepts an `Original:` pointer only from the harness compression marker; compaction requests get the same masks; the post-compaction reroute stays on the same provider and keeps taskFit; the 1h warm window applies only to Anthropic models; no cache keep when the current model's quota is unavailable; tier effort mappings only raise effort and never lower high-risk work. Known gaps: masking stops quietly at its id/store caps (no prune or telemetry yet), and the 1h TTL is not gated on the TTL circuit breaker.

## Unreleased — secret-path checks match file arguments, not bare words

- Approved 2026-11-20 ("narrow the key and secret matches so read-only checks stop asking"); applies to every project. `isSecretPath` only matches a path-shaped token (no `|()\\^'"` or spaces): `.env`/`.env.*` (templates excepted), `*.pem`, `*.key` as the final extension, `auth.json`, `credentials`, `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519`, dotted names containing secret/credentials (`client_secret.json`, `.git-credentials`), anything under a `secret*`/`credentials*` directory, and non-public files under `.ssh/`. Bare words (`MY_SECRET`, `secret_key`, `token`) no longer match.
- New `secretWords`/`shellSecretReasons`: grep/egrep/rg/ag/ack/`git grep` patterns and `-e` values, sed/awk scripts, and the `ssh`/`scp`/`sftp -i` identity are not file arguments (`-f` pattern files are). Quoted literals inside code words and heredoc bodies are checked (`python3 -c "open('.env')"` asks; `d.keys()` does not). Nested `sh -c`/`eval`/heredoc-to-shell and `ssh` remote commands are checked as before.
- The native `SECRET_SHELL_ASK` wildcards (`*.key*`, `*secret*`, ...) are unchanged in configure.py; the guard's evaluate hook now drops a shell ask that only those wildcards raised when the command names no secret path (`env | grep -viE "secret|token|key|pass"`, `ssh host 'python3 - <<EOF … d.keys() … EOF'`, `grep -ri secret src`). In full-auto projects the evaluate re-check uses the same argument-aware check instead of the wildcards. Secret paths the wildcards miss (`~/.ssh/id_rsa`) now ask under rules that would allow them. The docker `--env-file` exemption stays full-auto only. Hot-reloads with the plugin.

## Unreleased — full-auto: amends of unpushed feature-branch commits

- Full-auto projects no longer ask for `git commit --amend` when every amend in the command is a top-level git commit in a repo inside the project whose branch is not main/master and whose HEAD is on no remote-tracking branch (`git branch -r --contains HEAD` empty; errors count as pushed). Repo resolution reuses the branch-gated commit plan (`cd dir &&`, `git -C`, same-directory wrappers; branch/repo changes in the command keep the ask). Amends of pushed commits, on main/master or detached HEADs, nested in `sh -c`/`eval`/heredocs/`ssh`, force pushes, rebases and other rewrites still ask. The permissive policy outside full-auto is unchanged. Hot-reloads with the plugin; no configure change.

## Unreleased — router back on Opus

- `harness-router` returns to the strong tier (Opus), reverting only the router model change from 064ae04. The Haiku quick-builder routing (prompt guidance and the `routine_mechanical` dispatch path), timed-reminder cache fix, full-auto and agent commit identity are unchanged. Takes effect after `configure.py --replace`.

## Unreleased — router on Sonnet, Haiku quick-builder for mechanical work, agent commit identity

- `harness-router` uses the balanced tier (Sonnet) instead of strong (Opus); deep-debugger, verifier, reviewer and architect stay strong. Router/coordinator prompts name `harness-quick-builder` for routine, normal-risk mechanical edits.
- `dispatch-routing.mjs`: a builder dispatch with taskType `mechanical`, complexity `routine`, risk `normal` goes to the quick-builder model at any quota pace (source `routine_mechanical`), unless a model is explicit/remembered, quick-builder is on another provider, or strict task-fit excludes it. Pace demotion, routing-policy candidates, scoped-quota checks and continuation affinity are unchanged.
- Takes effect after `configure.py --replace` regenerates the profile (router model and prompt guidance); the mechanical demotion is skipped when routing policy v1 is enabled and the FAST scope is exhausted, so the configured builder model is used instead of a scope error.
- docs/SETUP.md: set the operator's git identity for agent commits (GIT_AUTHOR_*/GIT_COMMITTER_* in the launcher env plus per-project `.git/config`).

## Unreleased — timed reminders persisted, not a transient cache-breaking tail

- Root-progress and work-checkpoint reminders are now persisted once as a synthetic user message (persist only; it is admitted at the next step boundary, so no transient tail; a not-yet-admitted copy is not re-persisted for 15 min; dedupe matches string or part content; transient user-message fallback only when persistence is unavailable/fails) (`deliverTimedReminder`, like native Plan-mode reminders) and appended to the current request at the same position. They were a transient tail `role:'system'` message (r6, 34a572c); the runtime's auto cache policy puts its only message breakpoint on the last message, so the reminder carried it, the next step's prefix diverged there, and every step while a reminder was due rewrote the whole history and read only the tools+system prefix (r12: builder q0hYa8 22:47:29-22:48:55, read 10,836 / write 30-38k per step, back to read 49k once the reminder cleared). A reminder already in the last 30 messages is not repeated. Persistence failures never block the step.
- 1h cache TTL not enabled: the OpenCode 2.0.30 context hook cannot set the request cache policy or TTL (requests use the 5-minute auto policy), per-part hints need the runtime's CacheHint class, and the top-level `cache_control` passthrough would add a fifth breakpoint. 1h writes also cost 2x base input vs 1.25x for 5m.

## Unreleased — per-project full-auto permission profile

- Approved 2026-11-19 for wncscanner ("basically full auto approve on most actions"). `configure.py --full-auto-project DIR` (repeatable; `--no-full-auto-project DIR` removes) persists `full_auto_projects` (`[{directory, data_dirs}]`) in `configure-choices.json`. The generated profile does not change; `plugins/v2/full-auto.mjs` reads the list at runtime (mtime-cached, so edits hot-reload). Other projects keep the normal policy.
- Inside a full-auto project the shell guard's evaluate hook downgrades native asks to allow: shell asks for calls it inspected in `execute.before` and found safe (session + tool-call id; fail closed), and `external_directory`/`read`/`edit` asks whose resources resolve inside the project or a data dir. Deny rules (secret read/edit denials, read-only roles) are untouched; reevaluation probes are not downgraded, so already-pending asks stay with a human.
- Allowed there: git add/commit on main/master (no branch gate), stash, reset (soft/mixed), checkout/switch/merge/pull/restore, plain push, ssh/scp/rsync deploys, docker/compose, kill, sudo, chmod/chown -R, `sh`/`bash -c`, eval, wrapped commands, and rm/find -delete/rsync --delete whose targets resolve strictly inside the project or a data dir.
- Still ask there (`fullAutoShellCheck`, on every segment, wrapper, `$(...)`, `sh -c`/`eval` body, heredoc or here-string fed to a shell or ssh, and ssh remote command): force/delete/mirror/prune pushes and branch/tag deletes; rebase, `commit --amend`, filter-branch/filter-repo, `reset --hard`, `reflog expire/delete`, `gc --prune`, `git prune`, `update-ref -d`; deletes whose targets are outside the project (symlinks resolved), the project root itself, `.git`, non-literal (`$VAR`, `{}`), from `xargs`, or `--no-preserve-root`; remote deletes of `/`, a top-level dir or the remote home; dd/mkfs/shred/wipefs/partitioners and `/dev` block devices; secret-looking paths; truncating redirects outside the project (except /tmp, /dev/null); pipes into a shell; `ssh -o ProxyCommand/LocalCommand`.
- Full-auto only: the value of docker's `--env-file` (`--env-file FILE` / `--env-file=FILE` after a `docker`/`docker-compose` word, also behind sudo, `sh -c`, `&&` chains and ssh remote commands) no longer counts as a secret-looking path, so deploys such as `docker compose --env-file ../.env up -d` run without a prompt (approved 2026-11-19). `docker` must be in command position (after separators, assignments, simple wrappers, `ssh host` or `sh -c`), so `cat -- docker --env-file .env` still asks. Docker can itself print the values (`compose config`, `run … env`); accepted. Other words in the same command are still checked (`docker compose --env-file .env up && cat .env`, `docker cp secrets.pem …` ask), as are cat/cp/scp/rsync/base64 and other reads of secret files and `--env-file` on non-docker commands. Other projects are unchanged.
- New `tests/v2-full-auto.test.mjs` (~150 commands through the plugin with the live permissive rules, path actions, config reload) and a configure test.

## Unreleased — git add/commit allowed on feature branches under the permissive shell policy

- Approved 2026-11-19: agents may `git add`/`git stage`/`git commit` without a prompt when the repo's current branch is not main/master. On main/master, a detached or unresolvable HEAD, or any branch/directory smuggling, the ask stays.
- Fail closed: `configure.py` keeps a native ask (`BRANCH_GATED_ASK`: `git add*`, `git stage*`, `git commit*`), and `shell-guard.mjs` downgrades it to allow only for a call whose every add/commit it resolved (session dir + `workdir`, `cd dir &&`, `git -C`) to a feature branch with `git symbolic-ref -q HEAD` (2 s timeout). Without the guard, everything asks as before.
- Smuggling asks: `git checkout/switch/symbolic-ref/worktree/...` or `git branch -m`/config writes in the same command, `GIT_DIR`/`GIT_WORK_TREE`/other `GIT_*` env, `--git-dir`/`--work-tree`, non-identity `-c`, writes to `.git/`, `cd` outside a plain top-level `&&` chain (`;`, `||`, `|`, subshells, functions, `$VAR`, `cd -`, `pushd`, `CDPATH`), `env -C`, `find -execdir`, `sh -c`.
- Still ask on every branch: `git commit --amend` (also abbreviated: static `git commit *--am*`), wrapped add/commit, `git branch -d/-D/--delete` (newly also `-d`, `--del`, `-dr`; previously only `-D` asked), force/delete pushes (the guard now also catches abbreviations such as `--del`, `--mirr`), reset --hard, rebase, stash and the rest.
- The guard now also checks `git -C dir <sub>` and wrapped git invocations against the rules in their canonical `git <sub>` form (`git -C x reset --hard` used to be allowed).
- New `tests/v2-shell-guard-commit.test.mjs` (real main/master/feature/detached repos, live configure rules, ~130 commands); `tests/test_configure.py` updated (`timeout 5 git add` now asks).

## Unreleased — plain git push allowed under the permissive shell policy

- Approved 2026-11-19: harness agents may `git push` without a prompt. Plain `git push`, `-u`/`--set-upstream`, `origin <branch>`, `--tags`, also behind wrappers, are allowed.
- Still ask: `--force*` (incl. `--force-with-lease`), `-f`, `+refspec`, `:ref` and `--delete`/`-d` deletes, `--mirror`, `--prune`, `--receive-pack`/`--exec` (`GIT_PUSH_ASK`, also behind every wrapper and after `--`), plus every other existing ask (reset --hard, rebase, commit, ...).
- `shell-guard.mjs` `gitPushDanger` checks every segment of the raw command, including compound, nested `$(...)` and wrapped ones. It forces an ask for forms wildcards miss: `-uf` clusters, quoted refspecs, `git -C d push -f`, `/usr/bin/git`, `-c alias.*`/`remote.*.push`/`push.*`, `git config` writes of those keys, and `GIT_CONFIG_*` env. `tests/v2-shell-guard-push.test.mjs` checks it against the live configure rules.

## Unreleased — wrapped dangerous commands ask under the permissive shell policy

- Permissive (`shell *` allow) already allows read-only git, check_receipt.py-wrapped test/lint commands, test runners and linters. The 2026-11-19 asks for those came from the earlier allowlist policy, /tmp and receipts, all fixed since.
- Hole closed: dangerous commands behind a wrapper matched only the wrapper's prefix and were allowed. Examples: `check_receipt.py -- git push`, `env X=1 git commit`, `xargs git push`, `timeout 5 kill`, `nohup git reset --hard`, `find -exec rm`.
- `WRAPPED_COMMAND_ASK` now asks for push/commit/reset/rebase/clean/restore/stash, recursive or forced rm, sudo/doas, kill, dd, mkfs, shred, chmod/chown -R and shells. It covers them after env/xargs/timeout/nice/nohup/command/time/stdbuf/setsid/exec/builtin/flock/parallel, after `--`, and for `find -exec/-ok/-execdir/-okdir`. The patterns are word-delimited (`timeout 5 git add` stays allowed).

## Unreleased — byte-stable system prompt

- Live cache-drift telemetry (2026-11-19): all 18 `drift_observed` rows were `system` drift, in add/remove pairs. The root-progress (router/coordinator) and work-checkpoint (children) reminders were pushed onto `event.system` when due and dropped a turn later, so each one rewrote the whole cached history twice (50–270k tokens).
- These timed reminders now go in a system-role update appended after the last message (`appendTailUpdate`), as native Plan-mode reminders do. The system block stays byte-stable. The mid-run continuation stays in system: it changes only at a completed compaction, where history is rewritten anyway.
- New test: generating the profile twice (and in another state dir) gives byte-identical agent prompts with no timestamps or state paths.
- Remaining between-session drift is per deploy (agent prompt edits, the native CodeMode tool catalog) or per workspace (native environment/date blocks).

## Unreleased — compression coverage

- Live telemetry (2026-11-19): 0 of 1,252 candidates compressed, 57% `protected_tool`, 37% `below_minimum`. The protected bucket was almost entirely `read`/`edit`/`write`.
- Native grep output from OpenCode 2.0.30 (blank line after every match) is now parsed; previously `search-preview`/`path-prefix` never fired on live grep results.
- Protected tools narrowed to `read`, dispatch/intent/outcome/artifact/contract control tools, `check_prepare`/`check_status` receipts and `large_file_*`. `edit`/`write`/`patch` are no longer protected (their outputs are tiny). Harness diagnostics JSON tools (`harness_health`, `subscription_quota`, `codex_quota`, `model_status`, `repo_identity`) are compressible JSON. CodeMode calls into protected tools get lossless projections only.
- Lossless projections start at 2 KiB (lossy keep 4 KiB). New lossless `grep-lines`. Shorter retrieval marker (~300 fewer characters per projection).
- Replaying the day's 1,379 real tool results: 24 projections prepared, about 104k characters saved (before: 0).

## Unreleased — check receipts readable outside the state dir

- `configure.py` always emits a global `external_directory` allow for `<resolved state dir>/check-receipts/*`, so agents in a project outside the state dir can read check receipts without a prompt. It does not allow the rest of the state dir, it is not persisted, and secret denials still apply.

## Unreleased — mid-run compaction of a running child

- A running managed child whose observed context reaches the absolute trigger (`min(HARNESS_COMPACTION_TOKENS or compaction_tokens, 80% of a known window)`) is compacted without waiting for it to finish and be collected. The harness admits one native steered compaction from the child's model-request `context` hook; OpenCode 2.0.30 runs it at the next step boundary, after the current step and its tool calls settle and before the next model request.
- Gates: current running generation with current intent, no denial or cancellation; no explicit parent compaction in progress; native state active with no running tools and no active descendants; one pending at a time; growth since the previous one (new observation and at least a quarter of the trigger over the first post-compaction observation); a failed compaction stops further attempts for that generation; at most 8 per generation and 2 admission failures. `HARNESS_MID_RUN_COMPACTION=off` disables new admissions.
- The native summary request receives the handoff brief, `task_intent` continuation reference, recorded check results, latest checkpoint and previous completion receipt as system data. After the compaction completes, later requests of that generation carry the same frozen continuation.
- Compaction IDs derive from the generation's completion marker. `dispatch_runtime.py` completion and terminal receipts accept exactly those compaction rows inside the generation's chain; any other compaction still invalidates a receipt. Status shows `midRunCompaction` metadata, never the brief. `subscription-guard.mjs` is unchanged (hash-pinned): a quota failure in a mid-run summary request is not given its own compaction receipt; it marks mid-run compaction failed for the generation, and the child's next request reports the quota block as a dispatch receipt.

## Unreleased — absolute-token compaction trigger

- High context pressure and compaction eligibility now start at `min(absolute, 80% of the known usable window)` observed input tokens, or at the absolute threshold when the window is unknown. Previously a known window disabled the absolute rule, so an 872k window deferred pressure to ~698k tokens while a builder grew to 284k.
- The absolute threshold defaults to 120000 and is configurable: `HARNESS_COMPACTION_TOKENS` (environment, wins), else `configure.py --compaction-tokens N` (persisted as `compaction_tokens` in `config/configure-choices.json`), else the default. Invalid values fall through to the next source and never disable the trigger.
- Context observations report the effective `threshold`, `thresholdBasis` (`absolute_tokens` or `window_ratio`) and `absoluteThreshold`; high-context advisories add `trigger` and `triggerBasis`.

## Unreleased — settle cancelled, interrupted and orphaned dispatches

- At plugin start, stale `starting`/`running` dispatch-ownership rows and in-flight admissions are reconciled against native state. A row whose child's exact native outcome is `failed`/`interrupted`, whose child session is missing, or whose admitting server process has exited (with the child idle) is settled to `interrupted`/`failed`. The settlement is recorded in `reconciliation`, the dead admission marker is cleared, and the row's global writer leases are released, so a new overlapping lane is no longer rejected. Rows are never touched while the owning process is alive, while the child or a descendant is active, or while an unreported native child of the same parent and role is active. A successful child is never marked failed.
- At runtime, a background generation whose native outcome is `failed` or `interrupted` is settled the same way when the result-delivery watcher observes it, instead of staying `running` until an explicit collect or reconcile.
- `task_dispatch_cancel` on a coordinator also cancels admissions its subtree started that have no child identity yet, and it releases their leases.

## Unreleased — reliable handoff result delivery

- Every admitted handoff generation records a durable `resultDelivery` binding (parent message and tool-call IDs, completion marker). After the handoff call returns, throws or is interrupted, a watcher waits for the child's exact native terminal outcome. It then checks read-only evidence through the new `dispatch_runtime.py --delivery-evidence` reader: whether the parent's foreground tool part completed, or whether a native subagent notice for the child is in the parent's transcript or inbox.
- If neither arrived, it sends one synthetic `<subagent …>` message to the parent with the child's final report and real outcome (`succeeded`, `failed` or `interrupted`) after a 15 s grace period. This covers an aborted, timed-out or interrupted foreground wait, a returned result that core never recorded (the part stays `running` and is later shown as `Tool execution interrupted`), and a missing background completion notice. The message ID is derived from the child and generation and the binding records the delivery, so a result is never delivered twice. Pending deliveries are re-armed when the plugin starts.
- A foreground child that succeeded after its parent's wait was aborted is recorded as `completed` with its report retained (`outcomeCorrection` keeps the previous state), so `task_dispatch_collect` returns it. A parent the user interrupted gets the notice queued without being restarted. Cancelled children get no notice. `task_dispatch_status` shows each owner's `resultDelivery` status.

## Unreleased — parent cancellation of dispatched children

- Add `task_dispatch_cancel {taskId, workKey and/or sessionID, reason}` for delegating roles (router, coordinator). Only the recorded dispatcher of a child can cancel it. Grandchildren are refused unless the caller dispatched them. Other task trees never match.
- Cancellation rejects the child subtree's pending permission asks (plain `reject`), interrupts the child and its active descendants with `session.interrupt({resume:false})`, then records `state:'cancelled'` and `cancellation {reason, cancelledAt, cancelledBy, generation, previousState, interrupted, pendingPermissionsRejected}`. It also clears the record's write scope and removes the child's global writer leases. Records the cancelled child dispatched are cancelled with it. The result lists the released locks.
- Repeated calls return `already_cancelled`, and idle children return `already_finished` with no changes. If the native interrupt fails, nothing is released.
- A cancelled child and its descendants cannot start another model request until the parent re-admits them through `task_dispatch`. A foreground handoff that is cancelled while running keeps the cancellation.
- `task_dispatch_status` reports `cancellation` per owner and a `cancelledChildren` list, including in `summary:true`. `configure.py` allows `task_dispatch_cancel` only for delegating roles (built-in agents keep `task_*` denied) and adds one line to their guidance.

## Unreleased — /tmp scratch space

- Add `configure.py --allow-tmp-scratch` / `--no-allow-tmp-scratch` (persisted as `tmp_scratch`, default off). When on, the profile adds one global rule, `external_directory /tmp/*` allow, so agents can use /tmp scratch files without a prompt. Read/edit secret denials, shell rules and agent-level rules are unchanged.

## Unreleased — monitoring fixes (quota CLI, lock files, Claude adapter entry)

- `configure.py` adds the vendored opencode-claude-auth 3.0.0 adapter to the generated `plugins` list when Anthropic is enabled. New `--claude-auth-plugin DIR` (persisted). Without it, configure detects `<release>/plugins/v2/claude-auth`, `<prefix>/vendor/claude-auth`, or a still-valid entry in the profile being replaced. It warns when none is found. `install.py` does not build or vendor the adapter; see docs/CLAUDE-SUBSCRIPTION.md.
- `bin/subscription-quota.mjs` reports the plugin's newest cached Claude snapshot with verification time, age and a `STALE` marker (older than 2 minutes) instead of `unknown [adapter_unavailable]` when one exists. Cache files hold no credentials and only owner-private regular files are read.
- Progress snapshots remove their per-call `.flock` file on release, using an inode re-check so mutual exclusion holds. Plugin start prunes old, empty, unlocked lock files left by earlier releases. Dispatch-ownership locks are unchanged.
- Documentation covers all fixes on this branch: handoff result delivery and background dispatch metadata, up-front `task_intent`, pending-permission re-evaluation on reload, the raw-command redirect guard, `--shell-policy permissive`, router `repo_identity`, the agent-registry 404 window on reload (docs/COMPATIBILITY.md), and the three items above.

## Unreleased — shell permissions and reload

- Add `configure.py --shell-policy allowlist|permissive`. The choice is persisted in `config/configure-choices.json`, and the default stays `allowlist`. `permissive` generates `shell *` allow plus a dangerous-command ask list. Builder roles are told to write files with edit/write instead of shell redirection.
- Add a raw-command shell guard. It forces a native ask for unquoted redirects to secret-looking paths, for bare redirects, and for compound-command redirect segments that match a shell ask rule the OpenCode 2.0.30 parser drops.
- Re-check pending permission asks after a config reload and reply `once` only for requests the current rules allow. Probes never create new asks.
- Add a read-only `repo_identity` tool for roles without shell.
- Write the generated profile atomically (temp file, then rename).

## Unreleased — handoff results reach the parent

- Fix lost handoff results: harness dispatch metadata (for example `routing.modelOverride: undefined`) failed OpenCode's strict JSON tool-event validation after the call was marked settled, so foreground reports never reached the parent and background calls stayed "running" until marked interrupted. Dispatch results now carry plain JSON metadata, and harness-only subagent results always include the declared `{sessionID,status,output}`.
- Foreground handoffs return the child's bounded final report (16,000 characters) with status, session, agent and generation, and retain it so `task_dispatch_collect` can re-read it. A lost foreground result is recovered only from the exact native terminal receipt. Background handoffs return the child session, agent, generation and exact collect arguments immediately.
- State the intent-first requirement in tool descriptions, schema field help and delegating-role instructions. Reject a handoff without shared intent before agent, quota or ownership work, and name the exact `task_intent` call and the `intentRevision`/`checkIds` to pass. The handoff prompt is now the last schema field.

## Unreleased — model-aware compaction advice

- Derive advisory context pressure from the actual model/variant input budget, reserving maximum output space, instead of treating every model as high pressure at 120,000 tokens.
- Bind usage to the exact completed assistant's model and retain conservative fallback advice when model selection, catalog or limits cannot be verified. Expose budget, ratio and evidence in status and use the same calculation for worker handoffs.
- Preserve native automatic compaction, checkpoint ownership, permission and financial safeguards. No inference experiments or assumed quota savings.

## Unreleased — compaction handoff wait

- Keep the requesting parent's dispatch call open through a bounded native idle wait after same-child compaction. Return the exact generation/compaction outcome so normal continuation can proceed without a separate idle handoff.
- Preserve pending/recovery state on timeout, unavailable observation, mismatched IDs or failure. No polling, automatic child execution, status-triggered inference or changes to admission safeguards.

## Unreleased — hands-on integration lead guidance

- Clarify that an existing capable builder can lead an admitted end-to-end slice through its existing paths and gates, while the root retains intent, completion and separate review dispatch.
- Require acceptance, input/output and check-prerequisite preflight before evaluation; keep router supervision light and evidence-led, without automatic idle wakes, retries or closure from test counts.
- Document authorized incremental publication and an operator-configurable Opus medium lead/Sol high milestone-reviewer trial for dual pools; it is not a default or a superiority claim, and one-pool users retain the same pattern with available models.

## Unreleased — idle Claude windows and installed telemetry

- Treat only fresh, zero-use, unlocked Claude account session windows without a reset as unstarted; preserve unknown pacing and all scoped, exhaustion and financial guards.
- Verify telemetry against the configured runtime state root in the installed collector.
- Advise rereading current affected lines before rebuilding a context-mismatched patch, within the existing instruction budget.

## Unreleased — stopped generations and root updates

- Add explicit parent-only terminal reconciliation across intent revisions, preserving exact native generation evidence without treating failure, cancellation or superseded success as current-task completion.
- Release only the matching inactive write reservation; retain denials and bounded settlement history.
- Extend cooperative progress reminders to managed root routers using native execution and visible-text timestamps, without extra requests or forced handoffs.

## Unreleased — complete bounded JSON review

- Add shell-free, hash-bound character paging for JSON that native line reads truncate.
- Preserve exact source text and existing read permissions; reject changed files and oversized sources rather than silently omitting evidence.

## Unreleased — compact integration assignments

- Add an on-demand integration template using existing intent and dispatch fields: agreed producer/consumer contract, supporting paths, one integration check and exact next-owner evidence.
- Encourage meaningful integration before intermediate freezes without changing admission, review or execution rules.

## Unreleased — native recovery and preflight guidance

- Collect narrowly recovered native provider results only with retained matching retry proof, exact recovery boundary and a later successful same-generation terminal result; preserve all earlier errors.
- Expose lane/root cumulative-review requirements before continuation while preserving admission thresholds and explicit reassessment.
- Make outcome-validation errors corrective and field-specific without echoing private evidence or weakening acceptance.

## Unreleased — receipt guidance and handoff timing

- Explain both receipt/freshness mismatch directions with indexed corrective diagnostics and tool field guidance; acceptance rules are unchanged.
- Record bounded, generation-bound completion, collection and continuation timings without automatic execution or new approval gates; unavailable history stays unknown.

## Unreleased — measured context and bounded search

- Preserve completed context usage across streaming messages and invalidate pre-compaction observations; unknown is no longer zero.
- Surface owner-bound safe-checkpoint compaction advice without status-side execution or new permission gates.
- Bound large recognized search previews, report omissions and preserve exact originals for native retrieval.


## Unreleased — scoped Git publication

- Separate frozen-commit publication from checkout-exclusive deployment.
- Require explicit publication scopes and commit identity; retain overlapping leases, hooks and native approvals.


## Unreleased — scoped verifier capabilities

- Recognize scoped edit capability, including verifier artifacts, without changing native path permissions.
- Report missing capabilities accurately for existing assignments instead of a misleading worker-identity error.


## Unreleased — truthful handoff and publication guidance

- Remove an accidental blanket “never push” instruction: authorized publication proceeds after required gates.
- Align background-result collection eligibility with the actual generation/owner/intent/model checks, with actionable structural blockers.
- Distinguish queued steering from native execution and document compact cross-conversation evidence contracts without cross-parent takeover.


## Unreleased — scoped continuations and delivery

- Retain admitted writer scopes across non-deploy continuation operation changes; require explicit scope when adding write authority instead of silently reserving the workspace.
- Explain ownership conflicts with requested and conflicting paths.
- Hide direct mutation/shell tools from harness router and coordinator contexts; native permissions remain authoritative.
- Keep publication/delivery assignments current and separate from feature acceptance, and agree on an executable producer/evaluator contract early.

## Unreleased — productive checkpoints

- Turn elapsed-time/step checkpoint reminders into progress reassessments, without forcing a handoff during useful authorized work.
- Add optional compact dispatch status with exact generation, compaction, collection and human-attempt recovery metadata.
- Permit verifier fixture/script edits under assigned `.artifacts` paths while retaining production edit and secret-file denials.
- Prefer an integrated executable journey, meaningful implementation/verification chunks, and selective context refresh over repeated bookkeeping.
- Clarify shared Git coordination through explicit existing ownership scopes; no new lock service or automatic permission bypass.

## Unreleased — native wait visibility

- Distinguish pending native questions and permissions from execution, including sessions still marked running. Keep inaccessible or malformed wait evidence unknown and preserve caller ancestry checks.
- Add explicit generation-bound collection of background completion evidence and revalidate author provenance before review; no inference, status-triggered mutation or retroactive certification of legacy work.

## Unreleased — workflow recovery and honest optimization

- Make invalid checkpoint fields actionable; clarify human-action status and Git-hook discipline.
- Expose same-child intent-rebind recovery without automatic execution or relaxed gates.
- Preserve GitHub CLI config references across isolated launcher environments.
- Use medium effort for new ordinary Claude builder assignments in the example policy.
- Separate protected compression skips from unsupported formats and explicitly report absent observed savings.

## Unreleased — bounded Claude telemetry recovery

- Share private Claude usage snapshots and in-flight lookups across processes.
- Back off after transient telemetry failures; permit bounded reuse of verified
  disabled-overage evidence without treating a failed lookup as quota exhaustion.
- Keep Claude quota telemetry fresh for 60 seconds while allowing disabled-overage
  recovery for less than 24 hours from its original successful verification;
  failed checks never extend that horizon and stale quota remains non-routing data.
- Keep authentication, financial expiry, unsafe settings and applicable exhausted
  windows blocking; preserve original evidence timestamps and expose cache state.
- Keep Codex admission independent; no automatic inference retry or paid fallback.

## Unreleased — router-directed independent review

- Let the router choose whether a bounded review is useful; avoid routine extra
  review and quota-driven busywork. Preserve the configured primary router.
- Bind managed review provenance to an admitted implementation worker and distinguish
  preferred diversity from explicitly required cross-family review.
- Document native/direct entry points and single-pool behavior honestly.

## Unreleased — routing and deployment hardening

- Add explicit executable verification with shell capability checks, retained model
  overrides and conservative write ownership; keep static reviewers read-only.
- Require routing assessments for new managed work when policy is enabled, while
  retaining existing children and native Build/Plan contracts.
- Reject policy typos and invalid reserve/scoped options; distinguish unknown weekly
  pace and match provider scopes through explicit model/family semantics.
- Preserve safe Anthropic usage-check diagnostics and coalesce concurrent reads
  without inference retries, account switching or stale admission.
- Stage private releases reproducibly with reviewed adapters and artifact hashes;
  upstream OS-backed registry locking and check configuration/dependency drift.
- Document independent Claude and Codex pools, provisional task-fit preferences,
  cross-family review, harness-prefixed roles and capability preflight. These are
  development-branch features, not a claim that the v0.1.0 tag contains them.

## Unreleased — recovery correctness

- Bind compaction outcomes to their native ID, preserve failure history, and
  expose continuation ownership and observed native activity separately.
- Persist sanitized quota-recovery notifications without retrying inference or
  relaxing admission; retain pending delivery across failures.
- Stage a version-specific native child-result boundary repair separately from
  plugins; runtime installation remains an explicit deployment step.
- Exercise real installed entry points and generated config/launchers offline,
  detect provenance drift and missing dependencies, and include integrations in
  the installer payload.

## 0.2.0 — unreleased

- Apply effective configured models on same-child continuations, preserve explicit overrides, and expose routing decisions. Quota pacing downshifts explicitly routine/normal-risk work within the same provider.
- Retain cumulative per-lane and task work accounting; require evidence-backed reassessment at idle admission without adding human permission gates.
- Add opt-in native same-session checkpoint compaction and high-context advisories, with full-intent refresh afterward.
- Reduce shared instruction sections by about 60%; prefer direct bounded delegation and batch bookkeeping.
- Add a dry-run-first historical-session linking utility with private metadata backups and canonical-session execution guidance. Marked copies cannot dispatch or start model inference through the harness.


- Default sustained dispatches to native background completion, inject cooperative 10-minute/30-step checkpoint reminders at existing model boundaries, and support focused continuation targets.
- Detect repeated continuations despite artifact churn with bounded, self-reported semantic evidence; persist optional human/device verification attempts with readiness, expiry and retained result references.

- Add compression skip/overhead/retrieval diagnostics, passive prepared-context drift monitoring, and recoverable Git diff previews that preserve every changed line and hunk.

- Specify and regression-test model-family-independent context compression; keep provider admission and token accounting separate.

- Automatically compress eligible new V2 tool results with lossless JSON tables, search prefixes and exact-repeat test logs; retain private originals for bounded native reads, preserve CodeMode values/history/permissions, and expose metadata-only preparation metrics.

- Add opt-in bounded check-log previews with exact-repeat compaction and retained originals; credit Headroom design inspiration without adding its dependency or proxy.

- Consolidate convergence guidance: distinguish verified outcomes from activity, revisit an expanding task at existing progress boundaries, and carry review findings forward to affected-code follow-ups.
- Add passive metadata-only execution timing and overlap-aware workload reports; unknown time is not attributed to provider throttling.

- Ground acceptance in normal user journeys, change verification after repeated visible misses, and report remaining acceptance before test counts.

- Preflight build/test disk capacity, expose check preparation and read-only receipt/session health tools, and preserve unknown ownership instead of assuming liveness.
- Distinguish unmeasured outcome counters from zero and fresh/reused/unrun evidence; guide selective phase handoffs and cheap pre-freeze checks.

- Add opt-in private check receipts and release-freeze guidance to preserve failure diagnostics and reduce validation churn.
- Prioritize a concrete end-to-end acceptance journey when assigning supporting infrastructure.

- Persist scoped dispatch-denial receipts and suppress unchanged retries; declared recovery remains subject to native permission and provider checks.

- Distinguish working/dependency waits/user action in checkpoint reporting and batch journal maintenance around meaningful changes.

- Coalesce meaningful worker checkpoints into occasional UI-only OpenChamber notices; no extra inference or model-context injection. Includes an opt-in 2.0.3 UI patch; native mobile clients need a matching rebuild.

- Persist sanitized worker progress with an opt-in OpenChamber 2.0.3 reconnect adapter.
- Compact acknowledged same-child continuations; preserve full intent for new/revised/refreshed assignments.
- Guard repeated deterministic patch failures and clarify path/context recovery.
- Require explicit journey/evidence/owner planning before broad parallel implementation.

- Concise progress-update guidance and observed reasoning/responding phases on foreground worker cards.

- Foreground worker activity on parent OpenChamber tool cards without extra model calls.
- Idempotent completion telemetry ledger and deduplicated historical usage reporting.

- Provider-neutral offline subscription-pool planning with shared allowance groups, per-window pacing, capability tiers, freshness checks, and parallel slot accounting.
- Documented adapter boundaries and remaining runtime reservation/dispatch work; live profile remains Codex-only.
- Credit Spotify’s blog and Shunt project for large-file context-control inspiration.

## 0.1.0 — experimental source release

- Portable extraction of subscription checks, quota telemetry/pacing, model status, bounded reads, task intent/ownership, and outcome recording.
- Read-only root-workload metrics with explicit uncertainty about blocked time and completion evidence.
- Isolated profile generation with discovered model mappings and approval-based public defaults.
- Offline versioned install/update, checksum inventory, and code rollback.
- Pinned OpenCode 2.0.18 required-plugin compatibility patch and upstream license.
- Fixture-based tests and macOS/Linux CI configuration; no bundled credentials, databases, provider inference, or runtime binaries.

Known gaps: a fresh public-runtime integration run, prebuilt compatible binaries, automated runtime builds, signed releases, and OpenChamber installation/pairing automation are not included.


### October 23 activation validation

- Pin the actual 2.0.30 runtime source separately from the older managed layout.
- Capture child-result boundaries before prompt admission, covering children that
  finish before their observer starts; preserve exact-generation restart delivery.
- Validate the real Intel build, workspace checks, 38 native integration tests and
  compiled plugin startup. Document the approved private activation and rollback.
