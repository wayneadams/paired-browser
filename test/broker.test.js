import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBroker } from '../src/broker.js';
import { Router } from '../src/router.js';
import { attachJsonLines, sendJson, rpc } from '../src/transport.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { win } from './fixtures.js';
const origin = `chrome-extension://${'a'.repeat(32)}/`;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function setup(t) {
  const state = { token: randomUUID(), pipe: process.platform === 'win32' ? `\\\\.\\pipe\\paired-browser-test-${randomUUID()}` : path.join(os.tmpdir(), `paired-${randomUUID()}.sock`) };
  const windows = [win(1, 'Code', 'a', 'workspace - Visual Studio Code'), win(2, 'msedge', 'a', 'Edge')];
  const router = new Router({ discover: async () => structuredClone(windows), commandTimeout: 1000 });
  const broker = await startBroker({ state, router });
  t.after(async () => { await broker.close(); if (process.platform !== 'win32') await fs.unlink(state.pipe).catch(() => {}); });
  return { state, router, broker };
}
async function bridge(t, state, { chunked = false } = {}) {
  const meta = { version: 1, bridgeId: randomUUID(), profileId: randomUUID(), epoch: randomUUID(), auth: state.token, native: { origin, parentWindow: '0' } };
  const socket = net.createConnection(state.pipe);
  const waiters = [];
  let tabs = [{ tabId: 10, windowId: 20, url: 'https://example.com', title: 'Pairing page' }];
  let nextTab = 100;
  const calls = [];
  function outgoing(message) { sendJson(socket, { ...meta, ...message }); }
  function wait(kind, id) { return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`No ${kind}`)), 3000); waiters.push({ kind, id, resolve: value => { clearTimeout(timer); resolve(value); } }); }); }
  attachJsonLines(socket, message => {
    const index = waiters.findIndex(w => w.kind === message.kind && (w.id === undefined || w.id === message.id));
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
    if (message.kind !== 'command') return;
    calls.push(message);
    let result;
    if (message.operation === 'tabs') result = { tabs };
    else if (message.operation === 'open') { result = { tabId: nextTab++, windowId: message.windowId, url: message.args.url, title: 'Test' }; tabs.push(result); }
    else if (message.operation === 'screenshot') result = { mimeType: 'image/png', data: 'A'.repeat(600000) };
    else result = { ok: true, operation: message.operation };
    const envelope = { kind: 'result', version: 1, id: message.id, result };
    if (chunked && message.operation === 'screenshot') {
      const text = JSON.stringify(envelope), size = 192 * 1024, total = Math.ceil(text.length / size);
      for (let index = total - 1; index >= 0; index--) outgoing({ kind: 'chunk', id: message.id, index, total, data: text.slice(index * size, (index + 1) * size) });
    } else outgoing(envelope);
  });
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const ready = wait('hello.ack'); outgoing({ kind: 'hello' }); await ready;
  const inventory = wait('inventory.ack', 'inventory-1'); outgoing({ kind: 'inventory', id: 'inventory-1', windows: [{ windowId: 20, tabs }] }); await inventory;
  const mapped = wait('map.ack'); outgoing({ kind: 'map', windowId: 20, tabId: 10, nonce: randomUUID(), native: { origin, parentWindow: '2' } }); await mapped;
  return { socket, calls, meta };
}
test('real named-pipe JSON RPC opens only explicitly routed tabs', async t => {
  const { state } = await setup(t); const b = await bridge(t, state);
  const session = await rpc('session.start', { workspace: 'C:\\workspace' }, { state });
  const page = await rpc('page.open', { sessionId: session.sessionId, url: 'https://example.com' }, { state });
  const snapshot = await rpc('page.snapshot', { sessionId: session.sessionId, pageId: page.pageId }, { state });
  assert.equal(page.windowId, 20); assert.equal(snapshot.result.operation, 'snapshot');
  const command = b.calls.find(c => c.operation === 'snapshot');
  assert.equal(command.args.authorization.pageId, page.pageId);
  assert.equal(command.args.authorization.tabId, page.tabId);
});
test('wrong RPC token rejected without native dispatch', async t => {
  const { state } = await setup(t);
  await assert.rejects(rpc('doctor', {}, { state: { ...state, token: 'wrong' } }), { code: 'UNAUTHORIZED' });
});
test('out-of-order chunked image results reconstruct across actual pipe', async t => {
  const { state } = await setup(t); await bridge(t, state, { chunked: true });
  const s = await rpc('session.start', { workspace: 'C:\\workspace' }, { state });
  await rpc('page.open', { sessionId: s.sessionId, url: 'https://example.com/' }, { state });
  const image = await rpc('page.screenshot', { sessionId: s.sessionId }, { state });
  assert.equal(image.result.data.length, 600000);
});
test('MCP SDK client discovers tools and concurrently opens pages in one adapter session', async t => {
  const { state, router } = await setup(t); await bridge(t, state);
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src', 'mcp.js')], env: { ...process.env, PAIRED_BROWSER_PIPE: state.pipe, PAIRED_BROWSER_TOKEN: state.token, PAIRED_BROWSER_WORKSPACE: 'C:\\workspace' }, stderr: 'pipe' });
  const client = new Client({ name: 'paired-browser-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 17);
  assert.ok(tools.tools.some(t => t.name === 'browser_open'));
  const result = await Promise.all([client.callTool({ name: 'browser_open', arguments: { url: 'https://example.com/a' } }), client.callTool({ name: 'browser_open', arguments: { url: 'https://example.com/b' } })]);
  assert.ok(result.every(r => !r.isError));
  const pages = result.map(r => JSON.parse(r.content[0].text));
  assert.equal(pages[0].sessionId, pages[1].sessionId);
  assert.equal(router.sessions.size, 1);
});
test('CLI subprocess doctor returns structured broker state', async t => {
  const { state } = await setup(t);
  const child = spawn(process.execPath, [path.join(root, 'src', 'cli.js'), 'doctor'], { env: { ...process.env, PAIRED_BROWSER_PIPE: state.pipe, PAIRED_BROWSER_TOKEN: state.token }, windowsHide: true });
  let output = '', errors = '';
  child.stdout.on('data', b => output += b); child.stderr.on('data', b => errors += b);
  const code = await new Promise(resolve => child.on('exit', resolve));
  assert.equal(code, 0, errors);
  assert.equal(JSON.parse(output).windows.length, 2);
});
