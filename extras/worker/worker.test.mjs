import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadOrCreateConfig } from '../../src/core/config.mjs';
import { runWorker, generate, readProfile } from './worker.mjs';
import { createCodotServer } from '../../src/adapters/server.mjs';
import http from 'node:http';
import { CodotService } from '../../src/core/service.mjs';
import { CodotStore } from '../../src/core/store.mjs';

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codot-sched-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = loadOrCreateConfig({
    dataDir: path.join(dir, 'data'),
    port: 0,
    workspaceRoot: workspace,
    projectId: 'art-proj',
  });
  const store = new CodotStore(config.dbPath, config);
  const service = new CodotService(config, store, {
    codexUsageOptions: { sessionsDir: path.join(dir, 'empty-sessions') },
  });
  return { dir, workspace, config, store, service };
}

function scenario(name, check) {
  test(name, async () => {
    const env = makeEnv();
    const {service:s, store:d} = env;
    const create = (task_id, seat='worker-2', extra={}) => s.createTask({
      task_id, objective:'work', assignees:[seat], allowed_paths:[task_id], ...extra,
    }).task;
    const send = (type, payload={}, revision=1) => s.sendMessage({
      task_id:'A', revision, type, from:'worker-2', to:['commander'], payload,
    });
    const review = verdict => s.submitReview('A',{from:d.getTask('A').reviewer_id,verdict});
    try { await check({ ...env, s,d,create,send,review }); }
    finally { d.close(); fs.rmSync(env.dir,{recursive:true,force:true}); }
  });
}

const job=(task_id,seat='auto',extra={})=>({task_id,assignees:[seat],objective:'work',allowed_paths:[task_id],...extra});
const result=(s,task_id,from)=>s.sendMessage({task_id,revision:1,type:'RESULT',from,to:['commander'],
  payload:{artifacts:[task_id+'.png'],evidence:'checked '+task_id}});


const listen=async server=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+server.address().port;
};

async function localModel(t,reply) {
  const calls=[];
  const server=http.createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    calls.push({path:req.url,body});
    res.end(JSON.stringify(reply(req.url)));
  });
  const url=await listen(server);
  t.after(()=>{server.closeAllConnections();server.close()});
  return {url,calls};
}

for (const stage of ['/api/tags','/api/chat']) test('R1 cancellation during '+stage+' releases only its own stopped writer',async t=>{
  const {dir,service:s,store}=makeEnv();
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true})});
  const agent='worker-2',model='deepseek-r1:1.5b';
  const {url,calls}=await localModel(t,route=>{
    if(route===stage)s.cancelTask('A');
    return route==='/api/tags'?{models:[{name:model}]}:{model,message:{content:'late answer'}};
  });
  const profile=path.join(dir,'profile.json');
  fs.writeFileSync(profile,JSON.stringify({model,endpoint:url+'/api/chat',protocol:'ollama',max_tokens:200}));
  const api=async(method,route,args)=>{
    if(route==='/api/pulse')return s.runtime.pulse(args);
    if(route==='/api/messages')return s.sendMessage(args,'runner');
    if(route==='/api/confirm_stopped')return s.confirmStopped(args,'runner');
    throw Error('Unexpected route '+route);
  };
  s.createTask(job('A',agent,{model,resource_locks:['gpu']}));
  await runWorker(api,{agent,profile,once:true});
  assert.equal(store.getTask('A').status,'CANCELLED');
  assert.deepEqual(calls.map(c=>c.path),stage==='/api/tags'?['/api/tags']:['/api/tags','/api/chat']);
  assert.deepEqual(s.pendingStops(),[]);
  assert.equal(store.listMessages({type:'STOPPED'}).length,1);
  assert.equal(store.listMessages({type:'RESULT'}).length,0);
  assert.equal(store.listMessages({type:'BLOCKED'}).length,0);
});

test('the standalone worker preserves literal think tags from a generic model',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-worker-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const copy=path.join(dir,'extras','worker','worker.mjs');
  fs.mkdirSync(path.dirname(copy),{recursive:true});
  fs.copyFileSync(new URL('./worker.mjs',import.meta.url),copy);
  const worker=await import(pathToFileURL(copy).href);
  const content='<think>literal</think> is an example of tagged text.';
  const {url}=await localModel(t,()=>({model:'translator',choices:[{message:{content},finish_reason:'stop'}]}));
  const profile={endpoint:url+'/v1/chat/completions',protocol:'chat',model:'translator',max_tokens:100};
  const result=await worker.generate(profile,{objective:'Explain the markup'});
  assert.equal(result.evidence,content);
});

test('a loopback Ollama cloud tag cannot receive the worker objective',async t=>{
  for(const model of ['deepseek-r1:cloud','deepseek-v4.1-flash:cloud']){
    const {url,calls}=await localModel(t,()=>({models:[{name:model,remote_model:model,remote_host:'cloud.invalid'}]}));
    const profile={endpoint:url+'/api/chat',protocol:'ollama',model,max_tokens:100};
    await assert.rejects(generate(profile,{objective:'private text',allow_remote:false}),/local model tag unavailable/);
    assert.deepEqual(calls,[{path:'/api/tags',body:''}]);
  }
});

for(const protocol of ['ollama','chat'])test(protocol+' worker requires a verified R1 model and a complete answer',async t=>{
  const model='deepseek-r1:1.5b';
  let reply;
  const {url}=await localModel(t,path=>path==='/api/tags'?{models:[{name:model}]}:reply);
  const endpoint=url+(protocol==='ollama'?'/api/chat':'/v1/chat/completions');
  const run=()=>generate({protocol,endpoint,model,max_tokens:100},{objective:'sample'});
  const message={content:'<think>internal</think>answer'};
  const completion=reason=>protocol==='ollama'?{message,done:true,done_reason:reason}:
    {choices:[{message,finish_reason:reason}]};
  reply=completion('stop');
  await assert.rejects(run(),/Unexpected response model/);
  reply.model='different';
  await assert.rejects(run(),/Unexpected response model/);
  reply={model,...completion('error')};
  await assert.rejects(run(),/generation failed/);
  reply={model,...completion('stop'),error:'interrupted'};
  await assert.rejects(run(),/generation failed/);
  reply={model,...completion('stop')};
  assert.equal((await run()).evidence,'answer');
});

test('missing worker telemetry and pricing stay distinct from explicitly reported zero',async()=>{
  let usage;
  const model=http.createServer((req,res)=>{
    req.resume();
    res.end(JSON.stringify({choices:[{message:{content:'ok'}}],usage}));
  });
  try{
    const endpoint=await listen(model);
    const generateUsage=async profile=>(await generate({endpoint,protocol:'chat',model:'sample',max_tokens:10,
      ...profile},{objective:'test'})).model_usage;
    assert.equal(await generateUsage(),undefined);
    usage={prompt_tokens:5};
    assert.equal(await generateUsage({input_usd_per_million:1,output_usd_per_million:2}),undefined);
    usage={total_tokens:12};
    assert.deepEqual(await generateUsage({input_usd_per_million:1,output_usd_per_million:2}),{total_tokens:12});
    usage={prompt_tokens:0,completion_tokens:0};
    assert.deepEqual(await generateUsage(),{total_tokens:0});
    assert.deepEqual(await generateUsage({input_usd_per_million:0,output_usd_per_million:0}),{total_tokens:0,cost_usd:0});
  }finally{model.closeAllConnections();model.close()}
});
for(const protocol of ['chat','ollama'])scenario(protocol+' loopback runner checks authorization, returns text, sleeps and reports usage',async({s,d,config,dir,create})=>{
  const calls=[];
  const server=createCodotServer(config,s);
  const model=http.createServer(async(req,res)=>{
    if(req.url==='/api/tags'){
      res.end(JSON.stringify({models:[{name:'test'}]}));
      return;
    }
    let data='';for await(const b of req)data+=b;
    calls.push(JSON.parse(data));
    res.end(JSON.stringify({model:'test',choices:[{message:{content:'ok'}}],message:{content:'ok'},eval_count:5,prompt_eval_count:3}));
  });
  try{
    const base=await listen(server);
    const api=async(method,url,args)=>{
      const r=await fetch(base+url,{method,headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},body:JSON.stringify(args)});
      const j=await r.json();if(!r.ok)throw Error(j.message);return j;
    };
    const profile=path.join(dir,'profile.json');
    const p={endpoint:await listen(model),protocol,model:'test',max_tokens:100,input_usd_per_million:1,output_usd_per_million:2};
    fs.writeFileSync(profile,JSON.stringify({...p,endpoint:'https://example.invalid'}));
    assert.throws(()=>readProfile(profile),/HTTPS/);
    await assert.rejects(()=>generate({...p,remote:true},{objective:'private'}),/authorized/);
    fs.writeFileSync(profile,JSON.stringify(p));
    const agent='worker-2';
    assert.equal(create('A',agent,{model:'test'}).status,'QUEUED');
    s.setCodotEnabled(false);
    await runWorker(api,{profile,agent,once:true});
    assert.equal(calls.length,0);
    s.setCodotEnabled(true);
    await runWorker(api,{profile,agent,once:true});
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].messages,[{role:'user',content:'work'}]);
    assert.equal(calls[0].max_tokens??calls[0].options.num_predict,100);
    assert.equal(d.getTask('A').status,'PENDING_REVIEW');
    assert.equal(s.insights().models[0].tokens,8);
    assert.equal(s.insights().models[0].cost_usd,0.000013);
    assert.equal(s.runtime.links().get(agent).state,'SLEEPING');
  }finally{for(const x of [model,server]){x.closeAllConnections();x.close()}}
});
scenario('local visual runner requires tracked files in an explicit folder and refuses changed images',async({s,workspace,dir,create})=>{
  const seat='worker-2',model='test';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const file=path.join(workspace,'frame.png');
  fs.writeFileSync(file,png);
  const options={model,track_inputs:['frame.png']};
  assert.equal(create('A',seat,options).status,'QUEUED');
  let msg;
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const b of req)body+=b;msg=JSON.parse(body).messages[0];
    res.end(JSON.stringify({model,choices:[{message:{content:'checked'}}]}));
  });
  try{
    const p={protocol:'chat',max_tokens:30,endpoint:await listen(server),model,image_root:workspace};
    const profile=path.join(dir,'visual.json');
    fs.writeFileSync(profile,JSON.stringify({...p,images_by_task:{A:['frame.png']}}));
    const job={images:s.ledger.get('A',1)?.manifest.inputs,workspace,objective:'work'};
    const api=async(method,url,args)=>{
      if(url==='/api/pulse')return s.runtime.pulse(args);
      if(url==='/api/detail'){
        job.images=s.ledger.get('A',1).manifest.inputs;
        return {task:s.store.getTask('A'),inputs:job.images};
      }
      return s.sendMessage(args,'runner');
    };
    await runWorker(api,{profile,agent:seat,once:true});
    await assert.rejects(()=>generate({...p,image_root:path.join(dir,'data')},job),/outside/);
    await assert.rejects(()=>generate({...p,remote:true},{...job,allow_remote:true}),/disabled/);
    assert.equal(msg.content[1].image_url.url,'data:image/png;base64,'+png.toString('base64'));
    fs.appendFileSync(file,'drift');
    await assert.rejects(()=>generate(p,job),/changed/);
  }finally{server.closeAllConnections();server.close()}
});

scenario('worker bounds oversized model responses and survives transient confirm_stopped errors',async({dir,s})=>{
  const serverOversize=http.createServer((_req,res)=>res.end(JSON.stringify({model:'translator',choices:[{message:{content:'x'.repeat(2*1024*1024+64)},finish_reason:'stop'}]})));
  const url=await listen(serverOversize);
  try{
    const p={protocol:'chat',max_tokens:30,endpoint:url+'/v1/chat/completions',model:'translator'};
    await assert.rejects(()=>generate(p,{objective:'hi'}),/2 MiB/);
  }finally{serverOversize.closeAllConnections();serverOversize.close();}
  const seat='worker-2';
  const profile=path.join(dir,'p.json');
  const model='deepseek-r1:1.5b';
  const okServer=http.createServer((req,res)=>{
    if(req.url==='/api/chat'){s.cancelTask('B');res.end(JSON.stringify({model,message:{content:'done'}}));}
    else res.end(JSON.stringify({models:[{name:model}]}));
  });
  const okUrl=await listen(okServer);
  try{
    fs.writeFileSync(profile,JSON.stringify({model,endpoint:okUrl+'/api/chat',protocol:'ollama',max_tokens:100}));
    let stopAttempts=0;
    const api=async(method,route,args)=>{
      if(route==='/api/pulse')return s.runtime.pulse(args);
      if(route==='/api/messages')return s.sendMessage(args,'runner');
      if(route==='/api/confirm_stopped'){stopAttempts++;throw Error('transient 502');}
      throw Error('Unexpected route '+route);
    };
    s.createTask(job('B',seat,{model,resource_locks:['gpu']}));
    await runWorker(api,{agent:seat,profile,once:true});
    assert.equal(stopAttempts,1);
  }finally{okServer.closeAllConnections();okServer.close();}
});
