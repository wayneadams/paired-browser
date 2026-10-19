import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures.js';
import { PAGE_OPERATIONS } from '../src/capabilities.js';
async function upgraded() { const f=await fixture(); const b=f.router.bridges.get(f.meta.bridgeId);b.capabilities=new Set(PAGE_OPERATIONS);b.metadataVersion=2; return f; }
test('legacy installed extension produces actionable reload error for new capabilities', async () => {
  const f=await fixture(), s=await f.startA(); await f.router.request('page.open',{sessionId:s.sessionId,url:'https://example.com'});
  await assert.rejects(f.router.request('page.hover',{sessionId:s.sessionId,selector:'button'}),{code:'EXTENSION_RELOAD_REQUIRED'});
  await assert.rejects(f.router.request('page.new_tab',{sessionId:s.sessionId}),{code:'EXTENSION_RELOAD_REQUIRED'});
  assert.equal(f.calls.some(c=>c.operation==='hover'),false);
});
test('new input operations preserve owning page/window and optional activation is explicit',async()=>{
  const f=await upgraded(),s=await f.startA();const p=await f.router.request('page.open',{sessionId:s.sessionId,url:'https://example.com'});
  await f.router.request('page.hover',{sessionId:s.sessionId,pageId:p.pageId,selector:'button'});
  assert.equal(f.calls.some(c=>c.operation==='activate'),false);
  await f.router.request('page.press_key',{sessionId:s.sessionId,pageId:p.pageId,key:'Enter',activate:true});
  const commands=f.calls.filter(c=>['activate','press_key'].includes(c.operation));assert.deepEqual(commands.map(c=>c.operation),['activate','press_key']);
  assert.ok(commands.every(c=>c.windowId===20&&c.args.authorization.tabId===p.tabId));
});
test('new tools cannot bypass foreign page handle ownership',async()=>{
  const f=await upgraded(),a=await f.startA(),b=await f.startA();const p=await f.router.request('page.open',{sessionId:a.sessionId,url:'https://example.com'});
  for(const operation of ['hover','upload_file','navigate','frames','wait','download'])await assert.rejects(f.router.request('page.'+operation,{sessionId:b.sessionId,pageId:p.pageId}),{code:'PAGE_MISSING'});
});
test('popup adoption requires unique same-window unleased opener provenance',async()=>{
  const f=await upgraded(),s=await f.startA();const p=await f.router.request('page.open',{sessionId:s.sessionId,url:'https://example.com'});
  f.tabs.push({tabId:700,windowId:20,openerTabId:p.tabId,url:'https://example.com/popup',title:'Popup'});
  f.tabs.push({tabId:701,windowId:40,openerTabId:p.tabId,url:'https://example.com/wrong-window'});
  const child=await f.router.request('page.new_tab',{sessionId:s.sessionId,pageId:p.pageId});assert.equal(child.tabId,700);assert.equal(child.borrowed,false);assert.equal(child.openerPageId,p.pageId);
  await assert.rejects(f.router.request('page.new_tab',{sessionId:s.sessionId,pageId:p.pageId}),{code:'NEW_TAB_MISSING'});
});
test('multiple source popups are ambiguous rather than adopted by numeric recency',async()=>{
  const f=await upgraded(),s=await f.startA();const p=await f.router.request('page.open',{sessionId:s.sessionId,url:'https://example.com'});
  for(const tabId of [800,801])f.tabs.push({tabId,windowId:20,openerTabId:p.tabId,url:'https://example.com/popup'});
  await assert.rejects(f.router.request('page.new_tab',{sessionId:s.sessionId,pageId:p.pageId}),{code:'NEW_TAB_AMBIGUOUS'});
  assert.equal((await f.router.request('page.new_tab',{sessionId:s.sessionId,pageId:p.pageId,tabId:800})).tabId,800);
});
test('popup of a borrowed user tab remains borrowed and is never closed during cleanup',async()=>{
  const f=await upgraded(),s=await f.startA();const source=await f.router.request('page.adopt',{sessionId:s.sessionId,tabId:10});
  f.tabs.push({tabId:702,windowId:20,openerTabId:10,url:'https://example.com/user-popup'});
  const child=await f.router.request('page.new_tab',{sessionId:s.sessionId,pageId:source.pageId});assert.equal(child.borrowed,true);
  await f.router.request('session.end',{sessionId:s.sessionId});assert.equal(f.tabs.some(t=>t.tabId===702),true);assert.equal(f.calls.some(c=>c.operation==='close'),false);
});
test('switch changes only session current page unless explicitly activated',async()=>{
  const f=await upgraded(),s=await f.startA();const a=await f.router.request('page.open',{sessionId:s.sessionId,url:'https://example.com/a'});await f.router.request('page.open',{sessionId:s.sessionId,url:'https://example.com/b'});
  await f.router.request('page.switch',{sessionId:s.sessionId,pageId:a.pageId});assert.equal(f.router.session(s.sessionId).currentPageId,a.pageId);assert.equal(f.calls.some(c=>c.operation==='activate'),false);
});
test('unsafe navigation/download URLs and download paths rejected before dispatch',async()=>{
  const f=await upgraded(),s=await f.startA();await f.router.request('page.open',{sessionId:s.sessionId,url:'https://example.com'});
  await assert.rejects(f.router.request('page.navigate',{sessionId:s.sessionId,url:'edge://settings'}),{code:'URL_NOT_ALLOWED'});
  await assert.rejects(f.router.request('page.download',{sessionId:s.sessionId,url:'https://example.com/file',filename:'../x'}),{code:'INVALID_FILENAME'});
  assert.equal(f.calls.some(c=>['navigate','download'].includes(c.operation)),false);
});
test('opaque download handles cannot access another session or unowned global downloads',async()=>{
  const f=await upgraded(),a=await f.startA(),b=await f.startA();await f.router.request('page.open',{sessionId:a.sessionId,url:'https://example.com'});await f.router.request('page.open',{sessionId:b.sessionId,url:'https://example.com'});
  const bridge=f.router.bridges.get(f.meta.bridgeId), original=bridge.dispatch;
  bridge.dispatch=async(w,op,args)=>op==='download'?{downloadId:77,started:true}:op==='download_status'?{downloads:[{downloadId:77,state:'complete'},{downloadId:999,filename:'private'}]}:original(w,op,args);
  const result=await f.router.request('page.download',{sessionId:a.sessionId,url:'https://example.com/file'});assert.equal(typeof result.result.downloadId,'string');
  await assert.rejects(f.router.request('page.download_status',{sessionId:b.sessionId,downloadId:result.result.downloadId}),{code:'DOWNLOAD_NOT_OWNED'});
  const status=await f.router.request('page.download_status',{sessionId:a.sessionId,downloadId:result.result.downloadId});assert.equal(status.result.downloads.length,1);assert.equal(status.result.downloads[0].downloadId,result.result.downloadId);
});
