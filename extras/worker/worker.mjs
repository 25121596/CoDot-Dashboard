import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

// No tool execution. A remote model receives only the objective.
export function readProfile(file) {
  const p=JSON.parse(fs.readFileSync(file,'utf8'));
  const url=new URL(p.endpoint);
  const remote=!['127.0.0.1','[::1]'].includes(url.hostname);
  if(url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol)
    || (remote&&(p.allow_remote!==true || url.protocol!=='https:')))throw Error('Use loopback or explicitly enabled HTTPS');
  if(!['ollama','chat'].includes(p.protocol)||!p.model||p.model==='native'||
    !Number.isSafeInteger(p.max_tokens)||p.max_tokens<1||p.max_tokens>16384)
    throw Error('Specify protocol, exact model and max_tokens (1–16384)');
  if(p.api_key_env && !process.env[p.api_key_env])throw Error('Missing model credential environment variable');
  if(p.effort && p.protocol!=='chat')throw Error('Explicit effort requires chat protocol');
  for(const rate of [p.input_usd_per_million,p.output_usd_per_million])
    if(rate!=null&&(!Number.isFinite(rate)||rate<0))throw Error('Invalid token price');
  if(p.images_by_task&&!p.image_root)throw Error('Missing local image directory');
  if(p.image_root){
    if(remote||!path.isAbsolute(p.image_root)||!fs.statSync(p.image_root).isDirectory())
      throw Error('Image directory requires an absolute folder and a local endpoint');
    p.image_root=fs.realpathSync(p.image_root);
  }
  return {...p,remote};
}

const MAX_MODEL_JSON_BYTES = 2 * 1024 * 1024;
async function readBoundedJson(res) {
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw Error('Model HTTP ' + res.status);
  }
  if (!res.body) throw Error('Invalid model response');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_MODEL_JSON_BYTES) {
      await res.body.cancel?.().catch(() => {});
      throw Error('Model response exceeded 2 MiB limit');
    }
    chunks.push(chunk);
  }
  // SyntaxError messages can quote the model response in a BLOCKED report.
  let parsed;
  try { parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { throw Error('Invalid model response'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid model response');
  return parsed;
}

export async function generate(p,job,signal,beforeSend) {
  if(p.remote && job.allow_remote!==true)throw Error('Remote processing was not authorized');
  if(job.effort && job.effort!==p.effort)throw Error('Incompatible reasoning setting');
  const r1=/^(?:[\w.-]+\/)?deepseek-(?:r1|reasoner)(?:[-.:][\w.:-]+)?$/i.test(p.model);
  // This directory also ships on its own. A local Ollama daemon can proxy
  // hosted models, so verify the installed local tag before sending the objective.
  if(p.protocol==='ollama' && !p.remote) {
    const tags=await fetch(new URL('/api/tags',p.endpoint),{redirect:'error',signal});
    const listing=tags.ok?await readBoundedJson(tags):(await tags.body?.cancel?.().catch(()=>{}),null);
    const models=listing?.models;
    if(!Array.isArray(models)||!models.some(m=>m?.name===p.model&&!m.remote_host&&!m.remote_model))
      throw Error('Exact local model tag unavailable');
  }
  const headers={'Content-Type':'application/json'};
  if(p.api_key_env)headers.Authorization='Bearer '+process.env[p.api_key_env];
  const body={model:p.model,messages:[{role:'user',content:job.objective}],stream:false};
  if(job.images?.length){
    if(p.remote||!p.image_root)throw Error('Local images disabled');
    const images=job.images.map(x=>{
      const file=fs.realpathSync(path.resolve(job.workspace,x.name));
      const rel=path.relative(p.image_root,file);
      if(path.isAbsolute(rel)||rel==='..'||rel.startsWith('..'+path.sep)||fs.statSync(file).size>8*1024*1024)
        throw Error('Image outside approved folder or larger than 8 MiB');
      const data=fs.readFileSync(file);
      if(createHash('sha256').update(data).digest('hex')!==x.hash)throw Error('Image changed');
      const prefix=data.subarray(0,8).toString('hex');
      const mime=prefix==='89504e470d0a1a0a'?'image/png':prefix.startsWith('ffd8ff')?'image/jpeg':null;
      if(!mime)throw Error('Expected PNG or JPEG');
      return {mime,value:data.toString('base64')};
    });
    if(p.protocol==='ollama')body.messages[0].images=images.map(x=>x.value);
    else body.messages[0].content=[{type:'text',text:job.objective},...images.map(x=>({
      type:'image_url',image_url:{url:'data:'+x.mime+';base64,'+x.value}
    }))];
  }
  if(p.protocol==='ollama')body.options={num_predict:p.max_tokens};
  else { body.max_tokens=p.max_tokens; if(p.effort)body.reasoning_effort=p.effort; }
  if(beforeSend)await beforeSend();
  signal?.throwIfAborted();
  const res=await fetch(p.endpoint,{method:'POST',redirect:'error',headers,body:JSON.stringify(body),signal});
  const r=await readBoundedJson(res);
  if((r1||r.model) && r.model!==p.model)throw Error('Unexpected response model');
  const choice=r.choices?.[0];
  if(r.done_reason==='length'||choice?.finish_reason==='length')throw Error('Generation reached token limit');
  const message=p.protocol==='ollama'?r.message:choice?.message;
  // Match the direct client without importing it in standalone distributions.
  if(r.error || (r.done!==undefined && r.done!==true) || (r.done_reason!==undefined && r.done_reason!=='stop') ||
    (choice?.finish_reason!==undefined && choice.finish_reason!=='stop') || message?.function_call!=null ||
    (message?.tool_calls!=null && (!Array.isArray(message.tool_calls)||message.tool_calls.length)))
    throw Error('Model generation failed');
  let text=message?.content;
  if(r1 && typeof text==='string')text=text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i,'');
  if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>96000||(r1&&/<\/?think>/i.test(text)))
    throw Error('Invalid or oversized model output');
  const input=r.usage?.prompt_tokens??r.prompt_eval_count,output=r.usage?.completion_tokens??r.eval_count;
  const count=n=>Number.isSafeInteger(n)&&n>=0;
  const breakdown=count(input)&&count(output);
  const usage={};
  if(count(r.usage?.total_tokens))usage.total_tokens=r.usage.total_tokens;
  else if(breakdown)usage.total_tokens=input+output;
  if(breakdown&&p.input_usd_per_million!=null&&p.output_usd_per_million!=null)
    usage.cost_usd=(input*p.input_usd_per_million+output*p.output_usd_per_million)/1e6;
  return {evidence:text,model:p.model,...(Object.keys(usage).length?{model_usage:usage}:{})};
}

export async function runWorker(api,flags) {
  const p=readProfile(flags.profile);
  const seat=flags.agent;
  if(!seat)throw Error('Specify --agent SEAT');
  let session,backoff=1000;
  const pulse=async(sleep=false)=>{
    const reply=await api('POST','/api/pulse',{seat,session,model:p.model,effort:p.effort,remote:p.remote,sleep});
    session=reply.session;
    return reply;
  };
  try {
    for(;;){
      let r;
      try{r=await pulse();backoff=1000}
      catch(err){
        if(!err.cause||flags.once)throw err;
        await delay(backoff);backoff=Math.min(15000,2*backoff);continue;
      }
      const j=r.job;
      if(!r.enabled||!j||j.status!=='ASSIGNED'){
        if(flags.once)return;
        await delay(2500);continue;
      }
      const report=(type,payload)=>api('POST','/api/messages',{task_id:j.id,revision:j.revision,type,
        from:seat,to:['commander'],payload,source:'runner'});
      const ack=await report('ACK',{model:p.model});
      if(ack.duplicate||ack.task?.status!=='RUNNING'){
        if(flags.once)return;
        continue;
      }
      const controller=new AbortController();
      let updating,stop;
      const check=async(fresh=false)=>{
        if(fresh && updating)await updating;
        if(!updating)updating=pulse().then(a=>{
          stop=a.pending_stops?.find(h=>h.seat===seat&&h.task_id===j.id&&h.revision===j.revision);
          if(!a.enabled||a.job?.id!==j.id||a.job?.revision!==j.revision||a.job.status!=='RUNNING')controller.abort();
        }).catch(()=>controller.abort()).finally(()=>{updating=null});
        return updating;
      };
      const timer=setInterval(()=>check(false),5000);
      try {
        const requested=Object.hasOwn(p.images_by_task||{},j.id)?p.images_by_task[j.id]:null;
        if(requested){
          if(p.remote||!Array.isArray(requested)||!requested.length||requested.length>4)
            throw Error('Expected one to four local images');
          const detail=await api('POST','/api/detail',{task_id:j.id});
          if(detail.task.revision!==j.revision)throw Error('Revision changed');
          j.workspace=detail.task.workspace_root;
          j.images=requested.map(name=>{
            const x=detail.inputs?.find(x=>x.name===name);
            if(!x)throw Error('Only tracked inputs are allowed');
            return x;
          });
        }
        const payload=await generate(p,j,AbortSignal.any([controller.signal,AbortSignal.timeout(300000)]),()=>check(true));
        await check(true);
        if(!controller.signal.aborted)await report('RESULT',payload);
      } catch(err) {
        await check(true);
        if(!controller.signal.aborted)await report('BLOCKED',{risks:String(err.message).slice(0,200),block_kind:'ERROR'});
      } finally {
        clearInterval(timer);
        if(updating)await updating;
        // Only this invocation knows that its request has settled and that
        // it can no longer publish a result. Never release another run.
        if(stop){
          await api('POST','/api/confirm_stopped',{task_id:j.id,revision:j.revision,
            project_id:stop.project_id,seat,from:seat,stopped:true})
            .catch(err=>console.error(`[codot-worker] confirm_stopped failed for ${j.id} r${j.revision}: ${err?.message||err}`));
        }
      }
      if(flags.once)return;
    }
  } finally {if(session)await pulse(true).catch(()=>{});}
}
