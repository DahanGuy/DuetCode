import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { token, type ApiTool } from './gateway.js';
import { Harness, type HarnessOptions } from './harness.js';
import { isActive, type Subagent } from './lane.js';

/** A session some chat has loaded. It keeps its handle while its process is suspended. */
export interface Loaded {
  /** Secret given to the chat that loaded the session. MCP has no other way to tell chats apart. */
  readonly handle: string;
  sessionId: string | null;
  readonly cwd: string;
  /** Last known, so they survive a suspension. */
  mode: PermissionMode | undefined;
  tools: ApiTool[];
  harness: Harness | null;
  starting: Promise<Harness> | null;
  stopping: Promise<void> | null;
  /** Requests in progress. */
  users: number;
  lastUsed: number;
}

export interface SessionsOptions extends Omit<HarnessOptions, 'cwd' | 'resume' | 'name' | 'permissionMode'> {
  /** Claude Code processes to keep running at once. */
  max: number;
}

export interface Target {
  cwd: string;
  resume?: string;
  name?: string;
  permissionMode?: PermissionMode;
}

/**
 * All sessions of this DuetCode, each with its own Claude Code process and gateway.
 *
 * Processes are suspended when idle, or to make room for another session, and resumed on the next
 * call. Sessions with a running call, an open permission request or a background task are left alone.
 */
export class Sessions {
  private readonly loaded = new Map<string, Loaded>();
  private readonly timer: NodeJS.Timeout;
  private closed = false;
  onToolsChanged: () => void = () => {};
  onStart: (entry: Loaded, harness: Harness) => void = () => {};

  constructor(private readonly options: SessionsOptions) {
    this.timer = setInterval(() => this.suspendIdle(), Math.min(60_000, options.idleMs));
    this.timer.unref();
  }

  list(): Loaded[] {
    return [...this.loaded.values()];
  }

  bySessionId(id: string): Loaded | undefined {
    return this.list().find((entry) => entry.sessionId === id);
  }

  /** Loads a session, or joins it if it is loaded already: one session never gets two processes. */
  async open(target: Target): Promise<Loaded> {
    const existing = target.resume ? this.bySessionId(target.resume) : undefined;
    if (existing) {
      await this.use(existing.handle, async (harness) => {
        if (target.permissionMode && harness.mode !== target.permissionMode) await harness.setMode(target.permissionMode);
      });
      return existing;
    }
    const entry: Loaded = {
      handle: `dc_${token(16)}`, sessionId: target.resume ?? null, cwd: target.cwd, mode: target.permissionMode, tools: [],
      harness: null, starting: null, stopping: null, users: 1, lastUsed: Date.now(),
    };
    this.loaded.set(entry.handle, entry);
    try {
      await this.live(entry, target.name);
      return entry;
    } catch (error) {
      this.loaded.delete(entry.handle);
      throw error;
    } finally {
      entry.users--;
    }
  }

  /** Runs work on a session, resuming its process first if needed. */
  async use<T>(handle: string, work: (harness: Harness, entry: Loaded) => Promise<T>): Promise<T> {
    const entry = this.loaded.get(handle);
    if (!entry && this.agent((agent) => agent.handle === handle)) throw new Error('This tool is for the main chat. A subagent cannot use it.');
    if (!entry) throw new Error('This duetcode_session is not known. DuetCode may have been restarted. Use load_session to load the session of this chat again.');
    entry.users++;
    try {
      const harness = await this.live(entry);
      try {
        return await work(harness, entry);
      } finally {
        entry.mode = harness.mode;
      }
    } finally {
      entry.users--;
      entry.lastUsed = Date.now();
    }
  }

  /** Runs work on a subagent for the task that joined it. */
  async useAgent<T>(handle: string, work: (harness: Harness, agent: Subagent) => Promise<T>): Promise<T> {
    const found = this.agent((agent) => agent.handle === handle);
    if (!found) throw new Error('This subagent is not known. It was handed to another task, or DuetCode or its session was restarted. Stop working and mark your task as done.');
    if (!isActive(found.agent)) throw new Error(`This subagent has ended (${found.agent.status}). Stop working and mark your task as done.`);
    const { entry, agent } = found;
    entry.users++;
    agent.lastUsed = Date.now();
    try {
      return await work(entry.harness!, agent);
    } finally {
      entry.users--;
      entry.lastUsed = agent.lastUsed = Date.now();
    }
  }

  joinAgent(code: string): Subagent {
    for (const entry of this.loaded.values()) {
      const agent = entry.harness?.join(code);
      if (agent) return agent;
    }
    throw new Error('This join code is not valid. It works once. The main chat can get a new one from list_subagents.');
  }

  private agent(matches: (agent: Subagent) => boolean): { entry: Loaded; agent: Subagent } | undefined {
    for (const entry of this.loaded.values()) {
      for (const agent of entry.harness?.agents.values() ?? []) if (matches(agent)) return { entry, agent };
    }
    return undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.all(this.list().map(async (entry) => {
      await entry.starting?.catch(() => {});
      await entry.stopping;
      await entry.harness?.close();
    }));
  }

  private live(entry: Loaded, name?: string): Promise<Harness> {
    if (entry.harness && !entry.harness.dead) return Promise.resolve(entry.harness);
    // Claimed before the first await, so parallel requests share one start.
    entry.starting ??= this.start(entry, name).finally(() => (entry.starting = null));
    return entry.starting;
  }

  private async start(entry: Loaded, name?: string): Promise<Harness> {
    if (this.closed) throw new Error('DuetCode is shutting down.');
    await entry.stopping;
    await entry.harness?.close(); // a process that died
    entry.harness = null;
    await this.makeRoom(entry);
    const { max: _max, ...shared } = this.options;
    const harness = await Harness.start({ ...shared, cwd: entry.cwd, resume: entry.sessionId ?? undefined, name, permissionMode: entry.mode });
    entry.harness = harness;
    entry.sessionId = harness.sessionId;
    entry.mode = harness.mode;
    entry.tools = harness.tools;
    harness.onToolsChanged = () => {
      entry.tools = harness.tools;
      this.onToolsChanged();
    };
    this.onStart(entry, harness);
    this.options.log(`session ${harness.sessionId} running in ${entry.cwd} (${harness.mode})`);
    this.onToolsChanged();
    return harness;
  }

  private async makeRoom(entry: Loaded): Promise<void> {
    const others = this.list().filter((other) => other !== entry && (other.harness || other.starting));
    if (others.length < this.options.max) return;
    const oldest = others.filter((other) => !this.isBusy(other)).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!oldest) throw new Error(`All ${this.options.max} running sessions are busy. Wait for one to finish, or have the user raise --max-sessions.`);
    await this.suspend(oldest);
  }

  private isBusy(entry: Loaded): boolean {
    return entry.users > 0 || entry.starting !== null || entry.harness?.busy === true;
  }

  private suspendIdle(): void {
    for (const entry of this.list()) {
      if (entry.harness && !this.isBusy(entry) && Date.now() - entry.lastUsed >= this.options.idleMs) void this.suspend(entry);
    }
  }

  private suspend(entry: Loaded): Promise<void> {
    const harness = entry.harness!;
    entry.harness = null;
    entry.stopping = harness.close().finally(() => (entry.stopping = null));
    this.options.log(`session ${entry.sessionId} suspended`);
    return entry.stopping;
  }
}
