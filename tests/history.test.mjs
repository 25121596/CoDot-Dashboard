import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('dashboard keeps five newest DONE; clear, reload, restore preserve open tasks and later revisions',()=>{
  const js=fs.readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
  const html=fs.readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
  const data=new Map(),buttons={};
  const tasks=Array.from({length:8},(_,i)=>({project_id:'demo',task_id:'t'+i,updated_at:'2026-03-0'+(i+1),revision:1,status:'DONE'}));
  for(const status of ['CANCELLED','BLOCKED','RUNNING','QUEUED'])tasks.push({status});
  const boot=()=>{
    const ctx=vm.createContext({state:{tasks},localStorage:{getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)},
      confirm:()=>true,render(){},$:id=>{assert.ok(html.includes('id="'+id+'"'));return buttons[id]={};}});
    vm.runInContext(js.slice(js.indexOf('let expandedDone='),js.indexOf('function render()')),ctx);
    return ()=>JSON.parse(vm.runInContext('JSON.stringify(historyView(state.tasks,hiddenDone,expandedDone))',ctx));
  };
  let read=boot();
  assert.deepEqual(read().shown.map(t=>t.task_id),['t7','t6','t5','t4','t3']);
  buttons['history-toggle'].onclick();assert.equal(read().shown.length,8);
  buttons['history-clear'].onclick();read=boot();assert.equal(read().done.length,0);
  tasks[0].revision++;assert.equal(read().done.length,1);
  buttons['history-restore'].onclick();assert.equal(read().done.length,8);
  assert.equal(tasks.filter(t=>t.status!=='DONE').length,4);
});
