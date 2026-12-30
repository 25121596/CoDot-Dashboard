import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createCodotServer } from '../src/adapters/server.mjs';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotService } from '../src/core/service.mjs';
import { CodotStore } from '../src/core/store.mjs';
import { reviewPage, reviewPrompt, reviewQueue, setupFlow } from '../ui/flow.js';
import { quotaWindows, seatCounts, todayTokens, taskUrl, verificationHTML } from '../ui/readings.js';

function env(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codot-dashboard-'));
  const sessionsDir=path.join(root,'sample-sessions');
  const config=loadOrCreateConfig({dataDir:path.join(root,'data'),workspaceRoot:root,projectId:'sample'});
  const d=new CodotStore(config.dbPath,config);
  const s=new CodotService(config,d,{codexUsageOptions:{sessionsDir}});
  t.after(()=>{s.stopBackgroundLoop();d.close();fs.rmSync(root,{recursive:true,force:true})});
  const create=(task_id,extra={})=>s.createTask({task_id,assignees:['worker-2'],objective:'work',
    allowed_paths:[task_id],acceptance:['verify output'],...extra});
  const send=(task_id,type,payload={},from='worker-2')=>s.sendMessage({type,task_id,from,revision:1,
    to:['commander'],payload});
  const pending=(id,extra={})=>{
    create(id,extra);
    send(id,'RESULT',{evidence:'private result',risks:'original risk'});
    return s.submitReview(id,{from:d.getTask(id).reviewer_id,verdict:'PASS',evidence:'checked',issues:[]});
  };
  return {s,d,create,send,pending,root,sessionsDir,config};
}

test('local calendar days remain distinct across a daylight-saving fall back',t=>{
  const {s,sessionsDir}=env(t);
  const old=process.env.TZ;
  process.env.TZ='America/Los_Angeles';
  t.after(()=>{if(old===undefined)delete process.env.TZ;else process.env.TZ=old});
  const now=Date.parse('2026-11-01T23:30:00-08:00');
  t.mock.method(Date,'now',()=>now);
  fs.mkdirSync(sessionsDir);
  const log=path.join(sessionsDir,'calendar.jsonl');
  for (const [timestamp,total_tokens] of [['2026-10-26T12:00:00-07:00',100],['2026-11-01T12:00:00-08:00',200]])
    fs.appendFileSync(log,JSON.stringify({type:'token_usage_record',timestamp,payload:{usage:{total_tokens}}})+'\n');
  fs.utimesSync(log,new Date(now),new Date(now));
  const usage=s.getCodexUsage({force:true});
  assert.equal(new Set(usage.by_day.map(x=>x.day)).size,7);
  assert.equal(usage.last_7d.total_tokens,300);
  assert.equal(usage.by_day.reduce((n,x)=>n+x.total_tokens,0),300);
});

test('seat summaries require independent receipts for connection, acceptance, execution and claim',async t=>{
  const {s,d,create,send}=env(t);
  const counts=()=>{
    const home=seatCounts(s.getState(null,'home').flow.seats);
    assert.deepEqual(home,seatCounts(s.getState(null,'classic').presence));
    return home;
  };
  create('A');
  assert.deepEqual(counts(),{online:0,ready:0,waiting:1,accepted:0,executing:0,claimed:0});
  s.checkReceipts(Date.now()+181000);
  assert.match(s.getState('sample','home').flow.items[0].reason,/接单超时/);
  assert.match(s.getState('sample','classic').tasks[0].hint,/确认未启动/);
  s.runtime.pulse({seat:'worker-2'});
  assert.equal(counts().online,1);
  assert.equal(counts().executing,0);
  send('A','ACK');
  assert.deepEqual(counts(),{online:1,ready:0,waiting:0,accepted:1,executing:0,claimed:0});
  send('A','PROGRESS',{evidence:'partial'});
  assert.equal(counts().executing,1);
  send('A','RESULT',{evidence:'done'});
  assert.equal(counts().executing,0);
  assert.match(s.getState('sample','home').flow.items[0].reason,/在线独立首验席/);
  const seat=d.getTask('A').reviewer_id;
  s.runtime.pulse({seat});
  assert.equal(counts().claimed,0);
  const page=await s.reviewInbox({seat,claim:true});
  assert.equal(page.items[0].claimed,true);
  assert.equal(counts().claimed,1);
  assert.equal(s.getState('sample','home').flow.items[0].reason,undefined);
});

test('progress alone does not invent acceptance or mark a seat as executing',t=>{
  const {s,create,send}=env(t);
  create('A');
  send('A','PROGRESS',{evidence:'unexpected progress'});
  const home=s.getState(null,'home').flow;
  assert.equal(seatCounts(home.seats).executing,0);
  assert.match(home.items[0].reason,/缺少接单回执/);
});

test('per-task online review overrides the project default in both dashboard views',t=>{
  const {s,create,send}=env(t);
  for(const online of [true,false]){
    const id=online?'strict':'file';
    s.configureSpeed({project_id:'sample',require_review_online:!online});
    create(id,{require_review_online:online});
    send(id,'RESULT',{evidence:'ready'});
    const home=s.getState('sample','home').flow.items.find(x=>x.id===id);
    const classic=s.getState('sample','classic').tasks.find(x=>x.task_id===id);
    assert.equal(home.reason,classic.hint);
    assert.match(home.reason,/在线独立首验席/);
    assert.equal(home.reason.includes('文件收件箱'),!online);
  }
});

test('cancelled upstream remains visible and two prerequisites are not counted as immediate dispatches',t=>{
  const {s,d,pending,create}=env(t);
  pending('A');pending('B');
  create('C',{depends_on:['A','B']});
  let state=s.getState('sample','home').flow;
  const a=state.items.find(t=>t.id==='A');
  assert.deepEqual(a.unlocks,['C']);
  assert.equal(a.decision_ready,0);
  s.submitReview('A',{verdict:'PASS'});
  state=s.getState('sample','home').flow;
  assert.equal(state.items.find(t=>t.id==='B').decision_ready,1);
  assert.equal(d.getTask('C').status,'QUEUED');
  s.cancelTask('B');
  const child=s.getState('sample','home').flow.items.find(t=>t.id==='C');
  assert.match(child.reason,/上游已取消.*sample.*B.*r1.*替换依赖/);
  assert.equal(s.getState('sample','classic').tasks.find(t=>t.task_id==='C').hint,child.reason);
  const graph=s.getState('sample','graph').flow.graph;
  assert.equal(graph.find(n=>n.id==='B').status,'CANCELLED');
  assert.ok(graph.find(n=>n.id==='C').deps.includes('B'));
  assert.equal(d.getTask('C').status,'QUEUED');
  create('B');
  assert.doesNotMatch(s.getState('sample','home').flow.items.find(t=>t.id==='C').reason||'',/上游已取消/);
});

test('the same overdue final leads inbox, dashboard and copied instructions across pages and projects',async t=>{
  const {s,d,pending,create,config}=env(t);
  const project_id='sample';
  s.setWorkspace({project_id:'other',workspace_root:config.dataDir,make_default:false});
  pending('foreign',{project_id:'other'});
  pending('old');
  for(let i=0;i<12;i++){
    pending('new-'+i);
    create('follower-'+i,{depends_on:['new-'+i]});
  }
  d.db.prepare("UPDATE messages SET timestamp=? WHERE task_id='old' AND type='REVIEW'")
    .run(new Date(Date.now()-180000).toISOString());
  const inbox=await s.reviewInbox({seat:'commander',project_id});
  const items=s.getState(project_id,'home').flow.items;
  const rows=reviewQueue(items);
  assert.equal(rows.length,13);
  assert.equal(inbox.remaining,1);
  assert.equal(rows[0].id,'old');
  assert.match(rows[0].priority_reason,/2 分钟/);
  assert.equal(rows[0].review_seq,inbox.items[0].review_seq);
  assert.equal(s.runtime.brief({project_id}).items[0].id,'old');
  const first=reviewPage(rows), second=reviewPage(rows,1);
  assert.deepEqual(first.items.map(x=>x.id),inbox.items.map(x=>x.task_id));
  assert.equal(first.remaining,1);
  assert.equal(second.remaining,0);
  assert.equal(second.items.length,1);
  assert.ok(!first.items.includes(second.items[0]));
  const copy=reviewPrompt(first.items,true);
  assert.ok(copy.includes(JSON.stringify(['old',1,inbox.items[0].review_seq])));
  assert.ok(!copy.includes('"'+second.items[0].id+'"'));
  assert.ok(reviewPrompt(second.items,true).includes('"'+second.items[0].id+'"'));
  assert.doesNotMatch(copy,/foreign|private result/);
  s.setCodotEnabled(false);
  assert.equal((await s.reviewInbox({seat:'commander',project_id})).items.length,0);
  assert.doesNotMatch(reviewPrompt(first.items,false),/codot_review_batch/);
});

test('quota windows use actual timestamps and durations, including secondary-only, unknown and expired samples',t=>{
  const {s,sessionsDir}=env(t);
  const read=()=>s.getCodexUsage({force:true});
  assert.equal(todayTokens(read()),'未采样');
  assert.equal(read().codot_on_delta_tokens,null);
  fs.mkdirSync(sessionsDir);
  let tick=Date.now()-10000;
  const sample=rate_limits=>{
    fs.appendFileSync(path.join(sessionsDir,'limits.jsonl'),JSON.stringify({type:'event_msg',
      timestamp:new Date(++tick).toISOString(),payload:{type:'token_count',rate_limits}})+'\n');
    return quotaWindows(read());
  };
  assert.deepEqual(quotaWindows(read()),[]);
  const [week]=sample({secondary:{used_percent:37,window_minutes:10080}});
  assert.equal(week.label,'7 天');
  assert.equal(week.value,'37%');
  assert.equal(week.key,'secondary');
  const [unknown,empty]=sample({primary:{used_percent:0},secondary:{window_minutes:150}});
  assert.equal(unknown.label,'时长未知');
  assert.equal(unknown.value,'0%');
  assert.equal(empty.label,'150 分钟');
  assert.equal(empty.value,'未采样');
  const [expired]=sample({primary:{used_percent:92,window_minutes:180,resets_at:Math.floor(tick/1000)}});
  assert.equal(expired.percent,null);
  assert.equal(expired.value,'已过期');
  assert.equal(quotaWindows(s.getState(null,'home').codex_usage)[0].value,'已过期');
});

test('invalid usage records preserve cumulative samples and leave the response ID available for a correction',t=>{
  const {s,sessionsDir}=env(t);
  fs.mkdirSync(sessionsDir);
  const append=(type,payload)=>{
    fs.appendFileSync(path.join(sessionsDir,'usage.jsonl'),JSON.stringify({type,payload,timestamp:new Date().toISOString()})+'\n');
    return s.getCodexUsage({force:true});
  };
  const report=usage=>append('token_usage_record',{response_id:'repair',usage});
  assert.equal(todayTokens(append('token_usage_record',{usage:{}})),'未采样');
  append('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:94}}});
  for(const total_tokens of [undefined,null,-1,1.5,false,'42']){
    assert.equal(report({total_tokens}).all_time.total_tokens,94);
  }
  assert.equal(todayTokens(report({total_tokens:0})),'0');
  assert.equal(report({total_tokens:41}).all_time.calls,1);
  const next=append('token_usage_record',{response_id:'next',usage:{input_tokens:17,output_tokens:4}});
  assert.equal(next.all_time.total_tokens,21);
});

test('a same-size session log rewrite replaces both token totals and the displayed quota',t=>{
  const {s,sessionsDir}=env(t);
  fs.mkdirSync(sessionsDir);
  const file=path.join(sessionsDir,'usage.jsonl'),timestamp=new Date().toISOString();
  function write(total_tokens,used_percent){
    const payload={type:'token_count',info:{total_token_usage:{total_tokens}},
      rate_limits:{primary:{window_minutes:60,used_percent}}};
    fs.writeFileSync(file,JSON.stringify({type:'event_msg',timestamp,payload})+'\n');
  }
  const read=()=>{
    const usage=s.getCodexUsage({force:true});
    return [usage.all_time.total_tokens,quotaWindows(usage)[0].percent];
  };
  write(15,21);
  assert.deepEqual(read(),[15,21]);
  const {size,mtimeMs}=fs.statSync(file);
  write(26,89);
  fs.utimesSync(file,new Date(),new Date(mtimeMs+3000)); // Force a change even on coarse clocks.
  assert.equal(fs.statSync(file).size,size);
  assert.deepEqual(read(),[26,89]);
});

test('worker usage is independent from local session logs, including missing values, explicit zero and coverage',t=>{
  const {s,d,sessionsDir,create,send}=env(t);
  const stats=()=>s.getState('sample','performance').flow.models;
  create('A');send('A','RESULT',{evidence:'ok'});
  assert.equal(stats()[0].tokens,null);
  assert.equal(stats()[0].cost_usd,null);
  create('B');send('B','RESULT',{model_usage:{total_tokens:0,cost_usd:0}});
  assert.equal(stats()[0].tokens,0);
  assert.equal(stats()[0].tokens_reported,1);
  create('C');send('C','RESULT',{model_usage:{total_tokens:111}});
  const native=stats()[0];
  assert.equal(native.tokens,111);
  assert.equal(native.tokens_reported,2);
  assert.equal(native.cost_reported,1);
  assert.equal(native.results,3);
  assert.equal(s.getCodexUsage().codot_on_delta_tokens,null);
  fs.mkdirSync(sessionsDir);
  for(const n of [1200,300]){
    fs.appendFileSync(path.join(sessionsDir,'s'+n+'.jsonl'),JSON.stringify({type:'token_usage_record',
      timestamp:new Date().toISOString(),payload:{usage:{total_tokens:n}}})+'\n');
  }
  const usage=s.getCodexUsage({force:true});
  assert.equal(usage.scope,'all_sessions');
  assert.equal(usage.today.total_tokens,1500);
  assert.equal(usage.codot_on_delta_tokens,null,'no estimate when the baseline directory was unavailable');
  s.setCodotEnabled(false);s.setCodotEnabled(true);
  assert.equal(s.getCodexUsage().codot_on_delta_tokens,0);
  fs.appendFileSync(path.join(sessionsDir,'unrelated.jsonl'),JSON.stringify({type:'token_usage_record',
    timestamp:new Date().toISOString(),payload:{usage:{total_tokens:300}}})+'\n');
  assert.equal(s.getCodexUsage({force:true}).codot_on_delta_tokens,300);
  assert.equal(stats()[0].tokens,111);
  assert.equal(d.getTask('C').revision,1);
});

test('multi-seat usage counts individual receipts without biasing single-seat timings',t=>{
  const {s,d,root}=env(t);
  const write=d.db.prepare(`INSERT INTO messages(message_id,project_id,task_id,revision,type,sender,
    recipients_json,workspace_root,payload_json,source,dedup_key,timestamp)
    VALUES(?,'sample','team',1,?,?,?,?,?,'fixture',?,?)`);
  function record(type,from,to,payload){
    const id=type+from;
    write.run(id,type,from,JSON.stringify(to),root,JSON.stringify(payload),id,new Date().toISOString());
  }
  record('ASSIGN','commander',['worker-2','worker-3','relay'],{});
  record('RESULT','worker-2',['commander'],{model_usage:{total_tokens:87}});
  record('RESULT','worker-3',['commander'],{});
  const stats=s.getState('sample','performance').flow;
  assert.equal(stats.metrics.assignments,0);
  const [model]=stats.models;
  assert.equal(model.assignments,2);
  assert.equal(model.results,2);
  assert.equal(model.tokens,87);
  assert.equal(model.tokens_reported,1);
  assert.equal(model.cost_usd,null);
  assert.deepEqual(s.getState('other','performance').flow.models,[]);
});

test('classic pages are stable on ties and inserts, scoped, and omit full evidence; export and legacy state remain complete',async t=>{
  const {s,d,config,pending,create}=env(t);
  const project_id='sample';
  const at='2026-01-01T01:02:03.000Z';
  const proof='long historical evidence '+ 'x'.repeat(1024);
  const put=(task_id,updated_at=at)=>d.upsertTask({task_id,project_id,revision:1,
    status:task_id.endsWith('7')?'CANCELLED':'DONE',title:task_id,
    workspace_root:config.workspaceRoot,evidence:proof,created_at:at,updated_at});
  const ids=Array.from({length:2000},(_,i)=>String(i).padStart(4,'0'));
  d.atomic(()=>{for(const id of ids)put(id)});
  pending('active');
  s.setWorkspace({project_id:'other',workspace_root:config.dataDir,make_default:false});
  create('foreign',{project_id:'other'});
  s.cancelTask('foreign');
  const original=s.getState(project_id);
  const page=s.getState(project_id,'classic');
  assert.equal(page.tasks.length,21);
  assert.equal(page.projects.find(p=>p.project_id===project_id).total,2001);
  assert.ok(Buffer.byteLength(JSON.stringify(page))<Buffer.byteLength(JSON.stringify(original))/2);
  assert.doesNotMatch(JSON.stringify(page),/historical evidence|private result/);
  assert.equal(original.tasks.filter(x=>x.evidence===proof).length,ids.length);
  assert.equal(original.tasks.find(x=>x.task_id==='active').evidence,'private result');
  const server=createCodotServer(config,s);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const api=(path,body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,{
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
    headers:{Authorization:'Bearer '+config.token,'content-type':'application/json'}});
  try {
    const base='state?view=classic&project_id=sample&limit=100';
    const first=await (await api(base)).json();
    const cursor=first.history.next_cursor;
    assert.ok(cursor);
    for(const invalid of ['state?view=classic&project_id=other&cursor='+cursor,base+'&cursor=!invalid',
      'state?view=classic&limit=0','state?view=classic&limit=101']){
      const rejected=await api(invalid);
      await rejected.arrayBuffer();
      assert.equal(rejected.status,400);
    }
    const old=await (await api('state?project_id=sample')).json();
    assert.equal(old.tasks.length,2001);
    const detail=await (await api('detail',{task_id:'active',project_id})).json();
    assert.equal(detail.task.evidence,'private result');
    const exported=await (await api('export?project_id=sample')).text();
    assert.match(exported,/private result/);
    assert.doesNotMatch(exported,/foreign/);
    assert.equal(exported,d.exportJsonl(project_id));
    put('newer','2026-01-02T00:00:00.000Z');
    d.listTasks=()=>assert.fail('a paged view loaded the full history');
    const found=[];
    let next=first;
    while(next){
      assert.equal(next.tasks.filter(x=>x.task_id==='active').length,1);
      assert.ok(next.tasks.every(x=>x.project_id===project_id));
      assert.ok(next.messages.every(x=>x.task_id==='active'));
      found.push(...next.tasks.filter(x=>x.task_id!=='active').map(x=>x.task_id));
      assert.ok(found.length<=ids.length);
      next=next.history.next_cursor ? await (await api(base+'&cursor='+next.history.next_cursor)).json() : null;
    }
    assert.deepEqual(found,ids.reverse());
  } finally {
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections()});
  }
});

test('a dependency without tracked files still pins its parent revision',t=>{
  const {s,create,pending}=env(t);
  pending('basis');
  s.submitReview('basis',{verdict:'PASS'});
  create('consumer',{depends_on:['basis']});
  const html=verificationHTML(s.taskDetail({task_id:'consumer'}),String,String);
  assert.match(html,/basis · r1 · 仅跟踪修订/);
  assert.doesNotMatch(html,/仅排序/);
});

test('verification shows the only qualifying final evidence alongside distinct review notes',t=>{
  const {s,d,create,send}=env(t);
  create('release',{require_evidence:true});
  send('release','RESULT',{risks:'check manually'});
  s.submitReview('release',{from:d.getTask('release').reviewer_id,verdict:'PASS',notes:'initial check'});
  const render=()=>verificationHTML(s.taskDetail({task_id:'release'}),String,String);
  assert.match(render(),/缺少必需证据/);
  s.submitReview('release',{verdict:'PASS',evidence:'signed audit',notes:'ready to ship'});
  const html=render();
  assert.doesNotMatch(html,/缺少必需证据/);
  for(const text of ['initial check','signed audit','ready to ship'])assert.ok(html.includes(text),text);
});

test('executor and model remain visible for contributions outside the recent message history',t=>{
  const {s,d,create,send}=env(t);
  const assignees=['worker-2','worker-3','worker-4','worker-5','worker-6'];
  create('team',{assignees});
  for(const seat of assignees){
    send('team','RESULT',{evidence:'done',executor:'runtime-'+seat,model:'model-'+seat},seat);
  }
  s.submitReview('team',{from:d.getTask('team').reviewer_id,verdict:'PASS'});
  s.submitReview('team',{verdict:'PASS'});
  const detail=s.taskDetail({task_id:'team'});
  const html=verificationHTML(detail,String,String);
  for(const seat of assignees)assert.ok(html.includes('runtime-'+seat+' / model-'+seat),seat);
});

test('verification keeps original risks, all acceptance items and the correct revision; task links stay safe',()=>{
  const task={task_id:'detail',project_id:'sample',revision:2,workspace_root:'project',
    last_review_by:'worker-3',last_review_verdict:'PASS',risks:'',status:'PENDING_FINAL'};
  const verification={revision:2,acceptance:['first', 'second','last'],risks:'original risk',
    evidence:'source '.repeat(90)+'tail',first_review:{from:'worker-3',verdict:'PASS',issues:[],evidence:'checked'},
    result_sender:'worker-2',result_at:'2026-02-03T00:00:00Z',model_usage:{total_tokens:0},
    task_url:'https://example.org/jobs/42',parents:[{id:'parent',rev:3}]};
  const recent=[{type:'RESULT',from:'worker-2',task_id:'detail',revision:1,payload:{risks:'stale',model:'obsolete'}},
    {type:'RESULT',from:'worker-2',task_id:'detail',revision:2,payload:{model:'declared',executor:'DSH'}}];
  const render=v=>verificationHTML({task,verification:v,recent},s=>String(s).replaceAll('<','&lt;'),String);
  const html=render(verification);
  for(const token of ['first','second','last','original risk','<details>','tail','checked','DSH / declared',
    'parent · r3','0 tokens','1 / 1','href="https://example.org/jobs/42"']) assert.ok(html.includes(token),token);
  assert.doesNotMatch(html,/stale|obsolete/);
  assert.match(render({...verification,require_evidence:true,missing_evidence:true,risks:'<script>'}),/缺少必需证据/);
  assert.doesNotMatch(render({...verification,risks:'<script>'}),/<script>/);
  assert.doesNotMatch(render({...verification,revision:1}),/original risk/);
  for(const link of ['javascript:alert(1)','data:text/plain,abc','http://127.0.0.1','https://user:pw@example.org',
    'https://example.org/#token=private','https://example.org/?api_key=key'])assert.equal(taskUrl(link),null);
});

function browserGlobals(t){
  const saved=new Map();
  t.after(()=>{for(const [key,prop] of saved)if(prop)Object.defineProperty(globalThis,key,prop);else delete globalThis[key]});
  return (key,value)=>{
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{value,configurable:true});
  };
}

// Boot the real UI with in-process service responses. Each test gets fresh module state.
async function dashboard(t,s,view,project='sample'){
  const set=browserGlobals(t),elements=new Map(),listeners={};
  const $=id=>{
    if(!elements.has(id))elements.set(id,{
      options:[],classList:{toggle(){},add(){},remove(){},contains:()=>true},
      querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false,setAttribute(){},
      replaceChildren(...children){this.options=children;this.innerHTML=''},
    });
    return elements.get(id);
  };
  const session={flowTab:view,codot_token:'fixture',codot_project:project};
  set('window',{location:{}});
  set('sessionStorage',{getItem:key=>session[key],setItem:(key,value)=>{session[key]=value}});
  set('localStorage',{getItem:()=>null});
  set('document',{getElementById:$,querySelector:$,querySelectorAll:()=>[],
    addEventListener(type,fn){listeners[type]=fn}});
  set('Option',class {constructor(label,value){this.textContent=label;this.value=value}});
  set('EventSource',class extends EventTarget {static OPEN=1;readyState=1});
  // Keep Node's timers intact. The successful manual retry clears the UI
  // timer, and outstanding HTTP cleanup still needs a real timer handle.
  const request=t.mock.method(globalThis,'fetch',async (url,{body})=>{
    const {pathname,searchParams}=new URL(url,'http://localhost');
    const {project_id,view,cursor}=Object.fromEntries(searchParams);
    if(pathname==='/api/state')return Response.json(s.getState(project_id,view,{cursor,limit:1}));
    if(pathname==='/api/detail'){
      try{return Response.json(s.taskDetail(JSON.parse(body)))}
      catch(err){return Response.json({error:err.code,message:err.message},{status:err.status})}
    }
    assert.fail('Unexpected dashboard request '+pathname);
  });
  await import('../ui/app.js?'+encodeURIComponent(t.name));
  await settle();
  return {$,request,click:listeners.click,keydown:listeners.keydown};
}

test('global stop reports pending confirmations even when inbox delivery fails',async t=>{
  const {s,create,send,config,root}=env(t);
  create('offline');
  send('offline','ACK');
  const {$,request}=await dashboard(t,s,'home');
  config.spoolDir=path.join(root,'unwritable-spool');
  fs.writeFileSync(config.spoolDir,'');
  const stop=async()=>{
    request.mock.mockImplementationOnce(async (url,{body})=>{
      assert.equal(url,'/api/stop-all');
      return Response.json(s.stopAll(JSON.parse(body).reason));
    });
    await $('btn-stop-all').onclick();
    return $('toast').textContent;
  };
  assert.equal(await stop(),'已提交 1 项停工请求，全局还有 1 条待确认');
  assert.ok(s.runtime.brief().spool_errors>0);
  assert.equal(await stop(),'没有新增停工请求，全局还有 1 条待确认');
});

test('overview lists each task once and keeps revisions and projects selectable',async t=>{
  const {s,pending,create}=env(t);
  pending('ready',{title:'Review <release>'});
  create('publish',{title:'Publish the client',depends_on:['ready']});
  const {$}=await dashboard(t,s,'home');
  const html=$('flow-content').innerHTML;
  // Leaving home cancels the scheduled refresh for the next review priority.
  $('flow-nav').onclick({target:{dataset:{view:'classic'}}});
  await settle();
  assert.equal(html.match(/Review &lt;release&gt;/g).length,1);
  assert.match(html,/data-task-id="ready" data-revision="1"/);
  assert.match(html,/data-task-id="publish" data-revision="1"/);
  assert.match(html,/data-project="sample"/);
  assert.match(html,/0 \/ 2 完成/);
  assert.match(html,/id="review-copy"/);
});

test('navigation icons switch views and keyboard task details release focus on Escape',async t=>{
  const {s,create}=env(t);
  create('keyboard');
  const {$,click,keydown}=await dashboard(t,s,'graph');
  const nav=$('flow-nav');
  assert.equal(nav.innerHTML.match(/data-view=/g).length,6);
  nav.onclick({target:{closest:()=>({dataset:{view:'classic'}})}});
  await settle();
  assert.match(nav.innerHTML,/data-view="classic"[^>]+aria-pressed="true"/);
  assert.match($('kanban-board').innerHTML,/role="button" tabindex="0"[^>]+data-task-id="keyboard"/);
  const card={
    matches:()=>true, closest:q=>q==='[data-task-id]'?card:null,
    getAttribute:key=>key==='data-task-id'?'keyboard':'1',
    click:()=>click({target:card}),
  };
  for(const key of ['Enter',' ']){
    keydown({key,target:card,preventDefault(){}});
    await settle();
    assert.equal($('app').inert,true);
    assert.match($('detail-title').textContent,/keyboard · r1/);
    keydown({key:'Escape'});
    assert.equal($('app').inert,false);
  }
});

test('a 503 on next or previous leaves history on the displayed page until a successful retry',async t=>{
  const {s,create}=env(t);
  for(const id of ['older','recent']){create(id);s.cancelTask(id)}
  const {$,request}=await dashboard(t,s,'classic');
  async function turn(direction,page,fail=false){
    if(fail)request.mock.mockImplementationOnce(async()=>Response.json({},{status:503}));
    $('history-'+direction).onclick();
    await settle();
    assert.equal($('sync-notice').hidden,!fail);
    assert.equal($('history-page').textContent,'历史第 '+page+' 页');
    assert.equal($('history-prev').disabled,page===1);
    assert.equal($('history-next').disabled,page===2);
    assert.match($('kanban-board').innerHTML,page===1?/recent/:/older/);
  }
  await turn('next',1,true);
  await turn('next',2);
  await turn('prev',2,true);
  await turn('prev',1);
});

test('truncated, incomplete or misrouted snapshots cannot advance the history cursor',async t=>{
  const {s,create}=env(t);
  for(const id of ['older','recent']){create(id);s.cancelTask(id)}
  const {$,request}=await dashboard(t,s,'classic','');
  const valid=s.getState(null,'classic',{limit:1});
  for(const bad of [
    new Response('{"tasks":['),
    Response.json({...valid,tasks:null}),
    Response.json({...valid,selected_project:'sample'}),
    Response.json(s.getState(null,'graph')),
  ]){
    request.mock.mockImplementationOnce(async()=>bad);
    await $('history-next').onclick();
    assert.equal($('sync-notice').hidden,false);
    $('history-toggle').onclick(); // A local redraw must still have the previous snapshot.
    assert.equal($('history-page').textContent,'历史第 1 页');
    assert.match($('kanban-board').innerHTML,/recent/);
  }
  await $('history-next').onclick();
  assert.equal($('history-page').textContent,'历史第 2 页');
  assert.match($('kanban-board').innerHTML,/older/);
});

test('an incomplete task response offers a retry and a late same-revision read cannot restore cancellation',async t=>{
  const {s,create}=env(t);
  create('repeat');
  const {$,request,click}=await dashboard(t,s,'graph');
  const target={closest:q=>q==='[data-task-id]'?target:null,getAttribute:key=>key==='data-task-id'?'repeat':'1'};
  const detail=s.taskDetail({task_id:'repeat'});
  for (const bad of [
    new Response('{"task":'),
    Response.json({}),
    Response.json({task:{...detail.task,project_id:'other'}}),
    Response.json({task:{...detail.task,revision:2}}),
    Response.json({...detail,recent:[{task_id:'repeat'}]}),
  ]) {
    request.mock.mockImplementationOnce(async()=>bad);
    click({target});
    await settle();
    assert.match($('detail-actions').innerHTML,/重新加载/);
    assert.doesNotMatch($('detail-actions').innerHTML,/CANCEL/);
  }
  const delayed=Promise.withResolvers(),old=Response.json(detail);
  request.mock.mockImplementationOnce(()=>delayed.promise);
  $('detail-retry').onclick();
  const signal=request.mock.calls.at(-1).arguments[1].signal;
  s.cancelTask('repeat');
  click({target});
  await settle();
  assert.ok(signal.aborted);
  assert.match($('detail-body').innerHTML,/已终止/);
  delayed.resolve(old);
  await settle();
  assert.match($('detail-body').innerHTML,/已终止/);
  assert.doesNotMatch($('detail-actions').innerHTML,/CANCEL/);
});

test('an old graph card cannot offer cancellation of the next revision until explicitly reopened',async t=>{
  const {s,pending,create}=env(t);
  pending('repeat');
  const {$,request,click}=await dashboard(t,s,'graph');
  const tag=$('flow-content').innerHTML.match(/<[^>]+data-task-id="repeat"[^>]*>/)?.[0];
  assert.ok(tag,'the graph has a clickable task');
  const attrs=Object.fromEntries([...tag.matchAll(/(data-[\w-]+)="([^"]*)"/g)].map(([,k,v])=>[k,v]));
  const target={closest:q=>q==='[data-task-id]'?target:null,getAttribute:key=>attrs[key]};
  const old=Response.json(s.taskDetail({task_id:'repeat'})),delayed=Promise.withResolvers();
  request.mock.mockImplementationOnce(()=>delayed.promise);
  click({target});
  s.cancelTask('repeat');
  create('repeat');
  click({target});
  await settle();
  assert.equal(JSON.parse(request.mock.calls.at(-1).arguments[1].body).revision,1);
  assert.match($('detail-body').textContent,/修订已变化/);
  assert.doesNotMatch($('detail-actions').innerHTML,/CANCEL/);
  $('detail-retry').onclick();
  await settle();
  assert.match($('detail-title').textContent,/repeat · r2/);
  assert.match($('detail-actions').innerHTML,/CANCEL/);
  delayed.resolve(old);
  await settle();
  assert.match($('detail-title').textContent,/repeat · r2/);
});

test('home renders a second review batch, graph retains cancelled nodes and performance distinguishes missing values',async t=>{
  const set=browserGlobals(t);
  let copied='';
  set('sessionStorage',{getItem:()=>null,setItem(){}});
  set('localStorage',{getItem:()=>null});
  set('document',{activeElement:null,querySelector:()=>({})});
  set('navigator',{clipboard:{writeText:async text=>{copied=text}}});
  const box={querySelector:()=>null,contains:()=>false};
  const elements={'flow-content':box,'flow-nav':{},app:{classList:{toggle(){}}},'btn-start':{}};
  const update=setupFlow({$:id=>elements[id],esc:String,labels:{},refresh(){},toast(){}});
  const base={codot_enabled:true,selected_project:'sample',projects:[{project_id:'sample',total:13,active:13,done:0}]};
  const items=Array.from({length:13},(_,i)=>({action:'DECIDE',id:'r'+i,project:'sample',r:2,review_rank:i+1,
    review_seq:10+i,title:'row',unlocks:[],priority_reason:'按等待时间'}));
  update({...base,view:'home',flow:{items,enabled:true,ready:[],seats:[],checkpoints:[],open:13}});
  assert.match(box.innerHTML,/剩余 1 项/);
  await box.onclick({target:{id:'review-copy'}});
  assert.doesNotMatch(copied,/"r12"/);
  await box.onclick({target:{id:'review-next'}});
  assert.match(box.innerHTML,/第 2 批/);
  await box.onclick({target:{id:'review-copy'}});
  assert.match(copied,/\["r12",2,22\]/);
  assert.doesNotMatch(copied,/"r0"/);
  const go=(view,flow)=>{
    elements['flow-nav'].onclick({target:{dataset:{view}}});
    update({...base,view,flow});
  };
  go('graph',{critical:['B'],graph:[
    {id:'A',project:'sample',status:'CANCELLED',r:1,title:'gone',weight:0,deps:[]},
    {id:'B',project:'sample',status:'QUEUED',r:1,title:'waiting',weight:1,deps:['A']},
  ]});
  assert.match(box.innerHTML,/上游已取消/);
  assert.match(box.innerHTML,/替换依赖/);
  assert.match(box.innerHTML,/data-task-id="A"/);
  go('performance',{metrics:{},profiles:[],models:[{model:'demo',results:1,tokens_reported:0,
    tokens:null,cost_reported:0,cost_usd:null}]});
  assert.match(box.innerHTML,/未上报/);
  assert.match(box.innerHTML,/未采样/);
});

test('dependencyImpact keeps cross-project queued dependents and integrates edges; codexUsage guards non-dir, zero fallback and empty rate_limits',async t=>{
  const {CodotStore}=await import('../src/core/store.mjs');
  const {CodotService}=await import('../src/core/service.mjs');
  const {dependencyImpact}=await import('../src/core/dashboard.mjs');
  const {CodexUsageScanner}=await import('../src/core/codexUsage.mjs');
  const {loadOrCreateConfig}=await import('../src/core/config.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-pr3-reg-'));
  const wsA=path.join(dir,'a'), wsB=path.join(dir,'b');
  fs.mkdirSync(wsA,{recursive:true}); fs.mkdirSync(wsB,{recursive:true});
  const cfg=loadOrCreateConfig({dataDir:path.join(dir,'data'),workspaceRoot:wsA,projectId:'alpha',port:0});
  const store=new CodotStore(cfg.dbPath,cfg);
  const s=new CodotService(cfg,store,{codexUsageOptions:{sessionsDir:path.join(dir,'empty')}});
  t.after(()=>{
    s.stopBackgroundLoop();
    store.close();
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  });
  s.setWorkspace({project_id:'beta',workspace_root:wsB,make_default:false});
  s.createTask({project_id:'alpha',task_id:'a1',objective:'alpha base',assignees:['worker-2'],allowed_paths:['a']});
  s.createTask({project_id:'beta',task_id:'b1',objective:'beta depends on alpha',assignees:['worker-3'],depends_on:['a1'],allowed_paths:['b']});
  s.createBatch([
    {project_id:'alpha',task_id:'i1',objective:'in1',assignees:['worker-4'],allowed_paths:['i1']},
    {project_id:'alpha',task_id:'i2',objective:'in2',assignees:['worker-5'],allowed_paths:['i2']},
    {project_id:'alpha',task_id:'build',objective:'merge',integrates:['i1','i2'],allowed_paths:['dist']},
  ]);
  const scoped=dependencyImpact(store,'alpha');
  assert.deepEqual(scoped.waiting.get('a1'),['b1']);
  assert.deepEqual(scoped.waiting.get('i1'),['build']);
  const notDir=path.join(dir,'not-a-dir');
  fs.writeFileSync(notDir,'file');
  const bad=new CodexUsageScanner(cfg,{sessionsDir:notDir}).getSummary({force:true});
  assert.equal(bad.available,false);
  const sess=path.join(dir,'sessions');
  fs.mkdirSync(sess,{recursive:true});
  const ts=new Date().toISOString();
  fs.writeFileSync(path.join(sess,'s.jsonl'),
    JSON.stringify({timestamp:ts,type:'event_msg',payload:{type:'token_count',rate_limits:{},info:{total_token_usage:{input_tokens:0,output_tokens:0,total_tokens:0}}}})+'\n');
  const sum=new CodexUsageScanner(cfg,{sessionsDir:sess}).getSummary({force:true});
  assert.equal(sum.all_time.calls,0);
  assert.equal(sum.rate_limits,null);
});
