import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { estimate, plan, metrics } from '../src/core/flow.mjs';
import { CodotService } from '../src/core/service.mjs';
import { CodotStore } from '../src/core/store.mjs';

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codot-sched-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = loadOrCreateConfig({
    dataDir: path.join(dir, 'data'),
    port: 0,
    workspaceRoot: workspace,
    projectId: 'art-proj',
  });
  const store = new CodotStore(config.dbPath, config);
  const service = new CodotService(config, store, {
    codexUsageOptions: { sessionsDir: path.join(dir, 'empty-sessions') },
  });
  return { dir, workspace, config, store, service };
}

function scenario(name, check) {
  test(name, async () => {
    const env = makeEnv();
    const {service:s, store:d} = env;
    const create = (task_id, seat='worker-2', extra={}) => s.createTask({
      task_id, objective:'work', assignees:[seat], allowed_paths:[task_id], ...extra,
    }).task;
    const send = (type, payload={}, revision=1) => s.sendMessage({
      task_id:'A', revision, type, from:'worker-2', to:['commander'], payload,
    });
    const review = verdict => s.submitReview('A',{from:d.getTask('A').reviewer_id,verdict});
    try { await check({ ...env, s,d,create,send,review }); }
    finally { d.close(); fs.rmSync(env.dir,{recursive:true,force:true}); }
  });
}

const job=(task_id,seat='auto',extra={})=>({task_id,assignees:[seat],objective:'work',allowed_paths:[task_id],...extra});
const result=(s,task_id,from)=>s.sendMessage({task_id,revision:1,type:'RESULT',from,to:['commander'],
  payload:{artifacts:[task_id+'.png'],evidence:'checked '+task_id}});


scenario('checkpoint survives restart, resume pages do not drop events and terminal decisions rank first',({s,d,create,send,review,config})=>{
  const project_id='art-proj';
  create('A');create('B','worker-3',{depends_on:['A']});
  const {seq}=s.runtime.checkpoint({project_id,goal:'ship',next:'review'});
  send('ACK');send('RESULT');review('PASS');
  const brief=s.runtime.brief({project_id});
  assert.equal(brief.items[0].action,'DECIDE');
  assert.deepEqual(brief.items[0].unlocks,['B']);
  assert.deepEqual(s.insights().critical,['A','B']);
  const reopened=new CodotStore(config.dbPath,config);
  try{
    const r=new CodotService(config,reopened).runtime;
    const a=r.brief({project_id,resume:true,limit:1});
    assert.equal(a.checkpoints[0].goal,'ship');
    assert.equal(a.next_seq,seq+1);assert.equal(a.more,true);
    const b=r.brief({project_id,after_seq:a.next_seq});
    assert.equal(b.events[0].seq,seq+2);
    assert.equal(b.next_seq,d.getLatestSeq());
    assert.equal(b.items,undefined);
    assert.equal(d.getTask('B').status,'QUEUED');
  }finally{reopened.close()}
});
scenario('lost heartbeat never duplicates work, explicit stopped recovery fences late results',({s,d,create,send})=>{
  const seat='worker-2',r=s.runtime;
  assert.equal(create('A',seat,{require_online:true}).status,'QUEUED');
  const a=r.pulse({seat});
  assert.equal(a.job.id,'A');
  assert.throws(()=>r.pulse({seat}),/connected/);
  send('ACK');send('PROGRESS',{evidence:'half'});
  r.clients.get(seat).seen-=50000;
  assert.deepEqual(r.brief().lost,[seat]);
  assert.equal(d.getTask('A').revision,1);
  const req={task_id:'A',revision:1,assignees:['worker-3']};
  assert.throws(()=>r.recover(req),/stopped/);
  r.pulse({seat:'worker-3'});
  const t=r.recover({...req,stopped:true});
  assert.equal(t.revision,2);
  assert.equal(t.status,'ASSIGNED');
  assert.equal(s.ledger.assigned('A',2).resume.evidence,'half');
  assert.throws(()=>send('RESULT'),/revision/);
});
scenario('preparation runs with inputs, precheck starts on first result and build waits for all',({s,d})=>{
  s.createBatch([job('Z','worker-6',{integrates:['A','B']}),job('P','worker-4',{prepare_for:'Z'}),
    job('Q','worker-5',{precheck_of:'A'}),job('A','worker-2'),job('B','worker-3')]);
  assert.equal(d.getTask('P').status,'ASSIGNED');
  assert.equal(d.getTask('Q').status,'QUEUED');
  result(s,'A','worker-2');
  assert.equal(d.getTask('Q').status,'ASSIGNED');
  assert.equal(s.ledger.assigned('Q',1).shared_inputs[0].task_id,'A');
  result(s,'P','worker-4');result(s,'Q','worker-5');
  assert.equal(d.getTask('Z').status,'QUEUED');
  result(s,'B','worker-3');
  assert.equal(d.getTask('Z').status,'ASSIGNED');
  assert.equal(s.ledger.assigned('Z',1).shared_inputs.length,4);
  assert.notEqual(d.getTask('Q').status,'DONE');
});
const tracked={track_inputs:['in.txt'],track_outputs:['out.txt'],cache_key:'v1',allowed_paths:['out.txt']};
scenario('approved cache restores missing bytes, refuses conflicts and still requires independent reviews',({s,d,workspace,create,send,review})=>{
  const file=path.join(workspace,'out.txt');
  fs.writeFileSync(path.join(workspace,'in.txt'),'input');
  create('A','worker-2',tracked);
  fs.writeFileSync(file,'one');send('RESULT');review('PASS');
  fs.writeFileSync(file,'changed');
  assert.throws(()=>s.submitReview('A',{verdict:'PASS'}),/changed/);
  assert.equal(d.getTask('A').status,'PENDING_FINAL');
  fs.writeFileSync(file,'one');
  s.submitReview('A',{verdict:'PASS'});
  create('B','worker-3',tracked);
  const req={task_id:'B',revision:1,seat:'worker-3'};
  assert.throws(()=>s.runtime.reuse(req),/acknowledged/);
  s.sendMessage({task_id:'B',revision:1,type:'ACK',from:'worker-3',to:['commander'],payload:{}});
  fs.writeFileSync(file,'changed');
  assert.throws(()=>s.runtime.reuse(req),/overwrite/);
  fs.unlinkSync(file);s.runtime.reuse(req);
  assert.equal(fs.readFileSync(file,'utf8'),'one');
  const t=d.getTask('B');
  assert.equal(t.status,'PENDING_REVIEW');
  assert.ok(!['worker-2','worker-3'].includes(t.reviewer_id));
  assert.equal(s.ledger.get('B',1).manifest.reused.id,'A');
  assert.throws(()=>s.submitReview('B',{verdict:'PASS'}));
});
scenario('input drift propagates to descendants and blocks submission',({s,workspace,create,send,review})=>{
  const file=path.join(workspace,'in.txt');
  fs.writeFileSync(file,'input');
  create('A','worker-2',tracked);
  fs.writeFileSync(path.join(workspace,'out.txt'),'output');
  send('RESULT');review('PASS');s.submitReview('A',{verdict:'PASS'});
  create('C','worker-3',{depends_on:['A']});
  fs.writeFileSync(file,'different');
  assert.throws(()=>result(s,'C','worker-3'),/changed/);
  assert.equal(s.ledger.audit().filter(x=>x.state==='stale').length,2);
  assert.deepEqual(s.ledger.audit('art-proj','in.txt').map(x=>x.id).sort(),['A','C']);
  assert.equal(s.ledger.audit('art-proj','unknown.txt').length,0);
});
scenario('learning uses comparable difficulty, model, task family and sufficient review history',({s,d,create})=>{
  for(const seat of ['worker-2','worker-3']){
    for(let i=0;i<3;i++){
      const id='trial'+seat+i;
      create(id,seat,{kind:'qa',difficulty:2});
      s.sendMessage({task_id:id,revision:1,type:'ACK',from:seat,to:['commander'],payload:{}});
      result(s,id,seat);
      s.submitReview(id,{from:d.getTask(id).reviewer_id,verdict:'PASS'});
      s.submitReview(id,{verdict:'PASS'});
      const ms=seat==='worker-2'?10000:50000;
      d.db.prepare("UPDATE messages SET timestamp=? WHERE task_id=? AND type='ACK'").run(new Date(Date.parse(d.listMessages({taskId:id,type:'ASSIGN'})[0].timestamp)+1000).toISOString(),id);
      d.db.prepare("UPDATE messages SET timestamp=? WHERE task_id=? AND type='RESULT'").run(new Date(Date.parse(d.listMessages({taskId:id,type:'ASSIGN'})[0].timestamp)+ms).toISOString(),id);
    }
  }
  create('extra','worker-5');
  const p={kind:'qa',difficulty:2};
  const scores=estimate(d,p).scores;
  assert.ok(scores.get('worker-2').score>scores.get('worker-3').score);
  assert.equal(estimate(d,{...p,difficulty:3}).scores.size,0);
  assert.equal(estimate(d,{...p,model:'other'}).scores.size,0);
});


scenario('remote worker may not take tasks lacking permission or wrong reasoning effort',({s,create})=>{
  const seat='worker-2',model='test';
  const a=s.runtime.pulse({seat,model,remote:true,effort:'high'});
  assert.equal(create('A',seat,{model}).status,'QUEUED');
  assert.equal(create('B',seat,{model,effort:'low',allow_remote:true}).status,'QUEUED');
  assert.equal(create('C',seat,{model,effort:'high',allow_remote:true}).status,'ASSIGNED');
  assert.throws(()=>s.runtime.pulse({seat,session:a.session,model,remote:true,effort:'low'}),/effort/);
});
scenario('spool write failures retry without replaying obsolete assignments',({s,d,config,create,send})=>{
  const orig=config.spoolDir;
  const bad=path.join(config.dataDir,'bad-file');
  fs.writeFileSync(bad,'file');
  config.spoolDir=bad;
  create('A');
  assert.ok(s.runtime.brief().spool_errors);
  config.spoolDir=orig;
  send('RESULT');
  s.runtime.retryDeliveries();
  assert.equal(s.runtime.brief().spool_errors,0);
  const inbox=path.join(orig,'inbox','worker-2');
  assert.ok(!fs.existsSync(inbox)||!fs.readdirSync(inbox).some(x=>x.includes('_ASSIGN')));
});
scenario('long polling immediately admits ready-only tasks',async({s,create})=>{
  const seat='worker-2';
  assert.equal(create('A',seat,{require_online:true}).status,'QUEUED');
  assert.equal((await s.standby(seat,0,500)).type,'ASSIGN');
});
scenario('prevent malformed evidence declarations before creating a queue entry',({create,d})=>{
  assert.throws(()=>create('bad','worker-2',{track_outputs:['../bad']}),/relative/);
  assert.equal(d.getTask('bad'),null);
});


scenario('stopped batch input recovery updates queued integration to the exact new revision',({s,d})=>{
  s.createBatch([job('A','worker-2'),job('B','worker-3'),job('Z','worker-6',{integrates:['A','B']})]);
  result(s,'B','worker-3');
  const t=s.runtime.recover({task_id:'A',revision:1,stopped:true,assignees:['worker-4']});
  assert.equal(t.status,'ASSIGNED');
  s.sendMessage({task_id:'A',revision:2,type:'RESULT',from:'worker-4',to:['commander'],payload:{evidence:'done'}});
  assert.equal(d.getTask('Z').status,'ASSIGNED');
  assert.equal(s.ledger.assigned('Z',1).shared_inputs[0].revision,2);
});
scenario('spool readiness does not ACK, standby disconnect expires and subsequent wake resumes',async({s,d,create})=>{
  const seat='worker-2';
  create('A',seat,{require_online:true});
  s.sendMessage({type:'PULSE',from:seat,payload:{}},'spool');
  assert.equal(d.getTask('A').status,'ASSIGNED');
  assert.equal(d.listMessages({type:'ACK'}).length,0);
  assert.equal((await s.standby(seat,0,500)).type,'ASSIGN');
  s.runtime.watches.set(seat,Date.now()-50000);
  s.runtime.clients.get(seat).seen-=50000;
  assert.equal(s.runtime.links().get(seat).state,'LOST');
  s.sendMessage({type:'PULSE',from:seat,payload:{}},'spool');
  assert.equal(s.runtime.links().get(seat).state,'RECOVERING');
  assert.equal(d.getTask('A').revision,1);
});
scenario('critical path orders equally ranked tasks without bypassing priority',({s,d})=>{
  s.createBatch([job('short','worker-2'),job('long','worker-2'),job('tail','worker-3',{depends_on:['long'],estimate_min:15})]);
  assert.equal(d.getTask('long').status,'ASSIGNED');
  assert.equal(d.getTask('short').status,'QUEUED');
  assert.deepEqual(s.insights().critical,['long','tail']);
});


scenario('home loads only decisions, other views and raw payloads are requested separately',({s,create,send})=>{
  const marker='PAYLOAD_ONLY_DO_NOT_RENDER';
  create('A','worker-2',{objective:marker,title:'Short summary'});
  send('RESULT',{evidence:marker.repeat(100)});
  const home=s.getState(null,'home');
  assert.equal(home.flow.items[0].id,'A');
  assert.ok(!JSON.stringify(home).includes(marker));
  for(const key of ['timeline','graph','metrics','evidence'])assert.equal(home.flow[key],undefined);
  assert.equal(s.getState(null,'graph').flow.graph.length,1);
  assert.equal(s.getState(null,'time').flow.timeline[0].id,'A');
  assert.equal(s.getState(null,'performance').flow.metrics.results,1);
  assert.deepEqual(s.getState(null,'proof').flow.evidence,[]);
  assert.equal(s.getState().tasks[0].objective,marker);
});
scenario('tracked output must satisfy the precise write scope',({s,workspace,create,send})=>{
  fs.writeFileSync(path.join(workspace,'in.txt'),'one');
  fs.writeFileSync(path.join(workspace,'out.txt'),'two');
  create('A','worker-2',{...tracked,allowed_paths:['*.json']});
  assert.throws(()=>send('RESULT'),/allowed scope/);
  assert.equal(s.ledger.get('A',1).manifest.outputs,null);
});

scenario('first connection is idempotent, preserves mode and resolves collisions without changing an existing default',({s,d,dir,workspace})=>{
  s.setCodotEnabled(false);
  const a=path.join(dir,'One','示例 项目'),b=path.join(dir,'Two','示例 项目');
  for(const folder of [a,b])fs.mkdirSync(folder,{recursive:true});
  const one=s.connectProject({workspace_root:a});
  assert.equal(one.enabled,false);
  assert.equal(one.project_id,'示例 项目');
  assert.equal(s.connectProject({workspace_root:a}).project_id,one.project_id);
  assert.throws(()=>s.connectProject({workspace_root:b,project_id:one.project_id}),/其他目录/);
  assert.equal(s.connectProject({workspace_root:b}).project_id,'示例 项目-2');
  assert.equal(d.getWorkspace().workspace_root,workspace);
  assert.equal(d.listTasks().length,0);
  assert.throws(()=>s.connectProject({workspace_root:'relative'}));
  assert.equal(s.getState(null,'home').last_connect.project_id,'示例 项目-2');
});

const precheckBatch=(seat='auto')=>[
  job('A',seat),job('B','worker-4'),job('Q','worker-2',{precheck_of:'A'}),
  job('Z','worker-6',{integrates:['A','B']}),
];
scenario('precheck pin reserves an independent author and rejects impossible permanent pins atomically',({s,d})=>{
  assert.throws(()=>s.createBatch(precheckBatch('worker-2')),/pinned/);
  assert.equal(d.listTasks().length,0);
  s.createBatch(precheckBatch());
  const author=d.getTask('A').assignees[0];
  assert.notEqual(author,'worker-2');
  result(s,'A',author);
  assert.equal(d.getTask('Q').status,'ASSIGNED');
  assert.deepEqual(d.getTask('Q').assignees,['worker-2']);
});

scenario('cancelling a source releases waiting precheck and integration but preserves its sibling',({s,d})=>{
  s.createBatch(precheckBatch());
  s.cancelTask('A');
  assert.equal(d.getTask('Q').status,'CANCELLED');
  assert.equal(d.getTask('Z').status,'CANCELLED');
  assert.equal(d.getTask('B').status,'ASSIGNED');
});

scenario('incremental brief skips graph scans and overview does not hydrate task evidence',({s,d,create,send})=>{
  create('A');send('ACK');
  d.listTasks=()=>assert.fail('loaded full tasks');
  assert.ok(s.getState(null,'home').flow);
  d.listTaskSummaries=()=>assert.fail('loaded graph');
  d.listOpenTasks=()=>assert.fail('loaded all open tasks');
  const first=s.runtime.brief({after_seq:0,limit:1});
  assert.equal(first.more,true);
  const last=s.runtime.brief({after_seq:first.next_seq});
  assert.deepEqual(last.events.map(x=>x.type),['ACK']);
  assert.equal(last.more,false);
});

scenario('deep dependency graph computes longest path without recursion or repeated path copies',({d})=>{
  const tasks=Array.from({length:6000},(_,i)=>({task_id:String(i),revision:1,status:'QUEUED'}));
  const put=d.db.prepare('INSERT INTO pool_jobs(task_id,revision,request) VALUES(?,1,?)');
  d.atomic(()=>tasks.forEach(({task_id},i)=>put.run(task_id,JSON.stringify({payload:{
    depends_on:i?[String(i-1)]:[],estimate_min:1,
  }}))));
  const nodes=plan(d,tasks);
  assert.equal(nodes.get('0').cost,tasks.length*60000);
  assert.equal(nodes.get('0').next,'1');
  assert.equal(nodes.get('5999').cost,60000);
});

scenario('compact event stream skips assignment bodies and old browser cancellations cannot kill a retry',async({s,d,create,config})=>{
  const {createCodotServer}=await import('../src/adapters/server.mjs');
  const server=createCodotServer(config,s);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const headers={authorization:'Bearer '+config.token,'content-type':'application/json'};
  const cancel=revision=>fetch(base+'/api/tasks/A/cancel',{method:'POST',headers,body:JSON.stringify({revision})});
  try{
    const stream=await fetch(base+'/api/events?compact=1',{headers,signal:AbortSignal.timeout(6000)});
    assert.equal(stream.status,200);
    const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf='';
    const frame=async()=>{
      while(!buf.includes('\n\n')){
        const {done,value}=await reader.read();
        assert.ok(!done);
        buf+=value;
      }
      const end=buf.indexOf('\n\n');
      const raw=buf.slice(0,end);
      buf=buf.slice(end+2);
      return JSON.parse(raw.split('data: ')[1]);
    };
    assert.equal((await frame()).latest_seq,0);
    create('A','worker-2',{objective:'omit long assignment'});
    const event=await frame();
    assert.equal(event.seq,1);
    assert.equal(event.message.type,'ASSIGN');
    assert.ok(!JSON.stringify(event).includes('omit long assignment'));
    await reader.cancel();
    s.runtime.recover({task_id:'A',revision:1,stopped:true,assignees:['worker-3']});
    assert.equal((await cancel(1)).status,409);
    assert.equal(d.getTask('A').revision,2);
    assert.equal(d.getTask('A').status,'ASSIGNED');
    assert.equal((await cancel(2)).status,200);
    assert.equal(d.getTask('A').status,'CANCELLED');
  }finally{server.closeAllConnections();server.close()}
});

scenario('offline loopback does not leak an unattended queued task or dispatch it on reconnect',({s,d})=>{
  s.runtime.pulse({seat:'worker-2',sleep:true});
  assert.throws(()=>s.runSelfTest(),e=>e.code==='BUSY');
  assert.equal(d.listTasks().length,0);
  assert.equal(d.getLatestSeq(),0);
  s.runtime.pulse({seat:'worker-2'});
  assert.equal(d.getLatestSeq(),0);
  assert.equal(d.db.prepare('SELECT count(*) n FROM pool_jobs').get().n,0);
});

scenario('standby rechecks a same-turn cancel before returning an assignment',async({s,create})=>{
  const wait=s.standby('worker-2',0,500);
  create('A');
  s.cancelTask('A');
  const e=await wait;
  assert.equal(e.type,'CANCEL');
  assert.equal(e.status,'CANCELLED');
});

scenario('standby delivers a closing notice through stale assignments while paused',async({s,create,send,review})=>{
  create('A');
  send('RESULT');
  review('PASS');
  s.submitReview('A',{from:'commander',verdict:'PASS'});
  s.setCodotEnabled(false);
  assert.equal((await s.standby('worker-2',0,500)).type,'TASK_CLOSED');
});

scenario('paused stop can bypass an earlier instruction without consuming it',async({s,create})=>{
  create('A','reviewer-1');
  create('B','worker-2',{reviewer_id:'reviewer-1'});
  create('C','worker-3',{reviewer_id:'reviewer-1'});
  s.setCodotEnabled(false);
  s.cancelTask('B');
  s.cancelTask('C');
  const first=await s.standby('reviewer-1',0,500);
  assert.equal(first.type,'CANCEL');
  assert.equal(first.task_id,'B');
  assert.ok(first.next_seq<first.notification_seq);
  const second=await s.standby('reviewer-1',first.next_seq,500);
  assert.equal(second.task_id,'C');
  assert.equal(second.type,'CANCEL');
  assert.ok((await s.standby('reviewer-1',second.next_seq,500)).paused);
  s.setCodotEnabled(true);
  const resumed=await s.standby('reviewer-1',second.next_seq,500);
  assert.equal(resumed.task_id,'A');
  assert.equal(resumed.type,'ASSIGN');
});

scenario('commander drains only available milestones in sequence and pages without skipping',async({s,d,create})=>{
  for(const [i,seat] of ['worker-2','worker-3','worker-4'].entries())create('ABC'[i],seat);
  const start=d.getLatestSeq();
  const pending=s.standby('commander',start,1000,null,2);
  for(const [i,seat] of ['worker-2','worker-3','worker-4'].entries())result(s,'ABC'[i],seat);
  const a=await pending;
  assert.deepEqual(a.events.map(x=>x.task_id),['A','B']);
  assert.equal(a.next_seq,a.events[1].next_seq);
  assert.equal(a.events[0].reviewer,d.getTask('A').reviewer_id);
  const b=await s.standby('commander',a.next_seq,1000,null,12);
  assert.deepEqual(b.events.map(x=>x.task_id),['C']);
  assert.ok(b.next_seq>a.next_seq);
  await assert.rejects(s.standby('worker-2',0,500,null,2),/commander/);
  await assert.rejects(s.standby('commander',0,500,null,25),/commander/);
  await assert.rejects(s.standby('commander',d.getLatestSeq()+1,500),/cursor/);
  assert.equal(s.waiters.size,0);
});

test('stage percentiles exclude missing and reversed timestamps and retain zero duration',()=>{
  const rows=Array.from({length:10},(_,i)=>({assigned:100,ack:100+i}));
  rows.push({assigned:100},{assigned:100,ack:99});
  const m=metrics(rows,true);
  assert.deepEqual(m.stages.ack,{n:10,p50_ms:5,p90_ms:8});
  assert.deepEqual(m.stages.decision,{n:0,p50_ms:null,p90_ms:null});
  assert.equal(m.ack_ms,5);
});

scenario('review reassignment does not reset the clock for first review',({s,d,create,send,review})=>{
  create('A');
  send('RESULT');
  const a=d.getTask('A');
  s.notify(a,'REVIEW_REQUEST',[a.reviewer_id],{},'replay');
  review('PASS');
  const rows=d.db.prepare("SELECT seq,type FROM messages WHERE type IN ('RESULT','REVIEW_REQUEST','REVIEW') ORDER BY seq").all();
  assert.deepEqual(rows.map(x=>x.type),['RESULT','REVIEW_REQUEST','REVIEW_REQUEST','REVIEW']);
  const start=Date.now();
  rows.forEach((row,i)=>d.db.prepare('UPDATE messages SET timestamp=? WHERE seq=?').run(
    new Date(start+[0,1000,4000,5000][i]).toISOString(),row.seq));
  const m=s.insights().metrics;
  assert.equal(m.notify_ms,1000);
  assert.equal(m.review_ms,4000);
});

scenario('a dashboard stop reaches a waiting commander even when work is paused',async({s,d,create})=>{
  create('A');
  const pending=s.standby('commander',d.getLatestSeq(),500,null,12);
  s.setCodotEnabled(false);
  s.cancelTask('A','Stop','commander','ui',1);
  const {events}=await pending;
  assert.equal(events.length,1);
  assert.equal(events[0].type,'CANCEL');
  assert.equal(events[0].revision,1);
  assert.equal(events[0].status,'CANCELLED');
});
