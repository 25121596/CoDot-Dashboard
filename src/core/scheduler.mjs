import { estimate,plan,sampleKey } from './flow.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { sameWorkspace, scopesOverlap, workspaceIdentity, writeScope } from './writes.mjs';
import { CodotError } from './errors.mjs';

const tags = [
  ['qa', 'research', 'analysis', 'docs'],
  ['code', 'python', 'assets', 'animation'],
  ['backend', 'database', 'graphics', 'lighting'],
  ['api', 'ai', 'gameplay', 'testing'],
  ['ui', 'design', 'docs', 'environment'],
  ['integration', 'build', 'performance', 'debug'],
];

const TAG_SYNONYMS = {
  qa: ['qa', 'audit', 'review', 'verify', 'check', '验收', '审核', '核对', '审查', '审计', '复验', '校验', '检查', '独立图像'],
  research: ['research', 'survey', 'paper', '调研', '研究', '资料', '论文', '检索', '文献'],
  analysis: ['analysis', 'metric', 'benchmark', '分析', '统计', '指标', '对比', '诊断', '评估'],
  docs: ['docs', 'doc', 'readme', 'spec', 'charter', '文档', '说明', '宪章', '手册', '报告', '总结'],
  code: ['code', 'implement', 'refactor', 'script', '代码', '实现', '模块', '重构', '脚本', '编程'],
  python: ['python', 'pytest', 'numpy', 'pandas'],
  assets: ['assets', 'asset', 'texture', 'material', 'mesh', 'model', '资产', '贴图', '材质', '模型', '纹理', '立绘', '资源', '武器', '人物'],
  animation: ['animation', 'anim', 'rig', '动画', '动作', '骨骼', '换弹', '步行', '持枪'],
  backend: ['backend', 'server', 'daemon', 'service', '后端', '服务', '守护'],
  database: ['database', 'schema', 'sql', 'sqlite', 'db', '数据库', '表结构', '迁移', '查询'],
  graphics: ['graphics', 'render', 'rendering', 'shader', 'visual', '画面', '渲染', '视觉', '着色器', '外观', '植被', '草皮', '立面', '道路', '路面', '地表', '地面'],
  lighting: ['lighting', 'light', 'atmosphere', 'shadow', 'exposure', 'fog', '光照', '灯光', '大气', '阴影', '色调', '曝光', '雾'],
  api: ['api', 'rest', 'sse', 'mcp', 'endpoint', '接口', '协议', '路由'],
  ai: ['ai', 'agent', 'llm', 'prompt', 'scheduler', '代理', '调度', '智能体', '模型', '提示词'],
  gameplay: ['gameplay', 'character', 'vehicle', 'level', '玩法', '角色', '步兵', '载具', '机动', '关卡', '手感', '掩体'],
  testing: ['testing', 'test', 'e2e', 'smoke', 'regression', '测试', '单测', '冒烟', '回归', '验证', '实测'],
  ui: ['ui', 'css', 'html', 'frontend', 'dashboard', 'layout', '界面', '前端', '看板', '仪表盘', '样式', '按钮', '布局'],
  design: ['design', 'art', 'style', '设计', '美术', '构图', '配色', '造型'],
  environment: ['environment', 'scene', 'world', 'terrain', '环境', '场景', '建筑', '战场', '机场', '盐港', '地形', '远景'],
  integration: ['integration', 'integrate', 'merge', '集成', '合入', '联调', '整合', '接通', '汇总'],
  build: ['build', 'package', 'compile', 'release', 'installer', '构建', '打包', '编译', '安装器', '发布', '实机', '短测', '出图'],
  performance: ['performance', 'perf', 'fps', 'memory', 'latency', '性能', '优化', '帧率', '帧时', '开销', '内存', '耗时'],
  debug: ['debug', 'fix', 'hotfix', 'bug', '调试', '排查', '修复', '热修', '报错', '阻塞'],
};

const EVIDENCE_BLOCK_RE = /(?:没有|无|暂无)\s*R\d+\s*(?:原生|实拍|实图)|原生图|原生帧|缺实证|缺少实机|实机证据|同机位|待\s*R\d+|unreal_runtime_unverified|awaiting.?evidence|missing.?runtime|native.?frame/i;
const UNBLOCK_TAG_RE = /^(build|integration|capture|gpu|ue-build)$/i;

const active = new Set(['ASSIGNED', 'RUNNING', 'REWORK']);
const clamp = (v, d, min, max) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Math.round(Number(v)))) : d);
const list = (v) => {
  if (!v) return [];
  const raw = Array.isArray(v) ? v : String(v).split(/\r?\n|,/);
  return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
};
const noReviewer = '没有可独立首验的席位。请按交付物拆单，用 integrates 单独汇总，或调整执行席位。';

export function classifyBlockKind(task) {
  if (!task || task.status !== 'BLOCKED') return null;
  if (task.block_kind === 'AWAITING_EVIDENCE' || task.block_kind === 'ERROR') return task.block_kind;
  const hay = [task.risks || '', task.last_review_notes || '', task.evidence || ''].join('\n');
  if (EVIDENCE_BLOCK_RE.test(hay)) return 'AWAITING_EVIDENCE';
  return 'ERROR';
}

export function matchTagsScore(seatTags, text) {
  const hay = String(text || '').toLowerCase();
  let score = 0;
  for (const tag of seatTags || []) {
    const key = String(tag || '').toLowerCase();
    const keywords = TAG_SYNONYMS[key] || [key];
    if (keywords.some((kw) => kw && hay.includes(kw.toLowerCase()))) {
      score += 1;
    }
  }
  return score;
}

export class Pool {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_pool_groups ON pool_jobs(task_id)
      WHERE json_type(request,'$.payload.integrates')='array';
    INSERT OR IGNORE INTO assignment_requests(message_id,task_id,revision)
      SELECT json_extract(p.request,'$.message_id'),p.task_id,p.revision
      FROM tasks t JOIN pool_jobs p ON p.task_id=t.task_id AND p.revision=t.revision
      WHERE t.status='QUEUED' AND json_extract(p.request,'$.message_id') IS NOT NULL;`);
  }

  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ret = fn();
      this.db.exec('COMMIT');
      return ret;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  seats(tasks) {
    const busy = new Set(tasks.filter((t) => active.has(t.status)).flatMap((t) => t.assignees));
    for (const id of this.store.stops.seats()) busy.add(id);
    const reviewing = new Set(tasks.filter((t) => t.status === 'PENDING_REVIEW').map((t) => t.reviewer_id));
    const counts = this.db.prepare(`SELECT j.value id, count(*) n, max(m.seq) last FROM messages m,
      json_each(m.recipients_json) j WHERE m.type='ASSIGN' GROUP BY j.value`).all();

    // Recent 24h non-cancelled assignments prevent historical canceled spam from skewing fairness.
    const recentCutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recentCounts = this.db.prepare(`SELECT j.value id, count(*) n FROM messages m
      LEFT JOIN tasks t ON t.task_id = m.task_id
      , json_each(m.recipients_json) j
      WHERE m.type='ASSIGN' AND m.timestamp >= ? AND COALESCE(t.status, '') != 'CANCELLED'
      GROUP BY j.value`).all(recentCutoffIso);

    return this.store.listAgents().filter((a) => ['worker', 'reviewer'].includes(a.role)).map((a) => {
      const profile = JSON.parse(this.store.getMeta('profile:' + a.id, '{}'));
      const stats = counts.find((c) => c.id === a.id);
      const rStats = recentCounts.find((c) => c.id === a.id);
      return {
        id: a.id,
        tags: profile.tags ?? tags[Number(a.slot) - 1],
        max_difficulty: profile.max_difficulty ?? 5,
        free: !busy.has(a.id)
          && !reviewing.has(a.id)
          && !['OTHER', 'BLOCKED', 'CODOT'].includes(a.activity_scope)
          && !['BUSY_OTHER', 'BLOCKED'].includes(a.status),
        assignments: stats?.n || 0,
        recent_assignments: rStats?.n || 0,
        last: stats?.last || 0,
      };
    });
  }

  profile(id, input) {
    if (!this.seats([]).some((a) => a.id === id)) throw new Error('Unknown pool seat');
    const prev = JSON.parse(this.store.getMeta('profile:' + id, '{}'));
    if (Array.isArray(input.tags)) prev.tags = list(input.tags);
    if (input.max_difficulty != null) prev.max_difficulty = clamp(input.max_difficulty, 5, 1, 5);
    this.store.setMeta('profile:' + id, JSON.stringify(prev));
  }

  requeue(task, review) {
    const row = this.db.prepare('SELECT request FROM pool_jobs WHERE task_id=? AND revision=?')
      .get(task.task_id, task.revision);
    const original = row ? JSON.parse(row.request) :
      this.store.listMessages({ taskId: task.task_id, type: 'ASSIGN', limit: 1 })[0];
    if (!original || original.revision !== task.revision) throw new Error('Missing original assignment');
    // Only an explicit rebuild can bind newer input revisions. Keep the
    // previous ASSIGN unchanged and collect fresh shared evidence on dispatch.
    if(original.payload.integrates?.length){
      original.payload.integrates=original.payload.integrates.map(({task_id})=>({
        task_id,revision:this.store.getTask(task_id)?.revision,
      }));
      delete original.payload.shared_inputs;
    }
    const notes = [review.notes || review.evidence, ...list(review.issues)].filter(Boolean).join('\n');
    this.queue({
      ...original, message_id: 'rework-' + crypto.randomUUID(), revision: task.revision + 1,
      to: task.assignees, timestamp: new Date().toISOString(),
      payload: { ...original.payload, supersedes: task.revision, rework_notes: notes,
        base_objective: original.payload.base_objective || task.objective,
        objective: [original.payload.base_objective || task.objective, notes].filter(Boolean).join('\n') },
    },true);
  }

  queue(m,rework=false,fingerprint=null) {
    const p = m.payload;
    const id = m.task_id;
    const old = this.store.getTask(id);
    if (old && this.store.stops.has(id))
      throw new CodotError('STOP_PENDING','等待原执行席确认停写后才能更换修订。',409);
    const binding = workspaceIdentity(m.workspace_root);
    if (!binding) throw new CodotError('INVALID_WORKSPACE','当前项目目录不可用，请核实后再派工。');
    if (!sameWorkspace(m.workspace_binding || (old && this.store.jobRecord(old).workspace_binding),binding))
      throw new CodotError('WORKSPACE_CHANGED','项目目录已变化，请核实目录后新建任务。',409);
    m.workspace_binding = binding;
    delete m.dispatched_scope; // Rework receives its own physical write scope.
    this.ledger?.validate(p);
    if(p.model!=null && (typeof p.model!=='string'||!p.model.trim()||p.model.length>100 || (p.model!=='native'&&m.to.length>1)))
      throw Error('Choose one explicit model per seat');
    if(p.estimate_min!=null && (!Number.isFinite(p.estimate_min)||p.estimate_min<=0||p.estimate_min>10080)) throw Error('Invalid estimate');
    if(p.precheck_of){
      const input=this.store.getTask(p.precheck_of);
      if (!input || p.precheck_of===id || input.project_id!==m.project_id)throw Error('Unknown precheck input');
    }
    if (old) {
      const group=this.store.reviewGroups().get(id);
      if (group && group.build.task_id!==id && ['ASSIGNED','RUNNING'].includes(group.build.status))
        throw new Error('Stop the active integration before changing its inputs');
      if (group && group.build.task_id!==id && group.build.status==='QUEUED') {
        // A blocked input may be repaired in place, retaining all scheduling constraints.
        if (!rework) throw new Error('Cancel the queued integration before replacing an input');
        const row=this.db.prepare('SELECT request FROM pool_jobs WHERE task_id=?').get(group.build.task_id);
        const req=JSON.parse(row.request);
        req.payload.integrates.find(i=>i.task_id===id).revision=m.revision;
        this.db.prepare('UPDATE pool_jobs SET request=? WHERE task_id=?').run(JSON.stringify(req),group.build.task_id);
      }
    }
    if (this.db.prepare('SELECT 1 FROM messages WHERE message_id=?').get(m.message_id))
      throw new CodotError('MESSAGE_ID_CONFLICT','Duplicate message ID',409);
    const reserved=this.db.prepare('INSERT OR IGNORE INTO assignment_requests VALUES(?,?,?,?)')
      .run(m.message_id,id,m.revision,fingerprint);
    if (!reserved.changes) throw new CodotError('MESSAGE_ID_CONFLICT','Message ID reserved for an assignment. Use a different message_id.',409);
    const registered=this.store.projectRoot(m.project_id);
    if (registered && path.relative(registered,m.workspace_root))
      throw new CodotError('WORKSPACE_MISMATCH','Project workspace changed. Use a new task ID in the registered directory.',409);
    if (old && (m.project_id !== old.project_id || path.relative(old.workspace_root,m.workspace_root))) {
      throw new CodotError('WORKSPACE_MISMATCH','Task ID belongs to another workspace',409);
    }
    if (old && m.revision <= old.revision) throw new CodotError('STALE_REVISION','Revision must increase',409);
    if (old && active.has(old.status) && old.status !== 'REWORK') {
      throw new CodotError('TASK_ACTIVE','Cancel active assignment before changing revision',409);
    }
    if (m.revision < 1 || !Number.isSafeInteger(m.revision)) throw new CodotError('INVALID_REVISION','Invalid revision');
    if (m.to.includes('auto') && m.to.length > 1) throw new CodotError('INVALID_RECIPIENT','Use either auto or explicit seats');
    if (m.to.includes('auto')) m.to = [];
    const seatIds = this.store.listAgents().filter(a=>['worker','reviewer'].includes(a.role)).map(a=>a.id);
    if (m.to.some((sid) => !seatIds.includes(sid))) throw new CodotError('UNKNOWN_SEAT','Unknown execution seat');
    const previous = old ? this.store.participants(old) : [];
    if (Math.max(1,m.to.length) >= seatIds.length || !seatIds.some(id=>!previous.includes(id) &&
      (!m.to.includes(id) || p.pin_timeout_min > 0))) {
      throw new CodotError('NO_INDEPENDENT_REVIEWER',noReviewer,409);
    }
    if (m.to.length > 1) p.delivery_mode='all_assignees';
    if (p.preferred_seat && !seatIds.includes(String(p.preferred_seat).trim())) {
      throw new CodotError('UNKNOWN_SEAT','Unknown preferred seat');
    }

    if (p.integrates?.length) {
      const siblings=[];
      const cache = new Map();
      const buildScope = writeScope({allowed_paths:p.allowed_paths,track_outputs:p.track_outputs,workspace_root:m.workspace_root}, cache);
      const groups = this.store.reviewGroups();
      p.integrates = p.integrates.map(input => {
        const t = this.store.getTask(input.task_id);
        if (!t || t.project_id !== m.project_id || t.revision !== input.revision ||
            !['QUEUED','ASSIGNED','RUNNING','PENDING_REVIEW','PENDING_FINAL','DONE'].includes(t.status) ||
            (groups.has(t.task_id) && groups.get(t.task_id).build.task_id!==id))
          throw new CodotError('INVALID_BATCH','Integration requires distinct current inputs in this project');
        const declaration = this.store.writeDeclaration(t);
        const inputScope = writeScope(declaration,cache);
        if (scopesOverlap(inputScope,buildScope))
          throw new CodotError('SCOPE_CONFLICT','Use a separate integration output directory',409);
        if (siblings.some(other=>scopesOverlap(other,inputScope)))
          throw new CodotError('SCOPE_CONFLICT','Integration inputs need disjoint outputs',409);
        siblings.push(inputScope);
        if (declaration.resource_locks.some(l=>list(p.resource_locks).map(x=>x.toLowerCase()).includes(l)))
          throw new CodotError('LOCK_CONFLICT','Shared build lock belongs on the integration job',409);
        return {task_id:t.task_id,revision:t.revision};
      });
    }
    p.priority = clamp(p.priority, 0, 0, 100);
    p.difficulty = clamp(p.difficulty, 3, 1, 5);
    p.required_tags = list(p.required_tags);
    p.depends_on = list(p.depends_on);
    p.resource_locks = list(p.resource_locks).map((x) => x.toLowerCase());
    p.supports = list(p.supports);
    p.preferred_seat = p.preferred_seat ? String(p.preferred_seat).trim() : null;
    p.pin_timeout_min = p.pin_timeout_min != null && Number.isFinite(Number(p.pin_timeout_min)) && Number(p.pin_timeout_min) > 0
      ? Number(p.pin_timeout_min)
      : 0;

    const seen=new Set();
    const stack=[...p.depends_on,...(p.integrates||[]).map(i=>i.task_id)];
    if(p.precheck_of)stack.push(p.precheck_of);
    const lookup=this.db.prepare('SELECT request FROM pool_jobs WHERE task_id=?');
    while(stack.length){
      const dep=stack.pop();
      if(dep===id)throw new Error('Cyclic dependency');
      if(seen.has(dep))continue;
      seen.add(dep);
      const job=lookup.get(dep);
      if(!job)continue;
      const extra=JSON.parse(job.request).payload;
      for(const x of extra.depends_on||[])stack.push(x);
      for(const i of extra.integrates||[])stack.push(i.task_id);
      if(extra.precheck_of)stack.push(extra.precheck_of);
    }
    if (old) {
      this.db.prepare("UPDATE agents SET status='IDLE',activity_scope='IDLE',current_task_id=NULL,activity_label='',activity_project=NULL WHERE current_task_id=? AND activity_scope!='OTHER'").run(id);
    }
    const now = new Date().toISOString();
    this.store.upsertTask({
      ...p,
      task_id: id,
      project_id: m.project_id,
      workspace_root: m.workspace_root,
      revision: m.revision,
      status: 'QUEUED',
      assignees: [],
      title: p.title || id,
      created_at: old?.created_at || now,
      updated_at: now,
    });
    this.db.prepare('INSERT OR REPLACE INTO pool_jobs VALUES (?,?,?,?,?)')
      .run(id, m.revision, JSON.stringify(m), Date.now(), '等待调度');
  }

  snapshot(tasks=this.store.listOpenTasks()) {
    const jobs = this.db.prepare(`SELECT p.task_id,p.reason,p.queued_at,t.status,p.request FROM pool_jobs p
      JOIN tasks t ON p.task_id=t.task_id AND p.revision=t.revision WHERE t.status NOT IN ('DONE','CANCELLED')`).all()
      .map(({ request, ...j }) => {
        const { to, payload: p } = JSON.parse(request);
        return {
          ...j,
          pinned: to, integrates:p.integrates||[],
          preferred_seat: p.preferred_seat || null,
          pin_timeout_min: p.pin_timeout_min || 0,
          priority: p.priority,
          difficulty: p.difficulty,
          required_tags: p.required_tags || [],
          depends_on: p.depends_on || [],
          resource_locks: p.resource_locks || [],
          supports: list(p.supports),
        };
      });
    const awaitingEvidence = tasks.filter((t) => classifyBlockKind(t) === 'AWAITING_EVIDENCE').map((t) => t.task_id);
    const errorBlocked = tasks.filter((t) => classifyBlockKind(t) === 'ERROR').map((t) => t.task_id);
    return {
      seats: this.seats(tasks),
      jobs,
      queue: jobs.filter((j) => j.status === 'QUEUED'),
      awaiting_evidence: awaitingEvidence,
      error_blocked: errorBlocked,
    };
  }

  preview(taskIds) {
    const enabled = this.store.isCodotEnabled();
    const {seats,jobs} = this.snapshot();
    const links = this.store.links();
    const groups = this.store.reviewGroups();
    const holds = this.store.pendingStops();
    const ids = new Set(taskIds);
    const {locks, conflicts} = this.store.computePathConflicts();
    const jobsById = new Map(jobs.map(j=>[j.task_id,j]));
    // A pinned, waiting build is part of its future review group. Looking
    // only at seats already dispatched would make the build its own reviewer.
    const projected = t => t.assignees.length ? t : {...t,assignees:jobsById.get(t.task_id)?.pinned || []};
    const tasks = taskIds.map(task_id=>{
      const task = this.store.getTask(task_id);
      const {payload:p,workspace_binding} = this.store.jobRecord(task);
      const {pinned,reason,resource_locks} = jobsById.get(task_id);
      const {project_id,workspace_root,revision,status,assignees,allowed_paths,acceptance,deliverables} = task;
      const group = groups.get(task_id);
      const exclude = this.store.reviewExclusions(projected(task),group &&
        {tasks:group.tasks.map(projected),build:projected(group.build)});
      const candidates = seats.map(a=>a.id).filter(id => !exclude.includes(id) &&
        links.get(id)?.model==='native' && !links.get(id).remote);
      const online = candidates.filter(id=>links.get(id)?.connected);
      const reviewers = p.require_review_online ? online : candidates;
      const available = this.store.selectReviewerPool({maxReviewers:6,excludeIds:exclude,links})
        .map(a=>a.id).filter(id=>reviewers.includes(id));
      const conflictingResources = jobs.filter(j=>j.task_id!==task_id && j.status!=='BLOCKED' &&
        j.resource_locks.some(l=>resource_locks.includes(l)))
        .map(j=>j.task_id);
      for (const hold of holds) {
        if (hold.resource_locks.some(l=>resource_locks.includes(l))) conflictingResources.push(hold.task_id);
      }
      return {task_id,project_id,workspace_root,resolved_workspace_root:workspace_binding?.real,
        revision,status,assignees,pinned,allowed_paths,
        track_outputs:p.track_outputs || [],write_scope:locks.filter(l=>l.task_id===task_id).map(l=>l.normalized),
        resource_locks,resource_conflicts:[...new Set(conflictingResources)],acceptance,deliverables,
        require_evidence:!!p.require_evidence,delivery_mode:p.delivery_mode || 'single',
        require_online:!!p.require_online,require_review_online:!!p.require_review_online,
        review_candidates:reviewers,online_review_candidates:online,available_review_candidates:available,
        review_hint:!candidates.length ? noReviewer : !online.length ? '当前没有在线独立首验席，请先连接或唤醒其他席位。' : undefined,
        reason:enabled ? reason : 'CoDot 已暂停，未派工'};
    });
    return {enabled,tasks,conflicts:conflicts.filter(c=>ids.has(c.task_a)||ids.has(c.task_b)),
      seats:seats.map(({id,free})=>({id,free,connected:!!links.get(id)?.connected,model:links.get(id)?.model}))};
  }

  dispatch() {
    if (!this.store.isCodotEnabled()) return [];
    const rows = this.db.prepare(`SELECT p.* FROM pool_jobs p JOIN tasks t USING(task_id)
      WHERE t.status='QUEUED' AND p.revision=t.revision ORDER BY p.queued_at,p.rowid`).all();
    if (!rows.length) return [];

    const tasks = this.store.listOpenTasks();
    const seats = this.seats(tasks);
    const now = Date.now();
    const byId = new Map(tasks.map((t) => [t.task_id, t]));
    // Only fetch completed parents actually referenced by queued work.
    const dependency=id=>{
      if(!byId.has(id))byId.set(id,this.store.getTask(id));
      return byId.get(id);
    };
    const cache = new Map();
    const activeLocks = [];
    const workspaces = new Map();
    const resourceLockOwners = new Map();
    const reserve = (task, scope, resources) => {
      if (scope.length) activeLocks.push({task,scope});
      for (const key of resources) resourceLockOwners.set(key,task);
    };
    for (const task of tasks) {
      if (!active.has(task.status) && !['PENDING_REVIEW','PENDING_FINAL'].includes(task.status)) continue;
      const declaration = this.store.writeDeclaration(task);
      reserve(task,writeScope(declaration,cache),declaration.resource_locks);
    }
    const holds = this.store.pendingStops();
    for (const held of holds) reserve(held,writeScope(held,cache),held.resource_locks);

    const awaitingByProject = new Map();
    for (const t of tasks) {
      if (classifyBlockKind(t) === 'AWAITING_EVIDENCE') {
        awaitingByProject.set(t.project_id, (awaitingByProject.get(t.project_id) || 0) + 1);
      }
    }

    const policy = this.store.speed();
    const primary = this.store.getWorkspace().project_id;
    const links=this.store.links?.()||new Map();
    const nativeReviewers=seats.filter(a=>(links.get(a.id)?.model||'native')==='native' && !links.get(a.id)?.remote);
    const graph=plan(this.store,tasks);
    const limits = id => Object.hasOwn(policy.projects,id) ? policy.projects[id] : {min:0,max:6,priority:0};
    const used = new Map();
    let count = new Set(tasks.filter(t=>t.status==='PENDING_REVIEW' && t.reviewer_id!=='waiting').map(t=>t.reviewer_id)).size;
    for (const t of tasks.filter(t=>active.has(t.status))) {
      count += t.assignees.length;
      used.set(t.project_id,(used.get(t.project_id)||0)+t.assignees.length);
    }
    for (const hold of holds) {
      count++;
      used.set(hold.project_id,(used.get(hold.project_id)||0)+1);
    }
    const learning=new Map();
    const writeReason=this.db.prepare('UPDATE pool_jobs SET reason=? WHERE task_id=? AND reason<>?');
    const precheckPins=new Map();
    const ready = rows.map((row) => {
      const m = JSON.parse(row.request);
      const p = m.payload;
      if(p.precheck_of && m.to.length===1 && !p.pin_timeout_min){
        if(!precheckPins.has(p.precheck_of))precheckPins.set(p.precheck_of,new Set());
        precheckPins.get(p.precheck_of).add(m.to[0]);
      }
      const supports = list(p.supports);
      const blockedSupportedCount = supports.filter((sid) => {
        const st = byId.get(sid);
        return st?.status === 'BLOCKED' && st.project_id === m.project_id;
      }).length;
      const supportBoost = Math.min(40, blockedSupportedCount * 20);
      const resLocks = list(p.resource_locks).map((x) => x.toLowerCase());
      const reqTags = list(p.required_tags);
      const isUnblocker = resLocks.some((l) => UNBLOCK_TAG_RE.test(l)) || reqTags.some((t) => UNBLOCK_TAG_RE.test(t));
      const evidenceBoost = isUnblocker && (awaitingByProject.get(m.project_id) || 0) > 0 ? 15 : 0;
      const waitMin = Math.floor((now - row.queued_at) / 60000);
      return {
        row,
        m,
        p,
        resLocks,
        score: (p.priority || 0) + limits(m.project_id).priority +
          (policy.mode==='balanced' && m.project_id===primary ? 100 : 0) + supportBoost + evidenceBoost + waitMin,
      };
    }).sort((a,b)=>b.score-a.score || graph.get(b.m.task_id).cost-graph.get(a.m.task_id).cost);

    // Keep every feasible seat mask for the admitted priority prefix. A later
    // specialist can move an earlier flexible job without displacing it.
    const bit = a => 1 << seats.indexOf(a);
    let plans = new Map([[0, { cost: 0, jobs: [] }]]);
    // Occupancy only increases. Scan for reserved work once, deferring
    // surplus jobs in priority order instead of rescanning the entire queue.
    function* reservedFirst(){
      const rest=[];
      for(const job of ready){
        const id=job.m.project_id;
        if((used.get(id)||0)<limits(id).min)yield job;
        else rest.push(job);
      }
      yield* rest;
    }
    const roots=new Map();
    for(const {m,p,resLocks,row,score} of reservedFirst()){
      const task = byId.get(m.task_id);
      const setReason = text=>{if(row.reason!==text)writeReason.run(text,m.task_id,text)};

      if(!roots.has(m.project_id))roots.set(m.project_id,this.store.projectRoot(m.project_id));
      const root=roots.get(m.project_id);
      if (!root || path.relative(root,m.workspace_root)) {
        setReason('项目目录已改变，请核实目录并使用新的任务 ID'); continue;
      }
      const seatCount = m.to.length || 1;
      const occupied = used.get(m.project_id)||0;
      if (!workspaces.has(m.workspace_root)) workspaces.set(m.workspace_root,workspaceIdentity(m.workspace_root));
      const binding = workspaces.get(m.workspace_root);
      if (!sameWorkspace(m.workspace_binding,binding)) {
        setReason('项目目录不可用或已被替换，请恢复原目录或核实后新建任务。');
        continue;
      }
      const cancelled = (p.depends_on || []).map(dependency).find(t => t?.status === 'CANCELLED');
      if (cancelled) {
        setReason(`上游已取消 ${cancelled.project_id}/${cancelled.task_id} r${cancelled.revision}。` +
          `请重建上游，或为 ${m.project_id}/${m.task_id} r${m.revision} 替换依赖或取消下游。`);
        continue;
      }
      if (seatCount >= seats.length) {setReason(noReviewer); continue;}
      if (policy.mode==='eco' && m.project_id!==primary) { setReason('节能模式仅运行默认项目'); continue; }
      if (count+seatCount>policy.parallel || occupied+seatCount>limits(m.project_id).max) {
        setReason('等待并发名额'); continue;
      }
      const input=p.precheck_of && dependency(p.precheck_of);
      if (p.precheck_of) {
        if(!input || !['PENDING_REVIEW','PENDING_FINAL','DONE'].includes(input.status)){
          setReason('等待预核输入 '+p.precheck_of);continue;
        }
        p.shared_inputs=[{task_id:input.task_id,revision:input.revision,artifacts:input.artifacts,evidence:input.evidence}];
      }
      if (p.integrates?.length) {
        const sources = p.integrates.map(i=>dependency(i.task_id));
        if (sources.some((t,i)=>t?.revision!==p.integrates[i].revision || !['PENDING_REVIEW','PENDING_FINAL','DONE'].includes(t.status))) {
          setReason('等待联合集成输入或更新修订'); continue;
        }
        p.shared_inputs = sources.map(({task_id,revision,artifacts,evidence})=>({task_id,revision,artifacts,evidence}));
      }
      const dep = (p.depends_on || []).find((id) => dependency(id)?.status !== 'DONE');
      if (dep) {
        setReason(byId.get(dep) ? '等待依赖 ' + dep : '依赖任务不存在 ' + dep);
        continue;
      }

      const scope = writeScope({...task,track_outputs:p.track_outputs},cache);
      const pathCollision = activeLocks.find(t=>scopesOverlap(t.scope,scope))?.task;
      if (pathCollision) {
        setReason('写入范围冲突 ' + pathCollision.task_id + (pathCollision.seat ? '，等待确认停写' : ''));
        continue;
      }

      const busyLock = resLocks.find(l=>resourceLockOwners.has(l));
      if (busyLock) {
        const owner=resourceLockOwners.get(busyLock);
        setReason(`等待资源锁 ${busyLock}（占用：${owner.task_id}）` + (owner.seat ? '，等待确认停写' : ''));
        continue;
      }

      const excluded=input?this.store.participants(input):[];
      const compatible = a=>{
        const l=links.get(a.id);
        if(precheckPins.get(m.task_id)?.has(a.id)||excluded.includes(a.id) || ['SLEEPING','LOST'].includes(l?.state))return false;
        if((p.model||'native')!==(l?.model||'native'))return false;
        if(l?.remote && p.allow_remote!==true)return false;
        if(p.require_online||p.effort||p.model && p.model!=='native'){
          if(!l?.connected || (p.effort && p.effort!==l.effort))return false;
        }
        return true;
      };
      const eligible = seats.filter((a) => a.max_difficulty >= p.difficulty && (p.required_tags || []).every((tag) => a.tags.includes(tag)));
      const text = `${p.title || ''} ${p.objective || ''}`;
      const match = (a) => matchTagsScore(a.tags, text);
      const key=sampleKey(p);
      if(!learning.has(key))learning.set(key,estimate(this.store,p));
      const learned=learning.get(key);
      const scoreOf=a=>learned.scores.get(a.id)?.score||0;
      const free = eligible.filter(a=>a.free&&compatible(a)).sort((a,b)=>(
        Number(links.get(b.id)?.connected||false)-Number(links.get(a.id)?.connected||false)
        || match(b) - match(a)
        || scoreOf(b)-scoreOf(a)
        || a.recent_assignments - b.recent_assignments
        || a.assignments - b.assignments
        || a.last - b.last
        || a.id.localeCompare(b.id)
      ));

      const pins = m.to.map(id => seats.find(a => a.id === id));
      const pref = eligible.find(a => a.id === p.preferred_seat);
      const timeout = p.pin_timeout_min || 0;
      const expired = timeout > 0 && now - row.queued_at >= timeout * 60000;
      if (pins.some(a => !eligible.includes(a))) {
        setReason('指定席位技能或难度不匹配');
        continue;
      }
      const required = pins.length || 1;
      const options = [];
      const previous = m.revision>1 ? this.store.participants(task) : [];
      let noIndependentSeat = false;
      const collect = (start, chosen) => {
        if (chosen.length === required) {
          const exact = pins.length && pins.every(a => chosen.includes(a));
          if (pins.length && !exact && !expired) return;
          if (!pins.length && pref && timeout && !expired && !chosen.includes(pref)) return;
          if (!nativeReviewers.some(a=>!previous.includes(a.id) && !chosen.includes(a))) {
            noIndependentSeat = true;
            return;
          }
          const modeLabel = exact ? '指定' : pins.length ? `原指定 ${m.to.join(',')} 超时${timeout}m改派`
            : pref ? (chosen.includes(pref) ? '偏好命中' : '偏好改派') : '自动';
          const cost = chosen.reduce((n,a) => n + free.indexOf(a) +
            (pins.length && !pins.includes(a) ? 100 : 0), 0) + (pref && !chosen.includes(pref) ? 10 : 0);
          options.push({ chosen: exact ? pins : chosen, modeLabel, cost,
            mask: chosen.reduce((mask,a) => mask | bit(a), 0) });
          return;
        }
        for (let i=start; i<free.length; i++) collect(i+1, [...chosen, free[i]]);
      };
      collect(0, []);
      const next = new Map();
      for (const [mask, plan] of plans) {
        for (const option of options) {
          if (mask & option.mask) continue;
          const combined = mask | option.mask;
          const cost = plan.cost + option.cost;
          if (cost >= (next.get(combined)?.cost ?? Infinity)) continue;
          next.set(combined, { cost, jobs: [...plan.jobs, { m,p,resLocks,score,match,setReason,scope,...option }] });
        }
      }
      if (!next.size) {
        if (noIndependentSeat && !options.length) {setReason(noReviewer);continue;}
        if(precheckPins.get(m.task_id)&&eligible.length&&eligible.every(a=>precheckPins.get(m.task_id).has(a.id))){
          setReason('预核席与可用作者冲突，请调整预核席位');continue;
        }
        if (eligible.length && !eligible.some(compatible)) {setReason('等待在线且匹配的席位 · '+(p.model||'native'));continue;}
        setReason(pins.length && !expired ? '等待指定席位 ' + m.to.join(', ')
          : pref && timeout && !expired ? '等待偏好席位 ' + pref.id
          : eligible.length < required ? '技能或难度不匹配' : '等待空闲席位 ' + required);
        continue;
      }
      try { this.ledger?.begin(m); }
      catch(e) { setReason('依赖或证据待核实 · '+e.message);continue; }
      plans = next;
      count+=seatCount;
      used.set(m.project_id,occupied+seatCount);
      reserve(task,scope,resLocks);
    }
    const out = [];
    const best = [...plans.values()].sort((a,b) => a.cost - b.cost)[0];
    for (const { m,p,resLocks,score,match,setReason,chosen,modeLabel,scope } of best.jobs) {
      const learned=learning.get(sampleKey(p)).scores.get(chosen[0].id);
      const bestMatch = chosen.length === 1 ? match(chosen[0]) : 0;
      m.to = chosen.map((a) => a.id);
      m.timestamp = new Date().toISOString();
      const detail = `${modeLabel} · ${m.to.join(', ')} · 优先分 ${score} · 难度 ${p.difficulty}`
        + (learned ? ' · 同类 '+learned.n+' 单，评分 '+learned.score : '')
        + (p.model ? ' · '+p.model : '')
        + (bestMatch > 0 ? ` · 匹配+${bestMatch}` : '')
        + (resLocks.length ? ` · 锁:${resLocks.join(',')}` : '')
        + ((p.required_tags || []).length ? ` · ${p.required_tags.join(', ')}` : '');
      setReason(detail);

      // Persist the original physical locations together with ASSIGN.
      // A process may still hold them after a directory link is retargeted.
      if (scope.length) this.db.prepare(`UPDATE pool_jobs
        SET request=json_set(request,'$.dispatched_scope',json(?))
        WHERE task_id=? AND revision=?`).run(JSON.stringify(scope),m.task_id,m.revision);
      const r = this.store.insertMessage(m, 'pool');
      if (r.duplicate) throw new Error('Duplicate dispatch');
      out.push(r);
    }
    return out;
  }
}
