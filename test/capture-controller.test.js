import test from 'node:test';
import assert from 'node:assert/strict';
import { CaptureController } from '../extension/capture.mjs';
import { supportsCaptureOptions } from '../src/capture-options.js';
function setup(){
  const calls=[],state={focusEmulationEnabled:false},tab={active:false,url:'https://example.com'};
  const ctx={tabId:7,windowId:3,deadline:Date.now()+30000,window:{state:'normal'},checked:async()=>tab,debuggerState:async()=>state,
    cdp:async(method,params)=>{calls.push({method,params});},captureState:async()=>({pageVisibility:'hidden',documentReady:'complete',pageHasFocus:false}),
    sendCapture:params=>{calls.push({method:'Page.captureScreenshot',params});return Promise.resolve({data:'png'});},
    restoreCaptureFocus:async enabled=>{calls.push({method:'restoreFocus',params:{enabled}});}};
  return {ctx,calls,state,tab,controller:new CaptureController()};
}
test('capture has a dedicated 20-second budget and always uses target-bound surface path',async()=>{
  const f=setup(),result=await f.controller.capture({},f.ctx);assert.equal(result.capture.captureTimeoutMs,20000);assert.equal(result.capture.tabActive,false);
  assert.deepEqual(f.calls,[{method:'Page.captureScreenshot',params:{format:'png',fromSurface:true,captureBeyondViewport:false}}]);assert.equal(f.controller.pending.size,0);
});
test('explicit timeout is bounded by remaining shared command deadline',async()=>{
  const f=setup();f.ctx.deadline=Date.now()+1100;const r=await f.controller.capture({timeout:20000},f.ctx);assert.ok(r.capture.captureTimeoutMs<=600);assert.ok(r.capture.captureTimeoutMs>0);
  for(const timeout of [0,-1,20001,1.5,'100'])await assert.rejects(f.controller.capture({timeout},f.ctx),{code:'INVALID_ARGUMENT'});
});
test('unsettled timed-out capture stays tracked and cannot be duplicated',async()=>{
  const f=setup();let resolve;f.ctx.sendCapture=params=>{f.calls.push({method:'Page.captureScreenshot',params});return new Promise(r=>resolve=r);};
  await assert.rejects(f.controller.capture({timeout:5},f.ctx),error=>error.code==='CAPTURE_UNAVAILABLE'&&error.details.requestInFlight===true&&error.details.captureTimeoutMs===5);
  await assert.rejects(f.controller.capture({},f.ctx),{code:'CAPTURE_IN_PROGRESS'});assert.equal(f.calls.length,1);
  resolve({data:'late'});await new Promise(r=>setImmediate(r));assert.equal(f.controller.pending.size,0);
  f.ctx.sendCapture=async()=>({data:'fresh'});assert.equal((await f.controller.capture({},f.ctx)).data,'fresh');
});
test('debugger detach/tab-close cleanup can clear pending tracker without replay',async()=>{
  const f=setup();f.ctx.sendCapture=()=>new Promise(()=>{});await assert.rejects(f.controller.capture({timeout:2},f.ctx),{code:'CAPTURE_UNAVAILABLE'});
  f.controller.clear(7);assert.equal(f.controller.pending.size,0);
});
test('focus emulation is opt-in, changes only page semantics, and restores on success',async()=>{
  const f=setup();const r=await f.controller.capture({focusEmulation:true},f.ctx);assert.equal(r.capture.focusEmulationRestored,true);assert.equal(f.state.focusEmulationEnabled,false);
  assert.deepEqual(f.calls.map(c=>c.method),['Emulation.setFocusEmulationEnabled','Page.captureScreenshot','restoreFocus']);assert.deepEqual(f.calls[0].params,{enabled:true});assert.deepEqual(f.calls.at(-1).params,{enabled:false});
  assert.ok(f.calls.every(c=>!/DeviceMetrics|WindowBounds|bringToFront|captureVisibleTab/.test(c.method)));
});
test('focus emulation restores even when capture times out and never issues a second capture',async()=>{
  const f=setup();f.ctx.sendCapture=()=>new Promise(()=>{});
  await assert.rejects(f.controller.capture({focusEmulation:true,timeout:5},f.ctx),e=>e.code==='CAPTURE_UNAVAILABLE'&&e.details.focusEmulationRestored===true&&e.details.requestInFlight===true);
  assert.equal(f.state.focusEmulationEnabled,false);assert.equal(f.calls.at(-1).method,'restoreFocus');
});
test('a possibly applied focus override is restored when enable throws',async()=>{
  const f=setup();f.ctx.cdp=async()=>{throw new Error('enable command failed after dispatch');};
  await assert.rejects(f.controller.capture({focusEmulation:true},f.ctx),{code:'CAPTURE_UNAVAILABLE'});assert.equal(f.calls.length,1);assert.equal(f.calls[0].method,'restoreFocus');
});
test('restoration failure cannot masquerade as screenshot success',async()=>{
  const f=setup();f.ctx.restoreCaptureFocus=async()=>{throw new Error('restoration failed');};
  await assert.rejects(f.controller.capture({focusEmulation:true},f.ctx),e=>e.code==='CAPTURE_RESTORE_FAILED'&&e.details.focusEmulationRestored===false);
});
test('diagnostic failure is nonfatal and does not trigger rendering hacks',async()=>{
  const f=setup();f.ctx.captureState=async()=>{throw new Error('renderer busy');};const r=await f.controller.capture({},f.ctx);assert.equal(r.capture.pageVisibility,'unknown');assert.equal(f.calls.length,1);
});
test('route changes are not disguised as renderer timeouts',async()=>{
  const f=setup();let n=0;f.ctx.checked=async()=>{if(++n>1)throw Object.assign(new Error('route moved'),{code:'ROUTE_STALE'});return f.tab;};
  await assert.rejects(f.controller.capture({},f.ctx),{code:'ROUTE_STALE'});assert.equal(f.calls.length,0);
});
test('old worker capture options fail closed rather than silently ignoring timeout or emulation',()=>{
  for(const version of ['0.1.x','0.2.0','',undefined])assert.equal(supportsCaptureOptions(version),false);
  for(const version of ['0.2.1','0.2.10','0.3.0','1.0.0'])assert.equal(supportsCaptureOptions(version),true);
});
