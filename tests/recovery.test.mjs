import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotStore } from '../src/core/store.mjs';
import { CodotService } from '../src/core/service.mjs';
import { SpoolWatcher } from '../src/core/spool.mjs';

const seat='worker-2';
const task=(id='T',assignees=[seat])=>({task_id:id,assignees,objective:'test',allowed_paths:[id]});
const pulse=(sleep=false)=>({type:'PULSE',from:seat,payload:{sleep}});
const send=(s,type,payload={})=>s.sendMessage({type,from:seat,task_id:'T',revision:1,to:['commander'],payload});
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-recovery-'));
  const c=loadOrCreateConfig({dataDir:path.join(dir,'data'),workspaceRoot:dir});
  const reinit=()=>{
    s?.store.close();
    s=new CodotService(c,new CodotStore(c.dbPath,c),{codexUsageOptions:{sessionsDir:path.join(dir,'sessions')}});
    return s;
  };
  let s;
  t.after(()=>{s?.store.close();fs.rmSync(dir,{recursive:true,force:true})});
  return {s:reinit(),reinit,c};
}

test('a retired heartbeat session cannot wake or put its replacement to sleep',t=>{
  const {s,reinit}=fixture(t);
  const {session}=s.runtime.pulse({seat});
  s.runtime.pulse({seat,session,sleep:true});
  const fresh=reinit().runtime;
  assert.equal(fresh.links().get(seat).state,'SLEEPING');
  const next=fresh.pulse({seat});
  assert.notEqual(next.session,session);
  fresh.clients.get(seat).seen-=50000;
  assert.throws(()=>fresh.pulse({seat,session,sleep:true}),/session/i);
  assert.equal(fresh.pulse({seat,session:next.session}).session,next.session);
});

test('restart requires live confirmation without losing original assignment or authorizing stale clients',t=>{
  const {s,reinit}=fixture(t);
  const {session}=s.runtime.pulse({seat});
  s.createTask({...task(),require_online:true});
  send(s,'ACK');send(s,'PROGRESS',{evidence:'half'});
  const r=reinit().runtime;
  assert.equal(r.links().get(seat).state,'LOST');
  assert.throws(()=>r.pulse({seat,session:'retired'}),/session/i);
  const result=r.pulse({seat,session});
  assert.equal(result.job.progress,'half');
  assert.equal(result.job.status,'RUNNING');
  assert.equal(r.store.listMessages({type:'ASSIGN'}).length,1);
});

test('heartbeat lookup omits historical task hydration',t=>{
  const {s}=fixture(t);
  s.createTask(task());
  const {session}=s.runtime.pulse({seat});
  s.store.listTasks=()=>assert.fail('idle heartbeat scanned historical tasks');
  assert.equal(s.runtime.pulse({seat,session}).job.id,'T');
});

test('stale file pulses are ignored and cannot silently take over a live API seat',t=>{
  const {s,c}=fixture(t);
  const watcher=new SpoolWatcher(c.spoolDir,s);
  const file=path.join(watcher.outboxDir,'stale.json');
  fs.writeFileSync(file,JSON.stringify(pulse()));
  fs.utimesSync(file,new Date(0),new Date(0));
  watcher.scan();
  assert.equal(s.runtime.links().get(seat).state,'UNKNOWN');
  const {session}=s.runtime.pulse({seat});
  assert.throws(()=>s.sendMessage(pulse(true),'spool'),/connected/);
  assert.equal(s.runtime.pulse({seat,session}).session,session);
  s.runtime.pulse({seat,session,sleep:true});
  s.sendMessage(pulse(),'spool');
  s.sendMessage(pulse(),'spool');
  assert.equal(s.runtime.links().get(seat).state,'READY');
});

test('failure of one inbox does not starve another and retry keeps the original team envelope',t=>{
  const {s,c}=fixture(t);
  const paths=[seat,'worker-3'].map(name=>path.join(c.spoolDir,'inbox',name));
  fs.renameSync(paths[0],paths[0]+'-backup');fs.writeFileSync(paths[0],'unavailable');
  const m=s.createTask(task('T',[seat,'worker-3'])).message;
  const name=fs.readdirSync(paths[1]).find(x=>x.endsWith('ASSIGN.json'));
  assert.ok(name);
  fs.unlinkSync(path.join(paths[1],name));
  const events=[];
  s.on('event',e=>events.push(e.kind));
  s.runtime.retryDeliveries();
  assert.deepEqual(events,[]);
  fs.unlinkSync(paths[0]);
  s.runtime.retryDeliveries();
  s.runtime.retryDeliveries();
  assert.deepEqual(events,['deliveries']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(paths[0],name),'utf8')).to,m.to);
  assert.equal(fs.existsSync(path.join(paths[1],name)),false);
});

test('a crash before the first file write preserves every committed assignment in a batch',t=>{
  const {s,c,reinit}=fixture(t);
  const batch=[task('A'),task('B',['worker-3'])];
  s.previewBatch(batch);
  assert.equal(s.runtime.brief().spool_errors,0);
  s.deliverToSpool=()=>{throw Error('interrupted before file I/O')};
  assert.throws(()=>s.createBatch(batch),/interrupted/);
  const restarted=reinit();
  const assigned=restarted.store.listMessages({type:'ASSIGN'});
  assert.equal(assigned.length,2);
  assert.equal(restarted.runtime.brief().spool_errors,2);
  restarted.runtime.retryDeliveries();
  assert.equal(restarted.runtime.brief().spool_errors,0);
  for(const message of assigned){
    const inbox=path.join(c.spoolDir,'inbox',message.to[0]);
    const files=fs.readdirSync(inbox).filter(f=>f.endsWith('ASSIGN.json'));
    assert.equal(files.length,1);
    const file=path.join(inbox,files[0]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),message);
    fs.unlinkSync(file);
    restarted.runtime.retryDeliveries();
    assert.equal(fs.existsSync(file),false);
  }
});

test('a committed cancellation reaches the inbox during pause after interrupted delivery',t=>{
  const {s,c,reinit}=fixture(t);
  s.deliverToSpool=()=>{};
  s.createTask(task());
  s.cancelTask('T');
  s.setCodotEnabled(false);
  const restarted=reinit();
  const inbox=path.join(c.spoolDir,'inbox',seat);
  restarted.runtime.retryDeliveries();
  assert.ok(fs.readdirSync(inbox).some(f=>f.endsWith('CANCEL.json')));
  restarted.setCodotEnabled(true);
  restarted.runtime.retryDeliveries();
  assert.ok(!fs.readdirSync(inbox).some(f=>f.endsWith('ASSIGN.json')));
  assert.equal(restarted.runtime.brief().spool_errors,0);
});

test('failure to reserve a delivery rolls back standalone notifications and their dedup keys',t=>{
  const {s}=fixture(t);
  const {task:job}=s.createTask(task());
  const notify=()=>s.notify(job,'WAKE',[seat],{seat},seat);
  s.store.db.exec(`CREATE TEMP TRIGGER fail_delivery BEFORE INSERT ON deliveries
    BEGIN SELECT RAISE(ABORT,'delivery failed'); END;`);
  assert.throws(notify,/delivery failed/);
  assert.equal(s.store.listMessages({type:'WAKE'}).length,0);
  s.store.db.exec('DROP TRIGGER fail_delivery');
  notify();
  notify();
  assert.equal(s.store.listMessages({type:'WAKE'}).length,1);
  assert.equal(s.runtime.brief().spool_errors,0);
});

test('retry filters acknowledged teammates and late timeout notices',t=>{
  const {s,c}=fixture(t);
  const orig=c.spoolDir;
  c.spoolDir=path.join(c.dataDir,'unavailable');
  fs.writeFileSync(c.spoolDir,'blocked');
  s.createTask(task('T',[seat,'worker-3']));
  s.checkReceipts(Date.now()+200000);
  c.spoolDir=orig;
  send(s,'ACK');
  s.runtime.retryDeliveries();
  const inbox=name=>path.join(orig,'inbox',name);
  assert.ok(!fs.readdirSync(inbox(seat)).some(x=>x.endsWith('ASSIGN.json')));
  assert.ok(fs.readdirSync(inbox('worker-3')).some(x=>x.endsWith('ASSIGN.json')));
  const timeouts=fs.readdirSync(inbox('commander')).filter(x=>x.endsWith('ACK_TIMEOUT.json'));
  assert.deepEqual(timeouts.map(x=>JSON.parse(fs.readFileSync(path.join(inbox('commander'),x),'utf8')).payload.seat),['worker-3']);
});

test('shutdown notices bypass a backlog of paused deliveries',t=>{
  const {s,c}=fixture(t);
  const orig=c.spoolDir;
  c.spoolDir=path.join(c.dataDir,'bad');
  fs.writeFileSync(c.spoolDir,'bad');
  s.createTask(task());
  for(let i=0;i<18;i++)send(s,'PROGRESS',{evidence:String(i)});
  s.cancelTask('T');
  c.spoolDir=orig;
  s.setCodotEnabled(false);
  s.runtime.retryDeliveries();
  const names=fs.readdirSync(path.join(orig,'inbox',seat));
  assert.ok(names.some(n=>n.endsWith('CANCEL.json')));
  assert.ok(!names.some(n=>n.endsWith('ASSIGN.json')));
});

test('multiple interrupted handoffs retain last recorded checkpoint',t=>{
  const {s}=fixture(t);
  s.createTask(task());send(s,'PROGRESS',{evidence:'half',artifacts:['report.md']});
  for(const revision of [1,2])s.runtime.recover({task_id:'T',revision,stopped:true});
  const handoff=s.ledger.assigned('T',3).resume;
  assert.equal(handoff.evidence,'half');
  assert.deepEqual(handoff.artifacts,['report.md']);
});

test('a native long poll cannot advertise an expired dedicated runner as online',async t=>{
  const {s}=fixture(t);
  s.runtime.pulse({seat,model:'local-test'});
  s.runtime.clients.get(seat).seen-=50000;
  const cancel=new AbortController();
  const watch=s.standby(seat,0,500,cancel.signal);
  try{
    assert.equal(s.runtime.links().get(seat).state,'LOST');
    assert.equal(s.runtime.links().get(seat).connected,false);
  }finally{cancel.abort();await watch}
});

test('same-reviewer retries skip obsolete request and release notifications',t=>{
  const {s,c}=fixture(t);
  s.createTask(task());
  const orig=c.spoolDir;
  c.spoolDir=path.join(c.dataDir,'temporary-block');
  fs.writeFileSync(c.spoolDir,'blocked');
  send(s,'RESULT');
  const current=s.store.getTask('T');
  const reviewer=current.reviewer_id;
  s.notify(current,'REVIEW_RELEASE',[reviewer],{},'old-release');
  c.spoolDir=orig;
  s.notify(current,'REVIEW_REQUEST',[reviewer],{},'new-request');
  s.runtime.retryDeliveries();
  const files=fs.readdirSync(path.join(orig,'inbox',reviewer));
  assert.equal(files.filter(x=>x.endsWith('REVIEW_REQUEST.json')).length,1);
  assert.equal(files.filter(x=>x.endsWith('REVIEW_RELEASE.json')).length,0);
});

test('retry cursor rotates beyond persistent failures and survives a restart',t=>{
  const {s,c,reinit}=fixture(t);
  s.createTask(task());
  const orig=c.spoolDir;
  c.spoolDir=path.join(c.dataDir,'temporary-block');
  fs.writeFileSync(c.spoolDir,'blocked');
  for(let i=0;i<18;i++)send(s,'PROGRESS',{evidence:String(i)});
  s.sendMessage({type:'PROGRESS',from:seat,task_id:'T',revision:1,to:['relay'],payload:{evidence:'deliverable'}});
  c.spoolDir=orig;
  const service=reinit();
  const commander=path.join(c.spoolDir,'inbox','commander');
  fs.renameSync(commander,commander+'-backup');fs.writeFileSync(commander,'still blocked');
  service.runtime.retryDeliveries();
  service.runtime.retryDeliveries();
  const files=fs.readdirSync(path.join(orig,'inbox','relay'));
  assert.ok(files.some(x=>x.endsWith('PROGRESS.json')));
  assert.equal(service.runtime.brief().spool_errors,18);
});
