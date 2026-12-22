import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { sandbox, textOf } from './helpers.mjs';

let box, app, client, answer = true;
const asked = [];
const call = async (name, args = {}) => textOf(await client.callTool({ name, arguments: args }));

before(async () => {
  box = await sandbox();
  const { App } = await import('../dist/server.js');
  const { findClaude } = await import('../dist/claude.js');
  app = new App({ claudePath: findClaude(), allowBypass: false, approvals: 'local', waitMs: 10_000, log: () => {}, askLocally: async (question) => { asked.push(question); return answer; } });
  client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([app.createServer().connect(a), client.connect(b)]);
});
after(() => { app.close(); box.cleanup(); });

test('with local approvals only the person at the terminal can approve', async () => {
  assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'resolve_permission'));
  const create = async () => {
    const plan = await call('create_session', { folder: box.project });
    return call('create_session', { folder: box.project, confirmation_code: plan.match(/confirmation_code "(\w+)"/)[1] });
  };
  answer = false;
  assert.match(await create(), /declined this in the terminal/);
  answer = true;
  assert.match(await create(), /cannot answer for them/);

  const run = async (file) => {
    const waiting = await call('Bash', { command: `touch ${file}`, description: 'x' });
    assert.match(waiting, /asked in the terminal/);
    return call('wait_for_call', { call_id: waiting.match(/Call id: (\S+)/)[1] });
  };
  await run('yes.txt');
  assert.equal(existsSync(join(box.project, 'yes.txt')), true);
  assert.match(asked.at(-1), /touch yes\.txt/);
  answer = false;
  assert.match(await run('no.txt'), /declined/);
  assert.equal(existsSync(join(box.project, 'no.txt')), false);
});
