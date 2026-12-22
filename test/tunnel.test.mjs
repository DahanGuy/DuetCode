import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';

const skip = process.platform !== 'linux';
let bin, tunnel;
const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" > ${bin}/${name}.args\n${body}\n`, { mode: 0o755 });
before(async () => {
  bin = mkdtempSync(join(tmpdir(), 'duetcode-bin-'));
  process.env.PATH = bin + delimiter + process.env.PATH;
  tunnel = await import('../dist/tunnel.js');
});
after(() => rmSync(bin, { recursive: true }));

test('tailscale funnel: waits for approval, then reads the public address', { skip }, async () => {
  fake('tailscale', `echo "Funnel is not enabled on your tailnet."; echo "To enable, visit: https://login.tailscale.com/f/funnel?node=x"; sleep 0.5
printf 'Available on the internet:\\n\\nhttps://box.tail1234.ts.net/\\n|-- proxy http://127.0.0.1:8765\\n\\nPress Ctrl+C to exit.\\n'; exec sleep 30`);
  const opened = await tunnel.openTailscale(8765);
  opened.process.kill();
  assert.equal(opened.url, 'https://box.tail1234.ts.net');
  assert.equal(readFileSync(join(bin, 'tailscale.args'), 'utf8').trim(), 'funnel --https=443 http://127.0.0.1:8765');
});

test('tailscale funnel: a tailnet-only address is not accepted, and errors are shown', { skip }, async () => {
  fake('tailscale', `printf 'Available within your tailnet:\\n\\nhttps://box.tail1234.ts.net/\\n'; echo 'port 443 is already in use' >&2; exit 1`);
  await assert.rejects(tunnel.openTailscale(8765), /already in use/);
});

test('cloudflared: reads the temporary address', { skip }, async () => {
  fake('cloudflared', 'echo "INF https://api.trycloudflare.com" >&2; echo "INF | https://some-words.trycloudflare.com |" >&2; exec sleep 30');
  const opened = await tunnel.openCloudflare(8765);
  opened.process.kill();
  assert.equal(opened.url, 'https://some-words.trycloudflare.com');
});
