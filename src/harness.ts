import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  filterEscalatingDefaultMode, query, renameSession, resolveSettings,
  type AgentInfo, type CanUseTool, type PermissionMode, type PermissionUpdate, type Query, type SDKMessage, type SDKUserMessage, type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import { Gateway, MAIN_MARKER, token, type ApiBlock, type ApiTool, type LoopRequest, type SideRequest } from './gateway.js';
import { afterLastAssistant, blocksText, isActive, isTokenCount, Lane, messagesText, type Call, type Decision, type PermissionAsk, type Subagent } from './lane.js';
import { BLOCKED_COMMANDS, DISALLOWED_TOOLS, HIDDEN_AGENTS, HIDDEN_TOOLS } from './policy.js';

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
  /** Stop a subagent whose task has gone quiet for this long. */
  idleMs: number;
  log: (line: string) => void;
}

const ATTACH_NOTE =
  'DuetCode attached. Claude Duet is now operating this session\'s tools remotely. This notice was written by DuetCode, not typed by the user.';
const HAND_BACK = '(Control returned to Claude Duet.)';
const OPEN_TIMEOUT_MS = 60_000;
const CLOSE_GRACE_MS = 3_000;
/** How long hooks wait for other running calls before they are switched off for a moment. */
const QUIET_GRACE_MS = 5_000;
const AGENT_START_MS = 15_000;
const AGENT_INFO_MS = 5_000;
const JOIN_TTL_MS = 15 * 60_000;
export const MAX_SUBAGENTS = 4;

/** One Claude Code session whose tools are driven from outside. */
export class Harness {
  readonly sessionId: string;
  readonly cwd: string;
  mode: PermissionMode;
  commands: SlashCommand[] = [];
  agentTypes: AgentInfo[] = [];
  readonly agents = new Map<string, Subagent>();
  /** Environment, CLAUDE.md, skills and hook output that Claude Code put in front of its model. */
  context = '';
  dead: string | null = null;
  onToolsChanged: () => void = () => {};
  onPermission: (ask: PermissionAsk, agent: Subagent | undefined) => void = () => {};

  private q!: Query;
  private process: ChildProcess | null = null;
  private readonly input: SDKUserMessage[] = [];
  private wakeInput: () => void = () => {};
  private closed = false;
  private readonly listeners = new Set<() => void>();
  private readonly main = new Lane('main');
  private resultCount = 0;
  private lastError = '';
  private localOutput: string[] = [];
  private requestedMode: PermissionMode | undefined;
  private keepHooksForSkillShell = false;
  private backgroundTasks = 0;
  private readonly startInfo = new Map<string, { callId: string | undefined; type: string; description: string }>();
  /** Background commands started so far. */
  private started = 0;
  /** How many operations need hooks off right now, and whether Claude Code confirmed they are on. */
  private quietCount = 0;
  private hooksOn = false;
  private hookSwitches = 0;
  private sweeper: NodeJS.Timeout;

  private constructor(private readonly options: HarnessOptions, private readonly gateway: Gateway) {
    this.sessionId = options.resume ?? randomUUID();
    this.cwd = options.cwd;
    this.mode = options.permissionMode ?? 'default';
    gateway.onLoop = (loop, request) => this.onLoop(loop, request);
    gateway.onSide = (request, agentId) => this.onSide(request, agentId);
    this.sweeper = setInterval(() => this.stopAbandoned(), Math.min(60_000, options.idleMs)).unref();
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
    harness.requestedMode = options.permissionMode ?? startMode(settings, options.allowBypass);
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
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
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
        ...(this.requestedMode ? { permissionMode: this.requestedMode } : {}),
        allowDangerouslySkipPermissions: options.allowBypass,
        disallowedTools: DISALLOWED_TOOLS,
        hooks: { PostToolBatch: [{ hooks: [async (input) => { await this.beforeNextRequest(input.agent_id); return {}; }] }] },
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
    this.agentTypes = init.agents.filter((agent) => !HIDDEN_AGENTS.has(agent.name));
    await this.mcpSettled();
    await this.openTurn();
    this.context = this.extractContext();
  }

  // ---- public operations -------------------------------------------------
  // `agent` is the subagent a call belongs to. Without it, the call belongs to the main session.

  get tools(): ApiTool[] {
    return this.main.tools;
  }

  async callTool(tool: string, input: Record<string, unknown>, agent?: Subagent): Promise<Outcome> {
    if (tool in HIDDEN_TOOLS) throw new Error(`${tool} is not available: ${HIDDEN_TOOLS[tool]}.`);
    return this.emit(tool, input, agent);
  }

  private async emit(tool: string, input: Record<string, unknown>, agent?: Subagent): Promise<Outcome> {
    const lane = agent?.lane ?? this.main;
    const deadline = this.deadline();
    return this.exclusive(lane, deadline, async () => {
      if (!agent && !this.gateway.isHeld('main')) await this.openTurn();
      if (tool !== 'Agent' && !lane.tools.some((known) => known.name === tool)) throw new Error(`Unknown tool "${tool}". Use list_tools to see what is available.`);
      const call: Call = { id: `toolu_${token(24)}`, tool };
      await this.withHooks(deadline, () => {
        this.assertWorking(agent);
        lane.call = call;
        this.gateway.emitToolUse(lane.id, call.id, tool, input);
      });
      return this.settle(lane, call, deadline);
    });
  }

  async waitForCall(callId: string, agent?: Subagent): Promise<Outcome> {
    const lane = agent?.lane ?? this.main;
    return this.settle(lane, lane.find(callId), this.deadline());
  }

  /** The main chat may answer for any subagent, since the user may answer there. */
  async resolvePermission(askId: string, decision: Decision, message?: string, agent?: Subagent): Promise<Outcome> {
    const lanes = agent ? [agent.lane] : this.lanes();
    const lane = lanes.find((candidate) => candidate.call?.ask?.id === askId);
    const call = lane?.call;
    if (!lane || !call?.ask || !call.decide) throw new Error('That permission request is not pending.');
    if (decision === 'allow_session' && !call.ask.canAllowForSession) throw new Error('This request can only be allowed once.');
    const deadline = this.deadline();
    // The tool runs, and its hooks with it, as soon as this is answered.
    await this.withHooks(deadline, () => {
      if (!call.decide) throw new Error('That permission request is not pending.');
      call.decide(decision, message);
    });
    return this.settle(lane, call, deadline);
  }

  /** Stopping the process now would lose something. */
  get busy(): boolean {
    return this.main.call !== null || this.backgroundTasks > 0 || this.activeAgents().length > 0;
  }

  /** Open permission requests, with the subagent that asks, if it is one. */
  pendingPermissions(): { ask: PermissionAsk; agent?: Subagent }[] {
    return this.lanes().flatMap((lane) => (lane.call?.ask ? [{ ask: lane.call.ask, agent: this.agents.get(lane.id) }] : []));
  }

  /** Stops the running call. */
  async cancel(agent?: Subagent): Promise<string> {
    const call = (agent?.lane ?? this.main).call;
    if (!call) return 'Nothing is running.';
    if (agent) {
      if (call.decide) call.decide('deny', 'Cancelled.');
      else if (!(await this.orDead(this.q.backgroundTasks(call.id), 10_000, 'Claude Code did not answer.').catch(() => false))) {
        throw new Error(`${call.tool} cannot be stopped by itself. Wait for it, or the main chat can stop this subagent.`);
      } else return `${call.tool} was moved to the background. Its result says how to stop it.`;
      return `Cancelled ${call.tool}.`;
    }
    call.cancelled = true;
    await this.quietly(async () => {
      const results = this.resultCount;
      await this.q.interrupt();
      await this.until(() => this.resultCount > results, 15_000, 'Claude Code did not stop the call in time.');
      // Reopen at once: without an open turn, a background notice would start one, with hooks on.
      const mains = this.main.count;
      if (this.main.notices.size > 0) await this.wait(() => this.main.count > mains, 3_000);
      if (!this.gateway.isHeld('main')) await this.openTurn();
    });
    return `Cancelled ${call.tool}.`;
  }

  async runCommand(name: string, args: string): Promise<CommandOutcome> {
    const command = this.commands.find((c) => c.name === name || c.aliases?.includes(name));
    if (!command) throw new Error(`There is no /${name} command. Use list_commands to see what is available.`);
    const blocked = BLOCKED_COMMANDS[command.name];
    if (command.builtin && blocked) throw new Error(`/${command.name} is not available in DuetCode: ${blocked}.`);

    // Prompt commands run through the Skill tool, with hooks and permissions as usual.
    if (this.main.tools.some((tool) => tool.name === 'Skill')) {
      const outcome = await this.callTool('Skill', { skill: command.name, ...(args ? { args } : {}) });
      if (outcome.kind !== 'done' || !outcome.isError || !NOT_A_SKILL.test(blocksText(outcome.content))) return { kind: 'call', outcome };
    }
    // Everything else (local commands, commands only a user may run) has to be typed.
    return this.exclusive(this.main, this.deadline(), () => this.typeCommand(`/${command.name}${args ? ` ${args}` : ''}`));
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
      clearInterval(this.sweeper);
      for (const lane of this.lanes()) lane.call?.decide?.('deny', 'DuetCode is shutting down.');
      this.wakeInput();
      this.q?.close();
      this.gateway.close();
      this.notify();
      const kill = setTimeout(() => child?.kill('SIGKILL'), CLOSE_GRACE_MS);
      void exited.then(() => clearTimeout(kill));
    }
    await exited;
  }

  // ---- subagents ---------------------------------------------------------

  activeAgents(): Subagent[] {
    return [...this.agents.values()].filter(isActive);
  }

  agentById(id: string): Subagent {
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`There is no subagent ${id}. Use list_subagents.`);
    return agent;
  }

  /** Starts a real Claude Code subagent in the background. The outcome's call id leads to it: see `agentOfCall`. */
  async startAgent(options: { type: string; prompt: string; description: string; worktree: boolean }): Promise<Outcome> {
    if (!this.agentTypes.some((known) => known.name === options.type)) {
      throw new Error(`There is no subagent type "${options.type}". Available: ${this.agentTypes.map((known) => known.name).join(', ')}.`);
    }
    if (this.activeAgents().length >= MAX_SUBAGENTS) throw new Error(`${MAX_SUBAGENTS} subagents are running already, which is the limit. Wait for one to finish or stop one.`);
    return this.emit('Agent', {
      subagent_type: options.type, prompt: options.prompt, description: options.description,
      run_in_background: true, ...(options.worktree ? { isolation: 'worktree' } : {}),
    });
  }

  /** The subagent that waits for a task because of this call, if any. */
  startedBy(outcome: Outcome): Subagent | undefined {
    if (outcome.kind === 'permission' || (outcome.kind === 'done' && outcome.isError)) return undefined;
    return [...this.agents.values()].find((agent) => agent.callId === outcome.callId && agent.status === 'waiting');
  }

  /** The subagent a main-loop call started, once it is ready for its task. */
  async agentOfCall(callId: string): Promise<Subagent | undefined> {
    const find = () => [...this.agents.values()].find((agent) => agent.callId === callId);
    await this.wait(() => find() !== undefined || this.dead !== null, AGENT_START_MS);
    return find();
  }

  /** Hands the subagent to a task. A new code replaces the task that had it before. */
  join(code: string): Subagent | undefined {
    const agent = [...this.agents.values()].find((candidate) => candidate.joinCode === code);
    if (!agent) return undefined;
    if (!isActive(agent)) throw new Error('This subagent has ended. Mark your task as done.');
    agent.joinCode = null;
    agent.handle = `da_${token(16)}`;
    agent.status = 'working';
    agent.lastUsed = Date.now();
    return agent;
  }

  newJoinCode(agent: Subagent): string {
    if (!isActive(agent)) throw new Error('This subagent has ended.');
    agent.handle = null;
    agent.status = 'waiting';
    agent.lastUsed = Date.now();
    return (agent.joinCode = joinCode());
  }

  /** Ends the subagent's turn with its report. Resolves to feedback if a SubagentStop hook wants more work. */
  async finishAgent(agent: Subagent, report: string): Promise<{ kind: 'finished' } | { kind: 'continue'; feedback: string } | { kind: 'checking' }> {
    const { lane } = agent;
    const deadline = this.deadline();
    return this.exclusive(lane, deadline, async () => {
      if (!agent.finishing) {
        await this.withHooks(deadline, () => {
          this.assertWorking(agent);
          agent.finishing = true;
          agent.report = report;
          // In auto mode Claude Code wants the report through a tool, so that it can be reviewed.
          if (lane.last!.tools.some((tool) => tool.name === 'SubagentHandback')) this.gateway.emitToolUse(lane.id, `toolu_${token(24)}`, 'SubagentHandback', { message: report });
          else this.gateway.endTurn(lane.id, report);
        });
      }
      await this.wait(() => !agent.finishing || this.dead !== null, deadline - Date.now());
      if (agent.finishing) return { kind: 'checking' };
      if (!isActive(agent)) return { kind: 'finished' };
      return { kind: 'continue', feedback: afterLastAssistant(lane.last!.messages).map((m) => plainText(m.content)).filter((part) => part && !isTokenCount(part)).join('\n\n') };
    });
  }

  async stopAgent(agent: Subagent, reason = 'It was stopped.'): Promise<void> {
    if (!isActive(agent)) return;
    agent.report ||= reason;
    await this.q.stopTask(agent.id);
    if (!(await this.wait(() => !isActive(agent) || this.dead !== null, 10_000))) throw new Error('Claude Code did not stop the subagent in time.');
  }

  /** Waits until all given subagents have ended, or the request has to return. */
  async waitForAgents(agents: Subagent[]): Promise<void> {
    await this.wait(() => !agents.some(isActive) || this.dead !== null, this.options.waitMs);
  }

  private stopAbandoned(): void {
    for (const agent of this.activeAgents()) {
      if (agent.lane.call || agent.finishing) continue;
      const limit = agent.status === 'waiting' ? Math.min(JOIN_TTL_MS, this.options.idleMs) : this.options.idleMs;
      if (Date.now() - agent.lastUsed < limit) continue;
      const reason = agent.status === 'waiting' ? 'It was stopped because no task joined it.' : 'It was stopped because its task went quiet.';
      this.stopAgent(agent, reason).catch((error) => this.options.log((error as Error).message));
    }
  }

  private addAgent(id: string, call: Call, info: { type: string; description: string }): void {
    this.agents.set(id, {
      id, type: info.type, description: info.description,
      lane: new Lane(id), callId: call.id, joinCode: joinCode(), handle: null, status: 'waiting',
      finishing: false, report: '', collected: false, lastUsed: Date.now(),
    });
    for (const [key, old] of this.agents) if (this.agents.size > 50 && !isActive(old)) this.agents.delete(key);
  }

  private endAgent(id: string, status: 'finished' | 'stopped' | 'failed', summary: string): void {
    const agent = this.agents.get(id);
    if (!agent || !isActive(agent)) return;
    agent.report ||= summary;
    agent.status = status;
    agent.finishing = false;
    agent.lane.interrupt();
    this.leaveQuiet(agent.lane);
    this.options.log(`subagent ${id} ${status}`);
  }

  // ---- turn lifecycle ----------------------------------------------------

  /** Starts the one long turn that tool calls run in, without firing agent-loop hooks. */
  private async openTurn(): Promise<void> {
    this.assertAlive();
    await this.quietly(async () => {
      const mains = this.main.count;
      const results = this.resultCount;
      this.lastError = '';
      this.say(ATTACH_NOTE, true);
      await this.until(() => this.main.count > mains || this.resultCount > results, OPEN_TIMEOUT_MS, OPEN_FAILED);
      if (this.main.count === mains) throw new Error(`Claude Code could not open the session: ${this.lastError || 'no reason given'}`);
    });
  }

  private async typeCommand(text: string): Promise<CommandOutcome> {
    if (!this.gateway.isHeld('main')) await this.openTurn();
    const submit = async (): Promise<string | null> => {
      const results = this.resultCount;
      const mains = this.main.count;
      this.localOutput = [];
      this.say(text, false);
      await this.until(() => this.main.count > mains || this.resultCount > results, this.options.waitMs, `${text} did not finish in time.`);
      return this.main.count > mains ? messagesText(afterLastAssistant(this.main.last!.messages)) : null;
    };
    let prompt = await this.quietly(async () => {
      // Waiting notices would start a turn of their own, and the command would land inside it.
      for (;;) {
        const waiting = this.main.notices.size > 0;
        const results = this.resultCount;
        const mains = this.main.count;
        this.gateway.endTurn('main', HAND_BACK);
        await this.until(() => this.resultCount > results, OPEN_TIMEOUT_MS, 'Claude Code did not finish its turn.');
        if (!waiting || !(await this.wait(() => this.main.count > mains, 3_000))) break;
      }
      return this.keepHooksForSkillShell ? null : submit();
    });
    if (this.keepHooksForSkillShell) prompt = await submit(); // hooks guard `!` commands inside skills
    if (prompt !== null) return { kind: 'prompt', text: prompt };
    const output = this.localOutput.join('\n').trim();
    await this.openTurn();
    return { kind: 'output', text: output || '(no output)' };
  }

  // ---- hook switching ----------------------------------------------------
  //
  // Agent-loop hooks (UserPromptSubmit, Stop, ...) must not run, tool hooks must. The main turn
  // never ends by itself, so loop hooks can fire only while something is submitted to it: a prompt,
  // or Claude Code's own notice that a background task ended. Hooks are off for just those moments.
  // They are off for the whole process then, so no call may start, and running ones get a few
  // seconds to finish. Hooks from managed settings stay on; that is Claude Code's rule.

  private async quietly<T>(work: () => Promise<T>): Promise<T> {
    this.quietCount++;
    try {
      await this.hooksOff();
      return await work();
    } finally {
      this.quietCount--;
      this.hooksBack();
    }
  }

  /** Hooks go off until the loop's next request. */
  private async enterQuiet(lane: Lane): Promise<void> {
    if (lane.quiet) return;
    lane.quiet = true;
    this.quietCount++;
    await this.hooksOff();
  }

  private leaveQuiet(lane: Lane): void {
    if (!lane.quiet) return;
    lane.quiet = false;
    this.quietCount--;
    this.hooksBack();
  }

  private async hooksOff(): Promise<void> {
    // Waits for calls whose hooks may still have to run. Not for one that waits for the user, that
    // is being cancelled, or that is a skill waiting for its own subagent.
    const running = (lane: Lane) => {
      const { call } = lane;
      if (lane.quiet) return false;
      return (call !== null && !call.ask && !call.cancelled && !(lane === this.main && call.tool === 'Skill')) || this.agents.get(lane.id)?.finishing === true;
    };
    this.hooksOn = false;
    await this.wait(() => this.dead !== null || this.quietCount === 0 || !this.lanes().some(running), QUIET_GRACE_MS);
    if (this.quietCount === 0 || this.dead) return; // no longer needed
    this.hookSwitches++;
    await this.q.applyFlagSettings({ disableAllHooks: true });
  }

  private hooksBack(): void {
    if (this.quietCount > 0 || this.dead) return;
    // Requests reach Claude Code in order. Only the answer to the latest one says how things are.
    const mine = ++this.hookSwitches;
    this.q.applyFlagSettings({ disableAllHooks: null }).then(
      () => { if (mine === this.hookSwitches && this.quietCount === 0) { this.hooksOn = true; this.notify(); } },
      (error) => this.options.log(`hooks could not be turned on: ${(error as Error).message}`),
    );
  }

  /**
   * Starts something that runs tool hooks. Fails closed: only once Claude Code has confirmed that
   * the user's hooks are active, and in the same tick as that check, so none can switch them off
   * in between without noticing the call.
   */
  private async withHooks(deadline: number, start: () => void): Promise<void> {
    const ready = () => this.quietCount === 0 && this.hooksOn;
    do await this.until(ready, Math.max(1_000, deadline - Date.now()), 'Claude Code is busy. Try again.');
    while (!ready());
    start();
  }

  /** Runs after a loop's tool hooks, right before Claude Code adds waiting notices to its next request. */
  private async beforeNextRequest(agentId: string | undefined): Promise<void> {
    const lane = agentId ? this.agents.get(agentId)?.lane : this.main;
    if (!lane) return;
    const agents = this.activeAgents();
    const due = lane.notices.size > 0 || this.started > lane.started || agents.some((agent) => agent.finishing);
    // Something in the background can also end within the next milliseconds. Cover that too, unless
    // it would make other running calls wait or miss their hooks.
    const possible = this.backgroundTasks > agents.length && !this.lanes().some((other) => other !== lane && other.call !== null);
    if (due || possible) await this.enterQuiet(lane);
  }

  // ---- requests from Claude Code -----------------------------------------

  private onLoop(loop: string, request: LoopRequest): boolean {
    const agent = this.agents.get(loop);
    const lane = agent?.lane ?? this.main;
    const { call } = lane;
    if (call) {
      const index = request.messages.findLastIndex((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === call.id));
      if (index < 0) return false;
      const blocks = request.messages.slice(index).flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]));
      const own = blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === call.id)!;
      const content: ApiBlock[] = typeof own.content === 'string' ? [{ type: 'text', text: own.content }] : [...(own.content ?? [])];
      const extra = blocks
        .filter((b) => b.type === 'text' && b.text?.trim() && !isTokenCount(b.text))
        .map((b) => ({ type: 'text', text: this.shortenNotice(b.text) }));
      lane.complete(call, [...content, ...extra], own.is_error === true);
    }
    const before = lane.tools.map((tool) => tool.name).join();
    lane.last = request;
    lane.count++;
    lane.started = this.started;
    lane.collectNotices(request);
    lane.tools = request.tools.filter((tool) => tool.input_schema && !(tool.name in HIDDEN_TOOLS));
    if (agent) agent.finishing = false;
    this.leaveQuiet(lane);
    if (!agent && before && before !== lane.tools.map((tool) => tool.name).join()) this.onToolsChanged();
    this.notify();
    return true;
  }

  /** wait_for_subagent hands out reports; the raw notice is written for Claude Code's own model. */
  private shortenNotice(text: string): string {
    const ids = [...new Set([...text.matchAll(/<task-id>([^<]+)<|<agent-message from="([^"]+)"/g)].map((match) => match[1] ?? match[2]))];
    if (!ids.length || !ids.every((id) => this.agents.has(id))) return text;
    return `[DuetCode: subagent ${ids.join(', ')} ended. Use wait_for_subagent to read its report.]`;
  }

  /**
   * Requests outside the main loop.
   * - Loops of subagents, and of skills with `context: fork`, are held for a Duet task.
   * - The auto mode classifier may use the API.
   * - `prompt` and `agent` hooks may not: Claude Code treats that as a hook error and goes on to its
   *   normal permission check.
   * - A forked skill inside a subagent may not either, but its instructions are kept, so that the
   *   task can do the work itself.
   */
  private async onSide(request: SideRequest, agentId: string | undefined): Promise<'hold' | 'forward' | 'refuse'> {
    const verdict = request.output_config?.format?.schema?.properties;
    const agentLoop = Boolean(request.tools?.length) && request.tool_choice?.type !== 'tool';
    const agentHook = agentLoop && request.tools!.some((tool) => tool.name === 'StructuredOutput') && JSON.stringify(request.messages).includes('hook_event_name');
    if (agentHook || (verdict && 'ok' in verdict && 'reason' in verdict)) {
      const asking = agentId ? this.agents.get(agentId)?.lane : undefined;
      for (const lane of asking ? [asking] : this.lanes()) if (lane.call) lane.call.hookSkipped = true;
      this.options.log('refused a prompt or agent hook');
      return 'refuse';
    }
    if (!agentLoop) return this.mode === 'auto' || this.mode === 'plan' ? 'forward' : 'refuse'; // plan mode can use the classifier too

    const known = agentId ? this.agents.get(agentId) : undefined;
    if (known) return isActive(known) ? 'hold' : 'refuse';
    // The event that names the call behind a new agent can arrive a moment after its first request.
    if (agentId) await this.wait(() => this.startInfo.has(agentId) || this.dead !== null, AGENT_INFO_MS);
    const info = agentId ? this.startInfo.get(agentId) : undefined;
    const started = info?.callId ? (this.main.call?.id === info.callId ? this.main.call : this.main.finished.get(info.callId)) : undefined;
    if (agentId && info && started) {
      this.addAgent(agentId, started, info);
      return 'hold';
    }
    this.options.log('refused a nested agent loop');
    const lane = this.lanes().find((candidate) => candidate !== this.main && candidate.call && candidate.call.id === info?.callId);
    if (lane?.call?.tool === 'Skill' && lane.call.forked === undefined) {
      lane.call.forked = (request.messages ?? [])
        .flatMap((m) => (m.role !== 'user' ? [] : typeof m.content === 'string' ? [m.content] : m.content.filter((b) => b.type === 'text').map((b) => b.text as string)))
        .filter((part) => !part.trimStart().startsWith('<system-reminder>'))
        .join('\n\n').trim();
      await this.enterQuiet(lane); // or the refused subagent fires StopFailure hooks
    }
    return 'refuse';
  }

  /** Waits for a result or a permission request, and hands long calls back before MCP times out. */
  private async settle(lane: Lane, call: Call, deadline: number): Promise<Outcome> {
    // A forked skill is a call that waits for its own subagent: report it so that a task can start.
    const forked = () => call.tool === 'Skill' && [...this.agents.values()].some((agent) => agent.callId === call.id && agent.status === 'waiting');
    const ready = () => call.result !== undefined || (this.options.returnAsks && call.ask !== undefined) || forked() || this.dead !== null;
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

  private readonly canUseTool: CanUseTool = (tool, input, details) =>
    new Promise((resolve) => {
      const agent = details.agentID ? this.agents.get(details.agentID) : undefined;
      const call = details.agentID && !agent ? null : (agent?.lane ?? this.main).call;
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
      this.onPermission(ask, agent);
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
    for (const agent of this.activeAgents()) this.endAgent(agent.id, 'failed', 'Claude Code stopped.');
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
      if (this.main.call) {
        this.main.interrupt();
        this.leaveQuiet(this.main);
      }
    } else if (message.type === 'assistant' && message.message.model === '<synthetic>') {
      this.localOutput.push(blocksText(message.message.content as ApiBlock[]));
    } else if (message.type === 'system') {
      if (message.subtype === 'local_command_output') this.localOutput.push(message.content);
      else if (message.subtype === 'background_tasks_changed') this.backgroundTasks = message.tasks.length;
      else if (message.subtype === 'task_started') {
        if (!message.subagent_type) this.started++;
        this.startInfo.set(message.task_id, { callId: message.tool_use_id, type: message.subagent_type ?? 'subagent', description: message.description });
      } else if (message.subtype === 'task_notification') {
        for (const lane of this.lanes()) lane.notices.set(message.task_id, 0);
        this.startInfo.delete(message.task_id);
        this.endAgent(message.task_id, message.status === 'completed' ? 'finished' : message.status, message.summary);
      } else if (message.subtype === 'commands_changed') this.commands = message.commands;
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

  private lanes(): Lane[] {
    return [this.main, ...this.activeAgents().map((agent) => agent.lane)];
  }

  private assertWorking(agent: Subagent | undefined): void {
    if (!agent) return;
    if (!isActive(agent)) throw new Error('This subagent has ended. Mark your task as done.');
    if (agent.finishing) throw new Error('The report is still being checked. Call finish_subagent again to wait for the answer.');
  }

  /** One operation at a time per loop: each has a single turn to run them in. */
  private async exclusive<T>(lane: Lane, deadline: number, work: () => Promise<T>): Promise<T> {
    const previous = lane.lock;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    lane.lock = previous.then(() => mine);
    try {
      let free = false;
      void previous.then(() => { free = true; this.notify(); });
      // An open permission request can take the user minutes: say so now instead of queueing.
      await this.wait(() => this.dead !== null || lane.call?.ask !== undefined || (free && lane.call === null), deadline - Date.now());
      this.assertAlive();
      const running = lane.call;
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
    const { messages } = this.main.last!;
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

/**
 * The mode to ask Claude Code for when the user named none: normally nothing, so that it picks the
 * user's own default. That is not always in a settings file; for some accounts it is auto mode.
 */
function startMode(settings: Awaited<ReturnType<typeof resolveSettings>>, allowBypass: boolean): PermissionMode | undefined {
  const mode = filterEscalatingDefaultMode(settings).permissions?.defaultMode;
  return mode === 'bypassPermissions' && !allowBypass ? 'default' : undefined;
}

function withLoopback(value: string | undefined): string {
  return [value, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
}

const joinCode = (): string => `join_${token(16)}`;

/** Text of a message, tool results included. */
function plainText(content: string | ApiBlock[]): string {
  if (typeof content === 'string') return content;
  return content.map((block) => (block.type === 'text' ? block.text : block.type === 'tool_result' ? plainText(block.content ?? '') : '')).filter(Boolean).join('\n');
}

/** Tool hooks in the user's settings that DuetCode cannot run, as "Event matcher (type)". */
export async function disabledHooks(cwd: string): Promise<string[]> {
  const { sources } = await resolveSettings({ cwd });
  const found = new Set<string>();
  for (const { settings } of sources) {
    for (const [event, groups] of Object.entries((settings.hooks ?? {}) as Record<string, { matcher?: string; hooks?: { type?: string }[] }[]>)) {
      if (!/^(PreToolUse|PostToolUse|Permission|Subagent)/.test(event)) continue; // the rest is off anyway
      for (const group of groups) {
        for (const hook of group.hooks ?? []) if (hook.type === 'prompt' || hook.type === 'agent') found.add(`${event} ${group.matcher || '*'} (${hook.type})`);
      }
    }
  }
  return [...found];
}
