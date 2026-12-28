import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRefreshQueue, stageSummary, reviewQueue, reviewPrompt} from '../ui/flow.js';

test('dashboard merges a burst and flushes once more for changes during a pending request', async () => {
  const nextTick=()=>new Promise(resolve=>setTimeout(resolve,0));
  let reads=0;
  const queue=createRefreshQueue(()=>{reads++;queue.begin()},0);
  for(let i=0;i<100;i++)queue.request();
  await nextTick();
  assert.equal(reads,1);
  for(let i=0;i<100;i++)queue.request();
  await nextTick();
  assert.equal(reads,1);
  queue.finish();
  await nextTick();
  assert.equal(reads,2);
  queue.finish();
  queue.request();
  queue.begin(); // Explicit navigation absorbs the scheduled update.
  queue.finish();
  await nextTick();
  assert.equal(reads,2);
});

test('reconnecting the dashboard synchronizes even if a mode change did not advance the message cursor',()=>{
  const source=fs.readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
  class Stream extends EventTarget {
    static CLOSED=2;
    emit(kind,data){
      this.dispatchEvent(new MessageEvent(kind,{data:JSON.stringify(data)}));
    }
  }
  let reads=0;
  const ctx=vm.createContext({
    EventSource:Stream,state:{latest_seq:30},token:'local',eventSource:null,projectFilter:'',
    updates:{request(){reads++}},document:{hidden:false},
    $:()=>({classList:{add(){},remove(){}}}),showSyncWarning(){},
  });
  vm.runInContext(source.slice(source.indexOf('function connectSse()'),source.indexOf('async function refreshQuietly()'))+'connectSse();',ctx);
  const stream=ctx.eventSource;
  stream.emit('ready',{latest_seq:30});
  assert.equal(reads,0);
  stream.onerror();
  stream.emit('ready',{latest_seq:30});
  assert.equal(reads,1);
  stream.emit('ready',{latest_seq:31});
  assert.equal(reads,2);
  stream.emit('workspace',{});
  stream.emit('agent',{});
  assert.equal(reads,4);
});

test('phase cards rank only measured handoffs with three or more samples, never execution or the P90',()=>{
  const html = stageSummary({stages:{
    ack:{n:7,p50_ms:3000,p90_ms:130000},
    work:{n:10,p50_ms:500000,p90_ms:890000},
    notify:{n:2,p50_ms:480000,p90_ms:550000},
    review:{n:3,p50_ms:5400,p90_ms:8200},
    decision:{n:6,p50_ms:null,p90_ms:null},
  },decision_ms:90000});
  assert.match(html,/优先查看「首验响应」/);
  assert.match(html,/P90　8.2 s/);
  assert.match(html,/样本 3/);
  assert.equal((html.match(/stage-longest/g)||[]).length,1);
  assert.equal((html.match(/<article/g)||[]).length,5);
});

test('legacy medians render without invented sample counts or recommendations',()=>{
  const html = stageSummary({ack_ms:15000,work_ms:68000,notify_ms:0});
  assert.match(html,/各阶段中位耗时/);
  assert.match(html,/15.0 s/);
  assert.match(html,/0.0 s/);
  assert.match(html,/样本 —/);
  assert.match(html,/P90　—/);
  assert.doesNotMatch(html,/优先查看「/);
  assert.doesNotMatch(stageSummary({stages:{ack:{n:2,p50_ms:6000,p90_ms:8000}}}),/stage-longest/);
});

test('review queue favors final decisions, downstream dependencies, oldest waits, then first-review heads',()=>{
  const row={action:'DECIDE',unlocks:[],waiting_since:100};
  const tasks=[
    {...row,id:'later',waiting_since:300},
    {...row,id:'q',action:'REVIEW',ready_for_review:false},
    {...row,id:'h',action:'REVIEW',ready_for_review:true},
    {...row,id:'busy',action:'REVIEW',ready_for_review:true,claimed:true},
    {...row,id:'older'},
    {...row,id:'deps',waiting_since:400,unlocks:['B','C']},
    {...row,id:'unrelated',action:'WORK'},
  ];
  assert.deepEqual(reviewQueue(tasks).map(t=>t.id),['deps','older','later','h','busy','q']);
  assert.equal(tasks[0].id,'later');
});

test('review prompt binds identifiers and revisions, never submits first reviews or paused work',()=>{
  const first={project:'工程 A',id:'A',r:2,action:'REVIEW',title:'private prompt'};
  const final={project:'工程 B',id:'B',r:7,action:'DECIDE',title:'private result'};
  const prompt=reviewPrompt([final,first],true);
  assert.match(prompt,/codot_review_inbox\(seat="commander", project_id="工程 B", limit=12, task_ids=\["B"\]\)/);
  assert.match(prompt,/\["B",7\]/);
  assert.match(prompt,/\["A",2\]/);
  assert.match(prompt,/codot_review_batch/);
  assert.doesNotMatch(prompt,/private|PASS/);
  assert.doesNotMatch(reviewPrompt([first],true),/codot_review_batch|codot_review_inbox/);
  assert.doesNotMatch(reviewPrompt([final],false),/codot_review_batch/);
  const many=Array.from({length:13},(_,i)=>({...final,id:'t'+i}));
  assert.doesNotMatch(reviewPrompt(many,true),/"t12"/);
});
