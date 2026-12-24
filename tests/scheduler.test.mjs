import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
  create('A','worker-2',{resource_locks:['gpu']});
  create('B','worker-3',{project_id:'second',workspace_root:dir,resource_locks:['GPU']});
  assert.equal(d.getTask('B').status,'QUEUED');
  s.stopAll('stop','ui','art-proj');
  assert.equal(d.getTask('B').status,'ASSIGNED');
});
