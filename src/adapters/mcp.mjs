import readline from 'node:readline';

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {name:'codot_pool',description:'Read six seats, queue and dispatch reasons.',inputSchema:{type:'object',properties:{}}},
  {name:'codot_pool_profile',description:'Set skills and maximum difficulty of one seat.',inputSchema:{type:'object',required:['agent_id'],properties:{
    agent_id:{type:'string'},tags:{type:'array',items:{type:'string'}},max_difficulty:{type:'integer',minimum:1,maximum:5}
  }}},
  {
    name: 'codot_standby',
    description: 'Wait for your next actionable notification without acknowledging it. Pass next_seq as after_seq on reconnect. Commander receives short milestones only. Fetch the local inbox file for full instructions.',
    inputSchema: {type:'object',required:['seat'],properties:{
      seat:{type:'string'},after_seq:{type:'integer'},timeout_ms:{type:'integer',maximum:120000}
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
    description: 'Dispatch a new ASSIGN task (or new revision) through the CoDot local relay.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        title: { type: 'string' },
        objective: { type: 'string' },
        priority:{type:'integer',minimum:0,maximum:100},difficulty:{type:'integer',minimum:1,maximum:5},
        depends_on:{type:'array',items:{type:'string'}},required_tags:{type:'array',items:{type:'string'}},
        supports:{type:'string'},project_id:{type:'string'},workspace_root:{type:'string'},revision:{type:'integer'},
        assignees: { type: 'array', items: { type: 'string' } },
        preferred_seat: { type: 'string', description: 'Soft affinity seat; falls back to best idle eligible seat when busy.' },
        pin_timeout_min: { type: 'number', description: 'Optional timeout (minutes) before falling back from a busy pinned/preferred seat.' },
        resource_locks: { type: 'array', items: { type: 'string' }, description: 'Named mutual-exclusion locks (e.g. ue-build) decoupled from allowed_paths.' },
        supports: { type: 'array', items: { type: 'string' }, description: 'Task ID(s) unblocked by this job (adds automatic priority boost when blocked).' },
        priority: { type: 'integer' },
        difficulty: { type: 'integer', minimum: 1, maximum: 5 },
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
    description: 'Send a raw CoDot envelope (ACK, PROGRESS, BLOCKED, RESULT, REVIEW, CANCEL).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        revision: { type: 'integer' },
        type: { type: 'string', enum: ['ASSIGN', 'ACK', 'PROGRESS', 'BLOCKED', 'RESULT', 'REVIEW', 'CANCEL'] },
        from: { type: 'string' },
        to: { type: 'array', items: { type: 'string' } },
        payload: { type: 'object', properties: { block_kind: {type:'string',enum:['ERROR','AWAITING_EVIDENCE']} }, additionalProperties:true },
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
    description: 'Broadcast CANCEL for a task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
];

const taskSchema=TOOLS.find(t=>t.name==='codot_create_task').inputSchema;
TOOLS.push(
  {name:'codot_create_batch',description:'Queue up to 24 new tasks together (balanced 12, eco 3). Use integrates on a separate build task to collect sibling results before joint review.',
   inputSchema:{type:'object',required:['tasks'],properties:{tasks:{type:'array',maxItems:24,items:{
     type:'object',required:['task_id','objective'],properties:{...taskSchema.properties,integrates:{type:'array',items:{type:'string'}}}
   }}}}},
  {name:'codot_speed',description:'Set scheduling mode or project seat reservations, maximum and priority.',
   inputSchema:{type:'object',properties:{mode:{type:'string',enum:['turbo','balanced','eco']},project_id:{type:'string'},
     priority:{type:'integer'},min:{type:'integer'},max:{type:'integer'}}}},
  {name:'codot_review_claim',description:'Claim or renew the current review for ten minutes, or release. request_seq is REVIEW_REQUEST seq (standby next_seq).',
   inputSchema:{type:'object',required:['task_id','revision','seat','request_seq'],properties:{
     task_id:{type:'string'},revision:{type:'integer'},seat:{type:'string'},request_seq:{type:'integer'},action:{type:'string',enum:['claim','release']}}}},
  {name:'codot_review_batch',description:'Submit separate decisions from one reviewer in queue order or commander decisions. Check each result for errors.',
   inputSchema:{type:'object',required:['from','reviews'],properties:{from:{type:'string'},reviews:{type:'array',items:{
     ...TOOLS.find(t=>t.name==='codot_submit_review').inputSchema,required:['task_id','revision','verdict']}}}}}
);

export function runMcpStdio(config) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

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

    const { id, method, params } = req;
    if (id === undefined || id === null) return; // Notification

    try {
      if (method === 'initialize') {
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'codot-dashboard', version: '0.2.5' },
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
        const result = await callTool(config, params?.name, params?.arguments || {});
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        });
      }
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
        },
      });
    }
  });
}

async function apiRequest(config, method, pathname, body) {
  const res = await fetch(`${config.baseUrl}${pathname}`, {
    method,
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
  switch (name) {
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
        { reason: args.reason, source: 'mcp' }
      );
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
