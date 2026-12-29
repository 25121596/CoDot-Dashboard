import {harness} from './dsh.mjs';
import {postCompletion,readJsonResponse} from './model.mjs';

const validModel=name=>typeof name==='string' && name.length<=100 && !name.includes('..') && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(name);

function target() {
  let url;
  try { url=new URL(process.env.CODOT_R1_ENDPOINT||'http://127.0.0.1:11434/api/chat'); }
  catch { throw Error('Invalid CODOT_R1_ENDPOINT'); }
  const remote=!['127.0.0.1','[::1]'].includes(url.hostname);
  const protocol=url.pathname==='/api/chat'?'ollama':'chat';
  if (url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol)||
      (protocol==='chat'&&!url.pathname.endsWith('/chat/completions')) ||
      (remote && (url.protocol!=='https:'||process.env.CODOT_R1_ALLOW_REMOTE!=='1')))
    throw Error('Use a loopback model endpoint or explicitly enabled HTTPS without inline credentials');
  return {endpoint:url.href,remote,protocol};
}

const deadline=(ms,signal)=>signal ? AbortSignal.any([signal,AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

async function reasoning(action,{model,text,timeout_seconds=90,allow_remote},checkEnabled,cancel) {
  const profile=target();
  const {remote,protocol,endpoint}=profile;
  const meta={provider:'r1',remote,protocol};
  if(action==='status') {
    // Discovery never sends credentials, text or requests to external hosts.
    if(remote||protocol!=='ollama')return {...meta,status:'configured',verified:false};
    try {
      const response=await fetch(new URL('/api/tags',endpoint),{redirect:'error',signal:deadline(3000,cancel)});
      const listing=await readJsonResponse(response);
      const models=listing.models.filter(m=>!m.remote_host && !m.remote_model)
        .map(m=>m.name).filter(validModel);
      return {...meta,status:models.length?'ready':'model_missing',models};
    } catch { return {...meta,status:'unreachable'}; }
  }
  if(!validModel(model))throw Error('Specify an exact valid model ID, e.g. deepseek-v4.1-flash or deepseek-r1:1.5b');
  if(remote && allow_remote!==true)throw Error('Remote processing needs explicit allow_remote=true');
  if(!Number.isInteger(timeout_seconds)||timeout_seconds<1||timeout_seconds>300)
    throw Error('Direct model timeout_seconds must be an integer from 1 to 300');
  const signal=deadline(timeout_seconds*1000,cancel);
  const headers={'Content-Type':'application/json'};
  if(protocol==='chat' && process.env.CODOT_R1_ENDPOINT && process.env.CODOT_R1_API_KEY)
    headers.Authorization='Bearer '+process.env.CODOT_R1_API_KEY;
  const body={model,messages:[{role:'user',content:text}],stream:false};
  if(protocol==='ollama'){
    // A loopback Ollama service can itself proxy cloud-only models. Require
    // an installed local tag before sending user content to the local API.
    if(!remote) {
      const {models=[]}=await reasoning('status',{},checkEnabled,signal);
      if(!models.includes(model))throw Error('Exact local model unavailable. Check codot_deepseek_status.');
      await checkEnabled(); // The operator may have paused during tag discovery.
    }
    body.options={num_predict:4096};
  } else body.max_tokens=4096;
  const r=await postCompletion({...profile,model},headers,body,signal);
  const input=r.usage?.prompt_tokens??r.prompt_eval_count;
  const output=r.usage?.completion_tokens??r.eval_count;
  const tokens=r.usage?.total_tokens??(Number.isSafeInteger(input)&&input>=0&&Number.isSafeInteger(output)&&output>=0?input+output:null);
  return {...meta,status:'completed',model,answer:r.text,
    total_tokens:Number.isSafeInteger(tokens)&&tokens>=0?tokens:null};
}

// An explicit conversation is a client operation, never a relay side effect.
// It cannot approve work, run local commands, or attach workspace files.
export async function deepseek(action,args,config,health) {
  if(!['status','ask'].includes(action)||!['r1','dsh'].includes(args?.provider))throw Error('Choose provider r1 or dsh');
  const allowed=action==='ask'?['provider','request_id','model','text','timeout_seconds','allow_remote']:['provider','request_id'];
  if(Object.keys(args).some(key=>!allowed.includes(key)))throw Error('Unsupported DeepSeek argument');
  if(args.provider==='r1' && args.request_id!==undefined)throw Error('request_id is only available for DSH');
  const checkEnabled=async()=>{
    config.signal?.throwIfAborted();
    const state = await health();
    if(state?.authorized!==true)throw Error('UNAUTHORIZED: valid local CoDot token required.');
    if(state?.codot_enabled!==true)throw Error('CoDot is OFF. No message sent.');
    config.signal?.throwIfAborted();
  };
  if(action==='ask'){
    if(typeof args.text!=='string'||!args.text.trim()||Buffer.byteLength(args.text)>32768)
      throw Error('Supply text between 1 and 32768 UTF-8 bytes');
    await checkEnabled();
  }
  return args.provider==='dsh'?harness(action,args,config,checkEnabled):reasoning(action,args,checkEnabled,config.signal);
}
