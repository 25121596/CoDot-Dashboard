import fs from 'node:fs';
import path from 'node:path';
import { resolveCodexHome } from './platform.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB streaming chunks for large rollout files

export function defaultCodexSessionsDir() {
  return path.join(resolveCodexHome(), 'sessions');
}

function emptyTotals() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    calls: 0,
  };
}

function addTotals(target, delta) {
  target.input_tokens += Number(delta.input_tokens || 0);
  target.cached_input_tokens += Number(delta.cached_input_tokens || 0);
  target.cache_write_input_tokens += Number(delta.cache_write_input_tokens || 0);
  target.output_tokens += Number(delta.output_tokens || 0);
  target.reasoning_output_tokens += Number(delta.reasoning_output_tokens || 0);
  target.total_tokens += Number(delta.total_tokens || 0);
  target.calls += Number(delta.calls || 0);
}

function localDayKey(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export class CodexUsageScanner {
  constructor(config, options = {}) {
    this.config = config;
    this.sessionsDir = path.resolve(options.sessionsDir || process.env.CODEX_SESSIONS_DIR || defaultCodexSessionsDir());
    this.cachePath = path.join(config.dataDir, 'codex-usage-cache.json');
    this.lastScanAt = 0;
    this.lastSummary = null;
    this.fileCache = new Map(); // filePath -> { size, mtimeMs, offset, hasUsageRecord, days, models, totals, latestRateLimits, latestRateTs, latestContextWindow, lastSessionId }
    this.loadCache();
  }

  loadCache() {
    if (!fs.existsSync(this.cachePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      if (![1,2,3,4].includes(raw?.version) || raw.sessionsDir !== this.sessionsDir) return;
      for (const [fp, entry] of Object.entries(raw.files || {})) {
        // Pre-v4 scans could commit partial counters without advancing the cursor.
        // A per-file marker survives failed migration reads and cache saves.
        if (raw.version < 4) {
          if (raw.version < 3) entry.latestRateLimits = null;
          entry.offset = 0;
          entry.partialTail = false;
          entry.rescan = true;
        }
        this.fileCache.set(fp, entry);
      }
    } catch {
      this.fileCache.clear();
    }
  }

  saveCache() {
    try {
      const files = {};
      for (const [fp, entry] of this.fileCache.entries()) {
        files[fp] = entry;
      }
      fs.writeFileSync(
        this.cachePath,
        JSON.stringify({ version: 4, sessionsDir: this.sessionsDir, files }),
        'utf8'
      );
    } catch {
      // Cache persistence is best-effort.
    }
  }

  getSummary({ force = false, maxAgeMs = 15000 } = {}) {
    const now = Date.now();
    if (!force && this.lastSummary && now - this.lastScanAt < maxAgeMs) {
      return this.lastSummary;
    }

    let rootReadable = false;
    try {
      if (fs.statSync(this.sessionsDir).isDirectory()) {
        fs.readdirSync(this.sessionsDir);
        rootReadable = true;
      }
    } catch {
      rootReadable = false;
    }
    if (!rootReadable) {
      this.lastSummary = {
        available: false,
        sessions_dir: this.sessionsDir,
        scanned_at: new Date().toISOString(),
        file_count: 0,
        today_key: localDayKey(new Date()),
        today: emptyTotals(),
        last_7d: emptyTotals(),
        all_time: emptyTotals(),
        by_day: [],
        by_model: [],
        rate_limits: null,
        context_window: null,
      };
      this.lastScanAt = now;
      return this.lastSummary;
    }

    const cutoffMs = now - 30 * DAY_MS; // Only scan recent 30 days for speed while keeping accurate 7d & today
    const { files: jsonlFiles, complete } = listJsonlFiles(this.sessionsDir);
    let dirty = false;

    const seenPaths = new Set();
    for (const fileInfo of jsonlFiles) {
      seenPaths.add(fileInfo.path);
      const cached = this.fileCache.get(fileInfo.path);
      const pathDateMs = inferDateMsFromPath(fileInfo.path);
      const effectiveMtimeMs = Math.max(fileInfo.mtimeMs || 0, cached?.latestRateTs || 0, pathDateMs || 0);

      // A verified incomplete tail needs another read only when the file changes.
      // Check size independently because Windows can freeze mtime while appending.
      if (cached && !cached.rescan && cached.size === fileInfo.size && cached.mtimeMs === fileInfo.mtimeMs &&
          (cached.offset === fileInfo.size || cached.partialTail)) {
        continue;
      }
      if (effectiveMtimeMs < cutoffMs) {
        continue;
      }

      const startOffset = cached && (fileInfo.size > cached.size ||
        fileInfo.size === cached.size && fileInfo.mtimeMs === cached.mtimeMs) ? cached.offset : 0;
      // Stage nested counters as well as the offset. A failed read must not
      // charge the same complete lines again when polling resumes.
      const entry = startOffset > 0
        ? structuredClone(cached)
        : {
            size: 0,
            mtimeMs: 0,
            offset: 0,
            hasUsageRecord: false,
            totals: emptyTotals(),
            fallbackTotals: emptyTotals(),
            days: {},
            fallbackDays: {},
            models: {},
            latestRateLimits: null,
            latestRateTs: 0,
            latestContextWindow: null,
            lastFallbackCum: null,
            seenResponses: [],
          };

      let parsed;
      try {
        parsed = scanFileIncremental(fileInfo.path, startOffset, fileInfo.size, entry);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          this.fileCache.delete(fileInfo.path);
          dirty = true;
        }
        continue;
      }
      entry.size = fileInfo.size;
      entry.mtimeMs = fileInfo.mtimeMs;
      entry.offset = parsed.nextOffset;
      entry.partialTail = entry.offset < entry.size;
      this.fileCache.set(fileInfo.path, entry);
      dirty = true;
    }

    // A partial directory walk cannot prove absence. Retry pruning next poll.
    if (complete) for (const fp of this.fileCache.keys()) {
      if (!seenPaths.has(fp)) {
        this.fileCache.delete(fp);
        dirty = true;
      }
    }

    if (dirty) {
      this.saveCache();
    }

    const localDate = new Date(now);
    const todayKey = localDayKey(localDate);
    const last7Keys = new Set();
    // A local day can contain 23 or 25 hours. Use calendar dates for both
    // the aggregate and chart, including days around the DST transition.
    for (let i = 6; i >= 0; i--) {
      last7Keys.add(localDayKey(new Date(localDate.getFullYear(),localDate.getMonth(),localDate.getDate()-i,12)));
    }

    const today = emptyTotals();
    const last7 = emptyTotals();
    const allTime = emptyTotals();
    const dayMap = new Map();
    const modelMap = new Map();
    let bestRateLimits = null;
    let bestRateTs = 0;
    let contextWindow = null;

    for (const entry of this.fileCache.values()) {
      const useFallback = !entry.hasUsageRecord;
      const sourceTotals = useFallback ? (entry.fallbackTotals || emptyTotals()) : (entry.totals || emptyTotals());
      const sourceDays = useFallback ? (entry.fallbackDays || {}) : (entry.days || {});

      addTotals(allTime, sourceTotals);

      for (const [dayKey, dTotals] of Object.entries(sourceDays)) {
        if (!dayMap.has(dayKey)) dayMap.set(dayKey, emptyTotals());
        addTotals(dayMap.get(dayKey), dTotals);
        if (dayKey === todayKey) addTotals(today, dTotals);
        if (last7Keys.has(dayKey)) addTotals(last7, dTotals);
      }

      for (const [model, mTotals] of Object.entries(entry.models || {})) {
        if (!modelMap.has(model)) modelMap.set(model, emptyTotals());
        addTotals(modelMap.get(model), mTotals);
      }

      if (entry.latestRateLimits && (entry.latestRateTs || 0) >= bestRateTs) {
        bestRateTs = entry.latestRateTs || 0;
        bestRateLimits = entry.latestRateLimits;
        contextWindow = entry.latestContextWindow || contextWindow;
      }
    }

    // Emit exact 7 calendar days ending at todayKey so the chart always matches last_7d.
    const byDay = Array.from(last7Keys,day=>({day,...(dayMap.get(day)||emptyTotals())}));

    const byModel = [...modelMap.entries()]
      .map(([model, totals]) => ({ model, ...totals }))
      .sort((a, b) => b.total_tokens - a.total_tokens);

    const nowSec = Math.floor(now / 1000);
    const rateLimits = bestRateLimits ? annotateRateLimitsExpiry(bestRateLimits, nowSec, bestRateTs / 1000) : null;

    this.lastSummary = {
      available: true,
      sessions_dir: this.sessionsDir,
      scanned_at: new Date(now).toISOString(),
      file_count: this.fileCache.size,
      today_key: todayKey,
      today,
      last_7d: last7,
      all_time: allTime,
      by_day: byDay,
      by_model: byModel,
      rate_limits: rateLimits,
      rate_limits_updated_at: bestRateTs > 0 ? new Date(bestRateTs).toISOString() : null,
      context_window: contextWindow,
    };
    this.lastScanAt = now;
    return this.lastSummary;
  }
}

function inferDateMsFromPath(filePath) {
  const m = /[\\/](\d{4})[\\/](\d{2})[\\/](\d{2})[\\/]/.exec(String(filePath || ''));
  if (!m) return 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

function annotateWindowExpiry(win, nowSec, sampledAt) {
  if (!win) return null;
  const expired = win.resets_at != null ? nowSec >= win.resets_at
    : Boolean(win.window_minutes && sampledAt && nowSec >= sampledAt + win.window_minutes * 60);
  const rawPct = win.used_percent;
  return {
    ...win,
    expired,
    last_reported_used_percent: rawPct,
    // Keep the legacy expired-window field for existing clients. The dashboard
    // displays expiry, never this placeholder as a fresh measurement.
    used_percent: expired && rawPct != null ? 0 : rawPct,
  };
}

function annotateRateLimitsExpiry(rl, nowSec, sampledAt) {
  return {
    ...rl,
    primary: annotateWindowExpiry(rl.primary, nowSec, sampledAt),
    secondary: annotateWindowExpiry(rl.secondary, nowSec, sampledAt),
  };
}

function listJsonlFiles(rootDir) {
  const out = [];
  let complete = true;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch (error) {
          if (error.code !== 'ENOENT') complete = false;
        }
      }
    }
  }
  return { files: out, complete };
}

function scanFileIncremental(filePath, startOffset, fileSize, entry) {
  const fd = fs.openSync(filePath, 'r');
  const seenSet = new Set(entry.seenResponses || []);
  let offset = startOffset;
  let nextOffset = startOffset;
  const fragments = [];

  try {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.max(fileSize - startOffset, 1)));
    while (offset < fileSize) {
      const toRead = Math.min(buf.length, fileSize - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) throw new Error('Session log truncated while scanning');

      const slice = buf.subarray(0, bytesRead);
      let lineStart = 0;
      let end;
      while ((end = slice.indexOf(0x0a, lineStart)) !== -1) {
        let line = slice.subarray(lineStart, end);
        if (fragments.length) {
          fragments.push(line);
          line = Buffer.concat(fragments);
          fragments.length = 0;
        }
        processLine(line, entry, seenSet);
        lineStart = end + 1;
        nextOffset = offset + lineStart;
      }

      offset += bytesRead;
      // The buffer is reused. Copy each fragment once and join only at the
      // newline, avoiding repeated scans of large tool responses and images.
      if (lineStart < bytesRead && offset < fileSize) {
        fragments.push(Buffer.from(slice.subarray(lineStart)));
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  // Keep seenResponses bounded to prevent cache bloat.
  if (seenSet.size > 4000) {
    entry.seenResponses = [...seenSet].slice(-2000);
  } else {
    entry.seenResponses = [...seenSet];
  }

  // Only commit complete newline-terminated bytes so partial trailing writes re-read cleanly next tick.
  return { nextOffset };
}

function tokenCounts(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const counts = {};
  for (const name of ['input_tokens','output_tokens','cached_input_tokens','cache_write_input_tokens',
    'reasoning_output_tokens','total_tokens']) {
    const value = usage[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) return null;
    counts[name] = value ?? 0;
  }
  if (usage.total_tokens === undefined) {
    if (usage.input_tokens === undefined && usage.output_tokens === undefined) return null;
    counts.total_tokens = counts.input_tokens + counts.output_tokens;
    if (!Number.isSafeInteger(counts.total_tokens)) return null;
  }
  return counts;
}

function processLine(lineBuf, entry, seenSet) {
  if (lineBuf.length < 20) return;
  if (!lineBuf.includes('"token_usage_record"') && !lineBuf.includes('"token_count"')) return;

  let obj;
  try {
    obj = JSON.parse(lineBuf.toString('utf8'));
  } catch {
    return;
  }

  const tsMs = Date.parse(obj.timestamp || '');
  const dayKey = Number.isNaN(tsMs) ? 'unknown' : localDayKey(new Date(tsMs));

  if (obj.type === 'token_usage_record' && obj.payload?.usage) {
    const counts = tokenCounts(obj.payload.usage);
    if (!counts) return;
    const respId = obj.payload.response_id;
    if (respId) {
      if (seenSet.has(respId)) return;
      seenSet.add(respId);
    }
    entry.hasUsageRecord = true;
    const delta = { ...counts, calls: 1 };
    addTotals(entry.totals, delta);
    if (!entry.days[dayKey]) entry.days[dayKey] = emptyTotals();
    addTotals(entry.days[dayKey], delta);
    const model = String(obj.payload.model || 'unknown');
    if (!Object.hasOwn(entry.models,model)) Object.defineProperty(entry.models,model,
      {value:emptyTotals(),enumerable:true,configurable:true,writable:true});
    addTotals(entry.models[model], delta);
    return;
  }

  if (obj.type === 'event_msg' && obj.payload?.type === 'token_count') {
    const info = obj.payload.info;
    if (obj.payload.rate_limits && Number.isFinite(tsMs) && tsMs >= (entry.latestRateTs || 0)) {
      const sanitized = sanitizeRateLimits(obj.payload.rate_limits);
      if (sanitized.primary || sanitized.secondary) {
        entry.latestRateLimits = sanitized;
        entry.latestRateTs = tsMs;
      }
    }
    if (Number.isSafeInteger(info?.model_context_window) && info.model_context_window > 0) {
      entry.latestContextWindow = info.model_context_window;
    }

    // Fallback delta tracking for older sessions that lack token_usage_record.
    const cum = tokenCounts(info?.total_token_usage);
    if (cum) {
      const prev = entry.lastFallbackCum || emptyTotals();
      const delta = {calls:1};
      for (const key of Object.keys(cum)) delta[key] = Math.max(0,cum[key]-(prev[key]||0));
      if (delta.total_tokens > 0) {
        addTotals(entry.fallbackTotals, delta);
        if (!entry.fallbackDays[dayKey]) entry.fallbackDays[dayKey] = emptyTotals();
        addTotals(entry.fallbackDays[dayKey], delta);
      }
      entry.lastFallbackCum = cum;
    }
  }
}

function sanitizeRateLimits(rl) {
  const number = x => typeof x === 'number' || (typeof x === 'string' && x.trim()) ? Number(x) : NaN;
  const clean = win => {
    if (!win || typeof win !== 'object') return null;
    const percent = number(win.used_percent);
    const minutes = number(win.window_minutes);
    const reset = number(win.resets_at);
    return {
      used_percent: Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : null,
      window_minutes: Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null,
      resets_at: Number.isSafeInteger(reset) && reset > 0 ? reset : null,
    };
  };
  return {
    plan_type: rl.plan_type || null,
    primary: clean(rl.primary),
    secondary: clean(rl.secondary),
    rate_limit_reached_type: rl.rate_limit_reached_type || null,
  };
}
