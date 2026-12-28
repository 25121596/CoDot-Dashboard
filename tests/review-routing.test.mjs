import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotStore } from '../src/core/store.mjs';
import { CodotService } from '../src/core/service.mjs';

const job=(task_id,assignee='worker-6',extra={})=>({task_id,assignees:[assignee],objective:'test',allowed_paths:[task_id],...extra});
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-reviews-'));
  const c=loadOrCreateConfig({dataDir:path.join(dir,'data'),workspaceRoot:dir});
  const d=new CodotStore(c.dbPath,c);
  const s=new CodotService(c,d,{codexUsageOptions:{sessionsDir:path.join(dir,'sessions')}});
  t.after(()=>{s.stopBackgroundLoop();d.close();fs.rmSync(dir,{recursive:true,force:true})});
  const owner=id=>d.getTask(id).reviewer_id;
  const pulse=(seat,options={})=>s.runtime.pulse({seat,...options});
  const result=id=>s.sendMessage({task_id:id,type:'RESULT',from:d.getTask(id).assignees[0],to:['commander'],revision:1,payload:{}});
  const submit=(id='T',seat)=>{s.createTask(job(id,seat));result(id)};
  const requests=(id='T')=>d.listMessages({type:'REVIEW_REQUEST',taskId:id});
  const age=(ms,id='T')=>d.db.prepare('UPDATE messages SET timestamp=? WHERE seq=?')
    .run(new Date(Date.now()-ms).toISOString(),requests(id).at(-1).seq);
  const claim=(id='T')=>({task_id:id,seat:owner(id),revision:1,request_seq:requests(id).at(-1).seq});
  return {s,d,owner,pulse,result,submit,requests,age,claim};
}

test('an online reviewer beats an unconfirmed default and can accept the first claim',t=>{
  const {s,d,pulse,submit,owner,requests,claim}=fixture(t);
  pulse('worker-3');
  submit();
  assert.equal(owner('T'),'worker-3');
  assert.deepEqual(requests().map(m=>m.to[0]),['worker-3']);
  assert.equal(d.listMessages({type:'REVIEW_RELEASE'}).length,0);
  s.claimReview(claim());
});

test('standby adopts a legacy unclaimed review, without ping pong between polling clients',async t=>{
  const {s,d,submit,requests,claim,owner}=fixture(t);
  submit();
  const stale=claim();
  const wait=await s.standby('worker-3',d.getLatestSeq(),500);
  assert.equal(wait.type,'REVIEW_REQUEST');
  assert.equal(owner('T'),'worker-3');
  const r=await s.standby('worker-4',wait.next_seq,500);
  assert.equal(r.matched,false);
  assert.equal(owner('T'),'worker-3');
  assert.equal(requests().length,2);
  assert.throws(()=>s.claimReview(stale));
  s.claimReview(claim());
});

for(const [mode,timeout] of [['turbo',45000],['balanced',90000],['eco',90000]]){
  test(mode+' redirects an unanswered review once per online alternative',t=>{
    const {s,d,pulse,owner,submit,age,claim,requests}=fixture(t);
    s.configureSpeed({mode});
    pulse('reviewer-1');pulse('worker-2');
    submit();
    const stale=claim();
    age(timeout-5000);s.routeReviews();
    assert.equal(owner('T'),'reviewer-1');
    age(timeout+1000);s.routeReviews();
    assert.equal(owner('T'),'worker-2');
    assert.equal(d.listMessages({type:'REVIEW_RELEASE'}).length,1);
    assert.throws(()=>s.claimReview(stale));
    age(timeout+1000);
    for(let i=0;i<4;i++)s.routeReviews();
    assert.equal(owner('T'),'worker-2');
    assert.equal(requests().length,2);
    pulse('worker-4');
    assert.equal(owner('T'),'worker-4');
    s.claimReview(claim());
  });
}

test('an active claim stays parked through connection loss, then expires and reroutes',t=>{
  const {s,d,submit,claim,owner,pulse,requests}=fixture(t);
  pulse('reviewer-1');submit();
  const old=claim();
  s.claimReview(old);
  s.runtime.clients.get('reviewer-1').seen-=60000;
  pulse('worker-2');
  assert.equal(owner('T'),'reviewer-1');
  assert.equal(requests().length,1);
  d.db.prepare('UPDATE review_claims SET expires=?').run(Date.now()-1000);
  s.routeReviews();
  assert.equal(owner('T'),'worker-2');
  assert.throws(()=>s.claimReview(old));
  s.claimReview(claim());
});

test('release cooling down the sole eligible reviewer allows a fresh request after expiry',t=>{
  const {s,d,submit,requests,claim,owner,pulse}=fixture(t);
  for(const seat of ['worker-2','worker-3','worker-4','worker-5'])pulse(seat,{sleep:true});
  submit();
  const old=claim();
  s.claimReview(old);
  s.claimReview({...old,action:'release'});
  assert.equal(owner('T'),'waiting');
  assert.equal(d.isReviewHead(d.getTask('T')),false);
  d.db.prepare('UPDATE review_claims SET expires=?').run(Date.now()-65000);
  s.routeReviews();
  assert.equal(owner('T'),old.seat);
  assert.equal(requests().length,2);
  assert.throws(()=>s.claimReview(old));
  s.claimReview(claim());
});

test('legacy fallback stays stable and ignores sleeping, disconnected, author and dedicated runners',t=>{
  const {s,owner,pulse,submit,requests,age}=fixture(t);
  pulse('reviewer-1',{sleep:true});
  pulse('worker-2',{model:'external-only'});
  pulse('worker-3');
  s.runtime.clients.get('worker-3').seen-=60000;
  pulse('worker-6');
  submit();
  assert.equal(owner('T'),'worker-4');
  age(150000);
  for(let i=0;i<3;i++)s.routeReviews();
  assert.equal(requests().length,1);
  s.setCodotEnabled(false);
  pulse('worker-5');
  assert.equal(owner('T'),'worker-4');
  s.setCodotEnabled(true);
  assert.equal(owner('T'),'worker-5');
});

test('online takeover preserves the independent integration owner and a single review queue head',t=>{
  const {s,d,pulse,owner,result,requests}=fixture(t);
  s.createBatch([job('A','worker-2'),job('B','worker-3'),job('Z','worker-4',{integrates:['A','B']})]);
  result('A');result('B');result('Z');
  pulse('worker-2');pulse('worker-3');pulse('worker-4');
  assert.equal(owner('A'),'reviewer-1');
  pulse('worker-5');
  for(const id of ['A','B','Z'])assert.equal(owner(id),'worker-5');
  const head=d.listAgents().find(x=>x.id==='worker-5').current_task_id;
  assert.equal(requests(head).at(-1).payload.bundle.length,3);
  assert.equal(d.listMessages({type:'REVIEW_REQUEST'}).filter(m=>m.to[0]==='worker-5').length,1);
});

test('cap keeps valid claims and limits reassignment while new online clients arrive',t=>{
  const {s,d,pulse,submit,owner,claim}=fixture(t);
  s.setMaxReviewers(1);
  pulse('worker-4');submit('A');
  s.claimReview(claim('A'));
  submit('B');pulse('worker-3');
  assert.equal(owner('A'),'worker-4');
  assert.equal(owner('B'),'worker-4');
  assert.equal(d.getReviewerLoadMap().size,1);
  s.setMaxReviewers(2);
  assert.equal(owner('A'),'worker-4');
  assert.equal(owner('B'),'worker-3');
});

test('a released connected reviewer cannot take a legacy replacement back during cooldown',t=>{
  const {s,pulse,owner,submit,claim,requests}=fixture(t);
  pulse('reviewer-1');
  submit();
  s.claimReview({...claim(),action:'release'});
  for(let i=0;i<4;i++)s.routeReviews();
  assert.equal(owner('T'),'worker-2');
  assert.equal(requests().length,2);
  s.claimReview(claim());
});

test('only the unanswered head moves to a free online alternative, leaving other heads alone',t=>{
  const {s,submit,pulse,claim,owner,age,requests}=fixture(t);
  s.setMaxReviewers(2);
  pulse('reviewer-1');pulse('worker-2');pulse('worker-3');
  submit('A');submit('B');submit('C');
  assert.deepEqual(['A','B','C'].map(owner),['reviewer-1','worker-2','reviewer-1']);
  assert.equal(requests('C').length,0);
  age(46000,'A');
  for(let i=0;i<5;i++)s.routeReviews();
  assert.equal(owner('A'),'worker-3');
  assert.equal(owner('B'),'worker-2');
  assert.ok(['worker-2','worker-3'].includes(owner('C')));
  assert.deepEqual(['A','B','C'].map(id=>requests(id).length),[2,1,0]);
  assert.throws(()=>s.claimReview({task_id:'C',seat:owner('C'),request_seq:1,revision:1}));
  s.claimReview(claim('B'));
});

for(const available of [true,false]){
  test('integration preview breaks a tie without overriding current availability ('+available+')',t=>{
    const {s,d,pulse,owner,result,age}=fixture(t);
    s.createBatch([job('A','worker-2'),job('B','worker-3'),job('Z','worker-4',{integrates:['A','B']})]);
    const {session}=pulse('worker-5');
    result('A');result('B');
    assert.equal(d.listMessages({type:'REVIEW_PREVIEW',taskId:'Z'}).at(-1).to[0],'worker-5');
    pulse('reviewer-1');
    if(!available)pulse('worker-5',{session,sleep:true});
    result('Z');
    for(const id of ['A','B','Z'])assert.equal(owner(id),available?'worker-5':'reviewer-1');
    if(available){
      age(46000,'A');
      for(let i=0;i<3;i++)s.routeReviews();
      for(const id of ['A','B','Z'])assert.equal(owner(id),'reviewer-1');
      s.submitReview('A',{from:'reviewer-1',verdict:'PASS'});
      for(const id of ['B','Z'])assert.equal(owner(id),'reviewer-1');
    }
  });
}

test('alternating long polls keep queued items stable behind the same active heads',t=>{
  const {s,d,submit,owner}=fixture(t);
  s.setMaxReviewers(2);
  const poll=seat=>{
    s.waiters.set(seat,1);
    try{s.routeReviews()}finally{
      s.waiters.delete(seat);
      s.runtime.watches.set(seat,Date.now());
    }
  };
  submit('A');submit('B');submit('C');
  poll('worker-3');poll('worker-4');
  const heads=['A','B','C'].map(owner);
  assert.deepEqual(heads.slice(0,2),['worker-3','worker-4']);
  const before=d.getLatestSeq();
  for(let i=0;i<3;i++){
    poll('worker-3');poll('worker-4');
  }
  assert.deepEqual(['A','B','C'].map(owner),heads);
  assert.equal(d.getLatestSeq(),before);
});
