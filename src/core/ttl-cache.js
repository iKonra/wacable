'use strict';
/**
 * Minimal TTL cache with the interface Baileys expects for
 * `msgRetryCounterCache` / `userDevicesCache` (get / set / del / flushAll).
 * Replaces the `node-cache` dependency the Baileys examples suggest.
 *
 * Keep ONE per line, alive across reconnects: otherwise every new socket
 * restarts the decrypt-retry counters at zero and a broken message is
 * requested again and again.
 */
class TtlCache {
  constructor({ ttlMs = 60 * 60 * 1000, max = 2000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this._now = now;
    this._map = new Map();
  }

  get(key) {
    const hit = this._map.get(key);
    if (!hit) return undefined;
    if (this._now() - hit.at > this.ttlMs) { this._map.delete(key); return undefined; }
    return hit.value;
  }

  set(key, value) {
    if (!this._map.has(key) && this._map.size >= this.max) this._map.delete(this._map.keys().next().value);
    this._map.set(key, { value, at: this._now() });
    return true;
  }

  del(key) { this._map.delete(key); }
  flushAll() { this._map.clear(); }
  get size() { return this._map.size; }
}

module.exports = { TtlCache };
