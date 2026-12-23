import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, getAppVersion, injectCharter } from './charter.mjs';
import { ensureDir, saveConfigPatch } from './config.mjs';

export function compareVersions(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

export function normalizeRepo(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    throw new Error('GitHub repo must use the format "owner/repo".');
  }
  return cleaned;
}

export const DEFAULT_UPDATE_REPO = '25121596/CoDot-Dashboard';

export function getUpdateRepo(config) {
  if (fs.existsSync(config.configPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
      if (data.githubRepo) return String(data.githubRepo);
    } catch {
      // ignore
    }
  }
  return String(process.env.CODOT_GITHUB_REPO || DEFAULT_UPDATE_REPO);
}

export function setUpdateRepo(config, repoInput) {
  const repo = normalizeRepo(repoInput);
  saveConfigPatch(config, { githubRepo: repo });
  return repo;
}

export async function checkForUpdates(config, repoOverride = null) {
  const currentVersion = getAppVersion();
  const repo = repoOverride !== null && repoOverride !== undefined
    ? normalizeRepo(repoOverride)
    : getUpdateRepo(config);

  if (!repo) {
    return {
      configured: false,
      current_version: currentVersion,
      update_available: false,
      message: '尚未配置 GitHub 仓库（格式：owner/repo）。',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `codot-dashboard/${currentVersion}`,
      },
      signal: controller.signal,
    });
    if (resp.status === 404) {
      return {
        configured: true,
        repo,
        current_version: currentVersion,
        update_available: false,
        message: `仓库 ${repo} 暂无已发布的 Release。`,
      };
    }
    if (!resp.ok) {
      throw new Error(`GitHub API returned HTTP ${resp.status}`);
    }
    const release = await resp.json();
    const latestTag = String(release.tag_name || '').trim();
    const latestVersion = latestTag.replace(/^v/i, '');
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const archiveAsset = assets.find((a) =>
      process.platform === 'win32'
        ? String(a.name).endsWith('universal.zip')
        : String(a.name).endsWith('universal.tar.gz')
    ) || null;
    const checksumAsset = assets.find((a) => String(a.name) === 'SHA256SUMS.txt') || null;
    const updateAvailable = latestVersion ? compareVersions(latestVersion, currentVersion) > 0 : false;

    return {
      configured: true,
      repo,
      current_version: currentVersion,
      latest_version: latestVersion,
      latest_tag: latestTag,
      update_available: updateAvailable,
      release_url: release.html_url || '',
      release_notes: String(release.body || '').slice(0, 1200),
      published_at: release.published_at || null,
      asset_name: archiveAsset?.name || null,
      asset_url: archiveAsset?.browser_download_url || null,
      checksum_url: checksumAsset?.browser_download_url || null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function applyUpdate(config, { codotEnabled = true, allowUnverified = false } = {}) {
  const check = await checkForUpdates(config);
  if (!check.configured) {
    throw new Error('请先配置 GitHub 仓库（owner/repo）。');
  }
  if (!check.update_available) {
    return {
      updated: false,
      current_version: check.current_version,
      latest_version: check.latest_version || check.current_version,
      message: '当前已是最新版本，无需更新。',
    };
  }
  if (!check.asset_url || !check.asset_name) {
    throw new Error(`Release ${check.latest_tag} 中未找到适配当前平台的安装包。`);
  }

  const updatesDir = ensureDir(path.join(config.dataDir, 'updates'));
  const archivePath = path.join(updatesDir, check.asset_name);
  const stageDir = path.join(updatesDir, `stage-${Date.now()}`);
  ensureDir(stageDir);

  try {
    const binResp = await fetch(check.asset_url, {
      headers: { 'User-Agent': `codot-dashboard/${check.current_version}` },
    });
    if (!binResp.ok) throw new Error(`下载更新包失败（HTTP ${binResp.status}）`);
    const buf = Buffer.from(await binResp.arrayBuffer());
    fs.writeFileSync(archivePath, buf);

    // Enforce SHA-256 checksum verification by default (refuse unverified overwrite).
    let checksumVerified = false;
    if (!check.checksum_url) {
      if (!allowUnverified) {
        throw new Error(`Release ${check.latest_tag} 缺少 SHA256SUMS.txt，已拒绝未校验更新。`);
      }
    } else {
      const sumResp = await fetch(check.checksum_url, {
        headers: { 'User-Agent': `codot-dashboard/${check.current_version}` },
      });
      if (!sumResp.ok) {
        if (!allowUnverified) {
          throw new Error(`下载 SHA256SUMS.txt 失败（HTTP ${sumResp.status}），已拒绝未校验更新。`);
        }
      } else {
        const sumText = await sumResp.text();
        const actual = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
        const line = sumText.split(/\r?\n/).find((l) => l.trim().endsWith(check.asset_name));
        if (!line) {
          if (!allowUnverified) {
            throw new Error(`SHA256SUMS.txt 中未找到 ${check.asset_name} 的校验记录，已拒绝更新。`);
          }
        } else {
          const expected = line.trim().split(/\s+/)[0].toLowerCase();
          if (expected !== actual) {
            throw new Error(`SHA-256 校验失败：期望 ${expected.slice(0, 12)}，实际 ${actual.slice(0, 12)}`);
          }
          checksumVerified = true;
        }
      }
    }

    extractArchive(archivePath, stageDir);
    assertNoSymlinkEscape(stageDir);
    const extractedRoot = findExtractedRoot(stageDir);
    if (!extractedRoot) {
      throw new Error('更新包结构无效，未找到 package.json。');
    }

    // Copy managed runtime files into APP_ROOT (never touches user dataDir or ~/.codex personal charter).
    // Include dist/CoDot.exe; if locked while tray is running, stage as CoDot.exe.new.
    const entriesToSync = ['src', 'ui', 'desktop', 'codex-plugin', 'scripts', 'CHARTER.md', 'README.md', 'LICENSE', 'package.json'];
    for (const entry of entriesToSync) {
      const srcPath = path.join(extractedRoot, entry);
      if (!fs.existsSync(srcPath)) continue;
      const dstPath = path.join(APP_ROOT, entry);
      fs.cpSync(srcPath, dstPath, { recursive: true, force: true });
    }

    // Restore executable permissions on POSIX after copying updated scripts/entry points.
    if (process.platform !== 'win32') {
      const execTargets = [
        path.join(APP_ROOT, 'src', 'cli.mjs'),
        path.join(APP_ROOT, 'desktop', 'codot-tray.py'),
      ];
      const scriptsDir = path.join(APP_ROOT, 'scripts');
      if (fs.existsSync(scriptsDir)) {
        for (const f of fs.readdirSync(scriptsDir)) {
          if (f.endsWith('.sh')) execTargets.push(path.join(scriptsDir, f));
        }
      }
      for (const target of execTargets) {
        if (fs.existsSync(target)) {
          try {
            fs.chmodSync(target, 0o755);
          } catch {
            // ignore permission errors on read-only mounts
          }
        }
      }
    }

    let trayUpdatePending = false;
    const srcTrayExe = path.join(extractedRoot, 'dist', 'CoDot.exe');
    if (process.platform === 'win32' && fs.existsSync(srcTrayExe)) {
      const dstDistDir = ensureDir(path.join(APP_ROOT, 'dist'));
      const dstTrayExe = path.join(dstDistDir, 'CoDot.exe');
      try {
        fs.copyFileSync(srcTrayExe, dstTrayExe);
      } catch (err) {
        if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
          fs.copyFileSync(srcTrayExe, `${dstTrayExe}.new`);
          trayUpdatePending = true;
        } else {
          throw err;
        }
      }
    }

    // Re-inject the updated charter immediately (backups previous version in charter/history/).
    const charterResult = injectCharter(config, {
      reason: `release-${check.latest_tag}`,
      codotEnabled,
      sourceText: fs.readFileSync(path.join(APP_ROOT, 'CHARTER.md'), 'utf8'),
    });

    return {
      updated: true,
      from_version: check.current_version,
      to_version: check.latest_version,
      checksum_verified: checksumVerified,
      tray_update_pending: trayUpdatePending,
      charter: charterResult.status,
      restart_required: true,
      message: trayUpdatePending
        ? `已更新至 v${check.latest_version} 并同步新版宪章（新版托盘已暂存为 dist\\CoDot.exe.new），退出托盘并替换后生效。`
        : `已更新至 v${check.latest_version} 并同步新版宪章，重启 CoDot 后完全生效。`,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function extractArchive(archivePath, destDir) {
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.zip')) {
    if (process.platform === 'win32') {
      execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
        { stdio: 'pipe' }
      );
      return;
    }
    try {
      execFileSync('unzip', ['-oq', archivePath, '-d', destDir], { stdio: 'pipe' });
      return;
    } catch {
      execFileSync('python3', ['-m', 'zipfile', '-e', archivePath, destDir], { stdio: 'pipe' });
      return;
    }
  }
  execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'pipe' });
}

function assertNoSymlinkEscape(rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) {
        throw new Error(`更新包包含不安全的符号链接：${entry.name}`);
      }
      const rel = path.relative(realRoot, path.resolve(full));
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`更新包路径越界：${entry.name}`);
      }
      if (entry.isDirectory()) stack.push(full);
    }
  }
}

function findExtractedRoot(stageDir) {
  if (fs.existsSync(path.join(stageDir, 'package.json'))) return stageDir;
  for (const entry of fs.readdirSync(stageDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const candidate = path.join(stageDir, entry.name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    }
  }
  return null;
}
