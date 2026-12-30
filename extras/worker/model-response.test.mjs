import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runWorker} from './worker.mjs';

test('the worker blocks unfinished and malformed answers without publishing response fragments',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codot-model-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const profile=path.join(dir,'profile.json');
  const model='sample';
  fs.writeFileSync(profile,JSON.stringify({model,protocol:'chat',max_tokens:100,
    endpoint:'http://127.0.0.1/v1/chat/completions'}));
  let reply;
  t.mock.method(globalThis,'fetch',async()=>new Response(reply));
  const message={content:'private draft'};
  for(reply of [
    'private diagnostic: broken JSON',
    Buffer.concat([Buffer.from('{"choices":[{"message":{"content":"private'),Buffer.from([0xff]),Buffer.from('"}}]}')]),
    JSON.stringify({choices:[{message,finish_reason:null}]}),
    JSON.stringify({choices:[{message:{...message,tool_calls:[{id:'call-1'}]}}]}),
    JSON.stringify({choices:[{message:{...message,function_call:{name:'lookup'}}}]}),
  ]){
    const messages=[];
    const job={id:'A',revision:1,status:'ASSIGNED',objective:'sample'};
    const api=async(method,route,args)=>{
      if(route==='/api/pulse')return {session:'test',enabled:true,job};
      assert.equal(route,'/api/messages');
      messages.push(args);
      if(args.type==='ACK')job.status='RUNNING';
      return {task:job};
    };
    await runWorker(api,{profile,agent:'worker-2',once:true});
    assert.deepEqual(messages.map(m=>m.type),['ACK','BLOCKED']);
    assert.doesNotMatch(JSON.stringify(messages),/private/);
    assert.equal(messages[1].payload.block_kind,'ERROR');
  }
});
