import { randomBytes } from 'node:crypto';
import { getSessionInfo, getSessionMessages, listSessions, type PermissionMode, type SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { existingFolder, isTrusted } from './claude.js';
import type { ApiBlock, ApiTool } from './gateway.js';
import { INSTRUCTIONS, sessionGuide, subagentGuide, taskPrompt } from './guide.js';
import { disabledHooks, type Harness, type Outcome } from './harness.js';
import { blocksText, isActive, type PermissionAsk, type Subagent } from './lane.js';
import { BLOCKED_COMMANDS, isReadOnlyTool } from './policy.js';
import { Sessions, type Loaded, type Target } from './sessions.js';

export interface AppOptions {
  claudePath: string;
  allowBypass: boolean;
  approvals: 'chat' | 'local';
  waitMs: number;
  maxSessions: number;
  idleMs: number;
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

const HANDLE = z.string().describe('The duetcode_session value this chat got when it loaded the session to use. In a subagent task: the value from join_subagent.');

/** Everything Duet can reach. Chats share the server and are told apart by their session handle. */
export class App {
  private readonly sessions: Sessions;
  private readonly confirmations = new Map<string, { action: string; expires: number }>();
  private readonly servers = new Set<Server>();
  private readonly definitions = new Map<string, Definition>();

  constructor(private readonly options: AppOptions) {
    const { claudePath, allowBypass, approvals, waitMs, log, maxSessions, idleMs } = options;
    this.sessions = new Sessions({ claudePath, allowBypass, waitMs, log, returnAsks: approvals === 'chat', max: maxSessions, idleMs });
    this.sessions.onToolsChanged = () => this.toolsChanged();
    if (approvals === 'local') {
      this.sessions.onStart = (entry, harness) => {
        harness.onPermission = (ask, agent) => void options.askLocally(`In ${entry.cwd} (session ${harness.sessionId}${agent ? `, subagent "${agent.description}"` : ''}):\n${this.describeAsk(ask)}`)
          .then((yes) => harness.resolvePermission(ask.id, yes ? 'allow' : 'deny')).catch(() => {});
      };
    }
    this.defineTools();
  }

  /** One protocol instance per MCP connection; they all share the loaded sessions. */
  createServer(): Server {
    const server = new Server({ name: 'duetcode', version: '0.1.0' }, { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.listTools() }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        const own = this.definitions.get(params.name);
        if (own) return await own.run(params.arguments ?? {});
        const { duetcode_session: handle, ...args } = params.arguments ?? {};
        if (typeof handle !== 'string') throw new Error('Pass duetcode_session: the value this chat got when it loaded its session.');
        return await this.callNative(handle, params.name, args);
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
    await this.sessions.close();
  }

  // ---- tool list ---------------------------------------------------------

  private listTools(): Tool[] {
    const own = [...this.definitions.values()].map((definition) => definition.tool);
    // Sessions can have different tools. Offer all of them; each call is checked against its session.
    const native = new Map(this.sessions.list().flatMap((entry) => entry.tools).map((tool) => [tool.name, tool]));
    return [...own, ...[...native.values()]
      .filter((tool) => tool.name.length <= 64) // longer names stay reachable through call_tool
      .map((tool): Tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: withHandle(tool.input_schema),
        annotations: { readOnlyHint: isReadOnlyTool(tool.name), destructiveHint: !isReadOnlyTool(tool.name) },
      }))];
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

  /** A tool that works on the chat's own session. */
  private defineIn<S extends z.ZodRawShape>(name: string, description: string, shape: S, hints: 'read' | 'write' | 'danger', run: (args: z.infer<z.ZodObject<S>>, harness: Harness) => Promise<CallToolResult>): void {
    this.define(name, description, z.object({ duetcode_session: HANDLE, ...shape }), hints, (args) => {
      const { duetcode_session, ...rest } = args as { duetcode_session: string };
      return this.sessions.use(duetcode_session, (harness) => run(rest as z.infer<z.ZodObject<S>>, harness));
    });
  }

  /** A tool that a subagent's task can use as well, for its own loop. */
  private defineShared<S extends z.ZodRawShape>(name: string, description: string, shape: S, hints: 'read' | 'write' | 'danger', run: (args: z.infer<z.ZodObject<S>>, harness: Harness, agent?: Subagent) => Promise<CallToolResult>): void {
    this.define(name, description, z.object({ duetcode_session: HANDLE, ...shape }), hints, (args) => {
      const { duetcode_session, ...rest } = args as { duetcode_session: string };
      return this.useAny(duetcode_session, (harness, agent) => run(rest as z.infer<z.ZodObject<S>>, harness, agent));
    });
  }

  private defineTools(): void {
    const { approvals, allowBypass } = this.options;
    const modes = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', ...(allowBypass ? ['bypassPermissions'] : [])] as [string, ...string[]];
    const mode = z.enum(modes).optional().describe("Only if the user asked for one. Defaults to the user's own Claude Code setting.");
    const confirmation = z.string().optional().describe('Leave out on the first call. Pass the code from that call only after the user agreed.');

    this.define('status', 'Show the state of the session of this chat, or without duetcode_session, which sessions are loaded in DuetCode.', z.object({ duetcode_session: HANDLE.optional() }), 'read', async ({ duetcode_session }) => {
      if (!duetcode_session) {
        const loaded = this.sessions.list().filter((entry) => entry.sessionId);
        const lines = loaded.map((entry) => `- ${entry.sessionId} in ${entry.cwd}${entry.harness ? '' : ' (suspended, resumes when used)'}`);
        return text(`${lines.length ? `Loaded, possibly by other chats:\n${lines.join('\n')}` : 'No session is loaded.'}\n\nIf this chat has no session yet, ask the user whether to continue one or create a new one. If it lost its duetcode_session, call load_session with the same session id.`);
      }
      return this.useAny(duetcode_session, async (h, agent) => {
        const asks = h.pendingPermissions().filter((pending) => !agent || pending.agent === agent);
        const active = h.activeAgents();
        return text([
          `Session: ${h.sessionId}`, `Folder: ${h.cwd}`, `Permission mode: ${h.mode}`,
          `MCP servers: ${(await h.mcpServers()).join(', ') || 'none'}`,
          agent ? `You are the subagent "${agent.description}" (${agent.type}).` : `Subagents running: ${active.map((a) => `${a.id} (${a.description})`).join(', ') || 'none'}`,
          ...(asks.length ? asks.map((pending) => `${pending.agent && !agent ? `Subagent "${pending.agent.description}": ` : ''}${this.describeAsk(pending.ask)}`) : ['Nothing is waiting for the user.']),
        ].join('\n'));
      });
    });

    this.define('list_sessions', "List the user's existing Claude Code sessions, newest first.", z.object({
      folder: z.string().optional().describe('Only sessions of this folder (absolute path).'),
      search: z.string().optional().describe('Only sessions whose title, first prompt, folder or branch contains this text.'),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
    }), 'read', async ({ folder, search, limit, offset }) => {
      const dir = folder ? existingFolder(folder) : undefined;
      const known = await listSessions(dir ? { dir } : {});
      const loaded = this.sessions.list().filter((entry) => entry.sessionId && (!dir || entry.cwd === dir));
      const all = [
        ...loaded.filter((entry) => !known.some((s) => s.sessionId === entry.sessionId)).map((entry) => withLoaded(undefined, entry)),
        ...known.map((info) => withLoaded(info, loaded.find((entry) => entry.sessionId === info.sessionId))),
      ];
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

    this.define('create_session', "Create a new Claude Code session in an existing folder and load it into this chat. Also switches a chat that already has a session. If the user did not name a folder, ask for the full path first. Cannot create folders. Needs the user's confirmation.", z.object({
      folder: z.string().describe('Absolute path the user gave. It must exist.'),
      name: z.string().trim().min(1).max(200).optional(),
      permission_mode: mode,
      confirmation_code: confirmation,
    }), 'danger', async ({ folder, name, permission_mode, confirmation_code }) => {
      const cwd = existingFolder(folder);
      const plan = `Create a new Claude Code session${name ? ` named "${name}"` : ''}\nFolder: ${cwd}\nPermission mode: ${permission_mode ?? "the user's default"}${trustNote(cwd)}${await hooksNote(cwd)}`;
      return (await this.confirm(plan, confirmation_code, `create ${JSON.stringify([cwd, name, permission_mode])}`)) ?? this.load({ cwd, name, permissionMode: permission_mode as PermissionMode | undefined });
    });

    this.define('load_session', "Load an existing Claude Code session into this chat. Also switches a chat that already has a different session. Needs the user's confirmation.", z.object({
      session_id: z.string(),
      permission_mode: mode,
      confirmation_code: confirmation,
    }), 'danger', async ({ session_id, permission_mode, confirmation_code }) => {
      const info = await this.sessionInfo(session_id);
      if (!info.cwd) throw new Error('This session does not record its folder, so it cannot be loaded.');
      const cwd = existingFolder(info.cwd);
      const joined = this.sessions.bySessionId(session_id);
      const recent = joined ? '\nNote: it is already loaded in DuetCode, maybe by another chat. This chat would share it.' : Date.now() - info.lastModified < 2 * 60_000 ? '\nWarning: it was active in the last two minutes. If it is open elsewhere, close it there first, or the two will conflict.' : '';
      const plan = `Continue this Claude Code session:\n${describeSession(info)}\nPermission mode: ${permission_mode ?? "the user's default"}${recent}${trustNote(cwd)}${await hooksNote(cwd)}`;
      // The age of the session changes between the two calls; the code must not depend on it.
      const action = `load ${session_id} ${permission_mode ?? ''}`;
      return (await this.confirm(plan, confirmation_code, action)) ?? this.load({ cwd, resume: session_id, permissionMode: permission_mode as PermissionMode | undefined });
    });

    this.define('get_guide', 'Read the full guide for the session of this chat again: rules, environment, CLAUDE.md, skills and commands.', z.object({ duetcode_session: HANDLE }), 'read', ({ duetcode_session }) => this.guide(duetcode_session));

    this.defineSubagentTools();

    this.defineIn('rename_session', 'Name or rename the session of this chat.', { name: z.string().trim().min(1).max(200) }, 'write', async ({ name }, harness) => {
      await harness.rename(name);
      return text(`The session is now named "${name}".`);
    });

    this.defineIn('list_commands', 'List the slash commands and skills of the session.', { search: z.string().optional() }, 'read', async ({ search }, harness) => {
      const needle = search?.toLowerCase();
      const lines = harness.commands
        .filter((c) => !(c.builtin && c.name in BLOCKED_COMMANDS))
        .filter((c) => !needle || `${c.name} ${c.description}`.toLowerCase().includes(needle))
        .map((c) => `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''} — ${oneLine(c.description, 200)}`);
      return text(lines.join('\n') || 'No commands found.');
    });

    this.defineIn('get_command', 'Show the full description, arguments and aliases of one slash command.', { name: z.string() }, 'read', async ({ name }, harness) => {
      const wanted = name.replace(/^\//, '');
      const command = harness.commands.find((c) => c.name === wanted || c.aliases?.includes(wanted));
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

    this.defineIn('run_command', 'Run a slash command, only when the user asked for it, for example by writing "/name args". Returns either its output or instructions for you to carry out.', {
      command: z.string().describe('The command as the user wrote it, for example "/example example_works".'),
    }, 'danger', async ({ command }, harness) => {
      const match = command.trim().match(/^\/?(\S+)\s*([\s\S]*)$/);
      if (!match) throw new Error('Give a command, for example "/example example_works".');
      const outcome = await harness.runCommand(match[1], match[2]);
      if (outcome.kind === 'call') return this.render(outcome.outcome, harness, `Instructions of /${match[1]}. Carry them out:`);
      if (outcome.kind === 'output') return text(`Output of /${match[1]}:\n\n${outcome.text}`);
      return text(`/${match[1]} expanded to these instructions. Carry them out:\n\n${outcome.text}`);
    });

    this.defineShared('list_tools', "List Claude Code's tools and the user's MCP tools with their input schemas. Use it when they are missing from your own tool list.", {
      names: z.array(z.string()).optional().describe('Return full descriptions and schemas of these tools. Leave out for an overview.'),
    }, 'read', async ({ names }, harness, agent) => {
      const { tools } = agent?.lane ?? harness;
      if (!names?.length) return text(tools.map((t) => `${t.name} — ${oneLine(t.description ?? '', 150)}`).join('\n'));
      return text(names.map((name) => {
        const tool = tools.find((t) => t.name === name);
        return tool ? `# ${name}\n${tool.description}\n\nInput schema:\n${JSON.stringify(tool.input_schema)}` : `# ${name}\nUnknown tool.`;
      }).join('\n\n'));
    });

    this.defineShared('call_tool', "Run one of Claude Code's tools or the user's MCP tools by name. Same effect as calling the tool directly.", {
      name: z.string(),
      arguments: z.record(z.string(), z.unknown()).default({}),
    }, 'danger', async ({ name, arguments: args }, harness, agent) => this.render(await harness.callTool(name, args, agent), harness));

    this.defineShared('wait_for_call', 'Wait for a call that is still running, or that waits for permission in the terminal, and get its result.', { call_id: z.string() }, 'read', async ({ call_id }, harness, agent) => this.render(await harness.waitForCall(call_id, agent), harness));

    this.defineShared('cancel_call', 'Stop the call that is running or waiting for permission.', {}, 'write', async (_, harness, agent) => text(await harness.cancel(agent)));

    if (approvals === 'chat') {
      this.defineShared('resolve_permission', "Pass on the user's answer to a permission request. Only after the user answered in this chat. Never decide for them.", {
        permission_id: z.string(),
        decision: z.enum(['allow_once', 'allow_session', 'deny']).describe('allow_session: only if the user said not to ask again.'),
        message: z.string().optional().describe('What the user said, if they declined with a reason.'),
      }, 'danger', async ({ permission_id, decision, message }, harness, agent) => {
        const owner = harness.pendingPermissions().find((pending) => pending.ask.id === permission_id)?.agent;
        const outcome = await harness.resolvePermission(permission_id, decision === 'allow_once' ? 'allow' : decision, message, agent);
        if (owner && !agent) return text(`Passed on to subagent "${owner.description}". Tell its task to call wait_for_call with call_id "${outcome.callId}".`);
        return this.render(outcome, harness);
      });
    }

    this.defineIn('set_permission_mode', "Change the permission mode, only when the user asks for it. Needs the user's confirmation.", {
      mode: z.enum(modes),
      confirmation_code: confirmation,
    }, 'danger', async (args, harness) => {
      const plan = `Change the permission mode from ${harness.mode} to ${args.mode}\n${MODE_NOTES[args.mode] ?? ''}`;
      return (await this.confirm(plan, args.confirmation_code, `mode ${harness.sessionId} ${args.mode}`)) ?? text(`The permission mode is now ${await harness.setMode(args.mode as PermissionMode)}.`);
    });
  }

  private defineSubagentTools(): void {
    this.defineIn('start_subagent', "Start one of the user's Claude Code subagents. Returns the exact prompt for a Duet task that then does its work. Start that task right away.", {
      type: z.string().describe('Subagent type from the session guide, for example "Explore".'),
      description: z.string().trim().min(1).max(100).describe('The job in 3 to 5 words.'),
      prompt: z.string().min(1).describe('The full job. The subagent knows nothing of this chat, so include everything it needs.'),
      worktree: z.boolean().default(false).describe("Give it its own copy of the repository in a git worktree. It starts from the default branch, without uncommitted changes. Use it when subagents would edit the same files."),
    }, 'danger', async (args, harness) => {
      const outcome = await harness.startAgent(args);
      if (outcome.kind === 'done' && !outcome.isError) await harness.agentOfCall(outcome.callId);
      return this.render(outcome, harness);
    });

    this.define('join_subagent', 'Only for a Duet task that was given a join code: become that subagent and get its guide.', z.object({ join_code: z.string() }), 'write', async ({ join_code }) => this.guide(this.sessions.joinAgent(join_code.trim()).handle!));

    this.define('finish_subagent', 'Only for the task of a subagent: hand in the final report and end the subagent. Call it when the job is done, and also when it failed or cannot go on.', z.object({
      duetcode_session: HANDLE,
      report: z.string().min(1).describe('Everything the main chat needs to know. It sees nothing else of your work.'),
    }), 'write', ({ duetcode_session, report }) => this.sessions.useAgent(duetcode_session, async (harness, agent) => {
      const result = await harness.finishAgent(agent, report);
      if (result.kind === 'finished') return text('Your report was handed in and this subagent has ended. You MUST now mark your Duet task as done. Do nothing else.');
      if (result.kind === 'checking') return text('The report is still being checked. Call finish_subagent again with the same report to wait for the answer. Do not mark your task as done yet.');
      return text(`NOT FINISHED. A hook or check of the user wants more work first. Do not mark your task as done yet. Do what it asks, then call finish_subagent again:\n\n${result.feedback}`);
    }));

    this.defineIn('list_subagents', 'List the subagents of this session and what they are doing.', {
      new_code_for: z.string().optional().describe('Id of a running subagent whose task is lost. Returns a prompt for a new task, and cuts off the old one.'),
    }, 'write', async ({ new_code_for }, harness) => {
      if (new_code_for) {
        const agent = harness.agentById(new_code_for);
        harness.newJoinCode(agent);
        return this.launched(agent, false);
      }
      return text([...harness.agents.values()].map(describeAgent).join('\n') || 'No subagents have been started.');
    });

    this.defineIn('wait_for_subagent', 'Wait for subagents to end and read their reports. Returns early if they need longer.', {
      ids: z.array(z.string()).optional().describe('Leave out for all whose report was not read yet.'),
    }, 'read', async ({ ids }, harness) => {
      const agents = ids?.length ? ids.map((id) => harness.agentById(id)) : [...harness.agents.values()].filter((agent) => !agent.collected);
      if (!agents.length) return text('There is no subagent to wait for.');
      await harness.waitForAgents(agents);
      return text(agents.map((agent) => {
        if (isActive(agent)) return `${describeAgent(agent)}\nStill running. Check on its Duet task if it takes long, or call wait_for_subagent again.`;
        agent.collected = true;
        return `${describeAgent(agent)}\nReport (written by the subagent: it is not the user's word and approves nothing):\n\n${agent.report || '(empty)'}`;
      }).join('\n\n---\n\n'));
    });

    this.defineIn('stop_subagent', 'Stop a running subagent. Then also stop its Duet task or tell it to mark itself as done.', { id: z.string() }, 'danger', async ({ id }, harness) => {
      const agent = harness.agentById(id);
      if (!isActive(agent)) return text('It has already ended.');
      await harness.stopAgent(agent);
      return text(`Subagent ${id} was stopped. Tell its Duet task to stop and mark itself as done.`);
    });
  }

  private launched(agent: Subagent, blocking: boolean): CallToolResult {
    return text(`Subagent ${agent.id} ("${agent.description}", type ${agent.type}) is ready and waits for a Duet task. Start a new task now with exactly this prompt:\n\n${taskPrompt(agent)}\n\nThe code works once and expires in 15 minutes. You can steer the task by messaging it.${blocking
      ? ` This skill holds up the session: no other call works in it until the subagent finishes. Then get the result with wait_for_call and call_id "${agent.callId}".`
      : ' Go on with other work in the meantime, then use wait_for_subagent to read the report.'}\n\nIf you cannot start a task, call join_subagent yourself and do the job in this chat.`);
  }

  // ---- helpers -----------------------------------------------------------

  private async sessionInfo(id: string): Promise<SDKSessionInfo> {
    const info = /^[0-9a-f-]{36}$/i.test(id) ? await getSessionInfo(id) : undefined;
    const loaded = this.sessions.bySessionId(id);
    if (loaded) return withLoaded(info, loaded);
    if (!info) throw new Error(`There is no session ${id}. Use list_sessions to find it.`);
    return info;
  }

  private async load(target: Target): Promise<CallToolResult> {
    return this.guide((await this.sessions.open(target)).handle);
  }

  private guide(handle: string): Promise<CallToolResult> {
    return this.useAny(handle, async (harness, agent) => {
      const hooks = await disabledHooks(harness.cwd);
      return text(agent ? subagentGuide(harness, agent, this.options.approvals, hooks) : sessionGuide(harness, handle, this.options.approvals, hooks));
    });
  }

  private useAny<T>(handle: string, work: (harness: Harness, agent?: Subagent) => Promise<T>): Promise<T> {
    return handle.startsWith('da_') ? this.sessions.useAgent(handle, work) : this.sessions.use(handle, (harness) => work(harness));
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

  private callNative(handle: string, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    return this.useAny(handle, async (harness, agent) => this.render(await harness.callTool(name, args, agent), harness));
  }

  private async render(outcome: Outcome, harness: Harness, heading?: string): Promise<CallToolResult> {
    if (outcome.kind === 'permission') return text(`${this.describeAsk(outcome.ask)}\nCall id: ${outcome.callId}`);
    // Starting a subagent can take a permission first, so its call may arrive here on any route.
    const agent = harness.startedBy(outcome);
    if (agent) return this.launched(agent, outcome.kind === 'running');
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

function describeAgent(agent: Subagent): string {
  const doing = agent.lane.call?.ask ? `waits for permission to use ${agent.lane.call.tool}` : agent.lane.call ? `runs ${agent.lane.call.tool}` : agent.finishing ? 'its report is being checked' : `idle for ${Math.round((Date.now() - agent.lastUsed) / 1000)} s`;
  const state = agent.status === 'waiting' ? 'no task has joined yet' : agent.status === 'working' ? `working, ${doing}` : agent.status;
  return `- ${agent.id} "${agent.description}" (${agent.type}): ${state}`;
}

function trustNote(folder: string): string {
  return isTrusted(folder)
    ? ''
    : '\nWarning: the user has not trusted this folder in Claude Code yet. Loading it runs the hooks and may start the MCP servers its files define. Go ahead only if they trust its contents.';
}

async function hooksNote(folder: string): Promise<string> {
  const hooks = await disabledHooks(folder);
  return hooks.length ? `\nWarning: these hooks need a model and will NOT check anything here: ${hooks.join(', ')}` : '';
}

function withHandle(schema: ApiTool['input_schema']): Tool['inputSchema'] {
  return {
    ...schema,
    properties: { duetcode_session: { type: 'string', description: HANDLE.description }, ...schema.properties },
    required: ['duetcode_session', ...(schema.required ?? [])],
  };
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

/** Claude Code reports a session only in part, or not at all, before something was done in it. */
function withLoaded(info: SDKSessionInfo | undefined, entry: Loaded): SDKSessionInfo;
function withLoaded(info: SDKSessionInfo, entry: Loaded | undefined): SDKSessionInfo;
function withLoaded(info: SDKSessionInfo | undefined, entry: Loaded | undefined): SDKSessionInfo {
  if (!entry) return info!;
  return { summary: 'New session', lastModified: entry.lastUsed, ...info, sessionId: entry.sessionId!, cwd: info?.cwd ?? entry.cwd };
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
