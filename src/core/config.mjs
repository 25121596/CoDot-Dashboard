import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 4782;
export const DEFAULT_HOST = '127.0.0.1';
export const MAX_MESSAGE_BYTES = 128 * 1024; // 128 KB max control-plane envelope

const defaultModelLabel = () => String(process.env.CODOT_DEFAULT_MODEL || '').trim() || 'configured by user';

export const DEFAULT_AGENTS = [
  { id: 'commander', label: 'Codex', role: 'commander', slot: 0, note: 'Direction, dispatch & final review' },
  { id: 'relay', label: 'Dots (Relay)', role: 'relay', slot: 'R', note: 'Verbatim relay only (no decisions or coding)' },
  { id: 'reviewer-1', label: '1号 动态席', role: 'reviewer', slot: 1, note: 'Execution / independent review' },
  { id: 'worker-2', label: '2号 动态席', role: 'worker', slot: 2, note: 'Execution / independent review' },
  { id: 'worker-3', label: '3号 动态席', role: 'worker', slot: 3, note: 'Execution / independent review' },
  { id: 'worker-4', label: '4号 动态席', role: 'worker', slot: 4, note: 'Execution / independent review' },
  { id: 'worker-5', label: '5号 动态席', role: 'worker', slot: 5, note: 'Execution / independent review' },
  { id: 'worker-6', label: '6号 动态席', role: 'worker', slot: 6, note: 'Execution / independent review' },
];

export function buildDefaultAgents(defaultModel = defaultModelLabel()) {
  const suffix = defaultModel && defaultModel !== 'configured by user' ? ` · Default: ${defaultModel}` : '';
  return DEFAULT_AGENTS.map((a) => (
    ['reviewer', 'worker'].includes(a.role) ? { ...a, note: `${a.note}${suffix}` } : { ...a }
  ));
}

export function resolveDataDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.CODOT_DATA_DIR) return path.resolve(process.env.CODOT_DATA_DIR);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'codot');
  }
  return path.join(os.homedir(), '.codot');
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function loadOrCreateConfig(options = {}) {
  const dataDir = ensureDir(resolveDataDir(options.dataDir));
  const configPath = path.join(dataDir, 'config.json');
  const tokenPath = path.join(dataDir, 'auth.token');
  const dbPath = path.join(dataDir, 'codot.db');
  const spoolDir = ensureDir(path.join(dataDir, 'spool'));

  for (const sub of ['outbox', 'processed', 'rejected', 'inbox']) {
    ensureDir(path.join(spoolDir, sub));
  }

  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      fileConfig = {};
    }
  }

  const host = DEFAULT_HOST; // Security invariant: always loopback-only
  const port = Number(options.port || process.env.CODOT_PORT || fileConfig.port || DEFAULT_PORT);
  const projectId = String(options.projectId || fileConfig.projectId || 'default');
  const workspaceRoot = path.resolve(options.workspaceRoot || fileConfig.workspaceRoot || process.cwd());
  const agents = Array.isArray(fileConfig.agents) && fileConfig.agents.length > 0
    ? fileConfig.agents
    : buildDefaultAgents(process.env.CODOT_DEFAULT_MODEL || fileConfig.defaultModel || 'configured by user');

  for (const agent of agents) {
    ensureDir(path.join(spoolDir, 'inbox', sanitizeAgentId(agent.id)));
  }

  let token = '';
  if (process.env.CODOT_TOKEN && process.env.CODOT_TOKEN.trim().length >= 16) {
    token = process.env.CODOT_TOKEN.trim();
  } else if (fs.existsSync(tokenPath)) {
    token = fs.readFileSync(tokenPath, 'utf8').trim();
  }
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  const config = {
    dataDir,
    configPath,
    tokenPath,
    dbPath,
    spoolDir,
    host,
    port,
    projectId,
    workspaceRoot,
    agents,
    token,
    baseUrl: `http://${host}:${port}`,
  };

  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          port,
          projectId,
          workspaceRoot,
          agents,
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
  }

  return config;
}

export function saveConfigPatch(config, patch) {
  let current = {};
  if (fs.existsSync(config.configPath)) {
    try {
      current = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
    } catch {
      current = {};
    }
  }
  const next = {
    ...current,
    ...patch,
  };
  fs.writeFileSync(config.configPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

export function sanitizeAgentId(id) {
  return String(id || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
}
