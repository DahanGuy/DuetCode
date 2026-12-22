import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { LOOP_EVENTS, sandbox, textOf } from './helpers.mjs';

let box, Harness, claudePath, harness;
const start = (extra = {}) => Harness.start({ claudePath, cwd: box.project, allowBypass: false, returnAsks: true, waitMs: 5_000, idleMs: 3600_000, log: () => {}, ...extra });

before(async () => {
  box = await sandbox();
  ({ Harness } = await import('../dist/harness.js'));
  claudePath = (await import('../dist/claude.js')).findClaude();
  harness = await start({ name: 'First name' });
});
after(async () => { await harness?.close(); box.cleanup(); });

test('loads the session context, tools and commands', () => {
  assert.match(harness.context, /PINEAPPLE/);
  assert.match(harness.context, /greet: Greets someone/);
  assert.doesNotMatch(harness.context, /You are powered by/);
  const names = harness.tools.map((tool) => tool.name);
  for (const name of ['Bash', 'Read', 'Edit', 'Write', 'Skill', 'mcp__echo__shout']) assert.ok(names.includes(name), name);
  for (const name of ['Agent', 'WebSearch', 'AskUserQuestion', 'Workflow']) assert.ok(!names.includes(name), name);
});

test('runs allowed tools, enforces deny rules, asks for the rest', async () => {
  const echo = await harness.callTool('Bash', { command: 'echo hello', description: 'x' });
  assert.equal(echo.kind, 'done');
  assert.match(textOf(echo), /hello/);

  const denied = await harness.callTool('Bash', { command: 'rm nothing', description: 'x' });
  assert.equal(denied.isError, true);
  assert.match(textOf(denied), /denied/);

  const target = join(box.project, 'made');
  const ask = await harness.callTool('Bash', { command: 'touch made', description: 'x' });
  assert.equal(ask.kind, 'permission');
  assert.equal(existsSync(target), false);
  await assert.rejects(harness.callTool('Read', { file_path: target }), /still open/);
  const refused = await harness.resolvePermission(ask.ask.id, 'deny', 'not now');
  assert.match(textOf(refused), /not now/);
  assert.equal(existsSync(target), false);

  const again = await harness.callTool('Bash', { command: 'touch made', description: 'x' });
  await harness.resolvePermission(again.ask.id, 'allow');
  assert.equal(existsSync(target), true);
});

test('runs MCP tools and remembers a session approval', async () => {
  const first = await harness.callTool('mcp__echo__shout', { text: 'hey' });
  assert.equal(first.kind, 'permission');
  assert.match(textOf(await harness.resolvePermission(first.ask.id, 'allow_session')), /HEY/);
  assert.match(textOf(await harness.callTool('mcp__echo__shout', { text: 'you' })), /YOU/);
});

test('refuses hidden tools', async () => {
  await assert.rejects(harness.callTool('Agent', { prompt: 'x' }), /use start_subagent/);
});

test('runs prompt, user-only and local commands', async () => {
  const greet = await harness.runCommand('greet', 'Ann');
  assert.match(textOf(greet.outcome), /Say hello to Ann politely/);
  const example = await harness.runCommand('example', 'example_works');
  assert.equal(example.kind, 'prompt');
  assert.match(example.text, /Example ran with: example_works. Shell: hi/);
  const usage = await harness.runCommand('usage', '');
  assert.equal(usage.kind, 'output');
  assert.match(usage.text, /cost/i);
  await assert.rejects(harness.runCommand('context', ''), /not available/);
  await assert.rejects(harness.runCommand('clear', ''), /not available/);
  await assert.rejects(harness.runCommand('nope', ''), /no \/nope command/);
  assert.match(textOf(await harness.callTool('Bash', { command: 'echo after', description: 'x' })), /after/);
});

test('cancels a waiting call and keeps working', async () => {
  const call = await harness.callTool('Bash', { command: 'touch never', description: 'x' });
  assert.equal(call.kind, 'permission');
  await harness.cancel();
  assert.equal((await harness.waitForCall(call.callId)).isError, true);
  assert.match(textOf(await harness.callTool('Bash', { command: 'echo alive', description: 'x' })), /alive/);
});

test('moves a long command to the background', async () => {
  let call = await harness.callTool('Bash', { command: 'echo a; sleep 12', description: 'x' });
  if (call.kind === 'permission') call = await harness.resolvePermission(call.ask.id, 'allow');
  assert.equal(call.kind, 'done');
  assert.match(textOf(call), /background/);
});

test('serializes parallel calls', async () => {
  const all = await Promise.all([1, 2, 3].map((n) => harness.callTool('Bash', { command: `echo n${n}`, description: 'x' })));
  assert.deepEqual(all.map((r) => textOf(r).slice(0, 2)), ['n1', 'n2', 'n3']);
});

test('neither does one that arrives around a cancelled call', async () => {
  for (const pause of [0, 700, 1500]) {
    let task = await harness.callTool('Bash', { command: 'echo bg; sleep 1', description: 'x', run_in_background: true });
    if (task.kind === 'permission') task = await harness.resolvePermission(task.ask.id, 'allow');
    await new Promise((resolve) => setTimeout(resolve, pause));
    assert.equal((await harness.callTool('Bash', { command: 'touch never', description: 'x' })).kind, 'permission');
    await harness.cancel();
    await new Promise((resolve) => setTimeout(resolve, 1600 - pause));
    assert.equal(box.prompts(), '');
  }
  assert.match(textOf(await harness.callTool('Bash', { command: 'echo alive', description: 'x' })), /alive/);
});

test('the notice of a finished background command does not fire UserPromptSubmit', async () => {
  const background = async (command) => {
    const outcome = await harness.callTool('Bash', { command, description: 'x', run_in_background: true });
    return outcome.kind === 'permission' ? harness.resolvePermission(outcome.ask.id, 'allow') : outcome;
  };
  const next = async (command) => textOf(await harness.callTool('Bash', { command, description: 'x' }));
  for (const command of ['echo one', 'rm denied']) { // the next call may also be refused
    await background('echo bg; sleep 1');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.match(await next(command), /task-notification/, 'the notice arrives');
  }
  // Ones that end at once hit every moment between two requests.
  let seen = '';
  for (let i = 0; i < 15; i++) seen += textOf(await background('echo bg')) + await next('echo one');
  assert.ok(seen.match(/<task-notification>/g).length >= 15); // the long command of an earlier test may add its own
  assert.equal(box.prompts(), '');

  // With a notice still waiting, a typed command must not land in the notice's own turn.
  await background('echo bg; sleep 1');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.match((await harness.runCommand('example', 'after_notice')).text, /Example ran with: after_notice/);
  assert.match(textOf(await harness.callTool('Bash', { command: 'echo fine', description: 'x' })), /fine/);
});

test('tool hooks ran and agent-loop hooks did not', () => {
  const ran = new Set(box.hooks());
  for (const event of ['SessionStart', 'PreToolUse', 'PostToolUse', 'PermissionRequest']) assert.ok(ran.has(event), event);
  assert.equal(box.prompts(), '');
  for (const event of LOOP_EVENTS) assert.ok(!ran.has(event), event);
});

test('nothing reached the API, not even token counts', async () => {
  writeFileSync(join(box.project, 'big.txt'), 'word and more text\n'.repeat(4000)); // big enough for Read to count
  assert.match(textOf(await harness.callTool('Read', { file_path: join(box.project, 'big.txt') })), /word and more/);
  assert.deepEqual(box.seen.map((r) => r.url), []);
});

test('renames, then resumes the same session with its context', async () => {
  await harness.rename('Second name');
  const id = harness.sessionId;
  await harness.close();
  const { getSessionInfo } = await import('@anthropic-ai/claude-agent-sdk');
  assert.equal((await getSessionInfo(id)).customTitle, 'Second name');
  harness = await start({ resume: id });
  assert.equal(harness.sessionId, id);
  assert.match(harness.context, /PINEAPPLE/);
  assert.match(harness.context, /greet: Greets someone/);
  assert.match(textOf(await harness.callTool('Bash', { command: 'echo resumed', description: 'x' })), /resumed/);
  for (const event of LOOP_EVENTS) assert.ok(!box.hooks().includes(event), event);
});

test('a resumed terminal session gets its own system prompt and the full history', async () => {
  const id = harness.sessionId;
  await harness.close();
  const before = box.seen.length;
  await new Promise((resolve) => spawn(claudePath, ['-p', '--resume', id, 'hi'], { cwd: box.project, stdio: 'ignore' }).on('exit', resolve));
  const request = box.seen.slice(before).find((r) => r.body.tools?.length);
  assert.doesNotMatch(JSON.stringify(request.body.system), /DUETCODE-MAIN-LOOP/);
  assert.match(JSON.stringify(request.body.messages), /echo resumed/);
});
