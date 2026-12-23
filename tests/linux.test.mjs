import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultCodexAgentsPath } from '../src/core/charter.mjs';
import { defaultCodexSessionsDir } from '../src/core/codexUsage.mjs';
import { defaultCodexConfigPath } from '../src/core/mcpSetup.mjs';
import {
  buildBrowserLaunchSpec,
  hasGraphicalDisplay,
  resolveCodexHome,
} from '../src/core/platform.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('resolveCodexHome and default Codex paths respect CODEX_HOME', () => {
  const prev = process.env.CODEX_HOME;
  try {
    delete process.env.CODEX_HOME;
    assert.equal(resolveCodexHome(), path.join(os.homedir(), '.codex'));

    const custom = path.join(os.tmpdir(), 'custom-codex-home');
    process.env.CODEX_HOME = custom;
    assert.equal(resolveCodexHome(), path.resolve(custom));
    assert.equal(defaultCodexConfigPath(), path.join(path.resolve(custom), 'config.toml'));
    assert.equal(defaultCodexAgentsPath(), path.join(path.resolve(custom), 'AGENTS.md'));
    assert.equal(defaultCodexSessionsDir(), path.join(path.resolve(custom), 'sessions'));
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
});

test('Linux browser launch spec supports Chromium app-mode, fallback opener, and headless mode', () => {
  const url = 'http://127.0.0.1:4782/#token=abc';

  // Headless Linux (no DISPLAY / WAYLAND_DISPLAY) -> null
  assert.equal(hasGraphicalDisplay('linux', {}), false);
  assert.equal(
    buildBrowserLaunchSpec(url, { platform: 'linux', env: {}, exists: () => '/usr/bin/chromium' }),
    null
  );

  // Wayland + Chromium-family browser -> standalone app window
  const waylandEnv = { WAYLAND_DISPLAY: 'wayland-0' };
  assert.equal(hasGraphicalDisplay('linux', waylandEnv), true);
  const edgeSpec = buildBrowserLaunchSpec(url, {
    platform: 'linux',
    env: waylandEnv,
    exists: (name) => (name === 'microsoft-edge-stable' ? '/usr/bin/microsoft-edge-stable' : null),
  });
  assert.deepEqual(edgeSpec, {
    command: '/usr/bin/microsoft-edge-stable',
    args: [`--app=${url}`, '--window-size=1280,820'],
    mode: 'app',
  });

  // CODOT_NO_APP_WINDOW=1 falls back to xdg-open / gio
  const fallbackSpec = buildBrowserLaunchSpec(url, {
    platform: 'linux',
    env: { DISPLAY: ':0', CODOT_NO_APP_WINDOW: '1' },
    exists: (name) => (name === 'gio' ? '/usr/bin/gio' : null),
  });
  assert.deepEqual(fallbackSpec, {
    command: '/usr/bin/gio',
    args: ['open', url],
    mode: 'default',
  });
});

test('Linux tray script syntax and --check output are valid', { skip: process.platform !== 'linux' }, () => {
  const trayPath = path.join(REPO_ROOT, 'desktop', 'codot-tray.py');
  assert.ok(fs.existsSync(trayPath));

  // Verify Python syntax compiles cleanly without polluting desktop/__pycache__
  execFileSync(
    'python3',
    ['-B', '-c', 'import pathlib, sys; compile(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"), sys.argv[1], "exec")', trayPath],
    { stdio: 'pipe' }
  );

  // Verify --check emits valid JSON (even if tray toolkit is unavailable in minimal CI containers)
  let stdout = '';
  try {
    stdout = execFileSync('python3', [trayPath, '--check'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    stdout = String(err.stdout || '');
  }
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.app_root, REPO_ROOT);
  assert.equal(typeof parsed.ok, 'boolean');
  assert.equal(parsed.icon_exists, true);
});

test('Linux install.sh --local and uninstall.sh work end-to-end in an isolated HOME', { skip: process.platform !== 'linux' }, () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codot-linux-e2e-'));
  const installDir = path.join(tmpHome, '.local', 'share', 'codot');
  const binDir = path.join(tmpHome, '.local', 'bin');
  const dataDir = path.join(tmpHome, '.codot');
  const codexHome = path.join(tmpHome, '.codex');
  const xdgData = path.join(tmpHome, '.local', 'share');
  const xdgConfig = path.join(tmpHome, '.config');

  // Pre-seed user config.toml to verify non-destructive backup + clean uninstall
  fs.mkdirSync(codexHome, { recursive: true });
  const configToml = path.join(codexHome, 'config.toml');
  fs.writeFileSync(configToml, '[user_section]\nfoo = "bar"\n', 'utf8');

  const env = {
    ...process.env,
    HOME: tmpHome,
    XDG_DATA_HOME: xdgData,
    XDG_CONFIG_HOME: xdgConfig,
    CODOT_NO_MODIFY_PATH: '1',
  };

  try {
    execFileSync(
      'sh',
      [
        path.join(REPO_ROOT, 'scripts', 'install.sh'),
        '--local',
        '--install-dir', installDir,
        '--bin-dir', binDir,
        '--data-dir', dataDir,
        '--codex-home', codexHome,
        '--autostart',
      ],
      { env, stdio: 'pipe' }
    );

    // Verify launchers, desktop entry, icon, autostart, MCP block, and plugin staging
    assert.ok(fs.existsSync(path.join(binDir, 'codot')));
    assert.ok(fs.existsSync(path.join(binDir, 'codot-tray')));
    assert.ok(fs.existsSync(path.join(xdgData, 'applications', 'codot-dashboard.desktop')));
    assert.ok(fs.existsSync(path.join(xdgConfig, 'autostart', 'codot-dashboard.desktop')));
    assert.ok(fs.existsSync(path.join(xdgData, 'icons', 'hicolor', '256x256', 'apps', 'codot-dashboard.png')));
    assert.ok(fs.existsSync(path.join(codexHome, 'plugins', 'local', 'codot', '.mcp.json')));

    const installedToml = fs.readFileSync(configToml, 'utf8');
    assert.ok(installedToml.includes('[user_section]'));
    assert.ok(installedToml.includes('[mcp_servers.codot]'));

    const pluginMcp = JSON.parse(fs.readFileSync(path.join(codexHome, 'plugins', 'local', 'codot', '.mcp.json'), 'utf8'));
    assert.equal(pluginMcp.mcpServers.codot.env.CODOT_DATA_DIR, dataDir);

    // Verify installed CLI launcher runs `doctor` cleanly
    const doctorOut = execFileSync(path.join(binDir, 'codot'), ['doctor'], { env, encoding: 'utf8' });
    assert.ok(doctorOut.includes('Platform:   linux'));
    assert.ok(doctorOut.includes('Codex MCP:  CONFIGURED'));

    // Uninstall and verify clean removal while preserving user_section
    execFileSync(
      'sh',
      [
        path.join(installDir, 'scripts', 'uninstall.sh'),
        '--install-dir', installDir,
        '--bin-dir', binDir,
        '--data-dir', dataDir,
        '--codex-home', codexHome,
        '--remove-data',
        '--silent',
      ],
      { env, stdio: 'pipe' }
    );

    assert.equal(fs.existsSync(installDir), false);
    assert.equal(fs.existsSync(dataDir), false);
    assert.equal(fs.existsSync(path.join(binDir, 'codot')), false);
    assert.equal(fs.existsSync(path.join(binDir, 'codot-tray')), false);
    assert.equal(fs.existsSync(path.join(xdgData, 'applications', 'codot-dashboard.desktop')), false);
    assert.equal(fs.existsSync(path.join(xdgConfig, 'autostart', 'codot-dashboard.desktop')), false);
    assert.equal(fs.existsSync(path.join(codexHome, 'plugins', 'local', 'codot')), false);

    const afterUninstallToml = fs.readFileSync(configToml, 'utf8');
    assert.ok(afterUninstallToml.includes('[user_section]'));
    assert.equal(afterUninstallToml.includes('[mcp_servers.codot]'), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
