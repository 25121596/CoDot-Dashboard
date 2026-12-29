// Local projections of existing evidence. Only service.submitReview changes a verdict.
import { dependencyImpact } from './dashboard.mjs';

const compare=(a,b)=>a.created_at.localeCompare(b.created_at)||(a.task_id<b.task_id?-1:1);
const firstStage=t=>t.status==='PENDING_REVIEW';
const activeBuild=t=>['RUNNING','ASSIGNED'].includes(t?.status);
const validClaim=(r,now)=>!!r&&!r.released&&r.expires>now;

export class ReviewDesk {
  constructor(service) {
    this.service=service;
    const store=this.store=service.store;
    const db=store.db;
    this.head=db.prepare(`SELECT seq,timestamp,sender,recipients_json FROM messages
      WHERE task_id=? AND revision=? AND type=? ORDER BY seq DESC LIMIT 1`);
    this.independent=db.prepare(`SELECT seq,timestamp,sender FROM messages WHERE task_id=? AND revision=?
      AND type='REVIEW' AND sender!='commander' ORDER BY seq DESC LIMIT 1`);
    this.claim=db.prepare('SELECT expires,released FROM review_claims WHERE task_id=? AND revision=? AND seat=?');
    this.body=db.prepare('SELECT payload_json FROM messages WHERE seq=?');
    this.pending=db.prepare(`SELECT task_id,revision,status,project_id,reviewer_id,updated_at FROM tasks
      WHERE status IN ('PENDING_REVIEW','PENDING_FINAL') AND (? IS NULL OR project_id=?)`);
  }

  tray(){
    const rows=this.store.db.prepare("SELECT task_id,revision FROM tasks WHERE status='PENDING_FINAL'").all();
    let oldest;
    for(const t of rows){
      const row=this.last(t,'REVIEW');
      if(row&&(!oldest||row.seq<oldest.seq))oldest=row;
    }
    return {pending_final:rows.length,oldest_final_seq:oldest?.seq||0,
      oldest_final_age_ms:oldest?Math.max(0,Date.now()-Date.parse(oldest.timestamp))||0:0};
  }

  last(t,type) {return this.head.get(t.task_id,t.revision,type)}
  content(row) {return row?JSON.parse(this.body.get(row.seq).payload_json):{}}
  claimed(t,now=Date.now()) {
    return validClaim(this.claim.get(t.task_id,t.revision,t.reviewer_id),now);
  }
  current(t,req=this.last(t,'REVIEW_REQUEST')) {
    return firstStage(t)&&!!req&&JSON.parse(req.recipients_json).includes(t.reviewer_id)
      &&this.store.isReviewHead(t);
  }
  flags(t,now=Date.now()){
    const first=firstStage(t);
    const since=this.last(t,first?'RESULT':'REVIEW');
    return {waiting_since:Date.parse(since?.timestamp||t.updated_at)||null,
      claimed:first&&this.claimed(t,now),ready_for_review:first&&this.current(t)};
  }

  assignment(t) {
    const issued=this.service.ledger.assigned(t.task_id,t.revision);
    if(issued)return issued;
    const queued=this.store.db.prepare('SELECT request FROM pool_jobs WHERE task_id=? AND revision=?')
      .get(t.task_id,t.revision);
    return queued && JSON.parse(queued.request).payload;
  }

  // Both the inbox and the full detail view read the same revision. A final
  // decision or a string of reminders must not displace the independent review.
  packet(t,{full=false,assignment=this.assignment(t)}={}) {
    let truncated=false;
    const text=(value,n=480)=>{
      const s=String(value||'');
      if(full||s.length<=n)return s;
      truncated=true;
      return s.slice(0,n)+'…';
    };
    const list=values=>{
      if(!Array.isArray(values))return [];
      if(full)return values;
      if(values.length>6)truncated=true;
      return values.slice(0,6).map(x=>text(x,180));
    };
    const source=this.last(t,'RESULT');
    const result=this.store.resultPayload ? this.store.resultPayload(t)||{} : this.content(source);
    const contributions=this.store.resultPayload ? result.contributions||[]
      : source?[{...result,seq:source.seq,at:source.timestamp,seat:source.sender}]:[];
    const latest=contributions.at(-1);
    const row=this.last(t,'REVIEW');
    const first=row?.sender==='commander'?this.independent.get(t.task_id,t.revision):row;
    const review=this.content(first);
    const final=row?.sender==='commander'?this.content(row):undefined;
    const manifest=this.service.ledger.get(t.task_id,t.revision)?.manifest;
    const hasEvidence=[result.evidence,review.evidence,final?.evidence]
      .some(v=>typeof v==='string'&&v.trim())||!!manifest?.outputs?.length;
    const packet={task_id:t.task_id,project_id:t.project_id,revision:t.revision,status:t.status,
      title:text(t.title,120),objective:text(t.objective),acceptance:list(t.acceptance),
      author:t.author_id,reviewer:t.reviewer_id,result_seq:latest?.seq,
      require_evidence:assignment?.require_evidence===true,missing_evidence:!hasEvidence,
      artifacts:list(result.artifacts||t.artifacts),evidence:text(source?result.evidence:t.evidence,800),
      risks:text(result.risks??(!t.last_review_by?t.risks:''))};
    if(manifest?.parents?.length){
      packet.parents=full?manifest.parents:manifest.parents.slice(0,6);
      if(packet.parents.length<manifest.parents.length)truncated=true;
    }
    if(firstStage(t)){
      const req=this.last(t,'REVIEW_REQUEST');
      packet.request_seq=req?.seq;
      packet.claimed=this.claimed(t);
      packet.waiting_since=Date.parse(source?.timestamp);
    }else if(row){
      packet.review_seq=row.seq;
      if(first)packet.first_review={from:first.sender,verdict:review.verdict,issues:list(review.issues),
        evidence:text(review.evidence),notes:review.notes!==review.evidence?text(review.notes):undefined};
      packet.waiting_since=Date.parse(row.timestamp);
    }
    if(full){
      packet.results=contributions.map(({seat,at,seq,task_url,model_usage,evidence,artifacts,risks})=>
        ({from:seat,at,seq,task_url,model_usage,evidence,artifacts,risks}));
      packet.model_usage=latest?.model_usage;
      packet.task_url=latest?.task_url;
      packet.result_at=latest?.at;
      packet.result_sender=latest?.seat;
      packet.first_review_seq=first?.seq;
      if(final)packet.commander_review=final;
    }
    if(truncated)packet.truncated=true;
    return packet;
  }

  // Share the exact same evidence sequence, cutoff and tie breakers with the
  // dashboard. No raw proof needs to be read until the commander opens a batch.
  orderFinals(finals, impact, now=Date.now()) {
    const rows=finals.map(t=>{
      const review=this.last(t,'REVIEW');
      const at=Date.parse(review?.timestamp||t.updated_at)||0;
      const n=impact.waiting.get(t.task_id)?.length||0;
      const cutoff=at+120000;
      const overdue=at>0 && now>=cutoff;
      return {id:t.task_id,review_seq:review?.seq,waiting_since:at||null,
        waiting_dependents:n,decision_ready:impact.ready.get(t.task_id)?.length||0,
        priority_reason:overdue?'已等至少 2 分钟':n?'有后继等待':'按等待时间',
        overdue,priority_at:!overdue&&at?cutoff:undefined};
    });
    rows.sort((a,b)=>Number(b.overdue)-Number(a.overdue)||
      (a.overdue?0:b.waiting_dependents-a.waiting_dependents)||
      (a.waiting_since??Infinity)-(b.waiting_since??Infinity)||a.id.localeCompare(b.id));
    return rows.map((row,index)=>({...row,review_rank:index+1}));
  }

  // Reading the desk is independent of the event cursor. An older pending decision
  // is still visible after a reconnect or a checkpoint taken ahead of its event.
  read({seat,project_id=null,limit=12,claim=false,task_ids}){
    const commander=seat==='commander';
    const result={seat,enabled:this.store.isCodotEnabled(),items:[],total:0};
    if(!result.enabled)return result;
    const rows=this.pending.all(project_id,project_id);
    if(commander){
      const finals=rows.filter(t=>t.status==='PENDING_FINAL'&&(!task_ids||task_ids.includes(t.task_id)));
      result.pending_first=rows.filter(firstStage).length;
      result.total=finals.length;
      if(!finals.length)return result;
      const ordered=this.orderFinals(finals,dependencyImpact(this.store,project_id));
      result.items=ordered.slice(0,limit).map(({id,...rank})=>({
        ...this.packet(this.store.getTask(id)),...rank}));
      result.remaining=result.total-result.items.length;
    }else{
      const own=rows.filter(t=>firstStage(t)&&t.reviewer_id===seat);
      result.total=own.length;
      const head=own.find(t=>this.current(t));
      if(!head)return result;
      const t=this.store.getTask(head.task_id);
      const req=this.last(t,'REVIEW_REQUEST');
      if(claim)result.claim=this.service.claimReview({seat,task_id:t.task_id,revision:t.revision,request_seq:req.seq});
      result.items=[this.packet(t)];
      const bundle=this.content(req).bundle;
      if(bundle)result.bundle=bundle;
    }
    return result;
  }

  // The build may take minutes. Let one otherwise idle independent reader see
  // immutable input revisions early, with no lease, approval or write permission.
  previewSeat(build,seat){
    if(!activeBuild(build)||!this.store.isCodotEnabled()||this.store.speed().mode!=='turbo')return;
    const group=this.store.reviewGroups().get(build.task_id);
    if(!group||group.build.task_id!==build.task_id||!group.tasks.length)return;
    const expected=this.service.ledger.assigned(build.task_id,build.revision)?.integrates;
    if(expected?.length!==group.tasks.length||group.tasks.some(t=>!firstStage(t)))return;
    const excludeIds=[build,...group.tasks].flatMap(t=>this.store.participants(t));
    const loads=this.store.getReviewerLoadMap();
    const onlineOnly=[build,...group.tasks].some(t=>this.store.requiresOnlineReview(t));
    const reader=this.store.selectReviewerPool({maxReviewers:6,excludeIds,onlineOnly})
      .find(a=>(!seat||seat===a.id)&&!loads.has(a.id)&&a.activity_scope==='IDLE');
    if(reader)return {id:reader.id,tasks:group.tasks};
  }
  previewOpen(){
    // A previously busy independent reader may become free partway through a build.
    if(!this.store.isCodotEnabled()||this.store.speed().mode!=='turbo')return;
    const jobs=this.store.db.prepare(`SELECT t.task_id FROM tasks t
      JOIN pool_jobs p ON p.task_id=t.task_id AND p.revision=t.revision
      WHERE t.status IN ('ASSIGNED','RUNNING') AND json_array_length(p.request,'$.payload.integrates')>0
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.task_id=t.task_id AND m.revision=t.revision AND m.type='REVIEW_PREVIEW')`).all();
    for(const job of jobs)this.preview(this.store.getTask(job.task_id));
  }
  preview(build){
    const reader=this.previewSeat(build);
    if(!reader)return;
    const inputs=reader.tasks.sort(compare).map(t=>{
      const {task_id,revision,acceptance,artifacts,evidence,risks,truncated,result_seq}=this.packet(t);
      return {task_id,revision,result_seq,acceptance,artifacts,evidence,risks,truncated};
    });
    this.service.notify(build,'REVIEW_PREVIEW',[reader.id],{inputs,read_only:true,
      summary:'构建中，可只读预阅输入。正式工作优先。收到最新 REVIEW_REQUEST 并核对最终构建后才能审批。'},build.revision);
  }

  validNotice(m,t,now=Date.now()){
    if(!t||t.revision!==m.revision||!this.store.isCodotEnabled())return false;
    if(m.type==='REVIEW_PREVIEW')return !!this.previewSeat(t,m.to[0]);
    if(m.type==='REVIEW_NUDGE'){
      const req=this.last(t,'REVIEW_REQUEST');
      return req?.seq===m.payload.request_seq&&m.to.includes(t.reviewer_id)&&this.current(t,req)&&!this.claimed(t,now);
    }
    return m.type==='FINAL_REMINDER'&&t.status==='PENDING_FINAL'&&this.last(t,'REVIEW')?.seq===m.payload.review_seq
      &&this.last(t,'FINAL_REMINDER')?.seq===m.seq;
  }

  remind(now=Date.now()){
    if(!this.store.isCodotEnabled())return;
    const turbo=this.store.speed().mode==='turbo';
    const projects=new Map();
    for(const t of this.pending.all(null,null)){
      if(firstStage(t)){
        if(t.reviewer_id==='waiting'||this.claimed(t,now))continue;
        const req=this.last(t,'REVIEW_REQUEST');
        if(!req||now-Date.parse(req.timestamp)<(turbo?20000:45000)||!this.current(t,req))continue;
        if(this.last(t,'REVIEW_NUDGE')?.seq>req.seq)continue;
        this.service.notify(this.store.getTask(t.task_id),'REVIEW_NUDGE',[t.reviewer_id],{
          request_seq:req.seq,summary:'首验尚未认领，请核对当前请求，已处理勿重复。'},req.seq);
      }else{
        const review=this.last(t,'REVIEW');
        if(!review)continue;
        const age=now-Date.parse(review.timestamp);
        if(!projects.has(t.project_id))projects.set(t.project_id,[]);
        projects.get(t.project_id).push({t,review,age});
      }
    }
    for(const pending of projects.values()){
      const {t,review,age}=pending.sort((a,b)=>b.age-a.age||a.review.seq-b.review.seq)[0];
      const tier=age>=(turbo?120000:240000)?2:age>=(turbo?30000:60000)?1:0;
      if(!tier)continue;
      const prior=this.last(t,'FINAL_REMINDER');
      if(prior&&prior.seq>review.seq&&this.content(prior).tier>=tier)continue;
      this.service.notify(this.store.getTask(t.task_id),'FINAL_REMINDER',['commander'],{
        review_seq:review.seq,tier,count:pending.length,
        summary:`该项目有 ${pending.length} 项待终审，请用 codot_review_inbox 核验证据后逐项决定。`},
        review.seq+'-'+tier);
    }
  }
}
