// The direct R1 client ships in the plugin, independent of the optional worker.
// Bound the entire wire response (including any hidden reasoning), then
// return only the answer. Never include the URL, key or error body in logs.
export async function readJsonResponse(response,limit=2*1024*1024) {
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{});
    throw Error('Model HTTP '+response.status);
  }
  if (!response.body) throw Error('Invalid model response');
  const chunks=[];
  let size=0;
  for await (const chunk of response.body) {
    size+=chunk.length;
    if (size>limit) throw Error('Oversized model response');
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { throw Error('Invalid model response'); }
}

export async function postCompletion({endpoint,model,protocol},headers,body,signal) {
  let response;
  try {
    response=await fetch(endpoint,{method:'POST',redirect:'error',headers,body:JSON.stringify(body),signal});
  } catch {
    throw Error(signal?.aborted?'Generation interrupted or timed out':'Model connection failed');
  }
  const r=await readJsonResponse(response);
  if (r?.error) throw Error('Model reported a generation error');
  if (r?.model!==model) throw Error('Unexpected response model');
  const choice=r?.choices?.[0];
  const message=protocol==='ollama'?r.message:choice?.message;
  const answer=message?.content;
  if (r?.done_reason==='length'||choice?.finish_reason==='length') throw Error('Generation reached token limit');
  // A missing marker is allowed for compatible servers. An explicit unfinished
  // response or a request for tool execution is never a final text answer.
  if ((r.done!==undefined && r.done!==true) || (r.done_reason!==undefined && r.done_reason!=='stop') ||
      (choice?.finish_reason!==undefined && choice.finish_reason!=='stop') || message?.function_call!=null ||
      (message?.tool_calls!=null && (!Array.isArray(message.tool_calls)||message.tool_calls.length)))
    throw Error('Generation did not finish normally');
  // Older local reasoning adapters put thinking inside a tagged content block;
  // preserve literal <think> markup from generic models to match extras/worker.
  const reasoningModel=/^(?:[\w.-]+\/)?deepseek-(?:r1|reasoner)(?:[-.:][\w.:-]+)?$/i.test(model);
  const raw=typeof answer==='string'?answer:'';
  const text=reasoningModel?raw.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i,''):raw;
  if (!text.trim()||(reasoningModel&&/<\/?think>/i.test(text))||Buffer.byteLength(text)>96000)
    throw Error('Invalid or oversized model output');
  return {text,usage:r.usage,prompt_eval_count:r.prompt_eval_count,eval_count:r.eval_count};
}
