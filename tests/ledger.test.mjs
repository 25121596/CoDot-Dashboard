import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotService } from '../src/core/service.mjs';
import { CodotStore } from '../src/core/store.mjs';

const tracked={track_inputs:['in.txt'],track_outputs:['out.txt'],allowed_paths:['out.txt'],cache_key:'build-v1'};

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-ledger-'));
  const workspace=path.join(dir,'project');
  fs.mkdirSync(workspace);
  const file=name=>path.join(workspace,name);
  const config=loadOrCreateConfig({dataDir:path.join(dir,'data'),workspaceRoot:workspace,projectId:'example'});
  const store=new CodotStore(config.dbPath,config);
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true})});
  const service=new CodotService(config,store,{codexUsageOptions:{sessionsDir:path.join(dir,'empty')}});
  const create=(id,extra={},seat='worker-2')=>service.createTask({
    task_id:id,objective:'compile',allowed_paths:[id],assignees:[seat],...extra
  }).task;
  const send=(id,type='RESULT',payload={},source='api')=>{
    const task=store.getTask(id);
    assert.ok(task.assignees.length,JSON.stringify(service.pool.snapshot().queue));
    return service.sendMessage({task_id:id,revision:task.revision,type,from:task.assignees[0],
      to:['commander'],payload},source);
  };
  const complete=id=>{
    send(id);
    service.submitReview(id,{from:store.getTask(id).reviewer_id,verdict:'PASS'});
    assert.equal(service.submitReview(id,{verdict:'PASS'}).task.status,'DONE');
  };
  fs.writeFileSync(file('in.txt'),'raw input');
  fs.writeFileSync(file('out.txt'),'generated output');
  return {service,ledger:service.ledger,store,create,send,complete,file};
}

test('dedicated receipts must match the requested model and a cache hit keeps attribution',t=>{
  const {service,store,create,send}=fixture(t);
  const model='deepseek-r1:1.5b',seat='worker-2';
  service.runtime.pulse({seat,model});
  create('A',{...tracked,model});
  for(const type of ['ACK','RESULT']){
    assert.throws(()=>send('A',type),{code:'MODEL_MISMATCH'});
    assert.throws(()=>send('A',type,{model:'different'}),{code:'MODEL_MISMATCH'});
    send('A',type,{model});
  }
  service.submitReview('A',{from:store.getTask('A').reviewer_id,verdict:'PASS'});
  service.submitReview('A',{verdict:'PASS'});
  create('B',{...tracked,model});
  send('B','ACK',{model});
  const reused=service.runtime.reuse({task_id:'B',revision:1,seat});
  assert.equal(reused.task.status,'PENDING_REVIEW');
  assert.equal(reused.message.payload.executor,'cache');
  assert.equal(reused.message.payload.model,model);
  assert.equal(reused.message.payload.model_usage,undefined);
});

test('workspace replacement fences evidence, audit and cache writes even for identical inputs',t=>{
  const {service,ledger,store,create,send,complete,file}=fixture(t);
  const root=path.dirname(file('in.txt'));
  create('A',tracked);complete('A');
  create('B',tracked);send('B','ACK');
  assert.equal(ledger.assigned('B',1).cache_candidate.id,'A');
  fs.renameSync(root,root+'-old');
  fs.mkdirSync(root);
  fs.writeFileSync(file('in.txt'),'raw input');
  assert.throws(()=>service.runtime.reuse({task_id:'B',revision:1,seat:'worker-2'}),{code:'WORKSPACE_CHANGED'});
  assert.ok(!fs.existsSync(file('out.txt')));
  fs.writeFileSync(file('out.txt'),'generated output');
  assert.throws(()=>send('B'),{code:'WORKSPACE_CHANGED'});
  assert.equal(store.getTask('B').status,'RUNNING');
  assert.equal(ledger.audit().find(x=>x.id==='A').state,'stale');
  service.cancelTask('B');
  service.confirmStopped({task_id:'B',revision:1,from:'worker-2',seat:'worker-2',stopped:true});
  create('C',tracked);
  assert.ok(!ledger.assigned('C',1).cache_candidate);
});

test('a project directory swap after delivery stops both review gates',t=>{
  const {service,store,create,send,file}=fixture(t);
  const root=path.dirname(file('in.txt'));
  const move=()=>{fs.renameSync(root,root+'-old');fs.mkdirSync(root)};
  const restore=()=>{fs.rmdirSync(root);fs.renameSync(root+'-old',root)};
  create('A',tracked);send('A');
  const pass=()=>service.submitReview('A',{from:store.getTask('A').reviewer_id,verdict:'PASS'});
  move();
  assert.throws(pass,{code:'WORKSPACE_CHANGED'});
  restore();pass();move();
  assert.throws(()=>service.submitReview('A',{verdict:'PASS'}),{code:'WORKSPACE_CHANGED'});
  assert.equal(store.getTask('A').status,'PENDING_FINAL');
});

test('cache keys distinguish untracked prerequisites and their revisions',t=>{
  const {ledger,create,complete}=fixture(t);
  create('P');complete('P');
  create('Q');complete('Q');
  create('A',{...tracked,depends_on:['P']});complete('A');
  create('B',{...tracked,depends_on:['Q']});
  assert.ok(!ledger.assigned('B',1).cache_candidate);
  complete('B');
  create('P');complete('P');
  create('C',{...tracked,depends_on:['P']});
  assert.ok(!ledger.assigned('C',1).cache_candidate);
  assert.equal(ledger.audit().find(x=>x.id==='A').state,'stale');
});

test('changing the revision of a prerequisite blocks approval even without its own hash manifest',t=>{
  const {service,store,create,send}=fixture(t);
  create('P');send('P');
  service.submitReview('P',{from:store.getTask('P').reviewer_id,verdict:'PASS'});
  service.submitReview('P',{verdict:'PASS'});
  create('A',{...tracked,depends_on:['P']});send('A');
  service.submitReview('A',{from:store.getTask('A').reviewer_id,verdict:'PASS'});
  create('P');
  assert.throws(()=>service.submitReview('A',{verdict:'PASS'}),/Superseded/);
  assert.equal(store.getTask('A').status,'PENDING_FINAL');
});

test('approved cache must still belong to the active source revision at dispatch and reuse',t=>{
  const {service,ledger,store,create,send,complete,file}=fixture(t);
  create('A',tracked);complete('A');
  create('B',tracked,'worker-3');send('B','ACK');
  assert.equal(ledger.assigned('B',1).cache_candidate.id,'A');
  create('A');
  fs.unlinkSync(file('out.txt'));
  assert.throws(()=>service.runtime.reuse({task_id:'B',revision:1,seat:'worker-3'}),/approved cache/);
  assert.equal(store.getTask('B').status,'RUNNING');
  assert.equal(fs.existsSync(file('out.txt')),false);
  service.cancelTask('B');
  assert.equal(create('C',tracked,'worker-3').status,'QUEUED');
  service.confirmStopped({task_id:'B',revision:1,seat:'worker-3',from:'worker-3',stopped:true});
  assert.equal(store.getTask('C').status,'ASSIGNED');
  assert.ok(!ledger.assigned('C',1).cache_candidate);
});

test('a worker edit between cache restore and RESULT cannot be recorded as an exact reuse',t=>{
  const {ledger,store,create,send,complete,file}=fixture(t);
  create('A',tracked);complete('A');
  create('B',tracked,'worker-3');send('B','ACK');
  const payload=ledger.restore(store.getTask('B'));
  fs.writeFileSync(file('out.txt'),'new work');
  assert.throws(()=>send('B','RESULT',payload,'cache'),/changed/);
  assert.equal(store.getTask('B').status,'RUNNING');
  assert.equal(ledger.get('B',1).manifest.outputs,null);
});

test('one audit hashes a shared input only once, and a second audit detects same-size edits',t=>{
  const {ledger,create,complete,file}=fixture(t);
  const name=file('in.txt');
  fs.writeFileSync(name,Buffer.alloc(2*1024*1024,1));
  create('A',{track_inputs:['in.txt']});complete('A');
  for(const id of ['B','C','D']) {
    create(id,{depends_on:['A'],track_inputs:['in.txt']});
    complete(id);
  }
  let opens=0;
  const open=fs.openSync;
  t.mock.method(fs,'openSync',(p,...args)=>{
    if(p===name)opens++;
    return open(p,...args);
  });
  const clean=ledger.audit();
  assert.equal(clean.filter(x=>x.state==='verified').length,4);
  assert.equal(opens,1);
  fs.writeFileSync(name,Buffer.alloc(2*1024*1024,2));
  opens=0;
  const changed=ledger.audit('example','in.txt');
  assert.equal(changed.filter(x=>x.state==='stale').length,4);
  assert.equal(opens,1);
});

test('duplicate aliases in a manifest cannot cause a partial cache restore',t=>{
  const {create}=fixture(t);
  assert.throws(()=>create('A',{...tracked,track_outputs:['out.txt','./out.txt']}),/Duplicate evidence/);
});

test('damaged later cache file prevents restoring any files in the group',t=>{
  const {service,ledger,create,send,complete,file}=fixture(t);
  const spec={...tracked,allowed_paths:['out.txt','second.txt'],track_outputs:['out.txt','second.txt']};
  fs.writeFileSync(file('second.txt'),'second');
  create('A',spec);complete('A');
  create('B',spec,'worker-3');send('B','ACK');
  const hash=ledger.get('A',1).manifest.outputs[1].hash;
  fs.writeFileSync(path.join(ledger.dir,hash),'broken');
  for(const name of spec.track_outputs)fs.unlinkSync(file(name));
  assert.throws(()=>service.runtime.reuse({task_id:'B',revision:1,seat:'worker-3'}),/Damaged cache/);
  for(const name of spec.track_outputs)assert.ok(!fs.existsSync(file(name)));
});

test('streaming cache preserves byte order across chunk boundaries, including after a failed write',t=>{
  const {service,ledger,store,create,send,complete,file}=fixture(t);
  const bytes=Buffer.alloc(1024*1024+37);
  for(let i=0;i<bytes.length;i++)bytes[i]=i%247;
  fs.writeFileSync(file('out.txt'),bytes);
  create('A',tracked);
  const write=fs.writeFileSync;
  const fault=t.mock.method(fs,'writeFileSync',(fd,...args)=>{
    if(typeof fd==='number')throw Error('simulated full disk');
    return write(fd,...args);
  });
  assert.throws(()=>send('A'),/simulated full disk/);
  fault.mock.restore();
  assert.deepEqual(fs.readdirSync(ledger.dir),[]);
  assert.equal(store.getTask('A').status,'ASSIGNED');
  complete('A');
  create('B',tracked,'worker-3');send('B','ACK');
  fs.unlinkSync(file('out.txt'));
  service.runtime.reuse({task_id:'B',revision:1,seat:'worker-3'});
  assert.ok(bytes.equals(fs.readFileSync(file('out.txt'))));
  assert.equal(store.getTask('B').status,'PENDING_REVIEW');
});

test('a workspace junction cannot redirect tracked output into a forbidden directory',t=>{
  const {create,send,file}=fixture(t);
  fs.mkdirSync(file('protected'));
  fs.symlinkSync(file('protected'),file('results'),'junction');
  fs.writeFileSync(file('protected/data.txt'),'important');
  create('A',{track_outputs:['results/data.txt'],allowed_paths:['results'],forbidden_paths:['protected']});
  assert.throws(()=>send('A'),/allowed scope/);
});
