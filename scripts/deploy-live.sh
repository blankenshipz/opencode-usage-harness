#!/usr/bin/env bash
# Deploy a staged harness release to a live install with a clean environment.
#
#   scripts/deploy-live.sh --prefix PREFIX [--dry-run] [--no-restart] [--wait SECONDS]
#                          [--repin-guard] [--fix-permissions]
#                          [--workrelay-dir DIR --workrelay-ref REF] RELEASE PROJECT...
#
# Runs releases/RELEASE/install.py (the release's own installer, by explicit path, after `verify`)
# with `deploy RELEASE --restart --resume-command ''` (resume hook disabled) and one --project per
# PROJECT. --dry-run verifies and prints the plan only; nothing is changed.
# --repin-guard accepts this release's guard files: it updates the guard file hashes in
# workrelay-bridge.json (without it, a changed guard file is refused with exit 7).
# --fix-permissions tightens the gateway's private paths before the permission check.
# Exit codes are the installer's: 0 deployed, 3 busy, 4 not loaded or guard check failed,
# 5 failed (restored), 7 preflight refused, 8 restored but service/gateway DOWN, 9 restore failed.
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/live-common.sh"

prefix='' dry=() restart=(--restart) wait=() guard=() workrelay=()
while (($#)); do
  case "$1" in
    --prefix) prefix=${2:?--prefix needs a value}; shift 2 ;;
    --dry-run) dry=(--dry-run); shift ;;
    --no-restart) restart=(); shift ;;
    --wait) wait=(--wait "${2:?--wait needs a value}"); shift 2 ;;
    --repin-guard|--fix-permissions) guard+=("$1"); shift ;;
    --workrelay-dir) workrelay+=(--workrelay-dir "${2:?--workrelay-dir needs a value}"); shift 2 ;;
    --workrelay-ref) workrelay+=(--workrelay-ref "${2:?--workrelay-ref needs a value}"); shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    --) shift; break ;;
    -*) die "unknown option: $1" ;;
    *) break ;;
  esac
done
[[ -n $prefix ]] || die "--prefix is required"
(($# >= 2)) || die "usage: ${0##*/} --prefix PREFIX [options] RELEASE PROJECT..."
release=$1; shift
[[ $release =~ ^[0-9A-Za-z][0-9A-Za-z._+-]*$ ]] || die "invalid release name: $release"
prefix=$(cd -- "$prefix" && pwd)
installer="$prefix/releases/$release/install.py"
[[ -f $installer && ! -L $installer ]] || die "no staged installer: $installer"
projects=()
for project in "$@"; do
  [[ $project == /* ]] || die "project must be an absolute path: $project"
  projects+=(--project "$project")
done

run_clean python3 "$installer" --prefix "$prefix" verify "$release"
run_clean python3 "$installer" --prefix "$prefix" deploy "$release" "${restart[@]}" "${dry[@]}" "${wait[@]}" "${guard[@]}" \
  --resume-command '' "${workrelay[@]}" "${projects[@]}"
