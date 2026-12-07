#!/usr/bin/env bash
# scripts/linux/dbus-capture.sh — PingLedger capture adapter
#
# Watches org.freedesktop.Notifications "Notify" signals on the session bus
# and appends one JSON line per notification to the drop-folder inbox that
# `ledger` polls. Copy-pasteable: save, chmod +x, run.
#
# Requires: dbus-monitor (libdbus-bin), sha256sum (coreutils).

set -euo pipefail

INBOX="${HOME}/pingledger-inbox"
mkdir -p "$INBOX"

# Active task, if the user set one via `ledger task start`.
TASK_FILE="${HOME}/.pingledger-task"

emit() {
  local app="$1" sender="$2" title="$3" body="$4"
  local task="null"
  if [ -f "$TASK_FILE" ]; then
    task="\"$(tr -d '\n' < "$TASK_FILE" | sed 's/"/\\"/g')\""
  fi
  local bodyHash
  bodyHash="$(printf '%s' "$body" | sha256sum | cut -d' ' -f1)"
  local file="$INBOX/$(date +%s%N)-$$.jsonl"
  printf '{"app":"%s","sender":"%s","title":"%s","bodyHash":"%s","task":%s,"source":"dbus"}\n' \
    "$app" "$sender" "$title" "$bodyHash" "$task" > "$file"
}

# Parse one Notify signal block from dbus-monitor output.
#
# A Notify signal carries, in order: app_name (string), replaces_id (uint32),
# app_icon (string), summary (string), body (string), ... We collect the
# string arguments positionally and emit when we have at least 5.
parse_signal() {
  local n=0
  local -a vals=()
  local line
  while IFS= read -r line; do
    case "$line" in
      *"string \""*)
        # Extract the quoted payload of a `string "..."` argument line.
        local v="${line#*string \"}"
        v="${v%\"*}"
        n=$((n + 1))
        vals[$n]="$v"
        ;;
      "")
        # Blank line: end of one signal block.
        if [ "$n" -ge 5 ]; then
          emit "linux" "notifications" "${vals[4]}" "${vals[5]}"
        fi
        n=0
        vals=()
        ;;
    esac
  done
}

dbus-monitor --session "interface='org.freedesktop.Notifications',member='Notify'" \
  | parse_signal