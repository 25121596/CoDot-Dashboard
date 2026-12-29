#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createCodotServer } from './adapters/server.mjs';
import { runMcpStdio } from './adapters/mcp.mjs';
import { deepseek } from './adapters/deepseek.mjs';
import { APP_ROOT } from './core/charter.mjs';
import { defaultCodexSessionsDir } from './core/codexUsage.mjs';
import { getCodexMcpStatus, installCodexMcp } from './core/mcpSetup.mjs';
import { loadOrCreateConfig } from './core/config.mjs';
import {
  buildBrowserLaunchSpec,
  detectLinuxTrayBackend,
  findExecutableInPath,
  hasGraphicalDisplay,
  resolveCodexHome,
} from './core/platform.mjs';
import { CodotService } from './core/service.mjs';
import { SpoolWatcher } from './core/spool.mjs';
import { CodotStore } from './core/store.mjs';

const args = process.argv.slice(2);
const command = (args[0] && !args[0].startsWith('--')) ? args[0] : 'ui';
let flags, config;

main().catch((err) => {
  console.error(`[codot] ${err?.message || String(err)}`);
  process.exit(1);
});

async function main() {
  flags = parseFlags(args.slice(args[0] && !args[0].startsWith('--') ? 1 : 0));
  config = loadOrCreateConfig({
    dataDir: flags['data-dir'],
    port: flags.port ? Number(flags.port) : undefined,
    workspaceRoot: flags.workspace,
    projectId: ['assign','review','report','confirm-stopped','pending-stops'].includes(command) ? undefined : flags.project,
  });
  switch (command) {
    case 'ui':
    case 'start':
      return startServer({ openBrowser: true });
    case 'tray':
      return launchTray();
    case 'serve':
      return startServer({ openBrowser: false });
    case 'mcp':
      return runMcpStdio(config);
    case 'deepseek':
      return cliDeepSeek();
    case 'preview': {
      if (typeof flags.file!=='string') throw Error('Supply --file batch.json');
      const batch=JSON.parse(fs.readFileSync(flags.file,'utf8').replace(/^\uFEFF/,''));
      return console.log(JSON.stringify(await apiCall('POST','/api/preview_batch',
        {tasks:Array.isArray(batch)?batch:batch.tasks}),null,2));
    }
    case 'pending-stops':
      return console.log(JSON.stringify(await apiCall('POST','/api/pending_stops',{project_id:flags.project}),null,2));
    case 'confirm-stopped':
      return console.log(JSON.stringify(await apiCall('POST','/api/confirm_stopped',{
        task_id:flags.task,revision:Number(flags.revision),seat:flags.seat,from:flags.from,message_id:flags['message-id'],
        project_id:flags.project,stopped:flags.stopped===true||flags.stopped==='true',
      }),null,2));
    case 'brief':
    case 'resume':
      return console.log(JSON.stringify(await apiCall('POST','/api/brief',{project_id:flags.project,
        resume:command==='resume',after_seq:flags.after===undefined?undefined:Number(flags.after)}),null,2));
    case 'standby':
      return standby(flags.agent,flags.after);
    case 'pool':
      return console.log(JSON.stringify(await apiCall('GET','/api/pool'),null,2));
    case 'profile':
      return console.log(JSON.stringify(await apiCall('POST','/api/pool/profile',{agent_id:flags.agent,tags:flags.tags?.split(','),max_difficulty:flags.max}),null,2));
    case 'status':
      return printStatus();
    case 'toggle':
      return toggleMode(args[1]);
    case 'assign':
      return cliAssign();
    case 'report':
      return cliReport();
    case 'review':
      return cliReview();
    case 'next':
      return cliNext();
    case 'heartbeat':
      return cliHeartbeat();
    case 'charter':
      return cliCharter(args[1]);
    case 'update':
      return cliUpdate(args[1]);
    case 'usage':
      return cliUsage();
    case 'mcp-install':
      return cliMcpInstall();
    case 'mcp-status':
      return console.log(JSON.stringify(getCodexMcpStatus(config), null, 2));
    case 'reviewers':
      return cliReviewers(args[1]);
    case 'doctor':
      return runDoctor();
    case 'help':
    case '--help':
    case '-h':
      return printHelp();
    default:
      throw new Error(`Unknown command "${command}". Run "codot help" for usage.`);
  }
}

async function startServer({ openBrowser }) {
  const store = new CodotStore(config.dbPath, config);
  const service = new CodotService(config, store);
  const spool = new SpoolWatcher(config.spoolDir, service, 600, { settleMs: 1200 });
  const server = createCodotServer(config, service);

  const launchUrl = `${config.baseUrl}/#token=${encodeURIComponent(config.token)}`;

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[codot] Already running at ${config.baseUrl}`);
      if (openBrowser) openAppWindow(launchUrl);
      process.exit(0);
    }
    throw err;
  });

  server.listen(config.port, config.host, () => {
    spool.start();
    service.startBackgroundLoop({ rebalanceIntervalMs: 5000, usageIntervalMs: 15000 });
    console.log('');
    console.log('  CoDot Dashboard is running');
    console.log(`  URL:    ${config.baseUrl}`);
    console.log(`  Spool:  ${config.spoolDir}`);
    console.log(`  Data:   ${config.dataDir}`);
    console.log(`  Token:  ${config.tokenPath}`);
    console.log('');
    if (openBrowser) {
      openAppWindow(launchUrl);
    }
  });

  const shutdown = () => {
    service.stopBackgroundLoop();
    spool.stop();
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function openAppWindow(url) {
  const spec = buildBrowserLaunchSpec(url);
  if (!spec) {
    if (process.platform === 'linux' && !hasGraphicalDisplay()) {
      console.log(`[codot] Headless Linux session detected. Open in browser: ${url}`);
    } else {
      console.log(`[codot] No browser opener found. Open manually: ${url}`);
    }
    return false;
  }
  const child = spawn(spec.command, spec.args, { detached: true, stdio: 'ignore' });
  child.on('error', (err) => {
    console.error(`[codot] Failed to open browser (${spec.command}): ${err?.message || err}`);
    console.log(`[codot] Open manually: ${url}`);
  });
  child.unref();
  return true;
}

async function launchTray() {
  if (process.platform === 'win32') {
    const exe = path.join(APP_ROOT, 'dist', 'CoDot.exe');
    if (fs.existsSync(exe)) {
      const child = spawn(exe, [], {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          CODOT_HOME: APP_ROOT,
          CODOT_DATA_DIR: config.dataDir,
          CODOT_PORT: String(config.port),
        },
      });
      child.on('error', () => {});
      child.unref();
      return;
    }
    return startServer({ openBrowser: true });
  }

  if (process.platform === 'linux') {
    const trayScript = path.join(APP_ROOT, 'desktop', 'codot-tray.py');
    const py = findExecutableInPath('python3');
    const trayEnv = {
      ...process.env,
      CODOT_HOME: APP_ROOT,
      CODOT_DATA_DIR: config.dataDir,
      CODOT_PORT: String(config.port),
    };
    if (py && fs.existsSync(trayScript) && hasGraphicalDisplay()) {
      const backend = detectLinuxTrayBackend(py);
      if (backend.available) {
        const trayArgs = [trayScript];
        if (flags['no-open']) trayArgs.push('--no-open');
        const child = spawn(py, trayArgs, {
          detached: !flags.foreground,
          stdio: flags.foreground ? 'inherit' : 'ignore',
          env: trayEnv,
        });
        if (flags.foreground) {
          await new Promise((resolve, reject) => {
            child.on('error', reject);
            child.on('exit', (code) => resolve(code));
          });
          return;
        }
        child.on('error', (err) => {
          console.error(`[codot] Tray failed to launch: ${err?.message || err}`);
        });
        child.unref();
        console.log(`[codot] Linux tray started (${backend.backend}).`);
        return;
      }
      console.log('[codot] No Python tray toolkit (PySide6/PyQt or GTK3+AppIndicator) detected; falling back to "codot ui".');
    } else if (!hasGraphicalDisplay()) {
      console.log('[codot] No graphical display ($DISPLAY/$WAYLAND_DISPLAY) detected; starting headless daemon instead.');
      return startServer({ openBrowser: false });
    }
  }

  return startServer({ openBrowser: true });
}

async function apiCall(method, pathname, body) {
  const res = await fetch(`${config.baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data;
}

async function cliDeepSeek() {
  const action=args[1];
  const options={provider:flags.provider};
  if (flags['request-id']!==undefined) options.request_id=flags['request-id'];
  if (action==='ask') {
    if (flags.stdin===true && flags.text!==undefined) throw Error('Choose --stdin or --text');
    options.text=flags.stdin===true?fs.readFileSync(0,'utf8'):flags.text;
    if (flags.model!==undefined) options.model=flags.model;
    if (flags.timeout!==undefined) options.timeout_seconds=Number(flags.timeout);
    options.allow_remote=flags['allow-remote']===true || flags['allow-remote']==='true';
  }
  const reply=await deepseek(action,options,config,()=>apiCall('GET','/api/health'));
  console.log(JSON.stringify(reply,null,2));
}

async function standby(seat, after) {
  if (!seat) throw new Error('Use standby --agent <seat> [--after <seq>]');
  let cursor = Number(after)||0, backoff=1000;
  for (;;) {
    try {
      const q = new URLSearchParams({seat,after_seq:String(cursor),timeout_ms:'90000'});
      const event = await apiCall('GET','/api/standby?'+q);
      if (event.paused) {
        await new Promise(resolve=>setTimeout(resolve,5000));
        continue;
      }
      if (event.matched) console.log(JSON.stringify(event));
      cursor = event.next_seq;
      backoff=1000;
    } catch (e) {
      if (!e.cause) throw e;
      await new Promise(resolve=>setTimeout(resolve,backoff));
      backoff=Math.min(15000,backoff*2);
    }
  }
}

async function printStatus() {
  const state = await apiCall('GET', '/api/state');
  console.log(`CoDot Mode: ${state.codot_enabled ? 'ON' : 'OFF'}`);
  console.log(`Workspace:  ${state.workspace_root} (${state.project_id})`);
  console.log(`Tasks:      ${state.tasks.length} | Conflicts: ${state.conflicts.length} | Seq: ${state.latest_seq}`);
  for (const t of state.tasks.slice(0, 15)) {
    console.log(`  - ${t.task_id} r${t.revision} [${t.status}] ${t.title} -> ${t.assignees.join(',')}`);
  }
}

async function toggleMode(val) {
  const norm = String(val || '').toLowerCase();
  if (!['on', 'off', 'true', 'false'].includes(norm)) {
    throw new Error('Usage: codot toggle on|off');
  }
  const enabled = norm === 'on' || norm === 'true';
  const res = await apiCall('POST', '/api/mode', { enabled, source: 'cli' });
  console.log(`CoDot mode is now ${res.codot_enabled ? 'ON' : 'OFF'}`);
}

async function cliAssign() {
  const res = await apiCall('POST', '/api/tasks', {
    task_id: flags.task,
    project_id: flags.project,
    message_id: flags['message-id'],
    revision: flags.revision !== undefined ? Number(flags.revision) : undefined,
    title: flags.title,
    objective: flags.objective,
    assignees: flags.to?.split(',') || ['auto'],
    priority:flags.priority,difficulty:flags.difficulty,required_tags:flags.tags?.split(','),
    depends_on:flags.depends?.split(','),supports:flags.supports,
    dependency_mode: flags['dependency-mode'],
    require_evidence: flags['require-evidence'],
    require_online: flags['require-online'],
    require_review_online: flags['require-review-online'],
    model:flags.model,allow_remote:flags['allow-remote'],
    resource_locks: flags['resource-locks']?.split(','),
    track_inputs: flags['track-inputs']?.split(','),
    track_outputs: flags['track-outputs']?.split(','),
    reviewer_id: flags.reviewer || 'reviewer-1',
    allowed_paths: flags.paths ? String(flags.paths).split(',') : [],
    deliverables: flags.deliverables ? String(flags.deliverables).split(',') : [],
    acceptance: flags.acceptance ? String(flags.acceptance).split(',') : [],
    source: 'cli',
  });
  console.log(JSON.stringify(res, null, 2));
}

async function cliReport() {
  const res = await apiCall('POST', '/api/messages', {
    task_id: flags.task,
    message_id: flags['message-id'],
    revision: Number(flags.revision ?? 1),
    project_id: flags.project,
    type: String(flags.type || 'RESULT').toUpperCase(),
    from: flags.from || 'worker-2',
    to: String(flags.to || 'commander,relay').split(','),
    payload: {
      model: flags.model,
      status: flags.status || 'DONE',
      evidence: flags.evidence || '',
      risks: flags.risks || '',
      artifacts: flags.artifacts ? String(flags.artifacts).split(',') : [],
    },
    source: 'cli',
  });
  console.log(JSON.stringify(res, null, 2));
}

async function cliReview() {
  const res = await apiCall('POST', `/api/tasks/${encodeURIComponent(flags.task)}/review`, {
    message_id: flags['message-id'],
    project_id: flags.project,
    from: flags.from || 'commander',
    verdict: String(flags.verdict || '').toUpperCase(),
    revision: flags.revision?Number(flags.revision):undefined,
    request_seq: flags['request-seq']?Number(flags['request-seq']):undefined,
    review_seq: flags['review-seq']?Number(flags['review-seq']):undefined,
    evidence: flags.evidence || '',
    notes: flags.notes || '',
    source: 'cli',
  });
  console.log(JSON.stringify(res, null, 2));
}

async function cliNext() {
  const afterSeq = Number(flags['after-seq'] || 0);
  const timeoutMs = flags.wait ? Number(flags.timeout || 60000) : 500;
  const qs = new URLSearchParams({
    after_seq: String(afterSeq),
    timeout_ms: String(timeoutMs),
  });
  if (flags.task) qs.set('task_id', flags.task);
  if (flags.types) qs.set('types', flags.types);
  const res = await apiCall('GET', `/api/wait?${qs.toString()}`);
  console.log(JSON.stringify(res, null, 2));
}

async function cliHeartbeat() {
  const res = await apiCall('POST', '/api/agents/heartbeat', {
    agent_id: flags.agent || flags.from || 'worker-2',
    scope: String(flags.scope || 'OTHER').toUpperCase(),
    activity: flags.activity || '',
    project: flags.project || null,
    task_id: flags.task || null,
    source: 'cli',
  });
  console.log(JSON.stringify(res, null, 2));
}

async function cliCharter(sub = 'status') {
  if (sub === 'inject') {
    const res = await apiCall('POST', '/api/charter/inject', { reason: 'cli' });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (sub === 'sync-agents') {
    const res = await apiCall('POST', '/api/charter/sync-agents', {});
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const res = await apiCall('GET', '/api/charter');
  console.log(`Charter v${res.charter_version} (sha256:${res.sha256_short})`);
  console.log(`Managed path: ${res.managed_path}`);
  console.log(`Injected at:  ${res.injected_at || 'N/A'}`);
}

async function cliUpdate(sub = 'check') {
  if (sub === 'apply') {
    const res = await apiCall('POST', '/api/update/apply', {});
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const res = await apiCall('POST', '/api/update/check', flags.repo ? { repo: flags.repo } : {});
  console.log(JSON.stringify(res, null, 2));
}

async function cliUsage() {
  const res = await apiCall('GET', '/api/codex-usage?refresh=1');
  if (!res.available) {
    console.log(`Codex sessions not found at: ${res.sessions_dir}`);
    return;
  }
  const fmt = (n) => Number(n || 0).toLocaleString();
  console.log('Source: local Codex session logs (all sessions)');
  console.log(res.today?.calls ? `Today tokens:     ${fmt(res.today.total_tokens)} (in=${fmt(res.today.input_tokens)}, cached=${fmt(res.today.cached_input_tokens)}, out=${fmt(res.today.output_tokens)}, reasoning=${fmt(res.today.reasoning_output_tokens)})`
    : 'Today tokens:     not sampled');
  console.log(`Last 7d tokens:   ${res.last_7d?.calls ? fmt(res.last_7d.total_tokens) : 'not sampled'}`);
  if (res.codot_on_delta_tokens !== null && res.codot_on_delta_tokens !== undefined) {
    console.log(`All sessions since CoDot ON: +${fmt(res.codot_on_delta_tokens)} tokens`);
  }
  if (res.rate_limits_updated_at) console.log('Quota sample: '+res.rate_limits_updated_at);
  for (const key of ['primary','secondary']) {
    const window=res.rate_limits?.[key];
    if(!window) continue;
    const m=window.window_minutes;
    const duration=!m?'unknown window':m%1440===0?m/1440+'d':m%60===0?m/60+'h':m+'m';
    const reading=window.expired?'expired':Number.isFinite(window.used_percent)?window.used_percent+'%':'not sampled';
    console.log(`${key} (${duration}) quota used: ${reading}`);
  }
}

async function cliReviewers(sub = 'rebalance') {
  if (['1', '2', '3'].includes(String(sub))) {
    const res = await apiCall('POST', '/api/reviewers/config', { max_reviewers: Number(sub), source: 'cli' });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const res = await apiCall('POST', '/api/reviewers/rebalance', { source: 'cli' });
  console.log(JSON.stringify(res, null, 2));
}

function cliMcpInstall() {
  const res = installCodexMcp(config, {
    configPath: flags.config || undefined,
    overwriteExisting: Boolean(flags.overwrite),
  });
  console.log(res.message);
}

async function runDoctor() {
  console.log(`Platform:   ${process.platform} (${process.arch})`);
  console.log(`Node.js:    ${process.version}`);
  console.log(`App root:   ${APP_ROOT}`);
  console.log(`Data dir:   ${config.dataDir}`);
  console.log(`Spool dir:  ${config.spoolDir}`);
  console.log(`Codex home: ${resolveCodexHome()}`);
  const mcpStatus = getCodexMcpStatus(config);
  console.log(`Codex MCP:  ${mcpStatus.configured ? 'CONFIGURED' : 'NOT CONFIGURED'} (${mcpStatus.config_path})`);
  const sessionsDir = defaultCodexSessionsDir();
  console.log(`Sessions:   ${fs.existsSync(sessionsDir) ? 'FOUND' : 'MISSING'} (${sessionsDir})`);
  if (process.platform === 'linux') {
    const sessionType = process.env.XDG_SESSION_TYPE || (process.env.WAYLAND_DISPLAY ? 'wayland' : (process.env.DISPLAY ? 'x11' : 'headless'));
    const desktop = process.env.XDG_CURRENT_DESKTOP || 'unknown';
    console.log(`Display:    ${hasGraphicalDisplay() ? `${sessionType} (${desktop})` : 'HEADLESS (no DISPLAY/WAYLAND_DISPLAY)'}`);
    const browserSpec = buildBrowserLaunchSpec(config.baseUrl);
    console.log(`Browser:    ${browserSpec ? `${browserSpec.command} (${browserSpec.mode})` : 'NONE'}`);
    const tray = detectLinuxTrayBackend();
    console.log(`Linux Tray: ${tray.available ? `AVAILABLE (${tray.backend})` : 'UNAVAILABLE (install PySide6 or libayatana-appindicator + python-gobject)'}`);
    if (findExecutableInPath('systemctl')) {
      try {
        const active = execFileSync('systemctl', ['--user', 'is-active', 'codot.service'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString('utf8').trim();
        console.log(`Systemd:    codot.service (${active})`);
      } catch {
        console.log('Systemd:    codot.service (not installed / inactive)');
      }
    }
  }
  try {
    const health = await fetch(`${config.baseUrl}/api/health`);
    if (health.ok) {
      const data = await health.json();
      console.log(`Daemon:     ONLINE (${config.baseUrl}, CoDot=${data.codot_enabled ? 'ON' : 'OFF'}, seq=${data.latest_seq})`);
    } else {
      console.log(`Daemon:     HTTP ${health.status}`);
    }
  } catch {
    console.log(`Daemon:     OFFLINE (run "codot ui", "codot tray", or "codot serve" to start)`);
  }
  console.log(`Spool R/W:  ${fs.existsSync(path.join(config.spoolDir, 'outbox')) ? 'OK' : 'MISSING'}`);
}

function parseFlags(argv) {
  const out = Object.create(null);
  // Never silently discard a project constraint or a revision guard.
  // In particular, NaN becomes null when serialized to JSON.
  const common=['data-dir','port','task','project','message-id','revision'];
  const switches=['require-online','require-review-online','require-evidence'];
  const schema={
    assign:[...common,'title','objective','to','priority','difficulty','tags','depends','supports',
      'reviewer','paths','deliverables','acceptance','dependency-mode','resource-locks','track-inputs',
      'track-outputs','model','allow-remote',...switches],
    review:[...common,'from','verdict','request-seq','review-seq','evidence','notes'],
    report:[...common,'from','type','to','status','model','evidence','risks','artifacts'],
    'confirm-stopped':[...common,'seat','from','stopped'],
    'pending-stops':['data-dir','port','project'],
    preview:['data-dir','port','file'],
    deepseek:['data-dir','port','provider','model','request-id','text','timeout','allow-remote','stdin'],
  };
  const strict=Object.hasOwn(schema,command);
  const supported=new Set(strict?schema[command]:[]);
  switches.push('allow-remote','stopped','stdin');
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (command==='deepseek' && i===0 && ['status','ask'].includes(token)) continue;
    if (strict && !token.startsWith('--')) throw Error(`Unexpected ${command} argument: ${token}`);
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    let key = token.slice(2, eq === -1 ? undefined : eq);
    if(strict && key==='rev')key='revision';
    const next = argv[i + 1];
    let value = eq !== -1 ? token.slice(eq + 1)
      : next !== undefined && !next.startsWith('--') ? argv[++i] : true;
    if (strict) {
      if (!supported.has(key)) throw Error(`Unknown ${command} option --${key}`);
      if (key in out) throw Error(`Repeated ${command} option --${key}`);
      if (switches.includes(key)) {
        if (![true,'true','false'].includes(value)) throw Error(`Use --${key}=true or false`);
        value = value !== 'false';
      } else if (value === true || !value.trim()) {
        throw Error(`Missing value for --${key}`);
      }
      if (['revision','request-seq','review-seq'].includes(key) &&
          (!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)<1))
        throw Error('Use a positive integer --'+key);
      if (key === 'port' && (!/^\d+$/.test(value)||Number(value)<1||Number(value)>65535))
        throw Error('Use an integer --port from 1 to 65535');
    }
    out[key] = value;
  }
  return out;
}

function printHelp() {
  console.log(`CoDot Dashboard CLI

Usage:
  codot [ui|start]           Start relay & open graphical dashboard window
  codot tray [--no-open]     Launch system tray app (Linux/Windows) & manage daemon
  codot serve                Start headless relay daemon (127.0.0.1:${config.port})
  codot mcp                  Run stdio MCP server (connects to local daemon)
  codot deepseek status --provider r1|dsh [--request-id ID]
  codot deepseek ask --provider r1 --model deepseek-r1:1.5b --stdin
  codot deepseek ask --provider dsh --request-id ID --text "..." --allow-remote [--timeout 0]
  codot preview --file batch.json       Dry run without creating tasks
  codot pending-stops [--project ID]    List unreleased writers
  codot confirm-stopped --task ID --rev N --seat SEAT --from SEAT|commander --stopped
  codot brief [--project ID] [--after SEQ]  Decision queue or changes
  codot resume [--project ID]  Load checkpoint and current work
  codot standby --agent ID   Stream actionable NDJSON continuously; --after SEQ resumes
  codot pool                 Show six seats, scheduled work and queue
  codot profile --agent ID --tags tag1,tag2 --max 5
  codot status               Print current CoDot state and tasks
  codot toggle on|off        Turn CoDot mode ON or OFF
  codot assign --objective ... [--project ID] [--to worker-2] [--paths src/a.js]
      [--task ID] [--revision N] [--message-id KEY] [--depends ID,ID] [--dependency-mode revision|order_only]
      [--track-inputs FILES] [--track-outputs FILES] [--resource-locks NAMES] [--require-evidence]
      [--require-online] [--require-review-online]  Use =false to override a project default
      [--model EXACT_ID] [--allow-remote]  Authorize a remote executor only with explicit permission
  codot report --task TASK-001 --rev 1 --type RESULT --from worker-2 --evidence "..." [--to commander,relay]
      [--model EXACT_ID]  Required for ACK and RESULT on dedicated model assignments
  codot review --task TASK-001 --revision 1 --verdict PASS|REWORK|ESCALATE [--from commander] [--review-seq N]
  codot next [--after-seq N] [--wait] [--task TASK-001] [--types RESULT,REVIEW]
  codot heartbeat --agent worker-2 --scope other|codot|idle|blocked --activity "..." [--project name]
  codot charter [status|inject|sync-agents]
  codot update [check|apply] [--repo owner/repo]
  codot usage                Show local Codex token usage & rate limits
  codot mcp-install          Auto-configure [mcp_servers.codot] in ~/.codex/config.toml
  codot mcp-status           Check whether Codex MCP config is present
  codot reviewers [1|2|3|rebalance]  Adjust dynamic reviewer pool and rebalance queue
  codot doctor               Check local environment & daemon health
`);
}
