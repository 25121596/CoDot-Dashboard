import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CodotError } from './errors.mjs';

const sha = bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const key = obj=>sha(JSON.stringify(obj));
const MAX_EVIDENCE_BYTES=64*1024*1024;
const normalize=name=>process.platform==='win32'?path.normalize(name).toLowerCase():path.normalize(name);
// A fresh context for every operation. Never treat unchanged timestamps as proof
// across dispatch, RESULT, audit, reuse or either of the review gates.
const verification=()=>({checked:new Map(),digests:new Map()});
const within = (root,file)=>{
  const rel=path.relative(root,file);
  return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
};

function validateName(name) {
  if(typeof name!=='string'||!name||path.isAbsolute(name)||/[:*?\x00]/.test(name)||name.split(/[\\/]/).includes('..'))
    throw Error('Expected a relative evidence file');
}
function locate(root,name,output,p) {
  validateName(name);
  const real=fs.realpathSync(root), file=path.resolve(real,name);
  const parent=fs.realpathSync(path.dirname(file));
  if(!within(real,file)||!within(real,parent))throw Error('Evidence outside workspace');
  // Also check the true directory in case a workspace junction points to a
  // different, forbidden location under the same root.
  const physical=path.join(parent,path.basename(file));
  for(const target of new Set([file,physical])){
    const matches=x=>/[?*]/.test(x)
      ? path.matchesGlob(normalize(path.relative(real,target)),normalize(x))
      : within(path.resolve(real,x),target);
    if((p.forbidden_paths||[]).some(matches) || (output && !p.allowed_paths?.some(matches)))
      throw Error('Evidence outside allowed scope: '+name);
  }
  if(fs.existsSync(file) && (fs.lstatSync(file).isSymbolicLink()||!within(real,fs.realpathSync(file))||!fs.statSync(file).isFile()))
    throw Error('Expected a regular workspace file');
  return file;
}

function digest(file,size,context,cacheDir) {
  if(!cacheDir && context.digests.has(file))return context.digests.get(file);
  const hash=crypto.createHash('sha256');
  const buf=context.chunk??=Buffer.allocUnsafe(256*1024);
  // Stage cached bytes from the very same stream we hash. Never hold a whole
  // evidence set in memory, or publish a partial cache entry after a write error.
  const tmp=cacheDir&&path.join(cacheDir,crypto.randomUUID()+'.tmp');
  const source=fs.openSync(file,'r');
  let dest,staged=false;
  try {
    if(tmp){dest=fs.openSync(tmp,'wx',0o600);staged=true}
    let count=0;
    for(;;){
      const n=fs.readSync(source,buf,0,buf.length,null);
      if(!n)break;
      count+=n;
      if(count>size)throw Error('Evidence changed while reading: '+file);
      const chunk=buf.subarray(0,n);
      hash.update(chunk);
      if(tmp)fs.writeFileSync(dest,chunk);
    }
    if(count!==size)throw Error('Evidence changed while reading: '+file);
    const value=hash.digest('hex');
    if(tmp){
      fs.closeSync(dest);dest=undefined;
      fs.renameSync(tmp,path.join(cacheDir,value));
      staged=false;
    }
    context.digests.set(file,value);
    return value;
  } finally {
    fs.closeSync(source);
    if(dest!==undefined)fs.closeSync(dest);
    if(staged)fs.rmSync(tmp,{force:true});
  }
}

function fingerprint(root,names,p,context,output=false,cacheDir) {
  let bytes=0;
  return names.map(name=>{
    const file=locate(root,name,output,p);
    const size=fs.statSync(file).size;
    bytes+=size;
    if(bytes>MAX_EVIDENCE_BYTES)throw Error('Evidence set exceeds 64 MiB. Track a manifest instead.');
    return {name,hash:digest(file,size,context,cacheDir),size};
  });
}

export class Ledger {
  constructor(store,dir) {
    this.db=store.db;this.store=store;this.dir=path.join(dir,'evidence-cache');
    this.db.exec(`CREATE TABLE IF NOT EXISTS evidence_ledger (
      id TEXT, rev INTEGER, project TEXT, signature TEXT, manifest TEXT, approved INTEGER DEFAULT 0,
      PRIMARY KEY(id,rev)); CREATE INDEX IF NOT EXISTS idx_signatures ON evidence_ledger(signature,approved)`);
  }
  get(id,rev) {
    const r=this.db.prepare('SELECT * FROM evidence_ledger WHERE id=? AND rev=?').get(id,rev);
    return r&&{...r,manifest:JSON.parse(r.manifest)};
  }
  list(project) {
    return this.db.prepare(`SELECT e.id,e.rev,e.project,e.approved,e.manifest FROM evidence_ledger e
      JOIN tasks t ON t.task_id=e.id AND t.revision=e.rev
      WHERE (? IS NULL OR e.project=?) ORDER BY t.updated_at DESC`).all(project||null,project||null)
      .map(({manifest,...x})=>{
        const {inputs,outputs,parents,reused}=JSON.parse(manifest);
        return {...x,inputs,outputs,parents,reused};
      });
  }
  validate(p) {
    if (p.dependency_mode !== undefined && !['revision','order_only'].includes(p.dependency_mode))
      throw new CodotError('INVALID_DEPENDENCY_MODE','Expected dependency_mode revision or order_only');
    if (p.require_evidence !== undefined && typeof p.require_evidence !== 'boolean')
      throw new CodotError('INVALID_EVIDENCE_POLICY','Expected a boolean require_evidence');
    for(const k of ['track_inputs','track_outputs']){
      if(p[k]!=null && (!Array.isArray(p[k])||p[k].length>64||p[k].some(x=>typeof x!=='string'||!x)))
        throw new CodotError('INVALID_EVIDENCE_PATH','Expected up to 64 evidence paths');
      for(const name of p[k]||[])validateName(name);
      if(new Set((p[k]||[]).map(normalize)).size!==(p[k]?.length||0))
        throw new CodotError('DUPLICATE_EVIDENCE_PATH','Duplicate evidence path');
    }
    if (p.cache_key!=null && (typeof p.cache_key!=='string'||!p.cache_key.trim()||p.cache_key.length>200))
      throw new CodotError('INVALID_CACHE_KEY','Use a nonempty cache key up to 200 characters');
    if (p.cache_key && (!p.track_inputs?.length || !p.track_outputs?.length))
      throw new CodotError('INVALID_CACHE_KEY','Caching requires explicit track_inputs and track_outputs');
  }
  // Snapshot only declared inputs. A hash always refers to the bytes at dispatch, not submission.
  begin(m) {
    const p=m.payload;
    const parents=[];
    const context=verification();
    delete p.cache_candidate;
    // Order-only prerequisites gate dispatch, but their output is not consumed.
    // Integrations and prechecks always retain their separate handoff checks.
    const dependencies=p.dependency_mode==='order_only'?[]:p.depends_on||[];
    for(const id of new Set([...dependencies,...(p.integrates||[]).map(i=>i.task_id),p.precheck_of].filter(Boolean))){
      const t=this.store.getTask(id);
      if(!t)throw Error('Missing input '+id);
      // Dependencies without file tracking still contribute a specific revision.
      const tracked=!!this.check(id,t.revision,context);
      parents.push({id,rev:t.revision,project:t.project_id,tracked});
    }
    // A text-only dependency needs a revision boundary, not a synthetic file.
    if(!dependencies.length&&!parents.some(x=>x.tracked)&&!p.track_inputs?.length&&!p.track_outputs?.length)return;
    const root=m.workspace_root;
    const inputs=fingerprint(root,p.track_inputs||[],p,context);
    const signature=p.cache_key?key([m.project_id,root,p.cache_key,p.objective,p.inputs,p.acceptance,p.model,
      p.effort,p.deliverables,inputs,p.track_outputs,parents,p.kind,p.prepare_for,p.precheck_of,
      p.integrates,p.depends_on,m.workspace_binding]):null;
    const previous=signature&&this.db.prepare(`SELECT e.id,e.rev FROM evidence_ledger e
      JOIN tasks t ON t.task_id=e.id AND t.revision=e.rev AND t.status='DONE'
      WHERE e.signature=? AND e.approved=1 ORDER BY e.rowid DESC LIMIT 1`).get(signature);
    const manifest={inputs,parents,outputs:null,previous};
    if(previous)p.cache_candidate=previous;
    this.db.prepare('INSERT OR REPLACE INTO evidence_ledger VALUES(?,?,?,?,?,0)')
      .run(m.task_id,m.revision,m.project_id,signature,JSON.stringify(manifest));
  }
  assigned(id,rev){
    const r=this.db.prepare("SELECT payload_json FROM messages WHERE task_id=? AND revision=? AND type='ASSIGN' ORDER BY seq DESC LIMIT 1").get(id,rev);
    return r&&JSON.parse(r.payload_json);
  }
  check(id,rev,context=verification()) {
    const k=id+'#'+rev;
    const cached=context.checked.get(k);
    if(cached===null)throw Error('Cyclic evidence dependency: '+id);
    if(cached instanceof Error)throw cached;
    if(cached)return cached;
    const entry=this.get(id,rev);
    if(!entry)return;
    context.checked.set(k,null);
    try {
      const t=this.store.getTask(id),m=entry.manifest;
      if(t?.revision!==rev||['CANCELLED','BLOCKED'].includes(t.status))throw Error('Superseded or unavailable: '+id);
      this.store.assertWorkspace(t);
      const p=this.assigned(id,rev);
      for(const parent of m.parents){
        const task=this.db.prepare('SELECT project_id,revision,status FROM tasks WHERE task_id=?').get(parent.id);
        if(parent.project!==undefined&&task?.project_id!==parent.project)
          throw Error('Superseded project for dependency: '+parent.id);
        if(parent.tracked===false){
          if(task?.revision!==parent.rev||!['PENDING_REVIEW','PENDING_FINAL','DONE'].includes(task.status))
            throw Error('Superseded or unavailable: '+parent.id);
        }else if(!this.check(parent.id,parent.rev,context)?.manifest.outputs)
          throw Error('Missing upstream evidence: '+parent.id);
      }
      for(const [files,output] of [[m.inputs,false],[m.outputs,true]]) {
        if(!files)continue;
        const fresh=fingerprint(t.workspace_root,files.map(x=>x.name),p,context,output);
        const drift=files.filter((x,i)=>x.hash!==fresh[i].hash||x.size!==fresh[i].size);
        if(drift.length)throw Error('Evidence changed: '+id+' / '+drift.map(x=>x.name).join(', '));
      }
      context.checked.set(k,entry);
      return entry;
    } catch(err){
      context.checked.set(k,err);
      throw err;
    }
  }
  approved(entry) {
    const ref=entry?.manifest.previous;
    const old=ref&&this.get(ref.id,ref.rev);
    const current=ref&&this.store.getTask(ref.id);
    if(!old?.approved||!old.signature||old.signature!==entry.signature||
      current?.status!=='DONE'||current.revision!==ref.rev)
      throw Error('No matching approved cache');
    return old;
  }
  record(m,source) {
    if(!['REVIEW','RESULT'].includes(m.type))return;
    if(m.type==='REVIEW' && m.payload.verdict!=='PASS')return;
    const context=verification();
    const e=this.check(m.task_id,m.revision,context);
    if(!e)return;
    const data=e.manifest;
    if(m.type==='RESULT'){
      const p=this.assigned(e.id,e.rev);
      const save=e.signature&&source!=='cache';
      if(save)fs.mkdirSync(this.dir,{recursive:true});
      data.outputs=fingerprint(m.workspace_root,p.track_outputs||[],p,context,true,save?this.dir:null);
      if(source==='cache'){
        const old=this.approved(e);
        if(key(data.outputs)!==key(old.manifest.outputs))throw Error('Reused output changed before submission');
        data.reused=data.previous;
        const previous=this.store.getTask(data.previous.id);
        if(previous)this.store.setMeta('reuse:'+e.id,JSON.stringify([...new Set([
          ...this.store.participants(previous),...this.store.participants(this.store.getTask(e.id))])]));
      }
      this.db.prepare('UPDATE evidence_ledger SET manifest=? WHERE id=? AND rev=?').run(JSON.stringify(data),e.id,e.rev);
    } else if(m.from==='commander') {
      if(!data.outputs)throw Error('Evidence missing');
      this.db.prepare('UPDATE evidence_ledger SET approved=1 WHERE id=? AND rev=?').run(e.id,e.rev);
    }
  }
  restore(t) {
    const context=verification();
    const entry=this.check(t.task_id,t.revision,context);
    const old=this.approved(entry);
    const p=this.assigned(t.task_id,t.revision);
    const files=old.manifest.outputs.map(({name,hash,size})=>{
      const file=locate(t.workspace_root,name,true,p);
      const source=path.join(this.dir,hash);
      const stat=fs.lstatSync(source,{throwIfNoEntry:false});
      if(!stat?.isFile()||stat.size!==size||digest(source,size,context)!==hash)throw Error('Damaged cache');
      const exists=fs.existsSync(file);
      if(exists&&(fs.statSync(file).size!==size||digest(file,size,context)!==hash))
        throw Error('Will not overwrite changed output: '+name);
      return {name,file,source,exists};
    });
    this.store.assertWorkspace(t);
    for(const {file,source,exists} of files)if(!exists)fs.copyFileSync(source,file,fs.constants.COPYFILE_EXCL);
    return {artifacts:files.map(x=>x.name),evidence:'Reused verified output '+old.id+' r'+old.rev,
      executor:'cache',...(p.model ? {model:p.model} : {})};
  }
  audit(project,file) {
    const rows=this.list(project);
    const affected=new Set();
    if(file){
      validateName(file);
      const downstream=new Map();
      const needle=normalize(file);
      for(const row of rows){
        if([...row.inputs,...(row.outputs||[])].some(f=>normalize(f.name)===needle))affected.add(row.id);
        for(const parent of row.parents){
          if(!downstream.has(parent.id))downstream.set(parent.id,[]);
          downstream.get(parent.id).push(row.id);
        }
      }
      // Set iteration also visits newly inserted descendants.
      for(const id of affected)for(const child of downstream.get(id)||[])affected.add(child);
    }
    const context=verification();
    return rows.filter(x=>!file||affected.has(x.id)).map(x=>{
      try { const e=this.check(x.id,x.rev,context);return {...x,state:e.manifest.outputs?'verified':'pending'}; }
      catch(err){return {...x,state:'stale',error:err.message}}
    });
  }
}
