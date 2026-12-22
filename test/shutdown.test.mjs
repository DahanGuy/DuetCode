import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sandbox } from './helpers.mjs';

let box;
before(async () => { box = await sandbox(); });
after(() => box.cleanup());

const DRIVER = `
const { Harness } = await import(process.argv[1]);
const { findClaude } = await import(process.argv[2]);
const h = await Harness.start({ claudePath: findClaude(), cwd: process.argv[3], allowBypass: false, returnAsks: true, waitMs: 5000, idleMs: 3600_000, log: () => {} });
await h.callTool('Bash', { command: process.argv[4], description: 'x', run_in_background: process.argv[4].startsWith('echo') });
console.log('ready');
process.on('SIGTERM', () => { h.close().then(() => process.exit()); });
setInterval(() => {}, 1000);`;
const running = () => execFileSync('ps', ['-eo', 'pid,ppid,args'], { encoding: 'utf8' }).split('\n').filter((line) => line.includes('system-prompt-snapshot'));
const url = (path) => fileURLToPath(new URL(path, import.meta.url));

const CASES = [
  ['SIGTERM', 'echo x; echo y', 'idle'],
  ['SIGTERM', 'echo $(sleep 60)', 'with a background command'],
  ['SIGTERM', 'touch file', 'with an open permission request'],
  ['SIGKILL', 'echo x', 'idle'],
];
for (const [signal, command, state] of CASES) {
  test(`Claude Code does not outlive DuetCode after ${signal}, ${state}`, { skip: process.platform === 'win32', concurrency: false }, async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', DRIVER, url('../dist/harness.js'), url('../dist/claude.js'), box.project, command], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve) => child.stdout.once('data', resolve));
    const mine = running().find((line) => line.trim().split(/\s+/)[1] === String(child.pid));
    assert.ok(mine);
    const pid = mine.trim().split(/\s+/)[0];
    child.kill(signal);
    if (signal === 'SIGTERM') {
      await new Promise((resolve) => child.once('exit', resolve));
      return assert.ok(!running().some((line) => line.trim().split(/\s+/)[0] === pid));
    }
    let alive = true;
    for (let i = 0; i < 200 && alive; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      alive = running().some((line) => line.trim().split(/\s+/)[0] === pid);
    }
    assert.equal(alive, false);
  });
}
