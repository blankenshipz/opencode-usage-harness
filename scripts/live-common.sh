# Shared by deploy-live.sh, rollback-live.sh and recover-live.sh (sourced, not executed).
# Runs the installer from an empty environment: HOME/USER/LOGNAME/LANG plus a fixed PATH (with the
# directory of the caller's `opencode`, if any). The installer itself sources <root>/env.sh only for the
# commands that need it, so nothing from the calling shell (HARNESS_STATE_DIR, tokens, a sourced
# env.sh) reaches deploy, configure.py or the restarted service.

# With CDPATH set, `cd` on a relative --prefix can pick another directory and print its path.
unset CDPATH

live_path() {
  local path="$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" opencode
  if opencode=$(command -v opencode 2>/dev/null); then path="$(dirname -- "$opencode"):$path"; fi
  printf '%s' "${HARNESS_LIVE_PATH:-$path}"
}

run_clean() {
  # Print the exact command (no secrets: arguments are paths, names and flags), then run it.
  printf '+'; printf ' %q' "$@"; printf '\n'
  env -i HOME="$HOME" USER="${USER:-$(id -un)}" LOGNAME="${LOGNAME:-$(id -un)}" LANG="${LANG:-C.UTF-8}" \
    PATH="$(live_path)" PYTHONDONTWRITEBYTECODE=1 "$@"
}

die() { printf '%s: %s\n' "${0##*/}" "$*" >&2; exit 2; }
