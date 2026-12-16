/**
 * WhatsApp Web version handling.
 *
 * Goal: every login looks like the same real browser. One version for all
 * lines, stored on disk. It only changes when a NEWER WhatsApp Web is
 * released (like a real browser updating) or when the server rejects the
 * current one (405). It never goes backwards and never below the version the
 * transport ships with (that one is known to work with the protocol).
 *
 * The version is read straight from web.whatsapp.com, never from a
 * third-party mirror, and cached so the announced version does not jump
 * around between restarts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WaVersion } from '../transport/transport';

export const SW_URL = 'https://web.whatsapp.com/sw.js';

export function validVersion(v: unknown): v is WaVersion {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0);
}

export function compareVersions(a: WaVersion, b: WaVersion): -1 | 0 | 1 {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]! ? 1 : -1;
  return 0;
}

/** The newest valid version among stored, fetched and bundled. */
export function chooseVersion({ stored, fetched, bundled }: { stored?: unknown; fetched?: unknown; bundled?: unknown }): WaVersion | null {
  let best: WaVersion | null = validVersion(bundled) ? bundled : null;
  for (const v of [stored, fetched]) {
    if (validVersion(v) && (!best || compareVersions(v, best) > 0)) best = v;
  }
  return best;
}

export type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; text(): Promise<string> }>;

/** Reads the current client revision straight from web.whatsapp.com. Null on failure. */
export async function fetchWaWebVersion({ fetchImpl = globalThis.fetch as unknown as FetchLike, timeoutMs = 10000, agent }: { fetchImpl?: FetchLike; timeoutMs?: number; agent?: unknown } = {}): Promise<WaVersion | null> {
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
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface VersionStoreOptions {
  /** JSON file to persist to (null = memory only) */
  file?: string | null;
  /** version shipped with the transport */
  bundled?: WaVersion | null;
  /** how often to look for a newer version */
  refreshMs?: number;
  fetchImpl?: FetchLike;
}

/** Persistent version store shared by all lines of a process. */
export class VersionStore {
  file: string | null;
  bundled: WaVersion | null;
  refreshMs: number;
  fetchImpl: FetchLike | undefined;
  private _entry: { version: WaVersion; at: number } | null;
  private _checkedAt = 0;

  constructor({ file = null, bundled = null, refreshMs = 6 * 60 * 60 * 1000, fetchImpl }: VersionStoreOptions = {}) {
    this.file = file;
    this.bundled = bundled;
    this.refreshMs = refreshMs;
    this.fetchImpl = fetchImpl;
    this._entry = file ? this._load() : null;
  }

  private _load(): { version: WaVersion; at: number } | null {
    try {
      const data = JSON.parse(fs.readFileSync(this.file as string, 'utf8'));
      if (validVersion(data.version)) return { version: data.version, at: Number(data.at) || 0 };
    } catch { /* missing or unreadable: start fresh */ }
    return null;
  }

  private _save(): void {
    if (!this.file || !this._entry) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this._entry, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch { /* best effort */ }
  }

  /** Current version, refreshing from the network at most every `refreshMs`. */
  async get({ force = false } = {}): Promise<WaVersion | null> {
    const stale = force || Date.now() - this._checkedAt > this.refreshMs;
    let fetched: WaVersion | null = null;
    if (stale) {
      this._checkedAt = Date.now();
      fetched = await fetchWaWebVersion(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {});
    }
    const best = chooseVersion({ stored: this._entry && this._entry.version, fetched, bundled: this.bundled });
    if (best && (!this._entry || compareVersions(best, this._entry.version) !== 0)) {
      this._entry = { version: best, at: Date.now() };
      this._save();
    }
    return best;
  }

  /** The server rejected the version (405): look again on next connect. */
  invalidate(): void { this._checkedAt = 0; }
}
