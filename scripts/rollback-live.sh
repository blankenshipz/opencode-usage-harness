#!/usr/bin/env bash
# Roll a live install back to its `previous` release with a clean environment.
#
#   scripts/rollback-live.sh --prefix PREFIX [--dry-run] [--no-restart] [--installer PATH]
#                            [--repin-guard] [--fix-permissions]
#                            [--workrelay-dir DIR [--workrelay-ref SHA]] PROJECT...
#
# The installer is --installer PATH, else the installer of the `current` release when it has `verify`
# and passes it (the release that is live, never a newer staged-but-undeployed one). Only when current's
# installer has no `verify` command (a release older than 0.4.12) does it fall back to the newest release
# under PREFIX/releases (version sort) whose own installer has `verify` and passes it. A current installer
# that has `verify` but fails it is refused. The choice is printed. It runs `rollback --restart
# --resume-command ''` (resume hook disabled). With --workrelay-dir, the workrelay checkout is put back
# at the HEAD recorded in the deploy backup (or --workrelay-ref SHA); without it, workrelay is NOT rolled
# back (a warning says so). --dry-run prints the plan only.
# --repin-guard updates the guard file hashes in workrelay-bridge.json to the previous release's files;
# without it, a rollback across a changed guard file is refused (exit 7). --fix-permissions tightens the
# gateway's private paths first. An installer older than these options rejects them (exit 2).
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/live-common.sh"

prefix='' dry=() restart=(--restart) installer='' guard=() workrelay=() workrelay_dir=''
while (($#)); do
  case "$1" in
    --prefix) prefix=${2:?--prefix needs a value}; shift 2 ;;
    --dry-run) dry=(--dry-run); shift ;;
    --no-restart) restart=(); shift ;;
    --repin-guard|--fix-permissions) guard+=("$1"); shift ;;
    --installer) installer=${2:?--installer needs a value}; shift 2 ;;
    --workrelay-dir) workrelay_dir=${2:?--workrelay-dir needs a value}; workrelay+=(--workrelay-dir "$workrelay_dir"); shift 2 ;;
    --workrelay-ref) workrelay+=(--workrelay-ref "${2:?--workrelay-ref needs a value}"); shift 2 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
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

has_verify() { grep -q 'add_parser("verify"' -- "$1"; }
verified() { run_clean python3 "$prefix/releases/$1/install.py" --prefix "$prefix" verify "$1" >&2; }
choice=''
if [[ -n $installer ]]; then
  choice='given with --installer'
else
  # 0.4.13 (Fable 0.4.12 M2): prefer the installer of the release that is live.
  [[ -L $prefix/current ]] || die "$prefix/current is not a symlink; pass --installer PATH"
  current=$(basename -- "$(readlink -- "$prefix/current")")
  candidate="$prefix/releases/$current/install.py"
  [[ -f $candidate && ! -L $candidate ]] || die "current release $current has no installer at $candidate; pass --installer PATH"
  if has_verify "$candidate"; then
    verified "$current" || die "current release $current fails its own verify (it does not match its manifest); pass --installer PATH"
    installer=$candidate choice="current release $current"
  else
    printf 'rollback-live: current release %s has no verify command; falling back to the newest verified release\n' "$current" >&2
    while IFS= read -r name; do
      candidate="$prefix/releases/$name/install.py"
      [[ -f $candidate && ! -L $candidate ]] || continue
      if has_verify "$candidate" && verified "$name"; then
        installer=$candidate choice="newest verified release $name; current release $current has no verify command"
        break
      fi
      printf 'rollback-live: skipping %s (no verify command, or it does not match its manifest)\n' "$name" >&2
    done < <(for dir in "$prefix"/releases/*/; do [[ -d $dir ]] && basename -- "$dir"; done | sort -rV)
    [[ -n $installer ]] || die "no validated installer under $prefix/releases; pass --installer PATH"
  fi
fi
[[ -f $installer ]] || die "installer not found: $installer"
printf 'rollback-live: installer %s (%s)\n' "$installer" "$choice"
[[ -n $workrelay_dir ]] || printf 'rollback-live: warning: no --workrelay-dir, so workrelay is not rolled back (it stays on its current commit)\n' >&2
run_clean python3 "$installer" --prefix "$prefix" rollback "${restart[@]}" "${dry[@]}" "${guard[@]}" --resume-command '' \
  "${workrelay[@]}" "${projects[@]}"
