import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { validateUploadFiles, validateDownloadFilename } from '../src/file-policy.js';
import { dispatchFile } from '../extension/files.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function temporary(t) {
  const scratch = path.join(root, 'scratch'); await fs.mkdir(scratch, { recursive: true });
  const dir = await fs.mkdtemp(path.join(scratch, 'files-test-'));
  const workspace = path.join(dir, 'workspace'), outside = path.join(dir, 'outside');
  await fs.mkdir(workspace); await fs.mkdir(outside);
  t.after(async () => { const resolved = path.resolve(dir); assert.ok(resolved.startsWith(path.resolve(scratch) + path.sep)); await fs.rm(resolved, { recursive: true, force: true }); await fs.rmdir(scratch).catch(() => {}); });
  return { dir, workspace, outside };
}
test('upload policy allows canonical regular workspace files and rejects outside/relative/folder/missing paths', async t => {
  const f = await temporary(t); const valid = path.join(f.workspace, 'file.txt'), outside = path.join(f.outside, 'outside.txt');
  await fs.writeFile(valid, 'safe'); await fs.writeFile(outside, 'outside');
  assert.deepEqual(await validateUploadFiles([valid], f.workspace), [await fs.realpath(valid)]);
  await assert.rejects(validateUploadFiles([outside], f.workspace), { code: 'FILE_OUTSIDE_WORKSPACE' });
  await assert.rejects(validateUploadFiles(['relative.txt'], f.workspace), { code: 'INVALID_FILES' });
  await assert.rejects(validateUploadFiles([f.workspace], f.workspace), { code: 'FILE_NOT_ALLOWED' });
  await assert.rejects(validateUploadFiles([path.join(f.workspace, 'missing')], f.workspace), { code: 'FILE_UNAVAILABLE' });
  await assert.rejects(validateUploadFiles([valid, valid], f.workspace), { code: 'INVALID_FILES' });
});
test('upload rejects hardlinks and parent junction/symlink escapes', async t => {
  const f = await temporary(t); const outside = path.join(f.outside, 'outside.txt'); await fs.writeFile(outside, 'outside');
  const hardlink = path.join(f.workspace, 'hardlink.txt'); await fs.link(outside, hardlink);
  await assert.rejects(validateUploadFiles([hardlink], f.workspace), { code: 'FILE_NOT_ALLOWED' });
  const junction = path.join(f.workspace, 'linked-folder'); await fs.symlink(f.outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
  const ordinary = path.join(f.outside, 'ordinary.txt'); await fs.writeFile(ordinary, 'ordinary');
  await assert.rejects(validateUploadFiles([path.join(junction, 'ordinary.txt')], f.workspace), { code: 'FILE_OUTSIDE_WORKSPACE' });
});
test('saved workspace upload root and unavailable workspace are explicit', async t => {
  const f = await temporary(t); const config = path.join(f.dir, 'project.code-workspace'), file = path.join(f.workspace, 'sample.txt');
  await fs.writeFile(config, '{\n// Only the declared project is approved.\n"folders": [{"path": "workspace"},],\n}'); await fs.writeFile(file, 'sample');
  assert.equal((await validateUploadFiles([file], config)).length, 1);
  const unrelated = path.join(f.outside, 'private.txt'); await fs.writeFile(unrelated, 'private');
  await assert.rejects(validateUploadFiles([unrelated], config), { code: 'FILE_OUTSIDE_WORKSPACE' });
  await fs.writeFile(config, '{}');
  await assert.rejects(validateUploadFiles([file], config), { code: 'UPLOAD_WORKSPACE_UNAVAILABLE' });
  await assert.rejects(validateUploadFiles([file], path.join(f.dir, 'missing')), { code: 'UPLOAD_WORKSPACE_UNAVAILABLE' });
});
test('download filenames cannot escape Downloads or use reserved Windows names', () => {
  assert.equal(validateDownloadFilename('books\\draft.pdf'), 'books/draft.pdf');
  assert.equal(validateDownloadFilename(undefined), undefined);
  for (const file of ['../x', 'a/../../x', '/absolute', 'C:\\secret', 'CON', 'aux.txt', 'a//b', 'trailing.', 'trailing ', 'a\0b']) assert.throws(() => validateDownloadFilename(file), { code: 'INVALID_FILENAME' }, file);
});
function context() {
  class Input { constructor() { this.type='file';this.tagName='INPUT';this.multiple=true;this.files=[];this.disabled=false;this.parentElement=null; } }
  const input = new Input(), calls = [], state = { fileChoosers: [] };
  const tab = { id: 7, windowId: 3, active: false };
  const args = { tabId: 7, selector: '#file', files: ['C:\\workspace\\one.txt', 'C:\\workspace\\two.txt'], authorization: { sessionId: randomUUID(), pageId: 'page', tabId: 7, uploadValidated: true } };
  const ctx = {
    tabId: 7, windowId: 3, checked: async () => tab, debuggerState: async () => state,
    runDOM: async (func, values) => JSON.parse(JSON.stringify(vm.runInNewContext(`(${func.toString()})(...values)`, { values: Array.isArray(values) ? values : [values], document: { querySelectorAll: () => [input] }, HTMLInputElement: Input }))),
    resolveNode: async () => ({ nodeName: 'INPUT', backendNodeId: 77 }),
    cdp: async (method, params) => { calls.push({ method, params }); if (method === 'DOM.setFileInputFiles') input.files = params.files.map(file => ({ name: file.split(/[\\/]/).at(-1), size: 4, type: 'text/plain' })); return {}; },
    chrome: { downloads: { download: async options => { calls.push({ method: 'download', params: options }); return 42; }, search: async query => { calls.push({ method: 'search', params: query }); return [{ id: query.id, state: 'complete', filename: 'C:\\Downloads\\file.txt', bytesReceived: 4, totalBytes: 4, exists: true }]; } } }
  };
  return { ctx, args, input, calls, tab, state };
}
test('file assignment is broker-authorized, explicit-node CDP, and measured even in inactive tab', async () => {
  const f = context(); const result = await dispatchFile('upload_file', f.args, f.ctx);
  assert.deepEqual(result.files.map(file => file.name), ['one.txt', 'two.txt']);
  assert.equal(result.method, 'file-input');
  assert.deepEqual(f.calls[0], { method: 'DOM.setFileInputFiles', params: { files: f.args.files, backendNodeId: 77 } });
});
test('unvalidated paths and single-file mismatch are rejected before file assignment', async () => {
  const f = context();
  await assert.rejects(dispatchFile('upload_file', { ...f.args, authorization: { ...f.args.authorization, uploadValidated: false } }, f.ctx), { code: 'FILE_NOT_AUTHORIZED' });
  f.input.multiple = false;
  await assert.rejects(dispatchFile('upload_file', f.args, f.ctx), { code: 'INVALID_FILES' });
  assert.equal(f.calls.length, 0);
});
test('refused file assignment is measured without automatic retry', async () => {
  const f = context(); let attempts=0;
  f.ctx.cdp = async method => { if(method==='DOM.setFileInputFiles')attempts++;return {}; };
  await assert.rejects(dispatchFile('upload_file', f.args, f.ctx), { code: 'FILE_NOT_ATTACHED' });
  assert.equal(attempts, 1);
});
test('download URL and unsafe filename refused before Chrome API', async () => {
  const f = context();
  for (const url of ['javascript:alert(1)', 'file:///C:/x', 'data:text/plain,x']) await assert.rejects(dispatchFile('download', { ...f.args, url }, f.ctx), { code: 'URL_DENIED' });
  await assert.rejects(dispatchFile('download', { ...f.args, url: 'https://example.com/file', filename: '../escape' }, f.ctx), { code: 'INVALID_FILENAME' });
  assert.equal(f.calls.length, 0);
});
test('download status searches only explicitly owned IDs, never global history', async () => {
  const f = context(); const started = await dispatchFile('download', { ...f.args, url: 'https://example.com/file', filename: 'draft.txt' }, f.ctx);
  assert.equal(started.downloadId, 42);
  const listed = await dispatchFile('downloads', f.args, f.ctx); assert.equal(listed.downloads.length, 1);
  assert.deepEqual(f.calls.find(c=>c.method==='search').params, { id: 42 });
  const other = context();
  await assert.rejects(dispatchFile('download_status', { ...other.args, downloadId: 42 }, other.ctx), { code: 'DOWNLOAD_NOT_OWNED' });
  assert.equal((await dispatchFile('downloads', other.args, other.ctx)).downloads.length, 0);
});
test('chooser never clicks a tab that became inactive during target measurement',async()=>{
  const f=context();f.tab.active=true;
  f.ctx.runDOM=async func=>{if(func.name==='findDropInput')return {selector:null};if(func.name==='dropPoint'){f.tab.active=false;return {x:20,y:20};}throw new Error('Unexpected DOM');};
  await assert.rejects(dispatchFile('drop_file',f.args,f.ctx),{code:'FOREGROUND_REQUIRED'});
  assert.equal(f.calls.some(c=>c.method==='Input.dispatchMouseEvent'),false);
  assert.deepEqual(f.calls.at(-1),{method:'Page.setInterceptFileChooserDialog',params:{enabled:false}});
});
test('chooser does not send release or repeat press after active-tab loss',async()=>{
  const f=context();f.tab.active=true;
  f.ctx.runDOM=async func=>func.name==='findDropInput'?{selector:null}:{x:20,y:20};
  f.ctx.cdp=async(method,params)=>{f.calls.push({method,params});if(method==='Input.dispatchMouseEvent'&&params.type==='mousePressed')f.tab.active=false;return {};};
  await assert.rejects(dispatchFile('drop_file',f.args,f.ctx),{code:'FOREGROUND_REQUIRED'});
  assert.deepEqual(f.calls.filter(c=>c.method==='Input.dispatchMouseEvent').map(c=>c.params.type),['mousePressed']);
});
test('file chooser fallback uses only a fresh intercepted backend node and measured filenames',async()=>{
  const f=context();f.tab.active=true;f.state.fileChoosers=[{backendNodeId:12,mode:'selectSingle'}];
  f.ctx.runDOM=async func=>func.name==='findDropInput'?{selector:null}:{x:20,y:20};
  f.ctx.cdp=async(method,params)=>{
    f.calls.push({method,params});if(method==='Input.dispatchMouseEvent'&&params.type==='mouseReleased')f.state.fileChoosers.push({backendNodeId:99,mode:'selectMultiple'});
    if(method==='DOM.resolveNode')return {object:{objectId:'chooser'}};
    if(method==='Runtime.callFunctionOn')return {result:{value:f.args.files.map(file=>({name:file.split(/[\\/]/).at(-1),size:4,type:'text/plain'}))}};
    return {};
  };
  const result=await dispatchFile('drop_file',f.args,f.ctx);assert.equal(result.method,'intercepted-chooser');
  assert.equal(f.calls.find(c=>c.method==='DOM.setFileInputFiles').params.backendNodeId,99);
  assert.deepEqual(f.calls.filter(c=>c.method==='Page.setInterceptFileChooserDialog').map(c=>c.params.enabled),[true,false]);
});
