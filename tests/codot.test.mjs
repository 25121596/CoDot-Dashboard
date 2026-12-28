import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadOrCreateConfig } from '../src/core/config.mjs';
import { CodotService } from '../src/core/service.mjs';
import { SpoolWatcher } from '../src/core/spool.mjs';
import { CodotStore } from '../src/core/store.mjs';
import { createCodotServer } from '../src/adapters/server.mjs';
import { injectAgentsMdPointer, injectCharter } from '../src/core/charter.mjs';
import { compareVersions, normalizeRepo } from '../src/core/updater.mjs';
import { CodexUsageScanner } from '../src/core/codexUsage.mjs';
import { getCodexMcpStatus, installCodexMcp } from '../src/core/mcpSetup.mjs';

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codot-test-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = loadOrCreateConfig({
    dataDir: path.join(dir, 'data'),
    port: 0,
    workspaceRoot: workspace,
    projectId: 'test-proj',
  });
  const store = new CodotStore(config.dbPath, config);
  const service = new CodotService(config, store, {
    codexUsageOptions: { sessionsDir: path.join(dir, 'empty-sessions') },
  });
  return { dir, workspace, config, store, service };
}

test('full workflow: ASSIGN -> dedup -> ACK -> RESULT -> self-review guard -> REVIEW -> DONE', () => {
  const env = makeTempEnv();
  try {
    const created = env.service.createTask({
      title: 'Implement parser',
      assignee: 'worker-2',
      reviewer_id: 'reviewer-1',
      objective: 'Build and test parser module.',
      allowed_paths: ['src/parser.mjs'],
    });
    assert.equal(created.duplicate, false);
    assert.equal(created.task.status, 'ASSIGNED');

    // Duplicate message_id ignored cleanly
    const dup = env.service.sendMessage(created.message);
    assert.equal(dup.duplicate, true);
    assert.equal(dup.reason, 'DUPLICATE_MESSAGE_ID');

    // Spool inbox copy written
    const workerInbox = path.join(env.config.spoolDir, 'inbox', 'worker-2');
    assert.ok(fs.readdirSync(workerInbox).some((f) => f.endsWith('_ASSIGN.json')));

    // ACK -> RUNNING
    const ack = env.service.sendMessage({
      task_id: created.task.task_id,
      revision: 1,
      type: 'ACK',
      from: 'worker-2',
      to: ['relay', 'commander'],
      payload: { status: 'RUNNING' },
    });
    assert.equal(ack.task.status, 'RUNNING');

    // RESULT -> PENDING_REVIEW
    const res = env.service.sendMessage({
      task_id: created.task.task_id,
      revision: 1,
      type: 'RESULT',
      from: 'worker-2',
      to: ['reviewer-1', 'relay'],
      payload: {
        status: 'DONE',
        artifacts: ['src/parser.mjs'],
        evidence: 'All 5 assertions pass.',
      },
    });
    assert.equal(res.task.status, 'PENDING_REVIEW');

    // Author cannot perform own first-round review
    assert.throws(() => {
      env.service.submitReview(created.task.task_id, { from: 'worker-2', verdict: 'PASS' });
    }, /cannot perform its own first-round review/);

    // Independent first-round review -> PENDING_FINAL
    const r1 = env.service.submitReview(created.task.task_id, {
      from: 'reviewer-1',
      verdict: 'PASS',
      evidence: 'Verified parser output.',
    });
    assert.equal(r1.task.status, 'PENDING_FINAL');

    // Commander final approval -> DONE
    const final = env.service.submitReview(created.task.task_id, {
      from: 'commander',
      verdict: 'PASS',
      evidence: 'Accepted.',
    });
    assert.equal(final.task.status, 'DONE');
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('CoDot OFF switch blocks new ASSIGN while allowing CANCEL and reads', () => {
  const env = makeTempEnv();
  try {
    const t = env.service.createTask({
      title: 'Active task',
      assignee: 'worker-2',
      objective: 'Run task.',
    });
    env.service.setCodotEnabled(false, 'test');
    assert.equal(env.service.getState().codot_enabled, false);

    assert.throws(() => {
      env.service.createTask({
        title: 'Blocked task',
        assignee: 'worker-3',
        objective: 'Should fail while OFF.',
      });
    }, /CoDot mode is currently OFF/);

    const cancelled = env.service.cancelTask(t.task.task_id, 'Stopping now');
    assert.equal(cancelled.task.status, 'CANCELLED');
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('detects overlapping allowed_paths across concurrent tasks and rejects traversal', () => {
  const env = makeTempEnv();
  try {
    assert.throws(() => {
      env.service.createTask({
        title: 'Unsafe',
        assignee: 'worker-2',
        objective: 'Try traversal.',
        allowed_paths: ['../secret.txt'],
      });
    }, /traverse parent directories/);

    env.service.createTask({
      title: 'Task A',
      assignee: 'worker-2',
      objective: 'Modify src dir.',
      allowed_paths: ['src'],
    });
    const b = env.service.createTask({
      title: 'Task B',
      assignee: 'worker-3',
      objective: 'Modify file inside src.',
      allowed_paths: ['src/app.mjs'],
    });
    assert.equal(b.conflicts.length, 1);
    assert.equal(env.service.getState().conflicts.length, 1);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('spool watcher ingests valid outbox envelope and rejects invalid json', () => {
  const env = makeTempEnv();
  const spool = new SpoolWatcher(env.config.spoolDir, env.service, 10000);
  try {
    const t = env.service.createTask({
      title: 'Spool test',
      assignee: 'worker-4',
      objective: 'Test file spool.',
    });
    const outbox = path.join(env.config.spoolDir, 'outbox');
    fs.writeFileSync(
      path.join(outbox, '01_ack.json'),
      JSON.stringify({
        task_id: t.task.task_id,
        revision: 1,
        type: 'ACK',
        from: 'worker-4',
        to: ['relay'],
        payload: { status: 'RUNNING' },
      })
    );
    fs.writeFileSync(path.join(outbox, '02_bad.json'), '{not valid json');

    spool.scan();

    assert.equal(env.store.getTask(t.task.task_id).status, 'RUNNING');
    assert.equal(fs.readdirSync(path.join(env.config.spoolDir, 'processed')).length, 1);
    assert.ok(fs.readdirSync(path.join(env.config.spoolDir, 'rejected')).some((f) => f.endsWith('.error.txt')));
  } finally {
    spool.stop();
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('HTTP API enforces Bearer token, serves dashboard HTML, and wakes /api/wait immediately', async () => {
  const env = makeTempEnv();
  const server = createCodotServer(env.config, env.service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  env.config.port = addr.port;
  env.config.baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const unauth = await fetch(`${env.config.baseUrl}/api/state`);
    assert.equal(unauth.status, 401);

    const htmlRes = await fetch(`${env.config.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('CoDot Dashboard'));

    const headers = {
      Authorization: `Bearer ${env.config.token}`,
      'Content-Type': 'application/json',
    };

    // Start long-poll wait BEFORE dispatching
    const waitPromise = fetch(`${env.config.baseUrl}/api/wait?after_seq=0&types=ASSIGN&timeout_ms=5000`, {
      headers,
    }).then((r) => r.json());

    await new Promise((r) => setTimeout(r, 40));

    const postRes = await fetch(`${env.config.baseUrl}/api/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Wait test',
        assignee: 'worker-5',
        objective: 'Wake up waiter.',
      }),
    });
    assert.equal(postRes.status, 201);

    const waited = await waitPromise;
    assert.equal(waited.matched, true);
    assert.equal(waited.message.type, 'ASSIGN');

    const selfTestRes = await fetch(`${env.config.baseUrl}/api/selftest`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(selfTestRes.status, 200);
    const selfData = await selfTestRes.json();
    assert.equal(selfData.dedup_verified, true);
    assert.equal(selfData.final_status, 'DONE');

    // UI cannot dispatch tasks; Codex/MCP/CLI owns dispatch
    const uiDispatch = await fetch(`${env.config.baseUrl}/api/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Blocked UI dispatch',
        objective: 'Should be rejected.',
        source: 'ui',
      }),
    });
    assert.equal(uiDispatch.status, 403);

    // Heartbeat reports non-CoDot "other work"
    const hbRes = await fetch(`${env.config.baseUrl}/api/agents/heartbeat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        agent_id: 'worker-3',
        scope: 'OTHER',
        activity: 'Debugging unrelated repo',
        project: 'side-project',
      }),
    });
    assert.equal(hbRes.status, 200);
    const hbData = await hbRes.json();
    assert.equal(hbData.agent.status, 'BUSY_OTHER');
    assert.equal(hbData.agent.activity_scope, 'OTHER');
    assert.equal(hbData.agent.activity_label, 'Debugging unrelated repo');
    assert.equal(hbData.agent.activity_project, 'side-project');

    // Charter endpoint serves auto-injected managed charter
    const chRes = await fetch(`${env.config.baseUrl}/api/charter`, { headers });
    assert.equal(chRes.status, 200);
    const chData = await chRes.json();
    assert.equal(chData.injected, true);
    assert.ok(chData.text.includes('CoDot'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('first-run charter injection, spool ON/OFF sync, history backup, and non-destructive AGENTS.md pointer', () => {
  const env = makeTempEnv();
  try {
    // Automatically injected on first service start
    const status = env.service.getState().charter;
    assert.equal(status.injected, true);
    assert.ok(fs.existsSync(status.managed_path));

    const workerCharter = path.join(env.config.spoolDir, 'inbox', 'worker-2', 'ACTIVE_CHARTER.md');
    assert.ok(fs.existsSync(workerCharter));

    // Turning OFF removes ACTIVE_CHARTER.md; turning ON restores it
    env.service.setCodotEnabled(false, 'test');
    assert.equal(fs.existsSync(workerCharter), false);
    env.service.setCodotEnabled(true, 'test');
    assert.equal(fs.existsSync(workerCharter), true);

    // Updating charter backs up old snapshot to history/
    const updated = injectCharter(env.config, {
      reason: 'test-update',
      codotEnabled: true,
      sourceText: '# CoDot Updated Charter\nNew rule.\n',
    });
    assert.equal(updated.changed, true);
    const historyDir = path.join(env.config.dataDir, 'charter', 'history');
    assert.ok(fs.readdirSync(historyDir).length >= 1);

    // Non-destructive AGENTS.md marked-block sync
    const fakeAgentsMd = path.join(env.dir, 'AGENTS.md');
    fs.writeFileSync(fakeAgentsMd, '# Personal Rules\nKeep this untouched.\n', 'utf8');
    injectAgentsMdPointer(env.config, { targetPath: fakeAgentsMd });
    const afterFirst = fs.readFileSync(fakeAgentsMd, 'utf8');
    assert.ok(afterFirst.includes('Keep this untouched.'));
    assert.ok(afterFirst.includes('CODOT:CHARTER:START'));
    assert.ok(fs.existsSync(`${fakeAgentsMd}.codot.bak`));

    // Second sync replaces marker block in-place without duplicating
    injectAgentsMdPointer(env.config, { targetPath: fakeAgentsMd });
    const afterSecond = fs.readFileSync(fakeAgentsMd, 'utf8');
    assert.equal(afterSecond.match(/CODOT:CHARTER:START/g)?.length, 1);

    // Version comparison & repo normalization helpers
    assert.equal(compareVersions('v0.2.0', '0.1.9'), 1);
    assert.equal(compareVersions('0.1.0', 'v0.1.0'), 0);
    assert.equal(normalizeRepo('https://github.com/octocat/codot.git'), 'octocat/codot');
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('CodexUsageScanner parses token_usage_record incrementally, deduplicates response_id, and reads rate_limits', () => {
  const env = makeTempEnv();
  const fakeSessions = path.join(env.dir, 'sessions', '2026', '12', '23');
  fs.mkdirSync(fakeSessions, { recursive: true });
  const rollout = path.join(fakeSessions, 'rollout-test.jsonl');
  const todayIso = new Date().toISOString();

  const lines = [
    JSON.stringify({
      timestamp: todayIso,
      type: 'token_usage_record',
      payload: {
        response_id: 'resp_1',
        model: 'test-model',
        usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1200 },
      },
    }),
    // Duplicate response_id should be ignored
    JSON.stringify({
      timestamp: todayIso,
      type: 'token_usage_record',
      payload: {
        response_id: 'resp_1',
        model: 'test-model',
        usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1200 },
      },
    }),
    JSON.stringify({
      timestamp: todayIso,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { model_context_window: 258400, total_token_usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 } },
        rate_limits: { plan_type: 'plus', primary: { used_percent: 42, window_minutes: 300, resets_at: 1900000000 }, secondary: { used_percent: 15, window_minutes: 10080, resets_at: 1900500000 } },
      },
    }),
  ];
  fs.writeFileSync(rollout, lines.join('\n') + '\n', 'utf8');

  try {
    const scanner = new CodexUsageScanner(env.config, { sessionsDir: path.join(env.dir, 'sessions') });
    const s1 = scanner.getSummary({ force: true });
    assert.equal(s1.available, true);
    assert.equal(s1.today.total_tokens, 1200);
    assert.equal(s1.today.calls, 1);
    assert.equal(s1.rate_limits.primary.used_percent, 42);
    assert.equal(s1.rate_limits.secondary.used_percent, 15);
    assert.equal(s1.by_model[0].model, 'test-model');

    // Append another record and confirm incremental scan picks it up cleanly
    fs.appendFileSync(
      rollout,
      JSON.stringify({
        timestamp: todayIso,
        type: 'token_usage_record',
        payload: {
          response_id: 'resp_2',
          model: 'test-model',
          usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 10, total_tokens: 600 },
        },
      }) + '\n',
      'utf8'
    );
    const s2 = scanner.getSummary({ force: true });
    assert.equal(s2.today.total_tokens, 1800);
    assert.equal(s2.today.calls, 2);

    // Exact 7 calendar days ending at today_key, matching last_7d
    assert.equal(s2.by_day.length, 7);
    assert.equal(s2.by_day[6].day, s2.today_key);
    assert.equal(s2.by_day.reduce((acc, d) => acc + d.total_tokens, 0), s2.last_7d.total_tokens);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('CodexUsageScanner resets expired rate-limit windows and rescans files with frozen mtimeMs', () => {
  const env = makeTempEnv();
  const now = new Date();
  const dayDir = path.join(
    env.dir,
    'sessions',
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  );
  fs.mkdirSync(dayDir, { recursive: true });
  const rollout = path.join(dayDir, 'rollout-frozen.jsonl');
  const todayIso = now.toISOString();
  const pastReset = Math.floor(Date.now() / 1000) - 3600;
  const futureReset = Math.floor(Date.now() / 1000) + 86400;

  fs.writeFileSync(
    rollout,
    JSON.stringify({
      timestamp: todayIso,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { model_context_window: 258400, total_token_usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
        rate_limits: {
          plan_type: 'plus',
          primary: { used_percent: 98, window_minutes: 300, resets_at: pastReset },
          secondary: { used_percent: 47, window_minutes: 10080, resets_at: futureReset },
        },
      },
    }) + '\n',
    'utf8'
  );
  const frozenTime = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
  fs.utimesSync(rollout, frozenTime, frozenTime);

  try {
    const scanner = new CodexUsageScanner(env.config, { sessionsDir: path.join(env.dir, 'sessions') });
    const s1 = scanner.getSummary({ force: true });
    assert.equal(s1.today.total_tokens, 150);
    assert.equal(s1.rate_limits.primary.expired, true);
    assert.equal(s1.rate_limits.primary.used_percent, 0);
    assert.equal(s1.rate_limits.primary.last_reported_used_percent, 98);
    assert.equal(s1.rate_limits.secondary.expired, false);
    assert.equal(s1.rate_limits.secondary.used_percent, 47);

    // Append while keeping mtimeMs frozen — scanner must still pick up the new bytes.
    fs.appendFileSync(
      rollout,
      JSON.stringify({
        timestamp: todayIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { model_context_window: 258400, total_token_usage: { input_tokens: 300, output_tokens: 100, total_tokens: 400 } },
        },
      }) + '\n',
      'utf8'
    );
    fs.utimesSync(rollout, frozenTime, frozenTime);
    const s2 = scanner.getSummary({ force: true });
    assert.equal(s2.today.total_tokens, 400);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('installCodexMcp backs up config.toml, writes managed block idempotently, and preserves manual sections', () => {
  const env = makeTempEnv();
  const cfgPath = path.join(env.dir, 'config.toml');
  fs.writeFileSync(cfgPath, '[other]\nkey = "value"\n', 'utf8');
  try {
    assert.equal(getCodexMcpStatus(env.config, cfgPath).configured, false);

    const first = installCodexMcp(env.config, { configPath: cfgPath });
    assert.equal(first.updated, true);
    assert.ok(fs.existsSync(`${cfgPath}.codot.bak`));
    assert.equal(getCodexMcpStatus(env.config, cfgPath).configured, true);

    const content1 = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(content1.includes('[other]'));
    assert.ok(content1.includes('[mcp_servers.codot]'));

    // Second run replaces managed block in place (no duplicate sections)
    const second = installCodexMcp(env.config, { configPath: cfgPath });
    assert.equal(second.updated, true);
    const content2 = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(content2.match(/\[mcp_servers\.codot\]/g)?.length, 1);

    // Existing manual section without markers is preserved
    const manualPath = path.join(env.dir, 'manual.toml');
    fs.writeFileSync(manualPath, '[mcp_servers.codot]\ncommand = "custom"\n', 'utf8');
    const manualRes = installCodexMcp(env.config, { configPath: manualPath });
    assert.equal(manualRes.updated, false);
    assert.equal(manualRes.already_configured, true);
    assert.ok(fs.readFileSync(manualPath, 'utf8').includes('command = "custom"'));
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('dynamic 1-3 reviewer pool balances 5 pending reviews across idle non-author agents and skips busy/other agents', () => {
  const env = makeTempEnv();
  try {
    // Worker-6 is actively coding a task
    // Worker-5 is busy with OTHER non-CoDot work
    env.service.reportAgentActivity({
      agent_id: 'worker-5',
      scope: 'OTHER',
      activity: 'Unrelated project',
    });

    // Start with max_reviewers = 1 -> all 5 pending reviews stack on reviewer-1
    env.service.setMaxReviewers(1, 'test');
    for (let i = 1; i <= 5; i++) {
      const tid = `TASK-R${i}`;
      env.service.createTask({
        task_id: tid,
        title: `Review item ${i}`,
        assignee: 'worker-6',
        objective: 'Submit for review.',
      });
      env.service.sendMessage({
        task_id: tid,
        revision: 1,
        type: 'RESULT',
        from: 'worker-6',
        to: ['reviewer-1', 'relay'],
        payload: { status: 'DONE', evidence: 'ok' },
      });
    }

    const coding = env.service.createTask({
      task_id: 'TASK-CODE',
      title: 'Worker-6 active coding',
      assignee: 'worker-6',
      objective: 'Keep running.',
    });
    env.service.sendMessage({
      task_id: coding.task.task_id,
      revision: 1,
      type: 'ACK',
      from: 'worker-6',
      to: ['relay'],
      payload: { status: 'RUNNING' },
    });

    const s1 = env.service.getState().reviewer_pool;
    assert.equal(s1.queued_reviews, 5);
    assert.equal(s1.active_reviewers.length, 1);
    assert.equal(s1.active_reviewers[0].id, 'reviewer-1');
    assert.equal(s1.active_reviewers[0].count, 5);

    // Dynamically expand to 3 reviewers -> automatically rebalances across reviewer-1, worker-2, worker-3 (never worker-5 or worker-6!)
    const expanded = env.service.setMaxReviewers(3, 'test');
    assert.equal(expanded.max_reviewers, 3);
    assert.ok(expanded.rebalance.moves.length >= 2);

    const s3 = env.service.getState().reviewer_pool;
    assert.equal(s3.active_reviewers.length, 3);
    const ids = new Set(s3.active_reviewers.map((r) => r.id));
    assert.ok(ids.has('reviewer-1'));
    assert.ok(ids.has('worker-2'));
    assert.ok(ids.has('worker-3'));
    assert.equal(ids.has('worker-5'), false);
    assert.equal(ids.has('worker-6'), false);
    assert.deepEqual(s3.active_reviewers.map((r) => r.count), [2, 2, 1]);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('background loop auto-rebalances pending reviews and pushes usage changes without manual refresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codot-loop-'));
  const workspace = path.join(dir, 'workspace');
  const sessionsDir = path.join(dir, 'sessions');
  const dayDir = path.join(sessionsDir, '2026', '12', '23');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dayDir, { recursive: true });
  const rollout = path.join(dayDir, 'rollout-live.jsonl');
  const todayIso = new Date().toISOString();
  fs.writeFileSync(
    rollout,
    JSON.stringify({
      timestamp: todayIso,
      type: 'token_usage_record',
      payload: {
        response_id: 'r1',
        model: 'test-model',
        usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      },
    }) + '\n',
    'utf8'
  );

  const config = loadOrCreateConfig({ dataDir: path.join(dir, 'data'), port: 0, workspaceRoot: workspace });
  const store = new CodotStore(config.dbPath, config);
  const service = new CodotService(config, store, { codexUsageOptions: { sessionsDir } });

  try {
    // Manually stack 3 reviews onto reviewer-1 to simulate imbalance
    store.setMaxReviewers(3);
    for (let i = 1; i <= 3; i++) {
      const tid = `TASK-L${i}`;
      service.createTask({ task_id: tid, title: `Loop ${i}`, assignee: 'worker-6', objective: 'test' });
      store.db.prepare("UPDATE tasks SET status = 'PENDING_REVIEW', author_id = 'worker-6', reviewer_id = 'reviewer-1' WHERE task_id = ?").run(tid);
    }

    const seenEvents = [];
    service.on('event', (evt) => seenEvents.push(evt));
    service.startBackgroundLoop({ rebalanceIntervalMs: 200, usageIntervalMs: 200 });

    // Append new token usage while loop is running
    await new Promise((r) => setTimeout(r, 80));
    fs.appendFileSync(
      rollout,
      JSON.stringify({
        timestamp: todayIso,
        type: 'token_usage_record',
        payload: {
          response_id: 'r2',
          model: 'test-model',
          usage: { input_tokens: 300, output_tokens: 100, total_tokens: 400 },
        },
      }) + '\n',
      'utf8'
    );

    await new Promise((r) => setTimeout(r, 420));

    assert.ok(seenEvents.some((e) => e.kind === 'reviewers' && e.moves.length >= 1), 'expected auto-rebalance event');
    const usageEvts = seenEvents.filter((e) => e.kind === 'usage');
    assert.ok(usageEvts.length >= 1, 'expected auto usage event');
    assert.equal(usageEvts[usageEvts.length - 1].codex_usage.today.total_tokens, 550);
  } finally {
    service.stopBackgroundLoop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


function isolated(name, run) {
  test(name, async () => {
    const env = makeTempEnv();
    const {service:s,store:db} = env;
    const assign = (task_id,agent='worker-2') => s.createTask({task_id,assignee:agent,objective:'fixture'});
    const send = (task_id,type,from='worker-2',payload={}) =>
      s.sendMessage({task_id,revision:1,type,from,to:['commander'],payload});
    try { await run({s,db,assign,send,env}); }
    finally { s.stopBackgroundLoop(); db.close(); fs.rmSync(env.dir,{recursive:true,force:true}); }
  });
}

isolated('wake once per revision, escalate once and suppress on OFF, ACK and cancel', ({s,db,assign,send}) => {
  assign('a');assign('b','worker-3');assign('c','worker-4');
  send('b','ACK','worker-3');s.cancelTask('c');
  const t=Date.now();
  const count = type=>db.listMessages({type}).length;
  s.setCodotEnabled(false);s.checkReceipts(t+200000);assert.equal(count('WAKE'),0);
  s.setCodotEnabled(true);s.checkReceipts(t+80000);assert.equal(count('WAKE'),0);
  s.checkReceipts(t+96000);s.checkReceipts(t+97000);
  assert.equal(count('WAKE'),1);assert.equal(count('ACK_TIMEOUT'),0);
  s.checkReceipts(t+190000);s.checkReceipts(t+200000);
  assert.equal(count('ACK_TIMEOUT'),1);
  s.cancelTask('a');assign('a');s.checkReceipts(Date.now()+95000);assert.equal(count('WAKE'),2);
  assert.throws(()=>send('a','ACK'),/revision/);
});

isolated('late ACK and RESULT cannot resurrect cancelled task or seat',({s,db,assign,send})=>{
  assign('a');s.cancelTask('a');send('a','ACK');send('a','RESULT');
  assert.equal(db.getTask('a').status,'CANCELLED');
  const seat=()=>db.listAgents().find(a=>a.id==='worker-2');
  assert.equal(seat().status,'IDLE');
  db.updateAgent('worker-2',{status:'RUNNING',current_task_id:'a'});
  db.reconcileSeats();assert.equal(seat().current_task_id,null);
  assign('b');assign('c');s.cancelTask('c');assert.equal(seat().current_task_id,'b');
});

isolated('review changes notify both seats; stale reviewer rejected and repeats deduped',({s,db,assign,send})=>{
  s.setMaxReviewers(1);
  for (const id of ['a','b']) {assign(id);send(id,'RESULT');}
  s.setMaxReviewers(3);s.rebalanceReviewers();s.rebalanceReviewers();
  const b=db.getTask('b');
  assert.notEqual(b.reviewer_id,'reviewer-1');
  assert.equal(db.listMessages({type:'REVIEW_RELEASE'}).length,1);
  assert.equal(db.listMessages({type:'REVIEW_REQUEST'}).length,2); // only the first queued review is actionable
  assert.throws(()=>s.submitReview('b',{from:'reviewer-1',verdict:'PASS'}),/current reviewer/);
  s.submitReview('b',{from:b.reviewer_id,verdict:'PASS'});
  assert.equal(db.getTask('b').status,'PENDING_FINAL');
});

isolated('standby wakes repeatedly and skips old assignments and acknowledged work',async({s,db,assign,send})=>{
  assign('old');s.cancelTask('old');
  const after=db.getLatestSeq();
  const wait=s.standby('worker-2',after,1000);
  assert.ok(s.waiters.has('worker-2'));
  assign('a');const first=await wait;assert.equal(first.task_id,'a');
  send('a','ACK');send('a','RESULT');assign('b');
  const second=await s.standby('worker-2',after,1000);
  assert.equal(second.task_id,'b');assert.ok(second.next_seq>first.next_seq);
  assert.equal(s.waiters.size,0);
});

isolated('compact HTTP event cursor reads backlog in order past 50 and 500 messages',async({env,s,db,assign})=>{
  assign('first');assign('second','worker-3');
  for(let i=0;i<510;i++)db.insertMessage({project_id:'test',workspace_root:env.workspace,
    task_id:'second',revision:1,type:'PROGRESS',from:'commander',to:['commander'],payload:{}});
  const server=createCodotServer(env.config,s);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const get=async path=>(await fetch('http://127.0.0.1:'+server.address().port+path,
      {headers:{Authorization:'Bearer '+env.config.token}})).json();
    const a=await get('/api/wait?types=ASSIGN&recipient=worker-2&compact=1');
    assert.equal(a.task_id,'first');assert.equal(a.message,undefined);
    const b=await get('/api/standby?seat=worker-3&timeout_ms=500&after_seq='+a.next_seq);
    assert.equal(b.task_id,'second');
  } finally {server.close();}
});


isolated('standby receives final release after review without a new assignment',async({s,db,assign,send})=>{
  assign('a');send('a','ACK');send('a','RESULT');
  const cursor=db.getLatestSeq();
  const wait=s.standby('worker-2',cursor,1000);
  s.submitReview('a',{from:'reviewer-1',verdict:'PASS'});
  s.submitReview('a',{from:'commander',verdict:'PASS'});
  const e=await wait;
  assert.equal(e.type,'TASK_CLOSED');
  assert.equal(e.status,'DONE');
});


isolated('six slots execute, priority wins next release, no double booking, no relay',({s,db})=>{
  const make=(id,p=0)=>s.createTask({task_id:id,objective:'work',priority:p});
  const active=Array.from({length:6},(_,i)=>make('n'+i).task.assignees[0]);
  assert.deepEqual([...active].sort(),['reviewer-1','worker-2','worker-3','worker-4','worker-5','worker-6']);
  assert.equal(make('low').task.status,'QUEUED');
  assert.equal(make('high',90).message,null);
  assert.equal(db.listMessages({type:'ASSIGN'}).length,6);
  s.cancelTask('n1');
  assert.deepEqual(db.getTask('high').assignees,[active[1]]);
  assert.equal(db.getTask('low').status,'QUEUED');
  s.stopAll();assert.equal(db.getTask('low').status,'CANCELLED');
  assert.equal(db.listMessages({type:'ASSIGN'}).length,7);
});
isolated('dependency, path locks, pinned busy seat and skills; no dispatch while OFF',({s,db,assign})=>{
  const make=(id,obj)=>s.createTask({task_id:id,objective:'work',...obj}).task;
  assert.deepEqual(make('a',{required_tags:['database'],allowed_paths:['src']}).assignees,['worker-3']);
  assert.equal(make('b',{allowed_paths:['src/x']}).status,'QUEUED');
  assert.equal(make('c',{depends_on:['a']}).status,'QUEUED');
  assert.equal(assign('p','worker-3').task.status,'QUEUED');
  assert.throws(()=>make('cycle',{depends_on:['cycle']}),/Cyclic/);
  s.setCodotEnabled(false);s.cancelTask('a');assert.equal(db.getTask('b').status,'QUEUED');
  s.setCodotEnabled(true);assert.equal(db.getTask('b').status,'ASSIGNED');
  assert.equal(db.getTask('c').status,'QUEUED');
  assert.equal(make('d',{required_tags:['unavailable']}).status,'QUEUED');
});
isolated('author history across revisions and automatic review excludes the new author',({s,db,assign,send})=>{
  assign('a');send('a','RESULT');
  const first=db.getTask('a').reviewer_id;
  s.submitReview('a',{from:first,verdict:'REWORK'});
  assign('a','worker-3');
  s.sendMessage({task_id:'a',revision:2,type:'RESULT',from:'worker-3',to:['commander']});
  assert.ok(!['worker-2','worker-3'].includes(db.getTask('a').reviewer_id));
  assert.throws(()=>s.submitReview('a',{from:'worker-2',verdict:'PASS'}));
});
isolated('restart, skills, no duplicate dispatch and OTHER exclusion',({s,db,env})=>{
  s.reportAgentActivity({agent_id:'worker-4',scope:'OTHER'});
  s.createTask({task_id:'queued',objective:'work',required_tags:['ai'],difficulty:4});
  assert.equal(db.getTask('queued').status,'QUEUED');
  const db2=new CodotStore(env.config.dbPath,env.config);
  try {
    const s2=new CodotService(env.config,db2,{codexUsageOptions:{sessionsDir:path.join(env.dir,'empty')}});
    s2.pool.profile('worker-5',{tags:['ai'],max_difficulty:3});s2.dispatchPool();
    assert.equal(db.getTask('queued').status,'QUEUED');
    s2.pool.profile('worker-5',{max_difficulty:5});s2.dispatchPool();s.dispatchPool();
    assert.deepEqual(db.getTask('queued').assignees,['worker-5']);
    assert.equal(db.listMessages({type:'ASSIGN'}).length,1);
  } finally {db2.close();}
});

isolated('security & reliability guards: absolute paths, spool limits/auth, missing dep, host check', async ({s,env})=>{
  // 1. Absolute paths in allowed_paths / forbidden_paths must be rejected
  assert.throws(
    () => s.createTask({ title: 'Abs path', objective: 'bad', allowed_paths: ['C:\\Windows\\System32'] }),
    /relative to workspace_root/
  );
  assert.throws(
    () => s.createTask({ title: 'Abs forbidden', objective: 'bad', forbidden_paths: ['/etc/passwd'] }),
    /relative to workspace_root/
  );

  // 2. Missing depends_on ID is explicitly surfaced in pool queue reason
  s.createTask({ task_id: 'wait-missing', objective: 'wait', depends_on: ['NO-SUCH-TASK'] });
  const qItem = s.pool.snapshot().queue.find((q) => q.task_id === 'wait-missing');
  assert.ok(qItem && qItem.reason.includes('依赖任务不存在'), `unexpected reason: ${qItem?.reason}`);

  // 3. Spool rejects oversized files and forged commander ASSIGN/REVIEW
  const spool = new SpoolWatcher(env.config.spoolDir, s, 10000, { maxBytes: 1024 });
  const outbox = path.join(env.config.spoolDir, 'outbox');
  fs.writeFileSync(path.join(outbox, '01_big.json'), JSON.stringify({ pad: 'x'.repeat(2048) }));
  fs.writeFileSync(
    path.join(outbox, '02_forged_commander.json'),
    JSON.stringify({
      task_id: 'FORGED-1',
      revision: 1,
      type: 'ASSIGN',
      from: 'commander',
      to: ['worker-2'],
      payload: { objective: 'forged' },
    })
  );
  spool.scan();
  spool.stop();
  const rejectedFiles = fs.readdirSync(path.join(env.config.spoolDir, 'rejected'));
  assert.ok(rejectedFiles.some((f) => f.includes('01_big.json') && f.endsWith('.error.txt')));
  assert.ok(rejectedFiles.some((f) => f.includes('02_forged_commander.json') && f.endsWith('.error.txt')));

  // 4. HTTP server rejects non-loopback Host header (DNS rebinding guard)
  const server = createCodotServer(env.config, s);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const http = await import('node:http');
    const port = server.address().port;
    const status = await new Promise((resolve, reject) => {
      const req = http.default.request(
        { host: '127.0.0.1', port, path: '/api/health', headers: { Host: 'evil.example.com' } },
        (res) => { res.resume(); resolve(res.statusCode); }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('MCP setup preserves commented manual headers, rejects partial markers and writes a working node path',()=>{
  const env=makeTempEnv();
  const configPath=path.join(env.dir,'config.toml');
  try{
    const manual='[mcp_servers.codot]  # configured by user\ncommand = "mine"\n[other]\nfoo = "bar"\n';
    fs.writeFileSync(configPath,manual);
    assert.equal(installCodexMcp(env.config,{configPath}).updated,false);
    assert.equal(fs.readFileSync(configPath,'utf8'),manual);
    installCodexMcp(env.config,{configPath,overwriteExisting:true,nodeCommand:process.execPath});
    const changed=fs.readFileSync(configPath,'utf8');
    assert.ok(changed.includes(process.execPath.split(path.sep).join('/')));
    assert.ok(changed.includes('[other]'));
    assert.equal(changed.split('[mcp_servers.codot]').length,2);
    fs.writeFileSync(configPath,'# CODOT:MCP:START');
    assert.throws(()=>installCodexMcp(env.config,{configPath}));
    assert.equal(fs.readFileSync(configPath,'utf8'),'# CODOT:MCP:START');
  }finally{env.store.close();fs.rmSync(env.dir,{recursive:true,force:true})}
});
