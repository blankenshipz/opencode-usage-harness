# Completion evidence after operator maintenance

A worker can finish useful work after an approved maintenance pause while its
original background-dispatch receipt remains unavailable. The receipt reader
correctly rejects an aborted assistant, interrupted idle and later user message
as an uninterrupted completion chain. Idle status, preserved commits and passing
tests alone do not repair that binding. Do not rerun implementation to manufacture
a receipt, clear the failure flag or mark the worker completed without evidence.

Maintenance operators should preserve the exact current assignment and completion
binding before interrupting a worker, together with interruption acknowledgements
and stable continuation IDs. Prefer a normal same-worker harness continuation
with a new admission binding when that is supported; do not replay an uncertain
control or invent continuation authority.

For already completed work after an explicitly authorized maintenance continuation,
a narrowly audited **administrative maintenance reassociation** is possible:

1. Verify the exact root, parent, child, task, work key, generation, current intent,
   role and model. Require no admission in flight, prior completion receipt,
   active child/descendant, pending input or current compaction.
2. Verify the unique original prompt by marker and full hash. Follow native
   evidence through the exact aborted assistant, interrupted idle and exact
   maintenance continuation ID/hash, without another user prompt, compaction or
   identity switch. Match the independent operator pause/resume receipts.
3. Pin the resumed final assistant and successful idle IDs/sequences. Require
   the unchanged strict completion reader to validate the maintenance prompt
   through that final answer. Missing evidence requires investigation, not repair.
4. Under the existing registry lock, compare the original binding and assignment
   again. Back up state; retain the full original binding, original prompt and
   interruption IDs, continuation ID/hash and operator evidence in a recovery
   audit. Rebind only the completion boundary to the actual maintenance prompt.
   The ownership admission generation can stay unchanged.
5. Collect through the ordinary parent tool. If an operator also records
   collection, reproduce every collection guard and store only the native
   reader's receipt. Recheck the native boundary immediately before saving and
   revalidate afterward. Preserve ownership, scopes, models, permissions,
   financial settings and native messages. Never restore delivered-operation
   ledgers during rollback.

This receipt proves the **maintenance continuation → final answer → successful
idle** leg. The original bridge is administrative evidence, not an uninterrupted
native chain. Registry locking does not make native execution and registry state
atomic. An identical completed repair should be inspected and revalidated rather
than blindly reapplied; changed evidence must fail closed.

This is an operator procedure, not a model-callable grant writer or a new review
waiver. The independent review remains outstanding until it actually runs.

## Restart-safe deploy (`harness-manage deploy`)

`harness-manage deploy <release>` switches to an already staged release under
`<prefix>/releases/` only when nothing is running:

```
harness-manage deploy 0.4.0 --project /path/a --project /path/b --wait 1800 --restart
harness-manage deploy 0.4.0 --dry-run --restart     # verify, print the plan, change nothing
```

0. Preflight, shared by `--dry-run` and a real deploy (since 0.4.1): the project
   check, strict manifest verification of the release (including a vendored
   adapter, see [CLAUDE-SUBSCRIPTION.md](CLAUDE-SUBSCRIPTION.md#installing-the-artifact-and-generating-the-plugin-entry)),
   and verification of the `current` and `previous` releases. If the dry run
   passes, the real deploy cannot fail verification later. `--skip-validate`
   skips this step, and the dry run says so.
   Since 0.4.4 the preflight also checks the gateway's private paths, and since
   0.4.5 it mirrors the gateway's own check. Only when the gateway is configured
   (the gateway directory exists or `--gateway-dir` is given); with no gateway
   nothing is checked, so a shared `<root>` such as `~/.local/share` at 0755 is
   fine. When it is configured:
   - `<root>`, the gateway's parent, `<root>/gateway`, `<root>/gateway/issuer`
     and `<root>/gateway/secrets` (`--root`/`--gateway-dir` move them) must be
     directories owned by you with no group or other bits (0700); the gateway
     directories must not be symlinks. A missing `issuer` or `secrets` is an error.
     The 0700 rule for `<root>` comes from the local `start-gateway.sh`.
   - `<root>/gateway/managed` (the managed-control capability) and the bridge
     `state_dir` (from `workrelay-bridge.json`, default `<root>/workrelay-state`)
     must be 0700 too, when they exist. At 0755 the gateway reports "Managed
     control unavailable or denied" (the Dec 2 restore reset them as well).
     Since 0.4.7 only an absolute `state_dir` is used (a relative one falls back
     to `<root>/workrelay-state`), and the capability file named by
     `managed_supervisor_file` in the bridge config, when present, must be a
     regular file owned by you with no group/other bits (fix: `chmod 600`).
   - `<root>/gateway/mcp.json` must be a regular file owned by you with no group
     or other bits (fix: `chmod 600`).
   - Ancestors of those paths (as written and resolved) need only be owned by you
     or root and not group/other-writable (`chmod go-w`); a symlinked ancestor
     must be owned by root. This is the gateway's own rule, not 0700. Since
     0.4.7 `<root>` and the gateway's parent are walked as ancestors too, so a
     symlinked `<root>` not owned by root is refused, as the gateway does.
   The Dec 2 box restore reset these to 0755 and the gateway stayed down for days.
   A problem exits 7, names each path and prints the fix. The check only uses
   `stat`/`lstat`: it never changes a mode and never opens a file under these
   paths (the bridge `state_dir` is read from `workrelay-bridge.json` beforehand).

1. Idle check: no pending permission asks (`opencode api GET /api/permission/request`
   per project, JSON parsed; since 0.4.5 only after `opencode service status`
   reports the service running, because `opencode api` starts a stopped service.
   A stopped service counts as having no pending asks. Since 0.4.7 the status is
   three-state: exit 0 with `stopped` is stopped, exit 0 with the service URL is
   running, and anything else (exit 127 when `opencode` is not on the clean `PATH`,
   124 timeout, 125 `cd` failed, other output) fails closed: deploy refuses with
   exit 3, "idle state unknown ... could not determine opencode service status",
   before switching or restarting. The same applies when pending asks or the
   session database cannot be read; since 0.4.8 that includes any SQLite or OS error
   from the database (locked, corrupt, missing table, permission), reported as
   "could not read the opencode session database (...)") and no busy sessions (read-only `session_v2` query on
   `<root>/xdg/data/opencode/opencode.db`). When busy it exits 3 and names what
   is busy; `--wait SECONDS` polls every 15 s first. `--force` skips the refusal.
   The check is repeated inside the prefix lock right before the switch and
   right before `--restart`; busy at either point exits 3 with the switch undone.
2. Backs up `state/config/opencode.json`, `configure-choices.json`,
   `workrelay-bridge.json` and `gateway/mcp.json` to `<root>/backups/deploy-<stamp>/`
   (mode 700) with the old `current`/`previous` names.
3. Points `current` at the release and `previous` at the old `current`, then
   rewrites `guard_entry` in `workrelay-bridge.json` atomically (mode kept).
4. Regenerates the native permission config with the new release's
   `configure.py --models <models> --state-dir <state> --replace` (`--models`
   default `<prefix>/../models.json`, `--state-dir` default `<prefix>/../state`).
   A failure restores the links and config from the backup (exit 5).
5. With `--workrelay-dir DIR --workrelay-ref REF`: `git -C DIR fetch origin` and
   `git -C DIR merge --ff-only REF`. Unrelated uncommitted files are kept; if they
   conflict or it is not a fast-forward, only this step is aborted with a message.
   Nothing is ever stashed or discarded.
6. With `--restart`: stops the gateway (`gateway/gateway.pid`), runs
   `opencode service stop` and `start`, and runs `gateway/start-gateway.sh`.
   Since 0.4.5 each runs under a clean environment: `env -i` with only `HOME`,
   `USER`, `LOGNAME`, `LANG`, `TERM` and a fixed `PATH` (plus the directory of
   the `opencode` binary), then `<root>/env.sh` sourced by `bash --noprofile
   --norc`, cwd `<root>`. The service never inherits the caller's environment or
   working directory (an auto-started service with a polluted environment and
   cwd `$HOME` made headerless native requests time out). `opencode api` calls
   made by deploy use the same clean environment.
   If that fails, `current` is rolled back to the old release (exit 5).
7. Warms each project's plugins and verifies the release path is loaded. Since
   0.4.3 it first waits for the restarted service: `GET /api/plugin` is retried
   every 2 s, for up to 60 s in total across all projects, until it returns
   parseable JSON. One more call then reports the loaded plugins, and it keeps
   polling until the release path appears: within the shared 60 s, and for at
   least 10 s per project once that project's `/api/plugin` has answered (so a
   service that comes up late in the window still gives later projects time to
   report). Exit 4 only when a project still does not load it after the wait.
   Each call has its own 30 s timeout, so the worst case is somewhat longer than
   60 s, but always bounded. (The 0.4.1 deploy exited 4
   because both calls ran before the service was up; a minute later all projects
   had loaded the release.)
   Since 0.4.5 the `/api/plugin` response is parsed as JSON and every
   `releases/<name>/plugins` path is counted by exact release name: a project
   that also loads plugins from any other release is a mixed load and counts as
   not loaded (exit 4, "mixed load" on stderr). Without `--restart`, deploy first
   runs `opencode service status`; if the service is not running the warm check
   is skipped (it would start the service) and deploy exits 4 with a hint to use
   `--restart`.
8. Resume hook, only after `--restart` (since 0.4.7; without `--restart` nothing
   was interrupted and it is skipped): by default `python3 -m workrelay.cli --config <bridge>
   resume-interrupted --owner <owner> --restart-id deploy-<stamp>-<release>
   --all-interrupted` (owner: `--resume-owner` or `authorized_owner` in the bridge
   config; `PYTHONPATH=<workrelay>/src`; needs workrelay 0.6.0). It runs only if its
   `--help` succeeds.
   `--resume-command` or `$HARNESS_DEPLOY_RESUME_COMMAND` override it; `""` disables.
   It runs after step 7, so on a successful warm check the service has answered
   `/api/plugin` before the hook starts. It also runs when step 7 ends in exit 4.
   Since 0.4.7 a failure is no longer swallowed: deploy prints the meaning on
   stderr and exits 6 ("deployed, resume hook failed"; the switch and restart stay
   in place). workrelay exit codes: 2 error before any root ran, 3 scope denied
   (`SCOPE_DENIED`: the guarded transport refused the resume scope), 4 service
   unavailable (`SERVICE_UNAVAILABLE`), 5 partial (some roots not resumed). A
   `--help` failure (workrelay missing or older than 0.6.0) also exits 6. Only the
   per-status row counts are printed, never session IDs. Re-run the printed
   command by hand with the same `--restart-id` (idempotent per root).
   Correction: the 0.4.1/0.4.3 hook exit 2 was not "service not up yet". Workrelay
   before 0.6.0 refused the child-list request (`GET /api/session?parentID=...`)
   in its guarded transport as soon as one owned root existed (Fable dec6 M1);
   workrelay 0.6.0 allows the scoped resume requests.

`<root>` defaults to the parent of the prefix; commands run with `<root>/env.sh`
sourced and their output is never printed. Projects come from `--project` or
`$HARNESS_DEPLOY_PROJECTS` (colon separated), else from `full_auto_projects` in
`<state>/config/configure-choices.json`; with none found it refuses unless `--force`.
With `--force` and no projects the warm check verifies nothing and says so on stderr.

Exit codes: 0 deployed and loaded in every project; 1 error (bad release,
verification); 3 busy, idle state unknown (since 0.4.7) or no projects; 4 a
project does not load the release after the warm check (not rolled back; takes
precedence over 6); 5 configure or restart failed (switch restored); 6 deployed
and loaded, but the post-restart resume hook failed or was unavailable (since
0.4.7; nothing reverted, re-run the printed hook command); 7 gateway
directory permissions (preflight: `<root>`, `<root>/gateway` and its private
subdirectories, the bridge state directory or an ancestor have the wrong owner or
mode; nothing changed, apply the printed `chmod`).

0.4.7 in short: restarts (`--restart`, and the `opencode api` calls deploy makes)
run under a clean environment (step 6); deploy exit 6 means the resume hook
failed after a successful deploy (step 8); deploy exit 7 means gateway directory
permissions (step 0).

### Live rollback

The service loads plugins (native config) and the bridge `guard_entry` by
resolved release path, so swapping `current`/`previous` alone does not change
what runs. The supported live rollback is:

```
harness-manage deploy <previous-release> --dry-run --restart
harness-manage deploy <previous-release> --wait 1800 --restart
```

Since 0.4.4 `harness-manage rollback [--dry-run] [--restart] [deploy options]`
does exactly that: it reads `previous`, prints `rollback: <current> -> <previous>`
and runs `deploy <previous>` with the same options (preflight, idle check,
backup, `current`/`previous` swap, `guard_entry`, `configure.py` from the
previous release, `--restart`, warm check, resume hook). Its exit code is the
deploy's. Without `--restart` it switches the config and prints restart
guidance, because a service started before the rollback can still run the old
release until restarted (the bridge and gateway pick up `guard_entry` only on
restart). Exit 4 means the switch happened but not every project loads the
previous release; nothing is reverted. Only when there is no bridge config, generated native
config or gateway under `<root>` (a bare install) does it swap the pointers
alone. Before 0.4.4 `rollback` only swapped the pointers, so `status` reported
the old release while the service kept loading the new one (Fable review H3).

**`rollback` behaves as the *current* release's version.** The `harness-manage`
wrapper runs `current/install.py`, so after rolling back to a release older than
0.4.4, `harness-manage rollback` is that release's pointer-only code: it would
print "rolled back" and `status` would agree, while the config and `guard_entry`
still name the other release. When `current` is older than 0.4.4, never use
`rollback` to go forward; use `harness-manage deploy <release> --restart`.

## Commit attribution

`harness-manage install-commit-hook <repo>` installs a `prepare-commit-msg` hook
(source: `scripts/git-hooks/prepare-commit-msg`) that appends `Agent:`,
`Harness-Role:` and `Workrelay-Session:` trailers from `HARNESS_AGENT`,
`HARNESS_ROLE` and `WORKRELAY_SESSION_ID`. Unset variables are skipped, existing
trailers are not duplicated, and author and committer are never changed. An
existing different hook is kept as `prepare-commit-msg.harness-chained` and run
first. `plugins/v2/agent-attribution.mjs` sets those variables for harness shells
(OpenCode `shell` `create.before` hook); values already in the environment win.
