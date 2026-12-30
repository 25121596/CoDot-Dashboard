import { setupFlow, createRefreshQueue } from './flow.js';
import { setupStudio } from './studio.js';
import { quotaWindows, seatCounts, taskStage, verificationHTML, workLabels } from './readings.js';
const STATUS_LABELS = {
  QUEUED: '排队中', IDLE: '空闲',
  ASSIGNED: '等待接单',
  RUNNING: '已接单或有进度',
  WAITING_TEAM: '已交付，等待同组',
  STOPPING: '等待停写确认',
  DISPATCHING: '派工中',
  ROUTING: '纯透传路由',
  REVIEWING: '验收中',
  BUSY_OTHER: '做其他工作',
  BLOCKED: '受阻',
  PENDING_REVIEW: '待首验',
  PENDING_FINAL: '待终审',
  REWORK: '待返工',
  DONE: '已完成',
  CANCELLED: '已终止',
};

const LANES = [
  { key: 'queued', title: '排队 / 待接收', statuses: ['QUEUED','ASSIGNED'] },
  { key: 'running', title: '执行 / 返工', statuses: ['RUNNING', 'REWORK'] },
  { key: 'review', title: '待首验', statuses: ['PENDING_REVIEW'] },
  { key: 'final', title: '待终审', statuses: ['PENDING_FINAL'] },
  { key: 'closed', title: '完成 / 受阻 / 终止', statuses: ['DONE', 'BLOCKED', 'CANCELLED'] },
];

let token = bootstrapToken();
let state = null;
let projectFilter = sessionStorage.getItem('codot_project') || '';
let historyCursors = [null];
let loading = null;
let paging = false;
let reconnectTimer = 0;
let reconnectDelay = 1000;
const updates = createRefreshQueue(() => {
  if (!document.hidden && token) refreshQuietly();
});
const projectQuery = () => projectFilter ? '?project_id=' + encodeURIComponent(projectFilter) : '';
// Check the collections each renderer reads before replacing the last good
// snapshot or advancing its history cursor. Optional metadata may be absent.
const viewLists = {
  classic:['tasks','agents','messages','conflicts'],
  home:['items','seats','ready','checkpoints'],
  graph:['graph','critical'],
  time:['timeline','seats'],
  performance:['profiles','models'],
  proof:['evidence'],
};
function validSnapshot(next, view) {
  if (!Array.isArray(next?.projects) || (next.selected_project ?? '') !== projectFilter ||
      (next.view != null && next.view !== view)) return false;
  if (view === 'classic' && next.flow) return false;
  if (view === 'performance' && !next.flow?.metrics) return false;
  const data = view === 'classic' ? next : next.flow;
  return viewLists[view].every(key => Array.isArray(data?.[key]));
}

async function fetchDashboard(cursors = historyCursors) {
  // A user action can supersede a pending view immediately. SSE updates wait for
  // the active request to finish and merge into one trailing snapshot.
  loading?.abort();
  const request = loading = new AbortController();
  updates.begin();
  try {
    const query = new URLSearchParams(projectQuery());
    const view = updateFlow.view();
    query.set('view', view);
    if (view === 'classic' && cursors.at(-1)) query.set('cursor',cursors.at(-1));
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15000)]);
    const next = await api('GET', '/api/state' + (query.size ? '?' + query : ''), undefined, signal);
    if (loading !== request) return false;
    if (!validSnapshot(next, view)) throw new Error('看板数据与当前视图不符');
    if (projectFilter && !next.projects.some(p => p.project_id === projectFilter)) {
      projectFilter = '';
      historyCursors = [null];
      expandedDone = false;
      closeModal('modal-task-detail');
      sessionStorage.removeItem('codot_project');
      return fetchDashboard();
    }
    if (view === 'classic' && cursors !== historyCursors) {
      historyCursors = cursors;
      expandedDone = true;
    }
    state = next;
    updateFlow(next);
    return true;
  } catch (err) {
    if (request.signal.aborted) return false;
    throw err;
  } finally {
    if (loading === request) {
      loading = null;
      updates.finish();
    }
  }
}
async function selectProject(id) {
  projectFilter = id;
  historyCursors = [null];
  for (const control of ['project-stop','project-default','limits-open','btn-connect']) $(control).disabled = true;
  $('flow-content').inert = true;
  document.querySelector('.main-grid').inert = true;
  sessionStorage.setItem('codot_project', id);
  expandedDone = false;
  closeModal('modal-task-detail');
  await refreshQuietly();
}

let eventSource = null;
let activeTaskId = null;
let activeRevision = null;
let detailRequest = null;

const $ = (id) => document.getElementById(id);
setupStudio({$,api,esc,getState:()=>state});

const updateFlow=setupFlow({$,api,esc,labels:STATUS_LABELS,selectProject,refresh:refreshQuietly,toast});
function bootstrapToken() {
  const hash = window.location.hash || '';
  const m = /(?:^#|&)token=([^&]+)/.exec(hash);
  if (m) {
    const t = decodeURIComponent(m[1]);
    sessionStorage.setItem('codot_token', t);
    history.replaceState(null, '', window.location.pathname + window.location.search);
    return t;
  }
  return sessionStorage.getItem('codot_token') || '';
}

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatAgo(iso) {
  if (!iso) return '未上报';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (Number.isNaN(diffSec)) return '未上报';
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec}s前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m前`;
  return `${Math.floor(diffSec / 3600)}h前`;
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2600);
}

async function api(method, path, body, signal) {
  const res = await fetch(path, {
    method, signal,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  signal?.throwIfAborted();
  if (res.status === 401) {
    eventSource?.close();
    clearTimeout(reconnectTimer);
    $('sse-dot').classList.remove('live');
    $('connection-label').textContent = '请重新连接';
    showAuthGate('连接凭据已失效。通过托盘或桌面快捷方式重新打开即可。');
    throw new Error('UNAUTHORIZED');
  }
  if (res.ok) {
    try { return await res.json(); }
    catch (err) {
      if (err instanceof SyntaxError) throw new Error('响应数据不完整，请刷新核对。');
      throw err;
    }
  }
  const data = await res.json().catch(() => null);
  throw Object.assign(new Error(data?.message || `HTTP ${res.status}`),{code:data?.error,status:res.status});
}

function showAuthGate(errText = '') {
  if ($('studio').open) $('studio').close();
  if (currentModal) closeModal(currentModal);
  $('app').inert = true;
  $('auth-gate').classList.remove('hidden');
  if (errText) {
    $('auth-error').textContent = errText;
    $('auth-error').classList.remove('hidden');
  } else {
    $('auth-error').classList.add('hidden');
  }
}

function showSyncWarning(message) {
  $('sync-notice').hidden = !message;
  $('sync-message').textContent = message || '';
  $('sse-dot').title = message || '实时连接正常';
}

function retryConnection() {
  if (reconnectTimer || !$('auth-gate').classList.contains('hidden')) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(15000, delay * 2);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = 0;
    if (!document.hidden) refreshQuietly();
  }, delay);
}

function connectSse() {
  eventSource?.close();
  const stream = eventSource = new EventSource(`/api/events?compact=1&token=${encodeURIComponent(token)}`);
  let resuming = false;
  stream.addEventListener('ready', ev => {
    if (stream !== eventSource) return;
    $('sse-dot').classList.add('live');
    $('connection-label').textContent = '实时连接';
    // Mode, project and heartbeat changes need not advance the message sequence.
    if (resuming || JSON.parse(ev.data).latest_seq !== state?.latest_seq) updates.request();
    else showSyncWarning('');
    resuming = false;
  });
  stream.addEventListener('message', ev => {
    const m = JSON.parse(ev.data).message;
    if (m && !document.hidden && (!projectFilter || m.project_id === projectFilter) && ['WAKE','ACK_TIMEOUT','REVIEW_REQUEST','REVIEW_RELEASE'].includes(m.type)) {
      toast([m.task_id, m.payload.seat || m.to.join(', '), m.payload.summary].join(' · '));
    }
    updates.request();
  });
  for (const name of ['agent','mode','reviewers','charter','workspace','deliveries']) stream.addEventListener(name, updates.request);
  stream.addEventListener('usage', ev => {
    if (document.hidden || !state) return;
    const usage = JSON.parse(ev.data).codex_usage;
    if (!usage) return;
    state.codex_usage = usage;
    if (!state.flow) renderCodexUsageBar();
    else updateFlow.usage(usage);
    if (!$('modal-usage').classList.contains('hidden')) renderUsageModal();
  });
  stream.onerror = () => {
    if (stream !== eventSource) return;
    resuming = true;
    $('sse-dot').classList.remove('live');
    $('connection-label').textContent = '正在重连';
    showSyncWarning('正在重连，暂时显示上次同步的内容。');
    if (stream.readyState === EventSource.CLOSED) retryConnection();
  };
}

async function refreshQuietly(cursors) {
  try {
    const last = state;
    if (!await fetchDashboard(Array.isArray(cursors) ? cursors : undefined)) return;
    $('auth-gate').classList.add('hidden');
    $('app').inert = !!currentModal;
    render();
    if (activeTaskId && state.latest_seq !== last?.latest_seq) renderTaskDetail(activeTaskId);
    if (!eventSource || eventSource.readyState === EventSource.CLOSED) connectSse();
    else if (eventSource.readyState === EventSource.OPEN) showSyncWarning('');
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    reconnectDelay = 1000;
  } catch (err) {
    if (err.message === 'UNAUTHORIZED') return;
    showSyncWarning('暂时无法同步看板。请检查 CoDot 托盘中的本机服务。');
    if (!$('auth-gate').classList.contains('hidden')) showAuthGate('连接失败，请检查本机服务后重试。');
    else retryConnection();
  }
}

$('sync-retry').onclick = () => {
  if (eventSource?.readyState === EventSource.CONNECTING) eventSource.close();
  refreshQuietly();
};

// Leave space for the task lanes on short displays. A manual choice lasts
// across project changes and incoming updates.
function showRoster(open) {
  $('roster-grid').hidden=!open;
  $('roster-toggle').textContent=open?'收起全局席位':'展开全局席位';
  $('roster-toggle').setAttribute('aria-expanded',String(open));
}
$('roster-toggle').onclick=()=>showRoster($('roster-grid').hidden);
if (globalThis.matchMedia?.('(max-height: 900px), (max-width: 1080px)')?.matches) showRoster(false);

let expandedDone=false;
const historyStorageKey='codot.hiddenDone.v1';
let hiddenDone=new Set();
try {hiddenDone=new Set(JSON.parse(localStorage.getItem(historyStorageKey)||'[]'));} catch {}
const doneKey=t=>JSON.stringify([t.project_id,t.task_id,t.revision,t.updated_at]);
function historyView(tasks,hidden,expanded) {
  const done=tasks.filter(t=>t.status==='DONE'&&!hidden.has(doneKey(t)))
    .sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
  return {done,shown:expanded?done:done.slice(0,5),older:Math.max(0,done.length-5)};
}
function saveHistory() {
  try {localStorage.setItem(historyStorageKey,JSON.stringify([...hiddenDone]));}
  catch {toast('当前浏览器无法保存，清除只在本页生效');}
  expandedDone=false;
  render();
}
$('history-toggle').onclick=()=>{expandedDone=!expandedDone;render();};
$('history-clear').onclick=()=>{
  const {done}=historyView(state.tasks,hiddenDone,true);
  if(done.length && confirm('隐藏当前页的 '+done.length+' 条已完成任务（含折叠项）？可恢复，保留审计记录。')){
    done.forEach(t=>hiddenDone.add(doneKey(t)));saveHistory();
  }
};
$('history-restore').onclick=()=>{state.tasks.forEach(t=>hiddenDone.delete(doneKey(t)));saveHistory();};
$('history-next').onclick=async()=>{
  if(!state.history?.next_cursor || paging)return;
  paging=true;
  try{await refreshQuietly([...historyCursors,state.history.next_cursor]);}
  finally{paging=false;}
};
$('history-prev').onclick=async()=>{
  if(historyCursors.length<2 || paging)return;
  paging=true;
  try{await refreshQuietly(historyCursors.slice(0,-1));}
  finally{paging=false;}
};

function render() {
  if (!state) return;

  for (const control of ['project-default','limits-open','btn-connect']) $(control).disabled = false;
  $('flow-content').inert = false;
  document.querySelector('.main-grid').inert = false;
  const enabled = Boolean(state.codot_enabled);
  const toggle = $('codot-toggle');
  toggle.classList.toggle('on', enabled);
  toggle.setAttribute('aria-checked', String(enabled));
  $('paused-banner').classList.toggle('hidden', enabled);

  const projects = state.projects || [];
  const selected = projects.find(p => p.project_id === state.selected_project);
  const view = selected ? [selected] : projects;
  const sum = key => view.reduce((n,p) => n + p[key], 0);
  const options=[['全部项目 · ' + projects.length,''],
    ...projects.map(p=>[p.project_id+(p.project_id===state.project_id?' · 默认':'')+'  ('+p.active+')',p.project_id])];
  const select=$('project-select');
  if(select.options.length!==options.length || options.some(([label,id],i)=>select.options[i].textContent!==label || select.options[i].value!==id))
    select.replaceChildren(...options.map(([label,id])=>new Option(label,id)));
  if(select.value!==(state.selected_project||''))select.value=state.selected_project||'';
  $('project-progress').textContent = `未完成 ${sum('active')}　已完成 ${sum('done')}${sum('queued')?'　排队 '+sum('queued'):''}${sum('blocked')?'　受阻 '+sum('blocked'):''}`;
  $('project-path').textContent = selected?.workspace_root || '';
  $('project-path').title = $('project-path').textContent;
  $('project-context').hidden = !selected;
  $('project-default').hidden = !selected || selected.project_id === state.project_id;
  $('speed').value=state.speed?.mode||'turbo';
  $('limits-open').hidden=!selected;
  $('project-stop').hidden = !selected;
  $('project-stop').disabled = !selected?.active;
  $('workspace-pill').textContent = `默认项目 · ${state.project_id}`;
  $('workspace-pill').title = `修改默认项目目录 · ${state.workspace_root}`;
  renderSettings();
  const stops = state.pending_stops || state.flow?.pending_stops || [];
  const pending = $('stop-banner');
  pending.classList.toggle('hidden', !stops.length);
  pending.innerHTML = stops.length ? `<strong>等待停写确认 · ${stops.length} 席</strong>
    ${stops.map(row => `<div>${esc(row.project_id)} / ${esc(row.task_id)} · r${esc(row.revision)} · ${esc(row.seat)}
      ${esc([...new Set([...(row.allowed_paths||[]),...(row.track_outputs||[]),...(row.resource_locks||[])])].join('、'))}</div>`).join('')}
    请在 Codex 核实对应席位已停写，再用 <code>codot_confirm_stopped</code> 确认。` : '';
  if(state.flow){
    $('conflict-banner').classList.add('hidden');
    return;
  }
  const rp = state.reviewer_pool || { max_reviewers: 3, queued_reviews: 0 };
  $('metrics-summary').textContent = `待审 ${rp.queued_reviews} · 活跃审核席 ${(rp.active_reviewers || []).length}/${rp.max_reviewers} · ${sum('total')} 任务 · Seq ${state.latest_seq}`;
  document.querySelectorAll('#reviewer-seg .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.getAttribute('data-rev-max')) === Number(rp.max_reviewers));
  });

  renderCodexUsageBar();

  // Summary strip KPIs
  const subAgents = state.agents.filter((a) => a.role === 'worker' || a.role === 'reviewer');
  const seats = state.presence || [];
  const totals = seatCounts(seats);
  const onOther = subAgents.filter((a) => a.activity_scope === 'OTHER' || a.status === 'BUSY_OTHER');
  const blockedAgents = state.agents.filter(a => !a.current_task_id && (!state.selected_project || a.activity_project === state.selected_project) && (a.status === 'BLOCKED' || a.activity_scope === 'BLOCKED'));
  const activeTasks = state.tasks.filter((t) => !['DONE', 'CANCELLED'].includes(t.status));
  const awaitingEvidenceCount = state.tasks.filter((t) => t.status === 'BLOCKED' && t.block_kind === 'AWAITING_EVIDENCE').length;
  const errorBlockedCount = state.tasks.filter((t) => t.status === 'BLOCKED' && t.block_kind !== 'AWAITING_EVIDENCE').length;

  let overallText = '空闲待命';
  let overallClass = 'is-ok';
  let overallSub = 'CoDot 已开启，等待 Codex 派工';
  if (!enabled) {
    overallText = '已暂停 (OFF)';
    overallClass = 'is-warn';
    overallSub = '仍可查看状态、终止任务和确认停写';
  } else if (state.conflicts.length > 0 || blockedAgents.length > 0 || errorBlockedCount > 0) {
    overallText = '存在阻塞 / 冲突';
    overallClass = 'is-danger';
    overallSub = `${blockedAgents.length + errorBlockedCount} 个受阻 · ${state.conflicts.length} 冲突${awaitingEvidenceCount ? ` · ${awaitingEvidenceCount} 待证据` : ''}`;
  } else if (activeTasks.length > 0) {
    overallText = activeTasks.every(t=>t.status==='ASSIGNED') ? '等待接单'
      : activeTasks.every(t=>t.status==='QUEUED') ? '等待调度' : '有待处理任务';
    overallClass = awaitingEvidenceCount > 0 ? 'is-warn' : 'is-ok';
    overallSub = `${activeTasks.length} 个活跃任务${awaitingEvidenceCount ? `（含 ${awaitingEvidenceCount} 单待证据）` : '流转中'}`;
  }

  $('summary-strip').innerHTML = `
    <div class="kpi-card ${overallClass}">
      <span class="kpi-label">当前协同状态</span>
      <span class="kpi-value">${esc(overallText)}</span>
      <span class="kpi-sub">${esc(overallSub)}</span>
    </div>
    <div class="kpi-card ${totals.executing ? 'is-ok' : ''}">
      <span class="kpi-label">CoDot 执行中 · 已接单且有进度</span>
      <span class="kpi-value">${totals.executing} / ${subAgents.length}</span>
      <span class="kpi-sub">等待接单 ${totals.waiting} · 已接单 ${totals.accepted} · 首验已认领 ${totals.claimed}</span>
    </div>
    <div class="kpi-card ${onOther.length ? 'is-warn' : ''}">
      <span class="kpi-label">忙于其他工作的席位</span>
      <span class="kpi-value">${onOther.length}</span>
      <span class="kpi-sub">${onOther.length ? esc(onOther.map((a) => a.label).join('、')) : '暂无'}</span>
    </div>
    <div class="kpi-card ${state.conflicts.length || blockedAgents.length ? 'is-danger' : ''}">
      <span class="kpi-label">活跃任务 / 冲突</span>
      <span class="kpi-value">${activeTasks.length} / ${state.conflicts.length}</span>
      <span class="kpi-sub">累计已完成 ${sum('done')} 单</span>
    </div>
  `;

  // Conflicts banner
  const conflictEl = $('conflict-banner');
  if (state.conflicts.length > 0) {
    conflictEl.classList.remove('hidden');
    conflictEl.innerHTML =
      '<strong>写边界冲突：</strong>' +
      state.conflicts
        .map((c) => `${esc(c.task_a)} ↔ ${esc(c.task_b)} (<code>${esc(c.path_a)}</code>)`)
        .join(' · ');
  } else {
    conflictEl.classList.add('hidden');
  }

  const reviewLoadMap = new Map((state.reviewer_pool?.active_reviewers || []).map((r) => [r.id, r.count]));

  const pool=state.pool||{seats:[],jobs:[],queue:[]};
  const {done,shown,older}=historyView(state.tasks,hiddenDone,expandedDone);
  $('pool-summary').textContent=`在线 ${totals.online} · 可接单 ${totals.ready} · 排队 ${pool.queue.length}`;
  const hasPages=Boolean(state.history?.next_cursor || historyCursors.length>1);
  for (const id of ['history-prev','history-next','history-page']) $(id).hidden=!hasPages;
  $('history-prev').disabled=historyCursors.length<2;
  $('history-next').disabled=!state.history?.next_cursor;
  $('history-page').textContent=`历史第 ${historyCursors.length} 页`;
  $('history-toggle').hidden=!older;
  $('history-toggle').textContent=expandedDone?'收起本页':'展开本页另 '+older+' 条';
  $('history-clear').disabled=!done.length;
  $('history-restore').hidden=!state.tasks.some(t=>hiddenDone.has(doneKey(t)));
  // Roster cards with explicit CoDot vs OTHER activity description
  $('roster-grid').innerHTML = state.agents
    .map((a) => {
      const seat=pool.seats.find(x=>x.id===a.id);
      const presence=seats.find(x=>x.id===a.id);
      const reviewLoad = reviewLoadMap.get(a.id) || 0;
      const isOther = a.activity_scope === 'OTHER' || a.status === 'BUSY_OTHER';
      const isBlocked = a.status === 'BLOCKED' || a.activity_scope === 'BLOCKED';
      const isActive = !isOther && !isBlocked && ['RUNNING', 'ASSIGNED', 'REVIEWING', 'ROUTING', 'DISPATCHING'].includes(a.status);
      const cls = ['agent-card'];
      if (isOther) cls.push('is-other');
      else if (isBlocked) cls.push('is-blocked');
      else if (isActive) cls.push('is-active');

      const statusText = a.status === 'STOPPING'
        ? STATUS_LABELS.STOPPING
        : (!enabled && !isOther
          ? '已暂停'
          : (workLabels[presence?.work_state] || STATUS_LABELS[a.status] || a.status));

      let activityText = a.activity_label || '';
      if (presence?.work_state === 'ACKNOWLEDGED') activityText='已接单，等待首次进度';
      if (presence?.work_state === 'REVIEW_PENDING') activityText='等待认领首验，请检查收件箱';
      if (activityText && a.activity_project) activityText = a.activity_project + ' · ' + activityText;
      if (!activityText) {
        if (a.role === 'relay') activityText = '只转发消息，不执行任务或做决定';
        else if (isOther) activityText = '正在处理其他非 CoDot 工作（未填写说明）';
        else if (a.role === 'commander') activityText = enabled ? '等待或审核任务结果' : 'CoDot 已关闭';
        else activityText = '空闲待命';
      } else if (isOther && !activityText.startsWith('其他')) {
        activityText = `其他工作：${activityText}`;
      }

      return `
        <div class="${cls.join(' ')}">
          <div class="agent-top">
            <span class="agent-name">${esc(seat?a.slot+' 号 · 动态席':a.label)}</span>
            <span class="agent-slot">${esc(a.slot)}</span>
          </div>
          <div class="agent-mid">
            <span class="agent-status">
              <span class="dot ${esc(isOther ? 'BUSY_OTHER' : a.status)}"></span>
              <span>${esc(statusText)}</span>
            </span>
            <span class="agent-seen">${presence ? (presence.connected?'在线':'未确认在线') : esc(formatAgo(a.last_seen))}</span>
          </div>
          <div class="agent-activity">${esc(activityText)}</div>
          ${seat?`<div class="small muted pool-tags">D≤${seat.max_difficulty} · ${esc(seat.tags.join(' / '))}</div>`:''}
          <div class="agent-meta-row">
            ${a.current_task_id ? `<span class="badge badge-RUNNING">${esc(a.current_task_id)}</span>` : ''}
            ${reviewLoad > 0 ? `<span class="badge badge-PENDING_REVIEW">待审 ${reviewLoad}</span>` : ''}
            ${isOther ? '<span class="badge badge-PENDING_REVIEW">非 CoDot 工作</span>' : ''}
            ${a.activity_project && isOther ? `<span class="badge">${esc(a.activity_project)}</span>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  // Conflict task set
  const conflictTasks = new Set();
  for (const c of state.conflicts) {
    conflictTasks.add(c.task_a);
    conflictTasks.add(c.task_b);
  }

  // Kanban (read-only view)
  $('kanban-board').innerHTML = LANES.map((lane) => {
    const items = state.tasks.filter(t=>t.status!=='DONE' && lane.statuses.includes(t.status));
    if(lane.key==='closed')items.push(...shown);
    return `
      <div class="lane">
        <div class="lane-head">
          <span>${esc(lane.title)}</span>
          <span class="lane-count">${items.length}</span>
        </div>
        <div class="lane-body">
          ${items.length === 0 ? '<div class="muted small" style="text-align:center;padding:12px 0">暂无任务</div>' : ''}
          ${items
            .map((t) => {
              const job=pool.jobs.find(j=>j.task_id===t.task_id);
              const hasConflict = conflictTasks.has(t.task_id);
              const firstPath = t.allowed_paths?.[0] || '';
              const isAwaitingEv = t.status === 'BLOCKED' && t.block_kind === 'AWAITING_EVIDENCE';
              const statusBadgeClass = isAwaitingEv ? 'AWAITING_EVIDENCE' : t.status;
              const statusBadgeLabel = isAwaitingEv ? '待证据' : t.status==='RUNNING'
                ? taskStage(t.task_id,seats) : (STATUS_LABELS[t.status] || t.status);
              return `
                <article role="button" tabindex="0" class="task-card ${hasConflict ? 'conflict' : ''}" data-task-id="${esc(t.task_id)}" data-revision="${esc(t.revision)}">
                  <div class="task-meta">
                    <span class="task-id">${esc(t.project_id)} · ${esc(t.task_id)} · r${t.revision}</span>
                    <span class="badge badge-${esc(statusBadgeClass)}">${esc(statusBadgeLabel)}</span>
                  </div>
                  <div class="task-title">${esc(t.title)}</div>
                  ${t.hint || job?.reason ? `<div class="small muted pool-tags">${esc(t.hint||job.reason)}</div>`:''}
                  <div class="task-tags">
                    ${t.assignees.map((id) => `<span class="badge">${esc(id)}</span>`).join('')}
                    ${(job?.resource_locks || []).map((l) => `<span class="badge badge-LOCK">锁:${esc(l)}</span>`).join('')}
                    ${hasConflict ? '<span class="badge badge-CONFLICT">路径冲突</span>' : ''}
                    ${t.last_review_verdict ? `<span class="badge badge-${esc(t.last_review_verdict)}">审:${esc(t.last_review_verdict)}</span>` : ''}
                    ${firstPath ? `<span class="badge" title="${esc(t.allowed_paths.join(', '))}">${esc(firstPath)}</span>` : ''}
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  }).join('');

  // Feed
  const filterType = $('feed-filter-type').value;
  const msgs = [...state.messages]
    .reverse()
    .filter((m) => !filterType || m.type === filterType);

  $('feed-list').innerHTML = msgs.length === 0
    ? '<div class="muted small" style="text-align:center;padding:18px 0">暂无中转消息</div>'
    : msgs
        .map((m) => {
          const p = m.payload || {};
          const summary = m.summary || p.title || p.evidence || p.notes || p.reason || p.risks || p.objective || '';
          const timeStr = fmtLocalTime(m.timestamp);
          return `
            <div role="button" tabindex="0" class="feed-item" data-task-id="${esc(m.task_id)}" data-revision="${esc(m.revision)}">
              <div class="feed-head">
                <div>
                  <span class="badge badge-${esc(m.type)}">${esc(m.type)}</span>
                  <span class="task-id">${esc(m.task_id)}</span>
                </div>
                <span class="feed-time">${esc(timeStr)}</span>
              </div>
              <div class="feed-route">${esc(m.from)} → ${esc(m.to.join(','))} · r${m.revision}</div>
              ${summary ? `<div class="feed-text">${esc(String(summary).slice(0, 120))}</div>` : ''}
            </div>
          `;
        })
        .join('');

}

function renderSettings(){
  $('mcp-snippet').textContent = JSON.stringify(state.mcp_config || {}, null, 2);
  $('spool-dir-text').textContent = state.spool_dir || '';

  const ms = state.mcp_status || {};
  $('mcp-status-hint').textContent = ms.configured
    ? `已检测到 [mcp_servers.codot]（${ms.config_path}）`
    : `尚未写入 ${ms.config_path || '~/.codex/config.toml'}，点击上方按钮自动备份并配置。`;

  // Charter & version pill
  const ch = state.charter || {};
  $('btn-update').textContent = `v${ch.app_version || '0.1.0'} · ${ch.injected ? '宪章已注入' : '待注入'}`;
  $('charter-status-box').innerHTML = `
    <div><span class="muted">软件版本：</span><code>v${esc(ch.app_version || '0.1.0')}</code></div>
    <div><span class="muted">宪章版本：</span><code>v${esc(ch.charter_version || '0.1.0')}</code> · <span class="muted">SHA-256：</span><code>${esc(ch.sha256_short || '-')}</code></div>
    <div><span class="muted">托管路径：</span><code>${esc(ch.managed_path || '-')}</code></div>
    <div><span class="muted">注入时间：</span><span>${esc(ch.injected_at ? fmtLocalDateTime(ch.injected_at) : '未记录')}</span></div>
  `;
  const am = state.agents_md_status || {};
  if (am.has_personal_charter && !am.has_codot_block) {
    $('agents-md-hint').textContent = `检测到 ${ch.agents_md_path} 已有个人宪章引用，默认不自动改写；点击上方按钮仅会追加带标记的指针块并自动备份。`;
  } else if (am.has_codot_block) {
    $('agents-md-hint').textContent = `已在 ${ch.agents_md_path} 同步受管指针块，后续更新会自动刷新该区块。`;
  } else {
    $('agents-md-hint').textContent = `点击同步会在 ${ch.agents_md_path} 追加独立标记区块，绝不修改原有内容。`;
  }
  if (!$('update-repo-input').value && state.github_repo) {
    $('update-repo-input').value = state.github_repo;
  }
}

function fmtLocalTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function fmtLocalDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).replace('T', ' ').slice(0, 19);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day} ${fmtLocalTime(iso)}`;
}

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function fmtReset(unixSec) {
  if (!unixSec) return '';
  const diff = Math.max(0, Number(unixSec) - Math.floor(Date.now() / 1000));
  if (diff <= 0) return '已重置';
  const d = Math.floor(diff / 86400);
  const h = Math.floor((diff % 86400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  if (d > 0) return `${d}d${h}h后重置`;
  if (h > 0) return `${h}h${m}m后重置`;
  return `${m}m后重置`;
}

function meterClass(pct) {
  if (pct >= 90) return 'meter danger';
  if (pct >= 70) return 'meter warn';
  return 'meter';
}

function renderCodexUsageBar() {
  const bar = $('codex-usage-bar');
  const u = state?.codex_usage;
  if (!u || !u.available) {
    bar.innerHTML = `<div class="muted small" style="grid-column:1/-1">未检测到本机 Codex 会话日志（<code>~/.codex/sessions</code>）</div>`;
    return;
  }

  const windows=quotaWindows(u);
  const windowCard=w=>{
    if (!w) return '';
    const sub=Number.isFinite(w.sample) ? '采样 '+fmtLocalDateTime(w.sample).slice(5) : '无采样时间';
    const reset=w.reset && w.percent != null ? ' · '+fmtReset(w.reset/1000) : '';
    return `<div class="usage-item">
      <div class="usage-top"><span class="muted">Codex ${esc(w.label)} · 已用</span>
        <span class="usage-val">${esc(w.value)}</span></div>
      ${w.percent == null ? '' : `<div class="${meterClass(w.percent)}"><span style="width:${w.percent}%"></span></div>`}
      <div class="usage-sub" title="${esc(sub+reset)}">${esc(sub+reset)}</div>
    </div>`;
  };
  const today = u.today?.calls > 0 ? fmtTokens(u.today.total_tokens) : '未采样';
  const recent = u.last_7d?.calls > 0 ? fmtTokens(u.last_7d.total_tokens) : '未采样';
  const delta = u.codot_on_delta_tokens;
  bar.innerHTML = `
    <div class="usage-item">
      <div class="usage-top">
        <span class="muted">Codex 全局 · 今日 tokens</span>
        <span class="usage-val">${esc(today)}</span>
      </div>
      <div class="usage-sub">本机会话日志 · 近 7 天 ${esc(recent)}</div>
    </div>
    <div class="usage-item">
      <div class="usage-top">
        <span class="muted">开启期间全局增量</span>
        <span class="usage-val">${Number.isFinite(delta) ? `+${esc(fmtTokens(delta))}` : '—'}</span>
      </div>
      <div class="usage-sub">${u.codot_on_since ? '含其他 Codex 会话，仅供参考' : 'CoDot 关闭中'}</div>
    </div>
    ${windows.map(windowCard).join('') || '<div class="usage-item muted small">Codex 配额未采样</div>'}
    <div class="btn-row">
      <button type="button" class="btn btn-sm" id="btn-open-usage">明细</button>
      <button type="button" class="btn btn-sm" id="btn-refresh-usage">刷新</button>
    </div>
  `;

  $('btn-open-usage').onclick = () => {
    renderUsageModal();
    openModal('modal-usage');
  };
  $('btn-refresh-usage').onclick = () => refreshCodexUsage();
}

function renderUsageModal() {
  const u = state?.codex_usage;
  const body = $('usage-modal-body');
  if (!u || !u.available) {
    body.innerHTML = '<div class="muted">未检测到本机 Codex 会话日志。</div>';
    return;
  }
  const maxDay = Math.max(1, ...(u.by_day || []).map((d) => d.total_tokens || 0));
  body.innerHTML = `
    <div class="sub-block">统计包含本机其他项目和会话。无法据此判断单项任务的用量、节省量或 Dot 余额。
      ${u.codot_on_since ? `<div class="muted small">本次开启于 ${esc(fmtLocalDateTime(u.codot_on_since))}</div>` : ''}
    </div>
    <div class="sub-block">
      <h4>近 7 天 Codex Token 趋势</h4>
      <div class="day-bars">
        ${(u.by_day || []).map((d) => {
          const pct = d.calls ? Math.round(d.total_tokens / maxDay * 100) : 0;
          return `
            <div class="day-col" title="${esc(d.day)} · ${d.calls ? esc(d.total_tokens.toLocaleString()) : '未采样'}">
              <span class="day-lbl">${d.calls ? esc(fmtTokens(d.total_tokens)) : '—'}</span>
              <div class="day-bar" style="height:${pct}%"></div>
              <span class="day-lbl">${esc(d.day.slice(5))}</span>
            </div>
          `;
        }).join('')}
      </div>
    </div>
    <div class="sub-block">
      <h4>按模型汇总（可识别模型的本机会话记录）</h4>
      <table class="usage-table">
        <thead><tr><th>模型</th><th>调用</th><th>Input</th><th>Cached</th><th>Output</th><th>Reasoning</th><th>Total</th></tr></thead>
        <tbody>
          ${(u.by_model || []).map((m) => `
            <tr>
              <td>${esc(m.model)}</td>
              <td>${esc(m.calls)}</td>
              <td>${esc(fmtTokens(m.input_tokens))}</td>
              <td>${esc(fmtTokens(m.cached_input_tokens))}</td>
              <td>${esc(fmtTokens(m.output_tokens))}</td>
              <td>${esc(fmtTokens(m.reasoning_output_tokens))}</td>
              <td><strong>${esc(fmtTokens(m.total_tokens))}</strong></td>
            </tr>
          `).join('') || '<tr><td colspan="7" class="muted" style="text-align:center">暂无数据</td></tr>'}
        </tbody>
      </table>
    </div>
    <div class="muted small">数据来源（只读）：<code>${esc(u.sessions_dir)}</code> · 已扫描 ${esc(u.file_count)} 个会话文件 · 上次扫描 ${esc(fmtLocalTime(u.scanned_at))}${u.rate_limits_updated_at ? ` · 配额采样 ${esc(fmtLocalDateTime(u.rate_limits_updated_at))}` : ''}</div>
  `;
}

async function refreshCodexUsage() {
  try {
    const usage = await api('GET', '/api/codex-usage?refresh=1');
    if (state) state.codex_usage = usage;
    renderCodexUsageBar();
    if (!$('modal-usage').classList.contains('hidden')) renderUsageModal();
    toast('已刷新 Codex 本机日志');
  } catch (err) {
    toast(`刷新失败：${err.message}`);
  }
}

$('btn-refresh-usage-modal').onclick = () => refreshCodexUsage();

let currentModal = null, returnFocus = null;
function openModal(id) {
  if (currentModal === id) return;
  returnFocus = document.activeElement;
  currentModal = id;
  $('app').inert = true;
  $(id).classList.remove('hidden');
  $(id).querySelector('.icon-btn')?.focus();
}

function closeModal(id) {
  if (currentModal !== id) return;
  if (id === 'modal-task-detail') {
    detailRequest?.abort();
    activeTaskId = null;
  }
  currentModal = null;
  $(id).classList.add('hidden');
  $('app').inert = false;
  if (returnFocus?.isConnected && returnFocus.offsetWidth) returnFocus.focus({preventScroll:true});
  else if (toolsToggle.offsetWidth) toolsToggle.focus();
  returnFocus = null;
}

function openTaskDetail(taskId,revision=null) {
  activeTaskId = taskId;
  activeRevision = revision;
  $('detail-title').textContent = taskId;
  $('detail-body').textContent = '正在加载…';
  $('detail-actions').replaceChildren();
  renderTaskDetail(taskId);
  openModal('modal-task-detail');
}

async function renderTaskDetail(taskId) {
  // Reopening the same revision can race an older read, even before SSE
  // announces the change. Only the latest request owns the action buttons.
  detailRequest?.abort();
  const request = detailRequest = new AbortController();
  const project=state?.selected_project;
  const seq=state?.latest_seq;
  const revision=activeRevision;
  const current=()=>!request.signal.aborted && activeTaskId===taskId && activeRevision===revision &&
    project===state?.selected_project && seq===state?.latest_seq;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15000)]);
    const detail=await api('POST','/api/detail',{task_id:taskId,revision:revision ?? undefined,...(project ? {project_id:project} : {})},signal);
    if(!current())return;
    const task=detail?.task;
    if (!task || task.task_id!==taskId || (project && task.project_id!==project) ||
        !Number.isSafeInteger(task.revision) || task.revision<1 || (revision!=null && task.revision!==revision) ||
        !task.status || !Array.isArray(task.assignees) || !Array.isArray(task.allowed_paths)) {
      throw new Error('任务详情不完整或与请求不符');
    }
    paintTaskDetail(detail);
    activeRevision=task.revision;
  } catch(err) {
    if(current()){
      const stale=err.code==='STALE_REVISION' || (revision && err.status===409);
      $('detail-body').textContent=stale ? '任务修订已变化。请核对最新修订后再操作。' : '暂时无法读取任务详情 · '+err.message;
      $('detail-actions').innerHTML='<button id="detail-retry" class="btn">'+(stale?'查看最新修订':'重新加载')+'</button>';
      $('detail-retry').onclick=()=>openTaskDetail(taskId,stale ? null : revision);
    }
  }
}

function paintTaskDetail(detail) {
  const t = detail.task;
  const taskId = t.task_id;
  $('detail-title').textContent = `${t.task_id} · r${t.revision} — ${t.title}`;

  const taskMsgs = (detail?.recent||state?.messages || []).filter((m) => m.task_id === taskId);
  $('detail-body').innerHTML = `
    <div class="task-tags">
      <span class="badge badge-${esc(t.status)}">${esc(STATUS_LABELS[t.status] || t.status)}</span>
      <span class="badge">执行: ${esc(t.assignees.join(', ') || '-')}</span>
      <span class="badge">首验: ${esc(t.reviewer_id)}</span>
      ${t.author_id ? `<span class="badge">提交者: ${esc(t.author_id)}</span>` : ''}
    </div>
    <div class="sub-block">
      <h4>任务目标</h4>
      <div>${esc(t.objective || '—')}</div>
    </div>
    <div class="sub-block">
      <h4>允许修改的路径</h4>
      <div>${t.allowed_paths.length ? t.allowed_paths.map((p) => `<code>${esc(p)}</code>`).join(' ') : '<span class="muted">未限定</span>'}</div>
    </div>
    ${verificationHTML(detail,esc,fmtLocalDateTime)}
    <div class="sub-block">
      <h4>最近消息与本次验收记录（${taskMsgs.length}）</h4>
      <div class="kv-box">
        ${taskMsgs.map((m) => `<div><span class="badge badge-${esc(m.type)}">${esc(m.type)}</span> <code>${esc(m.from)} → ${esc(m.to.join(','))}</code> <span class="muted small">r${m.revision} · ${esc(fmtLocalDateTime(m.timestamp))}</span></div>`).join('')}
      </div>
    </div>
  `;

  const actions = [];
  if (!['DONE', 'CANCELLED'].includes(t.status)) {
    actions.push(`<button class="btn btn-danger" data-act="cancel">终止任务 CANCEL</button>`);
  }
  actions.push(`<button class="btn" data-close="modal-task-detail">关闭</button>`);
  $('detail-actions').innerHTML = actions.join('');

  $('detail-actions').querySelectorAll('[data-act="cancel"]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api('POST', `/api/tasks/${encodeURIComponent(t.task_id)}/cancel`, {
          revision: t.revision, reason: 'Terminated from CoDot Dashboard.',
        });
        toast(`已终止任务：${t.task_id}`);
        await refreshQuietly();
      } catch (err) {
        toast(`终止失败：${err.message}`);
        await refreshQuietly();
      }
    };
  });
}

// Event bindings
const toolsToggle = $('tools-toggle');
function showTools(open) {
  toolsToggle.setAttribute('aria-expanded',String(open));
  $('tools').classList.toggle('expanded',open);
}
toolsToggle.onclick = () => showTools(toolsToggle.getAttribute('aria-expanded') !== 'true');
$('tools').onclick = event => {
  if (event.target.closest('button:not(#codot-toggle)')) showTools(false);
};
document.addEventListener('keydown',event => {
  if (['Enter',' '].includes(event.key) && event.target.matches('[role="button"][data-task-id]')) {
    event.preventDefault();
    event.target.click();
  }
  if (event.key === 'Escape') {
    if (currentModal) closeModal(currentModal);
    else showTools(false);
  }
});

$('auth-submit-btn').onclick = async () => {
  token = $('auth-token-input').value.trim();
  sessionStorage.setItem('codot_token', token);
  await refreshQuietly();
};

$('codot-toggle').onclick = async () => {
  if (!state) return;
  try {
    const next = !state.codot_enabled;
    await api('POST', '/api/mode', { enabled: next, source: 'ui' });
    toast(`CoDot 模式已${next ? '开启 (ON)' : '关闭 (OFF)'}`);
    await refreshQuietly();
  } catch (err) {
    toast(`切换失败：${err.message}`);
  }
};

$('btn-update').onclick = () => openModal('modal-update');
function editProject(project) {
  $('ws-project-input').value = project?.project_id || '';
  $('ws-root-input').value = project?.workspace_root || '';
  openModal('modal-connect');
  $('ws-project-input').focus();
}
$('btn-connect').onclick = () => editProject(state.projects.find(p=>p.project_id===state.selected_project) || state);
$('workspace-pill').onclick = () => editProject(state);
async function updateSpeed(settings) {
  try {
    await api('POST','/api/speed',settings);
    $('limits-dialog').close();
  } catch (e) { toast(e.message); }
  await refreshQuietly();
}
$('speed').onchange=e=>updateSpeed({mode:e.target.value});
$('limits-open').onclick=()=>{
  const id=state.selected_project;
  $('limits-title').textContent=id+' · 配额与在线要求';
  $('limits-form').dataset.project=id;
  const limits={priority:0,min:0,max:6,...state.speed.projects[id]};
  const project=state.projects.find(p=>p.project_id===id);
  for (const key of ['priority','min','max']) $('limits-'+key).value=limits[key];
  for (const key of ['require_online','require_review_online'])
    $('limits-'+key).checked=Boolean(project?.[key]??limits[key]);
  $('limits-dialog').showModal();
};
$('limits-close').onclick=()=>$('limits-dialog').close();
$('limits-form').onsubmit=e=>{
  e.preventDefault();
  updateSpeed({project_id:e.target.dataset.project,priority:+$('limits-priority').value,
    require_online:$('limits-require_online').checked,require_review_online:$('limits-require_review_online').checked,
    min:+$('limits-min').value,max:+$('limits-max').value});
};
$('project-add').onclick = () => editProject(null);
$('project-select').onchange = e => selectProject(e.target.value);
$('project-default').onclick = async () => {
  try {
    await api('POST','/api/workspace',{project_id:state.selected_project, make_default:true});
    await refreshQuietly();
  } catch (err) { toast(err.message); }
};
$('project-stop').onclick = async () => {
  const id = state.selected_project;
  if (!id || !confirm('终止项目「' + id + '」所有未完成任务？其他项目继续运行。')) return;
  try {
    const res = await api('POST','/api/stop-project',{project_id:id});
    toast('已终止 ' + res.cancelled.length + ' 项任务');
    await refreshQuietly();
  } catch (err) { toast(err.message); }
};

$('btn-reinject-charter').onclick = async () => {
  try {
    const res = await api('POST', '/api/charter/inject', { reason: 'ui-manual' });
    toast(`已重新注入宪章 v${res.status.charter_version} (${res.status.sha256_short})`);
    await refreshQuietly();
  } catch (err) {
    toast(`注入失败：${err.message}`);
  }
};

$('btn-sync-agents').onclick = async () => {
  try {
    const res = await api('POST', '/api/charter/sync-agents', {});
    toast(`已安全同步指针到 ${res.target_path}（原内容已保留）`);
    await refreshQuietly();
  } catch (err) {
    toast(`同步失败：${err.message}`);
  }
};

$('form-update-repo').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const res = await api('POST', '/api/update/repo', { repo: $('update-repo-input').value.trim() });
    toast(res.github_repo ? `已保存仓库：${res.github_repo}` : '已清空仓库配置');
    await refreshQuietly();
  } catch (err) {
    toast(`保存失败：${err.message}`);
  }
};

$('btn-check-update').onclick = async () => {
  const box = $('update-result-box');
  const applyBtn = $('btn-apply-update');
  box.innerHTML = '<div class="muted">正在检查 GitHub Release...</div>';
  applyBtn.classList.add('hidden');
  try {
    const repo = $('update-repo-input').value.trim();
    if (repo) {
      await api('POST', '/api/update/repo', { repo });
    }
    const res = await api('POST', '/api/update/check', { repo });
    if (!res.configured || !res.latest_version) {
      box.innerHTML = `<div class="muted">${esc(res.message || '未找到可用 Release。')}</div>`;
      return;
    }
    if (res.update_available) {
      $('btn-update').classList.add('has-update');
      applyBtn.classList.remove('hidden');
      box.innerHTML = `
        <div><strong>发现新版本：v${esc(res.latest_version)}</strong>（当前 v${esc(res.current_version)}）</div>
        ${res.release_notes ? `<pre class="code-box">${esc(res.release_notes)}</pre>` : ''}
      `;
    } else {
      $('btn-update').classList.remove('has-update');
      box.innerHTML = `<div>当前已是最新版 <code>v${esc(res.current_version)}</code>（最新 Release: <code>v${esc(res.latest_version)}</code>）。</div>`;
    }
  } catch (err) {
    box.innerHTML = `<div class="error-text">检查失败：${esc(err.message)}</div>`;
  }
};

$('btn-apply-update').onclick = async () => {
  const btn = $('btn-apply-update');
  btn.disabled = true;
  btn.textContent = '正在下载并校验更新...';
  try {
    const res = await api('POST', '/api/update/apply', {});
    toast(res.message || '更新完成');
    $('update-result-box').innerHTML = `
      <div><strong>${esc(res.message)}</strong></div>
      <div class="muted small">SHA-256 校验：${res.checksum_verified ? '通过' : '未提供校验文件'} · 新宪章版本：v${esc(res.charter?.charter_version || '')}</div>
    `;
    btn.classList.add('hidden');
    await refreshQuietly();
  } catch (err) {
    toast(`更新失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '一键更新软件与宪章';
  }
};

$('btn-selftest').onclick = async () => {
  try {
    const res = await api('POST', '/api/selftest', {});
    toast(`回环自检完成：${res.task_id}（去重=${res.dedup_verified ? '通过' : '失败'}，状态=${res.final_status}）`);
    await refreshQuietly();
  } catch (err) {
    toast(`自检失败：${err.message}`);
  }
};

$('btn-stop-all').onclick = async () => {
  try {
    const res = await api('POST', '/api/stop-all', { reason: 'Emergency stop from dashboard' });
    const pending = res.pending_stops.length;
    const summary = res.cancelled.length ? '已提交 ' + res.cancelled.length + ' 项停工请求'
      : pending ? '没有新增停工请求' : '当前没有进行中的任务';
    toast(pending ? summary + '，全局还有 ' + pending + ' 条待确认' : summary);
    await refreshQuietly();
  } catch (err) {
    toast(`终止失败：${err.message}`);
  }
};

$('btn-export').onclick = async () => {
  try {
    const res = await fetch('/api/export' + projectQuery(), { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw Error('HTTP '+res.status);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'codot-events.jsonl';
    a.click();
    URL.revokeObjectURL(url);
    toast('已开始下载 codot-events.jsonl');
  } catch (err) {
    toast(`导出失败：${err.message}`);
  }
};

$('btn-install-mcp').onclick = async () => {
  try {
    const res = await api('POST', '/api/mcp/install', {});
    toast(res.message || 'MCP 配置已更新');
    await refreshQuietly();
  } catch (err) {
    toast(`自动配置失败：${err.message}`);
  }
};

$('btn-copy-mcp').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('mcp-snippet').textContent);
    toast('已复制 MCP 配置 JSON');
  } catch {
    toast('复制失败，请手动全选复制');
  }
};

$('form-workspace').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const saved = await api('POST', '/api/workspace', {
      make_default:false,
      project_id: $('ws-project-input').value.trim(),
      workspace_root: $('ws-root-input').value.trim(),
    });
    closeModal('modal-connect');
    toast('已保存项目');
    await selectProject(saved.project_id);
  } catch (err) {
    toast(`保存失败：${err.message}`);
  }
};

$('feed-filter-type').onchange = () => render();

document.querySelectorAll('#reviewer-seg .seg-btn').forEach((btn) => {
  btn.onclick = async () => {
    const val = Number(btn.getAttribute('data-rev-max'));
    try {
      const res = await api('POST', '/api/reviewers/config', { max_reviewers: val, source: 'ui' });
      const moved = res.rebalance?.moves?.length || 0;
      toast(`审核员上限已设为 ${val} 人${moved ? `，已重新分配 ${moved} 项首验任务` : ''}`);
      await refreshQuietly();
    } catch (err) {
      toast(`调整失败：${err.message}`);
    }
  };
});

$('btn-rebalance-reviewers').onclick = async () => {
  try {
    const res = await api('POST', '/api/reviewers/rebalance', { source: 'ui' });
    toast(res.moves?.length ? `已重新分配 ${res.moves.length} 项首验任务` : '暂无需要调整的首验任务');
    await refreshQuietly();
  } catch (err) {
    toast(`重新分配失败：${err.message}`);
  }
};

document.addEventListener('click', (e) => {
  const closeId = e.target.closest?.('[data-close]')?.getAttribute('data-close');
  if (closeId) {
    closeModal(closeId);
    return;
  }
  const taskCard = e.target.closest?.('[data-task-id]');
  if (taskCard) {
    openTaskDetail(taskCard.getAttribute('data-task-id'),Number(taskCard.getAttribute('data-revision')) || null);
  }
});

// The service emits presence transitions, including heartbeat expiry.
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&token&&$('auth-gate').classList.contains('hidden'))refreshQuietly();
});

(async function boot() {
  if (!token) {
    showAuthGate('');
    return;
  }
  await refreshQuietly();
})();
