import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchForm, formDOM } from '../extension/forms.mjs';
test('expired initial read cannot schedule prepare/choose mutations later',async()=>{
  const phases=[];
  const ctx={checked:async()=>({}),runDOM:async(_,args)=>{phases.push(args[0]);await new Promise(r=>setTimeout(r,20));return {value:'',text:'',selected:[],chips:[]};}};
  await assert.rejects(dispatchForm('set_combobox',{selector:'#target',value:'x',timeout:5},ctx),{code:'FORM_TIMEOUT'});
  await new Promise(r=>setTimeout(r,25));assert.deepEqual(phases,['read']);
});
test('shared deadline gate checks route-await budget before issuing a mutation',async()=>{
  const phases=[];let checks=0;
  const ctx={checked:async()=>{if(++checks===3)await new Promise(r=>setTimeout(r,25));return {};},runDOM:async(_,args)=>{phases.push(args[0]);return {value:'',text:'',selected:[],chips:[]};}};
  await assert.rejects(dispatchForm('set_combobox',{selector:'#target',value:'x',timeout:10},ctx),{code:'FORM_TIMEOUT'});
  assert.deepEqual(phases,['read']);
});
test('serialized DOM itself refuses an already-expired mutation before resolving targets',()=>{
  const result=formDOM('prepare','set_combobox',{selector:'#target',value:'x'},{deadline:Date.now()-1});assert.equal(result.__error.code,'FORM_TIMEOUT');
});
