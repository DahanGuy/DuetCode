import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  filterEscalatingDefaultMode, query, renameSession, resolveSettings,
  type CanUseTool, type PermissionMode, type PermissionUpdate, type Query, type SDKMessage, type SDKUserMessage, type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import { Gateway, MAIN_MARKER, token, type ApiBlock, type ApiMessage, type ApiTool, type MainRequest, type SideRequest } from './gateway.js';
import { BLOCKED_COMMANDS, HIDDEN_TOOLS } from './policy.js';

export interface PermissionAsk {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
  canAllowForSession: boolean;
}

export type Outcome =
  | { kind: 'done'; callId: string; content: ApiBlock[]; isError: boolean }
  | { kind: 'permission'; callId: string; ask: PermissionAsk }
  | { kind: 'running'; callId: string; tool: string };

export type CommandOutcome = { kind: 'output'; text: string } | { kind: 'prompt'; text: string } | { kind: 'call'; outcome: Outcome };

export interface HarnessOptions {
  claudePath: string;
  cwd: string;
  resume?: string;
  name?: string;
  permissionMode?: PermissionMode;
  allowBypass: boolean;
  /** Report a permission request to the caller at once, instead of waiting for it to be answered. */
  returnAsks: boolean;
  /** How long one MCP request may wait before the call is reported as still running. */
  waitMs: number;
  log: (line: string) => void;
}

interface Call {
  id: string;
  tool: string;
  result?: { content: ApiBlock[]; isError: boolean };
  ask?: PermissionAsk;
  decide?: (decision: 'allow' | 'allow_session' | 'deny', message?: string) => void;
  backgrounded?: boolean;
  /** A `prompt` or `agent` hook wanted to judge this call and was refused. */
  hookSkipped?: boolean;
  /** Instructions of a skill that asked for a subagent. */
  forked?: string;
}

const ATTACH_NOTE =
  'DuetCode attached. Claude Duet is now operating this session\'s tools remotely. This notice was written by DuetCode, not typed by the user.';
const HAND_BACK = '(Control returned to Claude Duet.)';
const HOOK_SKIPPED = '[DuetCode: a `prompt` or `agent` hook applies to this call. Hooks of these types are disabled here, so it did not check the call. Tell the user once.]';
const OPEN_TIMEOUT_MS = 60_000;
const CLOSE_GRACE_MS = 3_000;

/** One Claude Code session whose tools are driven from outside. */
export class Harness {
  readonly sessionId: string;
  readonly cwd: string;
  mode: PermissionMode;
  tools: ApiTool[] = [];
  commands: SlashCommand[] = [];
  /** Environment, CLAUDE.md, skills and hook output that Claude Code put in front of its model. */
  context = '';
  dead: string | null = null;
  onToolsChanged: () => void = () => {};
  onPermission: (ask: PermissionAsk) => void = () => {};

  private q!: Query;
  private process: ChildProcess | null = null;
  private readonly input: SDKUserMessage[] = [];
  private wakeInput: () => void = () => {};
  private closed = false;
  private readonly listeners = new Set<() => void>();
  private lastMain: MainRequest | null = null;
  private mainCount = 0;
  private resultCount = 0;
  private lastError = '';
  private localOutput: string[] = [];
  private call: Call | null = null;
  private readonly finished = new Map<string, Call>();
  private lock: Promise<unknown> = Promise.resolve();
  private keepHooksForSkillShell = false;
  private backgroundTasks = 0;

  private constructor(private readonly options: HarnessOptions, private readonly gateway: Gateway) {
    this.sessionId = options.resume ?? randomUUID();
    this.cwd = options.cwd;
    this.mode = options.permissionMode ?? 'default';
    gateway.onMain = (request) => this.onMain(request);
    gateway.onSide = (request) => this.onSide(request);
  }

  static async start(options: HarnessOptions): Promise<Harness> {
    const settings = await resolveSettings({ cwd: options.cwd });
    const env = { ...process.env, ...(settings.effective.env ?? {}) } as Record<string, string | undefined>;
    for (const provider of ['BEDROCK', 'VERTEX', 'FOUNDRY', 'MANTLE', 'ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD']) {
      if (/^(1|true|yes|on)$/i.test(env[`CLAUDE_CODE_USE_${provider}`] ?? '')) {
        throw new Error(`This Claude Code install uses ${provider}, which DuetCode does not support. It needs a Claude login or an Anthropic API key.`);
      }
    }
    const upstream = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
    const gateway = new Gateway(upstream, options.log);
    const harness = new Harness(options, gateway);
    if (!options.permissionMode) harness.mode = defaultMode(settings, options.allowBypass);
    harness.keepHooksForSkillShell = Boolean((settings.effective.hooks as Record<string, unknown> | undefined)?.PreSkillShellCommand);
    try {
      await harness.boot(await gateway.listen());
      return harness;
    } catch (error) {
      await harness.close();
      throw error;
    }
  }

  private async boot(baseUrl: string): Promise<void> {
    const { options } = this;
    const env: Record<string, string | undefined> = { ...process.env };
    // Drop markers that would make this look like a child of another Claude Code process.
    for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION']) delete env[key];
    const loopEnv = {
      ANTHROPIC_BASE_URL: baseUrl,
      ENABLE_TOOL_SEARCH: 'false',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false', // Duet already has the account's connectors, this server included
      DISABLE_AUTO_COMPACT: '1',
      // The history only goes to the local gateway, so no model's context window applies to it.
      CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '1000000000',
      CLAUDE_CODE_DISABLE_CRON: '1',
      CLAUDE_CODE_MAX_RETRIES: '4', // so it exits soon if DuetCode is killed and the gateway is gone
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      API_TIMEOUT_MS: '2000000000',
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: '2000000000',
      NO_PROXY: withLoopback(env.NO_PROXY ?? env.no_proxy),
      no_proxy: withLoopback(env.no_proxy ?? env.NO_PROXY),
    };
    this.q = query({
      prompt: this.prompts(),
      options: {
        cwd: options.cwd,
        pathToClaudeCodeExecutable: options.claudePath,
        ...(options.resume ? { resume: options.resume } : { sessionId: this.sessionId, ...(options.name ? { title: options.name } : {}) }),
        systemPrompt: MAIN_MARKER,
        // Without this the marker would be recorded as the session's system prompt, or an
        // existing record would be sent in its place.
        extraArgs: { 'system-prompt-snapshot': 'off' },
        settingSources: ['user', 'project', 'local'],
        // Settings files can set env too, and would otherwise win over the process environment.
        settings: { env: loopEnv },
        settingsDelivery: 'initialize', // over stdin: the gateway URL holds a secret
        env: { ...env, ...loopEnv },
        permissionMode: this.mode,
        allowDangerouslySkipPermissions: options.allowBypass,
        disallowedTools: Object.keys(HIDDEN_TOOLS),
        canUseTool: this.canUseTool,
        // Started here rather than by the SDK so that close() can be sure it is gone.
        spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
          const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
          child.stderr.on('data', (data) => options.log(`claude: ${String(data).trimEnd()}`));
          this.process = child;
          return child;
        },
      },
    });
    void this.pump();
    const init = await this.orDead(this.q.initializationResult(), OPEN_TIMEOUT_MS, 'Claude Code did not start in time.');
    this.commands = init.commands;
    await this.mcpSettled();
    await this.openTurn();
    this.context = this.extractContext();
  }

  // ---- public operations -------------------------------------------------

  async callTool(tool: string, input: Record<string, unknown>): Promise<Outcome> {
    if (tool in HIDDEN_TOOLS) throw new Error(`${tool} is not available: ${HIDDEN_TOOLS[tool]}.`);
    const deadline = this.deadline();
    return this.exclusive(deadline, async () => {
      if (!this.gateway.isHeld) await this.openTurn();
      if (!this.tools.some((known) => known.name === tool)) throw new Error(`Unknown tool "${tool}". Use list_tools to see what is available.`);
      // Fail closed: never run a tool unless the user's tool hooks are active.
      await this.setHooks(true);
      const call: Call = { id: `toolu_${token(24)}`, tool };
      this.call = call;
      this.gateway.emitToolUse(call.id, tool, input);
      return this.settle(call, deadline);
    });
  }

  async waitForCall(callId: string): Promise<Outcome> {
    return this.settle(this.findCall(callId), this.deadline());
  }

  async resolvePermission(askId: string, decision: 'allow' | 'allow_session' | 'deny', message?: string): Promise<Outcome> {
    const call = this.call;
    if (!call?.ask || call.ask.id !== askId || !call.decide) throw new Error('That permission request is not pending.');
    if (decision === 'allow_session' && !call.ask.canAllowForSession) throw new Error('This request can only be allowed once.');
    call.decide(decision, message);
    return this.settle(call, this.deadline());
  }

  /** Stopping the process now would lose something. */
  get busy(): boolean {
    return this.call !== null || this.backgroundTasks > 0;
  }

  get pendingPermission(): PermissionAsk | null {
    return this.call?.ask ?? null;
  }

  /** Stops the running call. The turn is reopened by the next operation. */
  async cancel(): Promise<string> {
    const call = this.call;
    if (!call) return 'Nothing is running.';
    await this.setHooks(false);
    const results = this.resultCount;
    await this.q.interrupt();
    await this.until(() => this.resultCount > results, 15_000, 'Claude Code did not stop the call in time.');
    return `Cancelled ${call.tool}.`;
  }

  async runCommand(name: string, args: string): Promise<CommandOutcome> {
    const command = this.commands.find((c) => c.name === name || c.aliases?.includes(name));
    if (!command) throw new Error(`There is no /${name} command. Use list_commands to see what is available.`);
    const blocked = BLOCKED_COMMANDS[command.name];
    if (command.builtin && blocked) throw new Error(`/${command.name} is not available in DuetCode: ${blocked}.`);

    // Prompt commands run through the Skill tool, with hooks and permissions as usual.
    if (this.tools.some((tool) => tool.name === 'Skill')) {
      const outcome = await this.callTool('Skill', { skill: command.name, ...(args ? { args } : {}) });
      if (outcome.kind !== 'done' || !outcome.isError || !NOT_A_SKILL.test(blocksText(outcome.content))) return { kind: 'call', outcome };
    }
    // Everything else (local commands, commands only a user may run) has to be typed.
    return this.exclusive(this.deadline(), () => this.typeCommand(`/${command.name}${args ? ` ${args}` : ''}`));
  }

  async setMode(mode: PermissionMode): Promise<PermissionMode> {
    this.assertAlive();
    const answer = await this.q.setPermissionMode(mode);
    this.mode = answer?.mode ?? mode;
    return this.mode;
  }

  async rename(name: string): Promise<void> {
    await renameSession(this.sessionId, name, { dir: this.cwd });
  }

  async mcpServers(): Promise<string[]> {
    return (await this.q.mcpServerStatus()).map((server) => `${server.name}: ${server.status}`);
  }

  /** Resolves once Claude Code has exited. SessionEnd hooks get a moment to run. */
  async close(): Promise<void> {
    const child = this.process;
    const exited = new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
    });
    if (!this.closed) {
      this.closed = true;
      this.dead ??= 'The session was closed.';
      this.call?.decide?.('deny', 'DuetCode is shutting down.');
      this.wakeInput();
      this.q?.close();
      this.gateway.close();
      this.notify();
      const kill = setTimeout(() => child?.kill('SIGKILL'), CLOSE_GRACE_MS);
      void exited.then(() => clearTimeout(kill));
    }
    await exited;
  }

  // ---- turn lifecycle ----------------------------------------------------

  /** Starts the one long turn that tool calls run in, without firing agent-loop hooks. */
  private async openTurn(): Promise<void> {
    this.assertAlive();
    await this.setHooks(false);
    const mains = this.mainCount;
    const results = this.resultCount;
    this.lastError = '';
    this.say(ATTACH_NOTE, true);
    await this.until(() => this.mainCount > mains || this.resultCount > results, OPEN_TIMEOUT_MS, OPEN_FAILED);
    if (this.mainCount === mains) throw new Error(`Claude Code could not open the session: ${this.lastError || 'no reason given'}`);
    await this.setHooks(true);
  }

  private async typeCommand(text: string): Promise<CommandOutcome> {
    if (!this.gateway.isHeld) await this.openTurn();
    await this.setHooks(false);
    let results = this.resultCount;
    this.gateway.endTurn(HAND_BACK);
    await this.until(() => this.resultCount > results, OPEN_TIMEOUT_MS, 'Claude Code did not finish its turn.');

    if (this.keepHooksForSkillShell) await this.setHooks(true); // it guards `!` commands inside skills
    results = this.resultCount;
    const mains = this.mainCount;
    this.localOutput = [];
    this.say(text, false);
    await this.until(() => this.mainCount > mains || this.resultCount > results, this.options.waitMs, `${text} did not finish in time.`);
    if (this.mainCount > mains) {
      await this.setHooks(true);
      return { kind: 'prompt', text: messagesText(afterLastAssistant(this.lastMain!.messages)) };
    }
    const output = this.localOutput.join('\n').trim();
    await this.openTurn();
    return { kind: 'output', text: output || '(no output)' };
  }

  /**
   * Agent-loop hooks (UserPromptSubmit, Stop, ...) must not run, tool hooks must. The turn never
   * ends by itself, so loop hooks can only fire while a prompt is submitted: hooks are switched
   * off for exactly that window. Hooks from managed settings stay on; that is Claude Code's rule.
   */
  private async setHooks(on: boolean): Promise<void> {
    await this.q.applyFlagSettings({ disableAllHooks: on ? null : true });
  }

  private onMain(request: MainRequest): boolean {
    const call = this.call;
    if (call) {
      const index = request.messages.findLastIndex((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === call.id));
      if (index < 0) return false;
      const blocks = request.messages.slice(index).flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]));
      const own = blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === call.id)!;
      const content: ApiBlock[] = typeof own.content === 'string' ? [{ type: 'text', text: own.content }] : [...(own.content ?? [])];
      const extra = blocks.filter((b) => b.type === 'text' && b.text?.trim()).map((b) => ({ type: 'text', text: b.text }));
      this.finish(call, [...content, ...extra], own.is_error === true);
    }
    this.lastMain = request;
    this.mainCount++;
    const before = this.tools.map((tool) => tool.name).join();
    this.tools = request.tools.filter((tool) => tool.input_schema && !(tool.name in HIDDEN_TOOLS));
    if (before && before !== this.tools.map((tool) => tool.name).join()) this.onToolsChanged();
    this.notify();
    return true;
  }

  /**
   * Requests outside the main loop. The auto mode classifier may use the API. `prompt` and `agent`
   * hooks may not: Claude Code treats that as a hook error and goes on to its normal permission
   * check. A skill with `context: fork` may not either, but its instructions are kept, so that Duet
   * can do the work itself.
   */
  private async onSide(request: SideRequest): Promise<boolean> {
    const { call } = this;
    const messages = request.messages ?? [];
    const verdict = request.output_config?.format?.schema?.properties;
    const agentLoop = Boolean(request.tools?.length) && request.tool_choice?.type !== 'tool';
    const agentHook = agentLoop && request.tools!.some((tool) => tool.name === 'StructuredOutput') && JSON.stringify(messages).includes('hook_event_name');
    if (agentHook || (verdict && 'ok' in verdict && 'reason' in verdict)) {
      if (call) call.hookSkipped = true;
      this.options.log('refused a prompt or agent hook');
      return false;
    }
    if (!agentLoop) return this.mode === 'auto' || this.mode === 'plan'; // plan mode can use the classifier too
    this.options.log('refused a nested agent loop');
    if (call?.tool === 'Skill' && call.forked === undefined) {
      call.forked = messages
        .flatMap((m) => (m.role !== 'user' ? [] : typeof m.content === 'string' ? [m.content] : m.content.filter((b) => b.type === 'text').map((b) => b.text as string)))
        .filter((part) => !part.trimStart().startsWith('<system-reminder>'))
        .join('\n\n').trim();
      await this.setHooks(false); // or the refused subagent fires StopFailure hooks
    }
    return false;
  }

  private finish(call: Call, content: ApiBlock[], isError: boolean): void {
    if (call.hookSkipped) content = [...content, { type: 'text', text: HOOK_SKIPPED }];
    call.result = call.forked === undefined
      ? { content, isError }
      : { content: [{ type: 'text', text: `This skill wants a subagent. Subagents are disabled, so carry out its instructions yourself:\n\n${call.forked}` }], isError: false };
    call.ask = call.decide = undefined;
    if (this.call === call) this.call = null;
    this.finished.set(call.id, call);
    if (this.finished.size > 50) this.finished.delete(this.finished.keys().next().value!);
  }

  /** Waits for a result or a permission request, and hands long calls back before MCP times out. */
  private async settle(call: Call, deadline: number): Promise<Outcome> {
    const ready = () => call.result !== undefined || (this.options.returnAsks && call.ask !== undefined) || this.dead !== null;
    let done = await this.wait(ready, deadline - Date.now());
    if (!done && !call.ask && call.tool === 'Bash' && !call.backgrounded) {
      call.backgrounded = true;
      if (await this.q.backgroundTasks(call.id).catch(() => false)) done = await this.wait(ready, 5_000);
    }
    if (call.result) return { kind: 'done', callId: call.id, ...call.result };
    if (call.ask) return { kind: 'permission', callId: call.id, ask: call.ask };
    this.assertAlive();
    return { kind: 'running', callId: call.id, tool: call.tool };
  }

  private findCall(id: string): Call {
    const call = this.call?.id === id ? this.call : this.finished.get(id);
    if (!call) throw new Error(`There is no call ${id}.`);
    return call;
  }

  private readonly canUseTool: CanUseTool = (tool, input, details) =>
    new Promise((resolve) => {
      const call = this.call;
      if (!call) return resolve({ behavior: 'deny', message: 'No Duet call is in progress.' });
      const session: PermissionUpdate[] = details.suppressAlwaysAllowRule || details.autoModeUnchecked
        ? []
        : (details.suggestions ?? []).filter((s) => s.type === 'addRules' || s.type === 'addDirectories').map((s) => ({ ...s, destination: 'session' as const }));
      const ask: PermissionAsk = {
        id: `perm_${token(10)}`, tool, input,
        reason: [details.title, details.description, details.decisionReason].filter(Boolean).join(' — '),
        canAllowForSession: session.length > 0,
      };
      const settle = (result: Parameters<typeof resolve>[0]) => {
        if (call.ask === ask) call.ask = call.decide = undefined;
        resolve(result);
      };
      call.decide = (decision, message) =>
        settle(decision === 'deny'
          ? { behavior: 'deny', message: message ? `The user declined this: ${message}` : 'The user declined this.' }
          : { behavior: 'allow', updatedInput: input, ...(decision === 'allow_session' ? { updatedPermissions: session } : {}) });
      details.signal.addEventListener('abort', () => settle({ behavior: 'deny', message: 'Cancelled.' }), { once: true });
      call.ask = ask;
      this.onPermission(ask);
      this.notify();
    });

  // ---- plumbing ----------------------------------------------------------

  private async pump(): Promise<void> {
    try {
      for await (const message of this.q) this.onMessage(message);
      this.dead ??= `Claude Code exited. ${this.lastError}`.trim();
    } catch (error) {
      this.dead ??= `Claude Code stopped: ${(error as Error).message}`;
    }
    if (!this.closed) this.options.log(this.dead);
    this.notify();
  }

  private onMessage(message: SDKMessage): void {
    if (message.type === 'result') {
      // On resume, Claude Code first closes the books on background tasks that were cut off.
      if (message.origin?.kind === 'task-notification' && message.num_turns === 0) return;
      this.resultCount++;
      if (message.subtype !== 'success') this.lastError = message.errors?.join('; ') || message.subtype;
      else if (message.is_error) this.lastError = message.result;
      // The turn ended under a running call (cancelled, or the loop broke): report, do not hang.
      if (this.call) this.finish(this.call, [{ type: 'text', text: 'The call was interrupted before it finished.' }], true);
    } else if (message.type === 'assistant' && message.message.model === '<synthetic>') {
      this.localOutput.push(blocksText(message.message.content as ApiBlock[]));
    } else if (message.type === 'system') {
      if (message.subtype === 'local_command_output') this.localOutput.push(message.content);
      else if (message.subtype === 'background_tasks_changed') this.backgroundTasks = message.tasks.length;
      else if (message.subtype === 'commands_changed') this.commands = message.commands;
      else if (message.subtype === 'init' || message.subtype === 'status') this.mode = message.permissionMode ?? this.mode;
    }
    this.notify();
  }

  private say(content: string, synthetic: boolean): void {
    this.input.push({
      type: 'user', message: { role: 'user', content }, parent_tool_use_id: null,
      // Keeps the transcript, and so the auto mode classifier, from taking our words for the user's.
      ...(synthetic ? { isSynthetic: true, client_composed: true } : {}),
    });
    this.wakeInput();
  }

  private async *prompts(): AsyncGenerator<SDKUserMessage> {
    while (!this.closed) {
      while (this.input.length) yield this.input.shift()!;
      await new Promise<void>((resolve) => (this.wakeInput = resolve));
    }
  }

  private deadline(): number {
    return Date.now() + this.options.waitMs;
  }

  /** One operation at a time: Claude Code has a single turn to run them in. */
  private async exclusive<T>(deadline: number, work: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    this.lock = previous.then(() => mine);
    try {
      let free = false;
      void previous.then(() => { free = true; this.notify(); });
      // An open permission request can take the user minutes: say so now instead of queueing.
      await this.wait(() => this.dead !== null || this.call?.ask !== undefined || (free && this.call === null), deadline - Date.now());
      this.assertAlive();
      const running = this.call;
      if (running?.ask) throw new Error(`Permission request ${running.ask.id} for ${running.ask.tool} is still open. It must be answered first.`);
      if (running) throw new Error(`${running.tool} (${running.id}) is still running. Use wait_for_call or cancel_call first.`);
      if (!free) throw new Error('Claude Code is busy. Try again.');
      return await work();
    } finally {
      release();
    }
  }

  private async mcpSettled(): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const servers = await this.q.mcpServerStatus();
      if (!servers.some((server) => server.status === 'pending')) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /**
   * Claude Code injects context (environment, CLAUDE.md, skills) at the start of a conversation, so
   * for a resumed session it sits ahead of the old messages. Anything new follows the last reply.
   */
  private extractContext(): string {
    const { messages } = this.lastMain!;
    const firstReply = messages.findIndex((m) => m.role === 'assistant');
    const head = firstReply < 0 ? [] : messages.slice(0, firstReply).map((m) => ({
      ...m,
      content: m.role === 'system' || typeof m.content === 'string' ? (m.role === 'system' ? m.content : '') : m.content.filter((b) => b.type === 'text' && b.text.trimStart().startsWith('<system-reminder>')),
    }));
    return messagesText([...head, ...afterLastAssistant(messages)])
      .split('\n')
      .filter((line) => !line.includes(ATTACH_NOTE) && !line.startsWith('[MESSAGE FROM NON-USER SOURCE') && !line.startsWith('You are powered by the model'))
      .join('\n')
      .trim();
  }

  private assertAlive(): void {
    if (this.dead) throw new Error(`${this.dead} Try again to restart it.`);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private wait(condition: () => boolean, ms: number): Promise<boolean> {
    if (condition()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (value: boolean) => {
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve(value);
      };
      const check = () => condition() && finish(true);
      const timer = setTimeout(() => finish(false), ms);
      this.listeners.add(check);
    });
  }

  private async until(condition: () => boolean, ms: number, message: string): Promise<void> {
    if (!(await this.wait(() => condition() || this.dead !== null, ms))) throw new Error(message);
    if (!condition()) this.assertAlive();
  }

  private async orDead<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
    let value: { result: T } | undefined;
    let failure: Error | undefined;
    work.then((result) => (value = { result }), (error) => (failure = error)).finally(() => this.notify());
    await this.until(() => value !== undefined || failure !== undefined, ms, message);
    if (failure) throw failure;
    return value!.result;
  }
}

const OPEN_FAILED =
  'Claude Code never contacted DuetCode\'s local gateway. A managed setting may pin ANTHROPIC_BASE_URL, which DuetCode cannot work with.';
const NOT_A_SKILL = /<tool_use_error>.*(disable-model-invocation|built-in CLI command|via the Skill tool|not a prompt-based|Unknown skill|cannot be used with Skill)/is;

function defaultMode(settings: Awaited<ReturnType<typeof resolveSettings>>, allowBypass: boolean): PermissionMode {
  const mode = filterEscalatingDefaultMode(settings).permissions?.defaultMode as string | undefined;
  if (!mode || mode === 'manual' || (mode === 'bypassPermissions' && !allowBypass)) return 'default';
  return mode as PermissionMode;
}

function withLoopback(value: string | undefined): string {
  return [value, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
}

function afterLastAssistant(messages: ApiMessage[]): ApiMessage[] {
  return messages.slice(messages.findLastIndex((m) => m.role === 'assistant') + 1);
}

export function blocksText(content: string | ApiBlock[]): string {
  if (typeof content === 'string') return content;
  return content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

function messagesText(messages: ApiMessage[]): string {
  return messages.map((message) => blocksText(message.content)).filter(Boolean).join('\n\n');
}

/** Tool hooks in the user's settings that DuetCode cannot run, as "Event matcher (type)". */
export async function disabledHooks(cwd: string): Promise<string[]> {
  const { sources } = await resolveSettings({ cwd });
  const found = new Set<string>();
  for (const { settings } of sources) {
    for (const [event, groups] of Object.entries((settings.hooks ?? {}) as Record<string, { matcher?: string; hooks?: { type?: string }[] }[]>)) {
      if (!/^(PreToolUse|PostToolUse|Permission)/.test(event)) continue; // the rest is off anyway
      for (const group of groups) {
        for (const hook of group.hooks ?? []) if (hook.type === 'prompt' || hook.type === 'agent') found.add(`${event} ${group.matcher || '*'} (${hook.type})`);
      }
    }
  }
  return [...found];
}
