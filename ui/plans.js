// Each row declares its own deliverable. The final synthesis waits
// for actual final approvals, including any rework, via revision dependencies.
export const templates={
  research:{name:'科研协作',rows:[
    ['文献调研','检索直接相关的原始研究，标明来源并对照已有做法','列出可核验的出处、方法与区别','sources.md'],
    ['理论推导','定义变量、假设与核心命题，推演成立条件','给出推导步骤和至少一个边界情形','theory.md'],
    ['实验设计','设计对照组、消融与数据划分','给出变量、指标、复现步骤和防泄漏措施','protocol.md'],
    ['数据分析','检查现有数据与结果，标注缺失项','逐项说明数据来源和计算依据，缺数据时明确标注','analysis.md'],
    ['独立复核','独立核查核心主张与原始证据','列出可复现检查、偏差及对应位置','audit.md'],
    ['研究汇总','汇总各项结论和证据，区分实测、推导与待验证结论','保留分歧和负向结果，逐项链接依据','report.md']
  ]},
  game:{name:'游戏开发',rows:[
    ['场景','制作场景布局与视线引导','标记关键机位和场景入口','scene.md'],
    ['美术','制作材质与光照方案','提供同机位截图路径和画面设置','art.md'],
    ['玩法','实现核心交互和反馈','提供可重复操作和预期行为','play.md'],
    ['物理','检查碰撞、移动和边界','记录复现步骤与碰撞结果','physics.md'],
    ['性能','采集现有基线及帧耗时','标注设备、分辨率、采样范围与帧时间','profile.md'],
    ['集成构建','集成已核验成果，生成可运行构建并复测','附启动路径、同机位前后截图与性能对照','build.md']
  ]},
  software:{name:'软件开发',rows:[
    ['架构分析','梳理模块依赖和接口约束','给出影响范围、兼容要求和回滚方式','design.md'],
    ['后端实现','实现服务逻辑并说明接口变化','提供契约样例和异常路径验证','backend.md'],
    ['前端实现','实现交互，覆盖空态和错误恢复','提供主要交互的复现步骤与截图路径','frontend.md'],
    ['自动测试','编写可重复的回归用例','提供测试命令、预期结果与失败条件','tests.md'],
    ['代码审查','独立检查现有代码与边界条件','给出文件位置、触发条件与风险','review.md'],
    ['发布准备','核对集成差异，运行测试并准备发布说明，禁止实际发布','列出分支、PR、CI 状态与待确认事项','release.md']
  ]}
};

export function batchFor(kind,project,goal,prefix,online=true) {
  if(!Object.hasOwn(templates,kind)||!project||!goal.trim()||!/^[a-zA-Z0-9_-]{1,40}$/.test(prefix))
    throw Error('请填写项目和目标，批次名限 1–40 位字母、数字、短横线或下划线。');
  const tasks=[];
  for(const [i,[title,step,check,file]] of templates[kind].rows.entries()){
    const task_id=prefix+'-'+(i+1), dir='codot-output/'+task_id, output=dir+'/'+file;
    const parents=i===5?tasks:kind==='software'&&i===4?tasks.slice(1,4):[];
    const inputs=parents.map(t=>t.track_outputs[0]);
    tasks.push({project_id:project,task_id,message_id:'plan-'+task_id,title,
      objective:goal.trim()+'。'+step+'。仅在允许范围内写入，交付记录保存到 '+output,
      assignees:['worker-'+(i%5+2)],allowed_paths:[dir],track_outputs:[output],
      deliverables:[output],acceptance:[check],require_evidence:true,
      ...(parents.length?{depends_on:parents.map(t=>t.task_id),inputs}:{}),
      ...(online?{require_online:true,require_review_online:true}:{})});
  }
  return {tasks};
}

// Never relax team assignments, custom timeout policies or hard constraints
// silently. The second alternative is explicitly selected before export.
export function alternatives(batch,project) {
  if(!Array.isArray(batch?.tasks)||!batch.tasks.length||batch.tasks.some(t=>!t||t.project_id!==project))
    throw Error('请使用包含 tasks 数组的批次，每项 project_id 必须与当前项目一致。');
  const tasks=batch.tasks.map(t=>{
    if(!Array.isArray(t.assignees)||t.assignees.length!==1||t.assignees[0]==='auto'||t.pin_timeout_min||t.preferred_seat)return t;
    const {assignees,...rest}=t;
    return {...rest,preferred_seat:assignees[0]};
  });
  return [{tasks:batch.tasks},{tasks}];
}

export function planStats(plan){
  const assigned=plan.tasks.filter(t=>t.status==='ASSIGNED');
  const online=plan.seats.filter(s=>s.connected);
  return {assigned:assigned.length,online:online.length,
    offline:assigned.filter(t=>t.assignees.some(id=>!online.some(s=>s.id===id))).length,
    noReviewer:assigned.filter(t=>!t.available_review_candidates.some(id=>
      online.some(s=>s.id===id&&s.free))).length};
}

export function planAdvice(a,b){
  if(!a?.enabled||!b?.enabled)return '';
  const left=planStats(a),right=planStats(b);
  if(!left.assigned&&!right.assigned)return '两份方案都要排队，请先核对在线席位、依赖和资源冲突。';
  if(!left.noReviewer&&left.assigned&&right.noReviewer)
    return '方案 A 保留了在线首验候选。方案 B 若要边做边审，可降低模拟上限再预演。';
  if(left.noReviewer&&right.noReviewer)return '两份方案都有任务暂缺在线首验候选，可尝试降低并发或接入独立审核席。';
  if(right.assigned>left.assigned&&!right.offline&&!right.noReviewer)
    return '方案 B 首轮可多派 '+(right.assigned-left.assigned)+' 项，并保留在线首验候选。请核对改派范围。';
  if(left.assigned===right.assigned&&!left.offline&&!left.noReviewer)
    return '两份方案首轮可派数量相同，沿用原计划即可保留在线首验候选。';
  return '请逐项核对执行席与首验候选，离线投递仍需等待接单。';
}
