/** Built-in tools Duet never gets, and why. MCP tools are always passed through. */
export const HIDDEN_TOOLS: Record<string, string> = {
  Agent: 'use start_subagent',
  Task: 'use start_subagent',
  SubagentHandback: 'use finish_subagent',
  Workflow: 'workflows are disabled',
  SendMessage: 'message the Duet task instead',
  ListAgents: 'use list_subagents',
  AskUserQuestion: 'ask the user directly in the chat',
  SendUserMessage: 'talk to the user directly in the chat',
  WebSearch: 'use your own web search',
  WebFetch: 'use your own web access',
  ToolSearch: 'all tools are already loaded',
  WaitForMcpServers: 'all tools are already loaded',
  CronCreate: 'needs the Claude Code agent loop',
  CronDelete: 'needs the Claude Code agent loop',
  CronList: 'needs the Claude Code agent loop',
  ScheduleWakeup: 'needs the Claude Code agent loop',
  Monitor: 'needs the Claude Code agent loop',
  SetGoal: 'needs the Claude Code agent loop',
  RemoteTrigger: 'needs the Claude Code agent loop',
  EndConversation: 'needs the Claude Code agent loop',
  SendUserFile: 'needs the Claude Code interface',
  PushNotification: 'needs the Claude Code interface',
  ReadNotifications: 'needs the Claude Code interface',
  ReportFindings: 'needs the Claude Code interface',
  ShowOnboardingRolePicker: 'needs the Claude Code interface',
  SuggestConnectors: 'needs the Claude Code interface',
  SuggestPluginInstall: 'needs the Claude Code interface',
  SuggestSkills: 'needs the Claude Code interface',
  SearchMcpRegistry: 'needs the Claude Code interface',
  McpTaskShowQuestion: 'needs the Claude Code interface',
  OfferChromeSetup: 'needs the Claude Code interface',
  ShareOnboardingGuide: 'needs the Claude Code interface',
  SendFeedback: 'needs the Claude Code interface',
};

/** Claude Code itself must not offer these. The ones DuetCode uses under the hood stay. */
export const DISALLOWED_TOOLS = Object.keys(HIDDEN_TOOLS).filter((name) => !['Agent', 'Task', 'SubagentHandback'].includes(name));

/** Subagent types that make no sense here: all their tools are hidden, or they copy Claude Code's own conversation. */
export const HIDDEN_AGENTS = new Set(['web-fetch', 'fork']);

/** Built-in slash commands that cannot work without Claude Code's own loop or terminal UI. */
export const BLOCKED_COMMANDS: Record<string, string> = {
  clear: 'it would switch to a different session',
  resume: 'it would switch to a different session',
  compact: 'Duet manages its own context',
  context: 'Duet manages its own context',
  autocompact: 'Duet manages its own context',
  goal: 'it needs the Claude Code agent loop',
  loop: 'it needs the Claude Code agent loop',
  batch: 'it needs workflows',
  'deep-research': 'it needs workflows',
  'workflow-launch-exec': 'it needs workflows',
  '__remote-workflow': 'it needs workflows',
  agents: 'use list_subagents',
  'list-agents': 'use list_subagents',
  model: 'the model is Claude Duet',
  effort: 'the model is Claude Duet',
  fast: 'the model is Claude Duet',
  recap: 'it needs the Claude Code model',
  insights: 'it needs the Claude Code model',
  rename: 'use the rename_session tool',
};

const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LSP', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'TaskGet', 'TaskList']);
export const isReadOnlyTool = (name: string): boolean => READ_ONLY.has(name);
