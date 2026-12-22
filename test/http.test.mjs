import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { sandbox, textOf } from './helpers.mjs';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
let box, base, app, server, auth, client, tokens, clientId, handle;
const post = (path, body, json) => fetch(base + path, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded' },
  body: json ? JSON.stringify(body) : new URLSearchParams(body),
});
const call = async (name, args = {}) => {
  const mine = handle && !/^(create|load|list|get)_sessions?$/.test(name) ? { duetcode_session: handle } : {};
  const r = await client.callTool({ name, arguments: { ...mine, ...args } }); return { text: textOf(r), isError: r.isError }; };

before(async () => {
  box = await sandbox();
  const { App } = await import('../dist/server.js');
  const { OwnerAuth } = await import('../dist/auth.js');
  const { createHttpApp, listen } = await import('../dist/http.js');
  const { findClaude } = await import('../dist/claude.js');
  app = new App({ claudePath: findClaude(), allowBypass: false, approvals: 'chat', waitMs: 10_000, maxSessions: 8, idleMs: 3600_000, log: () => {}, askLocally: async () => false });
  const handler = { current: null };
  server = createServer();
  base = `http://localhost:${await listen(handler, server, 0)}`;
  auth = new OwnerAuth(new URL('/mcp', base));
  handler.current = createHttpApp(app, auth, new URL(base));
});
after(async () => { await client?.close(); await app.close(); server.close(); server.closeAllConnections(); box.cleanup(); });

test('rejects callers without a token and points them to sign-in', async () => {
  const response = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, true);
  assert.equal(response.status, 401);
  const metadata = response.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  const resource = await (await fetch(metadata)).json();
  assert.equal(resource.resource, `${base}/mcp`);
  const server = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
});

test('only Claude can register, and only the pairing code signs in', async () => {
  const evil = await post('/register', { redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }, true);
  assert.equal(evil.status, 400);
  const registered = await (await post('/register', { redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }, true)).json();
  clientId = registered.client_id;

  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: CALLBACK, response_type: 'code', state: 's1', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  const html = await (await fetch(`${base}/authorize?${query}`)).text();
  const request = html.match(/name="request" value="([^"]+)"/)[1];
  assert.equal((await post('/pair', { request, code: 'wrong' })).status, 403);
  const approved = await post('/pair', { request, code: auth.pairingCode });
  const target = new URL(approved.headers.get('location'));
  assert.equal(target.origin + target.pathname, CALLBACK);
  assert.equal(target.searchParams.get('state'), 's1');

  const grant = { grant_type: 'authorization_code', client_id: clientId, code: target.searchParams.get('code'), redirect_uri: CALLBACK };
  assert.equal((await post('/token', { ...grant, code_verifier: 'x'.repeat(43) })).status, 400);
  tokens = await (await post('/token', { ...grant, code_verifier: verifier })).json();
  assert.ok(tokens.access_token);
  assert.equal((await post('/token', { ...grant, code_verifier: verifier })).status, 400, 'codes work once');

  const refresh = { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token };
  tokens = await (await post('/token', refresh)).json();
  assert.ok(tokens.access_token);
  assert.equal((await post('/token', refresh)).status, 400, 'refresh tokens rotate');
});

test('drives a session end to end over MCP', async () => {
  client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } } }));
  assert.match(client.getInstructions(), /create_session/);
  let names = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.includes('create_session') && !names.includes('Bash'));
  assert.match((await call('call_tool', { name: 'Bash', arguments: {} })).text, /duetcode_session/);

  assert.match((await call('create_session', { folder: join(box.root, 'missing') })).text, /does not exist/);
  assert.match((await call('create_session', { folder: 'relative' })).text, /not an absolute path/);
  const plan = await call('create_session', { folder: box.project, name: 'Via MCP' });
  assert.match(plan.text, /NOT DONE YET/);
  const code = plan.text.match(/confirmation_code "(\w+)"/)[1];
  mkdirSync(join(box.root, 'other'));
  const other = await call('create_session', { folder: join(box.root, 'other'), confirmation_code: code });
  assert.match(other.text, /does not match/);
  assert.match(other.text, /has not trusted this folder/);

  const guide = await call('create_session', { folder: box.project, name: 'Via MCP', confirmation_code: code });
  assert.match(guide.text, /session guide/);
  handle = guide.text.match(/dc_\w+/)[0];
  assert.match(guide.text, /PINEAPPLE/);
  assert.match(guide.text, /\/example/);

  // Claude Code itself does not report a session before something was done in it.
  const freshId = guide.text.match(/- Session: (\S+)/)[1];
  assert.ok((await call('list_sessions')).text.includes(freshId));
  for (const tool of ['get_session', 'load_session']) assert.ok((await call(tool, { session_id: freshId })).text.includes(`folder: ${box.project}`), tool);
  const { tools } = await client.listTools();
  names = tools.map((tool) => tool.name);
  assert.ok(tools.find((tool) => tool.name === 'Bash').inputSchema.required.includes('duetcode_session'));
  assert.match((await call('Bash', { duetcode_session: undefined, command: 'echo x', description: 'x' })).text, /Pass duetcode_session/);
  assert.match((await call('Bash', { duetcode_session: 'dc_wrong', command: 'echo x', description: 'x' })).text, /not known/);
  assert.ok(names.includes('Bash') && names.includes('mcp__echo__shout'));
  assert.match((await call('Bash', { command: 'echo native', description: 'x' })).text, /native/);
  assert.match((await call('call_tool', { name: 'Bash', arguments: { command: 'echo dispatched', description: 'x' } })).text, /dispatched/);
  assert.match((await call('list_tools', { names: ['Read'] })).text, /file_path/);

  const ask = await call('Bash', { command: 'touch y', description: 'x' });
  assert.match(ask.text, /PERMISSION REQUIRED/);
  await call('resolve_permission', { permission_id: ask.text.match(/permission_id "(\w+)"/)[1], decision: 'allow_once' });

  assert.match((await call('run_command', { command: '/example example_works' })).text, /Example ran with: example_works/);
  assert.match((await call('get_command', { name: 'example' })).text, /<thing>/);
  assert.doesNotMatch((await call('list_commands')).text, /^\/clear/m);
  assert.match((await call('rename_session', { name: 'Renamed' })).text, /Renamed/);

  const list = await call('list_sessions', { search: 'renamed' });
  assert.match(list.text, /1 session/);
  const id = list.text.match(/id: (\S+)/)[1];
  assert.match((await call('get_session', { session_id: id })).text, /\[Bash /);
  const join1 = await call('load_session', { session_id: id });
  assert.match(join1.text, /already loaded in DuetCode/);
  const joined = await call('load_session', { session_id: id, confirmation_code: join1.text.match(/confirmation_code "(\w+)"/)[1] });
  assert.ok(joined.text.includes(handle), 'a chat that lost its handle gets it back');

  const second = await call('create_session', { folder: join(box.root, 'other') });
  const secondGuide = await call('create_session', { folder: join(box.root, 'other'), confirmation_code: second.text.match(/confirmation_code "(\w+)"/)[1] });
  const otherHandle = secondGuide.text.match(/dc_\w+/)[0];
  assert.notEqual(otherHandle, handle);
  assert.match((await call('Bash', { duetcode_session: otherHandle, command: 'pwd', description: 'x' })).text, /\/other/);
  assert.match((await call('Bash', { command: 'pwd', description: 'x' })).text, /\/project/, 'the first session still works after switching');
  assert.match((await call('mcp__echo__shout', { duetcode_session: otherHandle, text: 'x' })).text, /Unknown tool/);
  const overview = await call('status', { duetcode_session: undefined });
  assert.match(overview.text, /[\\/]other/);
  assert.ok(!overview.text.includes(otherHandle), 'handles are not handed out');

  assert.match((await call('set_permission_mode', { mode: 'bypassPermissions' })).text, /Invalid option/);
  const change = await call('set_permission_mode', { mode: 'acceptEdits' });
  const done = await call('set_permission_mode', { mode: 'acceptEdits', confirmation_code: change.text.match(/confirmation_code "(\w+)"/)[1] });
  assert.match(done.text, /now acceptEdits/);
  assert.match((await call('Write', { file_path: join(box.project, 'w.txt'), content: 'hi' })).text, /created/i);
  assert.match((await call('status')).text, /echo: connected/);
});

test('a stale MCP session id gets 404 so the client reconnects', async () => {
  const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tokens.access_token}`, 'mcp-session-id': 'old' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  assert.equal(response.status, 404);
});
