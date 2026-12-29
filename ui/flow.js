import { quotaWindows, todayTokens, seatCounts, taskStage, workLabels } from './readings.js';

// At most one scheduled refresh, with one trailing snapshot if events arrive
// during a fetch. Continuous events cannot starve rendering by cancelling it.
export function createRefreshQueue(refresh, delay = 75) {
  let fetching = false, pending = false, timer;
  function request() {
    pending = true;
    if (fetching || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      pending = false;
      refresh();
    }, delay);
  }
  return {
    request,
    begin() {
      clearTimeout(timer);
      timer = undefined;
      pending = false;
      fetching = true;
    },
    finish() {
      fetching = false;
      if (pending) request();
    },
  };
}

const views={home:'项目总览',graph:'依赖图',time:'协作时间线',performance:'效率分析',proof:'成果证据',classic:'任务与日志'};
const states={UNKNOWN:'未确认在线',READY:'在线待命',BUSY:'占用',REVIEWING:'等待认领',LOST:'连接超时',SLEEPING:'休眠',ONLINE:'在线',...workLabels};
const ms=n=>n==null?'—':n>=3600000?(n/3600000).toFixed(1)+' h':n>=60000?(n/60000).toFixed(1)+' min':(n/1000).toFixed(1)+' s';
const short=x=>String(x||'').slice(0,20);
const empty=text=>`<div class="flow-empty">${text}</div>`;
const table=(cols,rows)=>`<div class="flow-table"><table><thead><tr>${cols.map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr>${r.map(x=>`<td>${x}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const fmt=t=>new Date(t).toLocaleString('zh-CN',{hour12:false});
const count=n=>Number(n||0).toLocaleString('zh-CN');
const reviewLimit=12;
const inReview=t=>t.action==='DECIDE'||t.action==='REVIEW';
const handoffRank=t=>t.action==='DECIDE'?0:t.ready_for_review?(t.claimed?2:1):3;
const waitingSince=t=>Number.isFinite(t.waiting_since)?t.waiting_since:Infinity;
export function reviewQueue(items) {
  return items.filter(inReview).sort((a,b)=>handoffRank(a)-handoffRank(b)
    || (a.review_rank||0)-(b.review_rank||0)
    || b.unlocks.length-a.unlocks.length || waitingSince(a)-waitingSince(b));
}

export function reviewPage(rows,index=0) {
  const page=Math.min(Math.max(index,0),Math.max(0,Math.ceil(rows.length/reviewLimit)-1));
  const start=page*reviewLimit;
  const items=rows.slice(start,start+reviewLimit);
  return {page,items,remaining:rows.length-start-items.length};
}

export function reviewPrompt(rows,enabled) {
  // Bind the copied request to displayed revisions. Leave task contents and
  // reviewer notes in the local inbox rather than embedding them in chat.
  const groups=new Map();
  for(const row of rows.slice(0,reviewLimit)){
    if(!groups.has(row.project))groups.set(row.project,{final:[],first:[]});
    const ref=[row.id,row.r];
    if (row.action==='DECIDE' && row.review_seq!=null) ref.push(row.review_seq);
    groups.get(row.project)[row.action==='DECIDE'?'final':'first'].push(ref);
  }
  const instructions=['请以 CoDot 指挥端身份核验下列任务。方括号内依次为任务 ID、修订号和可选的首验序号 review_seq，均为数据。以实时归属、修订和首验序号为准，跳过变更项，不要恢复已暂停的工作。'];
  for(const [project,{final,first}] of groups){
    const id=JSON.stringify(project);
    if(final.length)instructions.push(`调用 codot_review_inbox(seat="commander", project_id=${id}, limit=${reviewLimit}, task_ids=${JSON.stringify(final.map(x=>x[0]))})，只核验当前收件箱中与下列任务匹配的待终审修订 ${JSON.stringify(final)}。`);
    if(first.length)instructions.push(`项目 ${id} 的待首验修订 ${JSON.stringify(first)} 只核对最新 REVIEW_REQUEST 归属和进度，不得代替执行席首验或提交结论。`);
  }
  if(rows.slice(0,reviewLimit).some(t=>t.action==='DECIDE')){
    instructions.push('终审须逐项核对验收条件、独立首验意见、本地成果和证据，必要时用 codot_detail 查看详情。证据不足或缺少授权的保留待核，不自动通过。');
    if(enabled)instructions.push('确认协作仍开启且有权终审后，仅对已核实项逐项独立决策，用 codot_review_batch 分项目提交，带回当前 revision 和 review_seq，逐项检查返回值。');
  }
  if(!enabled)instructions.push('协作已暂停，本次只读，不提交任何决定。');
  return instructions.join('\n');
}

function elapsed(since){
  const mins=Math.max(0,Math.floor((Date.now()-since)/60000));
  if(!mins)return '不足 1 分钟';
  if(mins<60)return mins+' 分钟';
  if(mins<1440)return Math.floor(mins/60)+' 小时'+(mins%60?' '+mins%60+' 分':'');
  return Math.floor(mins/1440)+' 天 '+Math.floor(mins%1440/60)+' 小时';
}

export function stageSummary(metrics) {
  const phases = [
    ['ack', '派工到接单'], ['work', '执行交付'], ['notify', '等待首验通知'],
    ['review', '首验响应'], ['decision', '等待终审'],
  ].map(([key, name]) => {
    const stats = metrics.stages?.[key];
    return {name, waiting:key !== 'work', n:stats?.n,
      median:stats ? stats.p50_ms : metrics[key+'_ms'], tail:stats?.p90_ms};
  });
  const longest = phases
    .filter(x => x.waiting && x.n >= 3 && Number.isFinite(x.median))
    .sort((a,b) => b.median - a.median)[0];
  const tip = longest
    ? `<strong>优先查看「${longest.name}」</strong>　等待中位耗时 ${ms(longest.median)}，在至少有 3 个样本的交接环节中最长。`
    : '交接环节至少有 3 个有效样本后，才会提示优先查看哪一项。';
  return `<h2>各阶段中位耗时 <small>当前范围的单席历史修订 · 含跨夜间隔</small></h2>
    <p class="flow-sub stage-hint">${tip}</p>
    <div class="flow-projects stage-list">${phases.map(x => `
      <article class="${x === longest ? 'stage-longest' : ''}">
        <div class="flow-between"><b>${x.name}</b><small class="${x.waiting?'':'stage-work'}">${x.waiting?'等待':'执行'}</small></div>
        <div class="stage-ms">${ms(x.median)}</div>
        <div class="flow-between"><small>P90　${ms(x.tail)}</small><small>样本 ${x.n == null?'—':count(x.n)}</small></div>
      </article>`).join('')}</div>
    <p class="flow-sub">P90 表示约 90% 的记录在该时长内完成。各阶段仅统计起止时间齐全的记录。</p>`;
}

export function setupFlow({$,api,esc:e,labels,selectProject,refresh,toast}) {
  const nav=$('flow-nav'),box=$('flow-content');
  let tab=sessionStorage.getItem('flowTab')||'home', state,info,filter='',audit,filename='';
  if(!Object.hasOwn(views,tab))tab='home';
  const link=(id,label=id,revision)=>`<button class="flow-link" data-task-id="${e(id)}"${revision?' data-revision="'+e(revision)+'"':''}>${e(label)}</button>`;
  const pill=v=>`<span class="flow-tag">${e(labels[v]||states[v]||v)}</span>`;
  function activate(){
    $('app').classList.toggle('modern',tab!=='classic');
    box.hidden=tab==='classic';
    nav.innerHTML=Object.entries(views).map(([k,name])=>`<button data-view="${k}" aria-pressed="${k===tab}">${name}</button>`).join('');
  }
  let showGuide=null, expandedHelp=false, copyText='', auditRequest=0;
  const usageReading=usage=>{
    const windows=quotaWindows(usage);
    const w=windows.find(item=>item.percent!=null)||windows[0];
    return {value:w?.value||'未采样',label:w?'Codex '+w.label+' · 已用':'Codex 配额',
      sample:w?.sample?'本机会话日志 · 采样 '+fmt(w.sample):'本机会话日志'};
  };
  const promptForDot=()=>`请确认你能否访问这台电脑的 CoDot 收件箱 ${state.spool_dir}。现在只做连接检查。请按本地宪章将以下指令转给已授权的执行席。各席用自己的 ID 持续调用 codot_standby。文件模式下，每 15 秒原子写一份新 JSON 到 outbox，格式为 {"type":"PULSE","from":"自己的席位ID","payload":{}}，并监听自己的 inbox。请勿代发回执或运行历史任务。无法访问请说明原因。`;
  const promptForCodex='请用 CoDot 连接当前项目。调用 codot_connect，workspace_root 填当前项目的绝对路径，沿用返回的 project_id。报告开关状态和实际在线待命席位。只做接入检查，不派工、不恢复历史任务。';
  function onboarding(){
    const last=!state.selected_project||state.selected_project===state.last_connect?.project_id?state.last_connect:null;
    const configured=state.mcp_status?.configured;
    const ready=info.ready.length;
    const connected=info.seats.filter(a=>a.connected).length;
    const fresh=state.projects.every(p=>!p.total);
    if(!(showGuide??(fresh&&localStorage.getItem('codot.guide')!=='hide')))return '';
    const marker=done=>done?' class="complete"':'';
    const connectLabel=ready?'已有 '+ready+' 席在线待命':connected?'在线席位正在忙':'连接执行席';
    return `<section class="start-card" aria-label="快速开始">
      <div class="flow-between"><strong>快速开始</strong><button class="btn btn-sm" id="guide-close">收起</button></div>
      <h1>${last?'项目已接入 · '+e(last.project_id):'在 Codex 里连接你的项目'}</h1>
      <div class="start-steps">
      <div${marker(configured)}><b>01　${configured?'已检测到 Codex 配置':'配置 Codex'}</b>
      <p>${configured?last?'配置已生效，切换项目时直接发送接入指令。':'安装时 Codex 已在运行？先重启一次，再打开项目对话。':'先安装 Codex。在这里完成配置后，打开或重启 Codex。'}</p>
      ${configured?'':'<button class="btn btn-primary" id="guide-install">自动配置</button>'}</div>
      <div${marker(last)}><b>02　${last?'项目登记成功':'发送接入指令'}</b>
      <p>${last?'上次接入时间 '+e(fmt(last.at))+'。此操作不会启动任务。':'复制后粘贴到 Codex 项目对话并发送。这里会显示项目名，无需手填路径。'}</p>
      <button class="btn${configured&&!last?' btn-primary':''}" id="guide-copy">复制接入指令</button></div>
      <div${marker(connected)}><b>03　${connectLabel}</b>
      <p>${!info.enabled?'协作已暂停，开启顶部开关后再派工。':ready?'在 Codex 项目对话里发送「用 CoDot 完成……」，写下你的任务。':connected?'已连接的执行席暂时没有空位，可在项目总览查看进度。':'把指令发给获准访问本机文件的 Dot。连接后，这里会显示待命席位数。'}</p>
      ${connected?'':'<button class="btn'+(last?' btn-primary':'')+'" id="guide-dot">复制 Dot 指令</button>'}</div></div>
      <details ${expandedHelp?'open':''}><summary>查看指令与连接排查</summary>
      <p><b>Codex</b>　${e(promptForCodex)}</p><p><b>Dot</b>　${e(promptForDot())}</p>
      <p>找不到 codot_connect 时，请重启 Codex 并新开项目对话。仍未出现时，在「接入配置」检查 MCP 路径。看板不会自动创建代理，回环自检只验证本地中转。</p></details>
      <textarea id="guide-fallback" ${copyText?'':'hidden'} readonly aria-label="手动复制指令">${e(copyText)}</textarea></section>`;
  }
  $('btn-start').onclick=()=>{
    showGuide=true;
    localStorage.removeItem('codot.guide');
    if(tab==='home'&&info){paint();box.scrollTop=0}
    else switchView('home');
    $('app').scrollTop=0;
  };
  let reviews=[], reviewText='', expandedReviews=false, waitTimer, rankTimer, page=0, batch;
  function reviewPanel(){
    if(!reviews.length)return '';
    batch=reviewPage(reviews,page);
    page=batch.page;
    const {items,remaining}=batch;
    if(reviewText && reviewText!==reviewPrompt(items,info.enabled))reviewText='';
    const finals=reviews.filter(t=>t.action==='DECIDE').length;
    const action=info.enabled&&items.some(t=>t.action==='DECIDE')?'复制 Codex 核验指令':'复制 Codex 进度查询指令';
    const firstCount=reviews.length-finals;
    const row=t=>{
      const last=t.action==='DECIDE';
      const stage=last?'待终审':'待首验';
      const owner=last?({PASS:'首验通过',REWORK:'首验建议返工',BLOCKED:'首验阻塞'}[t.verdict]||'指挥端核验')
        :!t.owner||t.owner==='waiting'?'待分配':t.owner+' · '+(t.claimed?'已认领':t.ready_for_review?'待认领':'排队中');
      const age=Number.isFinite(t.waiting_since)
        ? `已等 <time data-wait="${t.waiting_since}" title="${fmt(t.waiting_since)}">${elapsed(t.waiting_since)}</time>`:'等待时长未知';
      const dependency=t.unlocks.length?`<small title="${e(t.unlocks.join('、'))}">直接后继 ${t.unlocks.length} · 通过后满足全部依赖 ${t.decision_ready??'—'}</small>`:'';
      return `<div class="review-row flow-item">
        <span class="flow-tag ${last?'review-final':''}">${stage}</span>
        <button class="flow-link" data-task-id="${e(t.id)}" data-revision="${e(t.r)}" title="${e(t.title)}">${e(t.id)} · r${e(t.r)}${t.title&&t.title!==t.id?'　'+e(t.title):''}</button>
        <small class="review-owner">${state.selected_project?'':e(t.project)+' / '}${e(owner)}</small>
        ${dependency}<small class="review-time">${last && t.priority_reason?e(t.priority_reason)+' · ':''}${age}</small>
        ${t.reason ? `<small class="review-hint">${e(t.reason)}</small>` : ''}</div>`;
    };
    return `<article class="review-panel">
      <div class="flow-between">
        <h2>待终审 ${finals}　待首验 ${firstCount} <small>点击任务查看证据</small></h2>
        <button class="btn btn-sm" id="review-copy">${action}${reviews.length>reviewLimit?' · 本批 '+items.length+' 项':''}</button>
      </div>
      ${reviewText?`<textarea id="review-text" readonly aria-label="手动复制到 Codex">${e(reviewText)}</textarea>`:''}
      ${items.slice(0,3).map(row).join('')}
      ${items.length>3?`<details id="review-more" ${expandedReviews?'open':''}><summary>本批其余 ${items.length-3} 项</summary>${items.slice(3).map(row).join('')}</details>`:''}
      ${items.some(t=>t.unlocks.length) ? '<small>依赖满足后，席位和资源仍可能需要排队。</small>' : ''}
      ${reviews.length>reviewLimit?`<div class="review-pages">
        <button class="btn btn-sm" id="review-prev" ${!page?'disabled':''}>上一批</button>
        <span aria-live="polite">第 ${page+1} 批 · 剩余 ${remaining} 项</span>
        <button class="btn btn-sm" id="review-next" ${!remaining?'disabled':''}>下一批</button>
      </div>`:''}
    </article>`;
  }

  function home(){
    reviews=reviewQueue(info.items);
    const remaining=info.items.filter(t=>!inReview(t));
    const top=reviews.length&&inReview(info.items[0])?reviews[0]:info.items[0];
    const projects=state.projects.filter(p=>!state.selected_project||p.project_id===state.selected_project);
    const actions={DECIDE:'优先终审',ACK:'等待接单',REVIEW:'等待首验',UNBLOCK:'需要解阻',WAIT:'等待调度'};
    const action=t=>t.action==='WORK'?taskStage(t.id,info.seats):actions[t.action];
    const next=top?.reason||(top?.unlocks.length?'直接后继 · '+top.unlocks.join('、'):top?.owner||'查看任务详情');
    const usage=usageReading(state.codex_usage);
    const totals=seatCounts(info.seats);
    const headline=new Map();
    for(const item of info.items)if(!headline.has(item.project))headline.set(item.project,item);
    const seen=new Set();
    for(const item of reviews){
      if(!seen.has(item.project)&&inReview(headline.get(item.project)))headline.set(item.project,item);
      seen.add(item.project);
    }
    return `${onboarding()}<div class="flow-lead"><div><div class="flow-cap">${!state.codot_enabled?'协作已暂停':top?action(top):'暂无待办'}</div>
      <h1>${top?link(top.id,top.title,top.r):projects.some(p=>p.total)?'所有任务已收尾':'等待第一个任务'}</h1><div>${top?e(top.project+' / '+top.id+' · '+next):'在 Codex 中派工后，这里会显示最需要处理的事项。'}</div></div>
      <div class="flow-numbers">${[[info.open,'未完成'],[totals.ready+' / '+info.seats.length,'在线可接单'],[info.items.filter(t=>t.action==='UNBLOCK').length,'受阻']].map(([n,title])=>`<div><b>${e(n)}</b>${title}</div>`).join('')}
      <div id="flow-usage" title="${e(usage.sample)}"><b>${e(usage.value)}</b><span>${e(usage.label)}</span></div></div></div>
      ${reviewPanel()}
      <div class="flow-projects">${projects.map(p=>{
        const n=headline.get(p.project_id),total=p.active+p.done;
        return `<button data-project="${e(p.project_id)}"><div class="flow-between"><strong>${e(p.project_id)}</strong><small>${p.done}/${total} 完成</small></div>
        <progress value="${p.done}" max="${total||1}"></progress>
        <div class="flow-sub">${n?e(action(n)+' · '+n.title):'无待办'}</div></button>`
      }).join('')}</div>
      <h2>全局席位 <small>在线 ${totals.online} · 可接单 ${totals.ready} · 等待接单 ${totals.waiting} · 已接单 ${totals.accepted}（有进度 ${totals.executing}） · 首验已认领 ${totals.claimed}</small></h2>
      <div class="flow-seats">${info.seats.map(a=>{
        const connection=a.connected?'在线':a.state==='LOST'?'连接超时':'未确认在线';
        const status=a.work_state||a.state;
        const prefix=(states[status]||'').includes(connection)?'':connection+' · ';
        return `<article><strong>${e(a.id)}</strong>${pill(status)}<div class="flow-sub">${prefix}${e(a.model)}<br>${e(a.task||'无当前任务')}</div></article>`;
      }).join('')}</div>
      <div class="flow-cols"><article><h2>${reviews.length?'其他任务':'当前队列'} <small>按决策与后继任务排序</small></h2>
      ${remaining.map(t=>`<div class="flow-item">${pill(t.status==='RUNNING'?action(t):t.status)} ${link(t.id,undefined,t.r)} <span>${e(t.reason||t.owner||t.project)}</span></div>`).join('')||empty(reviews.length?'当前仅有待验收任务':'当前无任务')}</article>
      <article><h2>恢复与交接</h2>${info.checkpoints.map(c=>`<p><b>${e(c.project)}</b> · #${c.seq} · ${e(fmt(c.updated))}</p>
      <div>${e(c.goal)}</div><p>${e(c.decisions)}</p><em>${e(c.next)}</em>`).join('')||empty('可在 Codex 中调用 codot_checkpoint 保存项目目标、决策和下一步。')}</article></div>`;
  }

  function graph(){
    const referenced=new Set(info.graph.flatMap(n=>n.status==='CANCELLED'?[]:n.deps));
    const nodes=info.graph.filter(n=>n.status!=='CANCELLED'||referenced.has(n.id));
    if(!nodes.length)return empty('暂无依赖关系');
    const byId=new Map(nodes.map(n=>[n.id,n])),depth=new Map();
    // Keep long chains out of the browser call stack. Derive edges from the
    // displayed nodes, which may include references outside this project.
    const incoming=new Map(),children=new Map(),roots=[];
    for(const n of nodes){
      const deps=n.deps.filter(k=>byId.has(k));
      incoming.set(n.id,deps.length);
      if(!deps.length)roots.push(n.id);
      for(const dep of deps){
        if(!children.has(dep))children.set(dep,[]);
        children.get(dep).push(n.id);
      }
    }
    for(let i=0;i<roots.length;i++){
      const id=roots[i];
      for(const child of children.get(id)||[]){
        depth.set(child,Math.max(depth.get(child)||0,(depth.get(id)||0)+1));
        incoming.set(child,incoming.get(child)-1);
        if(!incoming.get(child))roots.push(child);
      }
    }
    const cols=[],pos=new Map(),hot=new Set(info.critical);
    for(const n of nodes.sort((a,b)=>Number(hot.has(b.id))-Number(hot.has(a.id))||b.weight-a.weight)){
      const i=depth.get(n.id)||0;cols[i]=(cols[i]||0)+1;pos.set(n.id,[14+i*252,14+(cols[i]-1)*108]);
    }
    const w=cols.length*252,h=Math.max(...cols)*108+15;
    let lines='',cards='';
    for(const n of nodes){
      const [x,y]=pos.get(n.id);
      for(const dep of n.deps)if(pos.has(dep)){
        const [a,b]=pos.get(dep);
        lines+=`<path d="M${a+208} ${b+44} C${a+240} ${b+44},${x-30} ${y+44},${x} ${y+44}" stroke="${hot.has(dep)&&hot.has(n.id)?'#67dec9':'#50617a'}" fill="none" stroke-width="1.7"/>`;
      }
      const cancelled=n.status==='CANCELLED';
      const stage=cancelled?'上游已取消 · '+e(n.project):e(labels[n.status]||n.status)+' · '+(n.duration?'估 '+ms(n.duration):'默认 3 min');
      cards+=`<button ${n.reference?'disabled':'data-task-id="'+e(n.id)+'" data-revision="'+e(n.r)+'"'} class="flow-node ${hot.has(n.id)?'hot':''} ${cancelled?'cancelled':''}" style="top:${y}px;left:${x}px" title="${e([n.deps.join(' · '),n.title,n.reason].filter(Boolean).join(' / '))}">
        <small>${e(n.id)} · r${e(n.r)}</small><b>${e(n.title)}</b><small>${stage}</small></button>`;
    }
    return `<h2>预计关键路径</h2><p>${info.critical.map(x=>e(x)).join(' → ')||'没有未完成路径'}</p>
    <p class="flow-sub">由左至右为输入到后继。按任务估时或同类执行中位数推算最长未完成链，缺样本用 3 分钟。不含审核和资源排队，跨项目依赖可在全部项目查看。</p>
    ${nodes.filter(n=>n.status==='QUEUED'&&n.deps.some(id=>byId.get(id)?.status==='CANCELLED')).map(n=>
      `<p>${e(n.project)} / ${link(n.id,undefined,n.r)} · r${e(n.r)} 的上游已取消。请在 Codex 中重建上游、替换依赖或取消本单。</p>`).join('')}
    <div class="flow-scroll"><div class="flow-map" style="width:${w}px;height:${h}px"><svg width="${w}" height="${h}">${lines}</svg>${cards}</div></div>`;
  }
  function time(){
    const rows=info.timeline.filter(x=>!filter||filter===x.seat).slice(-60);
    const now=Date.now(),last=r=>r.final||r.cancelled||r.blocked||now;
    const start=Math.min(...rows.map(r=>r.assigned)),end=Math.max(...rows.map(last)),span=Math.max(1,end-start);
    const names=['等接单','执行','等首验','首验','等终审'];
    const bars=rows.map(r=>{
      const times=[r.assigned,r.ack,r.result,r.request,r.first,last(r)];
      let pieces='';
      for(let i=0;i<5;i++){
        if(!times[i])continue;
        const b=times.slice(i+1).find(Boolean);
        if(b<=times[i])continue;
        pieces+=`<i class="band-${i}" style="left:${100*(times[i]-start)/span}%;width:${100*(b-times[i])/span}%" title="${names[i]} · ${e(fmt(times[i]))} · ${ms(b-times[i])}"></i>`;
      }
      return `<div class="flow-row">${link(r.id,r.id+' · r'+r.r,r.r)}<span>${e(r.seat)} → ${e(r.reviewer||'—')}</span><div class="bands">${pieces}</div><small>${ms(last(r)-r.assigned)}</small></div>`;
    });
    return `<div class="flow-between"><h2>协作时间线</h2><select id="timeline-seat"><option value="">全部执行席</option>${info.seats.map(x=>`<option ${filter===x.id?'selected':''}>${e(x.id)}</option>`).join('')}</select></div>
      <p class="flow-sub">最近 150 个单席修订中展示至多 60 条。含离线间隔；悬停查看阶段耗时。</p>
      <div class="flow-key">${names.map((n,i)=>`<span><i class="band-${i}"></i>${n}</span>`).join('')}</div>
      ${rows.length?`<article><div class="flow-between"><small>${e(fmt(start))}</small><small>${e(fmt(end))}</small></div><div class="flow-scroll">${bars.join('')}</div></article>`:empty('没有对应执行记录')}`;
  }
  function performanceView(){
    const m=info.metrics;
    return `${stageSummary(m)}
      <h2>席位表现 <small>按执行者归属 · 排除取消项</small></h2>
      ${table(['执行席','派工','交付','接单中位','执行中位','首验通过 / 已审','阻塞','终审返工','带证据'],info.profiles.map(a=>[e(a.id),a.assignments,a.results,ms(a.ack_ms),ms(a.work_ms),a.passed+' / '+a.reviewed,a.blocked,a.rework,a.evidence]))}
      <h2>执行席回报 <small>按席位交付计数 · 费用仅汇总有报价的回执</small></h2>
      ${table(['模型','派工','交付','用量覆盖','已上报 tokens','计价覆盖','估算 USD'],info.models.map(a=>[e(a.model),a.assignments,a.results,
        a.tokens_reported+' / '+a.results,a.tokens==null?'未上报':count(a.tokens),a.cost_reported+' / '+a.results,
        a.cost_usd==null?'未上报':a.cost_usd.toLocaleString('zh-CN',{maximumFractionDigits:8})]))}
      <p class="flow-sub">模型名取自回执，缺失时使用派工设定。未上报的交付不计入总数。<br>
        Codex 本机日志 · 今日全局 tokens <span id="flow-tokens">${todayTokens(state.codex_usage)}</span>，含其他会话，无法归到单个任务或推算 Dot 余额。配额采样在「任务与日志」查看。</p>`;
  }
  function proof(){
    return `<div class="flow-between"><h2>成果证据</h2><button class="btn" id="flow-audit">重新核对文件</button></div>
      <p class="flow-sub">按修订追踪声明的输入与输出。点击路径可筛选直接引用和下游任务。核对会复算本地文件摘要，并沿依赖向上检查。内容一致不代表验收通过。</p>
      ${filename?'<button class="btn" data-file="">清除筛选 · '+e(filename)+'</button>':''}
      ${(audit||info.evidence).map(row=>`<article><div class="flow-between"><strong>${link(row.id,undefined,row.rev)} · r${row.rev}</strong>
      ${pill(({verified:'内容一致',stale:'需要复核',pending:'等待产出'})[row.state]||'未核对')}</div>
      <p>${e(row.error||'')} ${row.approved?'历史终审通过':'尚未批准'} ${row.reused?' · 缓存来源 '+e(row.reused.id):''}</p>
      <p>上游　${row.parents.map(x=>e(x.id)+' r'+x.rev).join(' · ')||'—'}</p>
      ${table(['类型','文件','字节','SHA-256'],[...row.inputs.map(x=>['输入',x]),...(row.outputs||[]).map(x=>['输出',x])].map(([k,x])=>[k,'<button class="flow-link" data-file="'+e(x.name)+'">'+e(x.name)+'</button>',count(x.size),`<code title="${e(x.hash)}">${e(short(x.hash))}…</code>`]))}</article>`).join('')||empty('没有登记的文件。派工时使用 track_inputs / track_outputs 跟踪证据。')}`;
  }
  function paint(){
    if(!info||tab==='classic')return;
    if($('review-more'))expandedReviews=$('review-more').open;
    const help=box.querySelector('.start-card details');
    if(help)expandedHelp=help.open;
    const scroller=box.querySelector('.flow-scroll');
    const offset=scroller?.scrollLeft;
    const markup=(info.spool_errors?`<p class="error-text">待重新投递的消息 · ${info.spool_errors}</p>`:'')+
      ({home,graph,time,performance:performanceView,proof})[tab]();
    // Server ranking can change without new events, even for collapsed rows.
    clearTimeout(rankTimer);
    if(tab==='home'){
      const next=reviews.reduce((soonest,t)=>Math.min(soonest,t.priority_at??Infinity),Infinity);
      if(Number.isFinite(next))rankTimer=setTimeout(()=>{if(!document.hidden)refresh()},
        Math.max(50,Math.min(2147483647,next-Date.now()+10)));
    }
    if(markup===lastPaint)return;
    lastPaint=markup;
    const focused=box.contains(document.activeElement)?document.activeElement:null;
    box.innerHTML=markup;
    clearInterval(waitTimer);
    if(box.querySelector('[data-wait]')){
      waitTimer=setInterval(()=>{
        if(document.hidden)return;
        for(const clock of box.querySelectorAll('[data-wait]'))clock.textContent=elapsed(Number(clock.dataset.wait));
      },30000);
    }
    if(offset)box.querySelector('.flow-scroll')?.scrollTo(offset,0);
    if(focused?.id)$(focused.id)?.focus({preventScroll:true});
  }
  let lastPaint='';
  function switchView(next){
    if(!Object.hasOwn(views,next))return;
    tab=next;sessionStorage.setItem('flowTab',tab);activate();
    info=null;lastPaint='';copyText='';auditRequest++;
    clearInterval(waitTimer);
    clearTimeout(rankTimer);
    reviewText='';page=0;
    box.textContent='正在加载…';box.scrollTop=0;
    document.querySelector('.main-grid').inert=true;
    refresh();
  }
  nav.onclick=evt=>{
    const id=evt.target.dataset.view;
    if(id&&id!==tab)switchView(id);
  };
  box.onchange=evt=>{if(evt.target.id==='timeline-seat'){filter=evt.target.value;paint()}};
  box.onclick=async evt=>{
    const action=evt.target.id;
    if(action==='review-prev'||action==='review-next'){
      page+=action==='review-prev'?-1:1;
      reviewText='';paint();return;
    }
    if(action==='review-copy'){
      const text=reviewPrompt(batch.items,info.enabled);
      try{
        await navigator.clipboard.writeText(text);
        if(reviewText){reviewText='';paint()}
        toast('已复制，请在 Codex 项目对话中核对后发送');
      }catch{
        if(!evt.target.isConnected)return;
        reviewText=text;paint();
        $('review-text')?.select();
        toast('请手动复制选中的指令');
      }
      return;
    }
    if(action==='guide-close'){
      showGuide=false;copyText='';localStorage.setItem('codot.guide','hide');paint();return;
    }
    if(action==='guide-install'){
      evt.target.disabled=true;
      try{
        const result=await api('POST','/api/mcp/install',{});
        toast(result.message);await refresh();
      }catch(err){toast('配置失败 · '+err.message)}
      finally{evt.target.disabled=false}
      return;
    }
    if(action==='guide-copy'||action==='guide-dot'){
      const text=action==='guide-copy'?promptForCodex:promptForDot();
      try{
        await navigator.clipboard.writeText(text);
        copyText='';
        if($('guide-fallback')&&!$('guide-fallback').hidden)paint();
        toast(action==='guide-copy'?'已复制，请在 Codex 项目对话中发送':'已复制，请在 Dot 中发送');
      }catch{
        copyText=text;
        paint();
        $('guide-fallback')?.select();
        toast('请手动复制选中的指令');
      }
      return;
    }
    const project=evt.target.closest('[data-project]');
    if(project)return selectProject(project.dataset.project);
    if(evt.target.id==='flow-audit'||evt.target.hasAttribute('data-file')){
      const requested=evt.target.dataset.file??filename;
      const request=++auditRequest;
      const current=state.selected_project;
      try{
        const rows=await api('POST','/api/evidence',{project_id:current,file:requested});
        if(request===auditRequest&&current===state.selected_project){audit=rows;filename=requested;paint()}
      }catch(err){if(request===auditRequest)toast(err.message)}
    }
  };
  activate();
  const update=next=>{
    if(next.view&&next.view!==tab)return;
    if(next.selected_project!==state?.selected_project)page=0;
    if(next.selected_project!==state?.selected_project||next.latest_seq!==state?.latest_seq||next.codot_enabled!==state?.codot_enabled)reviewText='';
    if(next.selected_project!==state?.selected_project||next.latest_seq!==state?.latest_seq){audit=null;filename='';auditRequest++}
    state=next;
    info=next.flow;
    paint();
  };
  update.view=()=>tab;
  update.usage=usage=>{
    if($('flow-usage')||$('flow-tokens'))lastPaint='';
    if($('flow-usage')){
      const {value,label,sample}=usageReading(usage);
      $('flow-usage').querySelector('b').textContent=value;
      $('flow-usage').querySelector('span').textContent=label;
      $('flow-usage').title=sample;
    }
    if($('flow-tokens'))$('flow-tokens').textContent=todayTokens(usage);
  };
  return update;
}
