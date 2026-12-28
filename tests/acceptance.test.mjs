import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotService } from '../src/core/service.mjs';
import { CodotStore } from '../src/core/store.mjs';
import { createCodotServer } from '../src/adapters/server.mjs';

const job=(task_id,seat,extra={})=>({task_id,assignees:[seat],objective:'verify '+task_id,
  allowed_paths:[task_id],acceptance:['tests pass'],...extra});
function env(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codot-review-'));
  const config=loadOrCreateConfig({dataDir:path.join(root,'data'),workspaceRoot:root,projectId:'sample'});
  const d=new CodotStore(config.dbPath,config);
  const s=new CodotService(config,d,{codexUsageOptions:{sessionsDir:path.join(root,'empty')}});
  t.after(()=>{s.stopBackgroundLoop();d.close();fs.rmSync(root,{recursive:true,force:true})});
  const create=(id,seat='worker-2',extra)=>s.createTask(job(id,seat,extra));
  const result=(id,extra={})=>s.sendMessage({type:'RESULT',from:d.getTask(id).assignees[0],
    task_id:id,revision:1,to:['commander'],payload:{artifacts:[id+'.txt'],evidence:'done '+id,risks:'source risk',...extra}});
  const first=(id,extra={})=>s.submitReview(id,{from:d.getTask(id).reviewer_id,revision:1,
    verdict:'PASS',evidence:'tested '+id,notes:'check metrics',issues:['verify original'],...extra});
  const list=type=>d.listMessages({type});
  return {s,d,config,create,result,first,list};
}
const commander={seat:'commander'};
const build=[job('A','worker-2'),job('B','worker-3'),job('Z','worker-4',{integrates:['A','B']})];

test('early reading of build inputs does not claim, release locks or enable premature decisions',async t=>{
  const {s,d,result,list,first}=env(t);
  s.createBatch(build);
  result('A');
  assert.equal(list('REVIEW_PREVIEW').length,0);
  result('B');
  const [preview]=list('REVIEW_PREVIEW');
  const reader=preview.to[0];
  assert.ok(!['worker-2','worker-3','worker-4'].includes(reader));
  assert.equal(preview.task_id,'Z');
  assert.deepEqual(preview.payload.inputs.map(x=>x.task_id),['A','B']);
  const e=await s.standby(reader,preview.seq-1,500,null,1,true);
  assert.equal(e.read_only,true);
  assert.equal(e.inputs[0].evidence,'done A');
  assert.deepEqual(e.inputs[1].acceptance,['tests pass']);
  assert.equal(e.claim,undefined);
  assert.equal((await s.reviewInbox({seat:reader,claim:true})).items.length,0);
  assert.equal(d.db.prepare('SELECT count(*) n FROM review_claims').get().n,0);
  assert.equal(list('REVIEW_REQUEST').length,0);
  assert.throws(()=>first('A',{from:reader}),/independent|current reviewer/i);
  assert.throws(()=>s.submitReview('A',{verdict:'PASS'}),/review/i);
  s.reviews.previewOpen();
  assert.equal(list('REVIEW_PREVIEW').length,1);
  result('Z');
  assert.equal(s.reviews.validNotice(preview,d.getTask('Z')),false);
  const [req]=list('REVIEW_REQUEST');
  const page=await s.reviewInbox({seat:req.to[0],claim:true});
  assert.equal(page.bundle.length,3);
  assert.equal(page.items[0].request_seq,req.seq);
  assert.equal(page.items[0].claimed,true);
  assert.equal(page.total,3);
  assert.equal(list('REVIEW').length,0);
});

test('preview opens if an independent seat becomes free during a build and never picks a contributor',t=>{
  const {s,d,result,list}=env(t);
  s.createBatch([job('A','worker-2'),job('B','worker-3'),job('C','worker-5'),job('D','worker-6'),
    job('Z','worker-4',{integrates:['A','B','C','D']}),job('occupied','reviewer-1')]);
  for(const id of ['A','B','C','D'])result(id);
  assert.equal(d.getTask('Z').status,'ASSIGNED');
  assert.equal(list('REVIEW_PREVIEW').length,0);
  result('occupied');
  assert.deepEqual(list('REVIEW_PREVIEW').map(m=>m.to[0]),['reviewer-1']);
  s.reviews.previewOpen();
  assert.equal(list('REVIEW_PREVIEW').length,1);
});

test('a first review wakes the commander immediately with risks and verdict, never approves by itself',async t=>{
  const {s,d,create,result,first}=env(t);
  create('A');
  result('A',{evidence:'x'.repeat(1600)});
  const seat=d.getTask('A').reviewer_id;
  const updates=[];
  const onEvent=e=>{if(e.kind==='reviewers')updates.push(e)};
  s.on('event',onEvent);
  const review=await s.standby(seat,0,500,null,1,true);
  s.off('event',onEvent);
  assert.equal(updates[0].task_id,'A');
  assert.equal(updates[0].action,'claim');
  assert.equal(review.claim.request_seq,review.next_seq);
  assert.equal(review.claim.seat,seat);
  assert.ok(review.review.truncated);
  assert.equal(review.review.request_seq,review.next_seq);
  const before=s.listenerCount('event');
  const waiting=s.reviewInbox({...commander,project_id:'sample',timeout_ms:1500});
  assert.equal(s.listenerCount('event'),before+1);
  const {message}=first('A',{request_seq:review.request_seq});
  const page=await waiting;
  assert.equal(s.listenerCount('event'),before);
  assert.equal(page.total,1);
  assert.equal((await s.reviewInbox({...commander,task_ids:['unrelated']})).total,0);
  assert.equal((await s.reviewInbox({...commander,task_ids:['A']})).total,1);
  const [p]=page.items;
  assert.equal(p.review_seq,message.seq);
  assert.deepEqual(p.first_review,{from:seat,verdict:'PASS',evidence:'tested A',issues:['verify original'],notes:'check metrics'});
  assert.equal(p.risks,'source risk');
  assert.deepEqual(p.artifacts,['A.txt']);
  assert.equal(p.truncated,true);
  assert.equal(d.getTask('A').status,'PENDING_FINAL');
  assert.equal((await s.reviewInbox({...commander,project_id:'elsewhere'})).total,0);
  const standby=await s.standby('commander',message.seq-1,500);
  assert.equal(standby.review.review_seq,message.seq);
  assert.throws(()=>s.submitReview('A',{}),/verdict/i);
  assert.throws(()=>s.submitReview('A',{review_seq:message.seq-1,verdict:'PASS'}),/current first review/);
  assert.equal(d.getTask('A').status,'PENDING_FINAL');
  const [ok]=s.reviewBatch({from:'commander',reviews:[{task_id:'A',revision:1,review_seq:p.review_seq,verdict:'PASS'}]});
  assert.equal(ok.status,'DONE');
  assert.equal((await s.reviewInbox(commander)).items.length,0);
});

test('old review request cannot submit after reissue to the same reviewer',async t=>{
  const {s,d,create,result,first,list}=env(t);
  create('A');result('A');
  const [prior]=list('REVIEW_REQUEST');
  s.notify(d.getTask('A'),'REVIEW_REQUEST',prior.to,{},'reissued');
  assert.throws(()=>first('A',{request_seq:prior.seq}),/latest REVIEW_REQUEST/);
  const {items}=await s.reviewInbox({seat:prior.to[0]});
  first('A',{request_seq:items[0].request_seq});
  assert.equal(d.getTask('A').status,'PENDING_FINAL');
});

test('first review nudge references original lease, is deduplicated and vanishes once claimed',async t=>{
  const {s,d,create,result,list}=env(t);
  create('A');result('A');
  const [req]=list('REVIEW_REQUEST');
  const at=Date.parse(req.timestamp);
  s.reviews.remind(at+19999);
  assert.equal(list('REVIEW_NUDGE').length,0);
  for(let i=0;i<3;i++)s.reviews.remind(at+20000);
  const [nudge]=list('REVIEW_NUDGE');
  assert.equal(list('REVIEW_NUDGE').length,1);
  assert.equal(list('REVIEW_REQUEST').length,1);
  const res=await s.standby(req.to[0],req.seq,500,null,1,true);
  assert.equal(res.request_seq,req.seq);
  assert.equal(res.next_seq,nudge.seq);
  assert.equal(res.claim.action,'claim');
  assert.equal(s.reviews.validNotice(nudge,d.getTask('A')),false);
});

test('final reminders merge by project, do not change verdict, and stop after decision or pause',async t=>{
  const {s,d,create,result,first,list}=env(t);
  for(const id of ['A','B']){create(id);result(id);first(id)}
  const now=Date.now();
  s.reviews.remind(now+1000);
  assert.equal(list('FINAL_REMINDER').length,0);
  s.setCodotEnabled(false);
  s.reviews.remind(now+60000);
  assert.equal(list('FINAL_REMINDER').length,0);
  s.setCodotEnabled(true);
  for(let i=0;i<3;i++)s.reviews.remind(now+30000);
  const [ping]=list('FINAL_REMINDER');
  assert.equal(list('FINAL_REMINDER').length,1);
  assert.equal(ping.payload.count,2);
  const alert=await s.standby('commander',ping.seq-1,500);
  assert.equal(alert.review.review_seq,ping.payload.review_seq);
  assert.equal(alert.pending_at_send,2);
  s.reviews.remind(now+120000);
  assert.equal(list('FINAL_REMINDER').length,2);
  for(const id of ['A','B']){
    assert.equal(d.getTask(id).status,'PENDING_FINAL');
    s.submitReview(id,{verdict:'PASS'});
  }
  s.reviews.remind(now+360000);
  assert.equal(list('FINAL_REMINDER').length,2);
  assert.equal(s.reviews.validNotice(ping,d.getTask(ping.task_id)),false);
});

test('inbox waits clean up on pause, timeout and disconnect; no implicit claims',async t=>{
  const {s,create,result,d}=env(t);
  const wait={seat:'commander',timeout_ms:1000};
  const count=s.listenerCount('event');
  assert.equal((await s.reviewInbox({...wait,timeout_ms:5})).timeout,true);
  const c=new AbortController();
  const pending=s.reviewInbox(wait,c.signal);
  c.abort();
  assert.equal((await pending).aborted,true);
  const off=s.reviewInbox(wait);
  s.setCodotEnabled(false);
  assert.equal((await off).enabled,false);
  assert.equal(s.listenerCount('event'),count);
  s.setCodotEnabled(true);
  create('A');result('A');
  const seat=d.getTask('A').reviewer_id;
  assert.equal((await s.reviewInbox({seat})).items[0].claimed,false);
  await assert.rejects(s.reviewInbox({seat:'commander',claim:true}));
  await assert.rejects(s.reviewInbox({seat:'relay'}));
});

test('tray count is authenticated, has no evidence and follows outstanding first verdict',async t=>{
  const {s,create,config,result,first}=env(t);
  const server=createCodotServer(config,s);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const api=async(auth=true)=>await (await fetch('http://127.0.0.1:'+server.address().port+'/api/health',
    {headers:auth?{authorization:'Bearer '+config.token}:{}})).json();
  try{
    create('A');result('A');
    assert.equal((await api()).pending_final,0);
    const {message}=first('A');
    assert.equal((await api(false)).pending_final,undefined);
    const summary=await api();
    assert.equal(summary.pending_final,1);
    assert.equal(summary.oldest_final_seq,message.seq);
    assert.ok(summary.oldest_final_age_ms>=0);
    assert.ok(!JSON.stringify(summary).includes('source risk'));
    s.submitReview('A',{verdict:'REWORK'});
    assert.equal((await api()).pending_final,0);
  }finally{server.closeAllConnections();server.close()}
});


test('one batch routes once, preserves a stale item and only unlocks completed dependencies',async t=>{
  const {s,d,create,result,first}=env(t);
  for(const id of ['A','B','C']){create(id);result(id);first(id)}
  create('ready','worker-3',{depends_on:['A','C']});
  create('not-yet','worker-4',{depends_on:['B']});
  const {items}=await s.reviewInbox(commander);
  assert.equal(items.length,3);
  assert.equal(items.find(x=>x.task_id==='B').waiting_dependents,1);
  let calls=0;
  const dispatch=s.dispatchPool.bind(s);
  s.dispatchPool=(...args)=>{calls++;return dispatch(...args)};
  const receipts=s.reviewBatch({from:'commander',reviews:items.map(x=>({
    task_id:x.task_id,revision:x.revision,verdict:'PASS',
    review_seq:x.task_id==='B'?x.review_seq-1:x.review_seq,
  }))});
  assert.ok(receipts.find(x=>x.task_id==='B').error);
  assert.equal(calls,1);
  assert.equal(d.getTask('B').status,'PENDING_FINAL');
  assert.equal(d.getTask('ready').status,'ASSIGNED');
  assert.equal(d.getTask('not-yet').status,'QUEUED');
  assert.deepEqual((await s.reviewInbox(commander)).items.map(x=>x.task_id),['B']);
});

test('project wait ignores unrelated decisions and review sent to relay still wakes the commander',async t=>{
  const {s,d,create,result,first,config}=env(t);
  s.setWorkspace({project_id:'other',workspace_root:config.dataDir,make_default:false});
  const wait=s.reviewInbox({...commander,project_id:'sample',timeout_ms:1000});
  create('otherTask','worker-2',{project_id:'other'});
  result('otherTask');first('otherTask');
  await Promise.resolve();
  create('A');result('A');
  const task=d.getTask('A');
  const after=d.getLatestSeq();
  s.sendMessage({task_id:'A',revision:1,type:'REVIEW',from:task.reviewer_id,to:['relay'],payload:{verdict:'REWORK'}});
  const page=await wait;
  assert.deepEqual(page.items.map(x=>x.task_id),['A']);
  const event=await s.standby('commander',after,500);
  assert.equal(event.verdict,'REWORK');
  assert.equal(event.review.task_id,'A');
});

test('detail retains original source and independent verdict after long handoff history',async t=>{
  const {s,create,config,result,first,d}=env(t);
  const server=createCodotServer(config,s);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    create('A');result('A');
    const task=d.getTask('A');
    for(let i=0;i<7;i++)s.notify(task,'REVIEW_REQUEST',[task.reviewer_id],{},'n'+i);
    first('A');
    const raw=await fetch('http://127.0.0.1:'+server.address().port+'/api/detail',{
      method:'POST',headers:{authorization:'Bearer '+config.token,'content-type':'application/json'},body:JSON.stringify({task_id:'A'})});
    const {recent}=await raw.json();
    assert.equal(recent.find(m=>m.type==='RESULT').payload.evidence,'done A');
    assert.equal(recent.find(m=>m.type==='REVIEW').payload.evidence,'tested A');
    assert.equal(new Set(recent.map(x=>x.seq)).size,recent.length);
  }finally{server.closeAllConnections();server.close()}
});

test('pause fences old claims, incoming task writes and batch decisions but keeps reads and stop',async t=>{
  const {s,d,create,result,first}=env(t);
  create('A');result('A');first('A');
  const [a]=(await s.reviewInbox(commander)).items;
  create('B');result('B');
  const {claim}=await s.reviewInbox({seat:d.getTask('B').reviewer_id,claim:true});
  create('C','worker-4');
  s.setCodotEnabled(false);
  const cursor=d.getLatestSeq();
  assert.throws(()=>first('B',{request_seq:claim.request_seq}),e=>e.code==='CODOT_DISABLED');
  assert.throws(()=>result('C'),e=>e.code==='CODOT_DISABLED');
  assert.throws(()=>s.sendMessage({type:'REVIEW',task_id:'B',revision:1,from:claim.seat,
    to:['commander'],payload:{verdict:'PASS'}},'spool'),e=>e.code==='CODOT_DISABLED');
  const [item]=s.reviewBatch({from:'commander',reviews:[{task_id:'A',revision:1,review_seq:a.review_seq,verdict:'PASS'}]});
  assert.match(item.error,/currently OFF/);
  assert.equal(d.getLatestSeq(),cursor);
  assert.equal(d.getTask('A').status,'PENDING_FINAL');
  assert.equal(d.getTask('B').status,'PENDING_REVIEW');
  assert.equal(s.cancelTask('C').task.status,'CANCELLED');
  s.setCodotEnabled(true);
  assert.equal(s.submitReview('A',{revision:1,review_seq:a.review_seq,verdict:'PASS'}).task.status,'DONE');
});

test('an untracked build cannot pass first review after its input is cancelled during assembly',t=>{
  const {s,d,result,first}=env(t);
  s.createBatch(build);
  result('A');result('B');
  assert.equal(d.getTask('Z').status,'ASSIGNED');
  s.cancelTask('A');
  result('Z');
  if(d.isReviewHead(d.getTask('B')))first('B');
  assert.throws(()=>first('Z'),e=>e.code==='INVALIDATED_INPUT');
  assert.equal(d.getTask('Z').status,'PENDING_REVIEW');
  assert.equal(d.listMessages({taskId:'Z',type:'REVIEW'}).length,0);
});

for(const buildFirst of [true,false])test('mixed final batch refuses obsolete build regardless of order, build first = '+buildFirst,t=>{
  const {s,d,result,first}=env(t);
  s.createBatch(build);
  for(const id of ['A','B','Z'])result(id);
  for(let i=0;i<3;i++){
    const next=['A','B','Z'].map(id=>d.getTask(id)).find(a=>a.status==='PENDING_REVIEW'&&d.isReviewHead(a));
    first(next.task_id);
  }
  const decisions=[{task_id:'A',revision:1,verdict:'REWORK'},{task_id:'Z',revision:1,verdict:'PASS'}];
  if(buildFirst)decisions.reverse();
  const receipts=s.reviewBatch({from:'commander',reviews:decisions});
  assert.match(receipts.find(x=>x.task_id==='Z').error,/Invalidated input A/);
  assert.equal(d.getTask('A').revision,2);
  assert.equal(d.getTask('Z').status,'PENDING_FINAL');
  assert.throws(()=>s.submitReview('Z',{verdict:'PASS',revision:1}),e=>e.code==='INVALIDATED_INPUT');
  assert.equal(d.listMessages({taskId:'Z',type:'REVIEW'}).length,1);
  // An explicit rebuild must still be possible, against the new inputs.
  s.submitReview('Z',{verdict:'REWORK',revision:1});
  assert.equal(d.getTask('Z').status,'QUEUED');
  s.sendMessage({task_id:'A',revision:2,type:'RESULT',from:d.getTask('A').assignees[0],
    to:['commander'],payload:{artifacts:['fixed.txt'],evidence:'fixed'}});
  assert.equal(d.getTask('Z').status,'ASSIGNED');
  assert.equal(s.ledger.assigned('Z',1).integrates.find(i=>i.task_id==='A').revision,1);
  const input=s.ledger.assigned('Z',2).shared_inputs.find(i=>i.task_id==='A');
  assert.equal(input.revision,2);
  assert.deepEqual(input.artifacts,['fixed.txt']);
});
