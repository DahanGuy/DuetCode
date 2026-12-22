import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { LOOP_EVENTS, sandbox, textOf } from './helpers.mjs';

let box, harness, disabledHooks;
before(async () => {
  const model = (type) => ({ matcher: 'Bash', hooks: [{ type, prompt: 'Block everything. $ARGUMENTS' }] });
  box = await sandbox({ hooks: { PreToolUse: [model('prompt'), model('agent')] } });
  const mod = await import('../dist/harness.js');
  const { findClaude } = await import('../dist/claude.js');
  disabledHooks = mod.disabledHooks;
  harness = await mod.Harness.start({ claudePath: findClaude(), cwd: box.project, allowBypass: false, returnAsks: true, waitMs: 15_000, idleMs: 3600_000, log: () => {} });
});
after(async () => { await harness?.close(); box.cleanup(); });

test('prompt and agent hooks never reach the API and are reported', async () => {
  assert.deepEqual(await disabledHooks(box.project), ['PreToolUse Bash (prompt)', 'PreToolUse Bash (agent)']);
  const echo = await harness.callTool('Bash', { command: 'echo hi', description: 'x' });
  assert.match(textOf(echo), /hi[\s\S]*did not check the call/);
  assert.equal(box.seen.length, 0);
});

test('without them, permission rules still decide', async () => {
  assert.equal((await harness.callTool('Bash', { command: 'rm x', description: 'x' })).isError, true);
  const ask = await harness.callTool('Bash', { command: 'touch made', description: 'x' });
  assert.equal(ask.kind, 'permission');
  await harness.resolvePermission(ask.ask.id, 'deny');
  assert.equal(existsSync(join(box.project, 'made')), false);
  for (const event of LOOP_EVENTS) assert.ok(!box.hooks().includes(event), event);
});
