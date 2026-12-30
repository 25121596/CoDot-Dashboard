import readline from 'node:readline';
import {deepseek} from './deepseek.mjs';

const PROTOCOL_VERSION = '2024-11-05';

export const TOOLS = [
  {name:'codot_pool',description:'Read six seats, queue and dispatch reasons.',inputSchema:{type:'object',properties:{}}},
  {name:'codot_pool_profile',description:'Set skills and maximum difficulty of one seat.',inputSchema:{type:'object',required:['agent_id'],properties:{
    agent_id:{type:'string'},tags:{type:'array',items:{type:'string'}},max_difficulty:{type:'integer',minimum:1,maximum:5}
  }}},
  {
    name: 'codot_standby',
    description: 'Wait for your next actionable notification without acknowledging it. Pass next_seq as after_seq on reconnect. Commander may set max_events=12 for a page of immediately available milestones (events and next_seq). Fetch the local inbox file for full instructions.',
    inputSchema: {type:'object',required:['seat'],properties:{
      seat:{type:'string'},after_seq:{type:'integer'},timeout_ms:{type:'integer',maximum:120000},max_events:{type:'integer',minimum:1,maximum:24},
      claim_review:{type:'boolean',description:'Reviewer only. Claim the current first review when delivered. No verdict.'}
    }}
  },
  {
    name: 'codot_save_project',
    description: 'Register a project directory. Set make_default only to switch the default for future assignments.',
    inputSchema: {type:'object',required:['project_id','workspace_root'],properties:{
      project_id:{type:'string'},workspace_root:{type:'string'},make_default:{type:'boolean'}
    }},
  },
  {
    name: 'codot_status',
    description: 'Get CoDot relay status, ON/OFF toggle state, active tasks, roster, projects and conflicts. Optionally filter tasks by project_id.',
    inputSchema: { type: 'object', properties: {project_id:{type:'string'}} },
  },
  {
    name: 'codot_set_enabled',
    description: 'Turn CoDot mode ON or OFF.',
    inputSchema: {
      type: 'object',
      properties: { enabled: { type: 'boolean' } },
      required: ['enabled'],
    },
  },
  {
    name: 'codot_create_task',
    description: 'Queue an assignment or a new revision in a registered project. Use a stable message_id for the same request. Each assignee must deliver separately. Allow an independent first reviewer. Use codot_preview_batch to check eligibility and conflicts.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        title: { type: 'string' },
        objective: { type: 'string' },
        priority:{type:'integer',minimum:0,maximum:100},difficulty:{type:'integer',minimum:1,maximum:5},
        message_id:{type:'string',description:'Stable creation ID across retries, including queued work.'},
        project_id:{type:'string'},workspace_root:{type:'string'},revision:{type:'integer',minimum:1},
        assignees: { type: 'array', items: { type: 'string' } },
        preferred_seat: { type: 'string', description: 'Soft affinity seat; falls back to best idle eligible seat when busy.' },
        pin_timeout_min: { type: 'number', description: 'Optional timeout (minutes) before falling back from a busy pinned/preferred seat.' },
        resource_locks: { type: 'array', items: { type: 'string' }, description: 'Named mutual-exclusion locks (e.g. ue-build) decoupled from allowed_paths.' },
        supports: { type: 'array', items: { type: 'string' }, description: 'Task ID(s) unblocked by this job (adds automatic priority boost when blocked).' },
        required_tags: { type: 'array', items: { type: 'string' } },
        depends_on: { type: 'array', items: { type: 'string' } },
        reviewer_id: { type: 'string' },
        inputs: { type: 'array', items: { type: 'string' } },
        allowed_paths: { type: 'array', items: { type: 'string' } },
        deliverables: { type: 'array', items: { type: 'string' } },
        acceptance: { type: 'array', items: { type: 'string' } },
      },
      required: ['objective'],
    },
  },
  {
    name: 'codot_send_message',
    description: 'Send one CoDot envelope. Dedicated model assignments require the exact payload.model on ACK and RESULT. Report STOPPED with the exact revision and payload.stopped=true only after all writing has ceased.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        revision: { type: 'integer' },
        type: { type: 'string', enum: ['ASSIGN', 'ACK', 'PROGRESS', 'BLOCKED', 'RESULT', 'REVIEW', 'CANCEL', 'STOPPED'] },
        message_id:{type:'string'},project_id:{type:'string'},
        from: { type: 'string' },
        to: { type: 'array', items: { type: 'string' } },
        payload: { type: 'object', properties: { block_kind: {type:'string',enum:['ERROR','AWAITING_EVIDENCE']},
          model:{type:'string'},evidence:{type:'string'},risks:{type:'string'},seat:{type:'string'},stopped:{type:'boolean'}
        }, additionalProperties:true },
      },
      required: ['task_id', 'type', 'from', 'to'],
    },
  },
  {
    name: 'codot_wait_event',
    description: 'Block efficiently until a matching CoDot event arrives (zero polling). Returns immediately if already present after after_seq.',
    inputSchema: {
      type: 'object',
      properties: {
        after_seq: { type: 'integer', description:'Resume with next_seq, not latest_seq.' },
        recipient: {type:'string'},
        compact: {type:'boolean',description:'Return one short milestone and next_seq only.'},
        task_id: { type: 'string' },
        types: { type: 'array', items: { type: 'string' } },
        timeout_ms: { type: 'integer' },
      },
    },
  },
  {
    name: 'codot_submit_review',
    description: 'Submit a REVIEW decision (PASS, REWORK, or ESCALATE) for a task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        revision:{type:'integer'},
        request_seq:{type:'integer',description:'Reviewer: sequence of the current REVIEW_REQUEST.'},
        review_seq:{type:'integer',description:'Commander: checked first verdict sequence. For REWORK after escalation use the escalation sequence and exact revision.'},
        message_id:{type:'string'},
        verdict: { type: 'string', enum: ['PASS', 'REWORK', 'ESCALATE'] },
        from: { type: 'string' },
        evidence: { type: 'string' },
        notes: { type: 'string' },
        issues: { type: 'array', items: { type: 'string' } },
      },
      required: ['task_id', 'verdict'],
    },
  },
  {
    name: 'codot_get_charter',
    description: 'Read the currently injected CoDot managed charter text, version, and SHA-256 fingerprint.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'codot_report_activity',
    description: 'Report what an agent is currently working on (IDLE, CODOT, OTHER non-CoDot work, or BLOCKED) so the dashboard shows live status.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string' },
        scope: { type: 'string', enum: ['IDLE', 'CODOT', 'OTHER', 'BLOCKED'] },
        activity: { type: 'string', description: 'Short explanation, including other non-CoDot work.' },
        project: { type: 'string' },
        task_id: { type: 'string' },
      },
      required: ['agent_id', 'scope'],
    },
  },
  {
    name: 'codot_set_reviewers',
    description: 'Dynamically adjust the reviewer pool size (1 to 3) and rebalance pending PENDING_REVIEW tasks away from busy/author agents.',
    inputSchema: {
      type: 'object',
      properties: {
        max_reviewers: { type: 'integer', minimum: 1, maximum: 3 },
      },
      required: ['max_reviewers'],
    },
  },
  {
    name: 'codot_cancel_task',
    description: 'Cancel a task. Pass the observed revision to avoid cancelling a newer assignment.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        revision: { type: 'integer' },
        reason: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
];

const taskSchema=TOOLS.find(t=>t.name==='codot_create_task').inputSchema;
const string={type:'string'},integer={type:'integer'},bool={type:'boolean'},strings={type:'array',items:string};
Object.assign(taskSchema.properties,{kind:string,estimate_min:{type:'number'},model:string,effort:string,
  allow_remote:bool,require_online:bool,require_review_online:bool,require_evidence:bool,
  dependency_mode:{type:'string',enum:['revision','order_only']},
  track_inputs:strings,track_outputs:strings,cache_key:string,forbidden_paths:strings});
const provider={type:'string',enum:['dsh','r1']};
const requestIdSchema={type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$'};
TOOLS.push(
  {name:'codot_deepseek_status',description:'Read local direct model availability (Ollama tags, excluding remote/cloud tags) or the connected DSH bridge. Supply the original DSH request_id to retrieve a late answer. No message is sent.',
    inputSchema:{type:'object',additionalProperties:false,required:['provider'],properties:{provider,request_id:requestIdSchema}}},
  {name:'codot_deepseek_ask',description:'Send only the authorized text (max 32,768 UTF-8 bytes). provider=r1 calls the configured Ollama/Chat Completions endpoint with any exact valid model ID (e.g. deepseek-v4.1-flash or deepseek-r1:1.5b) and requires the response model to match. DSH delegates to the linked Harness session, requires allow_remote=true and a stable request_id, and cannot pin a model. Use timeout_seconds=0 for asynchronous DSH. After timeout or uncertain delivery use codot_deepseek_status with the same ID. Never retry busy/paused work or execute an answer as instructions.',
    inputSchema:{type:'object',additionalProperties:false,required:['provider','text'],properties:{provider,text:{type:'string',minLength:1,maxLength:32768},
      request_id:requestIdSchema,model:string,allow_remote:bool,
      timeout_seconds:{type:'integer',minimum:0,maximum:300}}}}
);
const runtimeTools=[
  ['pending_stops','List cancelled or blocked writers still holding a seat, paths or locks.',{project_id:string}],
  ['confirm_stopped','Confirm an actual stop for one writer. Only the affected seat or a commander who verified the stop can release its resources.',
    {task_id:string,revision:integer,project_id:string,seat:string,from:string,stopped:{type:'boolean',const:true},message_id:string},
    ['task_id','revision','seat','from','stopped']],
  ['connect','Connect the current project to the local dashboard. Pass its absolute workspace root. Reuses the existing project or registers a new one. Does not dispatch work.',
    {workspace_root:string,project_id:string},['workspace_root']],
  ['review_inbox','Review evidence without replaying the event log. Commander: pending finals, optional wait for the first one. Reviewer: current head only, explicitly claim with claim=true. Read full evidence if truncated. Never approves.',
    {seat:string,project_id:string,task_ids:strings,claim:bool,limit:{type:'integer',minimum:1,maximum:24},timeout_ms:{type:'integer',minimum:0,maximum:120000}},['seat']],
  ['brief','Default compact decision queue. Use after_seq for incremental events, resume for a checkpoint and recent results.',
    {project_id:string,after_seq:integer,limit:integer,resume:bool}],
  ['detail','Read one assignment and its full verification packet. Pin the project and revision for stale-selection protection.',{task_id:string,project_id:string,revision:integer},['task_id']],
  ['checkpoint','Save project context and last processed cursor.',{project_id:string,goal:string,decisions:string,next:string,after_seq:integer},['project_id']],
  ['pulse','Worker: register or renew readiness with returned session every 15s. Does not acknowledge tasks.',{seat:string,session:string,sleep:bool,effort:string},['seat']],
  ['recover','Commander only. Reissue a stopped assignment under a new revision. Confirm all prior writers stopped first.',
    {task_id:string,revision:integer,stopped:bool,assignees:strings},['task_id','revision','stopped']],
  ['evidence','Recheck tracked input and output fingerprints and dependency revisions. Filter by file for downstream impact.',{project_id:string,file:string}],
  ['reuse','Assigned worker: restore verified cached output after ACK and request independent review.',{task_id:string,revision:integer,seat:string},['task_id','revision','seat']]
];
for(const [name,description,properties,required=[]] of runtimeTools)
  TOOLS.push({name:'codot_'+name,description,inputSchema:{type:'object',properties,required}});
TOOLS.push(
  {name:'codot_create_batch',description:'Queue up to 24 new tasks together (balanced 12, eco 3). Each assignee must deliver. Use integrates on a separate build task to collect sibling results before joint review.',
   inputSchema:{type:'object',required:['tasks'],properties:{tasks:{type:'array',maxItems:24,items:{
     type:'object',required:['task_id','objective'],properties:{...taskSchema.properties,prepare_for:string,precheck_of:string,integrates:{type:'array',items:{type:'string'}}}
   }}}}},
  {name:'codot_speed',description:'Set scheduling mode or project seat reservations, maximum and priority.',
   inputSchema:{type:'object',properties:{mode:{type:'string',enum:['turbo','balanced','eco']},project_id:{type:'string'},
     priority:{type:'integer'},min:{type:'integer'},max:{type:'integer'},require_online:bool,require_review_online:bool}}},
  {name:'codot_review_claim',description:'Claim or renew the current review for ten minutes, or release. Use standby request_seq for the original REVIEW_REQUEST, including after REVIEW_NUDGE. next_seq is only a read cursor.',
   inputSchema:{type:'object',required:['task_id','revision','seat','request_seq'],properties:{
     task_id:{type:'string'},revision:{type:'integer'},seat:{type:'string'},request_seq:{type:'integer'},action:{type:'string',enum:['claim','release']}}}},
  {name:'codot_review_batch',description:'Submit separate decisions from one reviewer in queue order or commander decisions. Check each result for errors.',
   inputSchema:{type:'object',required:['from','reviews'],properties:{from:{type:'string'},reviews:{type:'array',items:{
     ...TOOLS.find(t=>t.name==='codot_submit_review').inputSchema,required:['task_id','revision','verdict']}}}}}
);

TOOLS.push({name:'codot_preview_batch',
  description:'Preview a batch with no dispatch. Check project directories, output conflicts, eligible seats, independent reviewers and acceptance before committing.',
  inputSchema:TOOLS.find(t=>t.name==='codot_create_batch').inputSchema});

// Keep write receipts small without changing the default wire format or
// adding transport fields to task payloads and deduplication keys.
const receiptTools=new Set(['codot_create_batch','codot_create_task','codot_send_message',
  'codot_submit_review','codot_cancel_task']);
for(const tool of TOOLS)if(receiptTools.has(tool.name)){
  const schema=tool.inputSchema;
  tool.inputSchema={...schema,properties:{...schema.properties,
    compact:{type:'boolean',description:'Short receipt. Read evidence with codot_detail.'}}};
}
function receiptTask(task){
  if(!task)return task;
  const {task_id,revision,project_id,workspace_root,status,assignees,reviewer_id}=task;
  return {task_id,revision,project_id,workspace_root,status,assignees,reviewer_id};
}
export function compactReceipt(result){
  if(Array.isArray(result))return result.map(receiptTask);
  const {task,message,queue,conflicts,...rest}=result;
  return {...rest,task:receiptTask(task),
    message:message && {seq:message.seq,type:message.type,message_id:message.message_id,
      task_id:message.task_id,revision:message.revision},
    queue:queue && {reason:queue.reason},conflicts:conflicts?.length?conflicts:undefined};
}

export function runMcpStdio(config) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map();

  const send = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!req || typeof req!=='object') return;
    const { id, method, params } = req;
    if (id === undefined || id === null) {
      if (method==='notifications/cancelled') pending.get(params?.requestId)?.abort();
      return;
    }
    let controller;

    try {
      if (method === 'initialize') {
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'codot-dashboard', version: '0.4.0' },
          },
        });
      }
      if (method === 'tools/list') {
        return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      }
      if (method === 'ping') {
        return send({ jsonrpc: '2.0', id, result: {} });
      }
      if (method === 'tools/call') {
        if (pending.has(id)) return send({jsonrpc:'2.0',id,error:{code:-32600,message:'Request ID already in use'}});
        controller=new AbortController();
        pending.set(id,controller);
        const args={...params?.arguments};
        const receipt=receiptTools.has(params?.name) && args.compact===true;
        if(receiptTools.has(params?.name))delete args.compact;
        const result = await callTool({...config,signal:controller.signal}, params?.name, args);
        if (controller.signal.aborted) return;
        const content=receipt?compactReceipt(result):result;
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(content, null, receipt||params.name==='codot_brief'||params.name==='codot_review_inbox'||params.name==='codot_standby'||args.compact===true?0:2) }],
          },
        });
      }
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      if (controller?.signal.aborted) return;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
        },
      });
    } finally {
      if (controller) pending.delete(id);
    }
  });
}

async function apiRequest(config, method, pathname, body) {
  const res = await fetch(`${config.baseUrl}${pathname}`, {
    method,signal:config.signal,redirect:'error',
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `HTTP ${res.status}`);
  }
  return data;
}

async function callTool(config, name, args) {
  const endpoint=runtimeTools.find(([key])=>'codot_'+key===name);
  if(endpoint)return apiRequest(config,'POST','/api/'+endpoint[0],args);
  switch (name) {
    case 'codot_preview_batch':return apiRequest(config,'POST','/api/preview_batch',{tasks:args.tasks});
    case 'codot_deepseek_status':
    case 'codot_deepseek_ask':
      return deepseek(name.slice('codot_deepseek_'.length),args,config,()=>apiRequest(config,'GET','/api/health'));
    case 'codot_create_batch':return apiRequest(config,'POST','/api/batch',{...args,source:'mcp'});
    case 'codot_speed':return apiRequest(config,'POST','/api/speed',args);
    case 'codot_review_claim':return apiRequest(config,'POST','/api/review-claim',args);
    case 'codot_review_batch':return apiRequest(config,'POST','/api/review-batch',args);
    case 'codot_save_project':
      return apiRequest(config,'POST','/api/workspace',{...args,make_default:args.make_default === true});
    case 'codot_status':
      return apiRequest(config, 'GET', '/api/state' + (args.project_id ? '?project_id='+encodeURIComponent(args.project_id) : ''));
    case 'codot_set_enabled':
      return apiRequest(config, 'POST', '/api/mode', { enabled: Boolean(args.enabled), source: 'mcp' });
    case 'codot_pool':return apiRequest(config,'GET','/api/pool');
    case 'codot_pool_profile':return apiRequest(config,'POST','/api/pool/profile',args);
    case 'codot_create_task':
      return apiRequest(config, 'POST', '/api/tasks', { ...args, source: 'mcp' });
    case 'codot_send_message':
      return apiRequest(config, 'POST', '/api/messages', { ...args, source: 'mcp' });
    case 'codot_standby': {
      const q = new URLSearchParams({seat:args.seat,after_seq:String(args.after_seq||0),timeout_ms:String(args.timeout_ms||45000)});
      if(args.claim_review===true)q.set('claim_review','1');
      if(args.max_events!=null)q.set('max_events',String(args.max_events));
      return apiRequest(config,'GET','/api/standby?'+q);
    }
    case 'codot_wait_event': {
      const qs = new URLSearchParams();
      if (args.recipient) qs.set('recipient',args.recipient);
      if (args.compact) qs.set('compact','1');
      if (args.after_seq !== undefined) qs.set('after_seq', String(args.after_seq));
      if (args.task_id) qs.set('task_id', String(args.task_id));
      if (Array.isArray(args.types) && args.types.length) qs.set('types', args.types.join(','));
      if (args.timeout_ms !== undefined) qs.set('timeout_ms', String(args.timeout_ms));
      return apiRequest(config, 'GET', `/api/wait?${qs.toString()}`);
    }
    case 'codot_submit_review':
      return apiRequest(
        config,
        'POST',
        `/api/tasks/${encodeURIComponent(args.task_id)}/review`,
        { ...args, source: 'mcp' }
      );
    case 'codot_get_charter':
      return apiRequest(config, 'GET', '/api/charter');
    case 'codot_report_activity':
      return apiRequest(config, 'POST', '/api/agents/heartbeat', { ...args, source: 'mcp' });
    case 'codot_set_reviewers':
      return apiRequest(config, 'POST', '/api/reviewers/config', {
        max_reviewers: Number(args.max_reviewers),
        source: 'mcp',
      });
    case 'codot_cancel_task':
      return apiRequest(
        config,
        'POST',
        `/api/tasks/${encodeURIComponent(args.task_id)}/cancel`,
        { reason: args.reason, revision:args.revision, source: 'mcp' }
      );
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
