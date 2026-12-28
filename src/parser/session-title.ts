
const TITLE_MAX_CHARS = 200;
// WHY: User text may contain markup too, so skip only tags known to come from the harness.
const HARNESS_TAGS = new Set([
  'environment_context', 'recommended_plugins', 'user_action', 'turn_aborted', 'skill',
  'subagent_notification', 'codex_internal_context', 'external_codex_apps_open_page',
  'system-reminder', 'task-notification', 'local-command-caveat', 'local-command-stdout',
  'local-command-stderr', 'command-name', 'command-message', 'command-args',
  'bash-input', 'bash-stdout', 'bash-stderr',
  'ADDITIONAL_METADATA', 'USER_SETTINGS_CHANGE', 'SYSTEM_MESSAGE', 'EPHEMERAL_MESSAGE',
]);
const OPENING_TAG_RE = /^<([A-Za-z][\w-]*)(?:\s[^>]*)?>/;
const IMAGE_TAG_RE = /^<\/?image\b[^>]*>$/;
const PASTE_OPEN_RE = /<pasted_content(?:\s[^<>]*)?>/;
const PASTE_CLOSE_RE = /<\/pasted_content(?:\s[^<>]*)?>/;

/**
 * True when the text is nothing but complete harness elements, such as
 * `<environment_context>…</environment_context>` or a run of Claude Code's
 * `<command-name>` / `<command-message>` / `<command-args>` wrappers.
 */
function isOnlyHarnessElements(text: string): boolean {
  let rest = text;
  while (rest) {
    const open = OPENING_TAG_RE.exec(rest);
    if (!open || !HARNESS_TAGS.has(open[1])) return false;
    const close = `</${open[1]}>`;
    const end = rest.indexOf(close, open[0].length);
    if (end < 0) return false;
    rest = rest.slice(end + close.length).trimStart();
  }
  return true;
}

export function isInjectedContextText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('# AGENTS.md instructions')) return true;
  if (IMAGE_TAG_RE.test(trimmed)) return true;
  return isOnlyHarnessElements(trimmed);
}

function cleanTitleText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim();
}

/** Claude Code wraps what a user pastes in `<pasted_content>`, inside the prompt's own text. */
function separatePastes(text: string): { typed: string; pasted: string } {
  let typed = '';
  let pasted = '';
  let rest = text;
  for (;;) {
    const open = PASTE_OPEN_RE.exec(rest);
    const inner = open ? rest.slice(open.index + open[0].length) : '';
    const close = PASTE_CLOSE_RE.exec(inner);
    if (!open || !close) return { typed: typed + rest, pasted };
    typed += `${rest.slice(0, open.index)} `;
    pasted += `${inner.slice(0, close.index)} `;
    rest = inner.slice(close.index + close[0].length);
  }
}

/**
 * The first text block that is the user's own words, cleaned for display. A
 * paste gives the title only when the prompt is nothing else.
 */
export function promptTitleFromTexts(texts: readonly string[]): string | null {
  for (const text of texts) {
    if (isInjectedContextText(text)) continue;
    const { typed, pasted } = separatePastes(text);
    const cleaned = cleanTitleText(typed) || cleanTitleText(pasted);
    if (cleaned) return cleaned.slice(0, TITLE_MAX_CHARS);
  }
  return null;
}

const CODEX_APP_JOB_PREFIXES = [
  'Generate a concise, single-line task title',
  'You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title',
  'Write a brief catch-up for a user returning to this',
  'Consolidate the supplied rollout summaries into `memory_summary.md`',
];

/**
 * The model Codex reviews approvals with (`approvals_reviewer = "auto_review"`).
 * A review runs as a thread of its own with no prompt, and often keeps no rollout file.
 */
export const CODEX_AUTO_REVIEW_MODEL = 'codex-auto-review';

export function isCodexAppJobPrompt(text: string): boolean {
  const trimmed = text.trimStart();
  return CODEX_APP_JOB_PREFIXES.some(prefix => trimmed.startsWith(prefix));
}

/**
 * A Codex subagent's task name, from its `agent_path` (`/root/<task_name>`).
 * Codex encrypts the task itself, so the name its parent gave it is the most
 * descriptive text the rollout keeps.
 */
export function codexSubagentTitle(agentPath: unknown): string | null {
  if (typeof agentPath !== 'string') return null;
  const segments = agentPath.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  return segments[segments.length - 1].replace(/_+/g, ' ').trim() || null;
}

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  claude_code: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** What to call a session nothing names. Matches the app's sessionTitle(). */
export function untitledSessionName(agent: string | null | undefined): string {
  const name = agent ? AGENT_NAMES[agent] : undefined;
  return name ? `Untitled ${name} session` : 'Untitled session';
}
