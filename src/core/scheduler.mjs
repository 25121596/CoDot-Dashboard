import path from 'node:path';
import { normalizeScopePath, pathsOverlap } from './store.mjs';

const tags = [
  ['qa','research','analysis','docs'],
  ['code','python','assets','animation'],
  ['backend','database','graphics','lighting'],
  ['api','ai','gameplay','testing'],
  ['ui','design','docs','environment'],
  ['integration','build','performance','debug']
];
const active = new Set(['ASSIGNED','RUNNING','REWORK']);
const clamp = (v,d,min,max) => Number.isFinite(Number(v)) ? Math.max(min,Math.min(max,Math.round(Number(v)))) : d;
const list = v => [...new Set((Array.isArray(v)?v:[]).map(x=>String(x).trim()).filter(Boolean))];
const scope = t => t.allowed_paths.map(p=>normalizeScopePath(path.resolve(t.workspace_root,p.split('*')[0]||'.')));

export class Pool {
  constructor(store) {
    this.store=store;
    this.db=store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS pool_jobs (
      task_id TEXT PRIMARY KEY, revision INTEGER, request TEXT, queued_at INTEGER, reason TEXT
    )`);
  }

  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const ret=fn(); this.db.exec('COMMIT'); return ret; }
    catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }

  seats(tasks) {
    const busy=new Set(tasks.filter(t=>active.has(t.status)).flatMap(t=>t.assignees));
    const reviewing=new Set(tasks.filter(t=>t.status==='PENDING_REVIEW').map(t=>t.reviewer_id));
    const counts=this.db.prepare(`SELECT j.value id,count(*) n,max(m.seq) last FROM messages m,
      json_each(m.recipients_json) j WHERE m.type='ASSIGN' GROUP BY j.value`).all();
    return this.store.listAgents().filter(a=>['worker','reviewer'].includes(a.role)).map(a=>{
      const profile=JSON.parse(this.store.getMeta('profile:'+a.id,'{}'));
      const stats=counts.find(c=>c.id===a.id);
      return {id:a.id,tags:profile.tags??tags[Number(a.slot)-1],max_difficulty:profile.max_difficulty??5,
        free:!busy.has(a.id)&&!reviewing.has(a.id)&&!['OTHER','BLOCKED','CODOT'].includes(a.activity_scope)
          && !['BUSY_OTHER','BLOCKED'].includes(a.status),
        assignments:stats?.n||0,last:stats?.last||0};
    });
  }

  profile(id,input) {
    if (!this.seats([]).some(a=>a.id===id)) throw new Error('Unknown pool seat');
    const prev=JSON.parse(this.store.getMeta('profile:'+id,'{}'));
    if (Array.isArray(input.tags)) prev.tags=list(input.tags);
    if (input.max_difficulty!=null) prev.max_difficulty=clamp(input.max_difficulty,5,1,5);
    this.store.setMeta('profile:'+id,JSON.stringify(prev));
  }

  queue(m) {
    const p=m.payload;
    const id=m.task_id;
    const old=this.store.getTask(id);
    if (this.db.prepare('SELECT 1 FROM messages WHERE message_id=?').get(m.message_id)) throw new Error('Duplicate message ID');
    if (old && (m.project_id!==old.project_id||path.resolve(old.workspace_root)!==path.resolve(m.workspace_root)))
      throw new Error('Task ID belongs to another workspace');
    if (old && m.revision<=old.revision) throw new Error('Revision must increase');
    if (old && active.has(old.status) && old.status!=='REWORK')
      throw new Error('Cancel active assignment before changing revision');
    if (m.revision<1||!Number.isSafeInteger(m.revision)) throw new Error('Invalid revision');
    if (m.to.includes('auto') && m.to.length>1) throw new Error('Use either auto or explicit seats');
    if (m.to.includes('auto')) m.to=[];
    if (m.to.some(id=>!this.seats([]).some(a=>a.id===id))) throw new Error('Unknown execution seat');
    p.priority=clamp(p.priority,0,0,100);
    p.difficulty=clamp(p.difficulty,3,1,5);
    p.required_tags=list(p.required_tags);
    p.depends_on=list(p.depends_on);
    const seen=new Set();
    const visit=dep=>{
      if(dep===id) throw new Error('Cyclic dependency');
      if(seen.has(dep)) return;
      seen.add(dep);
      const job=this.db.prepare("SELECT request FROM pool_jobs WHERE task_id=?").get(dep);
      if(job) {
        const deps=JSON.parse(job.request).payload?.depends_on;
        if(Array.isArray(deps)) deps.forEach(visit);
      }
    };
    p.depends_on.forEach(visit);
    if(old) {
      this.db.prepare("UPDATE agents SET status='IDLE',activity_scope='IDLE',current_task_id=NULL,activity_label='',activity_project=NULL WHERE current_task_id=? AND activity_scope!='OTHER'").run(id);
    }
    const now=new Date().toISOString();
    this.store.upsertTask({...p,task_id:id,project_id:m.project_id,workspace_root:m.workspace_root,
      revision:m.revision,status:'QUEUED',assignees:[],title:p.title||id,created_at:old?.created_at||now,updated_at:now});
    this.db.prepare('INSERT OR REPLACE INTO pool_jobs VALUES (?,?,?,?,?)')
      .run(id,m.revision,JSON.stringify(m),Date.now(),'等待调度');
  }

  snapshot() {
    const tasks=this.store.listTasks();
    const jobs=this.db.prepare(`SELECT p.task_id,p.reason,p.queued_at,t.status,p.request FROM pool_jobs p
      JOIN tasks t ON p.task_id=t.task_id AND p.revision=t.revision WHERE t.status NOT IN ('DONE','CANCELLED')`).all()
      .map(({request,...j})=>{
        const {to,payload:p}=JSON.parse(request);
        return {...j,pinned:to,priority:p.priority,difficulty:p.difficulty,required_tags:p.required_tags,depends_on:p.depends_on};
      });
    return {seats:this.seats(tasks),jobs,queue:jobs.filter(j=>j.status==='QUEUED')};
  }

  dispatch() {
    if (!this.store.isCodotEnabled()) return [];
    const rows=this.db.prepare(`SELECT p.* FROM pool_jobs p JOIN tasks t USING(task_id)
      WHERE t.status='QUEUED' AND p.revision=t.revision ORDER BY p.queued_at,p.rowid`).all();
    if (!rows.length) return [];
    const tasks=this.store.listTasks(), seats=this.seats(tasks), now=Date.now();
    const byId=new Map(tasks.map(t=>[t.task_id,t]));
    const locks=tasks.filter(t=>active.has(t.status)||['PENDING_REVIEW','PENDING_FINAL'].includes(t.status));
    const ready=rows.map(row=>{
      const m=JSON.parse(row.request), p=m.payload;
      const support=byId.get(p.supports);
      const boost=support?.status==='BLOCKED' && support.project_id===m.project_id ? 20 : 0;
      return {m,p,score:p.priority+boost+Math.floor((now-row.queued_at)/60000)};
    }).sort((a,b)=>b.score-a.score);
    const out=[];
    for (const {m,p,score} of ready) {
      const task=byId.get(m.task_id);
      const reason=text=>this.db.prepare('UPDATE pool_jobs SET reason=? WHERE task_id=? AND reason<>?').run(text,m.task_id,text);
      const dep=p.depends_on.find(id=>byId.get(id)?.status!=='DONE');
      if(dep){
        reason(byId.has(dep) ? '等待依赖 '+dep : '依赖任务不存在 '+dep);
        continue;
      }
      const collision=locks.find(t=>scope(t).some(x=>scope(task).some(y=>pathsOverlap(x,y))));
      if(collision){reason('写入范围冲突 '+collision.task_id);continue;}
      const eligible=seats.filter(a=>a.max_difficulty>=p.difficulty && p.required_tags.every(tag=>a.tags.includes(tag)));
      const match=a=>a.tags.filter(tag=>(p.title+' '+p.objective).toLowerCase().includes(tag)).length;
      const free=eligible.filter(a=>a.free).sort((a,b)=>
        match(b)-match(a)||a.assignments-b.assignments||a.last-b.last||a.id.localeCompare(b.id));
      const chosen=m.to.length?m.to.map(id=>seats.find(a=>a.id===id)):[free[0]];
      if(m.to.length && chosen.some(a=>!eligible.includes(a))){
        reason('指定席位技能或难度不匹配');continue;
      }
      if (!chosen.every(a=>a?.free)) {
        reason(m.to.length?'等待指定席位 '+m.to.join(', '):eligible.length?'等待空闲席位':'技能或难度不匹配');continue;
      }
      const pin=m.to.length>0;
      m.to=chosen.map(a=>a.id);
      m.timestamp=new Date().toISOString();
      const detail=(pin?'指定':'自动')+' · '+m.to.join(', ')+' · 优先分 '+score+' · 难度 '+p.difficulty+
        (p.required_tags.length?' · '+p.required_tags.join(', '):'');
      reason(detail);
      const r=this.store.insertMessage(m,'pool');
      if(r.duplicate) throw new Error('Duplicate dispatch');
      chosen.forEach(a=>a.free=false);
      locks.push(r.task);
      out.push(r);
    }
    return out;
  }
}
