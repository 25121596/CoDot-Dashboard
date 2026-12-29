import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { promisify } from 'node:util';
import { createCodotServer } from '../src/adapters/server.mjs';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { classifyBlockKind, matchTagsScore } from '../src/core/scheduler.mjs';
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

test('bilingual ZH/EN skill matching routes Chinese titles to best-fit seats', () => {
  const env = makeEnv();
  try {
    assert.equal(matchTagsScore(['backend', 'database', 'graphics', 'lighting'], '写实光照和大气'), 1);
    assert.equal(matchTagsScore(['backend', 'database', 'graphics', 'lighting'], '写实光照和渲染'), 2);
    assert.ok(matchTagsScore(['integration', 'build', 'performance', 'debug'], '集成与实机短测') >= 2);

    const light = env.service.createTask({
      task_id: 'ART-Light',
      title: '写实光照和大气',
      objective: '调整机场与盐港光照氛围和阴影',
      assignees: ['auto'],
      allowed_paths: ['CoDot/ArtPass/Light'],
    });
    assert.deepEqual(light.task.assignees, ['worker-3']);

    const hy = env.service.createTask({
      task_id: 'ART-HY',
      title: '集成与实机短测',
      objective: '合入构建并完成实机打包出图',
      assignees: ['auto'],
      allowed_paths: ['CoDot/ArtPass/HY'],
    });
    assert.deepEqual(hy.task.assignees, ['worker-6']);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('preferred_seat falls back when busy and pin_timeout_min releases stale hard-pins', () => {
  const env = makeEnv();
  try {
    // Keep worker-5 busy with ART-Facade
    env.service.createTask({
      task_id: 'ART-Facade',
      title: '建筑立面制作',
      objective: 'Continue facade work',
      assignees: ['worker-5'],
      allowed_paths: ['CoDot/ArtPass/Facade'],
    });

    // Soft affinity prefers worker-5, falls back immediately to lighting specialist worker-3
    const soft = env.service.createTask({
      task_id: 'ART-Light',
      title: '写实光照和大气',
      objective: 'Lighting adjustment',
      assignees: ['auto'],
      preferred_seat: 'worker-5',
      allowed_paths: ['CoDot/ArtPass/Light'],
    });
    assert.equal(soft.task.status, 'ASSIGNED');
    assert.deepEqual(soft.task.assignees, ['worker-3']);

    // Hard pin with timeout stays queued initially, then falls back once timed out
    const timed = env.service.createTask({
      task_id: 'ART-Timed',
      title: '集成与实机短测',
      objective: 'Integration capture',
      assignees: ['worker-5'],
      pin_timeout_min: 10,
      allowed_paths: ['CoDot/ArtPass/HY'],
    });
    assert.equal(timed.task.status, 'QUEUED');

    // Backdate queued_at by 15 minutes
    env.store.db.prepare('UPDATE pool_jobs SET queued_at = ? WHERE task_id = ?').run(Date.now() - 15 * 60 * 1000, 'ART-Timed');
    env.service.dispatchPool();
    const after = env.store.getTask('ART-Timed');
    assert.equal(after.status, 'ASSIGNED');
    assert.deepEqual(after.assignees, ['worker-6']);
    const job = env.service.getState().pool.jobs.find((j) => j.task_id === 'ART-Timed');
    assert.ok(job.reason.includes('超时10m改派'));
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('resource_locks serialize build jobs without locking all source paths', () => {
  const env = makeEnv();
  try {
    const a = env.service.createTask({
      task_id: 'BUILD-1',
      title: '构建A',
      objective: 'Build pack A',
      assignees: ['auto'],
      allowed_paths: ['CoDot/ArtPass/HY'],
      resource_locks: ['ue-build'],
    });
    assert.equal(a.task.status, 'ASSIGNED');

    // Different allowed_paths, same resource_lock -> waits on lock
    const b = env.service.createTask({
      task_id: 'BUILD-2',
      title: '构建B',
      objective: 'Build pack B',
      assignees: ['auto'],
      allowed_paths: ['CoDot/ArtPass/Motor'],
      resource_locks: ['ue-build'],
    });
    assert.equal(b.task.status, 'QUEUED');
    assert.ok(b.queue.reason.includes('等待资源锁 ue-build'));

    // Unrelated asset task runs in parallel with zero path conflict
    const c = env.service.createTask({
      task_id: 'ART-Light',
      title: '写实光照和大气',
      objective: 'Independent lighting pass',
      assignees: ['auto'],
      allowed_paths: ['CoDot/ArtPass/Light'],
    });
    assert.equal(c.task.status, 'ASSIGNED');
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('classifyBlockKind separates AWAITING_EVIDENCE from ERROR and boosts unblocking tasks', () => {
  const env = makeEnv();
  try {
    const evTask = {
      status: 'BLOCKED',
      risks: '目前没有R7原生图，需由集成席出图后再判。',
      last_review_notes: '',
    };
    const errTask = {
      status: 'BLOCKED',
      risks: 'Compilation failed with missing header.',
      last_review_notes: '',
    };
    assert.equal(classifyBlockKind(evTask), 'AWAITING_EVIDENCE');
    assert.equal(classifyBlockKind(errTask), 'ERROR');

    // Create two AWAITING_EVIDENCE blocked tasks on distinct seats
    const evDefs = [['ART-Surface', 'worker-4'], ['ART-Verge', 'worker-3']];
    for (const [id, seat] of evDefs) {
      env.service.createTask({ task_id: id, title: id, objective: 'art', assignees: [seat], allowed_paths: [`CoDot/${id}`] });
      env.service.sendMessage({
        task_id: id,
        revision: 1,
        type: 'BLOCKED',
        from: seat,
        to: ['commander'],
        payload: { risks: '无R7原生图，缺实证待集成出图。' },
      });
    }

    const snap = env.service.getState();
    assert.equal(snap.pool.awaiting_evidence.length, 2);
    assert.equal(snap.pool.error_blocked.length, 0);

    // Hold worker slots with pinned non-unblocker vs unblocker supporting both blocked tasks
    const allWorkers = ['reviewer-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5', 'worker-6'];
    allWorkers.forEach((w, i) => {
      env.service.createTask({
        task_id: `HOLD-${i}`,
        title: `Hold ${i}`,
        objective: 'busy',
        assignees: [w],
        allowed_paths: [`hold/${i}`],
      });
    });

    env.service.createTask({
      task_id: 'LOW-PRIO',
      title: '普通文档',
      objective: 'docs',
      assignees: ['auto'],
      priority: 10,
      allowed_paths: ['docs/low'],
    });
    env.service.createTask({
      task_id: 'UNBLOCK-HY',
      title: '集成与实机短测',
      objective: 'capture screenshots',
      assignees: ['auto'],
      priority: 0,
      supports: ['ART-Surface', 'ART-Verge'],
      resource_locks: ['ue-build'],
      allowed_paths: ['CoDot/HY'],
    });

    // Release one worker -> UNBLOCK-HY must win ahead of LOW-PRIO due to supports (+40) + evidence (+15)
    env.service.cancelTask('HOLD-5', 'free slot');
    assert.equal(env.store.getTask('UNBLOCK-HY').status, 'ASSIGNED');
    assert.equal(env.store.getTask('LOW-PRIO').status, 'QUEUED');
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('recent_assignments excludes cancelled tasks for fairer auto-scheduling', () => {
  const env = makeEnv();
  try {
    // Give worker-2 three cancelled assignments
    for (let i = 1; i <= 3; i++) {
      env.service.createTask({
        task_id: `CXL-${i}`,
        title: `Canceled ${i}`,
        objective: 'x',
        assignees: ['worker-2'],
        allowed_paths: [`cxl/${i}`],
      });
      env.service.cancelTask(`CXL-${i}`, 'cancelled');
    }
    // Give worker-3 one active/done assignment
    env.service.createTask({
      task_id: 'DONE-1',
      title: 'Done task',
      objective: 'y',
      assignees: ['worker-3'],
      allowed_paths: ['done/1'],
    });
    env.service.sendMessage({
      task_id: 'DONE-1',
      revision: 1,
      type: 'RESULT',
      from: 'worker-3',
      to: ['reviewer-1'],
      payload: { evidence: 'ok' },
    });
    const revId = env.store.getTask('DONE-1').reviewer_id;
    env.service.submitReview('DONE-1', { from: revId, verdict: 'PASS', notes: 'first-round ok' });
    env.service.submitReview('DONE-1', { from: 'commander', verdict: 'PASS', notes: 'done' });

    const seats = env.service.getState().pool.seats;
    const w2 = seats.find((s) => s.id === 'worker-2');
    const w3 = seats.find((s) => s.id === 'worker-3');
    assert.equal(w2.assignments, 3);
    assert.equal(w2.recent_assignments, 0);
    assert.equal(w3.recent_assignments, 1);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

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

scenario('rework waits for its busy author, then completes a fresh review cycle',async ({s,d,create,send,review})=>{
  create('A'); send('RESULT'); review('REWORK'); create('B');
  const start = d.getLatestSeq();
  const r = s.submitReview('A',{verdict:'REWORK',notes:'repair'});
  assert.equal(r.task.status,'QUEUED');
  assert.equal(r.task.revision,2);
  assert.equal(d.listMessages({type:'ASSIGN',taskId:'A'}).length,1);
  assert.equal(d.listAgents().find(a=>a.id==='worker-2').current_task_id,'B');
  assert.throws(()=>send('RESULT'),/revision/);
  s.cancelTask('B');
  const wake = await s.standby('worker-2',start,600);
  assert.equal(d.getTask('A').status,'ASSIGNED');
  assert.equal(d.getTask('A').supersedes,1);
  assert.match(d.getTask('A').objective,/repair/);
  assert.equal((await s.standby('worker-2',wake.type==='CANCEL'?wake.next_seq:start,600)).revision,2);
  send('RESULT',{},2); review('PASS');
  assert.equal(s.submitReview('A',{verdict:'PASS'}).task.status,'DONE');
});

for (const resource of ['path','gpu']) scenario('blocked rework reacquires '+resource,({s,d,create,send})=>{
  const constraints = resource==='path'?{allowed_paths:['shared']}:{resource_locks:['GPU']};
  create('A','worker-2',constraints); send('BLOCKED');
  create('B','worker-3',constraints);
  assert.throws(()=>send('RESULT'),/scheduled revision/);
  s.submitReview('A',{verdict:'REWORK'});
  assert.equal(d.getTask('A').status,'QUEUED');
  assert.match(s.getState().pool.queue[0].reason,/B/);
  s.cancelTask('B');
  assert.equal(d.getTask('A').status,'ASSIGNED');
});

scenario('only an independently reviewed result permits approval including escalation',({s,d,create,send,review})=>{
  create('A'); send('BLOCKED');
  for (const verdict of ['PASS','pass',undefined]) assert.throws(()=>s.sendMessage({
    task_id:'A',type:'REVIEW',from:'commander',to:['relay'],payload:{verdict},
  }),/review|verdict/);
  assert.equal(d.getTask('A').status,'BLOCKED');
  s.submitReview('A',{verdict:'REWORK'}); send('RESULT',{},2);
  assert.throws(()=>s.submitReview('A',{verdict:'PASS'}),/Independent/);
  review('ESCALATE');
  assert.equal(s.submitReview('A',{verdict:'PASS'}).task.status,'DONE');
});

scenario('pin expiry retains team size and requires enough qualified seats',({s,d,create})=>{
  create('A');
  for(const id of ['reviewer-1','worker-4','worker-5','worker-6']) s.reportAgentActivity({agent_id:id,scope:'OTHER'});
  create('B','auto',{assignees:['worker-2','worker-3'],pin_timeout_min:1});
  d.db.prepare("UPDATE pool_jobs SET queued_at=? WHERE task_id='B'").run(Date.now()-120000);
  s.dispatchPool();
  assert.equal(d.getTask('B').status,'QUEUED');
  s.reportAgentActivity({agent_id:'worker-5',scope:'IDLE'});
  assert.deepEqual(d.getTask('B').assignees.sort(),['worker-3','worker-5']);
});

scenario('batch preserves unique specialist when a flexible task ranks first',({s,d,create,send,review})=>{
  create('A');
  create('B','auto',{depends_on:['A'],priority:30,title:'python'});
  create('C','auto',{depends_on:['A'],required_tags:['python']});
  send('RESULT'); review('PASS'); s.submitReview('A',{verdict:'PASS'});
  assert.deepEqual(d.getTask('C').assignees,['worker-2']);
  assert.equal(d.getTask('B').status,'ASSIGNED');
  assert.notDeepEqual(d.getTask('B').assignees,['worker-2']);
});

scenario('explicit block kinds override keyword guesses and survive reopening',({s,d,config,create,send})=>{
  create('A');
  assert.throws(()=>send('BLOCKED',{block_kind:'typo'}));
  send('BLOCKED',{block_kind:'AWAITING_EVIDENCE',risks:'missing header'});
  const other = new CodotStore(config.dbPath,config);
  try { assert.equal(other.getTask('A').block_kind,'AWAITING_EVIDENCE'); } finally {other.close();}
  assert.deepEqual(s.getState().pool.awaiting_evidence,['A']);
  s.submitReview('A',{verdict:'REWORK'});
  assert.equal(d.getTask('A').block_kind,null);
  send('BLOCKED',{block_kind:'ERROR',risks:'missing runtime'},2);
  assert.deepEqual(s.getState().pool.error_blocked,['A']);
});

scenario('project selection, routing, log separation and scoped stop preserve other work',({dir,workspace,s,d,create,send})=>{
  const root = path.join(dir,'second'); fs.mkdirSync(root);
  create('A');
  s.setWorkspace({project_id:'second',workspace_root:root,make_default:false});
  assert.equal(d.getWorkspace().project_id,'art-proj');
  assert.equal(create('B','worker-3',{project_id:'second',allowed_paths:['A']}).workspace_root,root);
  s.setWorkspace({project_id:'second'});
  assert.equal(create('C','worker-2').status,'QUEUED');
  assert.throws(()=>s.setWorkspace({project_id:'second',workspace_root:workspace}),/Finish/);
  assert.throws(()=>create('A','worker-4',{project_id:'second'}),/workspace/);
  assert.throws(()=>create('X','worker-4',{project_id:'unknown'}),/workspace/);
  assert.equal(send('ACK').message.project_id,'art-proj');
  const view=s.getState('second');
  assert.deepEqual(view.tasks.map(t=>t.task_id).sort(),['B','C']);
  assert.equal(view.pool.queue.length,1);
  assert.ok(view.messages.every(m=>m.project_id==='second'));
  assert.equal(JSON.parse(d.exportJsonl('second')).task_id,'B');
  assert.deepEqual(s.stopAll('stop','ui','second').cancelled.sort(),['B','C']);
  assert.equal(d.getTask('A').status,'RUNNING');
  assert.equal(d.listMessages({taskId:'C',type:'ASSIGN'}).length,0);
  s.setWorkspace({project_id:'art-proj'});
  assert.equal(d.getWorkspace().workspace_root,workspace);
});

scenario('named locks are global across projects and released by scoped stop',({s,d,create,dir})=>{
  s.setWorkspace({project_id:'second',workspace_root:dir,make_default:false});
  create('A','worker-2',{resource_locks:['gpu']});
  create('B','worker-3',{project_id:'second',workspace_root:dir,resource_locks:['GPU']});
  assert.equal(d.getTask('B').status,'QUEUED');
  s.stopAll('stop','ui','art-proj');
  assert.equal(d.getTask('B').status,'ASSIGNED');
});

const job=(task_id,seat='auto',extra={})=>({task_id,assignees:[seat],objective:'work',allowed_paths:[task_id],...extra});
const result=(s,task_id,from)=>s.sendMessage({task_id,revision:1,type:'RESULT',from,to:['commander'],
  payload:{artifacts:[task_id+'.png'],evidence:'checked '+task_id}});

scenario('turbo admits 24 tasks in one transaction and fills freed seats',({s,d})=>{
  assert.equal(s.getState().speed.mode,'turbo');
  const tasks=s.createBatch(Array.from({length:24},(_,i)=>job('T'+i)));
  assert.equal(tasks.filter(t=>t.status==='ASSIGNED').length,6);
  s.cancelTask('T0');
  assert.equal(d.getTask('T6').status,'ASSIGNED');
  assert.equal(s.getState().pool.queue.length,17);
  assert.throws(()=>s.createBatch([job('x'),job('y','no-seat')]));
  assert.equal(d.getTask('x'),null);
  assert.throws(()=>s.createBatch([job('x','auto',{depends_on:['y']}),job('y','auto',{depends_on:['x']})]));
  assert.equal(d.getTask('y'),null);
});

scenario('speed selection persists, respects project scope and does not preempt',({s,d,dir,config})=>{
  s.configureSpeed({mode:'eco'});
  s.createBatch([job('A'),job('B'),job('C')]);
  assert.equal(s.createTask(job('D')).task.status,'QUEUED');
  s.setWorkspace({project_id:'other',workspace_root:dir,make_default:false});
  s.createTask(job('E','auto',{project_id:'other'}));
  assert.throws(()=>s.createBatch(['w','x','y','z'].map(id=>job(id))));
  s.cancelTask('A');
  assert.equal(d.getTask('D').status,'ASSIGNED');
  assert.equal(d.getTask('E').status,'QUEUED');
  s.configureSpeed({mode:'balanced',project_id:'other',priority:40,max:1,min:1});
  assert.equal(d.getTask('E').status,'ASSIGNED');
  assert.equal(s.createTask(job('F','auto',{project_id:'other'})).task.status,'QUEUED');
  assert.throws(()=>s.configureSpeed({project_id:'art-proj',min:6}));
  const copy=new CodotStore(config.dbPath,config);
  try {assert.equal(copy.speed().mode,'balanced');} finally {copy.close();}
  s.configureSpeed({mode:'eco'});
  assert.equal(d.getTask('E').status,'ASSIGNED');
});

scenario('batch jointly matches specialist and executes a single build before shared evidence review',({s,d})=>{
  s.createBatch([job('A','auto',{title:'python',priority:30}),job('B','auto',{required_tags:['python']}),
    job('Z','worker-6',{integrates:['A','B'],resource_locks:['gpu']})]);
  assert.equal(d.getTask('B').assignees[0],'worker-2');
  result(s,'A',d.getTask('A').assignees[0]);
  assert.equal(d.getTask('Z').status,'QUEUED');
  result(s,'B','worker-2');
  assert.equal(d.listMessages({type:'REVIEW_REQUEST'}).length,0);
  const builds=d.listMessages({type:'ASSIGN',taskId:'Z'});
  assert.equal(builds.length,1);
  assert.deepEqual(builds[0].payload.shared_inputs.map(i=>i.artifacts[0]),['A.png','B.png']);
  result(s,'Z','worker-6');
  const head=d.listMessages({type:'REVIEW_REQUEST'})[0];
  assert.equal(head.payload.bundle.length,3);
  const ids=['A','B','Z'],from=head.to[0];
  for (const id of ids) {
    assert.equal(d.getTask(id).reviewer_id,from);
    assert.ok(!d.getTask(id).assignees.includes(from));
  }
  const reviews=ids.map(task_id=>({task_id,revision:1,verdict:'PASS'}));
  assert.ok(s.reviewBatch({from,reviews}).every(r=>r.status==='PENDING_FINAL'));
  assert.ok(s.reviewBatch({from:'commander',reviews}).every(r=>r.status==='DONE'));
});

scenario('claim survives a fresh earlier task and rejects stale release',({s,d,create,send})=>{
  s.setMaxReviewers(1);
  create('A'); create('B','worker-3');
  result(s,'B','worker-3');
  const req=d.listMessages({type:'REVIEW_REQUEST'})[0];
  const claim={task_id:'B',revision:1,seat:req.to[0],request_seq:req.seq};
  s.claimReview(claim);
  send('RESULT');
  assert.ok(d.isReviewHead(d.getTask('B')));
  assert.throws(()=>s.claimReview({...claim,request_seq:req.seq-1}));
  s.setMaxReviewers(3);
  assert.equal(d.getTask('B').reviewer_id,claim.seat);
  s.claimReview({...claim,action:'release'});
  assert.notEqual(d.getTask('B').reviewer_id,claim.seat);
  assert.throws(()=>s.claimReview(claim));
});

scenario('expired claims reroute and stale verdicts are rejected',({s,d,create,send})=>{
  create('A');send('RESULT');
  const req=d.listMessages({type:'REVIEW_REQUEST'})[0];
  s.claimReview({task_id:'A',revision:1,seat:req.to[0],request_seq:req.seq});
  d.db.exec('UPDATE review_claims SET expires=1');
  assert.equal(d.isReviewHead(d.getTask('A')),false);
  assert.throws(()=>s.submitReview('A',{from:req.to[0],verdict:'PASS'}));
  assert.equal(d.getTask('A').status,'PENDING_REVIEW');
  s.routeReviews();
  assert.notEqual(d.getTask('A').reviewer_id,req.to[0]);
  assert.throws(()=>s.submitReview('A',{from:req.to[0],verdict:'PASS'}));
  assert.ok(s.reviewBatch({from:'commander',reviews:[{task_id:'A',revision:1,verdict:'PASS'}]})[0].error);
});

scenario('cross project floor overrides priority only while ready',({s,d,dir})=>{
  s.setWorkspace({project_id:'other',workspace_root:dir,make_default:false});
  s.configureSpeed({project_id:'other',min:1,max:2});
  s.createBatch([job('A','worker-2',{priority:100}),job('B','worker-2',{project_id:'other'})]);
  assert.equal(d.getTask('B').status,'ASSIGNED');
  assert.equal(d.getTask('A').status,'QUEUED');
  s.cancelTask('B');
  assert.equal(d.getTask('A').status,'ASSIGNED');
});

scenario('integration rejects conflicting input locks and outputs atomically',({s,d})=>{
  for (const opts of [{allowed_paths:['A']},{resource_locks:['gpu']}]){
    assert.throws(()=>s.createBatch([job('A','auto',{resource_locks:['GPU']}),job('Z','auto',{integrates:['A'],...opts})]));
    assert.equal(d.getTask('A'),null);
  }
});

scenario('cancelled component releases siblings and blocked rework binds the new revision',({s,d,send})=>{
  s.createBatch([job('A'),job('B'),job('Z','auto',{integrates:['A','B']})].map(t=>
    t.task_id==='A'?job('A','worker-2'):t));
  result(s,'B',d.getTask('B').assignees[0]);
  send('BLOCKED');
  s.submitReview('A',{verdict:'REWORK'});
  send('RESULT',{},2);
  assert.equal(d.listMessages({taskId:'Z',type:'ASSIGN'})[0].payload.shared_inputs[0].revision,2);
  s.createBatch([job('D'),job('E'),job('Z2','auto',{integrates:['D','E']})]);
  result(s,'D',d.getTask('D').assignees[0]);
  s.cancelTask('E');
  assert.equal(d.getTask('Z2').status,'CANCELLED');
  assert.notEqual(d.getTask('D').reviewer_id,'waiting');
});

function transportScenario(name,check) {
  scenario(name,async fixture=>{
    const {config,s,dir}=fixture;
    const entry=path.resolve(import.meta.dirname,'../src/cli.mjs');
    const server=createCodotServer(config,s);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const flags=['--data-dir',config.dataDir,'--port',String(server.address().port)];
    const options={cwd:dir,windowsHide:true,timeout:30000,env:{
      HOME:dir,USERPROFILE:dir,CODEX_HOME:dir,TMP:dir,TEMP:dir,TMPDIR:dir,LOCALAPPDATA:dir,APPDATA:dir,
      CODOT_TOKEN:config.token,
    }};
    const execute=promisify(execFile);
    const cli=async(...args)=>JSON.parse((await execute(process.execPath,[entry,...args,...flags],options)).stdout);
    const child=spawn(process.execPath,[entry,'mcp',...flags],options);
    const closed=once(child,'close');
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let id=0;
    const call=async(name,args)=>{
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})+'\n');
      const response=JSON.parse((await lines.next()).value);
      assert.equal(response.id,id);
      assert.ok(!response.result.isError,response.result.content[0].text);
      return JSON.parse(response.result.content[0].text);
    };
    try { await check({...fixture,call,cli}); }
    finally {
      child.stdin.end();
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
}

transportScenario('MCP stdio reaches isolated batch, claim and review HTTP routes',async({d,config,send,call})=>{
    assert.equal((await call('codot_speed',{mode:'turbo'})).batch,24);
    const connect=await call('codot_connect',{workspace_root:config.workspaceRoot});
    assert.equal(connect.project_id,'art-proj');
    assert.equal(d.listTasks().length,0);
    const checkpoint=await call('codot_checkpoint',{project_id:'art-proj',goal:'test'});
    const [a]=await call('codot_create_batch',{compact:true,tasks:[job('A','worker-2')]});
    assert.deepEqual([a.task_id,a.status,a.revision],['A','ASSIGNED',1]);
    assert.ok(!('allowed_paths' in a));
    const brief=await call('codot_brief',{project_id:'art-proj',resume:true});
    assert.equal(brief.checkpoints[0].seq,checkpoint.seq);
    assert.equal(brief.events[0].type,'ASSIGN');
    assert.equal((await call('codot_detail',{task_id:'A'})).assignment.objective,'work');
    const full=await call('codot_create_task',job('B','worker-3'));
    assert.equal(full.message.payload.objective,'work');
    const repeated=await call('codot_create_task',{...job('B','worker-3'),revision:1,compact:true});
    assert.equal(repeated.duplicate,true);
    assert.equal(repeated.message.seq,full.message.seq);
    assert.ok(!('payload' in repeated.message));
    const stop=await call('codot_cancel_task',{task_id:'B',revision:1,compact:true});
    assert.equal(stop.task.status,'CANCELLED');
    assert.equal(stop.message.type,'CANCEL');
    send('RESULT');
    const req=d.listMessages({type:'REVIEW_REQUEST'})[0];
    const initial=await call('codot_standby',{seat:req.to[0],after_seq:req.seq-1,claim_review:true,timeout_ms:500});
    assert.equal(initial.claim.action,'claim');
    assert.equal(initial.review.request_seq,req.seq);
    await call('codot_review_claim',{seat:req.to[0],request_seq:req.seq,task_id:'A',revision:1});
    const reviews=[{task_id:'A',revision:1,verdict:'PASS'}];
    assert.equal((await call('codot_review_batch',{from:req.to[0],reviews}))[0].status,'PENDING_FINAL');
    const batch=await call('codot_standby',{seat:'commander',max_events:12,after_seq:req.seq,timeout_ms:500});
    assert.equal(batch.events.length,1);
    assert.equal(batch.events[0].verdict,'PASS');
    assert.equal(batch.events[0].status,'PENDING_FINAL');
    const inbox=await call('codot_review_inbox',{seat:'commander',project_id:'art-proj',task_ids:['A']});
    assert.equal(inbox.items[0].review_seq,batch.events[0].next_seq);
});

transportScenario('CLI and MCP preview without dispatch and retain cross-project locks until every writer stops',
  async({d,dir,config,workspace,call,cli})=>{
    const team=['worker-2','worker-3'];
    await call('codot_save_project',{project_id:'other',workspace_root:workspace,make_default:false});
    const tasks=[
      {task_id:'A',objective:'work',assignees:team,allowed_paths:['shared*.txt'],track_outputs:['shared.txt'],resource_locks:['gpu']},
      job('B','worker-4',{project_id:'other',allowed_paths:['shared.txt']}),
      job('C','worker-5',{project_id:'other',resource_locks:['GPU']}),
    ];
    const file=path.join(dir,'batch.json');
    fs.writeFileSync(file,'\uFEFF'+JSON.stringify({tasks}));
    const spool=()=>fs.readdirSync(config.spoolDir,{recursive:true}).sort();
    const before=spool();
    const preview=await cli('preview','--file',file);
    assert.deepEqual(await call('codot_preview_batch',{tasks}),preview);
    assert.deepEqual(preview.tasks.map(t=>t.status),['ASSIGNED','QUEUED','QUEUED']);
    assert.deepEqual(d.listTasks(),[]);
    assert.equal(d.getLatestSeq(),0);
    assert.deepEqual(spool(),before);

    await call('codot_create_batch',{tasks});
    const task={task_id:'A',revision:1};
    for(const from of team)await call('codot_send_message',{...task,type:'ACK',from,to:['commander'],payload:{}});
    const cancel=await call('codot_cancel_task',task);
    assert.deepEqual(cancel.message.payload.stop_required,team);
    const pending=await cli('pending-stops','--project',config.projectId);
    assert.deepEqual(pending,await call('codot_pending_stops',{project_id:config.projectId}));
    assert.deepEqual(pending.map(h=>h.seat),team);
    assert.deepEqual(await call('codot_pending_stops',{project_id:'other'}),[]);
    assert.deepEqual(await cli('pending-stops','--project','other'),[]);

    const confirm=rev=>cli('confirm-stopped','--task','A','--project',config.projectId,'--rev',rev,
      '--seat',team[0],'--from','commander','--stopped');
    await assert.rejects(confirm('2'),/correct project and revision/i);
    assert.deepEqual(d.pendingStops(),pending);
    const first=await confirm('1');
    assert.equal(first.duplicate,false);
    assert.deepEqual(first.pending_stops.map(h=>h.seat),[team[1]]);
    const statuses=()=>['B','C'].map(id=>d.getTask(id).status);
    assert.deepEqual(statuses(),['QUEUED','QUEUED']);
    const last=await call('codot_confirm_stopped',{...task,project_id:config.projectId,seat:team[1],from:team[1],stopped:true});
    assert.equal(last.duplicate,false);
    assert.deepEqual(statuses(),['ASSIGNED','ASSIGNED']);
    const seq=d.getLatestSeq();
    const replay=await confirm('1');
    assert.equal(replay.duplicate,true);
    assert.equal(replay.message.seq,first.message.seq);
    assert.equal(d.getLatestSeq(),seq);
    assert.deepEqual(await cli('pending-stops'),[]);
    assert.deepEqual(d.listMessages({type:'ASSIGN'}).map(m=>m.task_id).sort(),['A','B','C']);
  });
