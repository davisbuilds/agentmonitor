#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./hooks/claude-code/install-statusline-bridge.sh [--url URL] [--uninstall]

Wrap the current Claude Code statusline command so AgentMonitor can ingest
native Claude quota data from the official statusline payload.
EOF
}

AGENTMONITOR_URL="${AGENTMONITOR_URL:-http://127.0.0.1:3141}"
UNINSTALL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url)
      AGENTMONITOR_URL="$2"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required to update ~/.claude/settings.json" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
SETTINGS_FILE="$CLAUDE_DIR/settings.json"
FORWARD_FILE="$CLAUDE_DIR/agentmonitor-statusline-forward.txt"
BRIDGE_PATH="$SCRIPT_DIR/statusline_bridge.sh"
BRIDGE_COMMAND="AGENTMONITOR_URL=\"$AGENTMONITOR_URL\" \"$BRIDGE_PATH\""

is_bridge_command() {
  local command="$1"
  [[ "$command" == *"$BRIDGE_PATH"* ]]
}

resolve_symlink() {
  local link_path="$1" target hops=0
  while [[ -L "$link_path" ]]; do
    if [[ "$hops" -ge 40 ]]; then
      echo "Too many levels of symbolic links at $1" >&2
      return 1
    fi
    target="$(readlink "$link_path")"
    case "$target" in
      /*) link_path="$target" ;;
      *) link_path="$(dirname "$link_path")/$target" ;;
    esac
    hops=$((hops + 1))
  done
  printf '%s\n' "$link_path"
}

SETTINGS_FILE="$(resolve_symlink "$SETTINGS_FILE")"
mkdir -p "$CLAUDE_DIR" "$(dirname "$SETTINGS_FILE")"

if [[ ! -f "$SETTINGS_FILE" ]]; then
  echo "{}" >"$SETTINGS_FILE"
fi

tmp_file="$(mktemp)"
cleanup() {
  rm -f "$tmp_file"
}
trap cleanup EXIT

if [[ "$UNINSTALL" -eq 1 ]]; then
  if [[ ! -f "$FORWARD_FILE" ]]; then
    echo "No saved original statusline command found at $FORWARD_FILE" >&2
    exit 1
  fi

  current_command="$(jq -r '.statusLine.command // empty' "$SETTINGS_FILE")"
  if [[ "$current_command" != *"/hooks/claude-code/statusline_bridge.sh"* ]]; then
    rm -f "$FORWARD_FILE"
    echo "Claude statusline bridge is not the current statusLine.command; left it unchanged."
    exit 0
  fi

  original_command="$(cat "$FORWARD_FILE")"
  jq --arg command "$original_command" '
    .statusLine = (.statusLine // {})
    | .statusLine.command = $command
  ' "$SETTINGS_FILE" >"$tmp_file"
  mv "$tmp_file" "$SETTINGS_FILE"
  rm -f "$FORWARD_FILE"
  echo "Restored original Claude Code statusline command."
  exit 0
fi

current_command="$(jq -r '.statusLine.command // empty' "$SETTINGS_FILE")"
if [[ -z "$current_command" ]]; then
  echo "No existing Claude Code statusLine.command found in $SETTINGS_FILE" >&2
  exit 1
fi

if [[ "$current_command" == "$BRIDGE_COMMAND" ]]; then
  echo "Claude statusline bridge is already installed."
  exit 0
fi

if is_bridge_command "$current_command"; then
  if [[ ! -f "$FORWARD_FILE" ]]; then
    echo "Claude statusline bridge is already installed, but the saved original command is missing at $FORWARD_FILE" >&2
    exit 1
  fi
else
  printf '%s' "$current_command" >"$FORWARD_FILE"
fi

jq --arg command "$BRIDGE_COMMAND" '
  .statusLine = (.statusLine // {})
  | .statusLine.command = $command
' "$SETTINGS_FILE" >"$tmp_file"
mv "$tmp_file" "$SETTINGS_FILE"

echo "Installed Claude statusline quota bridge."
echo "Forward command saved to $FORWARD_FILE"
echo "Restart Claude Code to load the updated statusline command."
