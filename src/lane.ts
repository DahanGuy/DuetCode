import type { ApiBlock, ApiMessage, ApiTool, LoopRequest } from './gateway.js';

export interface PermissionAsk {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
  canAllowForSession: boolean;
}

export type Decision = 'allow' | 'allow_session' | 'deny';

export interface Call {
  id: string;
  tool: string;
  result?: { content: ApiBlock[]; isError: boolean };
  ask?: PermissionAsk;
  decide?: (decision: Decision, message?: string) => void;
  backgrounded?: boolean;
  cancelled?: boolean;
  /** A `prompt` or `agent` hook wanted to judge this call and was refused. */
  hookSkipped?: boolean;
  /** Instructions of a skill that asked for a subagent it cannot have. */
  forked?: string;
}

/** One agent loop inside Claude Code, driven from outside: the main one, or a subagent's. */
export class Lane {
  tools: ApiTool[] = [];
  last: LoopRequest | null = null;
  /** Model requests received so far. */
  count = 0;
  call: Call | null = null;
  readonly finished = new Map<string, Call>();
  lock: Promise<unknown> = Promise.resolve();
  /** Background tasks that ended and whose notice has not shown up in a request, with the requests since. */
  readonly notices = new Map<string, number>();
  /** Background commands the session had started at the last request. */
  started = 0;
  /** Hooks are off until this loop's next request. */
  quiet = false;

  /** `id` is 'main' or Claude Code's agent id. */
  constructor(readonly id: string) {}

  /** Forgets the notices this request brings. Some go to another loop or are never sent, so give up on the rest in time. */
  collectNotices(request: LoopRequest): void {
    if (!this.notices.size) return;
    const recent = JSON.stringify(request.messages.slice(-8));
    for (const [id, requests] of this.notices) {
      // The id alone is not enough: the result that says a command was started has it too.
      const arrived = recent.includes(`<task-id>${id}<`) || recent.includes(`<agent-message from=\\"${id}\\"`);
      if (arrived || requests >= 5) this.notices.delete(id);
      else this.notices.set(id, requests + 1);
    }
  }

  complete(call: Call, content: ApiBlock[], isError: boolean): void {
    if (call.hookSkipped) content = [...content, { type: 'text', text: HOOK_SKIPPED }];
    call.result = call.forked === undefined
      ? { content, isError }
      : { content: [{ type: 'text', text: `This skill wants a subagent of its own, which is not possible here. Carry out its instructions yourself:\n\n${call.forked}` }], isError: false };
    call.ask = call.decide = undefined;
    if (this.call === call) this.call = null;
    this.finished.set(call.id, call);
    if (this.finished.size > 50) this.finished.delete(this.finished.keys().next().value!);
  }

  interrupt(): void {
    if (this.call) this.complete(this.call, [{ type: 'text', text: 'The call was interrupted before it finished.' }], true);
  }

  find(callId: string): Call {
    const call = this.call?.id === callId ? this.call : this.finished.get(callId);
    if (!call) throw new Error(`There is no call ${callId}.`);
    return call;
  }
}

/** A subagent of the session. A Duet task takes the place of its model. */
export interface Subagent {
  /** Claude Code's agent id. */
  readonly id: string;
  readonly type: string;
  readonly description: string;
  readonly lane: Lane;
  /** The main-loop call that started it. */
  readonly callId: string;
  /** Good for one join_subagent. Null once used. */
  joinCode: string | null;
  /** Secret of the task that joined. */
  handle: string | null;
  status: 'waiting' | 'working' | 'finished' | 'stopped' | 'failed';
  finishing: boolean;
  report: string;
  /** The main chat has read the report. */
  collected: boolean;
  lastUsed: number;
}

export const isActive = (agent: Subagent): boolean => agent.status === 'waiting' || agent.status === 'working';

const HOOK_SKIPPED = '[DuetCode: a `prompt` or `agent` hook applies to this call. Hooks of these types are disabled here, so it did not check the call. Tell the user once.]';

export function afterLastAssistant(messages: ApiMessage[]): ApiMessage[] {
  return messages.slice(messages.findLastIndex((m) => m.role === 'assistant') + 1);
}

export function blocksText(content: string | ApiBlock[]): string {
  if (typeof content === 'string') return content;
  return content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

export function messagesText(messages: ApiMessage[]): string {
  return messages.map((message) => blocksText(message.content)).filter((part) => part && !isTokenCount(part)).join('\n\n');
}

/** Claude Code tells subagents how much of their token budget is left. That says nothing about Duet. */
export const isTokenCount = (text: string): boolean => /^\s*<total_tokens>[^<]*<\/total_tokens>\s*$/.test(text);
