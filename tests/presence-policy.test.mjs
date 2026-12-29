import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadOrCreateConfig} from '../src/core/config.mjs';
import {CodotStore} from '../src/core/store.mjs';
import {CodotService} from '../src/core/service.mjs';

function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codot-presence-'));
  const config=loadOrCreateConfig({workspaceRoot:root,projectId:'app',dataDir:path.join(root,'data')});
  let db,service;
  function start(){
    service?.stopBackgroundLoop();
    db?.close();
    db=new CodotStore(config.dbPath,config);
    service=new CodotService(config,db,{codexUsageOptions:{sessionsDir:path.join(root,'none')}});
    return service;
  }
  t.after(()=>{service.stopBackgroundLoop();db.close();fs.rmSync(root,{recursive:true,force:true})});
  return {s:start(),start};
}
const work=(id,seat,extra={})=>({task_id:id,assignees:[seat],objective:'verify '+id,...extra});
const result=(s,id,seat)=>s.sendMessage({type:'RESULT',task_id:id,revision:1,from:seat,to:['commander'],payload:{evidence:'verified'}});
const strict={project_id:'app',require_online:true,require_review_online:true};

test('execution and review transport can be required separately, without losing limits or rerouting active work',async t=>{
  const {s}=setup(t);
  s.configureSpeed({project_id:'app',min:1,max:3,priority:17});
  assert.deepEqual(s.configureSpeed(strict).projects.app,{min:1,max:3,priority:17,require_online:true,require_review_online:true});
  assert.equal(s.createTask(work('a','worker-2')).task.status,'QUEUED');
  s.runtime.pulse({seat:'worker-2'});
  assert.equal(s.store.getTask('a').status,'ASSIGNED');
  s.configureSpeed({...strict,require_review_online:false});
  result(s,'a','worker-2');
  assert.equal(s.store.getTask('a').reviewer_id,'waiting');
  assert.equal(s.store.listMessages({type:'REVIEW_REQUEST'}).length,0);
  const notice=await s.standby('worker-3',s.store.getLatestSeq(),700);
  assert.equal(notice.type,'REVIEW_REQUEST');
  s.routeReviews();
  assert.equal(s.store.getTask('a').reviewer_id,'worker-3');
  s.claimReview({seat:'worker-3',task_id:'a',revision:1,request_seq:notice.request_seq});
  s.routeReviews();
  assert.equal(s.store.getTask('a').reviewer_id,'worker-3');
});

test('project preferences survive restart, with explicit file delivery overrides and strict raw envelopes',t=>{
  const {s,start}=setup(t);
  s.configureSpeed(strict);
  const r=start();
  assert.equal(r.store.listProjects()[0].require_review_online,true);
  assert.equal(r.store.listProjects()[0].require_online,true);
  assert.equal(r.createTask(work('file','worker-6',{require_online:false,require_review_online:false})).task.status,'ASSIGNED');
  result(r,'file','worker-6');
  assert.notEqual(r.store.getTask('file').reviewer_id,'waiting');
  assert.equal(r.sendMessage({from:'commander',to:['worker-2'],task_id:'raw',revision:1,type:'ASSIGN',
    payload:{objective:'respect project defaults'}}).task.status,'QUEUED');
  assert.throws(()=>r.configureSpeed({require_online:false}),/project_id/);
  assert.throws(()=>r.configureSpeed({project_id:'app',require_online:'false'}),/boolean/);
  assert.throws(()=>r.createTask(work('bad','worker-4',{require_review_online:'false'})),/boolean/);
});

test('an integration with an online-only input cannot give an unconnected reader an early preview',t=>{
  const {s}=setup(t);
  s.createBatch([work('a','worker-2',{require_review_online:true}),work('b','worker-3'),
    work('build','worker-4',{integrates:['a','b']})]);
  result(s,'a','worker-2');result(s,'b','worker-3');
  assert.equal(s.store.listMessages({type:'REVIEW_PREVIEW'}).length,0);
  s.runtime.pulse({seat:'worker-5'});
  s.reviews.previewOpen();
  assert.equal(s.store.listMessages({type:'REVIEW_PREVIEW'})[0].to[0],'worker-5');
});

test('a remote native seat cannot receive local-only execution or independent review',t=>{
  const {s}=setup(t);
  s.runtime.pulse({seat:'worker-2',remote:true});
  s.createTask(work('local','worker-2'));
  assert.equal(s.store.getTask('local').status,'QUEUED');
  s.createTask(work('review','worker-3',{require_review_online:true}));
  result(s,'review','worker-3');
  assert.equal(s.store.getTask('review').reviewer_id,'waiting');
  assert.equal(s.store.listMessages({type:'REVIEW_REQUEST'}).length,0);
  const {session}=s.runtime.pulse({seat:'worker-4'});
  assert.equal(s.store.getTask('review').reviewer_id,'worker-4');
  assert.throws(()=>s.runtime.pulse({seat:'worker-4',session,remote:true}),/reviewing/);
});
