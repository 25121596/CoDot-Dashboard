import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const MESSAGE_TYPES = ['ASSIGN', 'ACK', 'PROGRESS', 'BLOCKED', 'RESULT', 'REVIEW', 'CANCEL'];

export class CodotStore {
  constructor(dbPath, config) {
    this.dbPath = dbPath;
    this.config = config;
    this.db = new DatabaseSync(dbPath);
    this._txDepth = 0;
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
    this.seedDefaults();
  }

  atomic(fn) {
    if (this._txDepth > 0) {
      const sp = `sp_${this._txDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this._txDepth++;
      try {
        const ret = fn();
        this._txDepth--;
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return ret;
      } catch (e) {
        this._txDepth--;
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        throw e;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this._txDepth = 1;
    try {
      const ret = fn();
      this._txDepth = 0;
      this.db.exec('COMMIT');
      return ret;
    } catch (e) {
      this._txDepth = 0;
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        role TEXT NOT NULL,
        slot TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'IDLE',
        activity_scope TEXT NOT NULL DEFAULT 'IDLE',
        activity_label TEXT NOT NULL DEFAULT '',
        activity_project TEXT,
        current_task_id TEXT,
        last_seen TEXT
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        supersedes INTEGER,
        status TEXT NOT NULL DEFAULT 'ASSIGNED',
        assignees_json TEXT NOT NULL DEFAULT '[]',
        reviewer_id TEXT NOT NULL DEFAULT 'reviewer-1',
        author_id TEXT,
        objective TEXT NOT NULL DEFAULT '',
        inputs_json TEXT NOT NULL DEFAULT '[]',
        allowed_paths_json TEXT NOT NULL DEFAULT '[]',
        forbidden_paths_json TEXT NOT NULL DEFAULT '[]',
        deliverables_json TEXT NOT NULL DEFAULT '[]',
        acceptance_json TEXT NOT NULL DEFAULT '[]',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        evidence TEXT NOT NULL DEFAULT '',
        risks TEXT NOT NULL DEFAULT '',
        last_review_verdict TEXT,
        last_review_by TEXT,
        last_review_notes TEXT,
        workspace_root TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT UNIQUE NOT NULL,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        type TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipients_json TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'api',
        dedup_key TEXT UNIQUE NOT NULL,
        timestamp TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_task ON messages (task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks (status, updated_at);
    `);
    this.db.exec(`CREATE TABLE IF NOT EXISTS review_claims (
      task_id TEXT PRIMARY KEY, revision INTEGER, seat TEXT, expires INTEGER, released INTEGER
    )`);
    this.ensureSchemaColumns();
  }

  ensureSchemaColumns() {
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some(c => c.name === 'block_kind')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN block_kind TEXT');
    }
    const cols = new Set(this.db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name));
    if (!cols.has('activity_scope')) {
      this.db.exec("ALTER TABLE agents ADD COLUMN activity_scope TEXT NOT NULL DEFAULT 'IDLE';");
    }
    if (!cols.has('activity_label')) {
      this.db.exec("ALTER TABLE agents ADD COLUMN activity_label TEXT NOT NULL DEFAULT '';");
    }
    if (!cols.has('activity_project')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN activity_project TEXT;');
    }
  }

  seedDefaults() {
    const now = new Date().toISOString();
    const setIfMissing = this.db.prepare(`
      INSERT OR IGNORE INTO meta (key, value, updated_at) VALUES (?, ?, ?)
    `);
    setIfMissing.run('codot_enabled', 'true', now);
    setIfMissing.run('project_id', this.config.projectId || 'default', now);
    setIfMissing.run('workspace_root', this.config.workspaceRoot || process.cwd(), now);
    setIfMissing.run('max_reviewers', '3', now);

    const upsertAgent = this.db.prepare(`
      INSERT INTO agents (id, label, role, slot, note, status)
      VALUES (?, ?, ?, ?, ?, 'IDLE')
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        role = excluded.role,
        slot = excluded.slot,
        note = excluded.note
    `);
    for (const a of this.config.agents || []) {
      upsertAgent.run(a.id, a.label, a.role, String(a.slot), a.note || '');
    }
  }

  close() {
    this.db.close();
  }

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setMeta(key, value) {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(key, String(value), now);
    return now;
  }

  isCodotEnabled() {
    return this.getMeta('codot_enabled', 'true') === 'true';
  }

  setCodotEnabled(enabled) {
    return this.setMeta('codot_enabled', enabled ? 'true' : 'false');
  }

  getMaxReviewers() {
    const n = Number(this.getMeta('max_reviewers', '3'));
    if (!Number.isFinite(n)) return 3;
    return Math.min(3, Math.max(1, Math.round(n)));
  }

  setMaxReviewers(count) {
    const clamped = Math.min(3, Math.max(1, Math.round(Number(count) || 1)));
    this.setMeta('max_reviewers', String(clamped));
    return clamped;
  }

  getReviewerLoadMap() {
    const map = new Map();
    const pending = this.db.prepare("SELECT reviewer_id FROM tasks WHERE status = 'PENDING_REVIEW'").all();
    for (const row of pending) {
      const id = row.reviewer_id;
      if (!id) continue;
      map.set(id, (map.get(id) || 0) + 1);
    }
    return map;
  }

  selectReviewerPool({ maxReviewers = this.getMaxReviewers(), excludeIds = [] } = {}) {
    const exclude = new Set(excludeIds.filter(Boolean));
    const agents = this.listAgents().filter((a) => a.role === 'reviewer' || a.role === 'worker');

    // Eligible: not excluded (author/assignee), not blocked, not busy with OTHER non-CoDot work,
    // and not currently executing/assigned a CoDot coding task.
    const eligible = agents.filter((a) => {
      if (exclude.has(a.id)) return false;
      if (a.status === 'BLOCKED' || a.activity_scope === 'BLOCKED') return false;
      if (a.status === 'BUSY_OTHER' || a.activity_scope === 'OTHER') return false;
      if (['ASSIGNED','RUNNING','REWORK'].includes(a.status)) return false;
      if (this.db.prepare(`SELECT 1 FROM tasks t,json_each(t.assignees_json) j
          WHERE t.status IN ('ASSIGNED','RUNNING','REWORK') AND j.value=? LIMIT 1`).get(a.id)) return false;
      return true;
    });

    // Always prefer reviewer-1 first, then idle workers in slot order.
    eligible.sort((a, b) => {
      if (a.role === 'reviewer' && b.role !== 'reviewer') return -1;
      if (b.role === 'reviewer' && a.role !== 'reviewer') return 1;
      return String(a.slot).localeCompare(String(b.slot), undefined, { numeric: true });
    });

    return eligible.slice(0, Math.min(6, Math.max(1, maxReviewers)));
  }

  participants(task) {
    const rows=this.db.prepare(`SELECT DISTINCT j.value AS id FROM messages m,json_each(m.recipients_json) j
      WHERE m.task_id=? AND m.type='ASSIGN' UNION SELECT DISTINCT sender FROM messages
      WHERE task_id=? AND type='RESULT'`).all(task.task_id,task.task_id);
    return [task.author_id,...task.assignees,...rows.map(r=>r.id)].filter(Boolean);
  }

  speed() {
    const mode = this.getMeta('speed','turbo');
    const [parallel,batch] = {eco:[3,3],balanced:[6,12],turbo:[6,24]}[mode];
    return { mode, parallel, batch, projects:JSON.parse(this.getMeta('project_limits','{}')) };
  }

  reviewGroups() {
    const groups = new Map();
    // Each integration records the exact input revisions. Never reuse evidence for a later revision.
    for (const row of this.db.prepare(`SELECT p.request,t.task_id FROM pool_jobs p JOIN tasks t
        ON p.task_id=t.task_id AND p.revision=t.revision
        WHERE json_type(p.request,'$.payload.integrates')='array' AND t.status!='CANCELLED'`).all()) {
      const inputs = JSON.parse(row.request).payload.integrates;
      if (!inputs.length) continue;
      const build = this.getTask(row.task_id);
      const tasks = inputs.map(i=>this.getTask(i.task_id)).filter((t,i)=>t?.revision===inputs[i].revision);
      if (build.status==='QUEUED' && (tasks.length!==inputs.length || tasks.some(t=>t.status==='CANCELLED'))) continue;
      const group = {build, tasks, ready:['PENDING_REVIEW','PENDING_FINAL','DONE'].includes(build.status)};
      for (const t of [...tasks,build]) groups.set(t.task_id,group);
    }
    return groups;
  }

  reviewExclusions(task,group) {
    const own=this.participants(task);
    if (!group) return own;
    const combined=[...group.tasks,group.build].flatMap(t=>this.participants(t));
    // If all six seats contributed, split the reviews while excluding each item's contributors.
    const independent=this.listAgents().some(a=>['worker','reviewer'].includes(a.role)&&!combined.includes(a.id));
    return independent ? combined : own;
  }

  isReviewHead(task) {
    return this.db.prepare(`SELECT t.task_id FROM tasks t LEFT JOIN review_claims c
      ON c.task_id=t.task_id AND c.revision=t.revision AND c.seat=t.reviewer_id AND c.released=0 AND c.expires>?
      WHERE t.status='PENDING_REVIEW' AND t.reviewer_id=? ORDER BY c.expires IS NULL,t.created_at,t.task_id LIMIT 1`)
      .get(Date.now(),task.reviewer_id)?.task_id===task.task_id;
  }

  pickBestReviewer(task, extraExclude = []) {
    const excludeIds = this.participants(task).concat(extraExclude);
    const pool = this.selectReviewerPool({ maxReviewers: this.getMaxReviewers(), excludeIds });
    if (pool.length === 0) {
      return null;
    }
    const loads = this.getReviewerLoadMap();
    // RESULT is already persisted. Don't count this new task as prior load.
    if (task.status === 'PENDING_REVIEW' && task.reviewer_id) {
      loads.set(task.reviewer_id, Math.max(0, (loads.get(task.reviewer_id) || 0) - 1));
    }
    const sorted = [...pool].sort((a, b) => {
      const la = loads.get(a.id) || 0;
      const lb = loads.get(b.id) || 0;
      if (la !== lb) return la - lb;
      if (a.role === 'reviewer' && b.role !== 'reviewer') return -1;
      if (b.role === 'reviewer' && a.role !== 'reviewer') return 1;
      return String(a.slot).localeCompare(String(b.slot), undefined, { numeric: true });
    });
    return sorted[0].id;
  }

  rebalanceReviews() {
    const cap = this.speed().parallel;
    const executing = this.db.prepare(`SELECT count(DISTINCT j.value) n FROM tasks t,json_each(t.assignees_json) j
      WHERE t.status IN ('ASSIGNED','RUNNING','REWORK')`).get().n;
    const maxReviewers = Math.min(this.getMaxReviewers(),Math.max(0,cap-executing));
    const pending = this.db
      .prepare("SELECT * FROM tasks WHERE status = 'PENDING_REVIEW' ORDER BY created_at ASC, task_id ASC")
      .all()
      .map(hydrateTask);

    const loads = new Map();
    const moves = [];

    const groups = this.reviewGroups();
    const claims = new Map(this.db.prepare('SELECT * FROM review_claims').all().map(c=>[c.task_id,c]));
    const now = Date.now();
    const claim = t => {
      const c = claims.get(t.task_id);
      return c?.revision === t.revision && (c.seat === t.reviewer_id ||
        (t.reviewer_id==='waiting' && c.expires+60000>now)) ? c : null;
    };
    const locked = t => t.reviewer_id!=='waiting' && claim(t)?.expires > now && !claim(t).released;
    pending.sort((a,b)=>Number(locked(b))-Number(locked(a)));
    const owners = new Map();
    for (const task of pending) {
      const group = groups.get(task.task_id);
      const excludeIds = this.reviewExclusions(task,group);
      const all = this.selectReviewerPool({maxReviewers:6,excludeIds});
      const c = claim(task);
      const unavailable = c && (c.released || c.expires<=now);
      const pool = all.filter(a => (!unavailable || a.id!==c.seat) &&
        (loads.size<maxReviewers || loads.has(a.id) || (locked(task) && a.id===c.seat)));
      const rank = a => {
        if (locked(task) && a.id===task.reviewer_id) return -100;
        if (owners.get(group)===a.id) return -50;
        return (loads.get(a.id)||0)*10 + (a.id===task.reviewer_id ? 0 : 1);
      };
      pool.sort((a,b)=>rank(a)-rank(b));
      const chosen = group && !group.ready ? 'waiting' : pool[0]?.id || 'waiting';
      if (group && chosen!=='waiting') owners.set(group,chosen);
      if (chosen!==task.reviewer_id && c && !unavailable)
        this.db.prepare('DELETE FROM review_claims WHERE task_id=?').run(task.task_id);
      if(chosen!=='waiting') loads.set(chosen, (loads.get(chosen) || 0) + 1);

      if (chosen !== task.reviewer_id) {
        const prevReviewer = task.reviewer_id;
        this.db
          .prepare('UPDATE tasks SET reviewer_id = ? WHERE task_id = ?')
          .run(chosen, task.task_id);
        moves.push({ task_id: task.task_id, from: prevReviewer, to: chosen });
      }
    }

    this.syncReviewerAgentStates();

    return {
      max_reviewers: maxReviewers,
      queued_reviews: pending.length,
      moves,
      loads: Object.fromEntries(loads.entries()),
    };
  }

  syncReviewerAgentStates() {
    const pendingByReviewer = new Map();
    const pending = this.db
      .prepare("SELECT task_id, title, project_id, reviewer_id FROM tasks WHERE status = 'PENDING_REVIEW' ORDER BY created_at,task_id")
      .all();

    for (const row of pending) {
      if (!pendingByReviewer.has(row.reviewer_id)) pendingByReviewer.set(row.reviewer_id, []);
      pendingByReviewer.get(row.reviewer_id).push(row);
    }

    const agents = this.listAgents().filter((a) => a.role === 'reviewer' || a.role === 'worker');
    for (const a of agents) {
      const assigned = pendingByReviewer.get(a.id) || [];
      if (a.activity_scope === 'OTHER' || ['ASSIGNED','RUNNING','BLOCKED'].includes(a.status)) continue;
      if (assigned.length > 0) {
        const first = assigned[0];
        this.updateAgent(a.id, {
          status: 'REVIEWING',
          activity_scope: 'CODOT',
          activity_label: assigned.length === 1
            ? `首轮验收：${first.title}`
            : `首轮验收（${assigned.length}单）：${first.title} 等`,
          activity_project: first.project_id,
          current_task_id: first.task_id,
        });
      } else if (a.status === 'REVIEWING') {
        this.updateAgent(a.id, {
          status: 'IDLE',
          activity_scope: 'IDLE',
          activity_label: '',
          activity_project: null,
          current_task_id: null,
        });
      }
    }
  }

  getWorkspace() {
    return {
      project_id: this.getMeta('project_id', this.config.projectId || 'default'),
      workspace_root: this.getMeta('workspace_root', this.config.workspaceRoot || process.cwd()),
    };
  }

  listProjects(tasks = this.listTasks()) {
    const projects = new Map();
    const add = ({project_id, workspace_root}) => {
      if (!projects.has(project_id)) projects.set(project_id,
        { project_id, workspace_root, active:0, blocked:0, done:0, queued:0, total:0 });
      return projects.get(project_id);
    };
    add(this.getWorkspace());
    for (const row of this.db.prepare("SELECT value FROM meta WHERE key LIKE 'project:%' ORDER BY updated_at DESC").all())
      add(JSON.parse(row.value));
    for (const t of tasks) {
      const item = add(t);
      item.total++;
      if (t.status === 'DONE') item.done++;
      if (t.status === 'BLOCKED') item.blocked++;
      if (t.status === 'QUEUED') item.queued++;
      if (!['DONE','CANCELLED'].includes(t.status)) item.active++;
    }
    return [...projects.values()];
  }

  setWorkspace({ project_id, workspace_root }) {
    const prev = this.getWorkspace();
    this.setMeta('project:' + prev.project_id, JSON.stringify(prev));
    if (project_id) this.setMeta('project_id', String(project_id).trim());
    if (workspace_root) this.setMeta('workspace_root', path.resolve(String(workspace_root)));
    return this.getWorkspace();
  }

  listAgents() {
    return this.db
      .prepare('SELECT * FROM agents ORDER BY CASE WHEN slot = \'0\' THEN 0 WHEN slot = \'R\' THEN 1 ELSE 2 END, slot ASC, id ASC')
      .all();
  }

  updateAgent(id, patch = {}) {
    const existing = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    if (!existing) return null;
    const status = patch.status ?? existing.status;
    const activityScope = patch.activity_scope !== undefined ? patch.activity_scope : (existing.activity_scope || 'IDLE');
    const activityLabel = patch.activity_label !== undefined ? patch.activity_label : (existing.activity_label || '');
    const activityProject = patch.activity_project !== undefined ? patch.activity_project : existing.activity_project;
    const currentTaskId = patch.current_task_id !== undefined ? patch.current_task_id : existing.current_task_id;
    const lastSeen = patch.last_seen ?? new Date().toISOString();
    this.db
      .prepare(`
        UPDATE agents
        SET status = ?, activity_scope = ?, activity_label = ?, activity_project = ?, current_task_id = ?, last_seen = ?
        WHERE id = ?
      `)
      .run(status, activityScope, activityLabel, activityProject, currentTaskId, lastSeen, id);
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  }

  nextTaskId() {
    const rows = this.db.prepare('SELECT task_id FROM tasks').all();
    let maxNum = 0;
    for (const r of rows) {
      const m = /^TASK-(\d+)$/i.exec(r.task_id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `TASK-${String(maxNum + 1).padStart(3, '0')}`;
  }

  getTask(taskId) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    return row ? hydrateTask(row) : null;
  }

  listTasks() {
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC, task_id DESC').all();
    return rows.map(hydrateTask);
  }

  listMessages({ projectId = null, taskId = null, type = null, limit = 150, afterSeq = 0 } = {}) {
    const clauses = ['seq > ?'];
    const params = [Number(afterSeq) || 0];
    if (projectId) {
      clauses.push('project_id = ?');
      params.push(projectId);
    }
    if (taskId) {
      clauses.push('task_id = ?');
      params.push(taskId);
    }
    if (type) {
      clauses.push('type = ?');
      params.push(String(type).toUpperCase());
    }
    params.push(Math.min(Math.max(Number(limit) || 150, 1), 500));
    const sql = `
      SELECT * FROM (
        SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?
      ) sub ORDER BY seq ASC
    `;
    return this.db.prepare(sql).all(...params).map(hydrateMessage);
  }

  firstEvent(after, task, types, recipient) {
    const sql = ['seq > ?'];
    const args = [Number(after) || 0];
    if (task) { sql.push('task_id = ?'); args.push(task); }
    if (types?.size) {
      sql.push('type IN (SELECT value FROM json_each(?))');
      args.push(JSON.stringify([...types]));
    }
    if (recipient) {
      sql.push('EXISTS (SELECT 1 FROM json_each(recipients_json) WHERE value = ?)');
      args.push(recipient);
    }
    const row = this.db.prepare('SELECT * FROM messages WHERE ' + sql.join(' AND ') + ' ORDER BY seq LIMIT 1').get(...args);
    return row ? hydrateMessage(row) : null;
  }

  reconcileSeats() {
    for (const a of this.listAgents()) {
      if (!a.current_task_id || a.activity_scope === 'OTHER') continue;
      const task = this.getTask(a.current_task_id);
      if (!task || !['CANCELLED', 'DONE'].includes(task.status)) continue;
      const other = this.db.prepare(`SELECT task_id,title,project_id,status FROM tasks
        WHERE status IN ('ASSIGNED','RUNNING','REWORK')
        AND EXISTS (SELECT 1 FROM json_each(assignees_json) WHERE value = ?)
        ORDER BY updated_at DESC LIMIT 1`).get(a.id);
      this.updateAgent(a.id, other ? {
        status: other.status, current_task_id: other.task_id, activity_scope: 'CODOT',
        activity_label: other.title, activity_project: other.project_id
      } : { status:'IDLE', current_task_id:null, activity_scope:'IDLE', activity_label:'', activity_project:null });
    }
  }

  getLatestSeq() {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages').get();
    return Number(row?.max_seq || 0);
  }

  insertMessage(envelope, source = 'api') {
    const messageId = envelope.message_id || `msg_${crypto.randomUUID()}`;
    const timestamp = envelope.timestamp || new Date().toISOString();
    const recipients = Array.isArray(envelope.to) ? envelope.to : [envelope.to].filter(Boolean);
    const dedupKey = ['PROGRESS','WAKE','REVIEW_REQUEST','REVIEW_RELEASE','TASK_CLOSED','ACK_TIMEOUT'].includes(envelope.type)
      ? `${envelope.project_id}|${envelope.task_id}|${envelope.revision}|${envelope.type}|${envelope.from}|${messageId}`
      : `${envelope.project_id}|${envelope.task_id}|${envelope.revision}|${envelope.type}|${envelope.from}`;

    const byId = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId);
    if (byId) {
      return { duplicate: true, message: hydrateMessage(byId), reason: 'DUPLICATE_MESSAGE_ID' };
    }
    const byKey = this.db.prepare('SELECT * FROM messages WHERE dedup_key = ?').get(dedupKey);
    if (byKey) {
      return { duplicate: true, message: hydrateMessage(byKey), reason: 'DUPLICATE_EVENT_KEY' };
    }

    const res = this.db
      .prepare(`
        INSERT INTO messages (
          message_id, project_id, task_id, revision, type, sender, recipients_json,
          workspace_root, payload_json, source, dedup_key, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        messageId,
        envelope.project_id,
        envelope.task_id,
        Number(envelope.revision) || 1,
        envelope.type,
        envelope.from,
        JSON.stringify(recipients),
        envelope.workspace_root,
        JSON.stringify(envelope.payload || {}),
        source,
        dedupKey,
        timestamp
      );

    const inserted = this.db.prepare('SELECT * FROM messages WHERE seq = ?').get(res.lastInsertRowid);
    const message = hydrateMessage(inserted);
    const task = this.applyMessageToTask(message);
    return { duplicate: false, message, task };
  }

  applyMessageToTask(msg) {
    const existing = this.getTask(msg.task_id);
    const p = msg.payload || {};
    const now = msg.timestamp;

    // Keep late receipts in the audit log without resurrecting the task.
    if (['WAKE','REVIEW_REQUEST','REVIEW_RELEASE','TASK_CLOSED','ACK_TIMEOUT'].includes(msg.type)) return existing;
    if (existing && (msg.revision < existing.revision ||
        (msg.type !== 'ASSIGN' && (msg.revision !== existing.revision ||
          ['CANCELLED','DONE'].includes(existing.status))))) return existing;
    if (msg.type === 'ASSIGN') {
      const assignees = msg.to.filter((id) => id !== 'relay' && id !== 'commander');
      const taskData = {
        task_id: msg.task_id,
        project_id: msg.project_id,
        title: String(p.title || msg.task_id).slice(0, 120),
        revision: msg.revision,
        supersedes: p.supersedes ? Number(p.supersedes) : (existing ? existing.revision : null),
        status: 'ASSIGNED',
        assignees,
        reviewer_id: String(p.reviewer_id || existing?.reviewer_id || 'reviewer-1'),
        author_id: existing?.author_id || null,
        objective: String(p.objective || ''),
        inputs: toStringList(p.inputs),
        allowed_paths: toStringList(p.allowed_paths),
        forbidden_paths: toStringList(p.forbidden_paths),
        deliverables: toStringList(p.deliverables),
        acceptance: toStringList(p.acceptance),
        artifacts: msg.revision > (existing?.revision || 0) ? [] : (existing?.artifacts || []),
        evidence: msg.revision > (existing?.revision || 0) ? '' : (existing?.evidence || ''),
        risks: String(p.risks || ''),
        last_review_verdict: msg.revision > (existing?.revision || 0) ? null : (existing?.last_review_verdict || null),
        last_review_by: msg.revision > (existing?.revision || 0) ? null : (existing?.last_review_by || null),
        last_review_notes: msg.revision > (existing?.revision || 0) ? null : (existing?.last_review_notes || null),
        workspace_root: msg.workspace_root,
        created_at: existing?.created_at || now,
        updated_at: now,
      };
      this.upsertTask(taskData);

      for (const id of assignees) {
        this.updateAgent(id, {
          status: 'ASSIGNED',
          activity_scope: 'CODOT',
          activity_label: `待接收：${taskData.title}`,
          activity_project: msg.project_id,
          current_task_id: msg.task_id,
        });
      }
      this.updateAgent('commander', {
        status: 'DISPATCHING',
        activity_scope: 'CODOT',
        activity_label: `已派工：${msg.task_id}`,
        activity_project: msg.project_id,
        current_task_id: msg.task_id,
      });
      this.updateAgent('relay', {
        status: 'ROUTING',
        activity_scope: 'CODOT',
        activity_label: `透传 ${msg.task_id}`,
        activity_project: msg.project_id,
        current_task_id: msg.task_id,
      });
      return this.getTask(msg.task_id);
    }

    if (!existing) {
      this.upsertTask({
        task_id: msg.task_id,
        project_id: msg.project_id,
        title: msg.task_id,
        revision: msg.revision,
        supersedes: null,
        status: mapMessageTypeToStatus(msg.type, p),
        assignees: msg.from !== 'commander' && msg.from !== 'relay' ? [msg.from] : [],
        reviewer_id: 'reviewer-1',
        author_id: msg.type === 'RESULT' ? msg.from : null,
        objective: String(p.objective || ''),
        inputs: [],
        allowed_paths: [],
        forbidden_paths: [],
        deliverables: [],
        acceptance: [],
        artifacts: toStringList(p.artifacts),
        evidence: String(p.evidence || ''),
        risks: String(p.risks || ''),
        last_review_verdict: msg.type === 'REVIEW' ? String(p.verdict || '') : null,
        last_review_by: msg.type === 'REVIEW' ? msg.from : null,
        last_review_notes: msg.type === 'REVIEW' ? String(p.notes || p.evidence || '') : null,
        workspace_root: msg.workspace_root,
        created_at: now,
        updated_at: now,
      });
      return this.getTask(msg.task_id);
    }

    const next = { ...existing, updated_at: now };
    if (msg.revision >= existing.revision) {
      next.revision = msg.revision;
    }

    switch (msg.type) {
      case 'ACK':
        if (!['ASSIGNED','RUNNING'].includes(existing.status) ||
            (!existing.assignees.includes(msg.from) && msg.from !== 'relay')) return existing;
        next.status = 'RUNNING';
        this.updateAgent(msg.from, {
          status: 'RUNNING',
          activity_scope: 'CODOT',
          activity_label: `执行中：${existing.title}`,
          activity_project: msg.project_id,
          current_task_id: msg.task_id,
        });
        break;
      case 'PROGRESS':
        if (!['ASSIGNED','RUNNING','REWORK'].includes(existing.status) ||
            (!existing.assignees.includes(msg.from) && msg.from !== 'relay')) return existing;
        if (existing.status !== 'CANCELLED' && existing.status !== 'DONE') {
          next.status = 'RUNNING';
        }
        if (p.evidence) next.evidence = String(p.evidence);
        if (p.risks) next.risks = String(p.risks);
        if (Array.isArray(p.artifacts) && p.artifacts.length) next.artifacts = toStringList(p.artifacts);
        this.updateAgent(msg.from, {
          status: 'RUNNING',
          activity_scope: 'CODOT',
          activity_label: String(p.evidence || `执行中：${existing.title}`).slice(0, 80),
          activity_project: msg.project_id,
          current_task_id: msg.task_id,
        });
        break;
      case 'BLOCKED':
        next.status = 'BLOCKED';
        next.block_kind = p.block_kind || null;
        next.risks = String(p.risks || p.reason || p.evidence || 'Blocked');
        if (p.evidence) next.evidence = String(p.evidence);
        this.updateAgent(msg.from, {
          status: 'BLOCKED',
          activity_scope: 'BLOCKED',
          activity_label: String(next.risks).slice(0, 80),
          activity_project: msg.project_id,
          current_task_id: msg.task_id,
        });
        break;
      case 'RESULT': {
        next.status = 'PENDING_REVIEW';
        next.author_id = msg.from;
        if (p.artifacts) next.artifacts = toStringList(p.artifacts);
        if (p.evidence) next.evidence = String(p.evidence);
        if (p.risks !== undefined) next.risks = String(p.risks);
        // Persist task first so both active-coding checks and load calculation are exact.
        this.upsertTask(next);
        const stillCoding = this.db
          .prepare(`
            SELECT task_id, title, project_id FROM tasks t
            WHERE t.status IN ('ASSIGNED', 'RUNNING', 'REWORK')
              AND t.task_id != ?
              AND EXISTS (SELECT 1 FROM json_each(t.assignees_json) j WHERE j.value = ?)
            ORDER BY t.updated_at DESC LIMIT 1
          `)
          .get(next.task_id, msg.from);
        if (stillCoding) {
          this.updateAgent(msg.from, {
            status: 'RUNNING',
            activity_scope: 'CODOT',
            activity_label: `执行中：${stillCoding.title}`,
            activity_project: stillCoding.project_id,
            current_task_id: stillCoding.task_id,
          });
        } else {
          this.updateAgent(msg.from, {
            status: 'IDLE',
            activity_scope: 'IDLE',
            activity_label: '',
            activity_project: null,
            current_task_id: null,
          });
        }
        for(const id of next.assignees) {
          if(id!==msg.from && this.listAgents().find(a=>a.id===id)?.current_task_id===msg.task_id)
            this.updateAgent(id,{status:'IDLE',activity_scope:'IDLE',activity_label:'',activity_project:null,current_task_id:null});
        }
        const autoReviewer = this.pickBestReviewer(next) || 'waiting';
        if (autoReviewer) {
          next.reviewer_id = autoReviewer;
          this.db.prepare('UPDATE tasks SET reviewer_id = ? WHERE task_id = ?').run(autoReviewer, next.task_id);
        }
        this.syncReviewerAgentStates();
        this.updateAgent('relay', {
          status: 'IDLE',
          activity_scope: 'IDLE',
          activity_label: '',
          activity_project: null,
          current_task_id: null,
        });
        return this.getTask(msg.task_id);
      }
      case 'REVIEW': {
        const verdict = String(p.verdict || 'PASS').toUpperCase();
        next.last_review_verdict = verdict;
        next.last_review_by = msg.from;
        next.last_review_notes = String(p.notes || p.evidence || '');
        if (p.issues) next.risks = Array.isArray(p.issues) ? p.issues.join('; ') : String(p.issues);
        if (msg.from === 'commander') {
          if (verdict === 'PASS') {
            next.status = 'DONE';
            // reconcileSeats runs after the terminal status is committed.
          } else if (verdict === 'REWORK') {
            // The service queues the next revision inside this same transaction.
            return existing;
          } else {
            next.status = 'BLOCKED';
          }
          this.updateAgent('commander', {
            status: 'IDLE',
            activity_scope: 'IDLE',
            activity_label: '',
            activity_project: null,
            current_task_id: null,
          });
        } else {
          // First-round reviewer submits conclusion for Commander final approval
          next.status = verdict === 'ESCALATE' ? 'BLOCKED' : 'PENDING_FINAL';
          this.updateAgent(msg.from, {
            status: 'IDLE',
            activity_scope: 'IDLE',
            activity_label: '',
            activity_project: null,
            current_task_id: null,
          });
          this.updateAgent('commander', {
            status: 'REVIEWING',
            activity_scope: 'CODOT',
            activity_label: `待终审：${existing.title}`,
            activity_project: msg.project_id,
            current_task_id: msg.task_id,
          });
        }
        break;
      }
      case 'CANCEL':
        next.status = 'CANCELLED';
        if (p.reason) next.risks = String(p.reason);
        break;
      default:
        break;
    }

    this.upsertTask(next);
    if (['CANCELLED','DONE'].includes(next.status)) this.reconcileSeats();
    this.updateAgent('relay', {
      status: 'IDLE',
      activity_scope: 'IDLE',
      activity_label: '',
      activity_project: null,
      current_task_id: null,
    });
    return this.getTask(msg.task_id);
  }

  upsertTask(t) {
    this.db
      .prepare(`
        INSERT INTO tasks (
          task_id, project_id, title, revision, supersedes, status,
          assignees_json, reviewer_id, author_id, objective,
          inputs_json, allowed_paths_json, forbidden_paths_json,
          deliverables_json, acceptance_json, artifacts_json,
          evidence, risks, block_kind, last_review_verdict, last_review_by, last_review_notes,
          workspace_root, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          project_id = excluded.project_id,
          title = excluded.title,
          revision = excluded.revision,
          supersedes = excluded.supersedes,
          status = excluded.status,
          assignees_json = excluded.assignees_json,
          reviewer_id = excluded.reviewer_id,
          author_id = excluded.author_id,
          objective = excluded.objective,
          inputs_json = excluded.inputs_json,
          allowed_paths_json = excluded.allowed_paths_json,
          forbidden_paths_json = excluded.forbidden_paths_json,
          deliverables_json = excluded.deliverables_json,
          acceptance_json = excluded.acceptance_json,
          artifacts_json = excluded.artifacts_json,
          evidence = excluded.evidence,
          risks = excluded.risks,
          block_kind = excluded.block_kind,
          last_review_verdict = excluded.last_review_verdict,
          last_review_by = excluded.last_review_by,
          last_review_notes = excluded.last_review_notes,
          workspace_root = excluded.workspace_root,
          updated_at = excluded.updated_at
      `)
      .run(
        t.task_id,
        t.project_id,
        t.title,
        Number(t.revision) || 1,
        t.supersedes ?? null,
        t.status,
        JSON.stringify(t.assignees || []),
        t.reviewer_id || 'reviewer-1',
        t.author_id || null,
        t.objective || '',
        JSON.stringify(t.inputs || []),
        JSON.stringify(t.allowed_paths || []),
        JSON.stringify(t.forbidden_paths || []),
        JSON.stringify(t.deliverables || []),
        JSON.stringify(t.acceptance || []),
        JSON.stringify(t.artifacts || []),
        t.evidence || '',
        t.risks || '',
        t.status === 'BLOCKED' ? (t.block_kind || null) : null,
        t.last_review_verdict || null,
        t.last_review_by || null,
        t.last_review_notes || null,
        t.workspace_root,
        t.created_at,
        t.updated_at
      );
  }

  computePathConflicts() {
    const activeStatuses = new Set(['QUEUED','ASSIGNED', 'RUNNING', 'PENDING_REVIEW', 'PENDING_FINAL', 'REWORK']);
    const active = this.listTasks().filter((t) => activeStatuses.has(t.status) && t.allowed_paths.length > 0);
    const locks = [];
    const conflicts = [];

    for (const t of active) {
      const wsRoot = path.resolve(t.workspace_root);
      for (const p of t.allowed_paths) {
        const rawTarget = String(p).split('*')[0] || '.';
        const resolved = path.resolve(wsRoot, rawTarget);
        locks.push({
          task_id: t.task_id,
          assignees: t.assignees,
          path: p,
          normalized: normalizeScopePath(resolved),
          status: t.status,
        });
      }
    }

    for (let i = 0; i < locks.length; i++) {
      for (let j = i + 1; j < locks.length; j++) {
        const a = locks[i];
        const b = locks[j];
        if (a.task_id === b.task_id) continue;
        if (pathsOverlap(a.normalized, b.normalized)) {
          conflicts.push({
            task_a: a.task_id,
            task_b: b.task_id,
            path_a: a.path,
            path_b: b.path,
          });
        }
      }
    }

    return { locks, conflicts };
  }

  exportJsonl(projectId = null) {
    const rows = projectId
      ? this.db.prepare('SELECT * FROM messages WHERE project_id=? ORDER BY seq ASC').all(projectId)
      : this.db.prepare('SELECT * FROM messages ORDER BY seq ASC').all();
    return rows.map((r) => JSON.stringify(hydrateMessage(r))).join('\n') + (rows.length ? '\n' : '');
  }

  getSnapshot() {
    const workspace = this.getWorkspace();
    const tasks = this.listTasks();
    const messages = this.listMessages({ limit: 150 });
    const agents = this.listAgents();
    const { locks, conflicts } = this.computePathConflicts();
    const loads = this.getReviewerLoadMap();
    const activeReviewers = [...loads.entries()].filter(([id])=>id!=='waiting')
      .sort((a, b) => b[1] - a[1])
      .map(([id, count]) => ({ id, count }));
    const queuedReviews = [...loads.values()].reduce((sum, n) => sum + n, 0);
    return {
      codot_enabled: this.isCodotEnabled(),
      project_id: workspace.project_id,
      workspace_root: workspace.workspace_root,
      latest_seq: this.getLatestSeq(),
      agents,
      tasks,
      messages,
      locks,
      conflicts,
      reviewer_pool: {
        max_reviewers: this.getMaxReviewers(),
        queued_reviews: queuedReviews,
        active_reviewers: activeReviewers,
        available_candidates: this.selectReviewerPool({ maxReviewers: this.getMaxReviewers() }).map((a) => a.id),
      },
      spool_dir: this.config.spoolDir,
      base_url: this.config.baseUrl,
    };
  }
}

export function normalizeScopePath(p) {
  let clean = String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  clean = clean.replace(/\/+$/, '');
  if (process.platform === 'win32') clean = clean.toLowerCase();
  return clean;
}

export function pathsOverlap(a, b) {
  if (!a || !b) return false;
  if (a === '*' || b === '*' || a === '.' || b === '.') return true;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function mapMessageTypeToStatus(type, payload) {
  switch (type) {
    case 'ASSIGN': return 'ASSIGNED';
    case 'ACK': return 'RUNNING';
    case 'PROGRESS': return 'RUNNING';
    case 'BLOCKED': return 'BLOCKED';
    case 'RESULT': return 'PENDING_REVIEW';
    case 'REVIEW': return String(payload?.verdict || 'PASS').toUpperCase() === 'REWORK' ? 'REWORK' : 'PENDING_FINAL';
    case 'CANCEL': return 'CANCELLED';
    default: return 'ASSIGNED';
  }
}

function toStringList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value)
    .split(/\r?\n|,/)
    .map((v) => v.trim())
    .filter(Boolean);
}

function hydrateTask(row) {
  return {
    task_id: row.task_id,
    project_id: row.project_id,
    title: row.title,
    revision: row.revision,
    supersedes: row.supersedes,
    status: row.status,
    assignees: safeParse(row.assignees_json, []),
    reviewer_id: row.reviewer_id,
    author_id: row.author_id,
    objective: row.objective,
    inputs: safeParse(row.inputs_json, []),
    allowed_paths: safeParse(row.allowed_paths_json, []),
    forbidden_paths: safeParse(row.forbidden_paths_json, []),
    deliverables: safeParse(row.deliverables_json, []),
    acceptance: safeParse(row.acceptance_json, []),
    artifacts: safeParse(row.artifacts_json, []),
    evidence: row.evidence,
    risks: row.risks,
    block_kind: row.block_kind,
    last_review_verdict: row.last_review_verdict,
    last_review_by: row.last_review_by,
    last_review_notes: row.last_review_notes,
    workspace_root: row.workspace_root,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function hydrateMessage(row) {
  return {
    seq: row.seq,
    message_id: row.message_id,
    project_id: row.project_id,
    task_id: row.task_id,
    revision: row.revision,
    type: row.type,
    from: row.sender,
    to: safeParse(row.recipients_json, []),
    workspace_root: row.workspace_root,
    payload: safeParse(row.payload_json, {}),
    source: row.source,
    timestamp: row.timestamp,
  };
}

function safeParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
