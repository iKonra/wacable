/**
 * One small in-memory cache for everything the engine needs to remember for a
 * while: device lists, retry counters, LID mappings, signal keys.
 *
 * Insertion-ordered Map = O(1) LRU eviction. Expiry is lazy (checked on read)
 * plus an optional unref'd sweep, so idle caches never keep the process alive.
 *
 * Accepts both option styles the engine uses: `{ max, ttl (ms), updateAgeOnGet,
 * dispose }` and `{ stdTTL (seconds) }`, and both method styles: get / set /
 * delete / has / clear and del / mget / mset / flushAll.
 */
import { unrefTimer } from './logger';

export interface CacheOptions<K, V> {
  /** max entries (LRU eviction); Infinity by default */
  max?: number;
  /** default time to live in ms; 0 = never expires */
  ttl?: number;
  /** default time to live in SECONDS (alternative to `ttl`) */
  stdTTL?: number;
  /** reading an entry refreshes its age */
  updateAgeOnGet?: boolean;
  /** sweep expired entries periodically (otherwise only on access) */
  ttlAutopurge?: boolean;
  /** called when an entry leaves the cache (expiry, eviction, delete) */
  dispose?: (value: V, key: K) => void;
  now?: () => number;
  /** accepted for compatibility, values are never cloned */
  useClones?: boolean;
  deleteOnExpire?: boolean;
}

interface Entry<V> { value: V; expires: number; ttl: number }

export class Cache<K = string, V = any> {
  private _map = new Map<K, Entry<V>>();
  private _max: number;
  private _ttl: number;
  private _updateAgeOnGet: boolean;
  private _dispose: ((value: V, key: K) => void) | undefined;
  private _now: () => number;
  private _sweep: ReturnType<typeof setInterval> | null = null;

  constructor(opts: CacheOptions<K, V> = {}) {
    this._max = opts.max && opts.max > 0 ? opts.max : Infinity;
    this._ttl = opts.ttl != null ? opts.ttl : opts.stdTTL != null ? opts.stdTTL * 1000 : 0;
    this._updateAgeOnGet = !!opts.updateAgeOnGet;
    this._dispose = opts.dispose;
    this._now = opts.now || Date.now;
    if (opts.ttlAutopurge && this._ttl > 0) {
      this._sweep = unrefTimer(setInterval(() => this.purgeStale(), Math.max(1000, Math.min(this._ttl, 60_000))));
    }
  }

  get size(): number { return this._map.size; }

  private _expired(e: Entry<V>, now = this._now()): boolean { return e.expires !== 0 && now >= e.expires; }

  private _drop(key: K, e: Entry<V>): void {
    this._map.delete(key);
    if (this._dispose) this._dispose(e.value, key);
  }

  get(key: K): V | undefined {
    const e = this._map.get(key);
    if (!e) return undefined;
    const now = this._now();
    if (this._expired(e, now)) { this._drop(key, e); return undefined; }
    // LRU: most recently used goes to the end
    this._map.delete(key);
    this._map.set(key, e);
    if (this._updateAgeOnGet && e.ttl) e.expires = now + e.ttl;
    return e.value;
  }

  has(key: K): boolean {
    const e = this._map.get(key);
    if (!e) return false;
    if (this._expired(e)) { this._drop(key, e); return false; }
    return true;
  }

  /** `ttl` in ms; for NodeCache-style callers a number < 1e5 is read as seconds only via `setSeconds`. */
  set(key: K, value: V, ttl?: number | { ttl?: number }): true {
    const ms = typeof ttl === 'number' ? ttl : ttl && typeof ttl === 'object' && ttl.ttl != null ? ttl.ttl : this._ttl;
    const prev = this._map.get(key);
    if (prev) {
      this._map.delete(key);
      if (this._dispose && prev.value !== value) this._dispose(prev.value, key);
    }
    this._map.set(key, { value, ttl: ms, expires: ms ? this._now() + ms : 0 });
    while (this._map.size > this._max) {
      const oldest = this._map.keys().next().value as K;
      this._drop(oldest, this._map.get(oldest)!);
    }
    return true;
  }

  delete(key: K): boolean {
    const e = this._map.get(key);
    if (!e) return false;
    this._drop(key, e);
    return true;
  }

  del(keys: K | K[]): number {
    let n = 0;
    for (const k of Array.isArray(keys) ? keys : [keys]) if (this.delete(k)) n++;
    return n;
  }

  mget(keys: K[]): Record<string, V> {
    const out: Record<string, V> = {};
    for (const k of keys) {
      const v = this.get(k);
      if (v !== undefined) out[String(k)] = v;
    }
    return out;
  }

  mset(items: Array<{ key: K; value?: V; val?: V; ttl?: number }>): true {
    for (const it of items) this.set(it.key, (it.value !== undefined ? it.value : it.val) as V, it.ttl != null ? it.ttl * 1000 : undefined);
    return true;
  }

  keys(): K[] { this.purgeStale(); return [...this._map.keys()]; }

  clear(): void {
    if (this._dispose) for (const [k, e] of this._map) this._dispose(e.value, k);
    this._map.clear();
  }

  flushAll(): void { this.clear(); }

  /** Removes every expired entry now. */
  purgeStale(): number {
    const now = this._now();
    let n = 0;
    for (const [k, e] of this._map) if (this._expired(e, now)) { this._drop(k, e); n++; }
    return n;
  }

  /** Stops the background sweep (the cache stays usable). */
  close(): void { if (this._sweep) clearInterval(this._sweep); this._sweep = null; }
}
