// Projections of the existing message log. Never synthesize receipts or approvals.
const cache = new WeakMap();
const live = t => !['DONE','CANCELLED'].includes(t.status);
export const median = v => {
  if (!v.length) return null;
  const a=[...v].sort((a,b)=>a-b);
  return Math.round((a[(a.length-1)>>1]+a[a.length>>1])/2);
};
export function kind(p) {
  return String(p.kind || (p.integrates?.length?'integration':p.precheck_of?'precheck':p.required_tags?.[0]||'general')).slice(0,48);
}

// Distinguish negotiated effort and exact model even when names contain slashes.
export const sampleKey=p=>JSON.stringify([kind(p),Number(p.difficulty||3),p.model||'native',p.effort||'']);
function recent(samples,key){
  const group=samples.get(key)||[], out=[];
  for(let i=group.length-1;i>=0&&out.length<120;i--)if(!group[i].cancelled)out.push(group[i]);
  return out;
}

export function history(store) {
  const seq=store.getLatestSeq();
  const old=cache.get(store);
  if (old?.seq===seq) return old;
  const rows=store.db.prepare(`SELECT task_id,revision,project_id,type,sender,timestamp,recipients_json,payload_json,source
    FROM messages WHERE type IN ('ASSIGN','ACK','RESULT','BLOCKED','REVIEW_REQUEST','REVIEW','CANCEL')
    AND seq>? ORDER BY seq`).all(old?.seq||0);
  const index=old?.index||new Map();
  const records=old?.records||[];
  const samples=old?.samples||new Map();
  for(const row of rows){
    const key=row.task_id+'#'+row.revision;
    const at=Date.parse(row.timestamp);
    if (!Number.isFinite(at)) continue;
    const p=JSON.parse(row.payload_json);
    if(row.type==='ASSIGN'){
      const seats=JSON.parse(row.recipients_json);
      if (row.source==='selftest'||seats.length!==1||seats[0]==='relay'||String(p.title||'').startsWith('Self-Test Loopback')) continue;
      const record={id:row.task_id,r:row.revision,project:row.project_id,seat:seats[0],kind:kind(p),
        level:Number(p.difficulty||3),assigned:at,model:p.model||'native',effort:p.effort};
      records.push(record);
      index.set(key,record);
      const bucket=sampleKey(p);
      if(!samples.has(bucket))samples.set(bucket,[]);
      samples.get(bucket).push(record);
      continue;
    }
    const x=index.get(key);
    if (!x || at<x.assigned || x.cancelled || x.final) continue;
    if(row.type==='CANCEL') x.cancelled=at;
    if(row.type==='REVIEW_REQUEST') x.request??=at;
    if(row.type==='REVIEW'){
      if(row.sender==='commander'){x.final=at;x.verdict=p.verdict}
      else {x.first=at;x.initial=p.verdict;x.reviewer=row.sender}
    }
    if(row.sender!==x.seat||x.result||x.blocked)continue;
    if(row.type==='ACK')x.ack=at;
    if(row.type==='BLOCKED')x.blocked=at;
    if(row.type==='RESULT'){
      x.result=at;x.evidence=!!(p.artifacts?.length || p.evidence);
      x.tokens=Math.max(0,Number(p.model_usage?.total_tokens)||0);
      x.cost=Math.max(0,Number(p.model_usage?.cost_usd)||0);
    }
  }
  const info={seq,records,samples,index};
  cache.set(store,info);
  return info;
}
export function metrics(rows,withStages=false) {
  const stages={};
  const times=(key,a,b)=>{
    const values=rows.filter(x=>x[a]!=null && x[b]>=x[a]).map(x=>x[b]-x[a]);
    const mid=median(values);
    if(withStages){
      const n=values.length;
      // Nearest-rank P90. Missing transitions do not count as zero time.
      stages[key]={n,p50_ms:mid,p90_ms:n?values.sort((x,y)=>x-y)[Math.ceil(n*.9)-1]:null};
    }
    return mid;
  };
  const reviewed=rows.filter(x=>x.initial);
  return {assignments:rows.length,results:rows.filter(x=>x.result).length,blocked:rows.filter(x=>x.blocked).length,
    reviewed:reviewed.length,passed:reviewed.filter(x=>x.initial==='PASS').length,
    rework:rows.filter(x=>x.verdict==='REWORK').length, evidence:rows.filter(x=>x.evidence).length,
    ack_ms:times('ack','assigned','ack'),work_ms:times('work','ack','result'),
    notify_ms:times('notify','result','request'),review_ms:times('review','request','first'),decision_ms:times('decision','first','final'),
    ...(withStages?{stages}:{}),
    tokens:rows.reduce((s,x)=>s+(x.tokens||0),0),cost_usd:rows.reduce((s,x)=>s+(x.cost||0),0)};
}

// Same kind, difficulty, model and effort only. A small, shrunk tie breaker, never an eligibility rule.
export function estimate(store,p) {
  const rows=recent(history(store).samples,sampleKey(p));
  const baseline=metrics(rows);
  const scores=new Map();
  for (const id of new Set(rows.map(x=>x.seat))) {
    const m=metrics(rows.filter(x=>x.seat===id));
    if (m.reviewed<3 || !m.work_ms || !baseline.work_ms) continue;
    const time=Math.max(-1,Math.min(1,Math.log2(baseline.work_ms/m.work_ms)));
    const response=Math.max(-1,Math.min(1,Math.log2((1+baseline.ack_ms)/(1+m.ack_ms))));
    const quality=(m.passed+2)/(m.reviewed+4)-(baseline.passed+2)/(baseline.reviewed+4);
    const score=(time*.35+response*.1+quality*.55-(m.blocked+m.rework)/m.assignments*.25+
      (m.evidence/Math.max(1,m.results)-1)*.1)*m.reviewed/(m.reviewed+6);
    scores.set(id,{score:Math.round(score*100)/100,n:m.reviewed});
  }
  return {scores,duration:baseline.work_ms||null};
}

export function plan(store,tasks) {
  const nodes=new Map();
  if(!tasks.length)return nodes;
  // Drive the join from selected IDs to avoid parsing closed jobs for the live queue.
  const rows=store.db.prepare(`SELECT p.task_id,p.revision,p.request,p.reason,p.queued_at
    FROM json_each(?) j CROSS JOIN pool_jobs p ON p.task_id=j.value`)
    .all(JSON.stringify(tasks.map(t=>t.task_id)));
  const jobs=new Map(rows.map(j=>[j.task_id,j]));
  const {samples}=history(store);
  const durations=new Map();
  for(const t of tasks){
    const j=jobs.get(t.task_id),p=j?.revision===t.revision?JSON.parse(j.request).payload:{};
    const deps=[...new Set([...(p.depends_on||[]),...(p.integrates||[]).map(x=>x.task_id),p.precheck_of].filter(Boolean))];
    const bucket=sampleKey(p);
    if(!durations.has(bucket))durations.set(bucket,metrics(recent(samples,bucket)).work_ms);
    const duration=p.estimate_min?Math.round(p.estimate_min*60000):durations.get(bucket);
    nodes.set(t.task_id,{id:t.task_id,title:t.title,project:t.project_id,status:t.status,r:t.revision,
      deps,children:[],kind:kind(p),duration,weight:live(t)?(duration||180000):0,
      reason:t.status==='QUEUED'?j?.reason:undefined,model:p.model||'native',queued:j?.queued_at});
  }
  for (const n of nodes.values())for(const id of n.deps)nodes.get(id)?.children.push(n.id);
  // Reverse topological pass. Store just one successor per node so a long
  // chain takes linear space and does not consume the JavaScript call stack.
  const pending=new Map(), leaves=[];
  for(const n of nodes.values()){
    n.cost=n.weight;
    if(!n.weight)continue;
    const count=n.children.filter(id=>nodes.get(id).weight).length;
    pending.set(n.id,count);
    if(!count)leaves.push(n);
  }
  for(let i=0;i<leaves.length;i++){
    const child=leaves[i];
    for(const id of child.deps){
      const parent=nodes.get(id);
      if(!parent?.weight)continue;
      if(child.cost+parent.weight>parent.cost){
        parent.cost=child.cost+parent.weight;
        parent.next=child.id;
      }
      pending.set(id,pending.get(id)-1);
      if(!pending.get(id))leaves.push(parent);
    }
  }
  return nodes;
}

function chartData(nodes){
  let head;
  for(const n of nodes.values())if(n.weight&&(!head||n.cost>head.cost))head=n;
  const critical=[];
  for(let n=head;n;n=nodes.get(n.next))critical.push(n.id);
  return {critical,graph:Array.from(nodes.values(),({next,...node})=>node)};
}

function statsFor(timeline,seats){
  const models=new Map();
  for(const row of timeline){
    if(!models.has(row.model))models.set(row.model,[]);
    models.get(row.model).push(row);
  }
  return {metrics:metrics(timeline,true),
    profiles:seats.map(a=>({id:a.id,...metrics(timeline.filter(x=>x.seat===a.id && !x.cancelled))})),
    models:Array.from(models,([model,rows])=>({model,...metrics(rows)}))};
}

export function overview(service,project,full=false,view=null) {
  const store=service.store;
  if(view==='proof')return {evidence:service.ledger.list(project)};
  const seats=service.presence();
  const result={next_seq:store.getLatestSeq(),enabled:store.isCodotEnabled(),mode:store.speed().mode,
    ready:seats.filter(a=>a.state==='READY').map(a=>a.id),lost:seats.filter(a=>a.state==='LOST').map(a=>a.id)};
  if(view==='delta'){
    result.open=store.countOpenTasks(project);
    return result;
  }
  let timeline;
  if(full&&(!view||view==='time'||view==='performance')){
    const {records}=history(store);
    timeline=project?records.filter(x=>x.project===project):records;
    if(view==='time')return {seats,timeline:timeline.slice(-150)};
    if(view==='performance')return statsFor(timeline,seats);
  }
  const tasks=store.listTaskSummaries(project,full&&(!view||view==='graph'));
  const nodes=plan(store,tasks);
  if(view==='graph')return chartData(nodes);
  const queue=tasks.filter(live).map(t=>{
    const n=nodes.get(t.task_id);
    const unlocks=n.children.filter(id=>nodes.get(id).status==='QUEUED');
    const action=t.status==='PENDING_FINAL'?'DECIDE':t.status==='BLOCKED'?'UNBLOCK':
      t.status==='PENDING_REVIEW'?'REVIEW':t.status==='QUEUED'?'WAIT':t.status==='ASSIGNED'?'ACK':'WORK';
    return {id:n.id,r:t.revision,project:t.project_id,title:t.title.slice(0,80),action,status:t.status,
      ...(['REVIEW','DECIDE'].includes(action)?service.reviews.flags(t):{}),
      owner:action==='REVIEW'?t.reviewer_id:action==='DECIDE'?'commander':t.assignees.join(','),
      verdict:t.last_review_verdict||undefined,unlocks,reason:n.reason|| (action==='UNBLOCK'?t.risks?.slice(0,160):undefined),
      rank:({DECIDE:6,UNBLOCK:5,REVIEW:4,ACK:3,WORK:2,WAIT:1})[action],cost:n.cost};
  }).sort((a,b)=>b.rank-a.rank||b.unlocks.length-a.unlocks.length||b.cost-a.cost);
  result.open=queue.length;
  result.items=queue.slice(0,full?queue.length:12).map(({rank,cost,...x})=>x);
  if(!full)return result;
  result.spool_errors=store.db.prepare('SELECT count(*) n FROM deliveries').get().n;
  const home={...result,seats,checkpoints:service.checkpoints(project)};
  if(view==='home')return home;
  return {...home,...chartData(nodes),...statsFor(timeline,seats),timeline:timeline.slice(-150),
    evidence:service.ledger.list(project)};
}
