import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, sanitizeAgentId } from './config.mjs';
import { resolveCodexHome } from './platform.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '../..');
export const BUNDLED_CHARTER_PATH = path.join(APP_ROOT, 'CHARTER.md');
export const PACKAGE_JSON_PATH = path.join(APP_ROOT, 'package.json');

const MARKER_START_RE = /<!--\s*CODOT:CHARTER:START(?:\s+v?[^\s>]*)?\s*-->/;
const MARKER_END = '<!-- CODOT:CHARTER:END -->';

export function getAppVersion(appRoot = APP_ROOT) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    return String(pkg.version || '0.1.0');
  } catch {
    return '0.1.0';
  }
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function getCharterPaths(config) {
  const charterDir = ensureDir(path.join(config.dataDir, 'charter'));
  const historyDir = ensureDir(path.join(charterDir, 'history'));
  return {
    charterDir,
    historyDir,
    managedPath: path.join(charterDir, 'CHARTER.md'),
    metaPath: path.join(charterDir, 'meta.json'),
    sourcePath: path.join(APP_ROOT, 'CHARTER.md'),
  };
}

export function readCharterStatus(config) {
  const paths = getCharterPaths(config);
  let meta = null;
  if (fs.existsSync(paths.metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(paths.metaPath, 'utf8'));
    } catch {
      meta = null;
    }
  }
  const hasManaged = fs.existsSync(paths.managedPath);
  const text = hasManaged
    ? fs.readFileSync(paths.managedPath, 'utf8')
    : (fs.existsSync(paths.sourcePath) ? fs.readFileSync(paths.sourcePath, 'utf8') : '');
  const sha256 = text ? sha256Text(text) : '';
  const appVersion = getAppVersion();

  return {
    injected: hasManaged && Boolean(meta),
    app_version: appVersion,
    charter_version: meta?.charter_version || appVersion,
    sha256,
    sha256_short: sha256 ? sha256.slice(0, 12) : '',
    managed_path: paths.managedPath,
    injected_at: meta?.injected_at || null,
    agents_md_synced: Boolean(meta?.agents_md_synced),
    agents_md_path: meta?.agents_md_path || defaultCodexAgentsPath(),
  };
}

export function readCharterText(config) {
  const paths = getCharterPaths(config);
  if (fs.existsSync(paths.managedPath)) {
    return fs.readFileSync(paths.managedPath, 'utf8');
  }
  if (fs.existsSync(paths.sourcePath)) {
    return fs.readFileSync(paths.sourcePath, 'utf8');
  }
  return '';
}

export function injectCharter(config, { reason = 'bootstrap', codotEnabled = true, sourceText = null } = {}) {
  const paths = getCharterPaths(config);
  const appVersion = getAppVersion();
  const text = sourceText !== null
    ? String(sourceText)
    : (fs.existsSync(paths.sourcePath) ? fs.readFileSync(paths.sourcePath, 'utf8') : '');

  if (!text) {
    return { injected: false, reason: 'CHARTER_SOURCE_MISSING', status: readCharterStatus(config) };
  }

  let prevMeta = null;
  if (fs.existsSync(paths.metaPath)) {
    try {
      prevMeta = JSON.parse(fs.readFileSync(paths.metaPath, 'utf8'));
    } catch {
      prevMeta = null;
    }
  }

  const nextHash = sha256Text(text);
  const changed = !prevMeta || prevMeta.sha256 !== nextHash || prevMeta.charter_version !== appVersion;

  // Preserve previous managed charter snapshot before overwriting on updates.
  if (changed && fs.existsSync(paths.managedPath) && prevMeta?.charter_version) {
    const backupName = `CHARTER-v${String(prevMeta.charter_version).replace(/[^A-Za-z0-9._-]/g, '_')}.md`;
    const backupPath = path.join(paths.historyDir, backupName);
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(paths.managedPath, backupPath);
    }
  }

  fs.writeFileSync(paths.managedPath, text, 'utf8');

  const meta = {
    charter_version: appVersion,
    sha256: nextHash,
    injected_at: new Date().toISOString(),
    reason,
    agents_md_synced: Boolean(prevMeta?.agents_md_synced),
    agents_md_path: prevMeta?.agents_md_path || defaultCodexAgentsPath(),
  };
  fs.writeFileSync(paths.metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');

  syncSpoolCharter(config, codotEnabled, text, meta);

  // If user previously opted into Codex AGENTS.md managed block sync, refresh that block automatically.
  if (meta.agents_md_synced && meta.agents_md_path && fs.existsSync(meta.agents_md_path)) {
    injectAgentsMdPointer(config, { targetPath: meta.agents_md_path, onlyIfMarkerPresent: true });
  }

  return {
    injected: true,
    changed,
    status: readCharterStatus(config),
  };
}

export function ensureCharterBootstrapped(config, codotEnabled = true) {
  const paths = getCharterPaths(config);
  const appVersion = getAppVersion();
  let meta = null;
  if (fs.existsSync(paths.metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(paths.metaPath, 'utf8'));
    } catch {
      meta = null;
    }
  }
  const needsInject = !fs.existsSync(paths.managedPath)
    || !meta
    || meta.charter_version !== appVersion;

  if (needsInject) {
    return injectCharter(config, { reason: meta ? 'version-upgrade' : 'first-run', codotEnabled });
  }

  const text = fs.readFileSync(paths.managedPath, 'utf8');
  syncSpoolCharter(config, codotEnabled, text, meta);
  return { injected: true, changed: false, status: readCharterStatus(config) };
}

export function syncSpoolCharter(config, codotEnabled, textOverride = null, metaOverride = null) {
  const inboxRoot = path.join(config.spoolDir, 'inbox');
  const agents = config.agents || [];
  const text = textOverride ?? readCharterText(config);
  const status = metaOverride || readCharterStatus(config);

  for (const a of agents) {
    const dir = ensureDir(path.join(inboxRoot, sanitizeAgentId(a.id)));
    const target = path.join(dir, 'ACTIVE_CHARTER.md');
    if (codotEnabled && text) {
      const header = [
        '---',
        `codot_charter_version: "${status.charter_version || getAppVersion()}"`,
        `codot_charter_sha256: "${status.sha256 || sha256Text(text)}"`,
        'codot_mode: "ON"',
        '---',
        '',
      ].join('\n');
      fs.writeFileSync(target, header + text, 'utf8');
    } else if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
    }
  }
}

export function defaultCodexAgentsPath() {
  return path.join(resolveCodexHome(), 'AGENTS.md');
}

export function detectPersonalCharterConflict(targetPath = defaultCodexAgentsPath()) {
  if (!fs.existsSync(targetPath)) return { exists: false, has_personal_charter: false, has_codot_block: false };
  const content = fs.readFileSync(targetPath, 'utf8');
  const patternStr = String(process.env.CODOT_PERSONAL_CHARTER_PATTERN || '').trim();
  let hasPersonalCharter = false;
  if (patternStr) {
    try {
      hasPersonalCharter = new RegExp(patternStr).test(content);
    } catch {
      hasPersonalCharter = content.includes(patternStr);
    }
  }
  return {
    exists: true,
    has_personal_charter: hasPersonalCharter,
    has_codot_block: MARKER_START_RE.test(content) && content.includes(MARKER_END),
  };
}

export function injectAgentsMdPointer(config, { targetPath = defaultCodexAgentsPath(), onlyIfMarkerPresent = false } = {}) {
  const paths = getCharterPaths(config);
  const status = readCharterStatus(config);
  const resolvedTarget = path.resolve(targetPath);

  const existing = fs.existsSync(resolvedTarget) ? fs.readFileSync(resolvedTarget, 'utf8') : '';
  const hasStart = MARKER_START_RE.test(existing);
  const hasEnd = existing.includes(MARKER_END);

  if (onlyIfMarkerPresent && !(hasStart && hasEnd)) {
    return { updated: false, reason: 'NO_MANAGED_BLOCK' };
  }

  const block = [
    `<!-- CODOT:CHARTER:START v${status.charter_version} -->`,
    '## CoDot Managed Charter',
    '',
    `When CoDot mode is ON, follow the managed charter at \`${paths.managedPath}\` (version \`v${status.charter_version}\`, sha256 \`${status.sha256_short}\`).`,
    'Use `codot_brief` / `codot_get_charter` and `codot_wait_event` over MCP. Reserve `codot_status` for full diagnostics. Report non-CoDot sub-agent work via `codot_report_activity`.',
    MARKER_END,
  ].join('\n');

  let next = '';
  if (hasStart && hasEnd) {
    const startMatch = existing.match(MARKER_START_RE);
    const startIdx = startMatch.index;
    const endIdx = existing.indexOf(MARKER_END, startIdx);
    next = existing.slice(0, startIdx) + block + existing.slice(endIdx + MARKER_END.length);
  } else {
    if (existing && fs.existsSync(resolvedTarget)) {
      const bakPath = `${resolvedTarget}.codot.bak`;
      if (!fs.existsSync(bakPath)) {
        fs.copyFileSync(resolvedTarget, bakPath);
      }
    }
    const sep = existing && !existing.endsWith('\n\n')
      ? (existing.endsWith('\n') ? '\n' : '\n\n')
      : '';
    next = `${existing}${sep}${block}\n`;
  }

  ensureDir(path.dirname(resolvedTarget));
  fs.writeFileSync(resolvedTarget, next, 'utf8');

  if (fs.existsSync(paths.metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(paths.metaPath, 'utf8'));
      meta.agents_md_synced = true;
      meta.agents_md_path = resolvedTarget;
      fs.writeFileSync(paths.metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    } catch {
      // ignore meta refresh failure
    }
  }

  return {
    updated: true,
    target_path: resolvedTarget,
    version: status.charter_version,
    sha256_short: status.sha256_short,
  };
}
