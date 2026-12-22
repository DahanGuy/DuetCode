#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import type { Express } from 'express';
import { OwnerAuth } from './auth.js';
import { claudeVersion, findClaude, isSupported, MIN_CLAUDE } from './claude.js';
import { createHttpApp, listen } from './http.js';
import { App } from './server.js';

const HELP = `duetcode - let Claude Duet use your local Claude Code as its tools

Usage: duetcode [options]

  --tunnel              Open a temporary public address with cloudflared
  --public-url <url>    Public https address that forwards to this server
  --port <number>       Local port (default 8765)
  --approvals <where>   chat: Duet asks you in the chat (default)
                        local: you answer in this terminal, Duet cannot
  --allow-bypass        Let the bypassPermissions mode be chosen
  --wait <seconds>      Longest time one request may wait (default 80, max 230)
  --claude <path>       Claude Code to use (default: the one on your PATH)
  --reset-auth          Forget all connected clients and make a new pairing code
  --verbose             Log more
  -h, --help            Show this help`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      tunnel: { type: 'boolean' }, 'public-url': { type: 'string' }, port: { type: 'string', default: '8765' },
      approvals: { type: 'string', default: 'chat' }, 'allow-bypass': { type: 'boolean', default: false },
      wait: { type: 'string', default: '80' }, claude: { type: 'string' }, 'reset-auth': { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return void console.log(HELP);
  const { approvals } = values;
  if (approvals !== 'chat' && approvals !== 'local') throw new Error('--approvals must be "chat" or "local".');
  if (approvals === 'local' && !process.stdin.isTTY) throw new Error('--approvals local needs an interactive terminal.');
  if (values.tunnel && values['public-url']) throw new Error('Use either --tunnel or --public-url.');
  const wait = number('--wait', values.wait, 5, 230);
  const port = number('--port', values.port, 0, 65535);

  const claudePath = findClaude(values.claude);
  const version = claudeVersion(claudePath);
  if (!isSupported(version)) throw new Error(`Claude Code ${version} is too old. DuetCode needs ${MIN_CLAUDE} or newer: run "claude update".`);
  console.log(`Claude Code ${version} (${claudePath})`);

  const app = new App({
    claudePath, approvals, allowBypass: values['allow-bypass'], waitMs: wait * 1000, askLocally: terminalPrompt(),
    log: (line) => { if (values.verbose || /^(session|Claude Code)/.test(line)) console.error(`[duetcode] ${line}`); },
  });
  const handler: { current: Express | null } = { current: null };
  const server = createServer();
  const bound = await listen(handler, server, port);

  let tunnel: ChildProcess | undefined;
  let stopping = false;
  const stop = (code: number) => {
    if (stopping) return;
    stopping = true;
    app.close();
    tunnel?.kill();
    server.close();
    setTimeout(() => process.exit(code), 1500);
  };
  process.once('SIGINT', () => stop(0));
  process.once('SIGTERM', () => stop(0));

  let address = values['public-url'] ?? `http://localhost:${bound}`;
  if (values.tunnel) {
    const opened = await openTunnel(bound);
    tunnel = opened.process;
    address = opened.url;
    tunnel.once('exit', () => { if (!stopping) console.error('The tunnel closed.'); stop(1); });
  }
  const publicUrl = new URL(address);
  if (publicUrl.protocol !== 'https:' && publicUrl.hostname !== 'localhost') throw new Error('--public-url must start with https://');
  if (publicUrl.pathname !== '/') throw new Error('--public-url must not have a path.');
  const auth = new OwnerAuth(new URL('/mcp', publicUrl), values['reset-auth']);
  handler.current = createHttpApp(app, auth, publicUrl);

  console.log(`\nConnector URL:  ${new URL('/mcp', publicUrl)}\nPairing code:   ${auth.pairingCode}\n`);
  if (publicUrl.protocol !== 'https:') console.log('Claude Duet cannot reach a local address. Use --tunnel or --public-url.\n');
  console.log('Anyone with the pairing code can run commands on this computer. Press Ctrl+C to stop.');
}

function number(name: string, value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return parsed;
}

function openTunnel(port: number): Promise<{ url: string; process: ChildProcess }> {
  return new Promise((resolve, reject) => {
    const child = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`cloudflared gave no address in 30 seconds.\n${output.slice(-1000)}`)); }, 30_000);
    child.once('error', () => { clearTimeout(timer); reject(new Error('cloudflared is not installed. See https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/')); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`cloudflared stopped.\n${output.slice(-1000)}`)); });
    child.stderr!.on('data', (data) => {
      if (output.length < 100_000) output += data;
      const url = output.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/)?.[0];
      if (!url) return;
      clearTimeout(timer);
      child.removeAllListeners('exit');
      resolve({ url, process: child });
    });
  });
}

/** Asks one question at a time; anything but "y" declines. */
function terminalPrompt(): (question: string) => Promise<boolean> {
  let queue: Promise<unknown> = Promise.resolve();
  return (question) => {
    const answer = queue.then(() => new Promise<boolean>((resolve) => {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      terminal.once('SIGINT', () => process.kill(process.pid, 'SIGINT'));
      terminal.once('close', () => resolve(false));
      // Strip control characters so tool input cannot redraw the prompt.
      const safe = question.replace(/[^\P{C}\n\t]/gu, '?');
      terminal.question(`\n${safe}\nAllow? [y/N] `, (reply) => { resolve(/^y(es)?$/i.test(reply.trim())); terminal.close(); });
    }));
    queue = answer;
    return answer;
  };
}

main().catch((error: Error) => {
  console.error(`duetcode: ${error.message}`);
  process.exit(1);
});
