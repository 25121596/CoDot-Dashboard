// Shared labels for both dashboard views. A quota is only as current as its
// last sampled reset window. Avoid fabricating daily or weekly defaults.
const duration = n => !Number.isSafeInteger(n) || n <= 0 ? '时长未知'
  : n % 1440 === 0 ? n/1440+' 天' : n % 60 === 0 ? n/60+' 小时' : n+' 分钟';

export function quotaWindows(usage, now=Date.now()) {
  const sample = Date.parse(usage?.rate_limits_updated_at);
  return ['primary','secondary'].map(key => {
    const w = usage?.rate_limits?.[key];
    if (!w) return null;
    const reset = w.resets_at > 0 ? w.resets_at * 1000 : null;
    const expired = Boolean(w.expired || (reset != null ? now >= reset :
      w.window_minutes && sample + w.window_minutes * 60000 <= now));
    const valid = Number.isFinite(sample) && Number.isFinite(w.used_percent)
      && w.used_percent >= 0 && w.used_percent <= 100;
    const percent = valid && !expired ? Math.round(w.used_percent) : null;
    return {
      key, label:duration(w.window_minutes), sample, reset, percent,
      value:expired ? '已过期' : percent == null ? '未采样' : percent+'%',
    };
  }).filter(Boolean);
}

export function todayTokens(usage) {
  const t = usage?.today;
  return usage?.available && t?.calls > 0 && Number.isFinite(t.total_tokens)
    ? t.total_tokens.toLocaleString('zh-CN') : '未采样';
}

export const workLabels = {
  RECOVERING:'等待接单', ACK_TIMEOUT:'接单超时', NO_ACK:'缺接单回执',
  ACKNOWLEDGED:'已接单', EXECUTING:'执行中', WAITING_TEAM:'已交付，等待同组',
  REVIEW_PENDING:'等待认领', CLAIMED:'首验已认领',
};

export function seatCounts(seats) {
  const count = (...states) => seats.filter(a => states.includes(a.work_state)).length;
  return {
    online:seats.filter(a => a.connected).length,
    ready:seats.filter(a => a.connected && a.state === 'READY').length,
    waiting:count('RECOVERING','ACK_TIMEOUT','NO_ACK'),
    accepted:count('ACKNOWLEDGED','EXECUTING'), executing:count('EXECUTING'),
    claimed:count('CLAIMED'),
  };
}

// A RUNNING task can have several seats in different stages. Avoid claiming
// active execution on an ACK alone, or inferring an ACK from a heartbeat.
export function taskStage(taskId, seats) {
  const group = seats.filter(a => a.task === taskId);
  for (const state of ['EXECUTING','NO_ACK','ACK_TIMEOUT','ACKNOWLEDGED','RECOVERING','WAITING_TEAM'])
    if (group.some(s => s.work_state === state)) return workLabels[state];
  return '待核实进度';
}

export function taskUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password ||
        /(?:token|api[_-]?key|secret|authorization|signature)=/i.test(url.search+url.hash)) return null;
    return url;
  } catch { return null; }
}

// Only render the current revision's results, even when the abbreviated event
// history contains other revisions or many post-review notifications.
export function verificationHTML({task:t,verification,assignment,recent=[]},esc,formatTime) {
  const packet = verification?.revision === t.revision && (!verification.task_id || verification.task_id === t.task_id)
    && (!verification.project_id || verification.project_id === t.project_id) ? verification : {};
  const messages = recent.filter(m => m.task_id === t.task_id && m.revision === t.revision);
  const result = messages.find(m => m.type === 'RESULT');
  const first = messages.find(m => m.type === 'REVIEW' && m.from !== 'commander');
  const source = result?.payload || {};
  const review = packet.first_review || (first ? {...first.payload,from:first.from} : null);
  const text = value => {
    const s = String(value || '');
    if (!s) return '<span class="muted">未提供</span>';
    const rendered = `<div class="proof-text">${esc(s)}</div>`;
    return s.length > 360 ? `<details><summary>${esc(s.slice(0,90))}…　展开全文</summary>${rendered}</details>` : rendered;
  };
  const list = values => Array.isArray(values) && values.length
    ? `<ul>${values.map(x => `<li>${text(x)}</li>`).join('')}</ul>` : text('');
  const section = (title,html) => `<div class="sub-block"><h4>${title}</h4>${html}</div>`;
  const evidence = packet.evidence ?? source.evidence ?? t.evidence;
  const artifacts = packet.artifacts ?? source.artifacts ?? t.artifacts;
  const risks = packet.risks ?? source.risks ?? (!t.last_review_by ? t.risks : '');
  const missing = packet.missing_evidence ?? (!evidence && !artifacts?.length);
  const reported = packet.results?.length ? packet.results : result || packet.result_sender ? [{
    from:packet.result_sender || result?.from, at:packet.result_at || result?.timestamp,
    model_usage:packet.model_usage ?? source.model_usage, task_url:packet.task_url ?? source.task_url,
  }] : [];
  const reports = reported.map(item => {
    const r = messages.find(m => m.type === 'RESULT' && m.from === item.from)?.payload || {};
    const url = taskUrl(item.task_url ?? r.task_url);
    const model = item.model || r.model || assignment?.model || 'native';
    const executor = item.executor || r.executor;
    const n = item.model_usage?.total_tokens;
    const tokens = Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString('zh-CN')+' tokens' : '未上报';
    const extra = reported.length > 1 ? `<details><summary>本席交付与风险</summary>${text(item.evidence)}
      ${item.artifacts?.length ? list(item.artifacts) : ''}<b>原始风险</b>${text(item.risks)}</details>` : '';
    return `<div class="receipt"><b>${esc(item.from)}</b> · ${esc(executor ? executor+' / '+model : model)}
      ${url ? ` · <a target="_blank" rel="noopener noreferrer" href="${esc(url.href)}">${esc(url.hostname)} 上的任务</a>` : ''}
      <div class="muted">执行席回执 · ${esc(tokens)} · ${esc(formatTime(item.at) || '时间未知')}</div>${extra}</div>`;
  });
  const coverage = reported.filter(r => Number.isSafeInteger(r.model_usage?.total_tokens) && r.model_usage.total_tokens >= 0).length;
  const execution = `<div>${esc(t.project_id)} · ${esc(t.task_id)} · r${esc(t.revision)}　<code>${esc(t.workspace_root)}</code></div>
    ${reports.join('') || `<p>派工模型 ${esc(assignment?.model || 'native')} · 暂无交付回执</p>`}
    ${reported.length ? `<small class="muted">用量上报 ${coverage} / ${reported.length} 份交付 · 本机 Codex 全局日志另计</small>` : ''}`;
  const verdict = review ? `<b>${esc(review.from)} · ${esc(review.verdict)}</b>
    <div>首验问题</div>${review.issues?.length ? list(review.issues) : '未列出问题'}
    ${review.evidence ? text(review.evidence) : ''}
    ${review.notes && review.notes !== review.evidence ? text(review.notes) : ''}` : '尚无独立首验结论';
  const warn = missing ? `<p class="proof-warning">${packet.require_evidence
    ? '缺少必需证据，请补充后再终审。' : '缺少交付证据，请核对后再决定。'}</p>` : '';
  const parents = packet.parents?.map(p => `${p.project || t.project_id} / ${p.id} · r${p.rev}${p.tracked === false ? ' · 仅跟踪修订' : ''}`);
  const final = packet.commander_review;
  const decision = [...new Set([final?.evidence,final?.notes || t.last_review_notes].filter(Boolean))].map(text).join('');
  return section('执行与用量',execution)
    + section('验收条件'+(packet.require_evidence ? ' · 必须有证据' : ''),list(packet.acceptance ?? t.acceptance))
    + (parents?.length ? section('依赖版本',list(parents)) : '')
    + section('交付证据与产物',warn+text(evidence)+(artifacts?.length ? list(artifacts) : ''))
    + section('执行者原始风险',text(risks))
    + section('独立首验',verdict)
    + (t.last_review_by === 'commander' ? section('指挥端决定',esc(t.last_review_verdict)+decision) : '')
    + (t.risks && t.risks !== risks && ['BLOCKED','CANCELLED'].includes(t.status) ? section('当前阻塞或终止原因',text(t.risks)) : '');
}
