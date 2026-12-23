import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveCodexHome(env = process.env) {
  const custom = String(env.CODEX_HOME || '').trim();
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), '.codex');
}

export function hasGraphicalDisplay(platform = process.platform, env = process.env) {
  if (platform === 'win32' || platform === 'darwin') return true;
  return Boolean(String(env.DISPLAY || '').trim() || String(env.WAYLAND_DISPLAY || '').trim());
}

const LINUX_CHROMIUM_BINS = [
  'microsoft-edge-stable',
  'microsoft-edge',
  'google-chrome-stable',
  'google-chrome',
  'chromium',
  'chromium-browser',
  'brave-browser',
  'brave',
  'vivaldi-stable',
  'vivaldi',
];

const LINUX_FALLBACK_OPENERS = [
  'xdg-open',
  'gio',
  'kde-open',
  'kde-open5',
  'firefox',
];

export function findExecutableInPath(name, env = process.env) {
  if (!name) return null;
  if (name.includes(path.sep)) {
    return isExecutableFile(name) ? name : null;
  }
  const pathEnv = String(env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findLinuxBrowser({ env = process.env, exists = findExecutableInPath } = {}) {
  for (const bin of LINUX_CHROMIUM_BINS) {
    const found = exists(bin, env);
    if (found) return { command: found, kind: 'chromium' };
  }
  for (const bin of LINUX_FALLBACK_OPENERS) {
    const found = exists(bin, env);
    if (found) return { command: found, kind: bin === 'gio' ? 'gio' : 'opener' };
  }
  return null;
}

export function buildBrowserLaunchSpec(url, {
  platform = process.platform,
  env = process.env,
  exists = findExecutableInPath,
  fsExists = fs.existsSync,
} = {}) {
  if (platform === 'win32') {
    const candidates = [
      path.join(env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
      path.join(env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    ];
    const browser = candidates.find((p) => p && fsExists(p));
    if (browser && env.CODOT_NO_APP_WINDOW !== '1') {
      return { command: browser, args: [`--app=${url}`, '--window-size=1280,820'], mode: 'app' };
    }
    return { command: 'cmd', args: ['/c', 'start', '', url], mode: 'default' };
  }

  if (platform === 'darwin') {
    return { command: 'open', args: [url], mode: 'default' };
  }

  if (!hasGraphicalDisplay(platform, env)) {
    return null;
  }

  const preferAppWindow = env.CODOT_NO_APP_WINDOW !== '1';
  if (preferAppWindow) {
    for (const bin of LINUX_CHROMIUM_BINS) {
      const found = exists(bin, env);
      if (found) {
        return {
          command: found,
          args: [`--app=${url}`, '--window-size=1280,820'],
          mode: 'app',
        };
      }
    }
  }

  for (const bin of LINUX_FALLBACK_OPENERS) {
    const found = exists(bin, env);
    if (found) {
      return {
        command: found,
        args: bin === 'gio' ? ['open', url] : [url],
        mode: 'default',
      };
    }
  }

  return null;
}

export function detectLinuxTrayBackend(pythonBin = 'python3') {
  if (process.platform !== 'linux') return { available: false, backend: null };
  try {
    const out = execFileSync(
      pythonBin,
      [
        '-c',
        [
          'import sys',
          'for mod in ("PySide6.QtWidgets", "PyQt6.QtWidgets", "PyQt5.QtWidgets"):',
          '  try:',
          '    __import__(mod); print(mod.split(".")[0]); sys.exit(0)',
          '  except Exception: pass',
          'try:',
          '  import gi; gi.require_version("Gtk", "3.0")',
          '  for ns in ("AyatanaAppIndicator3", "AppIndicator3"):',
          '    try:',
          '      gi.require_version(ns, "0.1"); __import__("gi.repository." + ns, fromlist=[ns])',
          '      print(ns); sys.exit(0)',
          '    except Exception: pass',
          'except Exception: pass',
          'sys.exit(1)',
        ].join('\n'),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }
    )
      .toString('utf8')
      .trim();
    return { available: Boolean(out), backend: out || null };
  } catch {
    return { available: false, backend: null };
  }
}
