/**
 * Minimal TTL cache with a get / set / del / flushAll interface (decrypt-retry
 * counters, device caches, …).
 *
 * Keep ONE per line, alive across reconnects: otherwise every new socket
 * restarts the decrypt-retry counters at zero and a broken message is
 * requested again and again.
 */
export class TtlCache<V = unknown> {
  ttlMs: number;
  max: number;
  private _now: () => number;
  private _map = new Map<string, { value: V; at: number }>();

  constructor({ ttlMs = 60 * 60 * 1000, max = 2000, now = () => Date.now() }: { ttlMs?: number; max?: number; now?: () => number } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this._now = now;
  }

  get(key: string): V | undefined {
    const hit = this._map.get(key);
    if (!hit) return undefined;
    if (this._now() - hit.at > this.ttlMs) { this._map.delete(key); return undefined; }
    return hit.value;
  }

  set(key: string, value: V): true {
    if (!this._map.has(key) && this._map.size >= this.max) this._map.delete(this._map.keys().next().value as string);
    this._map.set(key, { value, at: this._now() });
    return true;
  }

  del(key: string): void { this._map.delete(key); }
  flushAll(): void { this._map.clear(); }
  get size(): number { return this._map.size; }
}
