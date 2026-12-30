import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotService } from '../src/core/service.mjs';
import { CodotStore } from '../src/core/store.mjs';
import { revisionReport } from '../src/core/comparison.mjs';
import { batchFor, templates, alternatives, planStats, planAdvice } from '../ui/plans.js';
import { lineChanges, metricChanges, outputChanges, diffMarkup, readLocal } from '../ui/compare.js';

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codot-studio-'));
  const c=loadOrCreateConfig({dataDir:path.join(root,'data'),workspaceRoot:root,projectId:'demo'});
  const s=new CodotService(c,new CodotStore(c.dbPath,c),{codexUsageOptions:{sessionsDir:path.join(root,'empty')}});
  t.after(()=>{s.store.close();fs.rmSync(root,{recursive:true,force:true})});
  return {s,root,c};
}

const seats=['reviewer-1','worker-2','worker-3','worker-4','worker-5','worker-6'];
for(const kind of Object.keys(templates))test(kind+' templates preview without dispatch and progress through final synthesis',t=>{
  const {s,root,c}=fixture(t);
  for(const seat of seats)s.runtime.pulse({seat});
  const pair=alternatives(batchFor(kind,'demo','goal','sample'),'demo');
  const prior=fs.readdirSync(c.spoolDir,{recursive:true});
  for(const batch of pair){
    const stats=planStats(s.previewBatch(batch.tasks));
    assert.equal(stats.assigned,kind==='software'?4:5);
    assert.equal(stats.noReviewer,0);
    assert.equal(s.store.getLatestSeq(),0);
    assert.deepEqual(s.store.listTasks(),[]);
    assert.deepEqual(fs.readdirSync(c.spoolDir,{recursive:true}),prior);
  }
  const {tasks}=pair[1];
  s.createBatch(tasks);
  for(let step=0;step<20;step++){
    const current=s.store.listTasks();
    const job=current.find(j=>j.status==='ASSIGNED');
    if(job){
      const out=tasks.find(x=>x.task_id===job.task_id).track_outputs[0];
      fs.mkdirSync(path.dirname(path.join(root,out)),{recursive:true});
      fs.writeFileSync(path.join(root,out),'evidence');
      s.sendMessage({type:'RESULT',task_id:job.task_id,revision:1,from:job.assignees[0],
        to:['commander'],payload:{artifacts:[out],evidence:'checked'}});
      continue;
    }
    const head=current.find(j=>s.store.isReviewHead(j));
    if(!head)break;
    s.submitReview(head.task_id,{from:head.reviewer_id,verdict:'PASS',evidence:'checked'});
    s.submitReview(head.task_id,{verdict:'PASS',evidence:'checked'});
  }
  assert.equal(s.store.listTasks().filter(j=>j.status==='DONE').length,6);
});

test('fallback uses the last online reviewer without changing fixed plan or custom teams',t=>{
  const {s}=fixture(t);
  for(const seat of seats.filter(x=>x!=='worker-2'))s.runtime.pulse({seat});
  const batch=batchFor('game','demo','target','trial');
  const plans=alternatives(batch,'demo').map(p=>s.previewBatch(p.tasks));
  const [a,b]=plans.map(planStats);
  assert.match(planAdvice(...plans),/方案 A 保留/);
  assert.deepEqual([a.assigned,a.noReviewer,b.assigned,b.noReviewer],[4,0,5,5]);
  batch.tasks[0].assignees.push('worker-4');
  batch.tasks[1].pin_timeout_min=3;
  const alt=alternatives(batch,'demo')[1];
  assert.deepEqual(alt.tasks.slice(0,2),batch.tasks.slice(0,2));
  assert.throws(()=>alternatives(batch,'other'));
  assert.throws(()=>batchFor('game','demo','target','../etc'));
});

test('paired what-if plans preserve real presence, limits and existing reservations',t=>{
  const {s,c}=fixture(t);
  s.runtime.pulse({seat:'worker-3'});
  s.createTask({task_id:'busy',assignees:['worker-3'],objective:'existing task',allowed_paths:['busy']});
  const project_id='demo',plans=alternatives(batchFor('game',project_id,'goal','preview'),project_id);
  const before={seq:s.store.getLatestSeq(),speed:s.store.speed(),presence:s.runtime.links(),
    files:fs.readdirSync(c.spoolDir,{recursive:true})};
  const events=[];
  s.on('event',e=>events.push(e));
  const simulate=(online,max)=>s.comparePlans({project_id,plans,simulation:{online,max}});
  const limited=simulate(seats,3);
  for(const {plan} of limited){
    assert.equal(planStats(plan).assigned,2);
    assert.ok(plan.tasks.every(t=>!t.assignees.includes('worker-3')));
  }
  assert.deepEqual(simulate([],6).map(r=>planStats(r.plan).assigned),[0,0]);
  assert.throws(()=>simulate(['missing'],3),{code:'INVALID_SCENARIO'});
  assert.throws(()=>simulate(seats,7),{code:'INVALID_SCENARIO'});
  const mixed=s.comparePlans({project_id,plans:[{tasks:[]},plans[1]],simulation:{online:seats,max:6}});
  assert.ok(mixed[0].error);
  assert.equal(planStats(mixed[1].plan).assigned,5);
  assert.deepEqual(s.comparePlans({project_id,plans}).map(r=>planStats(r.plan).assigned),[0,0]);
  assert.deepEqual(events,[]);
  assert.deepEqual({seq:s.store.getLatestSeq(),speed:s.store.speed(),presence:s.runtime.links(),
    files:fs.readdirSync(c.spoolDir,{recursive:true})},before);
});

test('comparison keeps earlier receipts and hashes after the same task is resubmitted',t=>{
  const {s,root}=fixture(t);
  const task_id='changed',project_id='demo',file='data.txt';
  const run=revision=>{
    if(revision===1)s.createTask({task_id,objective:'goal',assignees:['worker-2'],allowed_paths:[file],track_outputs:[file]});
    assert.equal(s.store.getTask(task_id).revision,revision);
    fs.writeFileSync(path.join(root,file),'r'+revision);
    s.sendMessage({task_id,revision,from:'worker-2',to:['commander'],type:'RESULT',payload:{evidence:'r'+revision}});
  };
  run(1);
  s.submitReview(task_id,{from:s.store.getTask(task_id).reviewer_id,verdict:'REWORK',issues:['redo']});
  s.submitReview(task_id,{verdict:'REWORK',issues:['fix it']});
  run(2);
  const rows=revisionReport(s,{project_id,search:'chang'});
  assert.deepEqual(rows.map(r=>r.revision),[2,1]);
  const [b,a]=rows.map(r=>revisionReport(s,{project_id,...r}));
  assert.equal(a.receipts[0].evidence,'r1');
  assert.equal(a.receipts.at(-1).verdict,'REWORK');
  assert.equal(b.receipts[0].evidence,'r2');
  assert.deepEqual(outputChanges(a.outputs,b.outputs),[{name:file,change:'变化'}]);
  assert.throws(()=>revisionReport(s,{project_id:'other',task_id,revision:1}),{code:'NO_RESULT'});
});

test('local file comparison preserves line boundaries, escapes markup and measures numeric JSON changes',async()=>{
  const a='a\nb\nc\nd\n',b='a\nz\nb\nc\n';
  assert.deepEqual(lineChanges(a,b).rows.map(x=>x.line),['z','d']);
  assert.equal(lineChanges('x','x\n').removed,1);
  assert.equal(lineChanges(a.repeat(500),b.repeat(500)).aligned,false);
  assert.deepEqual(metricChanges('{"run":[1]}','{"run":[1.5]}'),[['/run/0',1,1.5,0.5]]);
  assert.doesNotMatch(diffMarkup('','<script>',s=>s.replaceAll('<','&lt;')),/<script>/);
  assert.equal((await readLocal(new File(['abc'],'code.js'))).text,'abc');
  await assert.rejects(readLocal(new File(['\0'],'bad.bin')));
});
