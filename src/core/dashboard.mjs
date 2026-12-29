// Read-only projections shared by the dashboard and the review desk.
// Closed rows use a seek cursor scoped to the selected project. Newer arrivals
// at the head cannot shift already-read rows onto the next page.
export function historyPage(store, project, {cursor, limit}={}) {
  const size = Number(limit ?? 20);
  if (!Number.isInteger(size) || size < 1 || size > 100) throw RangeError('History limit must be 1–100.');
  const args = [];
  const where = ["status IN ('DONE','CANCELLED')"];
  if (project) {
    where.push('project_id=?');
    args.push(project);
  }
  if (cursor != null) {
    const invalid = () => RangeError('Invalid history cursor for this project.');
    if (typeof cursor !== 'string' || !/^[\w-]{1,4096}$/.test(cursor)) throw invalid();
    let page;
    try { page = JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')); }
    catch { throw invalid(); }
    if (!Array.isArray(page) || page.length !== 3 || page[0] !== (project || null) ||
        !page.slice(1).every(x => typeof x === 'string' && x.length)) throw invalid();
    where.push('(updated_at,task_id)<(?,?)');
    args.push(page[1],page[2]);
  }
  const items = store.db.prepare(`SELECT task_id,project_id,revision,status,updated_at,
      substr(title,1,120) title,assignees_json,last_review_verdict
    FROM tasks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC,task_id DESC LIMIT ?`)
    .all(...args,size+1).map(({assignees_json,...row}) => ({...row,assignees:JSON.parse(assignees_json)}));
  let next_cursor = null;
  if (items.length > size) {
    items.pop();
    const {updated_at,task_id} = items.at(-1);
    next_cursor = Buffer.from(JSON.stringify([project || null,updated_at,task_id])).toString('base64url');
  }
  return {items,limit:size,next_cursor};
}

export function recentFeed(store, project) {
  const rows = store.db.prepare(`SELECT seq,task_id,revision,type,sender,recipients_json,timestamp,
      substr(coalesce(json_extract(payload_json,'$.title'),json_extract(payload_json,'$.summary'),
        json_extract(payload_json,'$.verdict'),json_extract(payload_json,'$.reason')),1,120) summary
    FROM messages ${project?'WHERE project_id=?':''} ORDER BY seq DESC LIMIT 150`)
    .all(...(project?[project]:[]));
  return rows.reverse().map(({sender,recipients_json,...row}) => ({...row,from:sender,to:JSON.parse(recipients_json)}));
}

// A dependent can have other prerequisites. Never equate an edge with a dispatch.
export function dependencyImpact(store, project) {
  const waiting = new Map(), ready = new Map(), cancelled = new Map();
  const append = (map, key, value) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };
  // Inspect queued dependents across all projects so cross-project blockers
  // keep consistent waiting counts and priority reasons across views.
  const jobs = store.db.prepare(`SELECT t.task_id,t.project_id,
      json_extract(p.request,'$.payload.depends_on') deps,
      json_extract(p.request,'$.payload.integrates') inputs,
      json_extract(p.request,'$.payload.precheck_of') precheck
    FROM tasks t JOIN pool_jobs p ON p.task_id=t.task_id AND p.revision=t.revision
    WHERE t.status='QUEUED' ORDER BY t.task_id`).all();
  const parents = new Map();
  const lookup = store.db.prepare('SELECT project_id,task_id,status,revision FROM tasks WHERE task_id=?');
  const get = id => {
    if (!parents.has(id)) parents.set(id,lookup.get(id));
    return parents.get(id);
  };
  const delivered = t => ['PENDING_REVIEW','PENDING_FINAL','DONE'].includes(t?.status);
  const inProject = job => !project || job.project_id === project;
  for (const job of jobs) {
    const missing = [];
    let inputsReady = true;
    for (const id of new Set(JSON.parse(job.deps || '[]'))) {
      const parent = get(id);
      append(waiting,id,job.task_id);
      if (parent?.status !== 'DONE') missing.push(id);
      if (parent?.status === 'CANCELLED' && inProject(job)) append(cancelled,job.task_id,parent);
    }
    for (const input of JSON.parse(job.inputs || '[]')) {
      const id = input?.task_id;
      if (!id) continue;
      const parent = get(id);
      append(waiting,id,job.task_id);
      if (!delivered(parent) || parent.revision !== input.revision) inputsReady = false;
      if (parent?.status === 'CANCELLED' && inProject(job)) append(cancelled,job.task_id,parent);
    }
    if (job.precheck) {
      const parent = get(job.precheck);
      append(waiting,job.precheck,job.task_id);
      if (!delivered(parent)) inputsReady = false;
      if (parent?.status === 'CANCELLED' && inProject(job)) append(cancelled,job.task_id,parent);
    }
    if (missing.length !== 1 || !inputsReady || !get(missing[0]) || get(missing[0]).status === 'CANCELLED') continue;
    append(ready,missing[0],job.task_id);
  }
  return {waiting,ready,cancelled};
}

// The delivery, heartbeat, acknowledgement, progress and reviewer claim are
// independent facts. Runtime state also controls scheduling; never mutate it here.
export function seatActivity(service, seats) {
  const db = service.store.db;
  const task = db.prepare(`SELECT status,reviewer_id,
    EXISTS(SELECT 1 FROM json_each(assignees_json) WHERE value=?) AS assigned FROM tasks WHERE task_id=?`);
  const worker = db.prepare(`SELECT
      MAX(m.type='ACK') ack, MAX(m.type='PROGRESS') progress,
      MAX(m.type='RESULT') submitted,
      MAX(m.type='ACK_TIMEOUT' AND json_extract(m.payload_json,'$.seat')=?) timed_out
    FROM tasks t JOIN messages m ON m.task_id=t.task_id AND m.revision=t.revision
    WHERE t.task_id=? AND t.status IN ('ASSIGNED','RUNNING','REWORK')
      AND (m.sender=? OR m.type='ACK_TIMEOUT')`);
  const claim = db.prepare(`SELECT c.seat FROM review_claims c JOIN tasks t
    ON c.task_id=t.task_id AND c.revision=t.revision AND c.seat=t.reviewer_id
    WHERE t.task_id=? AND t.status='PENDING_REVIEW' AND c.released=0 AND c.expires>?`);
  const now = Date.now();
  return seats.map(seat => {
    if (!seat.task) return seat;
    const row = task.get(seat.id,seat.task);
    if (row?.status === 'PENDING_REVIEW' && row.reviewer_id === seat.id)
      return {...seat,work_state:claim.get(seat.task,now)?.seat === seat.id ? 'CLAIMED' : 'REVIEW_PENDING'};
    if (!row?.assigned || !['ASSIGNED','RUNNING','REWORK'].includes(row.status)) return seat;
    const a = worker.get(seat.id,seat.task,seat.id);
    if (a.submitted) return {...seat,work_state:'WAITING_TEAM'};
    if (a.ack) return {...seat,work_state:a.progress ? 'EXECUTING' : 'ACKNOWLEDGED'};
    if (a.progress) return {...seat,work_state:'NO_ACK'};
    if (a.timed_out) return {...seat,work_state:'ACK_TIMEOUT'};
    return {...seat,work_state:'RECOVERING'};
  });
}

export function attentionHints(service, tasks, seats, impact) {
  const hints = new Map();
  for (const task of tasks) {
    const parents=impact.cancelled.get(task.task_id);
    if (!parents) continue;
    const refs = parents.map(t => `${t.project_id} / ${t.task_id} · r${t.revision}`);
    const child = `${task.project_id} / ${task.task_id} · r${task.revision}`;
    hints.set(task.task_id,`上游已取消（${refs.join('、')}）。请在 Codex 中重建上游，或为 ${child} 替换依赖或取消该单。`);
  }
  for (const seat of seats) {
    if (seat.work_state === 'ACK_TIMEOUT')
      hints.set(seat.task,'接单超时。请检查执行席连接和收件箱，确认未启动或已停写后再改派。');
    if (seat.work_state === 'NO_ACK')
      hints.set(seat.task,'已有进度但缺少接单回执，请核实当前执行席，避免重复派发。');
  }
  const pending = tasks.filter(t => t.status === 'PENDING_REVIEW');
  if (!pending.length) return hints;
  const store = service.store;
  const online = new Set(seats.filter(a => a.connected).map(a => a.id));
  const candidates = store.selectReviewerPool({maxReviewers:6}).filter(a => online.has(a.id));
  const groups = candidates.length ? store.reviewGroups() : null;
  for (const t of pending) {
    if (service.reviews.claimed(t)) continue;
    const excluded = groups ? store.reviewExclusions(t,groups.get(t.task_id)) : [];
    if (!candidates.some(a => !excluded.includes(a.id))) {
      const file = store.requiresOnlineReview(t) ? '' : '，或核对独立席的文件收件箱';
      hints.set(t.task_id,'暂无可用的在线独立首验席。请连接未参与本单的原生席位'+file+'。');
    } else if (t.reviewer_id !== 'waiting' && !online.has(t.reviewer_id)) {
      hints.set(t.task_id,'首验席尚未确认在线。请检查收件箱，或在「任务与日志」重平衡。');
    }
  }
  return hints;
}
