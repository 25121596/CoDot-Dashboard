import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './charter.mjs';
import { ensureDir } from './config.mjs';
import { resolveCodexHome } from './platform.mjs';

const BLOCK_START = '# CODOT:MCP:START';
const BLOCK_END = '# CODOT:MCP:END';

export function defaultCodexConfigPath() {
  return path.join(resolveCodexHome(), 'config.toml');
}

export function getCodexMcpStatus(config, configPath = defaultCodexConfigPath()) {
  const exists = fs.existsSync(configPath);
  if (!exists) {
    return {
      config_path: configPath,
      exists: false,
      configured: false,
      managed_block: false,
    };
  }
  let text;
  try{ text=fs.readFileSync(configPath,'utf8'); }
  catch{return {config_path:configPath,exists:true,configured:false,managed_block:false,unreadable:true}}
  const hasManaged = text.includes(BLOCK_START) && text.includes(BLOCK_END);
  const hasSection = /^\s*\[mcp_servers\.codot\]\s*(?:#.*)?$/m.test(text);
  return {
    config_path: configPath,
    exists: true,
    configured: hasSection,
    managed_block: hasManaged,
  };
}

export function installCodexMcp(config, { configPath = defaultCodexConfigPath(), appRoot = APP_ROOT, overwriteExisting = false, nodeCommand = process.env.CODOT_NODE_BIN || process.execPath } = {}) {
  const resolved = path.resolve(configPath);
  const escToml = (v) => String(v).replace(/\\/g, '/').replace(/"/g, '\\"');
  const cliPath = escToml(path.join(appRoot, 'src', 'cli.mjs'));
  const dataDir = escToml(config.dataDir);
  const nodeBin = escToml(nodeCommand);

  const existing = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
  const hasManaged = existing.includes(BLOCK_START) && existing.includes(BLOCK_END);
  const hasManualSection = !hasManaged && /^\s*\[mcp_servers\.codot\]\s*(?:#.*)?$/m.test(existing);

  if(existing.includes(BLOCK_START)!==existing.includes(BLOCK_END)||
      (hasManaged&&existing.indexOf(BLOCK_END)<existing.indexOf(BLOCK_START)))
    throw Error('CoDot 配置标记不完整。原文件已保留，请检查 '+resolved);
  if (hasManualSection && !overwriteExisting) {
    return {
      updated: false,
      already_configured: true,
      config_path: resolved,
      message: '检测到 config.toml 已有 [mcp_servers.codot]，已保留你的现有配置。',
    };
  }

  const block = [
    BLOCK_START,
    '[mcp_servers.codot]',
    `command = "${nodeBin}"`,
    `args = ["${cliPath}", "mcp"]`,
    '',
    '[mcp_servers.codot.env]',
    `CODOT_DATA_DIR = "${dataDir}"`,
    `CODOT_PORT = "${config.port}"`,
    BLOCK_END,
  ].join('\n');

  let next = '';
  if (hasManaged) {
    const startIdx = existing.indexOf(BLOCK_START);
    const endIdx = existing.indexOf(BLOCK_END, startIdx);
    next = existing.slice(0, startIdx) + block + existing.slice(endIdx + BLOCK_END.length);
  } else {
    if (existing) {
      const bakPath = `${resolved}.codot.bak`;
      if (!fs.existsSync(bakPath)) {
        fs.copyFileSync(resolved, bakPath);
      }
    }
    const base = hasManualSection && overwriteExisting
      ? existing.replace(/^[ \t]*\[mcp_servers\.codot(?:\.env)?\][ \t]*(?:#.*)?\r?\n?[\s\S]*?(?=^[ \t]*\[|(?![\s\S]))/gm,'')
      : existing;
    const sep = base && !base.endsWith('\n\n')
      ? (base.endsWith('\n') ? '\n' : '\n\n')
      : '';
    next = `${base}${sep}${block}\n`;
  }

  ensureDir(path.dirname(resolved));
  const tmp=resolved+'.codot-'+crypto.randomUUID()+'.tmp';
  try {
    fs.writeFileSync(tmp,next,{encoding:'utf8',mode:0o600,flag:'wx'});
    fs.renameSync(tmp,resolved);
  } catch(err){
    if(err.code!=='EEXIST')fs.rmSync(tmp,{force:true});
    throw err;
  }

  return {
    updated: true,
    already_configured: false,
    config_path: resolved,
    message: `已自动写入 [mcp_servers.codot] 到 ${resolved}（重启 Codex 后生效）。`,
  };
}
