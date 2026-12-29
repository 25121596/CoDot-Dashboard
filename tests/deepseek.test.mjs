import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {deepseek} from '../src/adapters/deepseek.mjs';

const config={dataDir:'isolated-test-install'};
const request_id='test-review.r2';
const dsh={provider:'dsh',request_id,allow_remote:true,text:'ping'};
const r1={provider:'r1',model:'deepseek-r1:1.5b',text:'only the selected text'};
const run=(args,enabled=true)=>deepseek('ask',args,config,async()=>({codot_enabled:enabled}));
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
    {...dsh,timeout_seconds:-1},{...r1,model:'deepseek-reasoner'},{...r1,text:' '},{...r1,endpoint:'untrusted'}])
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
  const {url,calls}=await listen(t,(b,req)=>req.url==='/api/tags'?{models:[{name:r1.model},{name:'another'},
    {name:'deepseek-r1:cloud',remote_host:'external'}]}:
    {model:b.model,message:{content:'<think>internal</think>answer',thinking:'internal'},prompt_eval_count:4,eval_count:2});
  env(t,'CODOT_R1_ENDPOINT',url+'/api/chat');
  env(t,'CODOT_R1_API_KEY','not-an-ollama-credential');
  assert.deepEqual((await status({provider:'r1'})).models,[r1.model]);
  await assert.rejects(run({...r1,model:'deepseek-r1:cloud'}),/unavailable/);
  const answer=await run(r1);
  assert.equal(answer.answer,'answer');
  assert.equal(answer.total_tokens,6);
  assert.equal(answer.model,r1.model);
  assert.equal(calls.filter(c=>c.path==='/api/chat').length,1);
  assert.deepEqual(calls.at(-1).body.messages,[{role:'user',content:r1.text}]);
  assert.equal(calls.at(-1).auth,undefined);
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
