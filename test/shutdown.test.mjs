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
const h = await Harness.start({ claudePath: findClaude(), cwd: process.argv[3], allowBypass: false, waitMs: 5000, log: () => {} });
console.log('ready');
process.on('SIGTERM', () => { h.close(); setTimeout(() => process.exit(), 1500); });
setInterval(() => {}, 1000);`;
const running = () => execFileSync('ps', ['-eo', 'pid,ppid,args'], { encoding: 'utf8' }).split('\n').filter((line) => line.includes('system-prompt-snapshot'));
const url = (path) => fileURLToPath(new URL(path, import.meta.url));

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`Claude Code does not outlive DuetCode after ${signal}`, { skip: process.platform === 'win32' }, async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', DRIVER, url('../dist/harness.js'), url('../dist/claude.js'), box.project], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve) => child.stdout.once('data', resolve));
    const mine = running().find((line) => line.trim().split(/\s+/)[1] === String(child.pid));
    assert.ok(mine);
    const pid = mine.trim().split(/\s+/)[0];
    child.kill(signal);
    let alive = true;
    for (let i = 0; i < 200 && alive; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      alive = running().some((line) => line.trim().split(/\s+/)[0] === pid);
    }
    assert.equal(alive, false);
  });
}
