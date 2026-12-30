import assert from 'node:assert/strict';
import test from 'node:test';
import {postCompletion,readJsonResponse} from '../src/adapters/model.mjs';

for(const protocol of ['chat','ollama'])test(protocol+' accepts only a final text reply',async t=>{
  const profile={protocol,model:'sample',endpoint:'http://127.0.0.1'};
  let reply;
  t.mock.method(globalThis,'fetch',async()=>Response.json(reply));
  const ask=()=>postCompletion(profile,{},{});
  const complete=(flags={},fields={})=>{
    const message={content:'answer',...fields};
    return protocol==='chat'?{model:profile.model,choices:[{message,...flags}]}:
      {model:profile.model,message,...flags};
  };
  const stop=protocol==='chat'?{finish_reason:'stop'}:{done:true,done_reason:'stop'};
  const incomplete=protocol==='chat'?[{finish_reason:null},{finish_reason:''}]:
    [{done:null},{done:'false'},{done:true,done_reason:''}];
  for(const flags of incomplete){
    reply=complete(flags);
    await assert.rejects(ask(),/did not finish normally/);
  }
  for(const fields of [{tool_calls:[{id:'call-1'}]},{function_call:{name:'lookup'}}]){
    reply=complete(stop,fields);
    await assert.rejects(ask(),/did not finish normally/);
  }
  // Some compatible servers omit end markers on non-streaming replies.
  for(const flags of [stop,{}]){
    reply=complete(flags,{tool_calls:[],function_call:null});
    assert.equal((await ask()).text,'answer');
  }
});

test('model JSON rejects damaged UTF-8 without leaking the payload or corrupting valid text',async()=>{
  const damaged=Buffer.concat([Buffer.from('{"answer":"private-'),Buffer.from([0xff]),Buffer.from('"}')]);
  for(const response of [new Response(damaged),new Response(null,{status:204}),new Response('private-input')])
    await assert.rejects(readJsonResponse(response),{message:'Invalid model response'});
  const data={answer:'示例 ✅'};
  assert.deepEqual(await readJsonResponse(Response.json(data)),data);
});
