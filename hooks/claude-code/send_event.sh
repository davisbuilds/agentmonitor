#!/usr/bin/env bash
# send_event.sh - Shared helper for POSTing events to AgentMonitor.
# Sourced by individual hook scripts. Not executed directly.
#
# Usage: source send_event.sh; send_event "$json_payload"

AGENTMONITOR_URL="${AGENTMONITOR_URL:-http://127.0.0.1:3141}"

read_hook_input() {
  HOOK_INPUT="$(cat)"
}

# WHY: Shell hooks may run on machines without jq; node or python3 preserves full JSON parsing for safety checks and metadata.
_extract_path_node() {
  local path="$1" raw_mode="$2"
  printf '%s' "$HOOK_INPUT" | node -e '
    const fs = require("node:fs");
    try {
      let cur = JSON.parse(fs.readFileSync(0, "utf8"));
      for (const key of process.argv[1].split(".")) {
        if (cur == null || typeof cur !== "object") { cur = undefined; break; }
        cur = cur[key];
      }
      if (process.argv[2] === "json") {
        process.stdout.write(cur === undefined ? "null" : JSON.stringify(cur));
      } else if (cur !== undefined && cur !== null) {
        process.stdout.write(typeof cur === "string" ? cur : JSON.stringify(cur));
      }
    } catch {
      if (process.argv[2] === "json") process.stdout.write("null");
    }
  ' "$path" "$raw_mode" 2>/dev/null || true
}

_extract_path_python() {
  local path="$1" raw_mode="$2"
  printf '%s' "$HOOK_INPUT" | python3 -c '
import json, sys
try:
    cur = json.load(sys.stdin)
    for key in sys.argv[1].split("."):
        if not isinstance(cur, dict):
            cur = None
            break
        cur = cur.get(key)
    if sys.argv[2] == "json":
        sys.stdout.write("null" if cur is None else json.dumps(cur, separators=(",", ":")))
    elif cur is not None:
        sys.stdout.write(cur if isinstance(cur, str) else json.dumps(cur, separators=(",", ":")))
except Exception:
    if sys.argv[2] == "json":
        sys.stdout.write("null")
' "$path" "$raw_mode" 2>/dev/null || true
}

extract_field() {
  local field="$1"
  if command -v jq &>/dev/null; then
    echo "$HOOK_INPUT" | jq -r ".$field // empty" 2>/dev/null
  elif command -v node &>/dev/null; then
    _extract_path_node "$field" "raw"
  elif command -v python3 &>/dev/null; then
    _extract_path_python "$field" "raw"
  else
    echo "$HOOK_INPUT" |
      grep -o "\"$field\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" |
      head -1 |
      sed 's/.*: *"//;s/"$//' ||
      true
  fi
}

extract_nested() {
  local path="$1"
  if command -v jq &>/dev/null; then
    echo "$HOOK_INPUT" | jq -r ".$path // empty" 2>/dev/null
  elif command -v node &>/dev/null; then
    _extract_path_node "$path" "raw"
  elif command -v python3 &>/dev/null; then
    _extract_path_python "$path" "raw"
  else
    echo ""
  fi
}

# WHY: Without a real JSON parser, guessing at nested JSON could send malformed tool metadata.
extract_json_field() {
  local field="$1"
  if command -v jq &>/dev/null; then
    echo "$HOOK_INPUT" | jq -c --arg field "$field" '.[$field] // null' 2>/dev/null
  elif command -v node &>/dev/null; then
    _extract_path_node "$field" "json"
  elif command -v python3 &>/dev/null; then
    _extract_path_python "$field" "json"
  else
    echo "null"
  fi
}

is_worktree_area() {
  local dir="$1"
  local parent_name
  parent_name="$(basename "$(dirname "$dir")")"
  if [ "$parent_name" = ".worktrees" ]; then
    return 0
  fi
  case "$parent_name" in
    *-worktrees) return 0 ;;
  esac
  case "$dir/" in
    */.claude/worktrees/*|*/.codex/worktrees/*) return 0 ;;
  esac
  return 1
}

get_project() {
  local cwd toplevel commondir common_parent
  cwd="$(extract_field cwd)"
  [ -n "$cwd" ] || return 0
  if [ -d "$cwd" ] && command -v git >/dev/null 2>&1; then
    toplevel="$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null || true)"
    if [ -n "$toplevel" ]; then
      if is_worktree_area "$toplevel"; then
        commondir="$(git -C "$toplevel" rev-parse --git-common-dir 2>/dev/null || true)"
        if [ -n "$commondir" ]; then
          case "$commondir" in
            /*) ;;
            *) commondir="$toplevel/$commondir" ;;
          esac
          if [ -d "$commondir" ]; then
            commondir="$(cd "$commondir" 2>/dev/null && pwd -P)" || commondir=""
          fi
          if [ -n "$commondir" ] && [ "$(basename "$commondir")" = ".git" ]; then
            common_parent="$(basename "$(dirname "$commondir")")"
            if [ -n "$common_parent" ]; then
              printf '%s\n' "$common_parent"
              return 0
            fi
          fi
        fi
      fi
      basename "$toplevel"
      return 0
    fi
  fi
  basename "$cwd"
}

# WHY: Hooks call this under set -e; a detached or missing repository must still allow delivery.
get_branch() {
  local cwd
  cwd="$(extract_field cwd)"
  [ -n "$cwd" ] || return 0
  # WHY: An unborn branch already has a symbolic name even though rev-parse fails.
  git -C "$cwd" symbolic-ref --short -q HEAD 2>/dev/null \
    || git -C "$cwd" rev-parse --abbrev-ref HEAD 2>/dev/null \
    || true
}

json_escape() {
  local s="$1"
  if command -v jq &>/dev/null; then
    printf '%s' "$s" | jq -Rs '.' 2>/dev/null | sed 's/^"//;s/"$//'
  else
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\t'/\\t}"
    s="${s//$'\r'/\\r}"
    printf '%s' "$s"
  fi
}

# WHY: The server must find events spooled while it was offline.
AGENTMONITOR_HOOK_SPOOL_DIR="${AGENTMONITOR_HOOK_SPOOL_DIR:-$HOME/.local/state/agentmonitor/hook-spool}"
HOOK_SPOOL_MAX_FILES=10000

# WHY: A retry can deliver an already accepted event, while two legitimate hook loads need independent IDs. Hooks can inherit a bare PATH.
new_event_id() {
  local id=""
  command -v uuidgen >/dev/null 2>&1 && id="$(uuidgen 2>/dev/null)"
  [ -n "$id" ] || id="hook-$$-$RANDOM$RANDOM$RANDOM$RANDOM"
  printf '%s' "$id"
}

now_seconds() {
  local seconds=""
  command -v date >/dev/null 2>&1 && seconds="$(date +%s 2>/dev/null)"
  printf '%s' "${seconds:-0}"
}

# WHY: A later replay must preserve the order in which the events occurred.
event_order() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    printf '%s' "${EPOCHREALTIME//[.,]/}"
    return
  fi
  local us=""
  command -v perl >/dev/null 2>&1 && us="$(perl -MTime::HiRes=time -e 'printf "%d", time() * 1e6' 2>/dev/null)"
  [ -n "$us" ] || us="$(now_seconds)000000"
  printf '%s' "$us"
}

# WHY: The server may drain concurrently and must only see complete event files.
spool_event() {
  local payload="$1" id="$2" order="$3" dir="$AGENTMONITOR_HOOK_SPOOL_DIR"
  umask 077
  mkdir -p "$dir" 2>/dev/null || return 0
  # WHY: A prolonged outage must not exhaust disk space.
  local spooled
  shopt -s nullglob
  spooled=("$dir"/*.json)
  [ "${#spooled[@]}" -lt "$HOOK_SPOOL_MAX_FILES" ] || return 0
  local tmp="$dir/.$id.tmp"
  if ! { printf '%s\n' "${payload//$'\n'/ }" >"$tmp" && mv "$tmp" "$dir/$order-$id.json"; } 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null
  fi
}

send_event() {
  local id stamp="" payload order
  order="$(event_order)"
  id="$(new_event_id)"
  command -v date >/dev/null 2>&1 && stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)"
  payload="{\"event_id\":\"$id\",${stamp:+\"client_timestamp\":\"$stamp\",}${1#*\{}"
  (
    curl -s -o /dev/null -X POST "${AGENTMONITOR_URL}/api/events" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      --connect-timeout 2 \
      --max-time 5 \
      || spool_event "$payload" "$id" "$order"
  ) >/dev/null 2>&1 &
}
