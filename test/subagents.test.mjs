import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LOOP_EVENTS, sandbox, textOf } from './helpers.mjs';

let box, app, client, main, hookInput;
const call = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  return { text: textOf(result), isError: result.isError === true };
};
const on = (handle) => (name, args = {}) => call(name, { duetcode_session: handle, ...args });
const bash = (chat, command, extra = {}) => chat('Bash', { command, description: 'x', ...extra });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const idIn = (text) => text.match(/Subagent (\w+)/)[1];

/** What a Duet task does first. */
async function join_(launch) {
  const { text: guide } = await call('join_subagent', { join_code: launch.match(/join_\w{10,}/)[0] });
  return { guide, id: idIn(launch), run: on(guide.match(/da_\w+/)[0]) };
}
const spawn = async (type, prompt = 'JOB-TEXT', extra = {}) => {
  const launch = await main('start_subagent', { type, description: `d ${type}`, prompt, ...extra });
  assert.equal(launch.isError, false, launch.text);
  return join_(launch.text);
};

before(async () => {
  hookInput = `/tmp/duetcode-hook-${process.pid}`;
  // Rejects a report that says "draft".
  const gate = { matcher: 'worker', hooks: [{ type: 'command', command: `cat > ${hookInput}; if grep -q '"last_assistant_message":"draft' ${hookInput}; then echo 'ADD TESTS FIRST' >&2; exit 2; fi` }] };
  box = await sandbox();
  const settings = JSON.parse(readFileSync(join(box.project, '.claude/settings.json'), 'utf8'));
  settings.hooks.SubagentStop.push(gate);
  settings.permissions.allow.push('Bash(sleep *)', 'Bash(pwd)');
  box.file('project/.claude/settings.json', JSON.stringify(settings));
  execSync('git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm x', { cwd: box.project });

  const { App } = await import('../dist/server.js');
  const { findClaude } = await import('../dist/claude.js');
  app = new App({ claudePath: findClaude(), allowBypass: false, approvals: 'chat', waitMs: 8_000, maxSessions: 8, idleMs: 3600_000, log: () => {}, askLocally: async () => false });
  client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([app.createServer().connect(a), client.connect(b)]);
  const plan = await call('create_session', { folder: box.project });
  const guide = await call('create_session', { folder: box.project, confirmation_code: plan.text.match(/confirmation_code "(\w+)"/)[1] });
  assert.match(guide.text, /reviewer: Reviews code/);
  main = on(guide.text.match(/dc_\w+/)[0]);
});
after(async () => { await app.close(); box.cleanup(); execSync(`rm -f ${hookInput}`); });

test('a task joins, works within its limits, and hands in a report', async () => {
  const launch = (await main('start_subagent', { type: 'reviewer', description: 'check it', prompt: 'JOB-TEXT' })).text;
  assert.match(launch, /You are a subagent for DuetCode[\s\S]*MUST mark this task as done/);
  const agent = await join_(launch);
  assert.match((await call('join_subagent', { join_code: launch.match(/join_\w{10,}/)[0] })).text, /works once/);
  for (const part of [/You are a SUBAGENT/, /MARK YOUR DUET TASK AS DONE/, /REVIEWER-RULES/, /PINEAPPLE/, /Say hello to/, /JOB-TEXT/, /Your tools: Bash, Read\n/]) assert.match(agent.guide, part);
  assert.doesNotMatch(agent.guide, /total_tokens|billing-header|DuetCode session guide/);

  const echo = await bash(agent.run, 'echo hi');
  assert.equal(echo.text.trim(), 'hi');
  assert.match((await bash(agent.run, 'rm x')).text, /denied/);
  assert.match((await agent.run('Write', { file_path: join(box.project, 'z'), content: 'x' })).text, /Unknown tool/);
  for (const [name, args] of [['set_permission_mode', { mode: 'auto' }], ['start_subagent', { type: 'worker', description: 'x', prompt: 'x' }], ['run_command', { command: '/greet' }], ['stop_subagent', { id: agent.id }]]) {
    assert.match((await agent.run(name, args)).text, /for the main chat/, name);
  }
  assert.match((await agent.run('get_guide')).text, /You are a SUBAGENT/);

  assert.match((await agent.run('finish_subagent', { report: 'FOUND-NOTHING' })).text, /MUST now mark your Duet task as done/);
  assert.match((await bash(agent.run, 'echo late')).text, /has ended[\s\S]*mark your task as done/);
  const next = await bash(main, 'echo next');
  assert.match(next.text, /next[\s\S]*subagent \w+ ended/);
  assert.doesNotMatch(next.text, /task-notification/);
  assert.match((await main('wait_for_subagent')).text, /finished\nReport[\s\S]*FOUND-NOTHING/);
  assert.match((await main('wait_for_subagent')).text, /no subagent to wait for/);
});

test('runs in parallel, with separate permission requests', async () => {
  const [a, b] = [await spawn('reviewer'), await spawn('worker')];
  assert.match(b.guide, /mcp__echo__shout/);
  const start = Date.now();
  const all = await Promise.all([bash(a.run, 'sleep 2; echo A'), bash(b.run, 'sleep 2; echo B'), bash(main, 'sleep 2; echo M')]);
  assert.deepEqual(all.map((r) => r.text.trim()[0]), ['A', 'B', 'M']);
  assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`);

  const asks = [await bash(a.run, 'touch by-a'), await bash(b.run, 'touch by-b')].map((r) => ({ perm: r.text.match(/perm_\w+/)[0], id: r.text.match(/Call id: (\w+)/)[1] }));
  assert.match((await bash(main, 'echo free')).text, /free/);
  assert.match((await main('status')).text, /Subagent "d reviewer"[\s\S]*Subagent "d worker"/);
  assert.match((await b.run('resolve_permission', { permission_id: asks[0].perm, decision: 'allow_once' })).text, /not pending/, 'not for another subagent');
  await b.run('resolve_permission', { permission_id: asks[1].perm, decision: 'deny' });
  assert.match((await main('resolve_permission', { permission_id: asks[0].perm, decision: 'allow_once' })).text, /Passed on/);
  assert.equal((await a.run('wait_for_call', { call_id: asks[0].id })).isError, false);
  assert.deepEqual(['by-a', 'by-b'].map((name) => existsSync(join(box.project, name))), [true, false]);

  await Promise.all([a, b].map((agent) => agent.run('finish_subagent', { report: `REPORT-${agent.id}` })));
  const reports = (await main('wait_for_subagent')).text;
  for (const agent of [a, b]) assert.ok(reports.includes(`REPORT-${agent.id}`));
});

test('a SubagentStop hook can send the subagent back to work', async () => {
  const agent = await spawn('worker');
  assert.match((await agent.run('finish_subagent', { report: 'draft' })).text, /NOT FINISHED[\s\S]*Do not mark[\s\S]*ADD TESTS FIRST/);
  assert.match((await bash(agent.run, 'echo more')).text, /more/);
  assert.match((await agent.run('finish_subagent', { report: 'final' })).text, /handed in/);
  assert.match((await main('wait_for_subagent', { ids: [agent.id] })).text, /final/);
});

test('tool hooks keep running for one subagent while another ends', async () => {
  const [a, b] = [await spawn('worker'), await spawn('worker')];
  const count = () => box.hooks().filter((event) => event === 'PostToolUse').length;
  await pause(300);
  const before = count();
  const steady = (async () => { for (let i = 0; i < 30; i++) await bash(b.run, `echo ${i}`); })();
  await a.run('finish_subagent', { report: 'x' });
  for (let i = 0; i < 20; i++) await bash(main, `echo m${i}`);
  await steady;
  await pause(300);
  assert.equal(count() - before, 50);
  await b.run('finish_subagent', { report: 'y' });
});

test('worktrees, long commands, commands in the main session, a lost task, stopping', async () => {
  const tree = await spawn('worker', 'x', { worktree: true });
  assert.match((await bash(tree.run, 'pwd')).text, /\.claude\/worktrees\//);
  const long = bash(tree.run, 'sleep 11; echo done');
  // The main turn can end and start again without touching the subagent.
  assert.match((await main('run_command', { command: '/usage' })).text, /cost/i);
  assert.match((await main('run_command', { command: '/example still_works' })).text, /still_works/);
  assert.match((await long).text, /background/);

  const relaunch = await main('list_subagents', { new_code_for: tree.id });
  assert.match((await bash(tree.run, 'echo old')).text, /not known/);
  const again = await join_(relaunch.text);
  assert.match((await bash(again.run, 'echo new')).text, /new/);

  assert.match((await main('stop_subagent', { id: tree.id })).text, /was stopped/);
  assert.match((await bash(again.run, 'echo x')).text, /has ended \(stopped\)/);
  assert.match((await main('list_subagents')).text, /stopped/);
});

test('a skill that needs a subagent gets one', async () => {
  let launch = await main('Skill', { skill: 'forked' });
  if (/perm_/.test(launch.text)) launch = await main('resolve_permission', { permission_id: launch.text.match(/perm_\w+/)[0], decision: 'allow_once' });
  assert.match(launch.text, /holds up the session/);
  const agent = await join_(launch.text);
  assert.match(agent.guide, /Do things\./);
  assert.match((await bash(agent.run, 'echo in')).text, /in/);
  await agent.run('finish_subagent', { report: 'SKILL-REPORT' });
  assert.match((await main('wait_for_call', { call_id: launch.text.match(/call_id "(\w+)"/)[1] })).text, /SKILL-REPORT/);
  assert.match((await bash(main, 'echo ok')).text, /ok/);
});

test('refuses unknown types and more than four at once', async () => {
  assert.match((await main('start_subagent', { type: 'nope', description: 'x', prompt: 'x' })).text, /no subagent type "nope"[\s\S]*reviewer/);
  const running = [];
  for (let i = 0; i < 4; i++) running.push(await spawn('reviewer'));
  assert.match((await main('start_subagent', { type: 'reviewer', description: 'x', prompt: 'x' })).text, /limit/);
  await Promise.all(running.map((agent) => main('stop_subagent', { id: agent.id })));
  assert.match((await main('status')).text, /Subagents running: none/);
});

test('subagent hooks ran, agent-loop hooks and API requests did not', () => {
  const ran = new Set(box.hooks());
  for (const event of ['SubagentStart', 'SubagentStop']) assert.ok(ran.has(event), event);
  for (const event of LOOP_EVENTS) assert.ok(!ran.has(event), event);
  assert.deepEqual(box.seen.map((r) => r.url), []);
});
