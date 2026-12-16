/**
 * wacable trace bus: every protocol node in and out, per line, with timing.
 *
 * The engine calls the hook only when a bus is attached, so tracing costs
 * nothing when unused. On top of the raw stream the bus derives what you
 * actually want to measure:
 *
 *  - `iq` spans: query -> answer round-trip time, per xmlns.
 *  - `message` spans: sent -> server ack -> delivered -> read, per message.
 *  - counters: nodes and bytes per direction and tag.
 *
 * Listeners never break the connection: their exceptions are swallowed.
 */

export interface TraceNode {
  tag: string;
  attrs: Record<string, string>;
  content?: unknown;
}

export interface FrameEvent {
  type: 'frame';
  lineId: string;
  dir: 'in' | 'out';
  node: TraceNode;
  bytes: number;
  at: number;
}

export interface IqSpanEvent {
  type: 'iq';
  lineId: string;
  id: string;
  xmlns: string | undefined;
  iqType: string | undefined;
  ok: boolean;
  ms: number;
  at: number;
}

export type MessageStage = 'sent' | 'server_ack' | 'delivered' | 'read' | 'played' | 'rejected';

export interface MessageSpanEvent {
  type: 'message';
  lineId: string;
  id: string;
  to: string | undefined;
  stage: MessageStage;
  /** ms since the message was sent (0 for 'sent') */
  ms: number;
  error?: string;
  at: number;
}

export interface LineTraceEvent {
  type: 'line';
  lineId: string;
  event: string;
  data?: Record<string, unknown>;
  at: number;
}

export type TraceEvent = FrameEvent | IqSpanEvent | MessageSpanEvent | LineTraceEvent;
export type TraceListener = (event: TraceEvent) => void;

export interface LatencyStats { count: number; min: number; max: number; avg: number; p50: number; p95: number; p99: number }

export interface TraceSnapshot {
  since: number;
  frames: { in: number; out: number; bytesIn: number; bytesOut: number };
  byTag: Record<string, { in: number; out: number; bytesIn: number; bytesOut: number }>;
  iq: Record<string, LatencyStats & { errors: number }>;
  messages: { sent: number; acked: number; rejected: number; delivered: number; read: number; pendingAck: number; ack: LatencyStats; delivery: LatencyStats };
}

/** Fixed-size reservoir of recent samples: bounded memory, good-enough percentiles. */
class Samples {
  private _buf: number[] = [];
  private _i = 0;
  count = 0;
  constructor(private readonly cap = 512) {}
  add(v: number): void {
    this.count++;
    if (this._buf.length < this.cap) this._buf.push(v);
    else { this._buf[this._i] = v; this._i = (this._i + 1) % this.cap; }
  }
  stats(): LatencyStats {
    const s = [...this._buf].sort((a, b) => a - b);
    if (!s.length) return { count: 0, min: 0, max: 0, avg: 0, p50: 0, p95: 0, p99: 0 };
    const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
    return { count: this.count, min: s[0]!, max: s[s.length - 1]!, avg: Math.round(s.reduce((a, b) => a + b, 0) / s.length), p50: q(0.5), p95: q(0.95), p99: q(0.99) };
  }
}

const MAX_OPEN_SPANS = 5000;
const RECEIPT_STAGE: Record<string, MessageStage> = { read: 'read', 'read-self': 'read', played: 'played', 'played-self': 'played' };

export class TraceBus {
  private _listeners = new Set<TraceListener>();
  private _since = Date.now();
  private _frames = { in: 0, out: 0, bytesIn: 0, bytesOut: 0 };
  private _byTag = new Map<string, { in: number; out: number; bytesIn: number; bytesOut: number }>();
  private _openIq = new Map<string, { at: number; xmlns?: string; iqType?: string }>();
  private _iq = new Map<string, { samples: Samples; errors: number }>();
  private _openMsg = new Map<string, { at: number; to?: string; acked: boolean; delivered: boolean }>();
  private _msg = { sent: 0, acked: 0, rejected: 0, delivered: 0, read: 0 };
  private _ackLatency = new Samples();
  private _deliveryLatency = new Samples();

  /** True when someone is listening (the engine skips work otherwise). */
  get active(): boolean { return this._listeners.size > 0 || this.collect; }

  /** Keep counters and spans even with no listeners (default true). */
  collect = true;

  on(listener: TraceListener): () => void {
    this._listeners.add(listener);
    return () => this.off(listener);
  }

  off(listener: TraceListener): void { this._listeners.delete(listener); }

  emit(event: TraceEvent): void {
    for (const l of this._listeners) {
      try { l(event); } catch { /* a listener must never break the line */ }
    }
  }

  /** Hook for one line: hand the result to the engine as `trace`. */
  hookFor(lineId: string): (f: { dir: 'in' | 'out'; node: TraceNode; bytes: number; at: number }) => void {
    return (f) => this.frame(lineId, f.dir, f.node, f.bytes, f.at);
  }

  /** Records a line lifecycle event (open, close, qr…) on the same timeline. */
  line(lineId: string, event: string, data?: Record<string, unknown>): void {
    this.emit({ type: 'line', lineId, event, data, at: Date.now() });
  }

  frame(lineId: string, dir: 'in' | 'out', node: TraceNode, bytes: number, at = Date.now()): void {
    const f = this._frames;
    if (dir === 'in') { f.in++; f.bytesIn += bytes; } else { f.out++; f.bytesOut += bytes; }
    let t = this._byTag.get(node.tag);
    if (!t) { t = { in: 0, out: 0, bytesIn: 0, bytesOut: 0 }; this._byTag.set(node.tag, t); }
    if (dir === 'in') { t.in++; t.bytesIn += bytes; } else { t.out++; t.bytesOut += bytes; }

    if (this._listeners.size) this.emit({ type: 'frame', lineId, dir, node, bytes, at });
    this._spans(lineId, dir, node, at);
  }

  private _spans(lineId: string, dir: 'in' | 'out', node: TraceNode, at: number): void {
    const a = node.attrs || {};
    const key = (id: string) => lineId + '|' + id;

    if (node.tag === 'iq' && a.id) {
      if (dir === 'out' && (a.type === 'get' || a.type === 'set')) {
        this._openIq.set(key(a.id), { at, xmlns: a.xmlns, iqType: a.type });
        if (this._openIq.size > MAX_OPEN_SPANS) this._openIq.delete(this._openIq.keys().next().value as string);
      } else if (dir === 'in' && (a.type === 'result' || a.type === 'error')) {
        const open = this._openIq.get(key(a.id));
        if (open) {
          this._openIq.delete(key(a.id));
          const ms = at - open.at;
          const name = open.xmlns || 'unknown';
          let s = this._iq.get(name);
          if (!s) { s = { samples: new Samples(), errors: 0 }; this._iq.set(name, s); }
          s.samples.add(ms);
          if (a.type === 'error') s.errors++;
          this.emit({ type: 'iq', lineId, id: a.id, xmlns: open.xmlns, iqType: open.iqType, ok: a.type === 'result', ms, at });
        }
      }
      return;
    }

    if (node.tag === 'message' && dir === 'out' && a.id) {
      this._openMsg.set(key(a.id), { at, to: a.to, acked: false, delivered: false });
      if (this._openMsg.size > MAX_OPEN_SPANS) this._openMsg.delete(this._openMsg.keys().next().value as string);
      this._msg.sent++;
      this.emit({ type: 'message', lineId, id: a.id, to: a.to, stage: 'sent', ms: 0, at });
      return;
    }

    if (dir !== 'in' || !a.id) return;
    const open = this._openMsg.get(key(a.id));
    if (!open) return;

    if (node.tag === 'ack' && a.class === 'message' && !open.acked) {
      open.acked = true;
      const ms = at - open.at;
      if (a.error) {
        this._msg.rejected++;
        this._openMsg.delete(key(a.id));
        this.emit({ type: 'message', lineId, id: a.id, to: open.to, stage: 'rejected', ms, error: a.error, at });
      } else {
        this._msg.acked++;
        this._ackLatency.add(ms);
        this.emit({ type: 'message', lineId, id: a.id, to: open.to, stage: 'server_ack', ms, at });
      }
    } else if (node.tag === 'receipt') {
      const stage = a.type ? RECEIPT_STAGE[a.type] : 'delivered';
      if (!stage) return;
      const ms = at - open.at;
      // any receipt implies the message reached the device
      if (!open.delivered) { open.delivered = true; this._msg.delivered++; this._deliveryLatency.add(ms); }
      if (stage === 'read') { this._msg.read++; this._openMsg.delete(key(a.id)); }
      this.emit({ type: 'message', lineId, id: a.id, to: open.to, stage, ms, at });
    }
  }

  /** Counters and latency percentiles since the bus was created (or reset). */
  snapshot(): TraceSnapshot {
    let pendingAck = 0;
    for (const m of this._openMsg.values()) if (!m.acked) pendingAck++;
    const iq: TraceSnapshot['iq'] = {};
    for (const [name, s] of this._iq) iq[name] = { ...s.samples.stats(), errors: s.errors };
    return {
      since: this._since,
      frames: { ...this._frames },
      byTag: Object.fromEntries([...this._byTag].map(([k, v]) => [k, { ...v }])),
      iq,
      messages: { ...this._msg, pendingAck, ack: this._ackLatency.stats(), delivery: this._deliveryLatency.stats() }
    };
  }

  reset(): void {
    this._since = Date.now();
    this._frames = { in: 0, out: 0, bytesIn: 0, bytesOut: 0 };
    this._byTag.clear();
    this._openIq.clear();
    this._iq.clear();
    this._openMsg.clear();
    this._msg = { sent: 0, acked: 0, rejected: 0, delivered: 0, read: 0 };
    this._ackLatency = new Samples();
    this._deliveryLatency = new Samples();
  }
}
