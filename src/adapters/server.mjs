import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CodotError } from '../core/service.mjs';
import { revisionReport } from '../core/comparison.mjs';
import { applyUpdate, checkForUpdates, setUpdateRepo } from '../core/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '../../ui');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

export function createCodotServer(config, service) {
  const sseClients = new Set();

  const broadcast = (evt) => {
    if(!sseClients.size)return;
    let full,compact;
    const encode=data=>`event: ${evt.kind || 'message'}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        if(res.writableLength>1024*1024){
          // EventSource reconnects and re-reads current state. Never grow a
          // queue of full results for a stalled dashboard.
          sseClients.delete(res);
          res.destroy();
          continue;
        }
        if(res.compact && evt.kind==='message' && evt.message){
          if(!compact){
            const {project_id,task_id,revision,type,to,payload={}}=evt.message;
            compact=encode({kind:'message',seq:evt.seq,message:{project_id,task_id,revision,type,to,
              payload:{seat:payload.seat,summary:String(payload.summary||'').slice(0,220)}}});
          }
          res.write(compact);
        }else res.write(full??=encode(evt));
      } catch {
        sseClients.delete(res);
      }
    }
  };

  service.on('event', broadcast);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${config.host}:${config.port}`);
      const pathname = url.pathname;

      // Reject DNS-rebinding Host headers (loopback only).
      const hostHeader = String(req.headers.host || '').trim().toLowerCase();
      if (hostHeader && !isAllowedHost(hostHeader, config.port, req.socket?.localPort)) {
        return sendJson(res, 403, { error: 'FORBIDDEN_HOST', message: 'Non-loopback Host header blocked.' });
      }

      // Reject cross-origin requests from arbitrary browser tabs.
      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin, config.port, req.socket?.localPort)) {
        return sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN', message: 'Cross-origin request blocked.' });
      }

      if (pathname === '/api/health' && req.method === 'GET') {
        const authorized = !!(req.headers.authorization && isAuthorized(req,url,config.token));
        return sendJson(res, 200, {
          ok: true,
          service: 'codot-dashboard',
          authorized,
          codot_enabled: service.store.isCodotEnabled(),
          latest_seq: service.store.getLatestSeq(),
          ...(authorized?service.reviews.tray():{}),
        });
      }

      if (pathname.startsWith('/api/')) {
        if (!isAuthorized(req, url, config.token)) {
          return sendJson(res, 401, {
            error: 'UNAUTHORIZED',
            message: 'Missing or invalid local CoDot token.',
          });
        }
        return await handleApi(req, res, url, pathname, config, service, sseClients);
      }

      return serveStatic(pathname, res);
    } catch (err) {
      if (err instanceof CodotError) {
        return sendJson(res, err.status, { error: err.code, message: err.message });
      }
      return sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err?.message || String(err) });
    }
  });

  const keepAlive = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15000);
  keepAlive.unref?.();

  server.on('close', () => {
    clearInterval(keepAlive);
    service.off('event', broadcast);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  return server;
}

async function handleApi(req, res, url, pathname, config, service, sseClients) {
  if (req.method==='GET' && pathname==='/api/insights') {
    return sendJson(res,200,service.insights(url.searchParams.get('project_id')));
  }
  const runtimeRoutes=new Map([
    ['/api/preview_batch',b=>service.previewBatch(b.tasks)],
    ['/api/compare_plans',b=>service.comparePlans(b)],
    ['/api/revision_report',b=>revisionReport(service,b)],
    ['/api/pending_stops',b=>service.pendingStops(b.project_id)],
    ['/api/confirm_stopped',b=>service.confirmStopped(b)],
    ['/api/connect',b=>service.connectProject(b)],
    ['/api/brief',b=>service.runtime.brief(b)],
    ['/api/checkpoint',b=>service.runtime.checkpoint(b)],
    ['/api/pulse',b=>service.runtime.pulse(b)],
    ['/api/recover',b=>service.runtime.recover(b)],
    ['/api/evidence',b=>service.ledger.audit(b.project_id,b.file)],
    ['/api/reuse',b=>service.runtime.reuse(b)],
    ['/api/detail',b=>service.taskDetail(b)],
  ]);
  if(req.method==='POST'&&runtimeRoutes.has(pathname)){
    const body=await readJsonBody(req);
    try{return sendJson(res,200,runtimeRoutes.get(pathname)(body))}
    catch(e){
      if(e instanceof CodotError)throw e;
      return sendJson(res,400,{error:'INVALID_REQUEST',message:e.message});
    }
  }
  if (pathname === '/api/state' && req.method === 'GET') {
    return sendJson(res, 200, {
      ...service.getState(url.searchParams.get('project_id'),url.searchParams.get('view'),{
        cursor:url.searchParams.get('cursor'),limit:url.searchParams.get('limit'),
      }),
      token_hint: `Stored in ${config.tokenPath}`,
      mcp_config: buildMcpSnippet(config),
    });
  }

  if (pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ latest_seq: service.store.getLatestSeq() })}\n\n`);
    res.compact=url.searchParams.get('compact')==='1';
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  if(pathname==='/api/review_inbox'&&req.method==='POST'){
    const controller=new AbortController();
    res.once('close',()=>controller.abort());
    const page=await service.reviewInbox(await readJsonBody(req),controller.signal);
    if(!res.destroyed)sendJson(res,200,page);
    return;
  }

  if (pathname === '/api/standby' && req.method === 'GET') {
    const q = url.searchParams;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const data = await service.standby(q.get('seat'),q.get('after_seq'),q.get('timeout_ms'),controller.signal,q.get('max_events')??1,q.get('claim_review')==='1');
    if (!res.destroyed) sendJson(res,200,data);
    return;
  }

  if (pathname === '/api/wait' && req.method === 'GET') {
    const afterSeq = Number(url.searchParams.get('after_seq') || 0);
    const taskId = url.searchParams.get('task_id') || null;
    const typesParam = url.searchParams.get('types') || '';
    const types = typesParam ? typesParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
    const timeoutMs = Number(url.searchParams.get('timeout_ms') || 25000);
    const controller=new AbortController();
    res.once('close',()=>controller.abort());
    const result = await service.waitForEvent({ afterSeq, taskId, types, timeoutMs, recipient:url.searchParams.get('recipient'),signal:controller.signal });
    if(res.destroyed)return;
    result.next_seq = result.message?.seq ?? result.latest_seq;
    if (url.searchParams.get('compact') === '1' && result.message) {
      const {seq,task_id,revision,type,from,payload} = result.message;
      return sendJson(res,200,{matched:true,next_seq:seq,task_id,revision,type,from,
        status:result.task?.status,current_revision:result.task?.revision,reviewer:result.task?.reviewer_id,
        summary:String(payload.summary || payload.notes || payload.evidence || payload.reason || payload.title || '').slice(0,240)});
    }
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/mode' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = service.setCodotEnabled(Boolean(body.enabled), body.source || 'ui');
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/workspace' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = service.setWorkspace({
      project_id: body.project_id,
      workspace_root: body.workspace_root,
      make_default: body.make_default,
    });
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/mcp/status' && req.method === 'GET') {
    return sendJson(res, 200, service.getState().mcp_status);
  }

  if (pathname === '/api/mcp/install' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = service.autoConfigureCodexMcp({
      configPath: body.config_path || undefined,
      overwriteExisting: Boolean(body.overwrite),
    });
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/codex-usage' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    return sendJson(res, 200, service.getCodexUsage({ force }));
  }

  if (pathname === '/api/charter' && req.method === 'GET') {
    return sendJson(res, 200, service.getCharter());
  }

  if (pathname === '/api/charter/inject' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, service.reinjectCharter(body.reason || 'manual'));
  }

  if (pathname === '/api/charter/sync-agents' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, service.syncCharterToAgentsMd(body.target_path));
  }

  if (pathname === '/api/update/repo' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const repo = setUpdateRepo(config, body.repo || '');
    return sendJson(res, 200, { github_repo: repo });
  }

  if (pathname === '/api/update/check' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = await checkForUpdates(config, body.repo);
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/update/apply' && req.method === 'POST') {
    const result = await applyUpdate(config, { codotEnabled: service.store.isCodotEnabled() });
    if (result.updated) {
      service.emit('event', { kind: 'charter', charter: result.charter, timestamp: new Date().toISOString() });
    }
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/reviewers/config' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, service.setMaxReviewers(body.max_reviewers, body.source || 'ui'));
  }

  if (pathname === '/api/reviewers/rebalance' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, service.rebalanceReviewers(body.source || 'ui'));
  }

  if (pathname === '/api/agents/heartbeat' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = service.reportAgentActivity(body, body.source || 'api');
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST' && ['/api/speed','/api/batch','/api/review-claim','/api/review-batch'].includes(pathname)) {
    const body=await readJsonBody(req);
    if (pathname==='/api/speed') return sendJson(res,200,service.configureSpeed(body));
    if (pathname==='/api/review-claim') return sendJson(res,200,service.claimReview(body));
    if (pathname==='/api/review-batch') return sendJson(res,200,service.reviewBatch(body));
    return sendJson(res,201,service.createBatch(body.tasks,body.source||'api'));
  }

  if (pathname === '/api/pool' && req.method === 'GET') {
    return sendJson(res,200,service.pool.snapshot());
  }
  if (pathname === '/api/pool/profile' && req.method === 'POST') {
    const body=await readJsonBody(req);
    service.pool.profile(body.agent_id,body);
    service.dispatchPool();
    return sendJson(res,200,service.pool.snapshot());
  }

  if (pathname === '/api/tasks' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = service.createTask(body, body.source || 'api');
    return sendJson(res, result.duplicate ? 200 : 201, result);
  }

  if (pathname === '/api/messages' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = service.sendMessage(body, body.source==='cache'?'api':body.source || 'api');
    return sendJson(res, result.duplicate ? 200 : 201, result);
  }

  const cancelMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelMatch && req.method === 'POST') {
    const body = await readJsonBody(req);
    const taskId = decodeURIComponent(cancelMatch[1]);
    const result = service.cancelTask(taskId, body.reason, body.from || 'commander', body.source || 'ui',body.revision);
    return sendJson(res, 200, result);
  }

  const reviewMatch = /^\/api\/tasks\/([^/]+)\/review$/.exec(pathname);
  if (reviewMatch && req.method === 'POST') {
    const body = await readJsonBody(req);
    const taskId = decodeURIComponent(reviewMatch[1]);
    const result = service.submitReview(taskId, body, body.source || 'ui');
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/stop-project' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const id = String(body.project_id || '').trim();
    if (!id) return sendJson(res, 400, {error:'Project ID required'});
    return sendJson(res, 200, service.stopAll('Project stop', 'ui', id));
  }

  if (pathname === '/api/stop-all' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = service.stopAll(body.reason, 'ui');
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/selftest' && req.method === 'POST') {
    const result = service.runSelfTest();
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/export' && req.method === 'GET') {
    const pages = service.store.exportJsonlChunks(url.searchParams.get('project_id'));
    let page = pages.next(); // Report initial query errors before committing headers.
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Content-Disposition': 'attachment; filename="codot-events.jsonl"',
    });
    if (page.done) return res.end();
    try {
      await pipeline(async function* ({ signal }) {
        while (!page.done) {
          yield page.value;
          await yieldTurn(); // Let the relay process other requests even on fast connections.
          if (signal.aborted || res.destroyed) return;
          page = pages.next();
        }
      }, res);
    } catch {
      // A JSON error appended to a partial export would look like another event.
      res.destroy();
    }
    return;
  }

  return sendJson(res, 404, { error: 'NOT_FOUND', message: `Unknown API route: ${pathname}` });
}

function serveStatic(pathname, res) {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const fullPath = path.resolve(UI_DIR, rel);
  const relativeCheck = path.relative(UI_DIR, fullPath);
  const escapesUi = relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck);
  if (escapesUi || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    const fallback = path.join(UI_DIR, 'index.html');
    if (fs.existsSync(fallback)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(fallback));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  res.end(fs.readFileSync(fullPath));
}

function isAllowedHost(hostHeader, configPort, localPort) {
  const ports = new Set([configPort, localPort].filter((p) => Number.isFinite(Number(p)) && Number(p) > 0));
  const allowed = new Set(['127.0.0.1', 'localhost', '[::1]']);
  for (const p of ports) {
    allowed.add(`127.0.0.1:${p}`);
    allowed.add(`localhost:${p}`);
    allowed.add(`[::1]:${p}`);
  }
  return allowed.has(hostHeader);
}

function isAllowedOrigin(origin, port, localPort) {
  const ports = new Set([port, localPort].filter((p) => Number.isFinite(Number(p)) && Number(p) > 0));
  const allowed = new Set();
  for (const p of ports) {
    allowed.add(`http://127.0.0.1:${p}`);
    allowed.add(`http://localhost:${p}`);
    allowed.add(`http://[::1]:${p}`);
  }
  return allowed.has(origin);
}

function isAuthorized(req, url, expectedToken) {
  const header = String(req.headers.authorization || '');
  let candidate = '';
  if (header.toLowerCase().startsWith('bearer ')) {
    candidate = header.slice(7).trim();
  } else if (url.searchParams.get('token')) {
    candidate = url.searchParams.get('token').trim();
  }
  if (!candidate || !expectedToken) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expectedToken);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new CodotError('BODY_TOO_LARGE', 'Request body too large.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new CodotError('INVALID_JSON', 'Request body must be valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function buildMcpSnippet(config) {
  const cliPath = path.resolve(__dirname, '../cli.mjs');
  return {
    mcpServers: {
      codot: {
        command: process.env.CODOT_NODE_BIN || process.execPath,
        args: [cliPath, 'mcp'],
        env: {
          CODOT_DATA_DIR: config.dataDir,
          CODOT_PORT: String(config.port),
        },
      },
    },
  };
}
