// The direct R1 client ships in the plugin, independent of the optional worker.
// Bound the entire wire response (including any hidden reasoning), then
// return only the answer. Never include the URL, key or error body in logs.
export async function readJsonResponse(response,limit=2*1024*1024) {
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('Model HTTP '+response.status);
  }
  const chunks=[];
  let size=0;
  for await (const chunk of response.body) {
    size+=chunk.length;
    if (size>limit) throw Error('Oversized model response');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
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
  const answer=protocol==='ollama'?r?.message?.content:choice?.message?.content;
  if (r?.done_reason==='length'||choice?.finish_reason==='length') throw Error('Generation reached token limit');
  if (r.done===false || (r.done_reason && r.done_reason!=='stop') || (choice?.finish_reason && choice.finish_reason!=='stop'))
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
