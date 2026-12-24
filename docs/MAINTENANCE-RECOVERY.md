# Deploy, rollback and maintenance recovery

This page covers a live OpenCode service. For a toolkit-only install, see
[Update, deploy and roll back](../README.md#update-deploy-and-roll-back) in the README.

## Quick start

```sh
# 1. Stage the reviewed source. Nothing live changes.
harness-manage stage --source <path>/new-release

# 2. Check the staged files against their manifest.
python3 <path>/new-release/install.py verify <release>

# 3. Preview. This runs the preflight, prints the plan and changes nothing.
harness-manage deploy <release> --project <path>/<project> --restart --dry-run

# 4. Deploy when idle, waiting up to 30 minutes.
harness-manage deploy <release> --project <path>/<project> --restart --wait 1800

# Go back to the previous release, through the same steps.
harness-manage rollback --project <path>/<project> --restart --wait 1800
```

With a custom prefix, pass `--prefix <prefix>` to `install.py` before the command. When a provider
adapter is vendored in the release, add `--vendor-claude-auth <path>/built-adapter` to `stage`.

### Where deploy looks

`deploy` and live `rollback` ignore `HARNESS_STATE_DIR` and `HARNESS_OPENCODE_DB`. By default they use a deployment
root, `<root>`, which is the parent of the prefix (`~/.local/share` for the default prefix):

| Default path | Option |
|---|---|
| `<prefix>/../models.json` | `--models FILE` |
| `<prefix>/../state` | `--state-dir DIR` |
| `<root>/xdg/data/opencode/opencode.db` | `--opencode-db FILE` |
| `<root>/env.sh`, sourced for `opencode` commands | `--env-file FILE` |

A profile made by following [SETUP.md](SETUP.md) has its state in `~/.local/state/opencode-usage-harness`, so
pass the first three options, for `rollback` too. Without them the preflight refuses with exit 7 when it finds no
`models.json`. The `scripts/*-live.sh` wrappers do not accept these options and need the default layout.

**What proves that a release is the reviewed one.** The installer has no `attest` command. It offers
these checks instead:

| Check | What it shows |
|---|---|
| `install.py verify <release>` | The installed files match the release manifest. It also prints the recorded `source_commit`, or `unrecorded`. |
| Guard pin check (deploy preflight and warm check) | The guard files match the hashes pinned in `workrelay-bridge.json`. These are the pins that workrelay's own attestor checks before each managed session. A reviewed change needs `--repin-guard`. |
| Warm check (after the switch) | Every project loaded the release and has exactly one active `subscription.guard`. |

None of these is a publisher signature. Get the source from a trusted place and verify its checksums.

## Restart-safe deploy (`harness-manage deploy`)

`harness-manage deploy <release>` switches to an already staged release under
`<prefix>/releases/` only when nothing is running:

```sh
harness-manage deploy <release> --project <path>/<project> --project <path>/<project-2> --wait 1800 --restart
harness-manage deploy <release> --dry-run --restart     # verify, print the plan, change nothing
```

0. Preflight, shared by `--dry-run` and a real deploy (since 0.4.1): the project
   check, strict manifest verification of the release (including a vendored
   adapter, see [CLAUDE-SUBSCRIPTION.md](CLAUDE-SUBSCRIPTION.md#installing-the-artifact-and-generating-the-plugin-entry)),
   and verification of the `current` and `previous` releases. If the dry run
   passes, the real deploy cannot fail verification later. `--skip-validate`
   skips only this manifest verification, not the checks below, and the dry run
   says so. A dry run does not check whether the service is idle.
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
     control unavailable or denied".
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
   Restoring a machine from a backup can reset these to 0755, and the gateway then stays down.
   A problem exits 7, names each path and prints the fix. The check only uses
   `stat`/`lstat`: it never changes a mode and never opens a file under these
   paths (the bridge `state_dir` is read from `workrelay-bridge.json` beforehand).
   0.4.14: `--fix-permissions` runs [`repair-permissions`](#after-a-machine-restore)
   before this check (with `--dry-run` it only prints the changes).

   0.4.14: the preflight also compares the guard hashes pinned in
   `workrelay-bridge.json` with the release's files. Workrelay's attestor refuses
   every managed session when one differs. The pins are
   `guard_file_hashes.{entry,implementation,financial}` and
   `provider_guard_file_hashes.anthropic.{subscription,financial_policy,quota_cache,paths,auth_entry}`;
   only sets present in the bridge are checked. On a mismatch deploy (and
   `--dry-run`) exits 7 and names the pins. If the change is expected, because the
   release was reviewed, pass `--repin-guard`: the new hashes are written in the same
   atomic replace as `guard_entry`, and a failed deploy restores the old ones. It is
   never automatic, because the pins exist to detect tampering. A missing release file
   or one not owned by you is refused even with `--repin-guard`.

   Since 0.4.17 the preflight also runs the target release's `configure.py --check` with
   the arguments of step 4. It validates `models.json`, the installed routing policy,
   `configure-choices.json` and the persisted Claude auth plugin, and writes nothing. If it
   fails, deploy, `rollback` and `--dry-run` exit 7 with its message and nothing is
   changed; before, the switch was made and then restored (exit 5). An older
   release whose `configure.py` has no `--check` is not checked, and the output says so.
   To run it by hand: `python3 -B <prefix>/releases/<release>/configure.py --models <models>
   --state-dir <state> --replace --check` (exit 0 valid, 2 not).
   `--skip-configure-check` (`deploy` and `rollback`) skips this check, for when it refuses
   a configuration you know the release accepts. If `configure.py` then fails in step 4, the
   switch is restored (exit 5). `--dry-run --skip-validate` does not run the check either,
   because the release's `configure.py` has not been verified; the output says so. A real
   `--skip-validate` deploy still runs it, so a passing dry run of this kind does not rule
   out exit 7 from the real deploy.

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
2. Backs up `<state>/config/opencode.json`, `configure-choices.json`,
   `routing-policy.json`, `workrelay-bridge.json` and `gateway/mcp.json` to a new
   `<root>/backups/deploy-<stamp>/` (directory 0700, files 0600; a new `backups/`
   is created 0700, an existing one is not re-moded) with the old
   `current`/`previous` names, `config-files.json` (which files existed, and their
   modes) and `workrelay-head.txt` (the HEAD of `--workrelay-dir`, else of
   `<root>/workrelay` when it is a git checkout). 0.4.12: a marker file
   `.harness-deploy-backup` (written last) marks the backup as made by this tool;
   `--keep-backups N` (default 20, `0` keeps all) prunes the oldest *marked*
   backups only. Older backups without the marker (hand-made, or made before this
   change) are never pruned. A backup that cannot be read or deleted is named in a
   warning (`could not check old backup ...` or `could not prune old backup ...`)
   and the deploy continues; fix its permissions or delete it by hand. The marker is
   deleted last, so a partly deleted backup is tried and reported again on every
   deploy until that is fixed.
   Before this step (and in `--dry-run`) deploy refuses with exit 7 when
   `workrelay-bridge.json` is not a JSON object, or when `--workrelay-dir` is not
   a git checkout with a readable HEAD; nothing is changed. It also exits 7 when
   the service is running and a tier in `models.json` names a provider, model or
   variant that `/api/model` does not list (0.4.14). That check is a warning only when the
   service is stopped or the catalog cannot be read, in a `rollback`, or with
   `--allow-missing-models` (see
   [Rollback when the running service lacks models](#rollback-when-the-running-service-lacks-models)).
   A bridge `model` that is not
   one of the four tier references is also a warning.
3. Points `previous` at the old `current`, then `current` at the release (in
   that order, so an interruption between the two leaves `current` on the old
   release), then rewrites `guard_entry` in `workrelay-bridge.json` atomically
   (mode kept). 0.4.12: from here until the restart is done, any exception,
   Ctrl-C, SIGTERM or SIGHUP restores the links, the config files and the
   workrelay HEAD before the error propagates (`harness-manage` exits 128+signal,
   130 for Ctrl-C). A SIGTERM or SIGHUP that was already ignored when `deploy` or
   `rollback` started, such as SIGHUP under `nohup`, stays ignored: a hangup then
   does not interrupt it. A restore writes each file through a temp file and
   `os.replace` with its recorded mode, and removes a config file that the failed
   deploy created. 0.4.13: a second SIGTERM, SIGHUP or Ctrl-C while the restore
   runs is ignored, so the restore is never left half done; if the restore itself
   fails (an `OSError`, say) deploy prints "restore FAILED" with the backup
   directory and exits 9 instead of a traceback (an interrupting signal keeps its
   128+signal exit).
4. Regenerates the native permission config with the new release's
   `configure.py --models <models> --state-dir <state> --replace` (`--models`
   default `<prefix>/../models.json`, `--state-dir` default `<prefix>/../state`).
   A failure restores the links and config from the backup (exit 5); the preflight's
   `--check` finds invalid input before the switch.
5. With `--workrelay-dir DIR --workrelay-ref REF`: `git -C DIR fetch origin` and
   `git -C DIR merge --ff-only REF`. Unrelated uncommitted files are kept; nothing
   is ever stashed or discarded. 0.4.12: afterwards HEAD must equal REF (a
   "downgrade" `merge --ff-only` prints "Already up to date", exits 0 and leaves
   HEAD where it was). A failed fetch or merge, or a HEAD that is not REF, fails the
   deploy *before any restart*: the switch is restored and deploy exits 5
   (previously only this step was aborted and deploy still exited 0).
6. With `--restart`: stops the gateway (`gateway/gateway.pid`; since 0.4.12 only
   when `/proc/<pid>/cmdline` shows the gateway, an `mcp.mjs` argument or a path
   inside the gateway directory, so a stale pid naming another process is never
   signalled; without `/proc` nothing is signalled), waits up to 10 s for it to exit, runs
   `opencode service stop` and `start`, and runs `gateway/start-gateway.sh`.
   Since 0.4.5 each runs under a clean environment: `env -i` with only `HOME`,
   `USER`, `LOGNAME`, `LANG`, `TERM` and a fixed `PATH` (plus the directory of
   the `opencode` binary), then `<root>/env.sh` sourced by `bash --noprofile
   --norc`, cwd `<root>`. The service never inherits the caller's environment or
   working directory (an auto-started service with a polluted environment and
   cwd `$HOME` made headerless native requests time out). `opencode api` calls
   made by deploy use the same clean environment.
   Two warnings mean that the old gateway may still be running: `gateway pid N is
   still running 10 s after SIGTERM` (it ignored the signal) and `could not stop the
   gateway named in ...` (no permission to signal it). Neither stops the deploy or
   changes its exit code, and the gateway is never killed with SIGKILL. The new one may
   not start, or the old one may still be answering: check the pid as in step 3 of
   [After a machine restore](#after-a-machine-restore), and stop the old process by hand.
   If that fails, `current` and the config are rolled back to the old release.
   0.4.12: deploy then restarts the service and the gateway on the restored
   release (and puts the workrelay checkout back at the recorded HEAD if step 5
   moved it) and exits 5; if that restart also fails it exits 8 and says the
   release is DOWN. Before, a failed restart left the gateway stopped and the
   service possibly down, with only "services may need a manual restart".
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
   0.4.14: the warm check also fails with exit 4 ("guard check failed") when a
   project does not have exactly one `subscription.guard` plugin with `state.status`
   `active` (polled within the same time limits), or when the pins in the bridge on
   disk do not match the release. The switch is not rolled back.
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
   in its guarded transport as soon as one owned root existed;
   workrelay 0.6.0 allows the scoped resume requests.

`<root>` defaults to the parent of the prefix; commands run with `<root>/env.sh`
sourced and their output is never printed, except the last line of a failed
`configure.py --check`. Projects come from `--project` or
`$HARNESS_DEPLOY_PROJECTS` (colon separated), else from `full_auto_projects` in
`<state>/config/configure-choices.json`; with none found it refuses unless `--force`.
With `--force` and no projects the warm check verifies nothing and says so on stderr.

Exit codes: 0 deployed and loaded in every project; 1 error (bad release,
verification); 3 busy, idle state unknown (since 0.4.7) or no projects; 4 a
project does not load the release after the warm check, or the guard check failed
(not rolled back; takes precedence over 6); 5 configure, workrelay update or restart failed (switch
restored; after a restart failure the restored release was restarted); 6 deployed
and loaded, but the post-restart resume hook failed or was unavailable (since
0.4.7; nothing reverted, re-run the printed hook command); 7 the preflight refused, and no release, link or config was changed: gateway
permissions (`<root>`, `<root>/gateway` and its private subdirectories, the bridge
state directory or an ancestor have the wrong owner or mode; apply the printed
`chmod`), a guard pin mismatch without `--repin-guard`, a configured model missing
from the running service, an unreadable bridge config or `--workrelay-dir` HEAD, a
rollback with `--workrelay-dir` but no recorded workrelay HEAD, or (since 0.4.17) a
failed `configure.py --check`;
8 (0.4.12) a restart failed, the switch was
restored, and restarting the restored release failed too: the OpenCode service
and/or gateway are down, restart by hand (`harness-manage deploy <old> --restart`);
9 (0.4.13) restoring the pre-deploy switch, config or workrelay HEAD itself failed:
put back the files from the printed backup directory and the release named in
its `harness-current.txt` by hand (0.4.14: when the restart had begun, the
message also says that the service or gateway may be stopped; restart after
putting the files back);
128+n deploy was interrupted by signal n (switch restored).

In short: restarts (`--restart`, and the `opencode api` calls deploy makes)
run under a clean environment (step 6); deploy exit 6 means the resume hook
failed after a successful deploy (step 8); deploy exit 7 means that the preflight
refused (steps 0 and 2), and the message names the cause.

**Prefix lock (since 0.4.17).** `install`, `update`, `stage`, `activate`, `deploy` and
`rollback` take `<prefix>/.install.lock`. When another `harness-manage` holds it, the
command prints that process's PID and command, waits up to 300 seconds and then exits 1
without changing a release, link or config. `HARNESS_INSTALL_LOCK_WAIT=SECONDS` changes
the limit (`0` fails at once); the `scripts/*-live.sh` wrappers run in a clean
environment and use the default. "pid unknown" means the holder is an older installer, or
is just taking or releasing the lock. The holder line is cleared on release; one left by a
crash is harmless. Do not delete the file: the kernel releases the lock when its holder
exits.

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
the old release while the service kept loading the new one.

**`rollback` behaves as the *current* release's version.** The `harness-manage`
wrapper runs `current/install.py`, so after rolling back to a release older than
0.4.4, `harness-manage rollback` is that release's pointer-only code: it would
print "rolled back" and `status` would agree, while the config and `guard_entry`
still name the other release. When `current` is older than 0.4.4, never use
`rollback` to go forward; use `harness-manage deploy <release> --restart`.

**Workrelay in a rollback (0.4.12).** With `--workrelay-dir DIR`, rollback
puts that checkout back at the exact HEAD recorded in the backup of the deploy
being rolled back (the newest marked backup whose marker says `from` =
`previous`, `to` = `current`, same `DIR`), with `git checkout --detach <sha>`
(never reset, stash or `--force`; a conflict with uncommitted changes fails the
rollback before any restart and restores the switch). `--workrelay-ref SHA`
overrides the recorded HEAD. With `--workrelay-dir` but no recorded HEAD and no
`--workrelay-ref`, rollback refuses (exit 7); it also refuses when a backup it
cannot read may be newer than the one that records the HEAD. Without `--workrelay-dir`, workrelay
is not touched, and since 0.4.13 rollback (and `rollback-live.sh`) prints a warning
on stderr that workrelay was not rolled back. So a rollback restores the exact pre-deploy harness + workrelay
pair, instead of the old harness with the new workrelay.

**Guard pins in a rollback (0.4.14).** Rollback runs the same pin check against
the previous release. When a pinned guard file changed between the two releases, it
exits 7 until you pass `--repin-guard`.

### Rollback when the running service lacks models

The running release can be the broken one: when its provider fails to load, `/api/model`
no longer lists the tiers in `models.json`. A normal `deploy` refuses that with exit 7.
Since 0.4.15, `rollback` (and `rollback-live.sh`) only warns and continues, and
`recover-live.sh` passes `--allow-missing-models` to its same-release deploy. Use that
flag by hand only to deploy a release that fixes the catalog.

The 0.4.14 installer has no such flag, and `rollback-live.sh` runs the installer of the
`current` release. If it exits 7 because of missing models, stop the service, then roll
back:

1. Check that no session is working. A stopped service has no pending asks to report,
   and stopping it cuts off running sessions.
2. Stop the service in the deployment's environment:
   `(. <root>/env.sh && opencode service stop)`. With the service stopped the model
   check is only a warning.
3. `scripts/rollback-live.sh --prefix <prefix> <project>...`. It restarts the service
   and the gateway on the previous release.
4. Check `opencode api GET /api/model` for the configured tiers.

The same applies to `recover-live.sh` when it says that the installer has no
`--allow-missing-models`.

### After a machine restore

A restore can reset the gateway's private directories to 0755 and leave the service
and gateway stopped. From the source checkout:

1. `scripts/recover-live.sh --prefix <prefix> --dry-run <project>...` prints the
   permission changes and the restart plan and changes nothing.
2. `scripts/recover-live.sh --prefix <prefix> <project>...` verifies the `current`
   release, runs `install.py repair-permissions`, then deploys the same release with
   `--restart --resume-command ''`. That includes the pin check, the idle check, a
   backup and the warm check.
3. Check that the gateway really runs: the pid in `<root>/gateway/gateway.pid` must
   be the gateway (`tr '\0' ' ' < /proc/<pid>/cmdline`). The start script is local
   and not part of a release; one that only tests `kill -0` accepts a reused pid and
   starts nothing. If the pid names another process, remove `gateway.pid` and repeat
   step 2.

If it stops:

- **Exit 7, permissions:** the remaining paths are ones the repair must not change
  (missing, a symlink, another owner, a writable ancestor, or no owner access). Fix
  them by hand.
- **Exit 7, guard pins:** the restored release and `workrelay-bridge.json` do not
  belong together. Find out why first. Only if the release is the reviewed one, run
  `scripts/deploy-live.sh --repin-guard` with the current release.
- **Exit 7, models:** only with an installer of 0.4.14. See
  [Rollback when the running service lacks models](#rollback-when-the-running-service-lacks-models).
- **Exit 3, busy:** sessions cut off by the restore can look busy for up to 6 hours.
  Use `--wait SECONDS`, or `--force` once you know that nothing is running.

`install.py --prefix <prefix> repair-permissions [--dry-run] [--root DIR] [--bridge FILE]
[--gateway-dir DIR]` removes group and other bits from the directories listed in step 0
of the deploy preflight, `gateway/mcp.json` and the managed capability file. It changes
only paths you own and never goes through a symlink (except a root-owned ancestor). It
never adds a bit, changes an owner or touches an ancestor, and it prints each change. A
path without owner access (0040, 0070) therefore becomes 0000 and is still reported, with
the `chmod` that fixes it. It
does nothing when no gateway is configured. It exits 0 when the gateway would accept the
result and 7 when something remains.

### Live scripts (0.4.12)

`scripts/deploy-live.sh` and `scripts/rollback-live.sh` (in the source checkout,
not in a release) run the installer from an empty environment (`env -i` with
`HOME`, `USER`, `LOGNAME`, `LANG` and a fixed `PATH`; nothing from the calling
shell, such as a sourced `env.sh` or `HARNESS_STATE_DIR`), with `--restart` (omit
with `--no-restart`), `--resume-command ''` (resume hook disabled) and one
`--project` per argument. Both print each command before running it and accept
`--dry-run`, which verifies and prints the plan only:

```
scripts/deploy-live.sh --prefix <prefix> --dry-run <release> <project>...
scripts/deploy-live.sh --prefix <prefix> [--wait 1800] [--workrelay-dir <dir> --workrelay-ref <ref>] <release> <project>...
scripts/rollback-live.sh --prefix <prefix> --dry-run [--workrelay-dir <dir>] <project>...
scripts/rollback-live.sh --prefix <prefix> [--workrelay-dir <dir> [--workrelay-ref <sha>]] <project>...
```

0.4.14: both accept `--repin-guard` and `--fix-permissions` and pass them to the
installer. An installer older than these options rejects them with exit 2, before
changing anything. `scripts/recover-live.sh` is described in
[After a machine restore](#after-a-machine-restore).

`deploy-live.sh` runs `releases/<release>/install.py` by path after
`install.py verify <release>`. `rollback-live.sh` does not use `harness-manage`
(that runs `current/install.py`, possibly an old release). Since 0.4.13 it runs
the installer of the `current` release when that installer has `verify` and passes
it, so a newer release that is staged but was never deployed cannot drive an
emergency rollback. Only when current's installer has no `verify` command (older
than 0.4.12) does it fall back to the newest release (version sort) whose own
`install.py verify` exists and passes; a current installer that has `verify` but
fails it is refused (exit 2). `--installer PATH` overrides the choice. It prints
the installer and why it was chosen (`current release X`, `newest verified release
Y; current release X has no verify command`, or `given with --installer`).
Exit codes are the installer's.

`install.py verify <release>` (0.4.12) validates a staged release against its
manifest and prints the manifest's `source_commit`. Manifests now record
`source_commit`: `--source-commit SHA` on `stage`/`install`/`update`, else the
HEAD of `--source` when it is itself the top of a git checkout, else `null` (a
`git archive` tree).

## Commit attribution

`harness-manage install-commit-hook <repo>` installs a `prepare-commit-msg` hook
(source: `scripts/git-hooks/prepare-commit-msg`) that appends `Agent:`,
`Harness-Role:` and `Workrelay-Session:` trailers from `HARNESS_AGENT`,
`HARNESS_ROLE` and `WORKRELAY_SESSION_ID`. Unset variables are skipped, existing
trailers are not duplicated, and author and committer are never changed. An
existing different hook is kept as `prepare-commit-msg.harness-chained` and run
first. `plugins/v2/agent-attribution.mjs` sets those variables for harness shells
(OpenCode `shell` `create.before` hook); values already in the environment win.

## Completion evidence after operator maintenance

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
