import {createHash,randomUUID} from 'node:crypto';
import {readFile,realpath} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Only talk to the bridge installed by this OS user. Never accept a target
// from tool arguments, a project, spool data or model-generated instructions.
async function endpoint() {
  let target=process.env.DSH_CODEX_BRIDGE_URL;
  if (!target) {
    try {
      const file=path.join(os.homedir(),'.dsh','codex-bridge','state.json');
      const {port,token}=JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
      if (!Number.isInteger(port)||port<1||port>65535||typeof token!=='string'||!/^[\w-]+$/.test(token)) throw Error();
      target='http://127.0.0.1:'+port+'/codex-bridge/'+token+'/mcp';
    } catch { throw Error('DSH bridge unavailable. Start the local bridge or set DSH_CODEX_BRIDGE_URL.'); }
  }
  let url;
  try { url=new URL(target); } catch { throw Error('Invalid DSH loopback address'); }
  if (url.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(url.hostname)||
      url.username||url.password||url.search||url.hash||!/^\/codex-bridge\/[\w-]+\/mcp$/.test(url.pathname))
    throw Error('Expected a loopback DSH MCP endpoint');
  return url;
}

function rpc(url,name,args,timeout,cancel) {
  const id=randomUUID();
  const body=JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}});
  // Direct, bounded, one-shot HTTP. No proxy, redirects or delivery retries.
  return new Promise((resolve,reject)=>{
    const deadline=AbortSignal.timeout(timeout);
    const req=http.request(url,{method:'POST',agent:false,signal:cancel?AbortSignal.any([cancel,deadline]):deadline,
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},async res=>{
      try {
        if(res.statusCode!==200) throw Error();
        const chunks=[];
        let size=0;
        for await (const chunk of res) {
          size+=chunk.length;
          if(size>1024*1024) throw Error();
          chunks.push(chunk);
        }
        const frame=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(frame?.id!==id||frame.jsonrpc!=='2.0'||frame.error)throw Error();
        const item=frame.result?.content?.find(c=>c.type==='text');
        const data=JSON.parse(item.text);
        if(typeof data?.ok!=='boolean'||(data.ok&&frame.result.isError)) throw Error();
        resolve(data);
      } catch {
        res.destroy();
        reject(Error('Invalid DSH response'));
      }
    });
    req.on('error',()=>reject(Error('DSH bridge unavailable or timed out')));
    req.end(body);
  });
}

function completed(request_id,reply) {
  if (typeof reply!=='string'||!reply.trim()||Buffer.byteLength(reply)>96000)
    throw Error('Missing or oversized DSH answer');
  return {provider:'dsh',request_id,status:'completed',answer:reply};
}

const states=new Set(['running','paused','busy','timeout','conflict','failed','cancelled','not_delivered','unknown_task']);
export async function harness(action,{request_id,text,timeout_seconds=25,allow_remote,model},config,checkEnabled) {
  const ask=action==='ask';
  if(model!==undefined) throw Error('DSH uses the linked session. Use provider r1 to pin a model.');
  if(ask||request_id!==undefined) {
    if(typeof request_id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(request_id))
      throw Error('Use a stable DSH request_id (1-96 ASCII letters, digits, dots, colons, dashes or underscores)');
  }
  if(ask && allow_remote!==true) throw Error('The linked Harness may use remote processing. Explicit allow_remote=true is required.');
  if(ask && timeout_seconds!==0 && (!Number.isInteger(timeout_seconds)||timeout_seconds<5||timeout_seconds>100))
    throw Error('Use 0 for async delivery or 5–100 seconds for DSH');
  const url=await endpoint();
  // Namespace IDs across installations. Status never reveals unrelated tasks,
  // session IDs, inbox text, credentials, or the bridge's recent history.
  const dir=await realpath(config.dataDir).catch(()=>path.resolve(config.dataDir));
  const scope=createHash('sha256').update(process.platform==='win32'?dir.toLowerCase():dir).digest('hex').slice(0,16);
  const task_id=request_id && 'codot.'+scope+'.'+request_id;
  const base={provider:'dsh',request_id};
  if(!ask) {
    const response=await rpc(url,'dsh_status',task_id?{task_id}:{},5000,config.signal);
    if(!response.ok) throw Error('DSH status unavailable');
    const linked=!!response.link?.sessionId;
    if(!task_id) return {provider:'dsh',linked,status:response.paused?'paused':
      response.pending?'busy':linked?'ready':'unlinked'};
    const t=response.task;
    if(!t||t.id!==task_id||t.direction!=='to_harness') return {...base,status:'unknown_task'};
    if(t.status==='completed') return completed(request_id,t.result);
    return {...base,status:states.has(t.status)?t.status:'unknown'};
  }
  const wait=timeout_seconds!==0;
  await checkEnabled();
  let result;
  try {
    result=await rpc(url,wait?'dsh_ask':'dsh_send_message',
      {task_id,text,...(wait?{timeout_seconds}:{})},(wait?timeout_seconds:5)*1000+3000,config.signal);
  } catch {
    // The network can fail after the bridge accepted the request.
    return {...base,status:'unknown',check_status:true};
  }
  if(result.ok && result.task_id===task_id && result.status==='completed')return completed(request_id,result.reply);
  if(result.delivered===false) return {...base,status:states.has(result.status)?result.status:'not_delivered',delivered:false};
  const status=result.task_id===task_id && states.has(result.status)?result.status:'unknown';
  return {...base,status,check_status:['timeout','running','unknown'].includes(status)};
}
