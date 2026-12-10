#!/usr/bin/env bash
# Roll a live install back to its `previous` release with a clean environment.
#
#   scripts/rollback-live.sh --prefix PREFIX [--dry-run] [--no-restart] [--installer PATH]
#                            [--workrelay-dir DIR [--workrelay-ref SHA]] PROJECT...
#
# The installer is NOT bin/harness-manage (that runs current/install.py, which may be an old release
# without the restore logic). It is the newest release under PREFIX/releases (version sort) whose own
# installer has `verify` and passes it, or --installer PATH. It runs `rollback --restart
# --resume-command ''` (resume hook disabled). With --workrelay-dir, the workrelay checkout is put back
# at the HEAD recorded in the deploy backup (or --workrelay-ref SHA). --dry-run prints the plan only.
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/live-common.sh"

prefix='' dry=() restart=(--restart) installer='' workrelay=()
while (($#)); do
  case "$1" in
    --prefix) prefix=${2:?--prefix needs a value}; shift 2 ;;
    --dry-run) dry=(--dry-run); shift ;;
    --no-restart) restart=(); shift ;;
    --installer) installer=${2:?--installer needs a value}; shift 2 ;;
    --workrelay-dir) workrelay+=(--workrelay-dir "${2:?--workrelay-dir needs a value}"); shift 2 ;;
    --workrelay-ref) workrelay+=(--workrelay-ref "${2:?--workrelay-ref needs a value}"); shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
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

if [[ -z $installer ]]; then
  while IFS= read -r name; do
    candidate="$prefix/releases/$name/install.py"
    [[ -f $candidate && ! -L $candidate ]] || continue
    if run_clean python3 "$candidate" --prefix "$prefix" verify "$name" >&2; then
      installer=$candidate
      break
    fi
    printf 'rollback-live: skipping %s (no verify command, or it does not match its manifest)\n' "$name" >&2
  done < <(for dir in "$prefix"/releases/*/; do [[ -d $dir ]] && basename -- "$dir"; done | sort -rV)
  [[ -n $installer ]] || die "no validated installer under $prefix/releases; pass --installer PATH"
fi
[[ -f $installer ]] || die "installer not found: $installer"
printf 'rollback-live: installer %s\n' "$installer"
run_clean python3 "$installer" --prefix "$prefix" rollback "${restart[@]}" "${dry[@]}" --resume-command '' \
  "${workrelay[@]}" "${projects[@]}"
