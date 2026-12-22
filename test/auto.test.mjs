import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sandbox, textOf } from './helpers.mjs';

let box, harness;
before(async () => {
  box = await sandbox({ reply: (body) => `<severity>${JSON.stringify(body).includes('blockme') ? 100 : 0}</severity>` });
  delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC; // auto mode refuses to run with it
  const { Harness } = await import('../dist/harness.js');
  const { findClaude } = await import('../dist/claude.js');
  harness = await Harness.start({ claudePath: findClaude(), cwd: box.project, allowBypass: false, returnAsks: true, waitMs: 20_000, idleMs: 3600_000, log: () => {}, permissionMode: 'auto' });
});
after(async () => { await harness?.close(); box.cleanup(); });

test('in auto mode a subagent reports through the review step', async () => {
  const start = await harness.startAgent({ type: 'reviewer', prompt: 'job', description: 'd', worktree: false });
  const waiting = await harness.agentOfCall(start.callId);
  const agent = harness.join(waiting.joinCode);
  assert.ok(!agent.lane.tools.some((tool) => tool.name === 'SubagentHandback'));
  await harness.callTool('Bash', { command: 'touch by-agent', description: 'x' }, agent);
  assert.equal(existsSync(join(box.project, 'by-agent')), true);
  assert.deepEqual(await harness.finishAgent(agent, 'AUTO-REPORT'), { kind: 'finished' });
  assert.equal(agent.report, 'AUTO-REPORT');
  assert.match(textOf(await harness.callTool('Bash', { command: 'echo next', description: 'x' })), /subagent \w+ ended/);
  assert.ok(!box.hooks().includes('UserPromptSubmit'));
});

test('subagents that no task joins are stopped', async () => {
  const start = await harness.startAgent({ type: 'reviewer', prompt: 'job', description: 'd', worktree: false });
  const agent = await harness.agentOfCall(start.callId);
  agent.lastUsed = 0;
  harness.stopAbandoned();
  await harness.waitForAgents([agent]);
  assert.equal(agent.status, 'stopped');
  assert.match(agent.report, /no task joined/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(harness.busy, false);
});

test('auto mode lets the classifier decide', async () => {
  assert.equal(harness.mode, 'auto');
  const good = await harness.callTool('Bash', { command: 'curl -s http://127.0.0.1:1/; touch fine', description: 'x' });
  assert.equal(good.kind, 'done', JSON.stringify(good));
  assert.equal(existsSync(join(box.project, 'fine')), true);
  const request = box.seen.find((r) => /severity|transcript/.test(JSON.stringify(r.body)));
  assert.ok(request, 'the classifier request reached the API');
  assert.equal(request.headers['x-api-key'], 'sk-ant-test');

  const bad = await harness.callTool('Bash', { command: 'curl -s http://127.0.0.1:1/; touch blockme', description: 'x' });
  assert.equal(existsSync(join(box.project, 'blockme')), false);
  assert.ok(bad.kind === 'permission' || bad.isError, textOf(bad));
  assert.ok(box.hooks().includes('PermissionDenied') || bad.kind === 'permission');
});
