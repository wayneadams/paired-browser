import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { startBroker } from '../src/broker.js';
import { Router } from '../src/router.js';
import { rpc } from '../src/transport.js';
import { win } from './fixtures.js';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = path.join(root, 'native', 'bin', 'Release', 'net9.0-windows', 'PairedBrowser.Native.exe');
let built = false; try { await fs.access(exe); built = true; } catch {}
test('real native-host process forwards Edge framing to broker and unsolicited commands back', { skip: process.platform !== 'win32' || !built }, async t => {
  const state = { token: randomUUID(), pipe: `\\\\.\\pipe\\paired-native-broker-${randomUUID()}` };
  const router = new Router({ discover: async () => [win(1, 'Code', 'a', 'workspace - Visual Studio Code'), win(2, 'msedge', 'a', 'Edge')] });
  const broker = await startBroker({ state, router });
  const origin = `chrome-extension://${'a'.repeat(32)}/`;
  const child = spawn(exe, [origin, '--parent-window=2'], { windowsHide: true, env: { ...process.env, PAIRED_BROWSER_PIPE: state.pipe, PAIRED_BROWSER_TOKEN: state.token } });
  t.after(async () => { child.kill(); await broker.close(); });
  const meta = { version: 1, bridgeId: randomUUID(), profileId: randomUUID(), epoch: randomUUID() };
  let pending = Buffer.alloc(0), stderr = '';
  child.stderr.on('data', data => stderr += data);
  const waiting = [];
  function send(message) {
    const json = Buffer.from(JSON.stringify({ ...meta, ...message }));
    const size = Buffer.alloc(4); size.writeUInt32LE(json.length); child.stdin.write(Buffer.concat([size, json]));
  }
  function wait(kind) { return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`${kind} timed out: ${stderr}`)), 5000); waiting.push({ kind, resolve: message => { clearTimeout(timer); resolve(message); } }); }); }
  let owned;
  child.stdout.on('data', data => {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 4 && pending.length >= pending.readUInt32LE(0) + 4) {
      const size = pending.readUInt32LE(0), message = JSON.parse(pending.subarray(4, size + 4)); pending = pending.subarray(size + 4);
      const i = waiting.findIndex(w => w.kind === message.kind); if (i >= 0) waiting.splice(i, 1)[0].resolve(message);
      if (message.kind === 'command') {
        let result;
        if (message.operation === 'open') { owned = { tabId: 100, windowId: 20, url: message.args.url }; result = owned; }
        else result = { tabs: owned ? [owned] : [] };
        send({ kind: 'result', id: message.id, result });
      }
    }
  });
  let ack = wait('hello.ack'); send({ kind: 'hello', auth: 'must-be-overwritten', native: { parentWindow: 'bad', origin: 'bad' } }); await ack;
  ack = wait('inventory.ack'); send({ kind: 'inventory', id: 'inventory', windows: [{ windowId: 20, tabs: [{ tabId: 10 }] }] }); await ack;
  ack = wait('map.ack'); send({ kind: 'map', windowId: 20, tabId: 10, nonce: randomUUID() }); await ack;
  const session = await rpc('session.start', { workspace: 'C:\\workspace' }, { state });
  const page = await rpc('page.open', { sessionId: session.sessionId, url: 'https://example.com/' }, { state });
  assert.equal(page.tabId, 100); assert.equal(page.windowId, 20);
  assert.equal(stderr, '');
});
