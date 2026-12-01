#!/usr/bin/env bash
# session_end.sh - Claude Code Stop/SessionEnd hook -> AgentMonitor turn_end/session_end event
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/send_event.sh"

read_hook_input

SESSION_ID="$(extract_field session_id)"
HOOK_EVENT_NAME="$(extract_field hook_event_name)"
if [ "$HOOK_EVENT_NAME" = "SessionEnd" ]; then
  EVENT_TYPE="session_end"
else
  EVENT_TYPE="turn_end"
fi
PROJECT="$(get_project)"
BRANCH="$(get_branch)"

send_event "$(cat <<EOF
{
  "session_id": "$(json_escape "$SESSION_ID")",
  "agent_type": "claude_code",
  "event_type": "$EVENT_TYPE",
  "project": "$(json_escape "$PROJECT")",
  "cwd": "$(json_escape "$(extract_field cwd)")",
  "branch": "$(json_escape "$BRANCH")",
  "source": "hook"
}
EOF
)"

exit 0
