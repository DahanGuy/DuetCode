import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sandbox, textOf } from './helpers.mjs';

let box, Sessions, base, folders;
const open = [];
const make = (extra) => { const s = new Sessions({ ...base, ...extra }); open.push(s); return s; };
const bash = (sessions, entry, command, extra = {}) => sessions.use(entry.handle, (h) => h.callTool('Bash', { command, description: 'x', ...extra }));
const until = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 100)); assert.ok(check()); };

before(async () => {
  box = await sandbox();
  ({ Sessions } = await import('../dist/sessions.js'));
  const { findClaude } = await import('../dist/claude.js');
  base = { claudePath: findClaude(), allowBypass: false, returnAsks: true, waitMs: 10_000, log: () => {}, max: 8, idleMs: 60 * 60_000 };
  folders = ['a', 'b', 'c'].map((name) => {
    const path = join(box.root, name);
    mkdirSync(join(path, '.claude'), { recursive: true });
    writeFileSync(join(path, '.claude', 'settings.json'), '{"permissions":{"allow":["Bash(echo *)","Bash(pwd)","Bash(sleep *)"]}}');
    return realpathSync.native(path);
  });
});
after(async () => { await Promise.all(open.map((s) => s.close())); box.cleanup(); });

test('sessions run side by side in their own folders', async () => {
  const sessions = make();
  const [a, b] = await Promise.all([sessions.open({ cwd: folders[0] }), sessions.open({ cwd: folders[1] })]);
  assert.notEqual(a.handle, b.handle);
  assert.notEqual(a.sessionId, b.sessionId);
  const [inA, inB] = await Promise.all([bash(sessions, a, 'pwd'), bash(sessions, b, 'pwd')]);
  assert.match(textOf(inA), /\/a(\s|$)/);
  assert.match(textOf(inB), /\/b(\s|$)/);

  // A permission request in one does not hold up the other.
  const ask = await bash(sessions, a, 'touch file');
  assert.equal(ask.kind, 'permission');
  assert.match(textOf(await bash(sessions, b, 'echo free')), /free/);
  await assert.rejects(sessions.use(b.handle, (h) => h.resolvePermission(ask.ask.id, 'allow')), /not pending/);
  await sessions.use(a.handle, (h) => h.resolvePermission(ask.ask.id, 'deny'));

  // Loading a loaded session joins it instead of starting a second process.
  assert.equal(await sessions.open({ cwd: folders[0], resume: a.sessionId }), a);
  await assert.rejects(sessions.use('dc_guess', async () => {}), /not known/);
});

test('makes room by suspending the least recently used session, which resumes on use', async () => {
  const sessions = make({ max: 1 });
  const a = await sessions.open({ cwd: folders[0], permissionMode: 'acceptEdits' });
  const id = a.sessionId;
  const b = await sessions.open({ cwd: folders[1] });
  assert.equal(a.harness, null);
  assert.ok(a.tools.length);

  const all = await Promise.all([bash(sessions, a, 'echo one'), bash(sessions, a, 'echo two')]);
  assert.deepEqual(all.map((r) => textOf(r).slice(0, 3)), ['one', 'two']);
  assert.equal(b.harness, null);
  assert.equal(a.harness.sessionId, id);
  assert.equal(a.harness.mode, 'acceptEdits');

  // Not while it is waiting for the user.
  const ask = await bash(sessions, a, 'touch file2 && curl http://127.0.0.1:1');
  assert.equal(ask.kind, 'permission');
  await assert.rejects(bash(sessions, b, 'echo x'), /are busy/);
});

test('suspends idle sessions but not ones with background tasks, and revives crashed ones', async () => {
  const sessions = make({ idleMs: 700 });
  const [idle, working] = await Promise.all([sessions.open({ cwd: folders[0] }), sessions.open({ cwd: folders[2] })]);
  let started = await bash(sessions, working, 'sleep 30', { run_in_background: true });
  if (started.kind === 'permission') started = await sessions.use(working.handle, (h) => h.resolvePermission(started.ask.id, 'allow'));
  assert.match(textOf(started), /background/);
  await until(() => idle.harness === null);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.ok(working.harness, 'the session with a background task stays');

  const before = working.harness;
  before.process.kill('SIGKILL');
  await until(() => before.dead);
  assert.match(textOf(await bash(sessions, working, 'echo back')), /back/);
  assert.notEqual(working.harness, before);
});

test('starts in the mode Claude Code picks for the user', async () => {
  const sessions = make();
  for (const [setting, expected] of [['acceptEdits', 'acceptEdits'], ['plan', 'plan'], ['bypassPermissions', 'default'], [undefined, 'default']]) {
    box.file('config/settings.json', JSON.stringify(setting ? { permissions: { defaultMode: setting } } : {}));
    const entry = await sessions.open({ cwd: folders[0] });
    assert.equal(entry.mode, expected, String(setting));
  }
});
