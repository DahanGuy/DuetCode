import { randomBytes } from 'node:crypto';
import { getSessionInfo, getSessionMessages, listSessions, type PermissionMode, type SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { existingFolder, isTrusted } from './claude.js';
import type { ApiBlock } from './gateway.js';
import { INSTRUCTIONS, sessionGuide } from './guide.js';
import { blocksText, Harness, type Outcome, type PermissionAsk } from './harness.js';
import { BLOCKED_COMMANDS, isReadOnlyTool } from './policy.js';

export interface AppOptions {
  claudePath: string;
  allowBypass: boolean;
  approvals: 'chat' | 'local';
  waitMs: number;
  log: (line: string) => void;
  /** Asks the person at the terminal. Only used with local approvals. */
  askLocally: (question: string) => Promise<boolean>;
}

/** Claude's limit is about 150,000 characters per tool result. */
const MAX_RESULT_CHARS = 140_000;
const CONFIRM_TTL_MS = 10 * 60_000;

interface Definition {
  tool: Tool;
  run: (args: any) => Promise<CallToolResult>;
}

/** Everything Duet can reach. One process serves one Claude Code session. */
export class App {
  private harness: Harness | null = null;
  private lockedTo: string | null = null;
  private loading = false;
  private readonly confirmations = new Map<string, { action: string; expires: number }>();
  private readonly servers = new Set<Server>();
  private readonly definitions = new Map<string, Definition>();

  constructor(private readonly options: AppOptions) {
    this.defineTools();
  }

  /** One protocol instance per MCP connection; they all share this app's session. */
  createServer(): Server {
    const server = new Server({ name: 'duetcode', version: '0.1.0' }, { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.listTools() }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        const own = this.definitions.get(params.name);
        return own ? await own.run(params.arguments ?? {}) : await this.callNative(params.name, params.arguments ?? {});
      } catch (error) {
        const message = error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message;
        return text(message, true);
      }
    });
    server.onclose = () => this.servers.delete(server);
    this.servers.add(server);
    return server;
  }

  async close(): Promise<void> {
    await this.harness?.close();
  }

  // ---- tool list ---------------------------------------------------------

  private listTools(): Tool[] {
    const own = [...this.definitions.values()].map((definition) => definition.tool);
    if (!this.harness || this.harness.dead) return own;
    const native = this.harness.tools
      .filter((tool) => tool.name.length <= 64) // longer names stay reachable through call_tool
      .map((tool): Tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.input_schema,
        annotations: { readOnlyHint: isReadOnlyTool(tool.name), destructiveHint: !isReadOnlyTool(tool.name) },
      }));
    return [...own, ...native];
  }

  private toolsChanged(): void {
    for (const server of this.servers) void server.sendToolListChanged().catch(() => {});
  }

  private define<S extends z.ZodObject>(name: string, description: string, shape: S, hints: 'read' | 'write' | 'danger', run: (args: z.infer<S>) => Promise<CallToolResult>): void {
    const inputSchema = z.toJSONSchema(shape, { io: 'input' }) as Tool['inputSchema'];
    this.definitions.set(name, {
      tool: { name, description, inputSchema, annotations: { readOnlyHint: hints === 'read', destructiveHint: hints === 'danger' } },
      run: async (args) => run(shape.parse(args)),
    });
  }

  private defineTools(): void {
    const { approvals, allowBypass } = this.options;
    const modes = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', ...(allowBypass ? ['bypassPermissions'] : [])] as [string, ...string[]];
    const mode = z.enum(modes).optional().describe("Only if the user asked for one. Defaults to the user's own Claude Code setting.");
    const confirmation = z.string().optional().describe('Leave out on the first call. Pass the code from that call only after the user agreed.');

    this.define('status', 'Show whether a session is loaded, its folder and permission mode, its MCP servers, and any call waiting for the user.', z.object({}), 'read', async () => {
      if (!this.harness) return text('No session is loaded. Ask the user whether to continue a session or create a new one.');
      const h = this.harness;
      if (h.dead) return text(`Session ${h.sessionId} stopped: ${h.dead}\nOnly this session can be loaded again (load_session).`, true);
      const ask = h.pendingPermission;
      return text([
        `Session: ${h.sessionId}`, `Folder: ${h.cwd}`, `Permission mode: ${h.mode}`,
        `MCP servers: ${(await h.mcpServers()).join(', ') || 'none'}`,
        ask ? this.describeAsk(ask) : 'Nothing is waiting for the user.',
      ].join('\n'));
    });

    this.define('list_sessions', "List the user's existing Claude Code sessions, newest first.", z.object({
      folder: z.string().optional().describe('Only sessions of this folder (absolute path).'),
      search: z.string().optional().describe('Only sessions whose title, first prompt, folder or branch contains this text.'),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
    }), 'read', async ({ folder, search, limit, offset }) => {
      const all = await listSessions(folder ? { dir: existingFolder(folder) } : {});
      const needle = search?.toLowerCase();
      const found = needle
        ? all.filter((s) => [s.summary, s.customTitle, s.firstPrompt, s.cwd, s.gitBranch, s.sessionId].some((v) => v?.toLowerCase().includes(needle)))
        : all;
      const page = found.slice(offset, offset + limit);
      if (!page.length) return text('No sessions found.');
      return text(`${found.length} session(s), showing ${offset + 1}-${offset + page.length}.\n\n${page.map(describeSession).join('\n\n')}`);
    });

    this.define('get_session', 'Show details of one Claude Code session and its most recent messages.', z.object({
      session_id: z.string(),
      messages: z.number().int().min(0).max(100).default(10).describe('How many messages to show.'),
      skip: z.number().int().min(0).default(0).describe('Skip this many of the newest messages, to page back.'),
    }), 'read', async ({ session_id, messages, skip }) => {
      const info = await this.sessionInfo(session_id);
      const lines = (await getSessionMessages(session_id, { dir: info.cwd })).map(renderMessage).filter(Boolean);
      const end = Math.max(0, lines.length - skip);
      const shown = lines.slice(Math.max(0, end - messages), end);
      return text(`${describeSession(info)}\n\n${lines.length} message(s) in total.\n\n${shown.join('\n\n')}`);
    });

    this.define('create_session', "Create a new Claude Code session in an existing folder and load it. If the user did not name a folder, ask for the full path first. Cannot create folders. Needs the user's confirmation.", z.object({
      folder: z.string().describe('Absolute path the user gave. It must exist.'),
      name: z.string().trim().min(1).max(200).optional(),
      permission_mode: mode,
      confirmation_code: confirmation,
    }), 'danger', async ({ folder, name, permission_mode, confirmation_code }) => {
      this.assertCanLoad(null);
      const cwd = existingFolder(folder);
      const plan = `Create a new Claude Code session${name ? ` named "${name}"` : ''}\nFolder: ${cwd}\nPermission mode: ${permission_mode ?? "the user's default"}${trustNote(cwd)}`;
      return (await this.confirm(plan, confirmation_code)) ?? this.load({ cwd, name, permissionMode: permission_mode as PermissionMode | undefined });
    });

    this.define('load_session', "Continue an existing Claude Code session. Cannot be switched afterwards. Needs the user's confirmation.", z.object({
      session_id: z.string(),
      permission_mode: mode,
      confirmation_code: confirmation,
    }), 'danger', async ({ session_id, permission_mode, confirmation_code }) => {
      this.assertCanLoad(session_id);
      const info = await this.sessionInfo(session_id);
      if (!info.cwd) throw new Error('This session does not record its folder, so it cannot be loaded.');
      const cwd = existingFolder(info.cwd);
      const recent = Date.now() - info.lastModified < 2 * 60_000 ? '\nWarning: it was active in the last two minutes. If it is open elsewhere, close it there first, or the two will conflict.' : '';
      const plan = `Continue this Claude Code session:\n${describeSession(info)}\nPermission mode: ${permission_mode ?? "the user's default"}${recent}${trustNote(cwd)}`;
      // The age of the session changes between the two calls; the code must not depend on it.
      const action = `load ${session_id} ${permission_mode ?? ''}`;
      return (await this.confirm(plan, confirmation_code, action)) ?? this.load({ cwd, resume: session_id, permissionMode: permission_mode as PermissionMode | undefined });
    });

    this.define('get_guide', 'Read the full guide for the loaded session again: rules, environment, CLAUDE.md, skills and commands.', z.object({}), 'read', async () => text(sessionGuide(this.loaded(), approvals)));

    this.define('rename_session', 'Name or rename the loaded session.', z.object({ name: z.string().trim().min(1).max(200) }), 'write', async ({ name }) => {
      await this.loaded().rename(name);
      return text(`The session is now named "${name}".`);
    });

    this.define('list_commands', "List the slash commands and skills of the loaded session.", z.object({ search: z.string().optional() }), 'read', async ({ search }) => {
      const needle = search?.toLowerCase();
      const lines = this.commands()
        .filter((c) => !needle || `${c.name} ${c.description}`.toLowerCase().includes(needle))
        .map((c) => `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''} — ${oneLine(c.description, 200)}`);
      return text(lines.join('\n') || 'No commands found.');
    });

    this.define('get_command', 'Show the full description, arguments and aliases of one slash command.', z.object({ name: z.string() }), 'read', async ({ name }) => {
      const wanted = name.replace(/^\//, '');
      const command = this.loaded().commands.find((c) => c.name === wanted || c.aliases?.includes(wanted));
      if (!command) throw new Error(`There is no /${wanted} command.`);
      const blocked = command.builtin ? BLOCKED_COMMANDS[command.name] : undefined;
      return text([
        `/${command.name}`,
        `Arguments: ${command.argumentHint || 'none documented'}`,
        command.aliases?.length ? `Aliases: ${command.aliases.map((a) => `/${a}`).join(', ')}` : '',
        `Source: ${command.builtin ? 'built into Claude Code' : 'user, project, plugin or MCP server'}`,
        blocked ? `Not available in DuetCode: ${blocked}.` : '',
        '', command.description,
      ].filter((line, i) => line || i === 5).join('\n'));
    });

    this.define('run_command', 'Run a slash command, only when the user asked for it, for example by writing "/name args". Returns either its output or instructions for you to carry out.', z.object({
      command: z.string().describe('The command as the user wrote it, for example "/example example_works".'),
    }), 'danger', async ({ command }) => {
      const match = command.trim().match(/^\/?(\S+)\s*([\s\S]*)$/);
      if (!match) throw new Error('Give a command, for example "/example example_works".');
      const outcome = await this.loaded().runCommand(match[1], match[2]);
      if (outcome.kind === 'call') return this.render(outcome.outcome, `Instructions of /${match[1]}. Carry them out:`);
      if (outcome.kind === 'output') return text(`Output of /${match[1]}:\n\n${outcome.text}`);
      return text(`/${match[1]} expanded to these instructions. Carry them out:\n\n${outcome.text}`);
    });

    this.define('list_tools', "List Claude Code's tools and the user's MCP tools with their input schemas. Use it when they are missing from your own tool list.", z.object({
      names: z.array(z.string()).optional().describe('Return full descriptions and schemas of these tools. Leave out for an overview.'),
    }), 'read', async ({ names }) => {
      const { tools } = this.loaded();
      if (!names?.length) return text(tools.map((t) => `${t.name} — ${oneLine(t.description ?? '', 150)}`).join('\n'));
      return text(names.map((name) => {
        const tool = tools.find((t) => t.name === name);
        return tool ? `# ${name}\n${tool.description}\n\nInput schema:\n${JSON.stringify(tool.input_schema)}` : `# ${name}\nUnknown tool.`;
      }).join('\n\n'));
    });

    this.define('call_tool', "Run one of Claude Code's tools or the user's MCP tools by name. Same effect as calling the tool directly.", z.object({
      name: z.string(),
      arguments: z.record(z.string(), z.unknown()).default({}),
    }), 'danger', ({ name, arguments: args }) => this.callNative(name, args));

    this.define('wait_for_call', 'Wait for a call that is still running, or that waits for permission in the terminal, and get its result.', z.object({ call_id: z.string() }), 'read', async ({ call_id }) => this.render(await this.loaded().waitForCall(call_id)));

    this.define('cancel_call', 'Stop the call that is running or waiting for permission.', z.object({}), 'write', async () => text(await this.loaded().cancel()));

    if (approvals === 'chat') {
      this.define('resolve_permission', "Pass on the user's answer to a permission request. Only after the user answered in this chat. Never decide for them.", z.object({
        permission_id: z.string(),
        decision: z.enum(['allow_once', 'allow_session', 'deny']).describe('allow_session: only if the user said not to ask again.'),
        message: z.string().optional().describe('What the user said, if they declined with a reason.'),
      }), 'danger', async ({ permission_id, decision, message }) =>
        this.render(await this.loaded().resolvePermission(permission_id, decision === 'allow_once' ? 'allow' : decision, message)));
    }

    this.define('set_permission_mode', "Change the permission mode, only when the user asks for it. Needs the user's confirmation.", z.object({
      mode: z.enum(modes),
      confirmation_code: confirmation,
    }), 'danger', async (args) => {
      const harness = this.loaded();
      const plan = `Change the permission mode from ${harness.mode} to ${args.mode}\n${MODE_NOTES[args.mode] ?? ''}`;
      return (await this.confirm(plan, args.confirmation_code, `mode ${args.mode}`)) ?? text(`The permission mode is now ${await harness.setMode(args.mode as PermissionMode)}.`);
    });
  }

  // ---- helpers -----------------------------------------------------------

  private loaded(): Harness {
    if (!this.harness) throw new Error(this.loading ? 'The session is still loading. Try again shortly.' : 'No session is loaded. Ask the user whether to continue a session or create a new one.');
    return this.harness;
  }

  private commands() {
    return this.loaded().commands.filter((c) => !(c.builtin && c.name in BLOCKED_COMMANDS));
  }

  private assertCanLoad(id: string | null): void {
    if (this.loading) throw new Error('A session is already loading.');
    if (this.harness && !this.harness.dead) throw new Error(`Session ${this.harness.sessionId} is loaded and cannot be switched. To use another one, the user has to restart DuetCode.`);
    if (this.lockedTo && this.lockedTo !== id) throw new Error(`This DuetCode belongs to session ${this.lockedTo}. Load that one again, or have the user restart DuetCode.`);
  }

  private async sessionInfo(id: string): Promise<SDKSessionInfo> {
    const info = /^[0-9a-f-]{36}$/i.test(id) ? await getSessionInfo(id) : undefined;
    if (!info) throw new Error(`There is no session ${id}. Use list_sessions to find it.`);
    return info;
  }

  private async load(target: { cwd: string; resume?: string; name?: string; permissionMode?: PermissionMode }): Promise<CallToolResult> {
    this.assertCanLoad(target.resume ?? null);
    this.loading = true;
    try {
      const { claudePath, allowBypass, waitMs, log, approvals } = this.options;
      const harness = await Harness.start({ ...target, claudePath, allowBypass, waitMs, log, returnAsks: approvals === 'chat' });
      harness.onToolsChanged = () => this.toolsChanged();
      if (approvals === 'local') {
        harness.onPermission = (ask) => void this.options.askLocally(this.describeAsk(ask)).then((yes) =>
          harness.resolvePermission(ask.id, yes ? 'allow' : 'deny')).catch(() => {});
      }
      this.harness = harness;
      this.lockedTo = harness.sessionId;
      log(`session ${harness.sessionId} loaded in ${harness.cwd} (${harness.mode})`);
      this.toolsChanged();
      return text(sessionGuide(harness, approvals));
    } finally {
      this.loading = false;
    }
  }

  /** Returns a reply to send back when the action must not run yet, or null when it is confirmed. */
  private async confirm(plan: string, code: string | undefined, action = plan): Promise<CallToolResult | null> {
    const entry = code ? this.confirmations.get(code) : undefined;
    if (entry && entry.action === action && entry.expires > Date.now()) {
      this.confirmations.delete(code!);
      if (this.options.approvals === 'local' && !(await this.options.askLocally(plan))) return text('The user declined this in the terminal.', true);
      return null;
    }
    for (const [key, value] of this.confirmations) if (value.expires <= Date.now()) this.confirmations.delete(key);
    const fresh = randomBytes(4).toString('hex');
    this.confirmations.set(fresh, { action, expires: Date.now() + CONFIRM_TTL_MS });
    return text(`${code ? 'That confirmation code does not match this request.\n\n' : ''}NOT DONE YET. Show this to the user and ask whether to go ahead:\n\n${plan}\n\nIf they agree, call this tool again with the same arguments and confirmation_code "${fresh}".`);
  }

  private async callNative(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    return this.render(await this.loaded().callTool(name, args));
  }

  private render(outcome: Outcome, heading?: string): CallToolResult {
    if (outcome.kind === 'permission') return text(`${this.describeAsk(outcome.ask)}\nCall id: ${outcome.callId}`);
    if (outcome.kind === 'running') return text(`${outcome.tool} is still running. Call wait_for_call with call_id "${outcome.callId}".`);
    const content = outcome.content.map(toMcp);
    if (heading && !outcome.isError) content.unshift({ type: 'text', text: heading });
    return { content: truncate(content), isError: outcome.isError };
  }

  private describeAsk(ask: PermissionAsk): string {
    const detail = `${ask.tool} needs the user's permission.\n${ask.reason ? `Reason: ${ask.reason}\n` : ''}Input: ${JSON.stringify(ask.input, null, 2)}`;
    if (this.options.approvals === 'local') return `${detail}\nThe user is asked in the terminal where DuetCode runs.`;
    return `PERMISSION REQUIRED (not run yet)\n${detail}\n\nShow this to the user and ask. Then call resolve_permission with permission_id "${ask.id}" and their answer.${ask.canAllowForSession ? '' : ' It can only be allowed once.'}`;
  }
}

const MODE_NOTES: Record<string, string> = {
  acceptEdits: 'File edits in the project then run without asking.',
  auto: 'A classifier then decides instead of the user. Its requests use the normal Claude Code plan limits, not Duet credit.',
  dontAsk: 'Anything not already allowed is then refused without asking.',
  bypassPermissions: 'WARNING: every call then runs without any check.',
};

function trustNote(folder: string): string {
  return isTrusted(folder)
    ? ''
    : '\nWarning: the user has not trusted this folder in Claude Code yet. Loading it runs the hooks and may start the MCP servers its files define. Go ahead only if they trust its contents.';
}

function text(value: string, isError = false): CallToolResult {
  return { content: truncate([{ type: 'text', text: value }]), isError };
}

function toMcp(block: ApiBlock): CallToolResult['content'][number] {
  if (block.type === 'text') return { type: 'text', text: block.text };
  if (block.type === 'image' && block.source?.type === 'base64') return { type: 'image', data: block.source.data, mimeType: block.source.media_type };
  return { type: 'text', text: `[${block.type} content that cannot be shown here]` };
}

function truncate(content: CallToolResult['content']): CallToolResult['content'] {
  let left = MAX_RESULT_CHARS;
  return content.map((block) => {
    if (block.type !== 'text') return block;
    const size = block.text.length;
    const kept = size <= left ? block.text : `${block.text.slice(0, left)}\n[${size - left} more characters cut. Ask for a smaller part.]`;
    left = Math.max(0, left - size);
    return { ...block, text: kept };
  });
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function describeSession(info: SDKSessionInfo): string {
  return [
    oneLine(info.customTitle ?? info.summary, 120), `  id: ${info.sessionId}`, `  folder: ${info.cwd ?? 'unknown'}`,
    `  last active: ${new Date(info.lastModified).toISOString()}`, info.gitBranch ? `  branch: ${info.gitBranch}` : '',
    info.firstPrompt ? `  first prompt: ${oneLine(info.firstPrompt, 200)}` : '',
  ].filter(Boolean).join('\n');
}

function renderMessage(entry: { type: string; message: unknown }): string {
  const content = (entry.message as { content?: string | ApiBlock[] } | undefined)?.content;
  if (!content) return '';
  const calls = Array.isArray(content) ? content.filter((b) => b.type === 'tool_use').map((b) => `[${b.name} ${oneLine(JSON.stringify(b.input), 200)}]`) : [];
  const body = [blocksText(content).trim(), ...calls].filter(Boolean).join('\n');
  return body && `${entry.type}: ${body.length > 2000 ? `${body.slice(0, 2000)}…` : body}`;
}
