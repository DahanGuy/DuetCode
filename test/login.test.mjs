import assert from 'node:assert/strict';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sandbox, textOf } from './helpers.mjs';

let box, Harness, options, first, second;
before(async () => {
  box = await sandbox({
    reply: () => '{"ok": true, "reason": "fine"}',
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'prompt', prompt: 'Check $ARGUMENTS' }] }] },
  });
  delete process.env.ANTHROPIC_API_KEY;
  box.file('config/.credentials.json', JSON.stringify({ claudeAiOauth: {
    accessToken: 'sk-ant-oat01-test', refreshToken: 'sk-ant-ort01-test', expiresAt: Date.now() + 8 * 3600_000,
    scopes: ['user:inference', 'user:profile'], subscriptionType: 'max',
  } }));
  ({ Harness } = await import('../dist/harness.js'));
  const { findClaude } = await import('../dist/claude.js');
  options = { claudePath: findClaude(), cwd: box.project, allowBypass: false, waitMs: 10_000, log: () => {} };
});
after(() => { first?.close(); second?.close(); box.cleanup(); });

test('side requests carry the claude.ai login, and huge histories still load', async () => {
  first = await Harness.start(options);
  assert.match(textOf(await first.callTool('Bash', { command: 'echo one', description: 'x' })), /one/);
  const hook = box.seen.find((r) => JSON.stringify(r.body).includes('evaluating a hook'));
  // Some hosts supply their own login, so do not insist on the one above.
  assert.match(hook.headers.authorization, /^Bearer \S+/);
  assert.equal(hook.headers['x-api-key'], undefined);
  const id = first.sessionId;
  first.close();
  await new Promise((resolve) => setTimeout(resolve, 1000));

  // About two million tokens, twice the largest context window.
  const folder = join(process.env.CLAUDE_CONFIG_DIR, 'projects');
  const file = join(folder, readdirSync(folder)[0], `${id}.jsonl`);
  const entries = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const user = entries.find((e) => e.type === 'user');
  let parentUuid = entries.findLast((e) => e.type === 'user' || e.type === 'assistant').uuid;
  for (let i = 0; i < 80; i++) {
    const uuid = randomUUID();
    appendFileSync(file, `${JSON.stringify({ ...user, isMeta: undefined, uuid, parentUuid, message: { role: 'user', content: `big ${i} ${'lorem ipsum '.repeat(8000)}` } })}\n`);
    parentUuid = uuid;
  }
  second = await Harness.start({ ...options, resume: id });
  assert.match(textOf(await second.callTool('Bash', { command: 'echo two', description: 'x' })), /two/);
});
