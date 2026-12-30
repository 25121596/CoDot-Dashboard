import { overview } from './flow.mjs';
import { Ledger } from './ledger.mjs';
import crypto from 'node:crypto';

const workers=store=>store.listAgents().filter(a=>['worker','reviewer'].includes(a.role));
const active=t=>['ASSIGNED','RUNNING','REWORK'].includes(t.status);
export class Runtime {
  constructor(service){
    this.service=service;
    this.store=service.store;
    this.clients=new Map();
    this.watches=new Map();
    this.db=this.store.db;
    this.ledger=new Ledger(this.store,service.config.dataDir);
    this.db.exec(`CREATE TABLE IF NOT EXISTS checkpoints(
      project TEXT PRIMARY KEY, seq INTEGER, updated TEXT, data TEXT
    );`);
    // Persist only a session fingerprint. A restored heartbeat proves ownership
    // for renewal, but never advertises a live worker after restarting.
    for(const {id} of workers(this.store)){
      const client=JSON.parse(this.store.getMeta('presence:'+id,'null'));
      if(client)this.clients.set(id,{...client,dormant:true});
      else {
        const seen=Number(this.store.getMeta('pulse:'+id,'0'));
        const model=this.store.getMeta('runner:'+id,'native');
        if(seen||model!=='native')this.clients.set(id,{model,seen,dormant:true});
      }
    }
    this.activeSeat=this.db.prepare(`SELECT task_id FROM tasks
      WHERE status IN ('ASSIGNED','RUNNING','REWORK')
        AND EXISTS (SELECT 1 FROM json_each(assignees_json) WHERE value=?)
      ORDER BY updated_at DESC LIMIT 1`);
    this.retryAfter=0;
    this.store.links=()=>this.links();
  }

  links(){
    const now=Date.now();
    const stopping = this.store.stops.seats();
    return new Map(workers(this.store).map(a=>{
      const c=this.clients.get(a.id);
      const model=c?.model||'native';
      // Long polling is an alternative for native seats only. A poll is never
      // evidence that a dedicated external process is listening.
      const waiting=model==='native' && this.service.waiters.has(a.id);
      const watch=model==='native'?this.watches.get(a.id):null;
      const seen=Math.max(c?.seen||0,watch||0);
      const connected=!c?.sleeping&&(waiting||!!c&&!c.dormant&&now-c.seen<45000);
      const lost=!connected&&seen&&(!watch||now-seen>=45000);
      const executing=['ASSIGNED','RUNNING','REWORK'].includes(a.status);
      const state=stopping.has(a.id)?'STOPPING':c?.sleeping?'SLEEPING':lost?'LOST':
        a.status==='REVIEWING'?'REVIEWING':executing?(a.status==='ASSIGNED'?'RECOVERING':'EXECUTING'):
        a.activity_scope!=='IDLE'?'BUSY':connected?'READY':seen?'ONLINE':'UNKNOWN';
      return [a.id,{id:a.id,state,model,seen:seen||null,connected,remote:c?.remote||false,
        effort:c?.effort||null,task:a.current_task_id}];
    }));
  }

  pulse({seat,session,model='native',remote=false,effort=null,sleep=false},source='api') {
    const agent=workers(this.store).find(a=>a.id===seat);
    if(!agent)throw Error('Unknown seat');
    if(typeof model!=='string'||!model.trim()||model.length>100)throw Error('Invalid model');
    if(session!=null && (typeof session!=='string'||!session||session.length>128))throw Error('Invalid session');
    const now=Date.now(), old=this.clients.get(seat);
    if(source==='spool' && old && old.model!=='native')throw Error('Dedicated runner');
    // Only a fresh registration may replace a released or expired lease.
    // Delayed messages carrying an older session never acquire a new lease.
    const fingerprint=id=>crypto.createHash('sha256').update(id).digest('hex');
    if(session && (old?.hash!==fingerprint(session)||old.sleeping&&!sleep))
      throw Error('Stale session; register without a session to reconnect');
    const fileRenewal=source==='spool' && old?.source==='spool';
    if(old?.hash&&!old.sleeping&&old.seen+45000>now&&!session&&!fileRenewal)
      throw Error('Seat already connected');

    const assignment=()=>{
      const id=this.activeSeat.get(seat)?.task_id;
      return id?this.store.getTask(id):null;
    };
    let task=assignment();
    let payload=task&&this.ledger.assigned(task.task_id,task.revision);
    if(task){
      if((payload?.model||'native')!==model)throw Error('Finish the current assignment before switching models');
      if(remote && payload?.allow_remote!==true)throw Error('Remote processing was not authorized');
      if(payload?.effort && payload.effort!==effort)throw Error('Incompatible reasoning effort');
    }
    if((remote||model!=='native') && agent.status==='REVIEWING')throw Error('Seat is reviewing');
    const id=session||(fileRenewal&&old.session)||crypto.randomUUID();
    const changed=!old||old.dormant||old.sleeping!==!!sleep||old.seen+45000<=now||
      model!==old.model||old.remote!==!!remote||old.effort!==effort;
    const next={model,remote:!!remote,effort,seen:now,sleeping:!!sleep,source,
      hash:id===old?.session?old.hash:fingerprint(id)};
    const persist=changed||old.hash!==next.hash||now-old.saved>=15000;
    if(persist)this.store.setMeta('presence:'+seat,JSON.stringify(next));
    this.clients.set(seat,{...next,session:id,saved:persist?now:old.saved});
    if(changed){
      this.service.routeReviews();this.service.dispatchPool();
      this.service.emit('event',{kind:'agent'});
      // The first live pulse can immediately admit an online-only assignment.
      if(!task&&!sleep){
        task=assignment();
        payload=task&&this.ledger.assigned(task.task_id,task.revision);
      }
    }
    const reply={session:id,enabled:this.store.isCodotEnabled(),renew_ms:15000};
    const holds = this.store.pendingStops().filter(h=>h.seat===seat);
    if (holds.length) {
      reply.pending_stops = holds.map(({task_id,revision,project_id,seat})=>({task_id,revision,project_id,seat}));
      return reply;
    }
    if(!reply.enabled||sleep)return reply;
    if(task) {
      this.store.assertWorkspace(task);
      if (task.assignees.length>1 && this.store.hasResult(task,seat)) {
        reply.waiting_for_team={task_id:task.task_id,revision:task.revision};
        return reply;
      }
      if((payload?.model||'native')!==model)throw Error('Model mismatch');
      reply.job={id:task.task_id,revision:task.revision,status:task.status,project:task.project_id,
        ...(task.assignees.length>1?{assignees:task.assignees,delivery_mode:'all_assignees'}:{}),
        objective:task.objective,progress:task.evidence,artifacts:task.artifacts,effort:payload?.effort,
        resume:payload?.resume,allow_remote:payload?.allow_remote===true,acceptance:task.acceptance};
    }
    return reply;
  }

  checkpoint({project_id,goal,decisions,next,after_seq}) {
    if(!this.store.listProjects().some(p=>p.project_id===project_id))throw Error('Unknown project');
    const prior=this.checkpoints(project_id)[0]||{};
    const data={};
    for(const [k,v] of Object.entries({goal,decisions,next}))data[k]=String(v??prior[k]??'').slice(0,2000);
    const seq=after_seq??this.store.getLatestSeq();
    if(!Number.isSafeInteger(seq)||seq<0||seq>this.store.getLatestSeq())throw Error('Invalid checkpoint cursor');
    this.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?,?,?)')
      .run(project_id,seq,new Date().toISOString(),JSON.stringify(data));
    this.service.emit('event',{kind:'agent'});
    return this.checkpoints(project_id)[0];
  }
  checkpoints(project){
    return this.db.prepare('SELECT * FROM checkpoints ORDER BY updated DESC').all()
      .filter(x=>!project||project===x.project).map(({data,...r})=>({...r,...JSON.parse(data)}));
  }
  brief({project_id,after_seq,limit=12,resume=false}={}){
    const out=overview(this.service,project_id,false,!resume&&after_seq!=null?'delta':null);
    out.pending_stops=this.service.pendingStops(project_id);
    const max=Math.min(50,Math.max(1,Math.floor(Number(limit)||12)));
    if(resume){
      const checkpoints=this.checkpoints(project_id);
      out.checkpoints=checkpoints;
      if(project_id)after_seq??=checkpoints[0]?.seq;
      out.recent=this.db.prepare(`SELECT task_id id,revision r,title,artifacts_json FROM tasks
        WHERE status='DONE' ${project_id?'AND project_id=?':''} ORDER BY updated_at DESC,task_id DESC LIMIT 5`)
        .all(...(project_id?[project_id]:[]))
        .map(({artifacts_json,...row})=>({...row,files:JSON.parse(artifacts_json).slice(0,3)}));
    }
    if(after_seq!=null){
      if(!Number.isSafeInteger(after_seq)||after_seq<0||after_seq>out.next_seq)throw Error('Invalid cursor');
      const rows=this.db.prepare(`SELECT seq,task_id id,revision r,type,sender FROM messages
        WHERE seq>? ${project_id?'AND project_id=?':''} ORDER BY seq LIMIT ?`).all(after_seq,...(project_id?[project_id]:[]),max+1);
      out.events=rows.slice(0,max);
      out.more=rows.length>max;
      if(out.more)out.next_seq=out.events.at(-1).seq;
    }
    out.spool_errors=this.db.prepare('SELECT count(*) n FROM deliveries').get().n;
    return out;
  }
  reuse({task_id,revision,seat}){
    const t=this.store.getTask(task_id);
    if(!this.store.isCodotEnabled()||t?.status!=='RUNNING'||revision!==t.revision||t.assignees.length!==1||
      !t.assignees.includes(seat)||!this.db.prepare("SELECT 1 FROM messages WHERE task_id=? AND revision=? AND type='ACK' AND sender=?").get(task_id,revision,seat))
      throw Error('An acknowledged, active, single-seat assignment is required');
    const payload=this.ledger.restore(t);
    return this.service.sendMessage({task_id,revision,from:seat,to:['commander'],type:'RESULT',payload},'cache');
  }
  recover({task_id,revision,stopped,assignees}){
    const t=this.store.getTask(task_id);
    if(!this.store.isCodotEnabled()||!t||!active(t)||t.revision!==revision||stopped!==true)
      throw Error('Confirm old execution has stopped and specify its current revision');
    const job=this.db.prepare('SELECT request FROM pool_jobs WHERE task_id=? AND revision=?').get(task_id,revision);
    if(!job)throw Error('No scheduled assignment');
    const request=JSON.parse(job.request);
    if(assignees && (!Array.isArray(assignees)||assignees.length!==t.assignees.length||new Set(assignees).size!==assignees.length||
      assignees.some(a=>!workers(this.store).some(w=>w.id===a))))throw Error('Preserve team size');
    const group=this.store.reviewGroups().get(task_id);
    const cancel=this.store.atomic(()=>{
      const result=this.store.insertMessage({message_id:crypto.randomUUID(),type:'CANCEL',from:'commander',
        task_id,revision,workspace_root:t.workspace_root,project_id:t.project_id,to:[...t.assignees,'relay'],
        payload:{reason:'Confirmed stopped; resuming under a new revision'}},'recovery');
      if(result.duplicate)throw Error('Already cancelled');
      request.to=assignees||t.assignees;
      const previous=request.payload.resume;
      request.payload.resume={revision,evidence:t.evidence||previous?.evidence||'',
        artifacts:t.artifacts.length?t.artifacts:previous?.artifacts||[]};
      request.payload.supersedes=revision;
      request.revision++;request.message_id=crypto.randomUUID();
      this.service.pool.queue(request,true);
      // Cancellation temporarily removes the input from reviewGroups. Bind the queued
      // integration explicitly so it cannot stay pinned to the stopped revision.
      if(group?.build.status==='QUEUED' && group.build.task_id!==task_id){
        const id=group.build.task_id;
        const build=JSON.parse(this.db.prepare('SELECT request FROM pool_jobs WHERE task_id=?').get(id).request);
        build.payload.integrates.find(i=>i.task_id===task_id).revision=request.revision;
        this.db.prepare('UPDATE pool_jobs SET request=? WHERE task_id=?').run(JSON.stringify(build),id);
      }
      return result;
    });
    this.service.deliverToSpool(cancel.message);
    this.service.emit('event',{kind:'message',seq:cancel.message.seq,...cancel});
    this.service.routeReviews();
    this.service.dispatchPool();
    return this.store.getTask(task_id);
  }
  retryDeliveries(){
    if(!this.db.prepare('SELECT 1 FROM deliveries LIMIT 1').get())return;
    // Apply the pause filter before LIMIT. Rotate batches so one broken inbox
    // cannot permanently starve other recipients or delayed stop instructions.
    const batch=this.db.prepare(`SELECT d.seq,d.error FROM deliveries d
      LEFT JOIN messages m ON m.seq=d.seq
      WHERE ? OR m.seq IS NULL OR m.type IN ('CANCEL','TASK_CLOSED','REVIEW_RELEASE','STOPPED','STOP_REQUEST','STOP_TIMEOUT')
      ORDER BY d.seq<=?,d.seq LIMIT 16`)
      .all(Number(this.store.isCodotEnabled()),this.retryAfter);
    const drop=this.db.prepare('DELETE FROM deliveries WHERE seq=?');
    const remaining=this.db.prepare('SELECT 1 FROM deliveries WHERE seq=?');
    const receipts=this.db.prepare(`SELECT 1 FROM messages WHERE task_id=? AND revision=?
      AND sender=? AND type IN ('ACK','PROGRESS','RESULT','BLOCKED')`);
    for(const {seq,error} of batch){
      this.retryAfter=seq;
      const m=this.store.firstEvent(seq-1);
      if(!m||m.seq!==seq){drop.run(seq);continue}
      const task=this.store.getTask(m.task_id);
      const obsolete=task?.revision!==m.revision;
      const acked=seat=>receipts.get(m.task_id,m.revision,seat);
      // A null error is an interrupted initial delivery. Older versions stored
      // only an error code. Both need the original recipient list.
      let pending=m.to;
      if(error?.startsWith('{'))pending=JSON.parse(error).pending||m.to;
      if(['ASSIGN','WAKE','ACK_TIMEOUT'].includes(m.type)){
        if(obsolete||!['ASSIGNED','RUNNING'].includes(task.status))pending=[];
        else if(m.type==='ASSIGN')pending=pending.filter(seat=>!acked(seat));
        else if(acked(m.payload.seat))pending=[];
      }
      if(['REVIEW_NUDGE','REVIEW_PREVIEW','FINAL_REMINDER'].includes(m.type)&&!this.service.reviews.validNotice(m,task))pending=[];
      if(m.type==='REVIEW_REQUEST'){
        const latest=this.store.listMessages({taskId:m.task_id,type:m.type,limit:1})[0];
        if(obsolete||task.status!=='PENDING_REVIEW'||!m.to.includes(task.reviewer_id)||latest?.seq!==seq)
          pending=[];
        else if(!this.store.isReviewHead(task))continue;
      }
      if(m.type==='REVIEW_RELEASE'&&(obsolete||m.to.includes(task.reviewer_id)))pending=[];
      if(['STOP_REQUEST','STOP_TIMEOUT'].includes(m.type) && !this.store.pendingStops(m.project_id)
        .some(h=>h.task_id===m.task_id && h.revision===m.revision && h.seat===m.payload.seat))pending=[];
      if(pending.length)this.service.deliverToSpool(m,pending);
      else drop.run(seq);
    }
    // Notify once per batch, including paused cancellations and obsolete entries.
    if(batch.some(({seq})=>!remaining.get(seq)))this.service.emit('event',{kind:'deliveries'});
  }
}
