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
import { PAGE_OPERATIONS } from '../src/capabilities.js';
const origin = `chrome-extension://${'a'.repeat(32)}/`;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function setup(t, { cloaked = false } = {}) {
  const state = { token: randomUUID(), pipe: process.platform === 'win32' ? `\\\\.\\pipe\\paired-browser-test-${randomUUID()}` : path.join(os.tmpdir(), `paired-${randomUUID()}.sock`) };
  const windows = [win(1, 'Code', 'a', 'workspace - Visual Studio Code'), win(2, 'msedge', 'a', 'Edge')];
  windows[1].cloaked=cloaked;
  const router = new Router({ discover: async () => structuredClone(windows), commandTimeout: 1000 });
  const broker = await startBroker({ state, router });
  t.after(async () => { await broker.close(); if (process.platform !== 'win32') await fs.unlink(state.pipe).catch(() => {}); });
  return { state, router, broker };
}
async function bridge(t, state, { chunked = false, expanded = false, png = false, captureControls = false, captureFailure = false } = {}) {
  const meta = { version: 1, bridgeId: randomUUID(), profileId: randomUUID(), epoch: randomUUID(), auth: state.token, native: { origin, parentWindow: '0' }, ...(expanded ? { capabilities: [...PAGE_OPERATIONS], metadataVersion: 2, extensionVersion: captureControls?'0.2.1':'0.2.0' } : {}) };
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
    if(captureFailure&&message.operation==='screenshot'){outgoing({kind:'result',version:1,id:message.id,error:{code:'CAPTURE_UNAVAILABLE',message:'No presented surface',details:{captureTimeoutMs:20000,requestInFlight:true}}});return;}
    let result;
    if (message.operation === 'tabs') result = { tabs };
    else if (message.operation === 'open') { result = { tabId: nextTab++, windowId: message.windowId, url: message.args.url, title: 'Test' }; tabs.push(result); }
    else if (message.operation === 'screenshot') result = { mimeType: 'image/png', data: png ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X2dXkAAAAASUVORK5CYII=' : 'A'.repeat(600000) };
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
test('expanded MCP registers 45 tools and dispatches scoped CDP/date/navigation requests', async t => {
  const { state } = await setup(t); const b = await bridge(t, state, { expanded: true });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src', 'mcp.js')], env: { ...process.env, PAIRED_BROWSER_PIPE: state.pipe, PAIRED_BROWSER_TOKEN: state.token, PAIRED_BROWSER_WORKSPACE: 'C:\\workspace' }, stderr: 'pipe' });
  const client = new Client({ name: 'expanded-tool-verification', version: '1.0.0' }); t.after(() => client.close());
  await client.connect(transport); const tools = await client.listTools(); assert.equal(tools.tools.length, 45);
  for (const name of ['browser_type','browser_set_combobox','browser_upload_file','browser_get_new_tab','browser_select_frame','browser_extract_list','browser_download_status','browser_render_document']) assert.ok(tools.tools.some(t=>t.name===name));
  const screenshotTool = tools.tools.find(t => t.name === 'browser_screenshot');
  assert.match(screenshotTool.description, /browser_activate.*activate:true/);
  assert.match(screenshotTool.description, /cloaked/);
  assert.match(screenshotTool.inputSchema.properties.activate.description, /live screenshots/);
  assert.match(tools.tools.find(t => t.name === 'browser_activate').description, /before live screenshots/);
  const renderTool = tools.tools.find(t => t.name === 'browser_render_document');
  assert.equal(renderTool.inputSchema.properties.fullPage.type, 'boolean');
  assert.equal(renderTool.inputSchema.properties.selector.type, 'string');
  const invalidRender = await client.callTool({ name: 'browser_render_document', arguments: { selector: 'figure', fullPage: true } });
  assert.equal(invalidRender.isError, true); assert.equal(JSON.parse(invalidRender.content[0].text).error.code, 'INVALID_RENDER_OPTIONS');
  assert.equal((await client.callTool({ name:'browser_open', arguments:{url:'https://example.com/'}})).isError,undefined);
  for (const [name,args] of [['browser_hover',{selector:'#button',activate:true}],['browser_click',{selector:'#button',mode:'cdp'}],['browser_set_date',{selector:'#date',date:'2028-02-29'}],['browser_navigate',{url:'https://example.com/next'}]]) {
    const result = await client.callTool({name,arguments:args}); assert.ok(!result.isError,JSON.stringify(result));
  }
  const commands = b.calls.filter(c=>['activate','hover','pointer_click','set_date','navigate'].includes(c.operation));
  assert.deepEqual(commands.map(c=>c.operation),['activate','hover','pointer_click','set_date','navigate']);
  assert.ok(commands.every(c=>c.windowId===20&&c.args.authorization.tabId===100));
});
test('oversized native control command is rejected before dispatch without disconnecting bridge', async t => {
  const {state} = await setup(t); const b = await bridge(t,state);
  const session = await rpc('session.start',{workspace:'C:\\workspace'},{state}); await rpc('page.open',{sessionId:session.sessionId,url:'https://example.com/'},{state});
  await assert.rejects(rpc('page.evaluate',{sessionId:session.sessionId,expression:'x'.repeat(1024*1024)},{state}),{code:'MESSAGE_TOO_LARGE'});
  assert.equal(b.calls.some(c=>c.operation==='evaluate'),false);assert.equal((await rpc('doctor',{}, {state})).bridges.length,1);
});
test('MCP screenshot path saves PNG while still returning an image, with no overwrite or outside-root capture',async t=>{
  const scratch=path.join(root,'scratch');await fs.mkdir(scratch,{recursive:true});const workspace=await fs.mkdtemp(path.join(scratch,'mcp-screenshot-'));
  t.after(async()=>{const resolved=path.resolve(workspace);assert.ok(resolved.startsWith(path.resolve(scratch)+path.sep));await fs.rm(resolved,{recursive:true,force:true});await fs.rmdir(scratch).catch(()=>{});});
  const {state}=await setup(t);const b=await bridge(t,state,{png:true});
  const client=new Client({name:'screenshot-path-verification',version:'1.0.0'});t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'src','mcp.js')],env:{...process.env,PAIRED_BROWSER_PIPE:state.pipe,PAIRED_BROWSER_TOKEN:state.token,PAIRED_BROWSER_WORKSPACE:workspace,PAIRED_BROWSER_EDITOR_HWND:'1'},stderr:'pipe'}));
  const tools=await client.listTools();assert.equal(tools.tools.find(t=>t.name==='browser_screenshot').inputSchema.properties.path.type,'string');
  assert.ok(!(await client.callTool({name:'browser_open',arguments:{url:'https://example.com'}})).isError);
  const result=await client.callTool({name:'browser_screenshot',arguments:{path:'review/capture.png'}});assert.ok(!result.isError,JSON.stringify(result));
  const metadata=JSON.parse(result.content.find(c=>c.type==='text').text),image=result.content.find(c=>c.type==='image');
  assert.equal(metadata.savedPath,path.join(await fs.realpath(workspace),'review','capture.png'));assert.equal(metadata.width,1);assert.equal(metadata.height,1);
  assert.deepEqual(await fs.readFile(metadata.savedPath),Buffer.from(image.data,'base64'));
  const existing=await client.callTool({name:'browser_screenshot',arguments:{path:'review/capture.png'}});assert.equal(existing.isError,true);assert.equal(JSON.parse(existing.content[0].text).error.code,'SCREENSHOT_EXISTS');
  const outside=await client.callTool({name:'browser_screenshot',arguments:{path:'../outside.png'}});assert.equal(outside.isError,true);assert.equal(JSON.parse(outside.content[0].text).error.code,'SCREENSHOT_OUTSIDE_WORKSPACE');
  assert.equal(b.calls.filter(c=>c.operation==='screenshot').length,1);
});
async function captureClient(t,state){
  const client=new Client({name:'capture-options-verification',version:'1.0.0'});t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'src','mcp.js')],env:{...process.env,PAIRED_BROWSER_PIPE:state.pipe,PAIRED_BROWSER_TOKEN:state.token,PAIRED_BROWSER_WORKSPACE:'C:\\workspace'},stderr:'pipe'}));
  await client.callTool({name:'browser_open',arguments:{url:'https://example.com'}});return client;
}
test('MCP refuses new screenshot options on cached old workers before capture or activation',async t=>{
  const {state}=await setup(t);const b=await bridge(t,state,{expanded:true,png:true});const client=await captureClient(t,state);
  const response=await client.callTool({name:'browser_screenshot',arguments:{timeout:20000,activate:true,focusEmulation:true}});
  assert.equal(response.isError,true);assert.equal(JSON.parse(response.content[0].text).error.code,'EXTENSION_RELOAD_REQUIRED');assert.equal(b.calls.some(c=>['activate','screenshot'].includes(c.operation)),false);
});
test('MCP forwards explicit tab activation and capture controls to supported worker',async t=>{
  const {state}=await setup(t);const b=await bridge(t,state,{expanded:true,png:true,captureControls:true});const client=await captureClient(t,state);
  const response=await client.callTool({name:'browser_screenshot',arguments:{timeout:12000,activate:true,focusEmulation:true}});assert.ok(!response.isError,JSON.stringify(response));
  const commands=b.calls.filter(c=>['activate','screenshot'].includes(c.operation));assert.deepEqual(commands.map(c=>c.operation),['activate','screenshot']);assert.equal(commands[1].args.timeout,12000);assert.equal(commands[1].args.focusEmulation,true);
});
test('MCP capture failures retain pending diagnostics and expose native desktop cloaking',async t=>{
  const {state}=await setup(t,{cloaked:true});await bridge(t,state,{expanded:true,captureControls:true,captureFailure:true});const client=await captureClient(t,state);
  const response=await client.callTool({name:'browser_screenshot',arguments:{}});assert.equal(response.isError,true);
  const error=JSON.parse(response.content[0].text).error;assert.equal(error.code,'CAPTURE_UNAVAILABLE');assert.equal(error.details.requestInFlight,true);assert.equal(error.details.nativeWindow.cloaked,true);assert.equal(error.details.nativeWindow.minimized,false);assert.match(error.details.desktopHint,/not being shown/);
});
