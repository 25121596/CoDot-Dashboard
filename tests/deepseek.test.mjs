import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {deepseek} from '../src/adapters/deepseek.mjs';

const config={dataDir:'isolated-test-install'};
const request_id='test-review.r2';
const dsh={provider:'dsh',request_id,allow_remote:true,text:'ping'};
const r1={provider:'r1',model:'deepseek-r1:1.5b',text:'only the selected text'};
const run=(args,enabled=true,authorized=true)=>deepseek('ask',args,config,async()=>({codot_enabled:enabled,authorized}));
const status=(args)=>deepseek('status',args,config);
function env(t,key,value){
  const previous=process.env[key];
  if(value===undefined)delete process.env[key];else process.env[key]=value;
  t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous});
}
async function listen(t,handle) {
  const calls=[];
  const server=http.createServer(async(req,res)=>{
    let data='';
    for await(const chunk of req)data+=chunk;
    const body=data?JSON.parse(data):null;
    calls.push({path:req.url,body,auth:req.headers.authorization});
    const result=handle(body,req,res);
    if(!res.writableEnded)res.end(JSON.stringify(result));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close()});
  return {calls,url:'http://127.0.0.1:'+server.address().port};
}

const frame=(id,result)=>({jsonrpc:'2.0',id,result:{isError:!result.ok,content:[{type:'text',text:JSON.stringify(result)}]}});
const bind=(t,url)=>env(t,'DSH_CODEX_BRIDGE_URL',url+'/codex-bridge/secret-sample/mcp');

test('MCP recovers an asynchronous DSH answer after restart through data directory aliases without leaking credentials',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-dsh-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const bridge=path.join(dir,'.dsh','codex-bridge');
  fs.mkdirSync(bridge,{recursive:true});
  let id;
  const {url,calls}=await listen(t,(body,req)=>{
    if(req.url==='/api/health')return {ok:true,authorized:req.headers.authorization==='Bearer synthetic-relay-token',codot_enabled:true};
    if(body.params.name==='dsh_send_message'){
      id=body.params.arguments.task_id;
      return frame(body.id,{ok:true,status:'running',task_id:id,delivered:true});
    }
    return frame(body.id,{ok:true,link:{sessionId:'private-session'},recent:[{text:'private-history'}],
      task:{id,direction:'to_harness',status:'completed',result:'late answer'}});
  });
  const port=new URL(url).port;
  const state={port:Number(port),token:'synthetic-bridge-token'};
  fs.writeFileSync(path.join(bridge,'state.json'),'\uFEFF'+JSON.stringify(state));
  const entry=path.resolve(import.meta.dirname,'../src/cli.mjs');
  const execute=promisify(execFile);
  // Each request starts a new process. Only the fake bridge retains the answer.
  const rpc=async(dataDir,action,args)=>{
    const request=execute(process.execPath,[entry,'mcp'],{cwd:dir,windowsHide:true,timeout:15000,env:{
      HOME:dir,USERPROFILE:dir,CODEX_HOME:dir,TMP:dir,TEMP:dir,TMPDIR:dir,LOCALAPPDATA:dir,APPDATA:dir,
      CODOT_PORT:port,CODOT_DATA_DIR:dataDir,CODOT_TOKEN:'synthetic-relay-token',
    }});
    request.child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'codot_deepseek_'+action,arguments:args}})+'\n');
    const {stdout,stderr}=await request;
    assert.doesNotMatch(stdout+stderr,/synthetic-bridge-token|synthetic-relay-token|private-session|private-history/);
    const response=JSON.parse(stdout);
    assert.equal(response.id,1);
    assert.ok(!response.result.isError,response.result.content[0].text);
    return JSON.parse(response.result.content[0].text);
  };
  const data=path.join(dir,'data');
  const alias=path.join(dir,'alias');
  const lookup={provider:'dsh',request_id};
  assert.deepEqual(await rpc(data,'ask',{...dsh,timeout_seconds:0}),{...lookup,status:'running',check_status:true});
  fs.symlinkSync(data,alias,process.platform==='win32'?'junction':'dir');
  const answer={...lookup,status:'completed',answer:'late answer'};
  const aliases=[alias];
  if(process.platform==='win32')aliases.push(path.join(dir,'DATA'));
  for(const name of aliases)assert.deepEqual(await rpc(name,'status',lookup),answer);
  assert.deepEqual(await rpc(path.join(dir,'other'),'status',lookup),{...lookup,status:'unknown_task'});
  const [initial,preflight,send,...reads]=calls;
  for (const health of [initial,preflight]) {
    assert.equal(health.path,'/api/health');
    assert.equal(health.auth,'Bearer synthetic-relay-token');
    assert.equal(health.body,null);
  }
  assert.equal(send.body.params.name,'dsh_send_message');
  assert.deepEqual(send.body.params.arguments,{task_id:id,text:dsh.text});
  assert.equal(reads.length,aliases.length+1);
  for(const call of [send,...reads]){
    assert.equal(call.path,'/codex-bridge/synthetic-bridge-token/mcp');
    assert.equal(call.auth,undefined);
  }
  for(const read of reads)assert.equal(read.body.params.name,'dsh_status');
  for(const read of reads.slice(0,-1))assert.deepEqual(read.body.params.arguments,{task_id:id});
  assert.notEqual(reads.at(-1).body.params.arguments.task_id,id);
});

test('pausing while resolving a local tag prevents subsequent delivery',async t=>{
  let enabled=true;
  const {url,calls}=await listen(t,()=>{
    enabled=false;
    return {models:[{name:r1.model}]};
  });
  env(t,'CODOT_R1_ENDPOINT',url+'/api/chat');
  await assert.rejects(deepseek('ask',r1,config,()=>({codot_enabled:enabled,authorized:true})),/OFF/);
  assert.deepEqual(calls.map(c=>c.path),['/api/tags']);
});

test('MCP cancellation during tag discovery stops the request and leaves the channel open',{timeout:15000},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-cancel-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const arrived=Promise.withResolvers();
  const paths=[];
  const server=http.createServer((req,res)=>{
    paths.push(req.url);
    if (req.url==='/api/tags')return arrived.resolve(res);
    res.end(JSON.stringify({authorized:true,codot_enabled:true}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const port=String(server.address().port);
  const entry=path.resolve(import.meta.dirname,'../src/cli.mjs');
  const child=spawn(process.execPath,[entry,'mcp'],{cwd:dir,windowsHide:true,env:{
    HOME:dir,USERPROFILE:dir,CODEX_HOME:dir,LOCALAPPDATA:dir,APPDATA:dir,CODOT_DATA_DIR:dir,
    CODOT_PORT:port,CODOT_R1_ENDPOINT:'http://127.0.0.1:'+port+'/api/chat'}});
  const ended=once(child,'close');
  t.after(()=>child.kill());
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const send=frame=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...frame})+'\n');
  send({id:10,method:'tools/call',params:{name:'codot_deepseek_ask',arguments:r1}});
  const tags=await arrived.promise;
  send({method:'notifications/cancelled',params:{requestId:10}});
  send({id:11,method:'ping'});
  assert.equal(JSON.parse((await lines.next()).value).id,11);
  tags.end(JSON.stringify({models:[{name:r1.model}]}));
  child.stdin.end();
  assert.equal((await ended)[0],0);
  assert.ok((await lines.next()).done);
  assert.deepEqual(paths,['/api/health','/api/tags']);
});

test('DSH uses a stable ID and reads a late answer without resending or exposing bridge history',async t=>{
  let id;
  const {url,calls}=await listen(t,req=>{
    const args=req.params.arguments;
    if(req.params.name==='dsh_ask'){
      id=args.task_id;
      return frame(req.id,{ok:false,status:'timeout',task_id:id,error:'private diagnostic'});
    }
    return frame(req.id,{ok:true,link:{sessionId:'private-session'},pending:1,
      recent:[{id:'private-task'}],task:{id,direction:'to_harness',status:'completed',result:'answer',progress:'private'}});
  });
  bind(t,url);
  const sent=await run(dsh);
  assert.deepEqual(sent,{provider:'dsh',request_id,status:'timeout',check_status:true});
  assert.match(id,/^codot\.[a-f0-9]+\.test-review\.r2$/);
  assert.equal(calls[0].body.params.arguments.text,'ping');
  assert.deepEqual(await status({provider:'dsh'}),{provider:'dsh',linked:true,status:'busy'});
  assert.deepEqual(await status({provider:'dsh',request_id}),{provider:'dsh',request_id,status:'completed',answer:'answer'});
  assert.equal(calls[2].body.params.arguments.task_id,id);
  assert.equal((await status({provider:'dsh',request_id:'different'})).status,'unknown_task');
  assert.equal(calls.filter(c=>c.body.params.name!=='dsh_status').length,1);
});

test('DSH returns immediate and asynchronous receipts and never retries on busy, paused or malformed responses',async t=>{
  let state='completed';
  const {url,calls}=await listen(t,req=>state==='broken'?{error:'secret-sample'}:
    frame(req.id,{ok:['running','completed'].includes(state),delivered:['running','completed'].includes(state),
      task_id:req.params.arguments.task_id,reply:'reply',status:state,error:'secret-sample'}));
  bind(t,url);
  assert.equal((await run(dsh)).answer,'reply');
  state='running';
  assert.equal((await run({...dsh,timeout_seconds:0})).status,'running');
  assert.equal(calls.at(-1).body.params.name,'dsh_send_message');
  for (state of ['busy','paused','not_delivered','conflict']){
    assert.deepEqual(await run(dsh),{provider:'dsh',request_id,status:state,delivered:false});
  }
  state='broken';
  assert.deepEqual(await run(dsh),{provider:'dsh',request_id,status:'unknown',check_status:true});
  assert.equal(calls.length,7);
});

test('invalid authorization, address, model, ID and disabled mode fail before sending',async t=>{
  const {url,calls}=await listen(t,()=>({}));
  bind(t,url);
  env(t,'CODOT_R1_ENDPOINT',url+'/api/chat');
  for(const job of [dsh,r1])await assert.rejects(run(job,false),/OFF/);
  for(const job of [{...dsh,allow_remote:'false'},{...dsh,model:'r1'},{...dsh,request_id:'1\n2'},
    {...dsh,timeout_seconds:-1},{...r1,model:'bad model\nid'},{...r1,model:''},{...r1,model:'../escape'},{...r1,model:'foo/../bar'},{...r1,text:' '},{...r1,endpoint:'untrusted'}])
    await assert.rejects(run(job));
  env(t,'DSH_CODEX_BRIDGE_URL','https://example.invalid/codex-bridge/example/mcp');
  await assert.rejects(run(dsh),/loopback/);
  env(t,'CODOT_R1_ENDPOINT','https://example.invalid/v1/chat/completions');
  env(t,'CODOT_R1_ALLOW_REMOTE',undefined);
  await assert.rejects(run({...r1,allow_remote:true}),/HTTPS/);
  env(t,'CODOT_R1_ALLOW_REMOTE','1');
  await assert.rejects(run(r1),/allow_remote/);
  assert.equal((await status({provider:'r1'})).verified,false);
  assert.equal(calls.length,0);
});

test('loopback R1 uses a local installed tag and reports only the final answer and usage',async t=>{
  const {url,calls}=await listen(t,(b,req)=>req.url==='/api/tags'?{models:[{name:r1.model},{name:'deepseek-v4.1-flash'},
    {name:'deepseek-r1:cloud',remote_host:'external'},{name:'deepseek-v4.1-flash:cloud',remote_model:'cloud'}]}:
    {model:b.model,message:{content:b.model===r1.model?'<think>internal</think>answer':'answer',thinking:'internal'},prompt_eval_count:4,eval_count:2});
  env(t,'CODOT_R1_ENDPOINT',url+'/api/chat');
  env(t,'CODOT_R1_API_KEY','not-an-ollama-credential');
  assert.deepEqual((await status({provider:'r1'})).models,[r1.model,'deepseek-v4.1-flash']);
  await assert.rejects(run({...r1,model:'deepseek-r1:cloud'}),/unavailable/);
  await assert.rejects(run({...r1,model:'deepseek-v4.1-flash:cloud'}),/unavailable/);
  const answer=await run(r1);
  const flash=await run({...r1,model:'deepseek-v4.1-flash'});
  assert.equal(flash.answer,'answer');
  assert.equal(flash.model,'deepseek-v4.1-flash');
  assert.equal(answer.answer,'answer');
  assert.equal(answer.total_tokens,6);
  assert.equal(answer.model,r1.model);
  assert.equal(calls.filter(c=>c.path==='/api/chat').length,2);
  assert.deepEqual(calls.at(-1).body.messages,[{role:'user',content:r1.text}]);
  assert.equal(calls.at(-1).auth,undefined);
});

test('Ollama R1 rejects a missing or changed model and partial answers even on HTTP success',async t=>{
  let reply;
  const {url}=await listen(t,(_,req)=>req.url==='/api/tags'?{models:[{name:r1.model}]}:reply);
  env(t,'CODOT_R1_ENDPOINT',url+'/api/chat');
  const partial={message:{content:'partial'},done:true};
  for(reply of [partial,{...partial,model:'another'}])await assert.rejects(run(r1),/Unexpected response model/);
  for(const failure of [{error:'interrupted'},{done_reason:'error'},{done:false}]){
    reply={...partial,model:r1.model,...failure};
    await assert.rejects(run(r1),/generation error|did not finish normally/i);
  }
});

test('R1 chat-completions validates the returned ID, never forwards credentials on redirect and hides reasoning',async t=>{
  let reply={model:'deepseek-ai/DeepSeek-R1',choices:[{message:{reasoning_content:'internal',content:'answer'},finish_reason:'stop'}]};
  const {url,calls}=await listen(t,(body,req,res)=>{
    if(!reply)res.writeHead(302,{Location:'/unexpected'});
    return reply;
  });
  env(t,'CODOT_R1_ENDPOINT',url+'/v1/chat/completions');
  env(t,'CODOT_R1_API_KEY','fixture');
  const job={...r1,model:reply.model};
  const a=await run(job);
  assert.equal(a.answer,'answer');
  assert.equal(a.total_tokens,null);
  assert.equal(JSON.stringify(a).includes('internal'),false);
  assert.equal(calls[0].auth,'Bearer fixture');
  reply.choices[0].finish_reason='length';
  await assert.rejects(run(job),/token limit/);
  reply.model='another';
  await assert.rejects(run(job),/Unexpected response model/);
  delete reply.model;
  await assert.rejects(run(job),/Unexpected response model/);
  reply=null;
  await assert.rejects(run(job),/connection failed/);
  assert.equal(calls.length,5);
});

test('deepseek ask fails closed when /api/health does not confirm authorization',async t=>{
  let reached=false;
  const {url}=await listen(t,()=>{reached=true;return {models:[{name:r1.model}]};});
  env(t,'CODOT_R1_ENDPOINT',url+'/api/chat');
  await assert.rejects(deepseek('ask',r1,config,async()=>({ok:true,codot_enabled:true})),/UNAUTHORIZED/);
  await assert.rejects(deepseek('ask',r1,config,async()=>({ok:true,authorized:false,codot_enabled:true})),/UNAUTHORIZED/);
  assert.equal(reached,false);
});

test('direct adapter preserves literal think tags for generic models while still stripping R1 thinking',async t=>{
  const content='<think>literal</think> example';
  const {url}=await listen(t,b=>({model:b.model,choices:[{message:{content},finish_reason:'stop'}]}));
  env(t,'CODOT_R1_ENDPOINT',url+'/v1/chat/completions');
  const generic=await run({...r1,model:'translator'});
  assert.equal(generic.answer,content);
  const flash=await run({...r1,model:'deepseek-v4.1-flash'});
  assert.equal(flash.answer,content);
  const reasoning=await run({...r1,model:'deepseek-r1:1.5b'});
  assert.equal(reasoning.answer,'example');
});
