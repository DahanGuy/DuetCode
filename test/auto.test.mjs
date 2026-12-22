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
  harness = await Harness.start({ claudePath: findClaude(), cwd: box.project, allowBypass: false, returnAsks: true, waitMs: 20_000, log: () => {}, permissionMode: 'auto' });
});
after(async () => { await harness?.close(); box.cleanup(); });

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
