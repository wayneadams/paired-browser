import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const event = () => { const listeners=[];return {addListener:fn=>listeners.push(fn),fire:(...args)=>listeners.forEach(fn=>fn(...args))}; };
const nativeMessages=event(), calls=[], wire=[];
let tab={id:7,windowId:3,url:'https://example.com/',title:'Main',active:true};
let doc;
class Input {
  constructor(type='text',value=''){this.type=type;this.tagName='INPUT';this._value=value;this.checked=false;this.disabled=false;this.readOnly=false;this.isContentEditable=false;this.min='';this.max='';this.files=[];this.multiple=true;this.validity={valid:true};this.textContent='';}
  get value(){return this._value;}set value(v){this._value=String(v);}
  getAttribute(name){return name==='type'?this.type:null;}
  matches(selector){return selector===':disabled'&&this.disabled;}
  querySelectorAll(){return [];}
  getClientRects(){return [{width:100,height:20}];}
  getBoundingClientRect(){return {left:10,top:10,right:110,bottom:30,width:100,height:20};}
  dispatchEvent(){return true;}
  click(){if(this.type==='checkbox')this.checked=!this.checked;}
  focus(){doc.activeElement=this;}
  select(){this.selectionStart=0;this.selectionEnd=this.value.length;}
}
class Textarea extends Input {}
const date=new Input('date'),checkbox=new Input('checkbox'),text=new Input('text','before'),file=new Input('file');
text.selectionStart=6;text.selectionEnd=6;
const fields={'#date':date,'#check':checkbox,'#text':text,'#file':file};
doc={title:'Main',readyState:'complete',activeElement:null,querySelectorAll:selector=>fields[selector]?[fields[selector]]:[],elementFromPoint:()=>text,body:{textContent:'Ready',innerText:'Ready'},documentElement:{textContent:'Ready'}};
const main=vm.createContext({document:doc,HTMLInputElement:Input,HTMLTextAreaElement:Textarea,Event:class {},getComputedStyle:()=>({visibility:'visible',display:'block',opacity:'1'}),innerWidth:800,innerHeight:600,console});
const child=vm.createContext({document:{title:'Child',body:{innerText:'Child frame content'}},console});
const evaluate=(source,target)=>vm.runInContext(source,target);
const encode=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const store={get:async()=>({}),set:async()=>{}};
globalThis.chrome={
  runtime:{getURL:path=>`chrome-extension://test/${path}`,getManifest:()=>({version:'0.2.0'}),onMessage:event(),connectNative:()=>({onMessage:nativeMessages,onDisconnect:event(),postMessage(message){wire.push(message);if(['hello','inventory'].includes(message.kind))queueMicrotask(()=>nativeMessages.fire({version:1,kind:message.kind+'.ack',id:message.id}));}})},
  storage:{local:store,session:store},alarms:{create(){},clear(){},onAlarm:event()},
  windows:{get:async()=>({id:3,type:'normal'}),getAll:async()=>[],onCreated:event(),onRemoved:event()},
  tabs:{get:async()=>({...tab}),query:async()=>[{...tab}],update:async(id,options)=>{if(id!==7)throw new Error('Wrong target');tab={...tab,...options};return tab;},onCreated:event(),onUpdated:event(),onActivated:event(),onAttached:event(),onDetached:event(),onRemoved:event()},
  debugger:{onEvent:event(),onDetach:event(),attach:async()=>{},detach:async()=>{},sendCommand:async(target,method,params)=>{
    assert.equal(target.tabId,7);calls.push({method,params});
    if(method==='Runtime.enable'||method==='Network.enable'||method==='Page.enable'||method==='Runtime.releaseObject')return {};
    if(method==='Page.getFrameTree')return {frameTree:{frame:{id:'main',url:tab.url},childFrames:[{frame:{id:'child',url:'https://example.com/frame'}}]}};
    if(method==='Page.createIsolatedWorld')return {executionContextId:params.frameId==='child'?2:1};
    if(method==='Runtime.evaluate'){
      if(params.expression==='globalThis')return {result:{objectId:'global'}};
      const value=evaluate(params.expression,params.contextId===2?child:main);
      if(params.returnByValue===false)return {result:{objectId:'file-node'}};
      return {result:{value:encode(value),type:typeof value}};
    }
    if(method==='Runtime.callFunctionOn'){
      const context=params.executionContextId===2?child:main;context.__args=(params.arguments||[]).map(a=>a.value);
      const value=await evaluate(`(${params.functionDeclaration})(...__args)`,context);
      return {result:{value:encode(value),type:typeof value}};
    }
    if(method==='DOM.describeNode')return {node:{nodeName:'INPUT',backendNodeId:88}};
    if(method==='DOM.setFileInputFiles'){file.files=params.files.map(p=>({name:p.split(/[\\/]/).at(-1),size:4,type:'text/plain'}));return {};}
    if(method==='Input.insertText'){const el=doc.activeElement;el.value=el.value.slice(0,el.selectionStart)+params.text+el.value.slice(el.selectionEnd);return {};}
    if(method.startsWith('Input.'))return {};
    throw new Error('Unimplemented CDP mock '+method);
  }},downloads:{download:async()=>12,search:async()=>[{id:12,state:'complete'}]}
};
const {dispatch}=await import('../extension/worker.js');await new Promise(resolve=>setTimeout(resolve,10));
const auth={tabId:7,authorization:{sessionId:'session',pageId:'page',tabId:7}};
const run=(operation,args={})=>dispatch({operation,windowId:3,args:{...auth,...args}});
test('updated worker advertises full capabilities and stable protocol on hello',()=>{
  const hello=wire.find(m=>m.kind==='hello');assert.equal(hello.extensionVersion,'0.2.0');assert.ok(hello.capabilities.includes('upload_file'));assert.ok(hello.capabilities.includes('type_text'));assert.ok(hello.capabilities.includes('frames'));
});
test('worker spreads serialized form DOM arguments and measures real setter readback',async()=>{
  const result=await run('set_date',{selector:'#date',date:'2028-02-29',wait_ms:0});assert.equal(date.value,'2028-02-29');assert.equal(result.landed,true);
  const call=calls.find(c=>c.method==='Runtime.callFunctionOn'&&c.params.arguments[1]?.value==='set_date');assert.ok(call);assert.ok(call.params.arguments.length>=3);
});
test('checkbox and bounded DOM state wait traverse real dispatcher/context bridge',async()=>{
  assert.equal((await run('check',{selector:'#check',checked:true,wait_ms:0})).landed,true);assert.equal(checkbox.checked,true);
  assert.equal((await run('wait',{selector:'#check',readyState:'complete',timeout:1000})).count,1);
});
test('bounded wait handles disappearance and text removal without claiming missing positive text',async()=>{
  assert.equal((await run('wait',{selector:'#missing',visible:false,timeout:1000})).satisfied,true);
  assert.equal((await run('wait',{textGone:'Not present',timeout:1000})).satisfied,true);
  await assert.rejects(run('wait',{text:'Not present',textGone:'Also absent',timeout:10}),{code:'WAIT_TIMEOUT'});
});
test('CDP pointer click uses scoped geometry and one press/release without focus APIs',async()=>{
  const before=calls.length;const result=await run('pointer_click',{selector:'#text'});assert.equal(result.input,'CDP');
  assert.deepEqual(calls.slice(before).filter(c=>c.method==='Input.dispatchMouseEvent').map(c=>c.params.type),['mouseMoved','mousePressed','mouseReleased']);
});
test('CDP text insertion verifies selected text replacement rather than assuming delivery',async()=>{
  const result=await run('type_text',{selector:'#text',text:'after',clear:true});assert.equal(text.value,'after');assert.equal(result.actual,'after');assert.equal(result.landed,true);
});
test('inactive pointer/text input fails before CDP mutation without activation',async()=>{
  tab.active=false;const before=calls.filter(c=>c.method.startsWith('Input.')).length;
  await assert.rejects(run('pointer_click',{selector:'#text'}),{code:'FOREGROUND_REQUIRED'});await assert.rejects(run('type_text',{selector:'#text',text:'x'}),{code:'FOREGROUND_REQUIRED'});
  assert.equal(calls.filter(c=>c.method.startsWith('Input.')).length,before);tab.active=true;
});
test('selected-frame evaluation creates only a verified scoped context',async()=>{
  const result=await run('frame_evaluate',{frameId:'child',expression:'document.body.innerText'});assert.equal(result.value,'Child frame content');
  await assert.rejects(run('frame_evaluate',{frameId:'foreign',expression:'document.title'}),{code:'FRAME_NOT_OWNED'});
});
test('file upload goes through actual worker resolveNode and serialized readback',async()=>{
  const result=await run('upload_file',{selector:'#file',files:['C:\\workspace\\sample.txt'],authorization:{...auth.authorization,uploadValidated:true}});assert.equal(result.files[0].name,'sample.txt');
  const assignment=calls.find(c=>c.method==='DOM.setFileInputFiles');assert.equal(assignment.params.backendNodeId,88);
});
test('all expanded operations still reject foreign windows and missing page authorization',async()=>{
  for(const operation of ['hover','set_date','frames','upload_file','download']){
    await assert.rejects(dispatch({operation,windowId:4,args:{...auth}}),{code:'ROUTE_STALE'});
    await assert.rejects(dispatch({operation,windowId:3,args:{tabId:7}}),{code:'NOT_OWNED'});
  }
});
test('expired command deadline refuses all subsequent input before browser API work',async()=>{
  const before=calls.length;
  await assert.rejects(dispatch({operation:'pointer_click',windowId:3,args:{...auth,selector:'#text'},deadline:Date.now()-1}),{code:'OPERATION_TIMEOUT'});
  assert.equal(calls.length,before);
});
test('window lookup exhausting command budget cannot create a tab afterward',async()=>{
  const original=chrome.windows.get,create=chrome.tabs.create;let created=0;
  chrome.windows.get=async()=>{await new Promise(r=>setTimeout(r,25));return {id:3,type:'normal'};};chrome.tabs.create=async()=>{created++;return {...tab};};
  try {await assert.rejects(dispatch({operation:'open',windowId:3,args:{url:'https://example.com/'},deadline:Date.now()+5}),{code:'OPERATION_TIMEOUT'});await new Promise(r=>setTimeout(r,30));assert.equal(created,0);}
  finally {chrome.windows.get=original;chrome.tabs.create=create;}
});
test('disconnected command channel prevents fresh mutations even while native route remains valid',async()=>{
  const before=calls.filter(c=>c.method.startsWith('Input.')).length;
  await assert.rejects(dispatch({operation:'pointer_click',windowId:3,args:{...auth,selector:'#text'},connectionCheck:()=>false}),{code:'BRIDGE_DISCONNECTED'});
  assert.equal(calls.filter(c=>c.method.startsWith('Input.')).length,before);
});
test('extension serializes same-tab commands and rejects a queued expired input without dispatch',async()=>{
  const before=calls.filter(c=>c.method.startsWith('Input.')).length;
  nativeMessages.fire({version:1,kind:'command',id:'queue-wait',operation:'wait',windowId:3,args:{...auth,selector:'#missing',timeout:20}});
  nativeMessages.fire({version:1,kind:'command',id:'queue-expired',operation:'pointer_click',windowId:3,args:{...auth,selector:'#text'},deadline:Date.now()+5});
  await new Promise(r=>setTimeout(r,50));
  const result=wire.find(m=>m.kind==='result'&&m.id==='queue-expired');assert.equal(result?.error.code,'OPERATION_TIMEOUT');assert.equal(calls.filter(c=>c.method.startsWith('Input.')).length,before);
});
