import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { EnvHttpProxyAgent, request as upstreamRequest } from 'undici';

/** Marks requests that belong to the main loop. It is the session's whole system prompt. */
export const MAIN_MARKER = 'DUETCODE-MAIN-LOOP';

export interface ApiBlock { type: string; [key: string]: any }
export interface ApiMessage { role: string; content: string | ApiBlock[] }
export interface ApiTool { name: string; description?: string; input_schema?: any }
/** The next step of an agent loop: what a model would be asked. */
export interface LoopRequest { system: string | ApiBlock[]; messages: ApiMessage[]; tools: ApiTool[]; model: string }

export interface SideRequest {
  messages?: ApiMessage[];
  tools?: ApiTool[];
  tool_choice?: { type?: string };
  output_config?: { format?: { schema?: { properties?: Record<string, unknown> } } };
}

interface Held { res: http.ServerResponse; ping: NodeJS.Timeout }

/**
 * A loopback stand-in for the Messages API.
 *
 * Claude Code sends its main-loop request here and we leave it unanswered: that open request *is*
 * the idle state. When Duet calls a tool, we answer with that `tool_use`; Claude Code runs it
 * through its normal pipeline (hooks, permissions, MCP) and comes back with the result in its next
 * request, which is then held in turn.
 *
 * Subagents work the same way. Each has its own open request, told apart by the agent id that
 * Claude Code sends as a header.
 *
 * The harness decides about every other model request. Only the auto mode classifier is let through
 * to the real API, untouched, with the credentials Claude Code itself attached.
 */
export class Gateway {
  private readonly secret = randomBytes(24).toString('hex');
  private readonly server = http.createServer((req, res) => void this.handle(req, res));
  private readonly dispatcher = new EnvHttpProxyAgent();
  private readonly held = new Map<string, Held>();

  /** Return false to refuse a request that does not continue the loop's current call. */
  onLoop: (loop: string, request: LoopRequest) => boolean = () => true;

  /** Decides about a request outside the main loop: hold it as a subagent's loop, send it to the real API, or refuse it. */
  onSide: (request: SideRequest, agentId: string | undefined) => Promise<'hold' | 'forward' | 'refuse'> = async () => 'refuse';

  constructor(private readonly upstream: string, private readonly log: (line: string) => void) {}

  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.server.requestTimeout = 0;
    const { port } = this.server.address() as { port: number };
    // The path secret keeps other local processes from injecting requests.
    return `http://127.0.0.1:${port}/${this.secret}`;
  }

  isHeld(loop: string): boolean {
    return this.held.has(loop);
  }

  emitToolUse(loop: string, id: string, name: string, input: unknown): void {
    this.answer(
      loop,
      { type: 'tool_use', id, name, input: {} },
      { type: 'input_json_delta', partial_json: JSON.stringify(input ?? {}) },
      'tool_use',
    );
  }

  /** Ends a loop's turn normally. For the main loop hooks must be off, or `Stop` hooks will run. */
  endTurn(loop: string, text: string): void {
    this.answer(loop, { type: 'text', text: '' }, { type: 'text_delta', text }, 'end_turn');
  }

  close(): void {
    for (const loop of [...this.held.keys()]) this.release(loop);
    this.server.close();
    this.server.closeAllConnections();
    void this.dispatcher.close();
  }

  private release(loop: string): Held | undefined {
    const held = this.held.get(loop);
    this.held.delete(loop);
    if (held) clearInterval(held.ping);
    return held;
  }

  private answer(loop: string, block: ApiBlock, delta: ApiBlock, stopReason: string): void {
    const held = this.release(loop);
    if (!held) throw new Error('Claude Code is not waiting for input');
    sse(held.res, 'content_block_start', { index: 0, content_block: block });
    sse(held.res, 'content_block_delta', { index: 0, delta });
    sse(held.res, 'content_block_stop', { index: 0 });
    sse(held.res, 'message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 0 } });
    sse(held.res, 'message_stop', {});
    held.res.end();
  }

  private hold(loop: string, res: http.ServerResponse, model: string): void {
    this.release(loop)?.res.destroy();
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    sse(res, 'message_start', {
      message: {
        id: `msg_${token(24)}`, type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    const held: Held = { res, ping: setInterval(() => sse(res, 'ping', {}), 10_000) };
    this.held.set(loop, held);
    res.on('close', () => {
      clearInterval(held.ping);
      if (this.held.get(loop) === held) this.held.delete(loop);
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const prefix = `/${this.secret}`;
      if (!req.url?.startsWith(`${prefix}/`) && req.url !== prefix) return refuse(res, 404, 'not_found_error', 'Not found');
      const path = req.url.slice(prefix.length) || '/';
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);

      const route = `${req.method} ${path.split('?')[0]}`;
      if (route === 'POST /v1/messages/count_tokens') {
        // Read uses this to size large files. The usual four bytes per token is close enough.
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 4) }));
      }
      if (route !== 'POST /v1/messages') return refuse(res, 404, 'not_found_error', 'Not available in DuetCode.');

      const body = JSON.parse(raw.toString('utf8'));
      const agentId = req.headers['x-claude-code-agent-id'] as string | undefined;
      const main = JSON.stringify(body.system ?? '').includes(MAIN_MARKER);
      const verdict = main ? 'hold' : await this.onSide(body, agentId);
      if (verdict === 'hold') {
        const loop = main ? 'main' : agentId!;
        this.hold(loop, res, body.model);
        if (!this.onLoop(loop, { system: body.system ?? '', messages: body.messages ?? [], tools: body.tools ?? [], model: body.model })) {
          this.release(loop);
          res.destroy();
        }
        return;
      }
      if (verdict === 'refuse') return refuse(res, 400, 'invalid_request_error', 'Model requests are disabled in DuetCode.');
      await this.forward(req, res, path, raw);
    } catch (error) {
      this.log(`gateway: ${(error as Error).message}`);
      if (!res.headersSent) refuse(res, 502, 'api_error', 'DuetCode could not reach the Claude API.');
      else res.destroy();
    }
  }

  private async forward(req: http.IncomingMessage, res: http.ServerResponse, path: string, raw: Buffer): Promise<void> {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !HOP_HEADERS.has(name)) headers[name] = value;
    }
    const reply = await upstreamRequest(this.upstream + path, {
      method: req.method as 'GET', headers, body: raw.length ? raw : undefined, dispatcher: this.dispatcher,
    });
    this.log(`side request ${req.method} ${path.split('?')[0]} -> ${reply.statusCode}`);
    const out: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(reply.headers)) if (!HOP_HEADERS.has(name)) out[name] = value;
    res.writeHead(reply.statusCode, out);
    for await (const chunk of reply.body) res.write(chunk);
    res.end();
  }
}

const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'expect', 'accept-encoding']);

function sse(res: http.ServerResponse, type: string, data: object): void {
  if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

function refuse(res: http.ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

export function token(length: number): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return Array.from(randomBytes(length), (byte) => alphabet[byte % alphabet.length]).join('');
}
