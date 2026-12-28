import fs from 'node:fs';
import path from 'node:path';
import { MAX_MESSAGE_BYTES, ensureDir } from './config.mjs';

export class SpoolWatcher {
  constructor(spoolDir, service, intervalMs = 600, { settleMs = 0, maxBytes = MAX_MESSAGE_BYTES } = {}) {
    this.spoolDir = spoolDir;
    this.outboxDir = ensureDir(path.join(spoolDir, 'outbox'));
    this.processedDir = ensureDir(path.join(spoolDir, 'processed'));
    this.rejectedDir = ensureDir(path.join(spoolDir, 'rejected'));
    this.service = service;
    this.intervalMs = intervalMs;
    this.settleMs = Math.max(0, Number(settleMs) || 0);
    this.maxBytes = Math.max(1024, Number(maxBytes) || MAX_MESSAGE_BYTES);
    this.timer = null;
    this.scanning = false;
  }

  start() {
    this.scan();
    this.timer = setInterval(() => this.scan(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  scan() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const entries = fs.readdirSync(this.outboxDir, { withFileTypes: true });
      const files = entries
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
        .map((e) => e.name)
        .sort();

      for (const name of files) {
        const fullPath = path.join(this.outboxDir, name);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        if (stat.size > this.maxBytes) {
          this.rejectFile(fullPath, stamp, name, `PAYLOAD_TOO_LARGE: Spool file is ${stat.size} bytes (max ${this.maxBytes}).`);
          continue;
        }

        let parsed;
        try {
          const text = fs.readFileSync(fullPath, 'utf8');
          parsed = JSON.parse(text);
        } catch (err) {
          // Avoid rejecting partially written files while another process is still flushing.
          if (this.settleMs > 0 && (Date.now() - stat.mtimeMs) < this.settleMs) {
            continue;
          }
          this.rejectFile(fullPath, stamp, name, `${err?.code || 'INVALID_JSON'}: ${err?.message || String(err)}`);
          continue;
        }

        try {
          // A pulse left in the outbox during downtime is not a live connection.
          if (parsed?.type==='PULSE' && Date.now()-stat.mtimeMs>=45000)
            throw Error('Expired file heartbeat');
          this.service.sendMessage(parsed, 'spool');
          fs.renameSync(fullPath, path.join(this.processedDir, `${stamp}_${name}`));
        } catch (err) {
          this.rejectFile(fullPath, stamp, name, `${err?.code || 'SPOOL_ERROR'}: ${err?.message || String(err)}`);
        }
      }
    } catch {
      // Directory temporarily inaccessible.
    } finally {
      this.scanning = false;
    }
  }

  rejectFile(fullPath, stamp, name, message) {
    try {
      const target = path.join(this.rejectedDir, `${stamp}_${name}`);
      fs.renameSync(fullPath, target);
      fs.writeFileSync(`${target}.error.txt`, `${message}\n`, 'utf8');
    } catch {
      // File may still be written or removed concurrently; retry next tick.
    }
  }
}
