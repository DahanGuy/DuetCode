import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface Tunnel { url: string; process: ChildProcess }

/** A temporary address, new on every start. */
export function openCloudflare(port: number): Promise<Tunnel> {
  return open({
    command: 'cloudflared',
    args: ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
    address: /(https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com)/,
    timeoutMs: 30_000,
    install: 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
  });
}

/**
 * This machine's own ts.net address, the same on every start. Funnel runs in the foreground, so
 * Tailscale withdraws it when DuetCode stops. Port 443, because Claude connects to no other.
 */
export function openTailscale(port: number): Promise<Tunnel> {
  const macApp = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  return open({
    command: process.platform === 'darwin' && existsSync(macApp) ? macApp : 'tailscale',
    args: ['funnel', '--https=443', `http://127.0.0.1:${port}`],
    // Plain `serve` also prints a ts.net address, but only this heading means it is public.
    address: /Available on the internet[\s\S]*?(https:\/\/[a-z0-9.-]+\.ts\.net)/i,
    timeoutMs: 5 * 60_000, // the first time, the user has to open a link to allow Funnel
    show: true,
    install: 'https://tailscale.com/download',
  });
}

function open(options: { command: string; args: string[]; address: RegExp; timeoutMs: number; install: string; show?: boolean }): Promise<Tunnel> {
  const { command, args, address, timeoutMs, install, show } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    process.once('exit', () => child.kill());
    let output = '';
    let ready = false;
    const fail = (message: string) => {
      clearTimeout(timer);
      reject(new Error(message));
    };
    const timer = setTimeout(() => { child.kill(); fail(`${command} gave no public address in time.\n${output.slice(-1000)}`); }, timeoutMs);
    const onExit = () => fail(`${command} stopped before the address was ready.\n${output.slice(-1000)}`);
    child.once('error', () => fail(`${command} could not be started. Install it: ${install}`));
    child.once('close', onExit);
    const read = (data: Buffer) => {
      if (ready) return; // keep draining, or the tunnel blocks on a full pipe
      output += data;
      if (show) process.stderr.write(data);
      const url = output.match(address)?.[1];
      if (!url) return;
      ready = true;
      clearTimeout(timer);
      child.off('close', onExit);
      resolve({ url, process: child });
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
  });
}
