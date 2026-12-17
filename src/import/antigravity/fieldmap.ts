// WHY: The public and recovered private descriptors pin the Antigravity CLI envelope and
// accounting schemas. Provenance is recorded in docs/specs/baselines/antigravity-proto-fieldmap.md.

export const USAGE_METADATA_FIELDS = {
  promptTokenCount: 1,
  candidatesTokenCount: 2,
  totalTokenCount: 3,
  cachedContentTokenCount: 5,
  toolUsePromptTokenCount: 13,
  thoughtsTokenCount: 14,
} as const;

// WHY: Google's prompt token count already includes its cached subset.

export const GEN_METADATA_WRAPPER_FIELD = 1;

export const GENERATOR_METADATA_FIELDS = {
  systemPrompt: 1,
  usage: 4,
  chatStartMetadata: 9,
  timeToFirstToken: 11,
  streamingDuration: 12,
  promptSections: 16,
  model: 19,
  modelDisplay: 21,
  modelFull: 22,
} as const;

export const PROMPT_SECTION_FIELDS = {
  title: 1,
  content: 2,
  tokenType: 6,
  tokenSource: 7,
} as const;

export const EXECUTOR_METADATA_FIELDS = {
  loadedCustomizations: 18,
} as const;

export const LOADED_CUSTOMIZATIONS_FIELDS = {
  items: 1,
} as const;

export const LOADED_CUSTOMIZATION_FIELDS = {
  type: 1,
  name: 2,
  path: 3,
  scope: 4,
  status: 5,
  customizationScope: 10,
} as const;

export const TRAJECTORY_METADATA_FIELDS = {
  memorySnapshot: 26,
} as const;

export const CHAT_START_METADATA_FIELDS = {
  createdAt: 4,
} as const;

export const CORTEX_USAGE_FIELDS = {
  modelEnum: 1,
  inputTokens: 2,
  outputTokens: 3,
  cacheWriteTokens: 4,
  cacheReadTokens: 5,
  messageId: 7,
  thinkingTokens: 9,
  answerTokens: 10,
  providerAssignedMessageId: 12,
} as const;

export const PLANNER_RESPONSE_FIELDS = {
  messageId: 6,
  toolCalls: 7,
  providerAssignedMessageId: 15,
} as const;

export const STEP_METADATA_FIELDS = {
  createdAt: 1,
  toolCall: 4,
} as const;

export const CHAT_TOOL_CALL_FIELDS = {
  id: 1,
  name: 2,
  argumentsJson: 3,
} as const;

export const STEP_FIELDS = {
  type: 1, // WHY: The step enum and the protobuf oneof use independent numbering.
  status: 4,
  metadata: 5,
  error: 31,
  subtrajectory: 6,
  taskDetails: 148,
  customExtensions: 158,
  genericStep: 159,
} as const;

export const STEP_PAYLOAD_KINDS: Record<number, string> = {
  7: 'dummy',
  8: 'plan_input',
  9: 'mquery',
  10: 'code_action',
  11: 'git_commit',
  12: 'finish',
  13: 'grep_search',
  14: 'view_file',
  15: 'list_directory',
  16: 'compile',
  19: 'user_input',
  20: 'planner_response',
  21: 'file_breakdown',
  22: 'view_code_item',
  23: 'write_to_file',
  24: 'error_message',
  28: 'run_command',
  30: 'checkpoint',
  32: 'propose_code',
  34: 'find',
  35: 'search_knowledge_base',
  36: 'suggested_responses',
  37: 'command_status',
  38: 'memory',
  39: 'lookup_knowledge_base',
  40: 'read_url_content',
  41: 'view_content_chunk',
  42: 'search_web',
  43: 'retrieve_memory',
  47: 'mcp_tool',
  48: 'manager_feedback',
  49: 'tool_call_proposal',
  50: 'tool_call_choice',
  52: 'trajectory_choice',
  55: 'clipboard',
  58: 'view_file_outline',
  59: 'check_deploy_status',
  60: 'post_pr_review',
  62: 'list_resources',
  63: 'read_resource',
  64: 'lint_diff',
  65: 'find_all_references',
  66: 'brain_update',
  67: 'open_browser_url',
  68: 'run_extension_code',
  71: 'proposal_feedback',
  72: 'trajectory_search',
  73: 'execute_browser_javascript',
  74: 'list_browser_pages',
  75: 'capture_browser_screenshot',
  76: 'click_browser_pixel',
  77: 'read_terminal',
  78: 'capture_browser_console_logs',
  79: 'read_browser_page',
  80: 'browser_get_dom',
  85: 'code_search',
  86: 'browser_input',
  87: 'browser_move_mouse',
  88: 'browser_select_option',
  89: 'browser_scroll_up',
  90: 'browser_scroll_down',
  91: 'browser_click_element',
  92: 'browser_press_key',
  93: 'task_boundary',
  94: 'notify_user',
  95: 'code_acknowledgement',
  96: 'internal_search',
  97: 'browser_subagent',
  98: 'file_change',
  100: 'move',
  101: 'browser_scroll',
  102: 'knowledge_generation',
  103: 'ephemeral_message',
  104: 'generate_image',
  105: 'delete_directory',
  106: 'compile_applet',
  107: 'install_applet_dependencies',
  108: 'install_applet_package',
  109: 'browser_resize_window',
  110: 'browser_drag_pixel_to_pixel',
  111: 'conversation_history',
  112: 'knowledge_artifacts',
  113: 'send_command_input',
  114: 'system_message',
  115: 'wait',
  116: 'agency_tool_call',
  117: 'cider_agent_dummy',
  118: 'build_cleaner',
  119: 'blaze_build_targets',
  120: 'blaze_test_targets',
  121: 'set_up_firebase',
  122: 'moma',
  123: 'restart_dev_server',
  124: 'deploy_firebase',
  125: 'browser_mouse_wheel',
  126: 'lint_applet',
  127: 'shell_exec',
  129: 'ki_insertion',
  130: 'retrieve_content',
  131: 'critique',
  132: 'findings',
  134: 'browser_mouse_up',
  135: 'browser_mouse_down',
  136: 'workspace_api',
  137: 'browser_list_network_requests',
  138: 'browser_get_network_request',
  139: 'browser_refresh_page',
  140: 'generic',
  141: 'edit_notebook',
  142: 'write_blob',
  143: 'invoke_subagent',
  144: 'read_notebook',
  145: 'propose_ai_comments',
  146: 'start_code_review',
  149: 'set_up_cloudsql',
  150: 'execute_notebook',
  151: 'cloudsql_update_schema',
  152: 'rpc_action',
  153: 'cloudsql_execute_sql',
  154: 'ask_question',
  156: 'directory_rules',
  157: 'tool_search',
};
