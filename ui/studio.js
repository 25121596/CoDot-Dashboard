import { templates, batchFor, alternatives, planStats, planAdvice } from './plans.js';
import { readLocal, diffMarkup, reportMarkup } from './compare.js';

export function setupStudio({$,api,esc:e,getState}){
  const dialog=$('studio');
  let dispose=()=>{};
  function open(planning){
    const state=getState();
    if(!state)return;
    const project=state.selected_project||state.project_id;
    dialog.innerHTML=`<header><div><small>CoDot　/　${planning?'计划':'验收'}</small>
      <h2 id="studio-title">${planning?'派工沙盘':'成果对比'}</h2></div>
      <button type="button" class="btn" id="lab-close">关闭</button></header>
      <div class="lab-body"><label>项目
        <select id="lab-project">${state.projects.map(p=>`<option value="${e(p.project_id)}" ${p.project_id===project?'selected':''}>${e(p.project_id)}</option>`).join('')}</select>
      </label><section id="lab-tool"></section></div>`;
    $('lab-close').onclick=()=>dialog.close();
    const mount=()=>{
      dispose();
      const id=$('lab-project').value;
      const controller=new AbortController();
      const env={$,e,id,root:$('lab-tool'),state:getState(),signal:controller.signal,
        post:(route,data)=>api('POST','/api/'+route,data,AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]))};
      dispose=()=>controller.abort();
      if(planning)planner(env);else compare(env);
    };
    $('lab-project').onchange=mount;
    dialog.onclose=()=>{dispose();dialog.replaceChildren()};
    mount();
    dialog.showModal();
  }
  $('btn-plan').onclick=()=>open(true);
  $('btn-compare').onclick=()=>open(false);
}

function planner({$,e,id,root,post,state,signal}){
  const prefix='run-'+crypto.randomUUID().slice(0,8);
  const seats=['reviewer-1','worker-2','worker-3','worker-4','worker-5','worker-6'];
  const cap=state.speed?.projects?.[id]?.max??6;
  root.innerHTML=`<div class="lab-fields">
    <label>协作模板<select id="lab-template">${Object.entries(templates).map(([k,v])=>`<option value="${k}">${v.name}</option>`).join('')}</select></label>
    <label>批次名<input id="lab-prefix" value="${prefix}" maxlength="40"></label></div>
    <label>本轮目标<input id="lab-goal" maxlength="600" placeholder="例如，验证调度策略对首验等待时间的影响"></label>
    <label class="lab-check"><input id="lab-online" type="checkbox" checked>执行与首验只用在线席位，取消勾选则沿用项目设置</label>
    <div class="lab-line"><button class="btn" id="lab-fill">生成模板</button>
    <small>也可直接粘贴批次 JSON · 当前上限 ${state.speed?.batch||24} 项</small></div>
    <div id="lab-steps"></div>
    <details id="lab-editor"><summary>编辑或导入批次 JSON</summary>
    <textarea id="lab-json" aria-label="批次 JSON" spellcheck="false" placeholder='{"tasks":[…]}'></textarea></details>
    <small>实施前请核对目标、依赖与写入范围。方案 B 将单人固定席改为偏好，保留多人任务、明确超时策略及其他约束。</small>
    <label class="lab-check"><input id="lab-sim" type="checkbox">模拟在线席位与项目上限</label>
    <div id="lab-scenario" hidden>
      <div class="lab-line">${seats.map((s,i)=>`<label class="lab-check"><input type="checkbox" value="${s}" checked>${i+1} 号在线</label>`).join('')}</div>
      <label>项目执行上限<select id="lab-max">${seats.map((s,i)=>`<option value="${i+1}" ${cap===i+1?'selected':''}>${i+1} 席</option>`).join('')}</select></label>
      <small>保留当前占用、模型、全局模式和资源锁。模拟值不会写入项目或复制到批次。</small>
    </div>
    <div class="lab-line"><button class="btn btn-primary" id="lab-run">对比预演</button><small>仅读取当前状态，不派工</small></div>
    <div id="lab-status" role="status"></div><div id="lab-results"></div>`;
  const editor=$('lab-json'),out=$('lab-results'),status=$('lab-status'),run=$('lab-run');
  let generation=0,dirty=false,stale=false;
  const invalidate=()=>{
    generation++;
    out.replaceChildren();
    status.textContent=stale?'模板设置已变化，请重新生成，或直接编辑 JSON 作为新批次。':'';
    run.disabled=stale;
  };
  $('lab-sim').onchange=()=>{
    $('lab-scenario').hidden=!$('lab-sim').checked;
    invalidate();
  };
  $('lab-scenario').onchange=invalidate;
  editor.oninput=()=>{dirty=true;stale=false;$('lab-steps').replaceChildren();invalidate()};
  for(const key of ['template','prefix','goal','online']){
    $('lab-'+key).oninput=()=>{
      stale=!!editor.value;
      invalidate();
    };
  }
  $('lab-fill').onclick=()=>{
    try{
      const batch=batchFor($('lab-template').value,id,$('lab-goal').value,$('lab-prefix').value.trim(),$('lab-online').checked);
      if(dirty&&!confirm('用模板替换手动编辑的批次？'))return;
      editor.value=JSON.stringify(batch,null,2);
      dirty=false;
      stale=false;
      invalidate();
      $('lab-editor').open=false;
      const steps=$('lab-steps');
      steps.innerHTML='<small>展开任务调整席位和范围。默认只写交付目录，修改项目文件前请补充允许路径。</small>'+
        batch.tasks.map((t,i)=>`<details><summary>${i+1}　${e(t.title)} · ${t.depends_on?'等待 '+t.depends_on.length+' 项终审':'独立任务'}</summary>
          <label>任务说明<textarea data-field="objective">${e(t.objective)}</textarea></label>
          <div class="lab-fields"><label>原定席位<select data-field="seat">
          ${seats.map(s=>`<option ${s===t.assignees[0]?'selected':''}>${s}</option>`).join('')}</select></label>
          <label>另允许写入（每行一个路径）<textarea data-field="paths"></textarea></label></div>
          <label>验收条件<input data-field="acceptance" value="${e(t.acceptance[0])}"></label>
          <small>必须交付　${e(t.track_outputs[0])}</small></details>`).join('');
      steps.querySelectorAll('details').forEach((step,i)=>{
        const t=batch.tasks[i],dir=t.allowed_paths[0];
        step.oninput=ev=>{
          const input=ev.target,value=input.value;
          if(input.dataset.field==='seat')t.assignees=[value];
          if(input.dataset.field==='objective')t.objective=value;
          if(input.dataset.field==='acceptance')t.acceptance=[value];
          if(input.dataset.field==='paths')t.allowed_paths=[dir,...value.split('\n').map(x=>x.trim()).filter(Boolean)];
          editor.value=JSON.stringify(batch,null,2);
          dirty=true;
          invalidate();
        };
      });
      status.textContent='已生成 6 项任务，可展开修改。';
    }catch(err){status.textContent=err.message}
  };
  run.onclick=async()=>{
    invalidate();
    const ticket=generation;
    run.disabled=true;
    try{
      if(!editor.value.trim())throw Error('请先生成模板或导入批次。');
      const batches=alternatives(JSON.parse(editor.value),id);
      if(batches[0].tasks.length>state.speed?.batch)throw Error('超出当前批次上限，请精简任务或在看板切换调度模式后重开沙盘。');
      status.textContent='正在检查席位、依赖和写入范围…';
      const simulation=$('lab-sim').checked?{max:Number($('lab-max').value),
        online:[...$('lab-scenario').querySelectorAll('input:checked')].map(x=>x.value)}:undefined;
      const body={project_id:id,plans:batches,simulation};
      if(new Blob([JSON.stringify(body)]).size>256*1024)throw Error('对比请求超过 256 KiB，请缩小批次。');
      const results=await post('compare_plans',body);
      if(signal.aborted||generation!==ticket)return;
      status.textContent=(simulation?'模拟条件':'实时状态')+' · '+new Date().toLocaleTimeString()+' · 提交前请按实时状态重新预演。';
      $('lab-editor').open=false;
      const advice=planAdvice(results[0].plan,results[1].plan);
      out.innerHTML=`${advice?'<div class="lab-advice">'+e(advice)+'</div>':''}<div class="lab-columns">${results.map((result,i)=>`<article>
        <h3>${i?'B　优先原席，可改派':'A　原始批次'}</h3>
        ${result.plan?preview(result.plan,batches[i],e,i):`<p class="error-text">${e(result.error)}</p>`}
        </article>`).join('')}</div><small>将所选批次交给 Codex，先用 codot_preview_batch 核对，再按授权派工。</small>
        <textarea id="lab-copy" aria-label="选中的批次" readonly hidden></textarea>`;
      out.scrollIntoView({block:'start'});
      for(const btn of out.querySelectorAll('[data-batch]')){
        btn.onclick=async()=>{
          const field=$('lab-copy'),batch=batches[Number(btn.dataset.batch)];
          field.hidden=false;
          field.value=JSON.stringify(batch,null,2);
          field.select();
          try{await navigator.clipboard.writeText(field.value);btn.textContent='已复制批次 JSON'}
          catch{btn.textContent='请手动复制选中内容'}
        };
      }
    }catch(err){
      if(generation===ticket)status.textContent=err.message;
    }finally{if(generation===ticket)run.disabled=false}
  };
}

function preview(plan,batch,e,i){
  const stats=planStats(plan);
  return `<div class="lab-count">${stats.assigned} / ${plan.tasks.length} <small>首轮可派</small></div>
    <small>${stats.online} 席在线 · ${stats.offline?'含离线席的任务 '+stats.offline+' 项':'无离线派工'}</small>
    ${!plan.enabled?'<p class="lab-warn">协作已暂停</p>':stats.noReviewer?`<p class="lab-warn">${stats.noReviewer} 项暂无空闲在线首验席</p>`:
      stats.assigned?'<p class="lab-ok">首轮各任务均有空闲在线首验候选</p>':'<p class="lab-warn">暂无可派任务</p>'}
    ${plan.conflicts.length?`<p class="lab-warn">${plan.conflicts.length} 处写入范围冲突</p>`:''}
    ${plan.tasks.map((t,k)=>`<details><summary>${e(batch.tasks[k].title||t.task_id)} · ${t.status==='ASSIGNED'?e(t.assignees.join(', ')):'排队'}</summary>
      <small>${e(t.task_id)} · 空闲在线首验候选 ${e(t.available_review_candidates.filter(id=>plan.seats.some(s=>s.id===id&&s.free&&s.connected)).join(', ')||'暂无')}</small>
      <p>${e(batch.tasks[k].objective)}</p><p>允许写入　${e(t.allowed_paths.join('、')||'未限定')}</p>
      <p>验收　${e(t.acceptance.join('、')||'未填写')}</p>
      ${t.resource_conflicts.length?`<p>共享资源　${e(t.resource_conflicts.join('、'))}</p>`:''}
      </details><small>${e(t.reason||t.review_hint||'')}</small>`).join('')}
    <button class="btn" data-batch="${i}">复制方案 ${i?'B':'A'} · 批次 JSON</button>`;
}

function compare({$,e,id,root,post,signal}){
  root.innerHTML=`<h3>修订记录</h3>
    <div class="lab-line"><input aria-label="查找任务" id="lab-find" placeholder="按任务 ID 查找"><button id="lab-search" class="btn">查询</button></div>
    <small>显示最近 100 个有交付的修订，可比较不同任务。历史记录仅保留声明和摘要。</small>
    <div class="lab-columns">${['A','B'].map(side=>`<label>${side}<select id="lab-${side}"></select></label>`).join('')}</div>
    <div id="lab-report" role="status"></div><button class="btn" id="lab-export" hidden>导出所选交付记录 JSON</button>
    <hr><h3>本地文件对比</h3><small>选择两份 UTF-8 文本、JSON 或两张图片。文件只在当前浏览器处理。</small>
    <div class="lab-columns">${['A','B'].map(side=>`<label>${side}<input type="file" id="local-${side}"></label>`).join('')}</div>
    <div id="lab-files" role="status"></div>`;
  const report=$('lab-report'),files=$('lab-files'),a=$('lab-A'),b=$('lab-B');
  const save=$('lab-export');
  save.onclick=()=>{
    if(!pair)return;
    const url=URL.createObjectURL(new Blob([JSON.stringify(pair,null,2)],{type:'application/json'}));
    const link=document.createElement('a');
    link.href=url;link.download='codot-results.json';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  };
  let list=[],revision=0,fileSeq=0,pair=null,urls=[];
  function release(){for(const url of urls)URL.revokeObjectURL(url);urls=[]}
  signal.addEventListener('abort',release,{once:true});
  async function showPair(){
    const ticket=++revision;
    save.hidden=true;
    pair=null;
    compareFiles();
    if(!a.value||!b.value){report.textContent='请选择修订。';return}
    report.textContent='正在读取回执…';
    try{
      const selected=a.value===b.value?[a]:[a,b];
      const rows=await Promise.all(selected.map(x=>post('revision_report',{project_id:id,...list[Number(x.value)]})));
      if(signal.aborted||ticket!==revision)return;
      pair=rows;
      report.innerHTML=reportMarkup(rows,e);
      save.hidden=false;
      compareFiles();
    }catch(err){if(ticket===revision)report.textContent=err.message}
  }
  async function search(){
    const ticket=++revision;
    save.hidden=true;
    pair=null;
    compareFiles();
    a.replaceChildren();b.replaceChildren();
    report.textContent='正在查找交付…';
    try{
      const rows=await post('revision_report',{project_id:id,search:$('lab-find').value.trim()});
      if(signal.aborted||ticket!==revision)return;
      list=rows;
      if(!list.length){report.textContent='未找到交付记录。';return}
      a.innerHTML=b.innerHTML=list.map((r,i)=>`<option value="${i}">${e(r.task_id)} · r${r.revision}</option>`).join('');
      const prior=list.findIndex((r,i)=>i&&r.task_id===list[0].task_id);
      a.selectedIndex=prior>0?prior:Math.min(1,list.length-1);
      showPair();
    }catch(err){if(ticket===revision)report.textContent=err.message}
  }
  async function compareFiles(){
    const ticket=++fileSeq;
    release();
    files.replaceChildren();
    const selected=[$('local-A').files[0],$('local-B').files[0]];
    if(!selected.every(Boolean))return;
    try{
      const local=await Promise.all(selected.map(readLocal));
      if(signal.aborted||ticket!==fileSeq)return;
      const [x,y]=local;
      if(!!x.image!==!!y.image)throw Error('请选择同一类型的两份文件。');
      const verified=pair?local.map((f,i)=>{
        const output=(pair[i]||pair[0]).outputs.find(o=>o.hash===f.hash);
        return (i?'B':'A')+' · '+(output?'匹配 '+output.name:'未匹配跟踪输出');
      }).join('　'):'未关联修订，仅比较本地文件';
      files.innerHTML=`<small>${e(verified)}</small>`;
      if(!x.image){files.insertAdjacentHTML('beforeend',diffMarkup(x.text,y.text,e));return}
      urls=local.map(f=>URL.createObjectURL(f.file));
      const same=x.width===y.width&&x.height===y.height;
      files.insertAdjacentHTML('beforeend',`<h3>A ${x.width} × ${x.height}　B ${y.width} × ${y.height}</h3>
        <div class="${same?'lab-overlay':'lab-columns'}"><img alt="A 原图" src="${urls[0]}"><img alt="B 对照图" src="${urls[1]}"></div>
        ${same?'<label>A / B 分界<input id="lab-split" type="range" min="0" max="100" value="50"></label>':''}`);
      if(same){
        const range=$('lab-split'),img=files.querySelector('img:last-child');
        range.oninput=()=>{img.style.clipPath='inset(0 0 0 '+range.value+'%)'};
        range.oninput();
      }
    }catch(err){if(ticket===fileSeq)files.textContent='无法对比文件。'+err.message}
  }
  $('local-A').onchange=$('local-B').onchange=compareFiles;
  a.onchange=b.onchange=showPair;
  $('lab-search').onclick=search;
  $('lab-find').onkeydown=ev=>{if(ev.key==='Enter')search()};
  search();
}
