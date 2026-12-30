import { ReviewDesk } from './reviews.mjs';
import { Runtime } from './runtime.mjs';
import { overview } from './flow.mjs';
import { attentionHints, dependencyImpact, historyPage, recentFeed, seatActivity } from './dashboard.mjs';
import { Pool, classifyBlockKind } from './scheduler.mjs';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { MAX_MESSAGE_BYTES, ensureDir, sanitizeAgentId, saveConfigPatch } from './config.mjs';
import {
  detectPersonalCharterConflict,
  ensureCharterBootstrapped,
  injectAgentsMdPointer,
  injectCharter,
  readCharterStatus,
  readCharterText,
  syncSpoolCharter,
} from './charter.mjs';
import { getUpdateRepo } from './updater.mjs';
import { CodexUsageScanner } from './codexUsage.mjs';
import { getCodexMcpStatus, installCodexMcp } from './mcpSetup.mjs';
import { MESSAGE_TYPES } from './store.mjs';
import { CodotError } from './errors.mjs';

export { CodotError };

export class CodotService extends EventEmitter {
  constructor(config, store, options = {}) {
    super();
    this.config = config;
    this.store = store;
    this.store.reconcileSeats();
    this.pool = new Pool(store);
    this.waiters = new Map();
    this.pauseStops = new Map();
    this.runtime = new Runtime(this);
    this.ledger = this.pool.ledger = this.runtime.ledger;
    this.reviews=new ReviewDesk(this);
    this.setMaxListeners(64);
    this.charterBootstrap = ensureCharterBootstrapped(config, store.isCodotEnabled());
    this.codexUsage = new CodexUsageScanner(config, options.codexUsageOptions || {});
    this.ensureCodotBaseline();
    this._rebalanceTimer = null;
    this._usageTimer = null;
    this._lastUsageSignature = '';
  }

  startBackgroundLoop({ rebalanceIntervalMs = 5000, usageIntervalMs = 15000 } = {}) {
    this.stopBackgroundLoop();

    // Zero-token in-process auto-rebalance loop for 1-3 reviewer pool.
    this._rebalanceTimer = setInterval(() => {
      try {
        this.runtime.retryDeliveries();
        if (!this.store.isCodotEnabled()) return;
        if(this.runtime.clients.size||this.runtime.watches.size){
          const key=this.presence().map(x=>x.state).join(',');
          if(key!==this.lastPresence)this.emit('event',{kind:'agent'});
          this.lastPresence=key;
        }
        this.checkReceipts();
        const loads = this.store.getReviewerLoadMap();
        const res = loads.size?this.routeReviews():{moves:[]};
        this.dispatchPool();
        this.reviews.previewOpen();
        this.reviews.remind();
        if (res.moves.length > 0) {
          this.emit('event', {
            kind: 'reviewers',
            ...res,
            source: 'auto-loop',
            timestamp: new Date().toISOString(),
          });
        }
      } catch {
        // Keep daemon loop resilient.
      }
    }, Math.max(200, Number(rebalanceIntervalMs) || 5000));
    this._rebalanceTimer.unref?.();

    // Zero-token incremental Codex session usage & quota watcher.
    const pollUsage = () => {
      try {
        const usage = this.getCodexUsage({ force: true });
        const sig = [
          usage.today_key || '',
          usage.all_time?.total_tokens || 0,
          usage.today?.total_tokens || 0,
          usage.available, usage.today?.calls, usage.rate_limits_updated_at,
          JSON.stringify(usage.rate_limits),
          usage.codot_on_delta_tokens ?? '',
        ].join('|');
        if (sig !== this._lastUsageSignature) {
          this._lastUsageSignature = sig;
          this.emit('event', {
            kind: 'usage',
            codex_usage: usage,
            timestamp: new Date().toISOString(),
          });
        }
      } catch {
        // Keep daemon loop resilient.
      }
    };
    this._usageTimer = setInterval(pollUsage, Math.max(200, Number(usageIntervalMs) || 15000));
    this._usageTimer.unref?.();
  }

  stopBackgroundLoop() {
    if (this._rebalanceTimer) {
      clearInterval(this._rebalanceTimer);
      this._rebalanceTimer = null;
    }
    if (this._usageTimer) {
      clearInterval(this._usageTimer);
      this._usageTimer = null;
    }
  }

  ensureCodotBaseline() {
    if (!this.store.isCodotEnabled()) return;
    if (this.store.getMeta('codot_on_baseline_tokens') === null) {
      const summary = this.codexUsage.getSummary({ force: false });
      this.store.setMeta('codot_on_baseline_tokens', summary.available ? String(summary.all_time.total_tokens) : '');
      this.store.setMeta('codot_on_since', new Date().toISOString());
    }
  }

  getCodexUsage({ force = false } = {}) {
    const summary = this.codexUsage.getSummary({ force });
    const enabled = this.store.isCodotEnabled();
    const baselineRaw = this.store.getMeta('codot_on_baseline_tokens');
    const baseline = baselineRaw ? Number(baselineRaw) : null;
    const sessionDelta = enabled && baseline !== null && summary.available &&
        summary.all_time?.calls>0 && summary.all_time.total_tokens >= baseline
      ? Number(summary.all_time.total_tokens) - baseline
      : null;
    return {
      ...summary,
      source: 'codex_session_logs',
      scope: 'all_sessions',
      codot_on_since: enabled ? this.store.getMeta('codot_on_since') : null,
      codot_on_delta_tokens: sessionDelta,
    };
  }

  presence() { return [...this.runtime.links().values()]; }
  checkpoints(projectId) { return this.runtime.checkpoints(projectId); }
  insights(projectId) { return overview(this,projectId,true); }

  connectProject({workspace_root,project_id}) {
    const root=String(workspace_root||'').trim();
    if(!path.isAbsolute(root)||!fs.statSync(root,{throwIfNoEntry:false})?.isDirectory())
      throw new CodotError('INVALID_WORKSPACE','请在 Codex 中打开项目目录，并提供其绝对路径。');
    const dir=path.resolve(root);
    const projects=this.store.listProjects();
    const same=projects.find(p=>!path.relative(p.workspace_root,dir));
    const typed=String(project_id||'').trim();
    const base=(path.basename(dir).replace(/[|\x00-\x1f]/g,'-')||'project').slice(0,55);
    let id=typed||same?.project_id||base;
    const taken=name=>projects.some(p=>p.project_id===name && path.relative(p.workspace_root,dir));
    if(typed&&taken(id))throw new CodotError('PROJECT_EXISTS','该项目名称已用于其他目录。请换个名称或省略项目名称。');
    for(let n=2;taken(id);n++)id=base+'-'+n;
    const first=projects.length===1&&projects[0].project_id==='default'&&!projects[0].total;
    if(!same||same.project_id!==id)
      this.setWorkspace({project_id:id,workspace_root:dir,make_default:first},!first);
    const link={project_id:id,at:new Date().toISOString()};
    this.store.setMeta('last_connect',JSON.stringify(link));
    this.emit('event',{kind:'workspace',...link});
    return {...link,workspace_root:dir,is_default:this.store.getWorkspace().project_id===id,
      enabled:this.store.isCodotEnabled(),ready:this.presence().filter(a=>a.state==='READY').map(a=>a.id),
      instructions:'Use this project_id explicitly. Connecting does not dispatch or resume work.'};
  }

  getState(projectId = null, view = null, options = {}) {
    const charter = readCharterStatus(this.config);
    if(['home','time','graph','performance','proof'].includes(view)){
      const usage=this.getCodexUsage({force:false});
      return {...this.store.getWorkspace(),codot_enabled:this.store.isCodotEnabled(),latest_seq:this.store.getLatestSeq(),
        selected_project:projectId,projects:this.store.listProjects(),speed:this.store.speed(),
        pending_stops:this.pendingStops(projectId),
        last_connect:JSON.parse(this.store.getMeta('last_connect','null')),
        charter,agents_md_status:detectPersonalCharterConflict(charter.agents_md_path),
        github_repo:getUpdateRepo(this.config),mcp_status:getCodexMcpStatus(this.config),spool_dir:this.config.spoolDir,
        codex_usage:{rate_limits:usage.rate_limits,rate_limits_updated_at:usage.rate_limits_updated_at,
          today:usage.today,available:usage.available,source:usage.source,scope:usage.scope},
        flow:overview(this,projectId,true,view),view};
    }
    const paged = view === 'classic';
    let page;
    if (paged) {
      try { page = historyPage(this.store,projectId,options); }
      catch (e) {
        if (e instanceof RangeError) throw new CodotError('INVALID_HISTORY_PAGE',e.message);
        throw e;
      }
    }
    // Open locks and seat ownership must still consider the other projects.
    // A classic page never loads closed evidence or the full message feed.
    const snap = paged ? this.store.getSnapshot({
      tasks:this.store.listOpenCards(),messages:recentFeed(this.store,projectId),
    }) : this.store.getSnapshot();
    const projects = this.store.listProjects(paged ? null : snap.tasks);
    let tasks = snap.tasks.filter(t => !projectId || t.project_id === projectId).map((t) => ({
      ...t,
      block_kind: classifyBlockKind(t),
    }));
    const pool = this.pool.snapshot(snap.tasks);
    const pendingStops=projectId?snap.pending_stops.filter(h=>h.project_id===projectId):snap.pending_stops;
    if (projectId) {
      const ids = new Set(tasks.map(t => t.task_id));
      for (const stop of pendingStops) ids.add(stop.task_id);
      if (!paged) snap.messages = this.store.listMessages({projectId});
      snap.locks = snap.locks.filter(l => ids.has(l.task_id));
      snap.conflicts = snap.conflicts.filter(c => ids.has(c.task_a) || ids.has(c.task_b));
      for (const key of ['jobs','queue']) pool[key] = pool[key].filter(j => ids.has(j.task_id));
      for (const key of ['awaiting_evidence','error_blocked']) pool[key] = pool[key].filter(id => ids.has(id));
    }
    const presence = seatActivity(this,this.presence());
    if (paged) {
      const hints = attentionHints(this,tasks,presence,dependencyImpact(this.store,projectId));
      tasks = tasks.map(({task_id,project_id,revision,title,status,updated_at,assignees,allowed_paths,
        last_review_verdict,block_kind}) => ({task_id,project_id,revision,title:title.slice(0,120),
        status,updated_at,assignees,allowed_paths,last_review_verdict,block_kind,hint:hints.get(task_id)}));
      tasks.push(...page.items);
    }
    return {
      ...snap, speed:this.store.speed(), projects, selected_project: projectId, tasks, pool,
      pending_stops:pendingStops,
      ...(paged ? {view,history:{next_cursor:page.next_cursor,limit:page.limit}} : {}),
      waiting_seats: [...this.waiters.keys()],
      presence,
      charter,
      agents_md_status: detectPersonalCharterConflict(charter.agents_md_path),
      github_repo: getUpdateRepo(this.config),
      codex_usage: this.getCodexUsage({ force: false }),
      mcp_status: getCodexMcpStatus(this.config),
    };
  }

  autoConfigureCodexMcp(options = {}) {
    return installCodexMcp(this.config, options);
  }

  setMaxReviewers(count, source = 'ui') {
    const value = this.store.setMaxReviewers(count);
    const rebalance = this.rebalanceReviewers(source);
    return { max_reviewers: value, rebalance };
  }

  notify(task, type, recipients, payload, key) {
    const to = [...new Set(recipients.filter(Boolean))];
    if (!to.length) return;
    const result = this.store.insertMessage({
      message_id: 'dispatch-' + crypto.createHash('sha256').update(JSON.stringify(
        [task.project_id,task.task_id,task.revision,type,key])).digest('hex'),
      task_id:task.task_id, project_id:task.project_id, revision:task.revision,
      workspace_root:task.workspace_root, type, from:'codot', to, payload
    }, 'dispatcher');
    if (result.duplicate) return;
    this.deliverToSpool(result.message);
    this.emit('event', {kind:'message', seq:result.message.seq, message:result.message,
      task, timestamp:result.message.timestamp, conflicts:[]});
  }

  // A connected client parks here between jobs. Reading an instruction never ACKs it.
  async standby(seat, after, timeoutMs = 45000, signal, maxEvents=1, claimReview=false) {
    if (!this.store.listAgents().some(a => a.id === seat)) throw new CodotError('UNKNOWN_SEAT','Unknown seat');
    const commander = seat === 'commander';
    if(claimReview&&commander)throw new CodotError('INVALID_CLAIM','Only a reviewer can claim first review.');
    const types = commander ? ['RESULT','REVIEW','BLOCKED','ACK_TIMEOUT','CANCEL','STOPPED','STOP_TIMEOUT','FINAL_REMINDER'] :
      ['ASSIGN','REVIEW_REQUEST','REVIEW_RELEASE','CANCEL','STOP_REQUEST','TASK_CLOSED','WAKE','REVIEW_NUDGE','REVIEW_PREVIEW'];
    const limit=Number(maxEvents);
    if(!Number.isInteger(limit)||limit<1||limit>24||(!commander&&limit>1))
      throw new CodotError('INVALID_LIMIT','Only the commander can request 2–24 events.');
    const events=[],typeSet=new Set(types);
    let cursor=Number(after??0);
    if(!Number.isSafeInteger(cursor)||cursor<0||cursor>this.store.getLatestSeq())
      throw new CodotError('INVALID_CURSOR','Invalid standby cursor');
    const page=()=>({matched:events.length>0,events,next_seq:events.at(-1)?.next_seq??cursor});
    const closeTypes=new Set(['CANCEL','TASK_CLOSED','REVIEW_RELEASE','STOP_REQUEST','STOPPED','STOP_TIMEOUT']);
    const retiredStop = m => ['STOP_REQUEST','STOP_TIMEOUT'].includes(m.type) &&
      !this.pendingStops(m.project_id).some(h=>h.task_id===m.task_id && h.revision===m.revision && h.seat===m.payload.seat);
    const end = Date.now() + Math.min(120000,Math.max(500,Number(timeoutMs)||45000));
    this.waiters.set(seat,(this.waiters.get(seat)||0)+1);
    try {
      if (!commander && !signal?.aborted && this.store.isCodotEnabled()) {
        this.runtime.watches.set(seat,Date.now());
        this.routeReviews();
        this.dispatchPool();
      }
      // Wait for only the first event. Drain an existing burst synchronously
      // without a batching delay and never advance past the last returned item.
      while (!signal?.aborted && Date.now() < end) {
        let m;
        if(events.length){
          m=this.store.firstEvent(cursor,null,typeSet,seat);
          if(!m)break;
        }else{
          const r=await this.waitForEvent({recipient:seat,afterSeq:cursor,types,timeoutMs:end-Date.now(),signal});
          if(signal?.aborted)break;
          if(!r.matched){cursor=r.latest_seq;break}
          m=r.message;
        }
        cursor=m.seq;
        // The seat may have been cancelled, acknowledged or rerouted in the
        // same turn that woke a waiter. The event's task snapshot can be stale.
        const t=this.store.getTask(m.task_id);
        if(!t || t.revision!==m.revision)continue;
        if(retiredStop(m))continue;
        if(m.type==='REVIEW_RELEASE'&&t.reviewer_id===seat)continue;
        if(['REVIEW_PREVIEW','REVIEW_NUDGE','FINAL_REMINDER'].includes(m.type)&&!this.reviews.validNotice(m,t))continue;
        let next=cursor;
        if(closeTypes.has(m.type)){
          if(cursor<=(this.pauseStops.get(seat)||0))continue;
        }else{
          if (['DONE','CANCELLED'].includes(t.status)) continue;
          if (m.type==='REVIEW_REQUEST' && this.store.listMessages({taskId:t.task_id,type:'REVIEW_REQUEST',limit:1})[0]?.seq!==m.seq) continue;
          if (m.type==='REVIEW_REQUEST' && (t.status!=='PENDING_REVIEW'||t.reviewer_id!==seat||!this.store.isReviewHead(t))) continue;
          if (['ASSIGN','WAKE','ACK_TIMEOUT'].includes(m.type)) {
            if (!['ASSIGNED','RUNNING'].includes(t.status)) continue;
            const worker = m.payload.seat || seat;
            if (this.store.db.prepare("SELECT 1 FROM messages WHERE task_id=? AND revision=? AND sender=? AND type IN ('ACK','PROGRESS','RESULT','BLOCKED')").get(m.task_id,m.revision,worker)) continue;
          }
          if(!this.store.isCodotEnabled()){
            // Deliver stop notices out of order while the work cursor stays
            // immediately before the first paused instruction.
            let scan=Math.max(cursor,this.pauseStops.get(seat)||0),stop;
            const urgent=commander?new Set(['CANCEL','STOPPED','STOP_TIMEOUT']):closeTypes;
            while((stop=this.store.firstEvent(scan,null,urgent,seat))){
              scan=stop.seq;
              const current=this.store.getTask(stop.task_id);
              if(current?.revision===stop.revision&&!retiredStop(stop)&&!(stop.type==='REVIEW_RELEASE'&&current.reviewer_id===seat))break;
            }
            if(!stop)return {paused:true,next_seq:events.at(-1)?.next_seq??(cursor-1),...(limit>1?{matched:events.length>0,events}: {})};
            this.pauseStops.set(seat,stop.seq);
            next=cursor-1;
            m=stop;
          }
        }
        const task=next===cursor?t:this.store.getTask(m.task_id);
        const event={next_seq:next,project_id:m.project_id,task_id:m.task_id,revision:m.revision,type:m.type,
          ...(next===cursor?{}:{notification_seq:m.seq}),bundle:m.payload.bundle,from:m.from,seat:m.payload.seat || seat,
          status:task.status,reviewer:task.reviewer_id,verdict:m.payload.verdict,
          summary:String(m.payload.summary||m.payload.title||m.payload.notes||m.payload.reason||m.payload.evidence||'').slice(0,220)};
        if(m.type==='ASSIGN' && m.payload.delivery_mode==='all_assignees') {
          event.delivery_mode = m.payload.delivery_mode;
          event.assignees = task.assignees;
        }
        if(m.type==='CANCEL'||m.type==='STOP_REQUEST') {
          event.stop_required = this.pendingStops(m.project_id).filter(h=>h.task_id===m.task_id && h.revision===m.revision)
            .map(h=>h.seat);
        }
        if(m.type==='REVIEW_PREVIEW'){
          event.read_only=true;
          event.inputs=m.payload.inputs;
        }
        if(m.type==='REVIEW_REQUEST'||m.type==='REVIEW_NUDGE'){
          event.request_seq=m.type==='REVIEW_REQUEST'?m.seq:m.payload.request_seq;
          if(claimReview)event.claim=this.claimReview({seat,task_id:task.task_id,revision:task.revision,request_seq:event.request_seq});
          event.review=this.reviews.packet(task);
        }
        if(commander&&['REVIEW','FINAL_REMINDER'].includes(m.type)&&task.status==='PENDING_FINAL'){
          event.review=this.reviews.packet(task);
          if(m.type==='FINAL_REMINDER')event.pending_at_send=m.payload.count;
        }
        if(limit===1)return {matched:true,...event};
        events.push(event);
        if(events.length===limit||next!==cursor)break;
      }
      if(events.length)return page();
      return {matched:false,timeout:true,next_seq:cursor,...(limit>1?{events}: {})};
    } finally {
      if(!commander)this.runtime.watches.set(seat,Date.now());
      const n=this.waiters.get(seat)-1;
      if (n) this.waiters.set(seat,n); else this.waiters.delete(seat);
    }
  }

  checkReceipts(now = Date.now()) {
    if (!this.store.isCodotEnabled()) return;
    for (const hold of this.pendingStops()) {
      if (now - Date.parse(hold.requested_at) >= 180000) {
        this.notify(this.store.getTask(hold.task_id),'STOP_TIMEOUT',['commander'],{
          seat:hold.seat,summary:hold.seat+' 尚未确认停写。请核实已停止后再释放占用。'
        },hold.seat);
      }
    }
    const rows = this.store.db.prepare(`SELECT m.task_id,m.seq,m.timestamp,j.value AS seat
      FROM tasks t JOIN messages m ON m.task_id=t.task_id AND m.revision=t.revision
      JOIN json_each(m.recipients_json) j
      WHERE t.status IN ('ASSIGNED','RUNNING') AND m.type='ASSIGN'
      AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.task_id=m.task_id
        AND x.revision=m.revision AND x.sender=j.value AND x.type IN ('ACK','PROGRESS','RESULT','BLOCKED'))`).all();
    for (const r of rows) {
      const age = now - Date.parse(r.timestamp);
      if (!Number.isFinite(age) || age < 90000) continue;
      const task = this.store.getTask(r.task_id);
      const payload = {seat:r.seat, assignment_seq:r.seq, summary:'未确认接单，请核对当前修订，已执行勿重复。'};
      this.notify(task,'WAKE',[r.seat,'relay'],payload,r.seat);
      if (age >= 180000) this.notify(task,'ACK_TIMEOUT',['commander'],payload,r.seat);
    }
  }

  routeReviews() {
    if (!this.store.isCodotEnabled()) return {moves:[],queued_reviews:0};
    const result = this.store.rebalanceReviews();
    for (const move of result.moves) {
      const task = this.store.getTask(move.task_id);
      if(move.from==='waiting') continue;
      this.notify(task,'REVIEW_RELEASE',[move.from],{...move,summary:'首验已改派，请停止旧验收。'},this.store.getLatestSeq());
    }
    // syncReviewerAgentStates already selected the head of each reviewer's queue.
    for (const seat of this.store.listAgents()) {
      if(seat.status!=='REVIEWING'||!['reviewer','worker'].includes(seat.role)||!seat.current_task_id)continue;
      const head=this.store.getTask(seat.current_task_id);
      if(head?.status==='PENDING_REVIEW'&&head.reviewer_id===seat.id)this.requestReview(head);
    }
    return result;
  }

  requestReview(task) {
    if (!this.store.isCodotEnabled() || !task.reviewer_id || task.reviewer_id==='waiting') return;
    if (!this.store.isReviewHead(task)) return;
    if (task.assignees.includes(task.reviewer_id) || task.author_id === task.reviewer_id) return;
    const row = this.store.db.prepare(`SELECT seq,type,recipients_json FROM messages WHERE task_id=? AND revision=?
      AND type IN ('REVIEW_REQUEST','REVIEW_RELEASE','RESULT') ORDER BY seq DESC LIMIT 1`).get(task.task_id,task.revision);
    if (row?.type === 'REVIEW_REQUEST' && JSON.parse(row.recipients_json).includes(task.reviewer_id)) return;
    const group = this.store.reviewGroups().get(task.task_id);
    const bundle = group?.ready ? [group.build,...group.tasks].sort((a,b)=>a.created_at.localeCompare(b.created_at) ||
      (a.task_id<b.task_id?-1:1)).map(({task_id,revision,artifacts,evidence,acceptance})=>
      ({task_id,revision,artifacts,evidence,acceptance})) : undefined;
    this.notify(task,'REVIEW_REQUEST',[task.reviewer_id],{
      bundle, reviewer_id:task.reviewer_id, artifacts:task.artifacts, evidence:task.evidence,
      acceptance:task.acceptance, summary:'请核对当前首验归属，独立验收后提交 REVIEW。'
    },row?.seq || 0);
  }

  rebalanceReviewers(source = 'ui') {
    const res = this.routeReviews();
    this.emit('event', {
      kind: 'reviewers',
      ...res,
      source,
      timestamp: new Date().toISOString(),
    });
    return res;
  }

  getCharter() {
    return {
      ...readCharterStatus(this.config),
      text: readCharterText(this.config),
    };
  }

  reinjectCharter(reason = 'manual') {
    const res = injectCharter(this.config, {
      reason,
      codotEnabled: this.store.isCodotEnabled(),
    });
    this.emit('event', { kind: 'charter', charter: res.status, timestamp: new Date().toISOString() });
    return res;
  }

  syncCharterToAgentsMd(targetPath) {
    const res = injectAgentsMdPointer(this.config, targetPath ? { targetPath } : {});
    this.emit('event', { kind: 'charter', charter: readCharterStatus(this.config), timestamp: new Date().toISOString() });
    return res;
  }

  setCodotEnabled(enabled, source = 'ui') {
    const flag = Boolean(enabled);
    const updated_at = this.store.setCodotEnabled(flag);
    syncSpoolCharter(this.config, flag);
    if (flag) {
      const summary = this.codexUsage.getSummary({ force: true });
      this.store.setMeta('codot_on_baseline_tokens', summary.available ? String(summary.all_time.total_tokens) : '');
      this.store.setMeta('codot_on_since', updated_at);
    } else {
      this.store.setMeta('codot_on_since', '');
    }
    const event = {
      kind: 'mode',
      codot_enabled: flag,
      source,
      timestamp: updated_at,
    };
    this.emit('event', event);
    if(flag) {this.routeReviews();this.dispatchPool();}
    return { codot_enabled: flag, updated_at };
  }

  setWorkspace({ project_id, workspace_root, make_default = true }, retainPrevious=true) {
    const id = String(project_id ?? this.store.getWorkspace().project_id).trim();
    if (!id || id.length > 64 || /[|\x00-\x1f]/.test(id))
      throw new CodotError('INVALID_PROJECT','Use a project ID of 1–64 characters.');
    const known = this.store.listProjects().find(p => p.project_id === id);
    const root = String(workspace_root || known?.workspace_root || '').trim();
    if (!path.isAbsolute(root) || !fs.statSync(root,{throwIfNoEntry:false})?.isDirectory())
      throw new CodotError('INVALID_WORKSPACE','Choose an existing absolute project directory.');
    const ws = {project_id:id, workspace_root:path.resolve(root)};
    if (known && (known.active || this.pendingStops(id).length) && path.relative(known.workspace_root, ws.workspace_root))
      throw new CodotError('PROJECT_BUSY','Finish open tasks before changing the project directory.',409);
    if (!make_default && this.store.getWorkspace().project_id !== id) {
      this.store.setMeta('project:' + id, JSON.stringify(ws));
      this.emit('event', {kind:'workspace', ...ws, timestamp:new Date().toISOString()});
      return ws;
    }
    this.store.atomic(() => this.store.setWorkspace(ws,retainPrevious));
    saveConfigPatch(this.config, {
      projectId: ws.project_id,
      workspaceRoot: ws.workspace_root,
    });
    this.emit('event', { kind: 'workspace', ...ws, timestamp: new Date().toISOString() });
    return ws;
  }

  reportAgentActivity(input = {}, source = 'api') {
    const agentId = String(input.agent_id || input.from || '').trim();
    if (!agentId) {
      throw new CodotError('INVALID_AGENT', 'agent_id is required.');
    }
    const rawScope = String(input.scope || input.activity_scope || 'IDLE').trim().toUpperCase();
    const validScopes = ['IDLE', 'CODOT', 'OTHER', 'BLOCKED'];
    if (!validScopes.includes(rawScope)) {
      throw new CodotError('INVALID_SCOPE', `scope must be one of: ${validScopes.join(', ')}`);
    }
    const statusMap = {
      IDLE: 'IDLE',
      CODOT: 'RUNNING',
      OTHER: 'BUSY_OTHER',
      BLOCKED: 'BLOCKED',
    };
    const status = String(input.status || statusMap[rawScope]).trim().toUpperCase();
    const activity = String(input.activity || input.activity_label || '').trim().slice(0, 120);
    const project = input.project || input.activity_project ? String(input.project || input.activity_project).trim().slice(0, 64) : null;
    const taskId = rawScope === 'CODOT' && input.task_id ? String(input.task_id).trim() : null;

    const updated = this.store.updateAgent(agentId, {
      status,
      activity_scope: rawScope,
      activity_label: activity,
      activity_project: project,
      current_task_id: taskId,
    });
    if (!updated) {
      throw new CodotError('AGENT_NOT_FOUND', `Agent "${agentId}" not found in roster.`, 404);
    }
    this.emit('event', {
      kind: 'agent',
      agent: updated,
      source,
      timestamp: updated.last_seen,
    });
    // If an agent just freed up (IDLE) or went busy with OTHER work / BLOCKED, rebalance pending reviews automatically.
    if (['IDLE', 'OTHER', 'BLOCKED'].includes(rawScope)) {
      this.routeReviews();
      if(rawScope==='IDLE')this.reviews.previewOpen();
    }
    this.dispatchPool();
    return { agent: updated };
  }

  sendMessage(rawEnvelope, source = 'api', creationFingerprint = null) {
    if(rawEnvelope?.type==='PULSE' && source==='spool'){
      // A folder-only client can advertise readiness, never an API model.
      const seat=rawEnvelope.from;
      return this.runtime.pulse({seat,sleep:rawEnvelope.payload?.sleep===true},'spool');
    }
    if (rawEnvelope && String(rawEnvelope.type || '').trim().toUpperCase() === 'HEARTBEAT') {
      const p = rawEnvelope.payload || {};
      return this.reportAgentActivity(
        {
          agent_id: rawEnvelope.from,
          scope: p.scope || p.activity_scope || 'OTHER',
          status: p.status,
          activity: p.activity || p.activity_label || '',
          project: p.project || rawEnvelope.project_id || null,
          task_id: rawEnvelope.task_id || null,
        },
        source
      );
    }
    if (rawEnvelope?.type === 'ASSIGN' && (!rawEnvelope.to || (Array.isArray(rawEnvelope.to) && !rawEnvelope.to.length)))
      rawEnvelope = {...rawEnvelope,to:['auto']};
    const envelope = this.normalizeAndValidateEnvelope(rawEnvelope);
    if (envelope.type === 'STOPPED') {
      return this.confirmStopped({
        task_id:envelope.task_id,project_id:envelope.project_id,revision:rawEnvelope.revision,
        seat:envelope.payload.seat ?? envelope.from,from:envelope.from,
        stopped:envelope.payload.stopped,message_id:envelope.message_id,
      },source);
    }

    if (envelope.type === 'ASSIGN' && source === 'ui') {
      throw new CodotError(
        'UI_DISPATCH_DISABLED',
        'Task dispatch is managed in Codex (MCP/CLI), not from the dashboard UI.',
        403
      );
    }

    // Spool outbox is unauthenticated (same OS user): disallow forging commander dispatch/final approval.
    if (source === 'spool' && envelope.from === 'commander' && ['ASSIGN', 'REVIEW'].includes(envelope.type)) {
      throw new CodotError(
        'SPOOL_COMMANDER_FORBIDDEN',
        'Commander ASSIGN/REVIEW cannot be submitted via unauthenticated spool outbox; use MCP or authenticated CLI/API.',
        403
      );
    }

    if (envelope.type !== 'CANCEL' && !this.store.isCodotEnabled() &&
        !(this.collecting==='preview' && envelope.type==='ASSIGN')) {
      throw new CodotError(
        'CODOT_DISABLED',
        'CoDot mode is currently OFF. Only cancellation and reads are available for tasks.',
        409
      );
    }

    if (envelope.type === 'REVIEW' && envelope.from !== 'commander') {
      const existing = this.store.getTask(envelope.task_id);
      if (existing && existing.author_id && existing.author_id === envelope.from) {
        throw new CodotError(
          'SELF_REVIEW_NOT_ALLOWED',
          `Agent "${envelope.from}" authored ${envelope.task_id} and cannot perform its own first-round review.`,
          400
        );
      }
    }

    const current = this.store.getTask(envelope.task_id);
    if (envelope.type==='REVIEW') envelope.payload.verdict=String(envelope.payload.verdict||'').trim().toUpperCase();
    let prior = null;
    if(rawEnvelope.message_id!=null) {
      if(typeof rawEnvelope.message_id!=='string'||!rawEnvelope.message_id.trim())
        throw new CodotError('INVALID_MESSAGE_ID','Use a nonempty message_id.');
      prior=this.store.db.prepare('SELECT seq,task_id,project_id,type,sender,revision,payload_json FROM messages WHERE message_id=?')
        .get(envelope.message_id);
      const previousPayload=prior && JSON.parse(prior.payload_json);
      // The service annotates cancellations after finding the affected seats.
      // A retry must be compared to what the caller actually submitted.
      if (envelope.type==='CANCEL') {
        if(previousPayload)delete previousPayload.stop_required;
        delete envelope.payload.stop_required;
      }
      if(prior && (prior.task_id!==envelope.task_id||prior.project_id!==envelope.project_id||
          prior.sender!==envelope.from||prior.type!==envelope.type||prior.revision!==envelope.revision||
          envelope.type!=='ASSIGN' && !sameDecision(previousPayload,envelope.payload)))
        throw new CodotError('MESSAGE_ID_CONFLICT','This message_id belongs to another event.',409);
    }
    // Keep explicitly addressed clients, but don't rely on a worker knowing
    // which reviewer will eventually claim this result.
    if (['RESULT','BLOCKED'].includes(envelope.type) && !envelope.to.includes('commander'))
      envelope.to.push('commander');
    if (current && envelope.type==='ASSIGN' && this.store.stops.has(current.task_id))
      throw new CodotError('STOP_PENDING','请先核实并确认原执行席已停写。',409);
    if (current?.assignees.length > 1 && ['ACK','PROGRESS','BLOCKED'].includes(envelope.type) &&
        current.status==='RUNNING' && this.store.hasResult(current,envelope.from))
      throw new CodotError('DELIVERY_COMPLETE','Your result was received. Wait for the other assignees.',409);
    if (envelope.type==='ASSIGN' && envelope.payload.integrates?.length && !this.collecting)
      throw new CodotError('INVALID_BATCH','Declare integrations inside a batch');
    if (envelope.type==='ASSIGN' && envelope.to.includes('commander'))
      throw new CodotError('INVALID_RECIPIENT','Commander cannot execute.');
    if (envelope.type==='ASSIGN' && envelope.to.includes('relay'))
      throw new CodotError('INVALID_RECIPIENT','The relay cannot execute. Choose a worker or auto.');
    // Allow exact retries of a commander REWORK decision with the original
    // message_id after requeue bumped the task to revision + 1.
    if (current && envelope.type==='REVIEW' && envelope.revision===current.revision-1 &&
        envelope.from==='commander' && envelope.payload.verdict==='REWORK' &&
        rawEnvelope.message_id!=null && prior?.type==='REVIEW') {
      const message=this.store.firstEvent(prior.seq-1);
      return {duplicate:true,task:current,message,reason:'DUPLICATE_MESSAGE_ID'};
    }
    if (current && (envelope.revision < current.revision ||
        (envelope.type !== 'ASSIGN' && envelope.revision !== current.revision))) {
      throw new CodotError('STALE_REVISION','Check current task revision.',409);
    }
    if (['REVIEW','RESULT'].includes(envelope.type) && envelope.payload.evidence!=null &&
        typeof envelope.payload.evidence!=='string')
      throw new CodotError('INVALID_EVIDENCE','Provide verification as text in evidence.');
    if (current && envelope.type==='REVIEW') {
      const p=envelope.payload;
      const previous=this.reviews.last(current,'REVIEW');
      const priorContent=this.reviews.content(previous);
      // Only an exact retry may succeed after the original decision changed
      // the task state. Never return a conflicting verdict as a success.
      if (previous?.sender===envelope.from && sameDecision(priorContent,p)) {
        const message=this.store.firstEvent(previous.seq-1);
        return {duplicate:true,task:current,message,
          reason:message.message_id===envelope.message_id?'DUPLICATE_MESSAGE_ID':'DUPLICATE_EVENT_KEY'};
      }
      if (previous?.sender==='commander' && envelope.from==='commander' && priorContent.verdict==='ESCALATE') {
        if (p.verdict!=='REWORK' || p.review_seq==null || rawEnvelope.revision==null)
          throw new CodotError('ESCALATION_PENDING',
            `Resolve the escalation with REWORK, revision ${current.revision}, review_seq ${previous.seq}, or cancel the task.`,409);
      }
    }
    if (envelope.type === 'REVIEW' && envelope.from !== 'commander' &&
        !this.store.listAgents().some(a => a.id === envelope.from && ['worker','reviewer'].includes(a.role)))
      throw new CodotError('REVIEW_NOT_ASSIGNED','Only an assigned seat may review.',409);
    if (current && envelope.type==='REVIEW' && envelope.from!=='commander') {
      if(!envelope.to.includes('commander'))envelope.to.push('commander');
      const group=this.store.reviewGroups().get(current.task_id);
      if (group && (!group.ready || this.store.reviewExclusions(current,group).includes(envelope.from)))
        throw new CodotError('REVIEW_NOT_ASSIGNED','Independent integration review required.',409);
    }
    if (current && envelope.type === 'REVIEW' && envelope.from !== 'commander' &&
        (current.status !== 'PENDING_REVIEW' || current.reviewer_id !== envelope.from || !this.store.isReviewHead(current))) {
      throw new CodotError('REVIEW_NOT_ASSIGNED', 'Only the current reviewer may submit a pending review.', 409);
    }
    if (envelope.type === 'REVIEW') {
      if (!current) throw new CodotError('TASK_NOT_FOUND', 'Unknown review task.', 404);
      const p = envelope.payload;
      if (!['PASS','REWORK','ESCALATE'].includes(p.verdict))
        throw new CodotError('INVALID_VERDICT', 'Explicit review verdict required.');
      if (p.checked_revision != null && Number(p.checked_revision) !== current.revision)
        throw new CodotError('STALE_REVISION', 'Check current task revision.', 409);
      if(p.verdict==='PASS'&&current.status!=='DONE'){
        this.validateReviewInputs(current);
      }
      if(p.request_seq!=null&&(
        envelope.from==='commander'||!this.reviews.current(current)||
        this.reviews.last(current,'REVIEW_REQUEST')?.seq!==p.request_seq))
        throw new CodotError('STALE_REQUEST','Check the latest REVIEW_REQUEST.',409);
      if(p.review_seq!=null&&(envelope.from!=='commander'||
        this.reviews.last(current,'REVIEW')?.seq!==p.review_seq))
        throw new CodotError('STALE_REVIEW','Check current first review.',409);
      if (envelope.from === 'commander') {
        if (p.verdict === 'PASS' && current.status !== 'DONE') {
          const reviewed = (current.status === 'PENDING_FINAL' ||
            (current.status === 'BLOCKED' && current.last_review_verdict === 'ESCALATE'))
            && current.author_id && current.last_review_by === current.reviewer_id
            && !this.store.participants(current).includes(current.last_review_by)
            && this.store.db.prepare(`SELECT 1 FROM messages r JOIN messages v
              ON v.task_id=r.task_id AND v.revision=r.revision AND v.seq>r.seq
              WHERE r.task_id=? AND r.revision=? AND r.type='RESULT' AND r.sender=?
                AND v.type='REVIEW' AND v.sender=?`).get(current.task_id,current.revision,current.author_id,current.reviewer_id);
          if (!reviewed) throw new CodotError('REVIEW_REQUIRED','Independent review required before approval.',409);
          if (!p.evidence?.trim() && this.reviews.assignment(current)?.require_evidence &&
              this.reviews.packet(current).missing_evidence)
            throw new CodotError('EVIDENCE_REQUIRED',
              'Provide verification in evidence or a verified tracked output before final approval.',409);
        } else if (p.verdict !== 'PASS' && !['PENDING_FINAL','BLOCKED','REWORK'].includes(current.status)) {
          throw new CodotError('INVALID_STATE','Wait for independent review or a blocked task.',409);
        }
        if (p.verdict === 'REWORK') envelope.to = ['relay'];
      }
    }
    if (envelope.type === 'BLOCKED' && envelope.payload.block_kind != null &&
        !['ERROR','AWAITING_EVIDENCE'].includes(envelope.payload.block_kind))
      throw new CodotError('INVALID_BLOCK_KIND','Expected ERROR or AWAITING_EVIDENCE.');
    if (current && !['CANCELLED','DONE'].includes(current.status) &&
        (['ACK','PROGRESS','RESULT'].includes(envelope.type) ||
         envelope.type==='REVIEW' && envelope.payload.verdict==='PASS')) this.store.assertWorkspace(current);
    if (current && (['ACK','RESULT'].includes(envelope.type) ||
        envelope.type==='PROGRESS' && envelope.payload.model!=null)) {
      const model=this.ledger.assigned(current.task_id,current.revision)?.model;
      if (model && model!=='native' && model!==envelope.payload.model)
        throw new CodotError('MODEL_MISMATCH','Report the exact model specified by this assignment.',409);
    }
    if (current && ['RESULT','BLOCKED'].includes(envelope.type) &&
        !['CANCELLED','DONE'].includes(current.status)) {
      if (!current.assignees.includes(envelope.from))
        throw new CodotError('NOT_ASSIGNED','Not your assignment.',409);
      if (!['ASSIGNED','RUNNING','REWORK'].includes(current.status) &&
          !this.store.db.prepare('SELECT 1 FROM messages WHERE task_id=? AND revision=? AND sender=? AND type=? AND project_id=?')
            .get(current.task_id,current.revision,envelope.from,envelope.type,envelope.project_id))
        throw new CodotError('INVALID_STATE','Resume blocked work through a new scheduled revision.',409);
    }
    if (envelope.type==='ASSIGN' && envelope.from!=='commander') throw new CodotError('NOT_COMMANDER','Only commander can enqueue.');
    if (envelope.type === 'ASSIGN') {
      if (current && current.revision===envelope.revision) {
        const message=this.store.listMessages({taskId:current.task_id,type:'ASSIGN',limit:1})[0];
        const known=this.store.db.prepare('SELECT * FROM assignment_requests WHERE message_id=?').get(envelope.message_id);
        const delivered=message?.message_id===envelope.message_id && sameDecision(message.payload,envelope.payload)
          && isDeepStrictEqual(message.to,envelope.to);
        if (known && (known.task_id!==current.task_id || known.revision!==current.revision ||
            !delivered && known.fingerprint && known.fingerprint!==(creationFingerprint??('raw:'+creationHash(rawEnvelope)))))
          throw new CodotError('MESSAGE_ID_CONFLICT','This message_id identifies another assignment.',409);
        return {duplicate:true,reason:known||delivered?'DUPLICATE_MESSAGE_ID':'DUPLICATE_REVISION',task:current,message:message?.revision===current.revision?message:null};
      }
      return this.dispatchPool(envelope,source==='selftest',creationFingerprint??('raw:'+creationHash(rawEnvelope)));
    }
    if(current?.status==='QUEUED' && envelope.type!=='CANCEL')
      throw new CodotError('NOT_ASSIGNED','Task has no active assignment.',409);
    if (current && ['ACK','PROGRESS','RESULT'].includes(envelope.type) && current.assignees.length &&
        !current.assignees.includes(envelope.from) && !(envelope.type==='PROGRESS' && envelope.from==='relay') && current.status!=='CANCELLED')
      throw new CodotError('NOT_ASSIGNED','Not your assignment.',409);
    const result = this.store.atomic(() => {
      const latest = this.store.getTask(envelope.task_id);
      if (latest?.revision !== current?.revision || latest?.status !== current?.status ||
          latest?.reviewer_id !== current?.reviewer_id)
        throw new CodotError('STALE_TASK','Task changed while processing message.',409);
      if (current && envelope.type==='CANCEL') {
        envelope.to = [...new Set([...envelope.to,...current.assignees,'commander'])];
        envelope.payload.stop_required = current.status==='BLOCKED'
          ? this.pendingStops(current.project_id).filter(h=>h.task_id===current.task_id).map(h=>h.seat)
          : this.store.stops.required(current,envelope.type,envelope.from);
      }
      const inserted = this.store.insertMessage(envelope, source);
      if (inserted.duplicate && envelope.type==='REVIEW' &&
          (inserted.message.type!=='REVIEW' || inserted.message.task_id!==envelope.task_id ||
            inserted.message.from!==envelope.from || inserted.message.revision!==envelope.revision ||
            !sameDecision(inserted.message.payload,envelope.payload)))
        throw new CodotError('MESSAGE_ID_CONFLICT','This request conflicts with an existing decision.',409);
      if (!inserted.duplicate && current && (envelope.type==='CANCEL' ||
          envelope.type==='BLOCKED' && current.assignees.length>1)) {
        inserted.stopping = this.store.stops.reserve(current,envelope.type,envelope.from);
      }
      if (!inserted.duplicate && current && !['CANCELLED','DONE'].includes(current.status) &&
          !(envelope.type==='RESULT' && inserted.task.status==='RUNNING'))
        this.ledger.record(envelope,source);
      if (!inserted.duplicate && envelope.type === 'REVIEW' && envelope.from === 'commander' &&
          envelope.payload.verdict === 'REWORK') {
        this.pool.requeue(current, envelope.payload);
        inserted.task = this.store.getTask(current.task_id);
      }
      return inserted;
    });
    if (result.duplicate) {
      return {
        duplicate: true,
        reason: result.reason,
        message: result.message,
        task: this.store.getTask(result.message.task_id),
      };
    }

    // Write verbatim inbox copies for target recipients (supports folder-only agents).
    this.deliverToSpool(result.message);

    const { conflicts } = this.store.computePathConflicts(result.message.task_id);
    const taskConflicts = conflicts.filter(
      (c) => c.task_a === result.message.task_id || c.task_b === result.message.task_id
    );

    const event = {
      kind: 'message',
      seq: result.message.seq,
      message: result.message,
      task: result.task,
      conflicts: taskConflicts,
      timestamp: result.message.timestamp,
    };
    this.emit('event', event);
    if (envelope.type==='BLOCKED') {
      for (const seat of result.stopping || []) this.notify(result.task,'STOP_REQUEST',[seat,'relay'],
        {seat,summary:'同组任务遇阻，请停止写入并明确确认已停止。'},seat);
    }
    if (envelope.type === 'REVIEW' && envelope.from === 'commander' && result.task.status === 'DONE') {
      this.notify(result.task,'TASK_CLOSED',[...result.task.assignees,result.task.reviewer_id,'relay'],
        {summary:'终审通过，本单结束。'},result.message.seq);
    }
    if (!this.stopping && envelope.type==='CANCEL') {
      const orphaned=this.store.db.prepare(`SELECT p.task_id FROM pool_jobs p JOIN tasks t ON t.task_id=p.task_id
        AND p.revision=t.revision WHERE t.status='QUEUED' AND
        (json_extract(p.request,'$.payload.precheck_of')=? OR EXISTS
        (SELECT 1 FROM json_each(p.request,'$.payload.integrates') i WHERE json_extract(i.value,'$.task_id')=?))`)
        .all(envelope.task_id,envelope.task_id);
      for (const row of orphaned) {
        if(this.store.getTask(row.task_id)?.status==='QUEUED')this.cancelTask(row.task_id,'Integration input cancelled');
      }
    }
    const batchFinal=this.batchingFinals&&envelope.type==='REVIEW'&&envelope.from==='commander';
    if (!batchFinal&&!this.stopping && ['RESULT','CANCEL','REVIEW','BLOCKED'].includes(envelope.type)) {
      this.routeReviews();
      this.dispatchPool();
      this.reviews.previewOpen();
      result.task = this.store.getTask(envelope.task_id);
    }

    return {
      duplicate: false,
      message: result.message,
      task: result.task,
      ...(result.stopping?.length ? {pending_stops:this.pendingStops(envelope.project_id)
        .filter(h=>h.task_id===envelope.task_id)} : {}),
      conflicts: taskConflicts,
    };
  }

  configureSpeed({mode,project_id,priority,min,max,require_online,require_review_online}) {
    const policy=this.store.speed();
    if (mode!==undefined && !['turbo','balanced','eco'].includes(mode))
      throw new CodotError('INVALID_MODE','Unknown speed');
    if ([require_online,require_review_online].some(v=>v!==undefined && (typeof v!=='boolean'||!project_id)))
      throw new CodotError('INVALID_POLICY','Online requirements need a project_id and boolean flags');
    if (project_id!==undefined) {
      // A partial policy update must not erase the other controls.
      const previous=Object.hasOwn(policy.projects,project_id)?policy.projects[project_id]:{};
      if(priority===undefined)priority=previous.priority??0;
      if(min===undefined)min=previous.min??0;
      if(max===undefined)max=previous.max??6;
      if (!this.store.listProjects().some(p=>p.project_id===project_id) ||
          ![priority,min,max].every(Number.isInteger) || min<0 || max<1 || min>max || max>6 || priority<0 || priority>100)
        throw new CodotError('INVALID_LIMIT','Invalid project limits');
      const projects={...policy.projects,[project_id]:{priority,min,max,
        require_online:require_online??previous.require_online??false,
        require_review_online:require_review_online??previous.require_review_online??false}};
      if (Object.values(projects).reduce((n,x)=>n+x.min,0)>6)
        throw new CodotError('INVALID_LIMIT','项目最低保障席位总数超过六席');
      this.store.setMeta('project_limits',JSON.stringify(projects));
    }
    if (mode) this.store.setMeta('speed',mode);
    this.routeReviews();
    this.dispatchPool();
    this.emit('event',{kind:'mode',speed:this.store.speed()});
    return this.store.speed();
  }

  createBatch(tasks,source='api') {
    const replay=this.#queueBatch(tasks,source,false);
    if(replay)return replay;
    this.dispatchPool();
    this.emit('event',{kind:'agent'});
    return tasks.map(t=>this.store.getTask(t.task_id));
  }

  // Run the same validation, dependency, lock and seat planner as a real
  // batch. Never cross the dispatchPool boundary that publishes events/files.
  previewBatch(tasks,source='api',scenario) {
    const rollback = Symbol('preview');
    let preview;
    try {
      this.store.atomic(()=>{
        this.#queueBatch(tasks,source,true);
        this.pool.dispatch(scenario);
        preview=this.pool.preview(tasks.map(t=>t.task_id),scenario?.links);
        throw rollback;
      });
    } catch (error) {
      if (error!==rollback) throw error;
    }
    return preview;
  }

  // Both plans see the same connections and database state. The existing
  // preview rolls each plan back to its own savepoint before the next run.
  comparePlans({project_id,plans,simulation}){
    if(!Array.isArray(plans)||plans.length!==2||!project_id||
       plans.some(p=>!Array.isArray(p?.tasks)||p.tasks.some(t=>t?.project_id!==project_id)))
      throw new CodotError('INVALID_PLANS','请提供同一项目的两份批次');
    return this.store.atomic(()=>{
      const links=this.runtime.links(),policy=this.store.speed();
      if(simulation!=null){
        const {online,max}=simulation;
        if(!Array.isArray(online)||online.some(id=>!links.has(id))||!Number.isInteger(max)||max<1||max>6)
          throw new CodotError('INVALID_SCENARIO','请核对席位及并发上限');
        for(const link of links.values()){
          link.connected=online.includes(link.id);
          link.state=link.connected?'READY':'LOST';
        }
        const current=Object.hasOwn(policy.projects,project_id)?policy.projects[project_id]:{};
        policy.projects={...policy.projects,[project_id]:{...current,priority:current.priority??0,
          min:Math.min(max,current.min??0),max}};
      }
      return plans.map(({tasks})=>{
        try{return {plan:this.previewBatch(tasks,'api',{links,policy})}}
        catch(error){
          if(!(error instanceof CodotError))throw error;
          return {error:error.message};
        }
      });
    });
  }

  #queueBatch(tasks,source,preview) {
    if (!preview && !this.store.isCodotEnabled()) throw new CodotError('CODOT_DISABLED','CoDot disabled',409);
    if (!Array.isArray(tasks) || !tasks.length || tasks.length>this.store.speed().batch ||
        tasks.some(t=>typeof t?.task_id!=='string' || !t.task_id.trim() || t.task_id!==t.task_id.trim() ||
          (t.assignees && (!Array.isArray(t.assignees) || t.assignees.some(id=>String(id).trim()==='relay'))) || t.to || t.assignee || t.from) ||
        new Set(tasks.map(t=>t.task_id.trim())).size!==tasks.length)
      throw new CodotError('INVALID_BATCH','Use distinct new task IDs within the current mode limit.');
    if (new Set(tasks.map(t=>t.message_id).filter(Boolean)).size!==tasks.filter(t=>t.message_id).length)
      throw new CodotError('INVALID_BATCH','Duplicate message IDs');
    const members=new Set();
    // Explicit preparation and preflight tasks are independently assigned, never auto-approved.
    tasks=tasks.map(t=>({...t,integrates:t.integrates?[...t.integrates]:undefined}));
    if(tasks.some(t=>t.prepare_for&&t.precheck_of))throw new CodotError('INVALID_BATCH','Choose one stage per task');
    for (const t of tasks) {
      if (t.prepare_for) {
        const target=tasks.find(x=>x.task_id===t.prepare_for);
        if(!target?.integrates?.length || t.task_id===target.task_id)throw new CodotError('INVALID_BATCH','Unknown integration target');
        target.integrates.push(t.task_id);
        t.kind='prepare';
      }
    }
    for (const t of tasks) {
      if(t.precheck_of){
        const target=tasks.find(x=>x.integrates?.includes(t.precheck_of));
        const input=tasks.find(x=>x.task_id===t.precheck_of);
        if (!target||target===t||t.integrates||t.prepare_for||t.assignees?.length>1||!input||input.precheck_of)
          throw new CodotError('INVALID_BATCH','Precheck requires a sibling input in this integration');
        const pin=String(t.assignees?.[0]||'auto').trim();
        if(pin!=='auto'&&!(t.pin_timeout_min>0)&&input.assignees?.some(a=>String(a).trim()===pin)&&!(input.pin_timeout_min>0))
          throw new CodotError('INVALID_BATCH','Precheck and input cannot both be pinned to the same seat');
        target.integrates.push(t.task_id);
        t.kind='precheck';
      }
    }
    for (const job of tasks.filter(t=>t.integrates?.length)) {
      if (new Set(job.integrates).size!==job.integrates.length) throw new CodotError('INVALID_BATCH','Duplicate input');
      if (job.depends_on?.length) throw new CodotError('INVALID_BATCH','Use integrates alone for a shared build.');
      for (const id of job.integrates) {
        const input=tasks.find(t=>t.task_id===id);
        if (!input || members.has(id) || input.integrates?.length || input.depends_on?.length)
          throw new CodotError('INVALID_BATCH','Use independent inputs in the same batch.');
        for (const sibling of tasks.filter(t=>members.has(t.task_id) && job.integrates.includes(t.task_id))) {
          const locks=normalizeList(input.resource_locks).map(x=>x.toLowerCase());
          if (normalizeList(sibling.resource_locks).some(x=>locks.includes(x.toLowerCase())))
            throw new CodotError('INVALID_BATCH','Input resource locks must be disjoint');
        }
        members.add(id);
      }
    }
    if(tasks.some(t=>this.store.getTask(t.task_id))){
      // A retry is all-or-nothing, just like the original transaction.
      const receipts=tasks.map(t=>this.creationReceipt(t));
      if(!preview&&source!=='ui'&&receipts.every(Boolean))return receipts.map(r=>r.task);
      throw new CodotError('INVALID_BATCH','Use distinct new task IDs or retry every original message_id.');
    }
    this.store.atomic(()=>{
      this.collecting=preview?'preview':true;
      try {
        for (const task of [...tasks].sort((a,b)=>Number(!!a.integrates?.length)*2+Number(!!a.precheck_of)-Number(!!b.integrates?.length)*2-Number(!!b.precheck_of)))
          this.createTask(task,source);
      } finally { this.collecting=false; }
    });
  }

  // The live group drops superseded members. Read the actual handoff
  // so untracked builds and prechecks also keep their revision boundary.
  validateReviewInputs(task,rejected){
    const p=this.ledger.assigned(task.task_id,task.revision);
    const inputs=p?.integrates?.length?p.integrates:p?.precheck_of?p.shared_inputs:[];
    for(const {task_id,revision} of inputs||[]){
      const current=this.store.getTask(task_id);
      if(current?.revision!==revision||!['PENDING_REVIEW','PENDING_FINAL','DONE'].includes(current.status)
        ||rejected?.has(task_id+'#'+revision))
        throw new CodotError('INVALIDATED_INPUT','Invalidated input '+task_id+' r'+revision+'. Check the latest inputs before approval.',409);
    }
  }

  taskDetail({task_id,project_id,revision}) {
    const task=this.store.getTask(task_id);
    if(!task || project_id!=null && task.project_id!==project_id)
      throw new CodotError('TASK_NOT_FOUND','Unknown task in this project.',404);
    if(revision!=null && task.revision!==revision)
      throw new CodotError('STALE_REVISION','Check current task revision.',409);
    const assignment=this.reviews.assignment(task);
    const verification=this.reviews.packet(task,{full:true,assignment});
    const recent=this.store.listMessages({taskId:task_id,limit:6}).filter(m=>m.revision===task.revision);
    // Long handoffs should not displace the original proof.
    for(const seq of [verification.result_seq,verification.first_review_seq])
      if(seq && !recent.some(m=>m.seq===seq))recent.push(this.store.firstEvent(seq-1));
    recent.sort((a,b)=>a.seq-b.seq);
    return {task,assignment,recent,verification,inputs:this.ledger.get(task_id,task.revision)?.manifest.inputs};
  }

  async reviewInbox(args={},signal){
    const {seat,limit=12,project_id,timeout_ms=0,claim=false,task_ids}=args;
    const commander=seat==='commander';
    if(!commander&&!this.store.listAgents().some(a=>a.id===seat&&['worker','reviewer'].includes(a.role)))
      throw new CodotError('UNKNOWN_SEAT','Specify commander or an execution seat.');
    if(task_ids!==undefined&&(!commander||!Array.isArray(task_ids)||!task_ids.length||task_ids.length>24||
      task_ids.some(id=>typeof id!=='string'||!id.trim())))
      throw new CodotError('INVALID_TASKS','Specify 1–24 task IDs for commander review.');
    if((project_id!=null&&(typeof project_id!=='string'||!project_id.trim()))||
       !Number.isInteger(limit)||limit<1||limit>24||
       !Number.isInteger(timeout_ms)||timeout_ms<0||timeout_ms>120000||
       typeof claim!=='boolean'||commander&&claim||!commander&&timeout_ms)
      throw new CodotError('INVALID_INBOX','Only commander may wait. Only a reviewer can claim. Limit 1–24.');
    const read=()=>this.reviews.read(args);
    const initial=read();
    if(!timeout_ms||!initial.enabled||initial.total||signal?.aborted)return initial;
    // State, not a consumed notification, is the source of truth. Never wait
    // for an entire batch. Coalesce changes in the same synchronous dispatch.
    return new Promise((resolve,reject)=>{
      let done=false,queued=false;
      const finish=(value,error)=>{
        if(done)return;
        done=true;
        clearTimeout(timer);
        this.off('event',wake);
        signal?.removeEventListener('abort',abort);
        if(error)reject(error);else resolve(value);
      };
      const inspect=(timeout=false)=>{
        if(done)return;
        queued=false;
        try{
          const page=read();
          if(page.total||!page.enabled)finish(page);
          else if(timeout)finish({...page,timeout:true});
        }catch(e){finish(null,e)}
      };
      const wake=e=>{
        if(queued||!(e.kind==='mode'||e.kind==='message'&&
          (!project_id||project_id===e.message.project_id)&&e.message.type==='REVIEW'))return;
        queued=true;
        queueMicrotask(inspect);
      };
      const abort=()=>finish({...initial,aborted:true});
      const timer=setTimeout(()=>inspect(true),timeout_ms);
      this.on('event',wake);
      signal?.addEventListener('abort',abort,{once:true});
    });
  }

  reviewBatch({from,reviews}) {
    if (!from || !Array.isArray(reviews) || !reviews.length || reviews.length>24)
      throw new CodotError('INVALID_BATCH','Expected 1–24 explicit decisions.');
    // Independent validation, persistence and notifications for each decision.
    // For a page of final approvals, dispatch newly unblocked jobs together.
    // Don't approve a build on the same page as a conflicting upstream
    // decision, even if the build appears before its inputs in the page.
    const rejected=new Set(reviews.filter(x=>['REWORK','ESCALATE'].includes(String(x?.verdict).toUpperCase()))
      .map(x=>x.task_id+'#'+x.revision));
    const merge=from==='commander'&&reviews.length>1&&reviews.every(x=>x?.verdict==='PASS');
    let changed=false;
    if(merge)this.batchingFinals=true;
    try {
      return reviews.map(item=>{
        try {
          if (!item?.task_id || !Number.isInteger(item.revision) || item.revision<1 || !item.verdict)
            throw new Error('Specify task_id, revision and verdict');
          if(rejected.size&&String(item.verdict).toUpperCase()==='PASS')
            this.validateReviewInputs(item,rejected);
          const {task,duplicate}=this.submitReview(item.task_id,{...item,from});
          if(!duplicate)changed=true;
          return {task_id:item.task_id,status:task.status,revision:task.revision,duplicate};
        } catch (e) { return {task_id:item?.task_id,error:e.message}; }
      });
    } finally {
      if(merge){
        this.batchingFinals=false;
        if(changed){
          this.routeReviews();
          this.dispatchPool();
          this.reviews.previewOpen();
        }
      }
    }
  }

  claimReview({task_id,revision,seat,action='claim',request_seq}) {
    const task=this.store.getTask(task_id);
    const last=this.store.listMessages({taskId:task_id,type:'REVIEW_REQUEST',limit:1})[0];
    if (!this.store.isCodotEnabled() || task?.status!=='PENDING_REVIEW' || task.revision!==revision ||
        seat!==task.reviewer_id || !this.store.isReviewHead(task) || !last?.to.includes(seat) ||
        last.revision!==revision || last.seq!==request_seq || !['claim','release'].includes(action))
      throw new CodotError('INVALID_CLAIM','Check the current REVIEW_REQUEST.',409);
    const expires=Date.now()+(action==='claim'?600000:60000);
    this.store.db.prepare('INSERT OR REPLACE INTO review_claims VALUES(?,?,?,?,?)')
      .run(task_id,revision,seat,expires,Number(action==='release'));
    this.routeReviews();
    this.dispatchPool();
    // Claims do not advance the message cursor. Refresh open dashboards explicitly.
    this.emit('event',{kind:'reviewers',task_id,revision,seat,action});
    return {task_id,revision,seat,action,expires,request_seq};
  }

  dispatchPool(envelope=null,immediate=false,creationFingerprint=null) {
    if (!this.store.isCodotEnabled() && this.collecting!=='preview') return;
    if (!envelope && !this.store.db.prepare("SELECT 1 FROM tasks WHERE status='QUEUED' LIMIT 1").get()) return;
    if (this.collecting && envelope) {
      this.pool.queue(envelope,false,creationFingerprint);
      return this.store.getTask(envelope.task_id);
    }
    const assigned=this.store.atomic(()=>{
      if(envelope) this.pool.queue(envelope,false,creationFingerprint);
      const results=this.pool.dispatch();
      // A loopback test has no worker to pick it up after this call returns.
      // Undo all scheduling decisions before emitting events if it cannot start.
      if(immediate&&!results.some(r=>r.task.task_id===envelope.task_id))
        throw new CodotError('BUSY','Self-test cannot start with current seat or capacity limits.',409);
      return results;
    });
    for (const result of assigned) {
      this.deliverToSpool(result.message);
      this.emit('event',{kind:'message',seq:result.message.seq,...result,conflicts:[],timestamp:result.message.timestamp});
    }
    for(const {message,task} of assigned)
      if(message.payload.integrates?.length)this.reviews.preview(task);
    if (!envelope) return;
    const issued=assigned.find(r=>r.task.task_id===envelope.task_id);
    if(!issued) this.emit('event',{kind:'agent',timestamp:new Date().toISOString()});
    const task=this.store.getTask(envelope.task_id);
    return {duplicate:false,task,message:issued?.message??null,
      queue:task.status==='QUEUED'?this.pool.snapshot().queue.find(j=>j.task_id===task.task_id):undefined,
      conflicts:this.store.computePathConflicts(task.task_id).conflicts};
  }

  // Resolve idempotency before deriving an automatic ID, revision or default
  // project. A replay must not dispatch work, including after a daemon restart.
  creationReceipt(input) {
    if(input.message_id===undefined)return;
    if(typeof input.message_id!=='string'||!input.message_id.trim())
      throw new CodotError('INVALID_MESSAGE_ID','Use a nonempty message_id.');
    const id=input.message_id.trim();
    const known=this.store.db.prepare('SELECT * FROM assignment_requests WHERE message_id=?').get(id);
    const sent=this.store.db.prepare('SELECT seq,task_id,revision,type FROM messages WHERE message_id=?').get(id);
    const prior=known||sent;
    if(!prior)return;
    const task=this.store.getTask(prior.task_id);
    if(!task || sent && sent.type!=='ASSIGN' ||
        input.task_id!=null && String(input.task_id).trim()!==prior.task_id ||
        input.project_id!=null && String(input.project_id).trim()!==task.project_id ||
        input.workspace_root!=null && path.relative(String(input.workspace_root),task.workspace_root) ||
        input.revision!=null && Number(input.revision)!==prior.revision ||
        (known?.fingerprint ? known.fingerprint!==creationHash(input) : String(input.objective||'').trim()!==task.objective))
      throw new CodotError('MESSAGE_ID_CONFLICT','This message_id identifies another request. Use a new message_id.',409);
    if(task.revision!==prior.revision)
      throw new CodotError('STALE_REVISION',`This message_id belongs to ${prior.task_id} revision ${prior.revision}.`,409);
    return {duplicate:true,reason:'DUPLICATE_MESSAGE_ID',task,
      message:sent?this.store.firstEvent(sent.seq-1):null};
  }

  createTask(input = {}, source = 'api') {
    if (source === 'ui') {
      throw new CodotError(
        'UI_DISPATCH_DISABLED',
        'Task dispatch is managed in Codex (MCP/CLI), not from the dashboard UI.',
        403
      );
    }
    const replay=this.creationReceipt(input);
    if(replay)return replay;
    const ws = this.store.getWorkspace();
    const taskId = input.task_id ? String(input.task_id).trim() : this.store.nextTaskId();
    const existing = this.store.getTask(taskId);
    const revision = input.revision!=null
      ? Number(input.revision)
      : existing
        ? existing.revision + 1
        : 1;

    const rawTo = Array.isArray(input.to)
      ? input.to
      : Array.isArray(input.assignees)
        ? input.assignees
        : input.assignee
          ? [input.assignee]
          : ['auto'];

    const recipients = [...new Set(rawTo.map((v) => String(v).trim()).filter(Boolean))];
    if (recipients.length === 0) {
      recipients.push('auto');
    }

    const charter = readCharterStatus(this.config);
    const payload = {
      kind:input.kind,estimate_min:input.estimate_min,model:input.model,effort:input.effort,
      allow_remote:input.allow_remote===true,require_online:input.require_online,
      require_review_online:input.require_review_online,
      track_inputs:input.track_inputs,track_outputs:input.track_outputs,cache_key:input.cache_key,
      prepare_for:input.prepare_for,precheck_of:input.precheck_of,
      integrates: input.integrates?.map(id=>({task_id:id,revision:this.store.getTask(id)?.revision})),
      priority: input.priority,
      difficulty: input.difficulty,
      required_tags: input.required_tags,
      depends_on: input.depends_on,
      dependency_mode: input.dependency_mode,
      require_evidence: input.require_evidence,
      supports: input.supports,
      preferred_seat: input.preferred_seat,
      pin_timeout_min: input.pin_timeout_min,
      resource_locks: input.resource_locks,
      title: String(input.title || taskId).trim().slice(0, 120),
      objective: String(input.objective || '').trim(),
      inputs: normalizeList(input.inputs),
      allowed_paths: normalizeList(input.allowed_paths),
      forbidden_paths: normalizeList(input.forbidden_paths),
      deliverables: normalizeList(input.deliverables),
      acceptance: normalizeList(input.acceptance),
      reviewer_id: String(input.reviewer_id || existing?.reviewer_id || 'reviewer-1').trim(),
      supersedes: existing ? existing.revision : null,
      risks: String(input.risks || '').trim(),
      charter_version: charter.charter_version,
      charter_sha256: charter.sha256_short,
      charter_path: charter.managed_path,
    };

    if (!payload.objective) {
      throw new CodotError('MISSING_OBJECTIVE', 'Task objective is required.');
    }

    return this.sendMessage(
      {
        message_id: input.message_id || `msg_${crypto.randomUUID()}`,
        project_id: input.project_id ?? existing?.project_id ?? ws.project_id,
        task_id: taskId,
        revision,
        type: 'ASSIGN',
        from: input.from || 'commander',
        to: recipients,
        workspace_root: input.workspace_root || existing?.workspace_root,
        payload,
      },
      source, creationHash(input)
    );
  }

  submitReview(taskId, input = {}, source = 'api') {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new CodotError('TASK_NOT_FOUND', `Task ${taskId} not found.`, 404);
    }
    const reviewer = String(input.from || 'commander').trim();
    if(input.project_id!==undefined&&input.project_id!==task.project_id)
      throw new CodotError('PROJECT_MISMATCH','Check the review project.',409);
    for(const field of ['revision','request_seq','review_seq']) {
      if(input[field]!==undefined && (!Number.isSafeInteger(input[field])||input[field]<1))
        throw new CodotError('INVALID_REVIEW','Use a positive integer for '+field);
    }
    if (input.evidence!=null && typeof input.evidence!=='string')
      throw new CodotError('INVALID_EVIDENCE','Provide verification as text in evidence.');
    const verdict = String(input.verdict || '').toUpperCase();
    if(verdict==='REWORK' && reviewer==='commander' && task.last_review_by==='commander' &&
        task.last_review_verdict==='ESCALATE' && input.revision===undefined)
      throw new CodotError('ESCALATION_PENDING','Specify the revision and review_seq of the escalation.',409);
    if (!['PASS', 'REWORK', 'ESCALATE'].includes(verdict)) {
      throw new CodotError('INVALID_VERDICT', 'Verdict must be PASS, REWORK, or ESCALATE.');
    }
    const recipients = reviewer === 'commander'
      ? ['relay']
      : ['commander'];

    return this.sendMessage(
      {
        message_id: input.message_id || `msg_${crypto.randomUUID()}`,
        project_id: task.project_id,
        task_id: task.task_id,
        revision: input.revision ?? task.revision,
        type: 'REVIEW',
        from: reviewer,
        to: recipients,
        workspace_root: task.workspace_root,
        payload: {
          verdict,
          checked_revision: input.revision ?? task.revision,
          request_seq:input.request_seq,review_seq:input.review_seq,
          evidence: String(input.evidence || '').trim(),
          notes: String(input.notes || input.evidence || '').trim(),
          issues: normalizeList(input.issues),
        },
      },
      source
    );
  }

  pendingStops(projectId = null) {
    return this.store.pendingStops(projectId);
  }

  confirmStopped({task_id,revision,seat,from,project_id,stopped,message_id} = {}, source = 'api') {
    if (stopped!==true || !Number.isSafeInteger(revision) || revision<1 ||
        typeof seat!=='string' || !seat || typeof task_id!=='string' || !task_id)
      throw new CodotError('INVALID_STOP','Specify task_id, revision, seat and stopped=true.');
    if (source==='ui' || (from!==seat && from!=='commander') || (source==='spool' && from==='commander'))
      throw new CodotError('STOP_NOT_AUTHORIZED','Only the affected seat or a verified commander may confirm the stop.',403);
    const receipt = this.store.atomic(()=>{
      const task = this.store.getTask(task_id);
      if (!task) throw new CodotError('TASK_NOT_FOUND','Unknown task.',404);
      if (task.revision!==revision || (project_id!=null && task.project_id!==project_id))
        throw new CodotError('STALE_REVISION','Confirm the correct project and revision.',409);
      const result = this.store.stops.confirm(task,seat,from,source,message_id);
      if (!result) throw new CodotError('NO_STOP_REQUEST','No stop requested for this seat and revision.',409);
      return result;
    });
    if (!receipt.duplicate) {
      this.deliverToSpool(receipt.message);
      this.emit('event',{kind:'message',seq:receipt.message.seq,...receipt,conflicts:[],timestamp:receipt.message.timestamp});
      this.routeReviews();
      this.dispatchPool();
    }
    return {...receipt,task_id,revision,seat,pending_stops:this.pendingStops(receipt.task.project_id).filter(h=>h.task_id===task_id)};
  }

  cancelTask(taskId, reason = 'Cancelled by user', from = 'commander', source = 'api', revision) {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new CodotError('TASK_NOT_FOUND', `Task ${taskId} not found.`, 404);
    }
    if(revision!==undefined&&revision!==task.revision)
      throw new CodotError('STALE_REVISION','任务修订已变化，请重新核对后再终止。',409);
    const targets = [...new Set([...(task.assignees || []), task.reviewer_id, 'relay', 'commander'].filter(Boolean))];
    return this.sendMessage(
      {
        project_id: task.project_id,
        task_id: task.task_id,
        revision: task.revision,
        type: 'CANCEL',
        from,
        to: targets,
        workspace_root: task.workspace_root,
        payload: {
          status: 'CANCELLED',
          reason: String(reason || 'Cancelled by user'),
        },
      },
      source
    );
  }

  stopAll(reason = 'Emergency stop triggered from dashboard', source = 'ui', projectId = null) {
    const activeStatuses = new Set(['QUEUED','ASSIGNED', 'RUNNING', 'PENDING_REVIEW', 'PENDING_FINAL', 'REWORK', 'BLOCKED']);
    const active = this.store.listOpenTasks().filter((t) => activeStatuses.has(t.status) && (!projectId || t.project_id === projectId));
    const cancelled = [];
    // Do not issue queued assignments while cancelling the project snapshot.
    this.stopping = true;
    try {
      for (const t of active) {
        const res = this.cancelTask(t.task_id, reason, 'commander', source);
        if (!res.duplicate) cancelled.push(t.task_id);
      }
    } finally {
      this.stopping = false;
      this.routeReviews();
      this.dispatchPool();
    }
    return { cancelled,pending_stops:this.pendingStops(projectId) };
  }

  runSelfTest() {
    const wasEnabled = this.store.isCodotEnabled();
    if (!this.pool.snapshot().seats.find(a=>a.id==='worker-2')?.free)
      throw new CodotError('BUSY','Self-test seat is busy.',409);
    if (!wasEnabled) {
      throw new CodotError('CODOT_DISABLED', 'Turn ON CoDot mode to run the loopback self-test.', 409);
    }
    const ws = this.store.getWorkspace();
    const taskId = this.store.nextTaskId();
    const markerPath = path.join(ws.workspace_root, '.codot', 'selftest', `${taskId}.txt`);

    const step1 = this.createTask(
      {
        task_id: taskId,
        title: `Self-Test Loopback (${taskId})`,
        require_online:false,require_review_online:false,
        assignee: 'worker-2',
        reviewer_id: 'reviewer-1',
        objective: 'Simulated local relay self-test verifying ASSIGN -> ACK -> RESULT -> REVIEW -> DONE without invoking any external model.',
        allowed_paths: [`.codot/selftest/${taskId}.txt`],
        deliverables: [markerPath],
        acceptance: ['Message envelope persisted, deduplicated, routed to spool, and finalized.'],
      },
      'selftest'
    );

    const dup = this.sendMessage(step1.message, 'selftest');

    this.sendMessage(
      {
        project_id: ws.project_id,
        task_id: taskId,
        revision: 1,
        type: 'ACK',
        from: 'worker-2',
        to: ['relay', 'commander'],
        workspace_root: ws.workspace_root,
        payload: { status: 'RUNNING', evidence: 'Loopback ACK received.' },
      },
      'selftest'
    );

    this.sendMessage(
      {
        project_id: ws.project_id,
        task_id: taskId,
        revision: 1,
        type: 'RESULT',
        from: 'worker-2',
        to: ['reviewer-1', 'relay'],
        workspace_root: ws.workspace_root,
        payload: {
          status: 'DONE',
          artifacts: [markerPath],
          evidence: 'Self-test simulated payload complete (NOT a real agent execution).',
          risks: 'Simulated loopback only; real multi-agent execution must be verified separately.',
        },
      },
      'selftest'
    );

    this.submitReview(
      taskId,
      {
        from: this.store.getTask(taskId).reviewer_id,
        verdict: 'PASS',
        evidence: 'First-round loopback check passed.',
        notes: 'Independent reviewer verified simulated envelope integrity.',
      },
      'selftest'
    );

    this.submitReview(
      taskId,
      {
        from: 'commander',
        verdict: 'PASS',
        evidence: 'Commander final loopback check passed.',
        notes: `Deduplication verified: duplicate=${dup.duplicate} (${dup.reason || 'none'})`,
      },
      'selftest'
    );

    return {
      task_id: taskId,
      dedup_verified: dup.duplicate === true,
      final_status: this.store.getTask(taskId)?.status,
    };
  }

  waitForEvent({ signal = null, recipient = null, afterSeq = 0, taskId = null, types = null, timeoutMs = 25000 } = {}) {
    const typeSet = Array.isArray(types) && types.length > 0
      ? new Set(types.map((t) => String(t).trim().toUpperCase()).filter(Boolean))
      : null;

    const existing = this.store.firstEvent(afterSeq, taskId, typeSet, recipient);
    if (existing) {
      return Promise.resolve({
        matched: true,
        message: existing,
        task: this.store.getTask(existing.task_id),
        latest_seq: this.store.getLatestSeq(),
      });
    }

    const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || 25000, 500), 120000);
    return new Promise((resolve) => {
      let settled = false;
      const onEvent = (evt) => {
        if (settled || evt.kind !== 'message') return;
        const m = evt.message;
        if (m.seq <= Number(afterSeq || 0)) return;
        if (recipient && !m.to.includes(recipient)) return;
        if (taskId && m.task_id !== taskId) return;
        if (typeSet && !typeSet.has(m.type)) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.off('event', onEvent);
        resolve({
          matched: true,
          message: m,
          task: evt.task,
          latest_seq: this.store.getLatestSeq(),
        });
      };
      const abort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        this.off('event', onEvent);
        resolve({
          matched: false,
          timeout: true,
          latest_seq: this.store.getLatestSeq(),
        });
      };
      const timer = setTimeout(abort,boundedTimeout);
      signal?.addEventListener('abort',abort,{once:true});
      this.on('event', onEvent);
      if(signal?.aborted)abort();
    });
  }

  normalizeAndValidateEnvelope(raw) {
    if (!raw || typeof raw !== 'object') {
      throw new CodotError('INVALID_ENVELOPE', 'Message envelope must be a JSON object.');
    }
    const serialized = JSON.stringify(raw);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_MESSAGE_BYTES) {
      throw new CodotError(
        'PAYLOAD_TOO_LARGE',
        `Control-plane message exceeds ${MAX_MESSAGE_BYTES} bytes. Keep large files on disk and send paths only.`,
        413
      );
    }

    const ws = this.store.getWorkspace();
    const type = String(raw.type || '').trim().toUpperCase();
    if (!MESSAGE_TYPES.includes(type)) {
      throw new CodotError('INVALID_TYPE', `Message type must be one of: ${MESSAGE_TYPES.join(', ')}`);
    }

    const taskId = String(raw.task_id || '').trim();
    if (!taskId || !/^[A-Za-z0-9._-]+$/.test(taskId)) {
      throw new CodotError('INVALID_TASK_ID', 'task_id must contain only letters, numbers, dot, underscore, or dash.');
    }

    const from = String(raw.from || '').trim();
    if (!from) {
      throw new CodotError('INVALID_SENDER', 'from is required.');
    }

    const to = Array.isArray(raw.to) ? raw.to : (raw.to ? [raw.to] : []);
    const recipients = [...new Set(to.map((v) => String(v).trim()).filter(Boolean))];
    if (recipients.length === 0) {
      throw new CodotError('INVALID_RECIPIENT', 'At least one recipient in `to` is required.');
    }

    const revision = Number(raw.revision ?? 1);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new CodotError('INVALID_REVISION', 'revision must be a positive integer.');
    }

    const payload = raw.payload && typeof raw.payload === 'object' ? { ...raw.payload } : {};
    const existing = this.store.getTask(taskId);
    const projectId = String(raw.project_id ?? existing?.project_id ?? ws.project_id).trim();
    const known = type === 'ASSIGN' || !existing ? this.store.projectRoot(projectId) : existing.workspace_root;
    if (!projectId || projectId.length > 64 || /[|\x00-\x1f]/.test(projectId))
      throw new CodotError('INVALID_PROJECT','Invalid project ID.');
    if (!known && (type==='ASSIGN'||!raw.workspace_root))
      throw new CodotError('UNKNOWN_PROJECT','Register the project workspace with codot_connect or codot_save_project first.');
    if (type === 'ASSIGN' && existing && projectId === existing.project_id &&
        known && path.relative(known, existing.workspace_root))
      throw new CodotError('PROJECT_MOVED',
        `Project ${projectId} moved from ${existing.workspace_root} to ${known}. Use a new task ID for the registered workspace.`,409);
    const workspaceRoot = path.resolve(String(raw.workspace_root || existing?.workspace_root || known));
    if (existing && (projectId !== existing.project_id || path.relative(existing.workspace_root, workspaceRoot)))
      throw new CodotError('PROJECT_MISMATCH','Task ID belongs to another workspace.',409);
    if (!existing && known && path.relative(known, workspaceRoot))
      throw new CodotError('PROJECT_MISMATCH','Update the registered project directory first.',409);
    if (type === 'ASSIGN') {
      // Snapshot the effective transport policy on this revision, including
      // raw envelopes. Subsequent policy edits apply only to future work.
      const limits=this.store.speed().projects;
      const defaults=Object.hasOwn(limits,projectId)?limits[projectId]:{};
      for (const field of ['require_online','require_review_online']) {
        if(payload[field]===undefined)payload[field]=defaults[field]===true;
        if(typeof payload[field]!=='boolean')throw new CodotError('INVALID_POLICY',field+' must be boolean');
      }
      if (!path.isAbsolute(String(raw.workspace_root || workspaceRoot)) ||
          !fs.statSync(workspaceRoot,{throwIfNoEntry:false})?.isDirectory())
        throw new CodotError('INVALID_WORKSPACE','Choose an existing absolute project directory.');
      for (const field of ['allowed_paths', 'forbidden_paths']) {
        if (!payload[field]) continue;
        const safePaths = normalizeList(payload[field]);
        for (const p of safePaths) {
          assertSafeWorkspacePath(workspaceRoot, p, field);
        }
        payload[field] = safePaths;
      }
    }

    return {
      message_id: raw.message_id ? String(raw.message_id).trim() : `msg_${crypto.randomUUID()}`,
      project_id: projectId,
      task_id: taskId,
      revision,
      type,
      from,
      to: recipients,
      workspace_root: workspaceRoot,
      timestamp: raw.timestamp ? String(raw.timestamp) : new Date().toISOString(),
      payload,
    };
  }

  deliverToSpool(msg, recipients=msg.to) {
    const inboxRoot = path.join(this.config.spoolDir, 'inbox');
    const fileStem = `${String(msg.seq).padStart(6, '0')}_${msg.task_id}_r${msg.revision}_${msg.type}`;
    const pending=[];
    let code;
    // Deliver independently, preserving the original team envelope. The JSON
    // file becomes visible only when its contents have been flushed and closed.
    for (const recipient of recipients) {
      if (recipient === msg.from) continue;
      let temp;
      try {
        const dir = ensureDir(path.join(inboxRoot, sanitizeAgentId(recipient)));
        const target=path.join(dir,fileStem);
        temp=target+'.tmp';
        fs.writeFileSync(temp,formatMessageMarkdown(msg),'utf8');
        fs.renameSync(temp,target+'.md');
        fs.writeFileSync(temp,JSON.stringify(msg,null,2)+'\n','utf8');
        fs.renameSync(temp,target+'.json');
      } catch (e) {
        if(temp)try{fs.unlinkSync(temp)}catch{}
        pending.push(recipient);
        code=e.code||'IO';
      }
    }
    if(pending.length) {
      this.store.db.prepare('INSERT OR REPLACE INTO deliveries VALUES(?,?)')
        .run(msg.seq,JSON.stringify({code,pending}));
    }else{
      this.store.db.prepare('DELETE FROM deliveries WHERE seq=?').run(msg.seq);
    }
  }
}

// Match the stored wire payload, independent of key order and omitted options.
function sameDecision(stored,payload) {
  return isDeepStrictEqual(stored,JSON.parse(JSON.stringify(payload)));
}

// Transport settings can change between attempts. The bound identity fields
// are checked separately, so a retry may include the server-assigned task ID.
function creationHash(input) {
  const {source,compact,message_id,task_id,revision,project_id,workspace_root,...params}=input;
  const fields=Object.keys(params).sort().filter(k=>params[k]!==undefined).map(k=>[k,params[k]]);
  return crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function hasParentTraversal(p) {
  const parts = String(p).replace(/\\/g, '/').split('/');
  return parts.includes('..');
}

function isAbsoluteAnyPlatform(p) {
  const s = String(p || '').trim();
  return path.isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/');
}

function assertSafeWorkspacePath(workspaceRoot, entry, fieldName) {
  const raw = String(entry || '').trim();
  if (!raw) return;
  if (hasParentTraversal(raw)) {
    throw new CodotError('UNSAFE_PATH', `${fieldName} entry must not traverse parent directories: ${raw}`);
  }
  if (isAbsoluteAnyPlatform(raw)) {
    throw new CodotError('UNSAFE_PATH', `${fieldName} entry must be relative to workspace_root: ${raw}`);
  }
  const baseTarget = raw.split('*')[0] || '.';
  const resolved = path.resolve(workspaceRoot, baseTarget);
  const rel = path.relative(workspaceRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new CodotError('UNSAFE_PATH', `${fieldName} entry escapes workspace_root: ${raw}`);
  }
  // If workspace and target both exist, guard against symlink escape.
  if (fs.existsSync(workspaceRoot) && fs.existsSync(resolved)) {
    try {
      const realRoot = fs.realpathSync(workspaceRoot);
      const realTarget = fs.realpathSync(resolved);
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new CodotError('UNSAFE_PATH', `${fieldName} entry escapes workspace_root via symlink: ${raw}`);
      }
    } catch (err) {
      if (err instanceof CodotError) throw err;
    }
  }
}

function normalizeList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value)
    .split(/\r?\n|,/)
    .map((v) => v.trim())
    .filter(Boolean);
}

function formatMessageMarkdown(msg) {
  const p = msg.payload || {};
  const lines = [
    `# [CoDot][${msg.project_id}][${msg.task_id}][${msg.type}]`,
    '',
    `- **Message ID**: \`${msg.message_id}\``,
    `- **Seq**: ${msg.seq}`,
    `- **Revision**: ${msg.revision}`,
    `- **From**: \`${msg.from}\``,
    `- **To**: ${msg.to.map((t) => `\`${t}\``).join(', ')}`,
    `- **Workspace**: \`${msg.workspace_root}\``,
    `- **Timestamp**: ${msg.timestamp}`,
    '',
  ];
  if (p.summary) lines.push(String(p.summary), '');
  if (p.delivery_mode==='all_assignees')
    lines.push('每名执行席各提交一份 RESULT。收齐后再独立首验。多份独立成果宜拆单。','');
  if (Array.isArray(p.stop_required) && p.stop_required.length)
    lines.push('以下执行席停止写入后须确认 STOPPED（原任务及修订，stopped=true）：'+p.stop_required.join(', '),'');
  if (p.seat) lines.push('Seat: ' + p.seat, '');
  if (p.assignment_seq) lines.push('Assignment seq: ' + p.assignment_seq, '');
  if (p.title) lines.push(`## ${p.title}`, '');
  if (p.objective) lines.push('### Objective', '', p.objective, '');
  if (Array.isArray(p.allowed_paths) && p.allowed_paths.length) {
    lines.push('### Allowed Paths', ...p.allowed_paths.map((x) => `- \`${x}\``), '');
  }
  if (Array.isArray(p.deliverables) && p.deliverables.length) {
    lines.push('### Deliverables', ...p.deliverables.map((x) => `- ${x}`), '');
  }
  if (Array.isArray(p.acceptance) && p.acceptance.length) {
    lines.push('### Acceptance Criteria', ...p.acceptance.map((x) => `- ${x}`), '');
  }
  if (Array.isArray(p.artifacts) && p.artifacts.length) {
    lines.push('### Artifacts', ...p.artifacts.map((x) => `- \`${x}\``), '');
  }
  if(p.cache_candidate) lines.push('Verified cache candidate: '+JSON.stringify(p.cache_candidate),'');
  if(p.resume) lines.push('Resume checkpoint: '+JSON.stringify(p.resume),'');
  if(p.shared_inputs) lines.push('Inputs: '+JSON.stringify(p.shared_inputs),'');
  if(p.verdict) lines.push(`### Verdict: ${p.verdict}`, '');
  if (p.evidence) lines.push('### Evidence', '', p.evidence, '');
  if (p.notes && p.notes !== p.evidence) lines.push('### Notes', '', p.notes, '');
  if (p.risks) lines.push('### Risks / Blocked', '', p.risks, '');
  if (p.reason) lines.push('### Reason', '', p.reason, '');
  return lines.join('\n') + '\n';
}
