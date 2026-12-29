import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createCodotServer } from '../src/adapters/server.mjs';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotService } from '../src/core/service.mjs';
import { CodotStore } from '../src/core/store.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-lifecycle-'));
  const root=path.join(dir,'one'), other=path.join(dir,'two');
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  const config=loadOrCreateConfig({dataDir:path.join(dir,'data'),workspaceRoot:root,projectId:'one'});
  let store,service;
  function reopen() {
    store?.close();
    store=new CodotStore(config.dbPath,config);
    service=new CodotService(config,store,{codexUsageOptions:{sessionsDir:path.join(dir,'empty')}});
    return {store,service};
  }
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true})});
  const create=(task_id,extra={})=>service.createTask({task_id,objective:'Check '+task_id,
    assignees:['worker-2'],allowed_paths:[task_id],...extra});
  const send=(task_id,payload={},type='RESULT')=>{
    const {assignees,revision}=store.getTask(task_id);
    return service.sendMessage({task_id,revision,type,from:assignees[0],to:['relay'],payload});
  };
  const first=(id,extra={})=>service.submitReview(id,{from:store.getTask(id).reviewer_id,verdict:'PASS',...extra});
  const final=(id,extra={})=>service.submitReview(id,{verdict:'PASS',...extra});
  const close=id=>{send(id);first(id);final(id)};
  return {dir,root,other,config,create,send,first,final,close,reopen,...reopen()};
}

test('CLI reports local usage scope and sampled durations without fresh percentages for expired windows',async t=>{
  const {service,dir,config,root}=fixture(t);
  const server=createCodotServer(config,service);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const logs=path.join(dir,'empty');
  fs.mkdirSync(logs,{recursive:true});
  fs.writeFileSync(path.join(logs,'usage.jsonl'),JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',
    payload:{type:'token_count',rate_limits:{primary:{window_minutes:90,used_percent:23.5},
      secondary:{window_minutes:1440,used_percent:88,resets_at:1}}}})+'\n');
  const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../src/cli.mjs',import.meta.url)),'usage'],
    {cwd:root,windowsHide:true,timeout:10000,env:{...process.env,HOME:dir,USERPROFILE:dir,CODEX_HOME:dir,
      CODOT_DATA_DIR:config.dataDir,CODOT_PORT:String(server.address().port),CODOT_TOKEN:config.token}});
  assert.match(stdout,/all sessions/);
  assert.match(stdout,/Today tokens:\s+not sampled/);
  assert.match(stdout,/primary \(90m\) quota used: 23.5%/);
  assert.match(stdout,/secondary \(1d\) quota used: expired/);
  assert.doesNotMatch(stdout,/5h quota|7d quota|0%/);
});

test('CLI assigns the explicit project, rejects unknown options and wakes commander once per milestone',async t=>{
  const {service,store,dir,config,root,other}=fixture(t);
  const server=createCodotServer(config,service);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const env={...process.env,HOME:dir,USERPROFILE:dir,CODEX_HOME:path.join(dir,'codex'),
    CODOT_DATA_DIR:config.dataDir,CODOT_PORT:String(server.address().port),CODOT_TOKEN:config.token};
  const cli=async(...args)=>{
    const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../src/cli.mjs',import.meta.url)),...args],
      {cwd:root,env,timeout:10000,windowsHide:true});
    return JSON.parse(stdout);
  };
  try {
    service.setWorkspace({project_id:'two',workspace_root:other,make_default:false});
    const base=['assign','--task','A','--objective','test'];
    await assert.rejects(cli(...base,'--projet','two'),/Unknown assign option/);
    await assert.rejects(cli(...base,'--project','missing'),/workspace/);
    await assert.rejects(cli(...base,'--project'),/Missing value/);
    await assert.rejects(cli(...base,'--require-online=maybe'),/true or false/);
    await assert.rejects(cli(...base,'--to=relay'),/cannot execute/);
    assert.equal(store.getTask('A'),null);
    const command=[...base,'--to','worker-2','--project','two','--message-id','create-a','--require-online=false'];
    const {task}=await cli(...command);
    assert.deepEqual([task.project_id,task.workspace_root],['two',other]);
    assert.equal((await cli(...command)).duplicate,true);
    service.setWorkspace({project_id:'two'});
    const b=await cli('assign','--task=B','--project=one','--to=worker-3','--objective=also test');
    assert.deepEqual([b.task.project_id,b.task.workspace_root],['one',root]);
    for(const [id,seat,type] of [['A','worker-2','BLOCKED'],['B','worker-3','RESULT']]){
      const cursor=store.getLatestSeq();
      const event=service.standby('commander',cursor,5000);
      const args=['report','--task',id,'--type',type,'--from',seat,'--message-id','report-'+id];
      const report=await cli(...args);
      assert.deepEqual(report.message.to,['commander','relay']);
      assert.equal((await event).next_seq,report.message.seq);
      assert.equal((await cli(...args)).duplicate,true);
      assert.equal(store.listMessages({taskId:id,type}).length,1);
    }
    const pending=store.getTask('B');
    service.submitReview('B',{from:pending.reviewer_id,verdict:'PASS',revision:1});
    const approve=['review','--task','B','--verdict','PASS'];
    await assert.rejects(cli(...approve,'--rev','2'),/revision/i);
    await assert.rejects(cli(...approve,'--review-seq','typo'),/positive integer/);
    await assert.rejects(cli(...approve,'--rev','1','--revision','2'),/Repeated/);
    assert.throws(()=>service.submitReview('B',{revision:0,verdict:'PASS'}),/positive integer/);
    assert.equal(store.getTask('B').status,'PENDING_FINAL');
    assert.equal((await cli(...approve,'--rev','1')).task.status,'DONE');
    const model='deepseek-r1:1.5b';
    service.runtime.pulse({seat:'worker-4',model});
    await cli('assign','--task','C','--project','two','--objective','model test','--to','worker-4','--model',model);
    for (const type of ['ACK','RESULT']) {
      const args=['report','--task','C','--from','worker-4','--type',type,'--rev','1'];
      await assert.rejects(cli(...args,'--model','other'),/exact model/);
      assert.equal((await cli(...args,'--model',model)).message.payload.model,model);
    }
    assert.equal(store.getTask('C').status,'PENDING_REVIEW');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
});

test('a move leaves history readable but cannot dispatch the former project path',t=>{
  const {service,store,create,close,root,other}=fixture(t);
  create('old');
  close('old');
  service.setWorkspace({project_id:'one',workspace_root:other});
  for(const workspace_root of [undefined,root,other])
    assert.throws(()=>create('old',{revision:2,workspace_root}),{code:'PROJECT_MOVED'});
  const {task}=service.taskDetail({task_id:'old',revision:1,project_id:'one'});
  assert.equal(task.workspace_root,root);
  assert.equal(store.listMessages({taskId:'old',type:'ASSIGN'}).length,1);
  assert.equal(create('new').task.workspace_root,other);
});

test('queued creation ID survives restart, default project change, dispatch and supersession',t=>{
  const {service,store,reopen,other}=fixture(t);
  const request={message_id:'new-work',objective:'first',require_online:true};
  const {task}=service.createTask(request);
  assert.equal(task.status,'QUEUED');
  assert.equal(store.getLatestSeq(),0);
  assert.throws(()=>service.createTask({...request,task_id:'another'}),{code:'MESSAGE_ID_CONFLICT'});
  assert.throws(()=>service.createTask({...request,objective:'replacement'}),{code:'MESSAGE_ID_CONFLICT'});
  assert.throws(()=>service.createTask({...request,revision:2}),{code:'MESSAGE_ID_CONFLICT'});
  service.setWorkspace({project_id:'two',workspace_root:other});
  const {service:s,store:d}=reopen();
  const retry=s.createTask(request);
  assert.equal(retry.duplicate,true);
  assert.deepEqual(retry.task,task);
  assert.equal(retry.message,null);
  s.runtime.pulse({seat:'worker-2'});
  const dispatched=s.createTask({...request,task_id:task.task_id,revision:1});
  assert.equal(dispatched.duplicate,true);
  assert.equal(dispatched.message.message_id,request.message_id);
  assert.deepEqual(d.listMessages({type:'ASSIGN'}).map(m=>m.revision),[1]);
  s.cancelTask(task.task_id);
  s.createTask({...request,task_id:task.task_id,message_id:'new-revision'});
  assert.throws(()=>s.createTask(request),{code:'STALE_REVISION'});
  assert.equal(d.getTask(task.task_id).revision,2);
});

test('creation IDs roll back with failed batches and an exact batch retry dispatches nothing',t=>{
  const {service,store}=fixture(t);
  const batch=['A','B'].map(id=>({task_id:id,message_id:'make-'+id,objective:id}));
  assert.throws(()=>service.createBatch([batch[0],{...batch[1],assignees:['not-a-seat']}]));
  assert.equal(store.getTask('A'),null);
  const first=service.createBatch(batch);
  const cursor=store.getLatestSeq();
  assert.deepEqual(service.createBatch(batch),first);
  assert.throws(()=>service.createBatch([batch[0],{...batch[1],message_id:'other'}]),{code:'INVALID_BATCH'});
  assert.equal(store.getLatestSeq(),cursor);
});

test('orphaned receipts cannot create work, consume seats or append a stray event',t=>{
  const {service,store,create}=fixture(t);
  for(const type of ['ACK','PROGRESS','RESULT','BLOCKED','REVIEW','CANCEL']) {
    assert.throws(()=>service.sendMessage({task_id:'orphan',revision:1,type,
      from:'worker-2',to:['commander'],payload:{}}),{code:'TASK_NOT_FOUND'});
  }
  assert.equal(store.getLatestSeq(),0);
  assert.equal(store.getTask('orphan'),null);
  assert.equal(create('fresh').task.status,'ASSIGNED');
});

test('raw assignment retries and result receipts cannot change the content of a message ID',t=>{
  const {service,store}=fixture(t);
  const assign={task_id:'raw',revision:1,message_id:'assign-raw',type:'ASSIGN',from:'commander',
    to:['worker-2'],payload:{objective:'work',require_online:true}};
  assert.equal(service.sendMessage(assign).task.status,'QUEUED');
  const conflict={...assign,payload:{...assign.payload,objective:'other work'}};
  assert.throws(()=>service.sendMessage(conflict),{code:'MESSAGE_ID_CONFLICT'});
  assert.equal(service.sendMessage(assign).reason,'DUPLICATE_MESSAGE_ID');
  service.runtime.pulse({seat:'worker-2'});
  assert.equal(service.sendMessage(assign).reason,'DUPLICATE_MESSAGE_ID');
  assert.throws(()=>service.sendMessage(conflict),{code:'MESSAGE_ID_CONFLICT'});
  const result={task_id:'raw',revision:1,message_id:'result-raw',type:'RESULT',from:'worker-2',
    to:['relay'],payload:{evidence:'first proof'}};
  service.sendMessage(result);
  assert.equal(service.sendMessage(result).duplicate,true);
  assert.throws(()=>service.sendMessage({...result,payload:{evidence:'replacement'}}),{code:'MESSAGE_ID_CONFLICT'});
  assert.equal(store.listMessages({type:'RESULT'}).length,1);
});

test('a retried cancellation matches the caller payload before and after stop confirmation',t=>{
  const {service,store,create,send}=fixture(t);
  create('A');send('A',{},'ACK');
  const cancel={task_id:'A',revision:1,type:'CANCEL',message_id:'stop-1',from:'commander',
    to:['worker-2'],payload:{reason:'stopping'}};
  const receipt=service.sendMessage(cancel);
  assert.deepEqual(receipt.message.payload.stop_required,['worker-2']);
  assert.equal(service.sendMessage(cancel).duplicate,true);
  service.confirmStopped({task_id:'A',revision:1,seat:'worker-2',from:'worker-2',stopped:true});
  assert.equal(service.sendMessage(cancel).message.seq,receipt.message.seq);
  assert.throws(()=>service.sendMessage({...cancel,payload:{reason:'different'}}),{code:'MESSAGE_ID_CONFLICT'});
  assert.equal(store.listMessages({type:'CANCEL'}).length,1);
  assert.deepEqual(service.pendingStops(),[]);
});

test('an upgraded legacy queue reserves message IDs before accepting new traffic',t=>{
  const {create,store,reopen}=fixture(t);
  create('waiting',{message_id:'reserved',require_online:true});
  store.db.exec('DROP TABLE assignment_requests');
  const {service:s,store:d}=reopen();
  assert.equal(create('waiting',{message_id:'reserved',require_online:true}).duplicate,true);
  create('another',{assignees:['worker-3']});
  assert.throws(()=>s.sendMessage({task_id:'another',revision:1,from:'worker-3',to:['relay'],
    message_id:'reserved',type:'ACK',payload:{}}),/reserved/);
  s.runtime.pulse({seat:'worker-2'});
  assert.deepEqual(d.listMessages({taskId:'waiting',type:'ASSIGN'}).map(m=>m.message_id),['reserved']);
});

test('resolving an escalation requires its sequence, reworks once and keeps the first verdict',t=>{
  const {store,service,create,send,first,final}=fixture(t);
  create('A');
  send('A');
  const checked=first('A',{evidence:'first review'});
  assert.equal(first('A',{evidence:'first review'}).duplicate,true);
  const escalate={verdict:'ESCALATE',message_id:'escalation',review_seq:checked.message.seq};
  const escalation=final('A',escalate);
  assert.equal(final('A',escalate).duplicate,true);
  const decision={revision:1,verdict:'REWORK'};
  assert.throws(()=>final('A',decision),{code:'ESCALATION_PENDING'});
  assert.throws(()=>final('A',{...decision,review_seq:checked.message.seq}),{code:'STALE_REVIEW'});
  const detail=service.taskDetail({task_id:'A'}).verification;
  assert.equal(detail.first_review.evidence,'first review');
  assert.equal(detail.commander_review.verdict,'ESCALATE');
  assert.equal(detail.review_seq,escalation.message.seq);
  const resolve={...decision,review_seq:detail.review_seq,notes:'repair the text'};
  assert.throws(()=>final('A',{...resolve,revision:undefined}),{code:'ESCALATION_PENDING'});
  assert.throws(()=>final('A',{...resolve,message_id:'escalation'}),{code:'MESSAGE_ID_CONFLICT'});
  const repair=final('A',resolve);
  assert.equal(repair.task.revision,2);
  assert.match(repair.task.objective,/repair the text/);
  assert.throws(()=>final('A',resolve),{code:'STALE_REVISION'});
  assert.deepEqual(store.listMessages({type:'REVIEW'}).map(m=>m.payload.verdict),['PASS','ESCALATE','REWORK']);
  assert.deepEqual(store.listMessages({type:'ASSIGN'}).map(m=>m.revision),[1,2]);
  assert.throws(()=>service.taskDetail({task_id:'A',revision:1}),{code:'STALE_REVISION'});
  const next=service.taskDetail({task_id:'A',revision:2});
  assert.equal(next.verification.first_review,undefined);
  assert.ok(next.recent.every(m=>m.revision===2));
});

for(const phase of ['delivery','first review','final review'])
  test('text dependencies retain upstream revisions at '+phase,t=>{
    const {service,store,create,close,send,first,final}=fixture(t);
    create('P'); close('P');
    create('C',{depends_on:['P'],assignees:['worker-3']});
    const {verification}=service.taskDetail({task_id:'C'});
    assert.deepEqual(verification.parents,[{id:'P',rev:1,project:'one',tracked:false}]);
    if(phase!=='delivery')send('C');
    if(phase==='final review')first('C');
    const previous=store.getTask('C').status;
    create('P');
    const action=phase==='delivery'?send:phase==='first review'?first:final;
    assert.throws(()=>action('C'),/Superseded/);
    assert.equal(store.getTask('C').status,previous);
    assert.equal(service.ledger.audit('one').find(x=>x.id==='C').state,'stale');
  });

test('order-only explicitly gates start without binding a later change of upstream text',t=>{
  const {store,create,close}=fixture(t);
  create('P');
  assert.throws(()=>create('C',{depends_on:['P'],dependency_mode:'ignore'}),/dependency_mode/);
  const child=create('C',{depends_on:['P'],dependency_mode:'order_only',assignees:['worker-3']});
  assert.equal(child.task.status,'QUEUED');
  close('P');
  assert.equal(store.getTask('C').status,'ASSIGNED');
  create('P');
  close('C');
  assert.equal(store.getTask('C').status,'DONE');
});

test('full detail preserves delivery evidence, risks and first review across reminders and final approval',t=>{
  const {service,store,create,send,first,final}=fixture(t);
  const acceptance=Array.from({length:8},(_,i)=>'criterion '+i);
  const proof={risks:'offline not verified',artifacts:['a.csv'],evidence:'measured '.repeat(300),
    model_usage:{total_tokens:111},task_url:'https://example.test/task'};
  create('A',{acceptance,require_evidence:true});
  const result=send('A',proof);
  assert.deepEqual(result.message.to,['relay','commander']);
  const review=first('A',{issues:[],evidence:'independent check'});
  assert.equal(store.getTask('A').risks,proof.risks);
  const [item]=service.reviews.read({seat:'commander'}).items;
  assert.equal(item.risks,proof.risks);
  assert.equal(item.truncated,true);
  assert.equal(item.missing_evidence,false);
  for(let i=0;i<8;i++)service.notify(review.task,'FINAL_REMINDER',['commander'],{},'r'+i);
  final('A');
  const {verification:v,recent}=service.taskDetail({task_id:'A'});
  assert.deepEqual(v.acceptance,acceptance);
  assert.equal(v.evidence,proof.evidence);
  assert.equal(v.task_url,proof.task_url);
  assert.equal(v.result_at,result.message.timestamp);
  assert.equal(v.model_usage.total_tokens,111);
  assert.equal(v.first_review.evidence,'independent check');
  assert.equal(v.commander_review.verdict,'PASS');
  assert.ok([review,result].every(x=>recent.some(m=>m.seq===x.message.seq)));
  assert.throws(()=>service.taskDetail({task_id:'A',project_id:'two'}),{code:'TASK_NOT_FOUND'});
});

test('strict approval needs recorded verification, not progress, empty text, notes or a bare artifact path',t=>{
  const {store,create,send,first,final,service}=fixture(t);
  create('A',{require_evidence:true});
  send('A',{evidence:'working'},'PROGRESS');
  send('A',{artifacts:['not-verified']});
  first('A',{notes:'not evidence'});
  const item=service.reviews.read({seat:'commander'}).items[0];
  assert.equal(item.require_evidence,true);
  assert.equal(item.missing_evidence,true);
  assert.equal(item.evidence,'');
  assert.throws(()=>final('A',{evidence:'   '}),{code:'EVIDENCE_REQUIRED'});
  assert.throws(()=>final('A',{evidence:{}}),{code:'INVALID_EVIDENCE'});
  assert.equal(store.getTask('A').status,'PENDING_FINAL');
  assert.equal(final('A',{evidence:'checked against the signed report'}).task.status,'DONE');
  create('B');send('B');first('B');
  assert.equal(service.reviews.read({seat:'commander'}).items[0].missing_evidence,true);
  assert.equal(final('B').task.status,'DONE');
});

test('a verified output can satisfy strict approval, but it is rechecked before completion',t=>{
  const {root,create,send,first,final,store}=fixture(t);
  create('out.txt',{track_outputs:['out.txt'],require_evidence:true});
  const filename=path.join(root,'out.txt');
  fs.writeFileSync(filename,'abc');
  send('out.txt');
  first('out.txt');
  fs.writeFileSync(filename,'xyz');
  assert.throws(()=>final('out.txt'),/changed/);
  assert.equal(store.getTask('out.txt').status,'PENDING_FINAL');
  fs.writeFileSync(filename,'abc');
  assert.equal(final('out.txt').task.status,'DONE');
});

test('message IDs cannot alias another receipt, task objective or unregistered project',t=>{
  const {service,store,create,other}=fixture(t);
  assert.throws(()=>create('typo',{project_id:'typo',workspace_root:other}),{code:'UNKNOWN_PROJECT'});
  assert.equal(store.getTask('typo'),null);
  service.sendMessage({from:'commander',type:'ASSIGN',task_id:'raw',revision:1,message_id:'raw-request',
    to:['worker-2'],payload:{objective:'original',require_online:true}});
  assert.throws(()=>create('raw',{message_id:'raw-request',objective:'changed'}),{code:'MESSAGE_ID_CONFLICT'});
  create('first',{assignees:['worker-3']});
  create('second',{assignees:['worker-4']});
  const report={type:'RESULT',message_id:'one-result',from:'worker-3',task_id:'first',revision:1,
    to:['commander'],payload:{evidence:'first delivery'}};
  service.sendMessage(report);
  assert.throws(()=>service.sendMessage({...report,task_id:'second',from:'worker-4'}),{code:'MESSAGE_ID_CONFLICT'});
  assert.equal(store.getTask('second').status,'ASSIGNED');
});

test('ESCALATE review text does not satisfy require_evidence and REWORK retry with message_id stays idempotent',t=>{
  const {service,store,create,send,first,final}=fixture(t);
  create('strict-esc',{require_evidence:true});
  send('strict-esc',{evidence:''});
  const esc=first('strict-esc',{verdict:'ESCALATE',evidence:'cannot verify — missing logs'});
  assert.equal(service.reviews.packet(store.getTask('strict-esc')).missing_evidence,true);
  assert.throws(()=>final('strict-esc',{verdict:'PASS',review_seq:esc.message.seq}),{code:'EVIDENCE_REQUIRED'});
  const rework={revision:1,verdict:'REWORK',message_id:'rework-once-1',review_seq:esc.message.seq,notes:'add proof'};
  const applied=final('strict-esc',rework);
  assert.equal(applied.task.revision,2);
  const retried=final('strict-esc',rework);
  assert.equal(retried.duplicate,true);
  assert.equal(retried.reason,'DUPLICATE_MESSAGE_ID');
  assert.throws(()=>final('strict-esc',{...rework,message_id:'rework-other'}),{code:'STALE_REVISION'});
  assert.throws(()=>final('strict-esc',{...rework,notes:'changed'}),{code:'MESSAGE_ID_CONFLICT'});
});

test('already-confirmed stop hold still rejects empty or conflicting message_id',t=>{
  const {service,store,create}=fixture(t);
  create('hold-id',{assignees:['worker-2'],allowed_paths:['out']});
  service.sendMessage({task_id:'hold-id',revision:1,type:'ACK',from:'worker-2',to:['commander'],payload:{}});
  service.cancelTask('hold-id');
  const first=service.confirmStopped({task_id:'hold-id',revision:1,seat:'worker-2',from:'worker-2',stopped:true,message_id:'stop-1'});
  assert.equal(first.duplicate,false);
  assert.equal(service.confirmStopped({task_id:'hold-id',revision:1,seat:'worker-2',from:'worker-2',stopped:true,message_id:'stop-1'}).duplicate,true);
  assert.throws(()=>service.confirmStopped({task_id:'hold-id',revision:1,seat:'worker-2',from:'worker-2',stopped:true,message_id:'   '}),{code:'INVALID_MESSAGE_ID'});
  assert.throws(()=>service.confirmStopped({task_id:'hold-id',revision:1,seat:'worker-2',from:'worker-2',stopped:true,message_id:store.listMessages({type:'ACK'})[0].message_id}),{code:'MESSAGE_ID_CONFLICT'});
});
