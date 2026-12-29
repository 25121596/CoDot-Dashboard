import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotService } from '../src/core/service.mjs';
import { CodotStore, pathsOverlap } from '../src/core/store.mjs';

const seats = ['reviewer-1','worker-2','worker-3','worker-4','worker-5','worker-6'];
const job = (task_id,who,extra={}) => ({task_id,objective:'Check '+task_id,
  assignees:Array.isArray(who)?who:[who || 'auto'],allowed_paths:[task_id],...extra});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'codot-plan-'));
  const root = path.join(dir,'project');
  fs.mkdirSync(root);
  const c = loadOrCreateConfig({dataDir:path.join(dir,'data'),projectId:'alpha',workspaceRoot:root});
  let s;
  const reopen = ()=>{
    s?.store.close();
    s = new CodotService(c,new CodotStore(c.dbPath,c),{codexUsageOptions:{sessionsDir:path.join(dir,'empty')}});
    return s;
  };
  t.after(()=>{s.stopBackgroundLoop();s.store.close();fs.rmSync(dir,{recursive:true,force:true})});
  const send = (task_id,from,type,payload={},revision=1) =>
    s.sendMessage({task_id,revision,type,from,to:['commander'],payload});
  return {s:reopen(),reopen,root,dir,send};
}

test('write scopes respect segments, drive boundaries, wildcards and disjoint filenames',()=>{
  const cases = [
    ['D:\\reports\\Sales-*.CSV','d:/reports/sales-dec.csv',true],
    ['D:/reports/*.csv','E:/reports/a.csv',false],
    ['out','out/x.json',true],['out','out2/y',false],
    ['reports/part-?.txt','reports/part-a.txt',true],
    ['reports/part-?.txt','reports/part-ab.txt',false],
    ['reports/sales-*.csv','reports/costs-dec.csv',false],
    ['reports/sales-*.csv','reports/sales-d??.csv',true],
    ['reports/sales-*.csv','reports/sales-*.json',false],
    ['reports/**/*.csv','reports/months/dec.csv',true],
    ['reports/*/data.csv','reports/a/data.csv',true],
    ['reports/*/data.csv','reports/a/other.csv',false],
    ['reports/q.csv','reports/Q.csv',process.platform==='win32'],
  ];
  for (const [a,b,match] of cases) {
    assert.equal(pathsOverlap(a,b),match,a+' vs '+b);
    assert.equal(pathsOverlap(b,a),match,b+' vs '+a);
  }
});

test('the same physical output is excluded across projects in dispatch and conflict views',t=>{
  const {s,root} = fixture(t);
  s.setWorkspace({project_id:'beta',workspace_root:root,make_default:false});
  const filename = 'reports/sales-dec.csv';
  const first = job('A','worker-2',{allowed_paths:['reports/sales-*.csv'],track_outputs:[filename]});
  const second = job('B','worker-3',{project_id:'beta',allowed_paths:[filename],track_outputs:[filename]});
  assert.equal(s.createTask(first).task.status,'ASSIGNED');
  const b = s.createTask(second);
  assert.equal(b.task.status,'QUEUED');
  assert.match(b.queue.reason,/冲突 A/);
  assert.equal(b.conflicts.length,1);
  assert.deepEqual([b.conflicts[0].path_a,b.conflicts[0].path_b],[filename,filename]);
  assert.deepEqual(s.getState('beta').conflicts,b.conflicts);
  assert.equal(s.createTask(job('C','worker-4',{allowed_paths:['reports/costs-dec.csv']})).task.status,'ASSIGNED');
  s.cancelTask('A');
  assert.equal(s.store.getTask('B').status,'ASSIGNED');
  assert.deepEqual(s.getState().conflicts,[]);
});

test('untracked globs, concrete tracked outputs and directory aliases share the same lock rules',t=>{
  const {s,root} = fixture(t);
  fs.mkdirSync(path.join(root,'out'));
  fs.symlinkSync(path.join(root,'out'),path.join(root,'alias'),process.platform==='win32'?'junction':'dir');
  s.createTask(job('A','worker-2',{allowed_paths:['out/part-?.txt']}));
  assert.equal(s.createTask(job('B','worker-3',{allowed_paths:['alias/part-a.txt']})).task.status,'QUEUED');
  assert.equal(s.createTask(job('C','worker-4',{allowed_paths:['out/part-ab.txt']})).task.status,'ASSIGNED');
  const d=s.createTask(job('D','worker-5',{allowed_paths:['separate'],track_outputs:['out/part-x.txt']}));
  assert.equal(d.task.status,'QUEUED');
  assert.equal(d.conflicts.length,1);
  assert.throws(()=>s.createBatch([job('I',null,{allowed_paths:['out/pack*.zip']}),
    job('J',null,{allowed_paths:['alias/pack1.zip'],integrates:['I']})]),/integration output/);
  assert.equal(s.store.getTask('I'),null);
});

for (const aliasFirst of [false,true]) test('a wildcard directory and its nested junction share one writer, alias first = '+aliasFirst,t=>{
  let {s,root,send,reopen}=fixture(t);
  const target=path.join(root,'out','2026','12');
  fs.mkdirSync(target,{recursive:true});
  fs.symlinkSync(target,path.join(root,'out','current'),process.platform==='win32'?'junction':'dir');
  const file='out/current/report.csv';
  const a=job('wildcard','worker-2',{allowed_paths:['out/*/report.csv']});
  const b=job('alias','worker-3',{allowed_paths:[file],track_outputs:[file]});
  const [owner,waiting]=aliasFirst?[b,a]:[a,b];
  assert.equal(s.createTask(owner).task.status,'ASSIGNED');
  send(owner.task_id,owner.assignees[0],'ACK');
  const queued=s.createTask(waiting);
  assert.equal(queued.task.status,'QUEUED');
  assert.equal(queued.conflicts.length,1);
  assert.deepEqual(s.getState().conflicts,queued.conflicts);
  assert.equal(s.createTask(job('other','worker-4',{allowed_paths:['out/current/other.csv']})).task.status,'ASSIGNED');
  s.cancelTask(owner.task_id);
  s=reopen();
  s.dispatchPool();
  assert.equal(s.store.getTask(waiting.task_id).status,'QUEUED');
  assert.equal(s.getState().conflicts.length,1);
  s.confirmStopped({task_id:owner.task_id,revision:1,seat:owner.assignees[0],from:'commander',stopped:true});
  assert.equal(s.store.getTask(waiting.task_id).status,'ASSIGNED');
});

test('a second project root junction keeps the inner declared name in previews and dispatch',t=>{
  const {s,root,dir}=fixture(t);
  const target=path.join(root,'out','year','month');
  const linkedRoot=path.join(dir,'other');
  fs.mkdirSync(target,{recursive:true});
  const kind=process.platform==='win32'?'junction':'dir';
  fs.symlinkSync(target,path.join(root,'out','current'),kind);
  fs.symlinkSync(root,linkedRoot,kind);
  s.setWorkspace({project_id:'beta',workspace_root:linkedRoot,make_default:false});
  s.createTask(job('A','worker-2',{allowed_paths:['out/*/report.csv']}));
  const b=job('B','worker-3',{project_id:'beta',allowed_paths:['out/current/report.csv']});
  assert.equal(s.previewBatch([b]).tasks[0].status,'QUEUED');
  assert.equal(s.store.getTask('B'),null);
  assert.equal(s.createTask(b).task.status,'QUEUED');
  assert.equal(s.getState('beta').conflicts.length,1);
});

test('nested links retain the intermediate directory name when matching another writer',t=>{
  const {s,root}=fixture(t);
  const archive=path.join(root,'archive');
  const target=path.join(archive,'year','month');
  const kind=process.platform==='win32'?'junction':'dir';
  fs.mkdirSync(target,{recursive:true});
  fs.symlinkSync(target,path.join(archive,'current'),kind);
  fs.symlinkSync(archive,path.join(root,'out'),kind);
  const tasks=[job('A','worker-2',{allowed_paths:['archive/*/report.csv']}),
    job('B','worker-3',{allowed_paths:['out/current/report.csv']})];
  for (const batch of [tasks,[...tasks].reverse()]) {
    const preview=s.previewBatch(batch);
    assert.deepEqual(preview.tasks.map(t=>t.status).sort(),['ASSIGNED','QUEUED']);
    assert.equal(preview.conflicts.length,1);
  }
  assert.deepEqual(s.createBatch(tasks).map(t=>t.status).sort(),['ASSIGNED','QUEUED']);
  assert.equal(s.getState().conflicts.length,1);
});

test('a retargeted directory preserves both live and dispatch-time writer locks through restart',t=>{
  let {s,root,send,reopen}=fixture(t);
  const alias=path.join(root,'alias');
  for (const name of ['original','new']) fs.mkdirSync(path.join(root,name));
  const link=name=>fs.symlinkSync(path.join(root,name),alias,process.platform==='win32'?'junction':'dir');
  link('original');
  s.setWorkspace({project_id:'other',workspace_root:path.join(root,'original'),make_default:false});
  s.createTask(job('A','worker-2',{allowed_paths:['alias/part-*.csv'],track_outputs:['alias/part-x.csv']}));
  send('A','worker-2','ACK');
  fs.unlinkSync(alias);
  link('new');
  s=reopen();
  assert.equal(s.createTask(job('B','worker-3',{project_id:'other',allowed_paths:['part-y.csv']})).task.status,'QUEUED');
  assert.equal(s.createTask(job('C','worker-4',{allowed_paths:['new/part-z.csv']})).task.status,'QUEUED');
  s.cancelTask('A');
  s=reopen();
  s.dispatchPool();
  assert.equal(s.getState().conflicts.length,2);
  assert.deepEqual(['B','C'].map(id=>s.store.getTask(id).status),['QUEUED','QUEUED']);
  s.confirmStopped({task_id:'A',revision:1,seat:'worker-2',from:'worker-2',stopped:true});
  assert.deepEqual(['B','C'].map(id=>s.store.getTask(id).status),['ASSIGNED','ASSIGNED']);
});

test('two existing names for a hard-linked file conflict until the first writer retires',t=>{
  const {s,root}=fixture(t);
  fs.writeFileSync(path.join(root,'a.txt'),'initial');
  fs.linkSync(path.join(root,'a.txt'),path.join(root,'b.txt'));
  s.createTask(job('A','worker-2',{track_outputs:['a.txt']}));
  const b=s.createTask(job('B','worker-3',{track_outputs:['b.txt']}));
  assert.equal(b.task.status,'QUEUED');
  assert.equal(b.conflicts.length,1);
  s.cancelTask('A');
  assert.equal(s.store.getTask('B').status,'ASSIGNED');
});

test('glob evidence and locks use the same path case rules as the host',t=>{
  const {s,root,send}=fixture(t);
  fs.mkdirSync(path.join(root,'out'));
  const pattern=process.platform==='win32'?'OUT\\PART-??.TXT':'out/part-??.txt';
  const output='out/part-01.txt';
  s.createTask(job('A','worker-2',{allowed_paths:[pattern],track_outputs:[output]}));
  assert.equal(s.createTask(job('B','worker-3',{allowed_paths:[output]})).task.status,'QUEUED');
  fs.writeFileSync(path.join(root,output),'ready');
  assert.equal(send('A','worker-2','RESULT').task.status,'PENDING_REVIEW');
});

test('a waiting online-only assignment survives a missing root but will not run in its replacement',t=>{
  const {s,root}=fixture(t);
  assert.equal(s.createTask(job('A','worker-2',{require_online:true})).task.status,'QUEUED');
  const moved=root+'-moved';
  fs.renameSync(root,moved);
  const pulse=s.runtime.pulse({seat:'worker-2'});
  assert.equal(pulse.job,undefined);
  assert.match(s.pool.snapshot().queue[0].reason,/项目目录不可用/);
  fs.mkdirSync(root);
  s.dispatchPool();
  assert.equal(s.store.getTask('A').status,'QUEUED');
  assert.equal(s.store.listMessages({type:'ASSIGN'}).length,0);
  fs.rmdirSync(root);
  fs.renameSync(moved,root);
  s.dispatchPool();
  assert.equal(s.store.getTask('A').status,'ASSIGNED');
});

test('a registered directory alias cannot redirect queued work to a different project',t=>{
  const {s,root,dir}=fixture(t);
  const alias=path.join(dir,'alias');
  const link=target=>fs.symlinkSync(target,alias,process.platform==='win32'?'junction':'dir');
  link(root);
  s.setWorkspace({project_id:'beta',workspace_root:alias,make_default:false});
  s.createTask(job('alias','worker-2',{project_id:'beta',require_online:true}));
  fs.unlinkSync(alias);
  link(s.config.dataDir);
  assert.equal(s.runtime.pulse({seat:'worker-2'}).job,undefined);
  assert.match(s.pool.snapshot().queue[0].reason,/目录.*替换/);
  fs.unlinkSync(alias);
  link(root);
  s.dispatchPool();
  assert.equal(s.store.getTask('alias').status,'ASSIGNED');
});

test('retargeting an active alias does not release the original output before a stop receipt',t=>{
  const {s,root,dir,send}=fixture(t);
  const alias=path.join(dir,'alias');
  const link=target=>fs.symlinkSync(target,alias,process.platform==='win32'?'junction':'dir');
  link(root);
  s.setWorkspace({project_id:'beta',workspace_root:alias,make_default:false});
  const requested=job('alias','worker-2',{project_id:'beta',allowed_paths:['file.txt']});
  const plan=s.previewBatch([requested]).tasks[0];
  assert.equal(plan.resolved_workspace_root,fs.realpathSync.native(root));
  s.createTask(requested);
  send('alias','worker-2','ACK');
  fs.unlinkSync(alias);
  link(s.config.dataDir);
  assert.equal(s.createTask(job('B','worker-3',{allowed_paths:['file.txt']})).task.status,'QUEUED');
  s.cancelTask('alias');
  assert.equal(s.store.getTask('B').status,'QUEUED');
  s.confirmStopped({task_id:'alias',revision:1,seat:'worker-2',from:'commander',stopped:true});
  assert.equal(s.store.getTask('B').status,'ASSIGNED');
  assert.throws(()=>s.createTask(requested),e=>e.code==='WORKSPACE_CHANGED');
});

test('cancel retains writer, named lock and output through restart and timeout, without delaying unrelated jobs',async t=>{
  const f=fixture(t);
  let s=f.s;
  s.setWorkspace({project_id:'beta',workspace_root:f.root,make_default:false});
  s.createTask(job('A','worker-2',{allowed_paths:['build'],track_outputs:['build/file'],resource_locks:['GPU']}));
  f.send('A','worker-2','ACK');
  s.createBatch([
    job('B','worker-3',{project_id:'beta',allowed_paths:['build/file']}),
    job('C','worker-4',{project_id:'beta',resource_locks:['gpu']}),
    job('D','worker-2',{project_id:'beta'}),
  ]);
  const stop=s.stopAll('stop','ui','alpha');
  assert.deepEqual(stop.cancelled,['A']);
  assert.deepEqual(stop.pending_stops.map(h=>h.seat),['worker-2']);
  assert.deepEqual(s.store.listMessages({type:'CANCEL'})[0].payload.stop_required,['worker-2']);
  s=f.reopen();
  s.reportAgentActivity({agent_id:'worker-2',scope:'IDLE'});
  assert.equal(s.store.selectReviewerPool({maxReviewers:6}).some(a=>a.id==='worker-2'),false);
  assert.equal(s.createTask(job('E','worker-5')).task.status,'ASSIGNED');
  assert.equal(s.getState('alpha').pending_stops.length,1);
  assert.equal(s.getState('beta').pending_stops.length,0);
  assert.ok(s.getState('beta').conflicts.some(c=>[c.task_a,c.task_b].includes('A')));
  assert.throws(()=>s.setWorkspace({project_id:'alpha',workspace_root:f.dir}),/Finish/);
  assert.throws(()=>s.createTask(job('A','worker-6')),e=>e.code==='STOP_PENDING');
  const before=s.store.getLatestSeq();
  s.checkReceipts(Date.now()+181000);
  s.checkReceipts(Date.now()+500000);
  assert.equal(s.store.listMessages({type:'STOP_TIMEOUT'}).length,1);
  assert.equal((await s.standby('commander',before,500)).type,'STOP_TIMEOUT');
  f.send('A','worker-2','RESULT',{evidence:'too late'});
  s.dispatchPool();
  for (const id of ['B','C','D']) assert.equal(s.store.getTask(id).status,'QUEUED');
  const confirmation={task_id:'A',revision:1,seat:'worker-2',stopped:true,from:'commander'};
  for(const bad of [{revision:2},{from:'worker-3'},{seat:'worker-3'},{stopped:false},{project_id:'beta'}])
    assert.throws(()=>s.confirmStopped({...confirmation,...bad}));
  assert.throws(()=>s.confirmStopped(confirmation,'spool'),e=>e.code==='STOP_NOT_AUTHORIZED');
  assert.equal(s.pendingStops().length,1);
  const receipt=s.confirmStopped(confirmation);
  assert.equal(receipt.duplicate,false);
  assert.deepEqual(receipt.pending_stops,[]);
  assert.equal(receipt.message.type,'STOPPED');
  const seq=s.store.getLatestSeq();
  assert.equal(s.confirmStopped({...confirmation,from:'worker-2'}).duplicate,true);
  assert.equal(s.store.getLatestSeq(),seq);
  for(const id of ['B','C','D']){
    assert.equal(s.store.getTask(id).status,'ASSIGNED');
    assert.equal(s.store.listMessages({taskId:id,type:'ASSIGN'}).length,1);
  }
});

test('stop receipts bind to the original revision and all acknowledged writers, including while OFF',async t=>{
  const {s,send}=fixture(t);
  const team=['worker-2','worker-3','worker-4'];
  s.createTask(job('team',team,{resource_locks:['test']}));
  send('team',team[0],'ACK');
  send('team',team[1],'PROGRESS',{evidence:'working'});
  s.createTask(job('next','worker-5',{resource_locks:['TEST']}));
  s.setCodotEnabled(false);
  const cancelled=s.cancelTask('team');
  assert.deepEqual(cancelled.message.payload.stop_required,team.slice(0,2));
  assert.deepEqual(s.runtime.pulse({seat:team[0]}).pending_stops,[{task_id:'team',seat:team[0],project_id:'alpha',revision:1}]);
  const raw={task_id:'team',from:team[0],to:['commander'],type:'STOPPED',payload:{stopped:true}};
  assert.throws(()=>s.sendMessage(raw,'spool'),e=>e.code==='INVALID_STOP');
  assert.throws(()=>s.sendMessage({...raw,revision:1,payload:{stopped:true,seat:team[1]}},'spool'));
  const first=s.sendMessage({...raw,revision:1},'spool');
  assert.deepEqual(first.pending_stops.map(h=>h.seat),[team[1]]);
  assert.equal((await s.standby('commander',cancelled.message.seq,500)).type,'STOPPED');
  s.setCodotEnabled(true);
  assert.equal(s.store.getTask('next').status,'QUEUED');
  s.setCodotEnabled(false);
  const confirm={task_id:'team',revision:1,seat:team[1],stopped:true,from:'commander'};
  s.confirmStopped(confirm);
  assert.equal(s.store.getTask('next').status,'QUEUED');
  s.setCodotEnabled(true);
  assert.equal(s.store.getTask('next').status,'ASSIGNED');
  s.createTask(job('team',team[1]));
  send('team',team[1],'ACK',{},2);
  s.cancelTask('team');
  assert.throws(()=>s.confirmStopped(confirm),e=>e.code==='STALE_REVISION');
  assert.equal(s.pendingStops()[0].revision,2);
});

test('a commander can separately confirm each affected seat, and a repeated message cannot release another seat',t=>{
  const {s,send}=fixture(t);
  const team=['worker-2','worker-3'];
  s.createTask(job('same',team));
  for (const from of team) send('same',from,'ACK');
  s.cancelTask('same');
  const confirm={task_id:'same',revision:1,stopped:true,from:'commander',message_id:'once'};
  s.confirmStopped({...confirm,seat:team[0]});
  assert.throws(()=>s.confirmStopped({...confirm,seat:team[1]}));
  assert.equal(s.pendingStops().length,1);
  s.confirmStopped({...confirm,seat:team[1],message_id:'again'});
  assert.equal(s.pendingStops().length,0);
  assert.equal(s.store.listMessages({type:'STOPPED'}).length,2);
});

test('an unacknowledged assignment can be retired without waiting for an unavailable client',t=>{
  const {s}=fixture(t);
  s.createTask(job('A','worker-2',{resource_locks:['gpu']}));
  s.createTask(job('B','worker-3',{resource_locks:['gpu']}));
  s.cancelTask('A');
  assert.deepEqual(s.pendingStops(),[]);
  assert.equal(s.store.getTask('B').status,'ASSIGNED');
});

test('each team member delivers once, and only complete delivery snapshots tracked evidence and starts independent review',t=>{
  const {s,send,root}=fixture(t);
  const team=['worker-2','worker-3'];
  const a=s.createTask(job('team',team,{allowed_paths:['final.txt'],track_outputs:['final.txt']}));
  assert.equal(a.message.payload.delivery_mode,'all_assignees');
  s.createTask(job('next','worker-3'));
  for(const seat of team) send('team',seat,'ACK');
  const partial=send('team',team[0],'RESULT',{artifacts:['left'],evidence:'compile',risks:'offline',model_usage:{total_tokens:7}});
  assert.equal(partial.task.status,'RUNNING');
  assert.equal(s.store.listMessages({type:'REVIEW_REQUEST'}).length,0);
  assert.equal(s.store.getTask('next').status,'QUEUED');
  assert.equal(s.store.listAgents().find(a=>a.id===team[0]).status,'WAITING_TEAM');
  assert.equal(s.runtime.pulse({seat:team[0]}).job,undefined);
  assert.equal(send('team',team[0],'RESULT',{evidence:'repeat'}).duplicate,true);
  assert.throws(()=>send('team',team[0],'BLOCKED'),e=>e.code==='DELIVERY_COMPLETE');
  assert.throws(()=>send('team',team[1],'RESULT',{evidence:'before file'}));
  assert.equal(s.store.listMessages({type:'RESULT'}).length,1);
  fs.writeFileSync(path.join(root,'final.txt'),'merged');
  const complete=send('team',team[1],'RESULT',{artifacts:['right'],evidence:'test'});
  assert.equal(complete.task.status,'PENDING_REVIEW');
  assert.deepEqual(complete.task.artifacts,['left','right']);
  assert.match(complete.task.evidence,/worker-2.*compile\nworker-3.*test/);
  assert.match(complete.task.risks,/worker-2.*offline/);
  assert.equal(s.store.resultPayload(complete.task).contributions[0].model_usage.total_tokens,7);
  assert.ok(!team.includes(complete.task.reviewer_id));
  assert.equal(s.store.getTask('next').status,'ASSIGNED');
  assert.equal(s.store.listMessages({type:'REVIEW_REQUEST'}).length,1);
  assert.equal(s.ledger.get('team',1).manifest.outputs[0].name,'final.txt');
  s.submitReview('team',{from:complete.task.reviewer_id,verdict:'PASS'});
  const final=s.submitReview('team',{verdict:'PASS'}).task;
  assert.equal(final.status,'DONE');
  assert.equal(s.store.resultPayload(final).contributions.length,2);
});

test('blocked teammate requests a stop from outstanding writers before rework',async t=>{
  const {s,send}=fixture(t);
  s.createTask(job('A',['worker-2','worker-3','worker-4','worker-5']));
  send('A','worker-2','ACK');
  send('A','worker-3','ACK');
  send('A','worker-4','ACK');
  const before=s.store.getLatestSeq();
  send('A','worker-2','BLOCKED',{risks:'missing header'});
  assert.deepEqual(s.pendingStops().map(h=>h.seat),['worker-3','worker-4']);
  for (const seat of ['worker-3','worker-4']) assert.equal((await s.standby(seat,before,500)).type,'STOP_REQUEST');
  assert.throws(()=>s.submitReview('A',{verdict:'REWORK'}),/停写/);
  for (const seat of ['worker-3','worker-4']) s.confirmStopped({task_id:'A',revision:1,seat,from:seat,stopped:true});
  assert.equal(s.submitReview('A',{verdict:'REWORK'}).task.revision,2);
});

test('a team stop only holds unfinished contributors, and a team poll explains the delivery policy',async t=>{
  const {s,send}=fixture(t);
  const team=['worker-2','worker-3'];
  s.createTask(job('A',team));
  const notice=await s.standby(team[0],0,500);
  assert.equal(notice.delivery_mode,'all_assignees');
  assert.deepEqual(notice.assignees,team);
  for(const seat of team) send('A',seat,'ACK');
  send('A',team[0],'RESULT',{evidence:'done'});
  assert.deepEqual(s.cancelTask('A').message.payload.stop_required,[team[1]]);
  assert.equal(s.createTask(job('B',team[0])).task.status,'ASSIGNED');
  assert.equal(s.createTask(job('C',team[1])).task.status,'QUEUED');
});

test('one task cannot consume its last independent reviewer, but five inputs plus one build still complete',t=>{
  const {s,send}=fixture(t);
  assert.throws(()=>s.createTask(job('all',seats)),e=>e.code==='NO_INDEPENDENT_REVIEWER' && /拆单/.test(e.message));
  assert.throws(()=>s.previewBatch([job('all',seats)]),/首验/);
  assert.throws(()=>s.createBatch([job('one'),job('all',seats)]),/首验/);
  assert.equal(s.store.getLatestSeq(),0);
  assert.deepEqual(s.store.listTasks(),[]);
  const inputs=seats.slice(0,5).map((seat,i)=>job('input'+i,seat));
  const build=job('build',seats[5],{integrates:inputs.map(j=>j.task_id)});
  const tasks=[...inputs,build];
  const preview=s.previewBatch(tasks);
  for (const row of preview.tasks) {
    assert.equal(row.review_candidates.length,5);
    assert.ok(!row.review_candidates.includes(row.pinned[0]));
  }
  s.createBatch(tasks);
  for (const item of tasks) send(item.task_id,item.assignees[0],'RESULT',{evidence:'checked'});
  for (let i=0;i<tasks.length;i++) {
    const head=s.store.listTasks().find(x=>s.store.isReviewHead(x));
    assert.ok(head && !head.assignees.includes(head.reviewer_id));
    s.submitReview(head.task_id,{from:head.reviewer_id,verdict:'PASS'});
    s.submitReview(head.task_id,{verdict:'PASS'});
  }
  assert.equal(s.store.listTasks().filter(x=>x.status==='DONE').length,6);
});

test('review eligibility includes authors on earlier revisions and constrains automatic repinning',t=>{
  const {s}=fixture(t);
  for (const seat of seats.slice(0,5)) {
    s.createTask(job('repeat',seat));
    s.cancelTask('repeat');
  }
  assert.throws(()=>s.createTask(job('repeat',seats[5])),/独立首验/);
  const next=s.createTask(job('repeat','auto'));
  assert.equal(next.task.status,'ASSIGNED');
  assert.notEqual(next.task.assignees[0],seats[5]);
});

test('a remote seat marked native does not strand independent reviews for an integration',t=>{
  const {s,send}=fixture(t);
  s.runtime.pulse({seat:seats[5],model:'native',remote:true});
  const inputs=seats.slice(0,4).map((seat,i)=>job('i'+i,seat));
  const tasks=[...inputs,job('build',seats[4],{integrates:inputs.map(x=>x.task_id)})];
  const preview=s.previewBatch(tasks);
  for (const plan of preview.tasks) {
    assert.ok(plan.review_candidates.length);
    assert.ok(!plan.review_candidates.includes(seats[5]));
  }
  s.createBatch(tasks);
  tasks.forEach((task,i)=>send(task.task_id,seats[i],'RESULT',{evidence:'ready'}));
  for (let i=0;i<tasks.length;i++) {
    const head=s.store.listTasks().find(x=>s.store.isReviewHead(x));
    assert.ok(head && !head.assignees.includes(head.reviewer_id));
    assert.notEqual(head.reviewer_id,seats[5]);
    s.submitReview(head.task_id,{from:head.reviewer_id,verdict:'PASS'});
    s.submitReview(head.task_id,{verdict:'PASS'});
  }
});

test('a dedicated runner cannot be treated as the only independent review candidate',t=>{
  const {s}=fixture(t);
  s.runtime.pulse({seat:'worker-6',model:'dedicated'});
  const plan=s.previewBatch([job('five',seats.slice(0,5))]).tasks[0];
  assert.equal(plan.status,'QUEUED');
  assert.match(plan.reason,/独立首验/);
  assert.deepEqual(plan.review_candidates,[]);
});

test('preview uses actual scheduling without events, spool files, tasks, receipts or ledger mutations',t=>{
  const {s,root}=fixture(t);
  fs.writeFileSync(path.join(root,'in.txt'),'data');
  s.runtime.pulse({seat:'reviewer-1'});
  const tasks=[
    job('A','worker-2',{track_inputs:['in.txt'],track_outputs:['x'],allowed_paths:['x'],resource_locks:['GPU'],acceptance:['verify']}),
    job('B','worker-3',{allowed_paths:['x']}),
    job('C','worker-4',{resource_locks:['gpu']}),
  ];
  const files=()=>fs.readdirSync(s.config.spoolDir,{recursive:true});
  const priorFiles=files();
  const events=[];
  s.on('event',e=>events.push(e));
  const preview=s.previewBatch(tasks);
  const [a,b,c]=preview.tasks;
  assert.equal(a.project_id,'alpha');
  assert.equal(a.workspace_root,root);
  assert.deepEqual(a.track_outputs,['x']);
  assert.deepEqual(a.acceptance,['verify']);
  assert.deepEqual(a.assignees,['worker-2']);
  assert.deepEqual(a.online_review_candidates,['reviewer-1']);
  assert.ok(!a.review_candidates.includes('worker-2'));
  assert.equal(preview.conflicts.length,1);
  assert.match(b.reason,/冲突 A/);
  assert.deepEqual(c.resource_conflicts,['A']);
  assert.match(c.reason,/资源锁 gpu/);
  assert.deepEqual(s.store.listTasks(),[]);
  assert.deepEqual(s.ledger.list(),[]);
  assert.equal(s.store.getLatestSeq(),0);
  assert.equal(s.store.db.prepare('SELECT count(*) n FROM pool_jobs').get().n,0);
  assert.deepEqual(files(),priorFiles);
  assert.deepEqual(events,[]);
  s.setCodotEnabled(false);
  const paused=s.previewBatch(tasks);
  assert.equal(paused.enabled,false);
  assert.ok(paused.tasks.every(x=>x.status==='QUEUED' && /暂停/.test(x.reason)));
  assert.equal(s.store.isCodotEnabled(),false);
  assert.deepEqual(s.store.listTasks(),[]);
  assert.throws(()=>s.createBatch(tasks),e=>e.code==='CODOT_DISABLED');
  s.setCodotEnabled(true);
  assert.deepEqual(s.createBatch(tasks).map(x=>x.status),preview.tasks.map(x=>x.status));
  assert.equal(s.store.listMessages({type:'ASSIGN'})[0].seq,1);
});

test('a cancelled ordinary dependency takes priority over waiting and is reevaluated on rebuild',t=>{
  const {s,send}=fixture(t);
  s.createBatch([job('A','worker-2'),job('B','worker-3'),job('C','worker-4',{depends_on:['A','B']})]);
  s.cancelTask('B');
  const reason=()=>s.pool.snapshot().queue.find(x=>x.task_id==='C').reason;
  assert.match(reason(),/上游已取消 alpha\/B r1.*重建.*alpha\/C r1.*替换.*取消下游/);
  assert.equal(s.store.getTask('C').status,'QUEUED');
  s.createTask(job('B','worker-3'));
  assert.match(reason(),/等待依赖 A/);
  for(const [id,from,rev] of [['A','worker-2',1],['B','worker-3',2]]) {
    send(id,from,'RESULT',{},rev);
    s.submitReview(id,{from:s.store.getTask(id).reviewer_id,verdict:'PASS'});
    s.submitReview(id,{verdict:'PASS'});
  }
  assert.equal(s.store.getTask('C').status,'ASSIGNED');
});

test('extended globs without wildcards conflict, paused standby keeps stop notices, and validation throws CodotError',async t=>{
  const {s,send}=fixture(t);
  const {pathsOverlap}=await import('../src/core/writes.mjs');
  assert.equal(pathsOverlap('src/{a,b}.mjs','src/a.mjs'),true);
  assert.equal(pathsOverlap('out/frame-[12].png','out/frame-1.png'),true);
  assert.equal(pathsOverlap('src/{a,b}.mjs','src/c.mjs'),true);
  assert.throws(()=>s.createTask(job('bad-dep','worker-2',{dependency_mode:'bogus'})),e=>e.code==='INVALID_DEPENDENCY_MODE' && e.status===400);
  s.createTask(job('pause-stop','worker-2',{allowed_paths:['p']}));
  send('pause-stop','worker-2','ACK');
  s.cancelTask('pause-stop');
  s.confirmStopped({task_id:'pause-stop',revision:1,seat:'worker-2',from:'worker-2',stopped:true});
  s.createTask(job('pause-open','worker-3',{allowed_paths:['q']}));
  send('pause-open','worker-3','RESULT');
  s.setCodotEnabled(false);
  const res=await s.standby('commander',0,50,undefined,10);
  assert.equal(res.paused,true);
  assert.equal(res.matched,true);
  assert.ok(res.events.some(e=>e.type==='STOPPED'));
});
