'use strict';
/**
 * Connection log: one NDJSON file per UTC day, to MEASURE drops.
 *
 *   boot      process started (clean = the previous one shut down in order)
 *   shutdown  orderly shutdown
 *   close     a line dropped: code, reason, proxy, uptime, established or not
 *   open      a line connected: downtime and proxy
 *   failover  a line moved to another proxy
 *
 * `summarize()` answers "how often does each line drop, and why", and spots
 * mass drops (several lines within seconds = the proxy or the server, not
 * the line). Never throws, never blocks.
 */

const fs = require('fs');
const path = require('path');

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.ndjson$/;
const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);

/** Comparable reason: no stray IPs or ports. */
function normalizeReason(reason) {
  return String(reason || 'unknown')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<ip>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

class ConnectionLog {
  constructor({ dir, retentionDays = 45 } = {}) {
    if (!dir) throw new TypeError('ConnectionLog: opts.dir is required');
    this.dir = dir;
    this.retentionDays = retentionDays;
    this._timer = null;
    this.enabled = false;
  }

  start() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (_) {
      return { dir: null, clean: null };
    }
    this.enabled = true;
    this.purge();
    this._timer = setInterval(() => this.purge(), 12 * 60 * 60 * 1000);
    if (this._timer.unref) this._timer.unref();
    let clean = null;
    try { const last = this._lastProcessEvent(); if (last) clean = last.t === 'shutdown'; } catch (_) {}
    this.record({ t: 'boot', pid: process.pid, clean }, { sync: true });
    return { dir: this.dir, clean };
  }

  stop() {
    if (this.enabled) this.record({ t: 'shutdown', pid: process.pid }, { sync: true });
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this.enabled = false;
  }

  purge(now = Date.now()) {
    try {
      const cutoff = dayOf(now - this.retentionDays * 86400000);
      for (const name of fs.readdirSync(this.dir)) {
        if (DAY_FILE.test(name) && name.slice(0, 10) < cutoff) fs.unlinkSync(path.join(this.dir, name));
      }
    } catch (_) {}
  }

  _files() { return fs.readdirSync(this.dir).filter((n) => DAY_FILE.test(n)).sort(); }

  _lastProcessEvent() {
    for (const name of this._files().slice(-3).reverse()) {
      const lines = fs.readFileSync(path.join(this.dir, name), 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        try { const ev = JSON.parse(lines[i]); if (ev.t === 'boot' || ev.t === 'shutdown') return ev; } catch (_) {}
      }
    }
    return null;
  }

  /** @param {{t: string, [k: string]: any}} event */
  record(event, { sync = false } = {}) {
    if (!this.enabled || !event || !event.t) return;
    const ts = Date.now();
    const row = { ts, ...event };
    if (row.reason) row.reason = normalizeReason(row.reason);
    const line = JSON.stringify(row) + '\n';
    const file = path.join(this.dir, dayOf(ts) + '.ndjson');
    if (sync) { try { fs.appendFileSync(file, line); } catch (_) {} return; }
    fs.appendFile(file, line, () => {});
  }

  /** Reads events in [from, to] (ms). */
  read({ from = 0, to = Date.now() } = {}) {
    const out = [];
    try {
      for (const name of this._files()) {
        if (name.slice(0, 10) < dayOf(from) || name.slice(0, 10) > dayOf(to)) continue;
        for (const line of fs.readFileSync(path.join(this.dir, name), 'utf8').split('\n')) {
          try { const ev = JSON.parse(line); if (ev.ts >= from && ev.ts <= to) out.push(ev); } catch (_) {}
        }
      }
    } catch (_) {}
    return out;
  }

  /**
   * Drops per line / reason / proxy, mass drops and downtime.
   * @returns {{closes: number, byLine: object, byReason: object, byProxy: object, massDrops: object[], downMsByLine: object}}
   */
  summarize({ from, to, massWindowMs = 10000, massMinLines = 3 } = {}) {
    return summarize(this.read({ from, to }), { massWindowMs, massMinLines });
  }
}

function summarize(events, { massWindowMs = 10000, massMinLines = 3 } = {}) {
  const inc = (obj, k, n = 1) => { obj[k] = (obj[k] || 0) + n; };
  const byLine = {}; const byReason = {}; const byProxy = {}; const downMsByLine = {};
  const closes = events.filter((e) => e.t === 'close');
  for (const e of closes) {
    inc(byLine, e.lineId);
    inc(byReason, e.code != null ? `${e.code} ${e.reason || ''}`.trim() : e.reason || 'unknown');
    inc(byProxy, e.proxy || 'direct');
  }
  for (const e of events) if (e.t === 'open' && e.downMs) inc(downMsByLine, e.lineId, e.downMs);
  const massDrops = [];
  for (let i = 0; i < closes.length;) {
    let j = i;
    const lines = new Set([closes[i].lineId]);
    while (j + 1 < closes.length && closes[j + 1].ts - closes[i].ts <= massWindowMs) lines.add(closes[++j].lineId);
    if (lines.size >= massMinLines) massDrops.push({ ts: closes[i].ts, lines: [...lines] });
    i = j + 1;
  }
  return { closes: closes.length, byLine, byReason, byProxy, massDrops, downMsByLine };
}

module.exports = { ConnectionLog, summarize, normalizeReason };
