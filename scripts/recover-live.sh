#!/usr/bin/env bash
# Bring a live install back up on its `current` release after a box restore or reboot.
#
#   scripts/recover-live.sh --prefix PREFIX [--dry-run] [--wait SECONDS] [--force] [--installer PATH] PROJECT...
#
# With a clean environment and the current release's own installer (or --installer PATH), after `verify`:
#   1. `repair-permissions`: tightens the gateway's private paths (0700/0600, only files you own)
#   2. `deploy CURRENT --restart --resume-command ''`: same release, so only a checked restart
# It stops at the first failure and never re-pins the guard: a pin mismatch after a restore (exit 7) means the
# files differ from what was reviewed. A model tier missing from the running service's catalog is only a warning
# (--allow-missing-models, passed when the installer has it; with an older one, stop the service first).
# --force restarts even when sessions look busy (sessions cut off by the restore can look busy for 6 hours).
# --dry-run prints both steps and changes nothing.
# Exit codes are the installer's. See docs/MAINTENANCE-RECOVERY.md, "After a box restore".
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/live-common.sh"

prefix='' dry=() fix=() options=() installer=''
while (($#)); do
  case "$1" in
    --prefix) prefix=${2:?--prefix needs a value}; shift 2 ;;
    # The repair is only printed in a dry run, so the plan has to assume it.
    --dry-run) dry=(--dry-run); fix=(--fix-permissions); shift ;;
    --wait) options+=(--wait "${2:?--wait needs a value}"); shift 2 ;;
    --force) options+=(--force); shift ;;
    --installer) installer=${2:?--installer needs a value}; shift 2 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    --) shift; break ;;
    -*) die "unknown option: $1" ;;
    *) break ;;
  esac
done
[[ -n $prefix ]] || die "--prefix is required"
(($# >= 1)) || die "usage: ${0##*/} --prefix PREFIX [options] PROJECT..."
prefix=$(cd -- "$prefix" && pwd)
projects=()
for project in "$@"; do
  [[ $project == /* ]] || die "project must be an absolute path: $project"
  projects+=(--project "$project")
done
[[ -L $prefix/current ]] || die "$prefix/current is not a symlink"
current=$(basename -- "$(readlink -- "$prefix/current")")
[[ -n $installer ]] || installer="$prefix/releases/$current/install.py"
[[ -f $installer && ! -L $installer ]] || die "installer not found: $installer"
grep -q 'add_parser("repair-permissions"' -- "$installer" ||
  die "$installer has no repair-permissions command; pass --installer PATH of a newer release"

models=()
if grep -q -- '"--allow-missing-models"' "$installer"; then
  models=(--allow-missing-models)
else
  printf 'recover-live: warning: %s has no --allow-missing-models; if it refuses because of missing models (exit 7), run `opencode service stop` first and repeat\n' "$installer" >&2
fi

run_clean python3 "$installer" --prefix "$prefix" verify "$current"
run_clean python3 "$installer" --prefix "$prefix" repair-permissions "${dry[@]}"
run_clean python3 "$installer" --prefix "$prefix" deploy "$current" --restart "${dry[@]}" "${fix[@]}" "${models[@]}" "${options[@]}" \
  --resume-command '' "${projects[@]}"
