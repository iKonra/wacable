'use strict';
/**
 * WhatsApp Web version handling.
 *
 * Goal: every login looks like the same real browser. One version for all
 * lines, stored on disk. It only changes when a NEWER WhatsApp Web is
 * released (like a real browser updating) or when the server rejects the
 * current one (405). It never goes backwards and never below the version the
 * transport ships with (that one is known to work with the protocol).
 *
 * Replaces Baileys' `fetchLatestBaileysVersion()`, which reads a JSON file
 * from the Baileys GitHub repo (a third-party server, may lag behind) and
 * was re-fetched on every restart, so the announced version jumped around.
 */

const fs = require('fs');
const path = require('path');

const SW_URL = 'https://web.whatsapp.com/sw.js';

function validVersion(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0);
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

/** The newest valid version among stored, fetched and bundled. */
function chooseVersion({ stored, fetched, bundled }) {
  let best = validVersion(bundled) ? bundled : null;
  for (const v of [stored, fetched]) {
    if (validVersion(v) && (!best || compareVersions(v, best) > 0)) best = v;
  }
  return best;
}

/**
 * Reads the current client revision straight from web.whatsapp.com.
 * @returns {Promise<number[]|null>} e.g. [2, 3000, 1031234567], or null on failure
 */
async function fetchWaWebVersion({ fetchImpl = globalThis.fetch, timeoutMs = 10000, agent } = {}) {
  if (typeof fetchImpl !== 'function') return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(SW_URL, {
      signal: ctrl.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' },
      ...(agent ? { dispatcher: agent } : {})
    });
    if (!res.ok) return null;
    const text = await res.text();
    const m = text.match(/\\?"client_revision\\?":\s*(\d+)/);
    return m ? [2, 3000, Number(m[1])] : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Persistent version store shared by all lines of a process.
 */
class VersionStore {
  /**
   * @param {object} opts
   * @param {string|null} [opts.file] JSON file to persist to (null = memory only)
   * @param {number[]} [opts.bundled] version shipped with the transport
   * @param {number} [opts.refreshMs] how often to look for a newer version
   */
  constructor({ file = null, bundled = null, refreshMs = 6 * 60 * 60 * 1000, fetchImpl } = {}) {
    this.file = file;
    this.bundled = bundled;
    this.refreshMs = refreshMs;
    this.fetchImpl = fetchImpl;
    this._entry = file ? this._load() : null;
    this._checkedAt = 0;
  }

  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (validVersion(data.version)) return { version: data.version, at: Number(data.at) || 0 };
    } catch (_) {}
    return null;
  }

  _save() {
    if (!this.file || !this._entry) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this._entry, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (_) {}
  }

  /** Current version, refreshing from the network at most every `refreshMs`. */
  async get({ force = false } = {}) {
    const stale = force || Date.now() - this._checkedAt > this.refreshMs;
    let fetched = null;
    if (stale) {
      this._checkedAt = Date.now();
      fetched = await fetchWaWebVersion({ fetchImpl: this.fetchImpl });
    }
    const best = chooseVersion({ stored: this._entry && this._entry.version, fetched, bundled: this.bundled });
    if (best && (!this._entry || compareVersions(best, this._entry.version) !== 0)) {
      this._entry = { version: best, at: Date.now() };
      this._save();
    }
    return best;
  }

  /** The server rejected the version (405): look again on next connect. */
  invalidate() { this._checkedAt = 0; }
}

module.exports = { validVersion, compareVersions, chooseVersion, fetchWaWebVersion, VersionStore, SW_URL };
