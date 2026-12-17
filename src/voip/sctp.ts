/**
 * Minimal SCTP (RFC 9260) over DTLS for one WebRTC data channel, as the
 * WhatsApp relay uses it: four-way handshake (either role), DATA with
 * fragmentation and reassembly, SACK with gap blocks, HEARTBEAT replies,
 * ABORT / SHUTDOWN, and partial reliability (RFC 3758): messages are never
 * retransmitted; a lost one is skipped with FORWARD-TSN.
 *
 * No congestion control: the media channel sends a few small packets every
 * 20-60 ms and drops rather than queues.
 *
 * Transport-agnostic: `send` puts one SCTP packet on the wire (a DTLS
 * record), `handlePacket` takes one.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

const CH_DATA = 0, CH_INIT = 1, CH_INIT_ACK = 2, CH_SACK = 3, CH_HEARTBEAT = 4, CH_HEARTBEAT_ACK = 5, CH_ABORT = 6,
  CH_SHUTDOWN = 7, CH_SHUTDOWN_ACK = 8, CH_COOKIE_ECHO = 10, CH_COOKIE_ACK = 11, CH_SHUTDOWN_COMPLETE = 14, CH_FORWARD_TSN = 192;
const PARAM_STATE_COOKIE = 7, PARAM_SUPPORTED_EXTENSIONS = 0x8008, PARAM_FORWARD_TSN_SUPPORTED = 0xc000;
const DATA_U = 0x04, DATA_B = 0x02, DATA_E = 0x01;

/** WebRTC payload protocol identifiers (RFC 8831). */
export const PPID = { DCEP: 50, STRING: 51, BINARY: 53, STRING_EMPTY: 56, BINARY_EMPTY: 57 } as const;

const CRC32C_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** CRC-32C (Castagnoli), the SCTP checksum. */
export function crc32c(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32C_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Serial-number comparison on 32-bit TSNs. */
const tsnLt = (a: number, b: number) => ((a - b) | 0) < 0;
const tsnLte = (a: number, b: number) => a === b || tsnLt(a, b);
const inc = (tsn: number) => (tsn + 1) >>> 0;

const chunk = (type: number, flags: number, value: Buffer): Buffer => {
  const h = Buffer.alloc(4);
  h[0] = type;
  h[1] = flags;
  h.writeUInt16BE(4 + value.length, 2);
  const pad = (4 - (value.length % 4)) % 4;
  return Buffer.concat([h, value, Buffer.alloc(pad)]);
};
const param = (type: number, value: Buffer): Buffer => {
  const h = Buffer.alloc(4);
  h.writeUInt16BE(type);
  h.writeUInt16BE(4 + value.length, 2);
  const pad = (4 - (value.length % 4)) % 4;
  return Buffer.concat([h, value, Buffer.alloc(pad)]);
};

export class SctpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SctpError';
  }
}

export interface SctpOptions {
  send: (packet: Buffer) => void;
  /** 'client' sends INIT; 'server' answers one (default 'client') */
  role?: 'client' | 'server';
  /** SCTP port on both ends (WebRTC: 5000) */
  port?: number;
  /** largest SCTP packet to send (default 1200) */
  mtu?: number;
  /** handshake timeout, ms (default 10000) */
  timeoutMs?: number;
  /** first INIT / COOKIE-ECHO retransmission, ms (default 1000) */
  rtoMs?: number;
}

type State = 'closed' | 'cookie-wait' | 'cookie-echoed' | 'listening' | 'established' | 'shutdown-sent';

interface Fragment { flags: number; stream: number; ppid: number; data: Buffer }

/** Events: `message` (stream, ppid, data: Buffer), `close` (Error | undefined). */
export class SctpAssociation extends EventEmitter {
  private state: State = 'closed';
  private readonly sendRaw: (p: Buffer) => void;
  private readonly role: 'client' | 'server';
  private readonly port: number;
  private readonly mtu: number;
  private readonly timeoutMs: number;
  private readonly rtoMs: number;

  private myTag = randomBytes(4).readUInt32BE() || 1;
  private peerTag = 0;
  private nextTsn = randomBytes(4).readUInt32BE();
  private cookie: Buffer | null = null;
  private serverCookie: Buffer | null = null;

  // receive side
  private peerCumTsn = 0;
  private received = new Set<number>();
  private duplicates: number[] = [];
  private fragments = new Map<number, Fragment>();
  private unackedPackets = 0;
  private sackTimer: NodeJS.Timeout | null = null;

  // send side: TSN -> send time, until acked or abandoned
  private outstanding = new Map<number, number>();
  private peerCumAck = 0;
  private abandonTimer: NodeJS.Timeout | null = null;

  private t1: NodeJS.Timeout | null = null;
  private t1Ms = 0;
  private deadline: NodeJS.Timeout | null = null;
  private settle: { resolve: () => void; reject: (e: Error) => void } | null = null;

  constructor(opts: SctpOptions) {
    super();
    this.sendRaw = opts.send;
    this.role = opts.role || 'client';
    this.port = opts.port ?? 5000;
    this.mtu = opts.mtu ?? 1200;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.rtoMs = opts.rtoMs ?? 1000;
    this.peerCumAck = (this.nextTsn - 1) >>> 0;
  }

  get established(): boolean { return this.state === 'established'; }

  /** Client: runs INIT / COOKIE-ECHO. Server: waits for the peer's INIT. */
  connect(): Promise<void> {
    if (this.state !== 'closed' || this.settle) return Promise.reject(new SctpError('connect() called twice'));
    return new Promise<void>((resolve, reject) => {
      this.settle = { resolve, reject };
      this.deadline = setTimeout(() => this.shutdown(new SctpError(`association timed out after ${this.timeoutMs} ms`)), this.timeoutMs);
      if (this.role === 'server') { this.state = 'listening'; return; }
      this.state = 'cookie-wait';
      this.retransmitT1(() => this.packet(0, [chunk(CH_INIT, 0, this.initBody())]));
    });
  }

  /**
   * Sends one message. `unordered` and zero retransmissions are what the relay
   * media channel uses; a message lost on the way is skipped, not resent.
   */
  sendMessage(stream: number, ppid: number, data: Uint8Array, unordered = true): void {
    if (this.state !== 'established') throw new SctpError('SCTP association is not established');
    let body = Buffer.from(data);
    if (!body.length) {
      body = Buffer.from([0]);
      if (ppid === PPID.BINARY) ppid = PPID.BINARY_EMPTY;
      else if (ppid === PPID.STRING) ppid = PPID.STRING_EMPTY;
    }
    const max = this.mtu - 12 - 16;
    const pieces = Math.ceil(body.length / max);
    for (let i = 0; i < pieces; i++) {
      const part = body.subarray(i * max, (i + 1) * max);
      const tsn = this.nextTsn;
      this.nextTsn = inc(tsn);
      const v = Buffer.alloc(12);
      v.writeUInt32BE(tsn, 0);
      v.writeUInt16BE(stream, 4);
      v.writeUInt16BE(0, 6); // stream sequence number: ignored for unordered delivery
      v.writeUInt32BE(ppid, 8);
      const flags = (unordered ? DATA_U : 0) | (i === 0 ? DATA_B : 0) | (i === pieces - 1 ? DATA_E : 0);
      this.outstanding.set(tsn, Date.now());
      this.sendRaw(this.packet(this.peerTag, [chunk(CH_DATA, flags, Buffer.concat([v, part]))]));
    }
    this.armAbandonTimer();
  }

  /** Tells the peer and stops (ABORT: the channel carries nothing worth flushing). */
  close(): void {
    if (this.state === 'closed') return;
    if (this.peerTag) {
      try { this.sendRaw(this.packet(this.peerTag, [chunk(CH_ABORT, 0, Buffer.alloc(0))])); } catch { /* best effort */ }
    }
    this.shutdown(undefined);
  }

  /** Feeds one SCTP packet. Packets with a bad checksum or verification tag are dropped. */
  handlePacket(pkt: Buffer): void {
    if (this.state === 'closed' || pkt.length < 16) return;
    const sum = pkt.readUInt32LE(8);
    const copy = Buffer.from(pkt);
    copy.writeUInt32LE(0, 8);
    if (crc32c(copy) !== sum) return;
    const vtag = pkt.readUInt32BE(4);
    let off = 12;
    const chunks: Array<{ type: number; flags: number; value: Buffer }> = [];
    while (off + 4 <= pkt.length) {
      const len = pkt.readUInt16BE(off + 2);
      if (len < 4 || off + len > pkt.length) break;
      chunks.push({ type: pkt[off], flags: pkt[off + 1], value: pkt.subarray(off + 4, off + len) });
      off += len + ((4 - (len % 4)) % 4);
    }
    if (!chunks.length) return;
    const first = chunks[0].type;
    if (first === CH_INIT) { if (vtag === 0) this.onInit(chunks[0].value); return; }
    const tAbort = first === CH_ABORT && (chunks[0].flags & 1);
    if (vtag !== (tAbort ? this.peerTag : this.myTag) && first !== CH_SHUTDOWN_COMPLETE) return;
    let gotData = false;
    for (const c of chunks) {
      switch (c.type) {
        case CH_INIT_ACK: this.onInitAck(c.value); break;
        case CH_COOKIE_ECHO: this.onCookieEcho(c.value); break;
        case CH_COOKIE_ACK:
          if (this.state === 'cookie-echoed') this.onEstablished();
          break;
        case CH_DATA: if (this.onData(c.flags, c.value)) gotData = true; break;
        case CH_SACK: this.onSack(c.value); break;
        case CH_FORWARD_TSN: this.onForwardTsn(c.value); gotData = true; break;
        case CH_HEARTBEAT:
          this.sendRaw(this.packet(this.peerTag, [chunk(CH_HEARTBEAT_ACK, 0, c.value)]));
          break;
        case CH_ABORT: this.shutdown(new SctpError('association aborted by peer')); return;
        case CH_SHUTDOWN:
          this.sendRaw(this.packet(this.peerTag, [chunk(CH_SHUTDOWN_ACK, 0, Buffer.alloc(0))]));
          break;
        case CH_SHUTDOWN_ACK:
          this.sendRaw(this.packet(this.peerTag, [chunk(CH_SHUTDOWN_COMPLETE, 0, Buffer.alloc(0))]));
          this.shutdown(undefined);
          return;
        case CH_SHUTDOWN_COMPLETE: this.shutdown(undefined); return;
        default: break; // ERROR, RE-CONFIG, unknown: ignored
      }
      if ((this.state as State) === 'closed') return;
    }
    if (gotData) this.scheduleSack();
  }

  // ---- handshake -----------------------------------------------------------------

  private initBody(cookie?: Buffer): Buffer {
    const fixed = Buffer.alloc(16);
    fixed.writeUInt32BE(this.myTag, 0);
    fixed.writeUInt32BE(1024 * 1024, 4); // a_rwnd
    fixed.writeUInt16BE(65535, 8);
    fixed.writeUInt16BE(65535, 10);
    fixed.writeUInt32BE(this.nextTsn, 12);
    const params = [param(PARAM_SUPPORTED_EXTENSIONS, Buffer.from([CH_FORWARD_TSN])), param(PARAM_FORWARD_TSN_SUPPORTED, Buffer.alloc(0))];
    if (cookie) params.unshift(param(PARAM_STATE_COOKIE, cookie));
    return Buffer.concat([fixed, ...params]);
  }

  private readInit(v: Buffer): { tag: number; tsn: number; cookie: Buffer | null } | null {
    if (v.length < 16) return null;
    const tag = v.readUInt32BE(0);
    if (!tag) return null;
    let cookie: Buffer | null = null;
    for (let off = 16; off + 4 <= v.length;) {
      const type = v.readUInt16BE(off);
      const len = v.readUInt16BE(off + 2);
      if (len < 4 || off + len > v.length) break;
      if (type === PARAM_STATE_COOKIE) cookie = Buffer.from(v.subarray(off + 4, off + len));
      off += len + ((4 - (len % 4)) % 4);
    }
    return { tag, tsn: v.readUInt32BE(12), cookie };
  }

  private onInit(v: Buffer): void {
    if (this.role !== 'server' || (this.state !== 'listening' && this.state !== 'established')) return;
    const init = this.readInit(v);
    if (!init) return;
    if (this.state === 'listening') {
      this.peerTag = init.tag;
      this.peerCumTsn = (init.tsn - 1) >>> 0;
      this.serverCookie = randomBytes(32);
    }
    this.sendRaw(this.packet(init.tag, [chunk(CH_INIT_ACK, 0, this.initBody(this.serverCookie!))]));
  }

  private onInitAck(v: Buffer): void {
    if (this.state !== 'cookie-wait') return;
    const ack = this.readInit(v);
    if (!ack || !ack.cookie) { this.shutdown(new SctpError('INIT-ACK without a state cookie')); return; }
    this.peerTag = ack.tag;
    this.peerCumTsn = (ack.tsn - 1) >>> 0;
    this.cookie = ack.cookie;
    this.state = 'cookie-echoed';
    this.retransmitT1(() => this.packet(this.peerTag, [chunk(CH_COOKIE_ECHO, 0, this.cookie!)]));
  }

  private onCookieEcho(v: Buffer): void {
    if (this.role !== 'server' || !this.serverCookie || !this.serverCookie.equals(v)) return;
    this.sendRaw(this.packet(this.peerTag, [chunk(CH_COOKIE_ACK, 0, Buffer.alloc(0))]));
    if (this.state === 'listening') this.onEstablished();
  }

  private onEstablished(): void {
    this.state = 'established';
    this.clearT1();
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = null;
    const s = this.settle;
    this.settle = null;
    s?.resolve();
  }

  private retransmitT1(build: () => Buffer): void {
    this.clearT1();
    this.t1Ms = this.rtoMs;
    const fire = () => {
      this.sendRaw(build());
      this.t1 = setTimeout(() => { this.t1Ms = Math.min(this.t1Ms * 2, 60_000); fire(); }, this.t1Ms);
    };
    fire();
  }

  private clearT1(): void {
    if (this.t1) clearTimeout(this.t1);
    this.t1 = null;
  }

  // ---- receiving -----------------------------------------------------------------

  /** Returns true when the chunk counts toward a SACK. */
  private onData(flags: number, v: Buffer): boolean {
    if (this.state !== 'established' || v.length < 12) return false;
    const tsn = v.readUInt32BE(0);
    if (tsnLte(tsn, this.peerCumTsn) || this.received.has(tsn)) {
      if (this.duplicates.length < 16) this.duplicates.push(tsn);
      return true;
    }
    if (this.received.size > 4096) return false; // far ahead of a stuck cumulative point: drop
    this.received.add(tsn);
    while (this.received.has(inc(this.peerCumTsn))) {
      this.peerCumTsn = inc(this.peerCumTsn);
      this.received.delete(this.peerCumTsn);
    }
    const frag: Fragment = { flags, stream: v.readUInt16BE(4), ppid: v.readUInt32BE(8), data: Buffer.from(v.subarray(12)) };
    if ((flags & (DATA_B | DATA_E)) === (DATA_B | DATA_E)) this.deliver(frag.stream, frag.ppid, frag.data);
    else this.reassemble(tsn, frag);
    return true;
  }

  private reassemble(tsn: number, frag: Fragment): void {
    this.fragments.set(tsn, frag);
    // find the message this fragment belongs to: walk back to a B, forward to an E
    let start = tsn;
    while (!(this.fragments.get(start)!.flags & DATA_B)) {
      const prev = (start - 1) >>> 0;
      if (!this.fragments.has(prev)) return;
      start = prev;
    }
    let end = start;
    while (!(this.fragments.get(end)!.flags & DATA_E)) {
      const next = inc(end);
      if (!this.fragments.has(next)) return;
      end = next;
    }
    const ppid = this.fragments.get(start)!.ppid;
    const parts: Buffer[] = [];
    for (let t = start; ; t = inc(t)) {
      parts.push(this.fragments.get(t)!.data);
      this.fragments.delete(t);
      if (t === end) break;
    }
    this.deliver(frag.stream, ppid, Buffer.concat(parts));
    if (this.fragments.size > 256) this.fragments.clear();
  }

  private deliver(stream: number, ppid: number, data: Buffer): void {
    if (ppid === PPID.BINARY_EMPTY || ppid === PPID.STRING_EMPTY) data = Buffer.alloc(0);
    this.emit('message', stream, ppid, data);
  }

  private onForwardTsn(v: Buffer): void {
    if (v.length < 4) return;
    const newCum = v.readUInt32BE(0);
    if (!tsnLt(this.peerCumTsn, newCum)) return;
    for (const t of [...this.received]) if (tsnLte(t, newCum)) this.received.delete(t);
    for (const t of [...this.fragments.keys()]) if (tsnLte(t, newCum)) this.fragments.delete(t);
    this.peerCumTsn = newCum;
    while (this.received.has(inc(this.peerCumTsn))) {
      this.peerCumTsn = inc(this.peerCumTsn);
      this.received.delete(this.peerCumTsn);
    }
  }

  /** SACK at once on a gap or a duplicate, else every second packet or after 200 ms. */
  private scheduleSack(): void {
    this.unackedPackets++;
    if (this.received.size || this.duplicates.length || this.unackedPackets >= 2) { this.sendSack(); return; }
    if (!this.sackTimer) this.sackTimer = setTimeout(() => this.sendSack(), 200);
  }

  private sendSack(): void {
    if (this.sackTimer) clearTimeout(this.sackTimer);
    this.sackTimer = null;
    this.unackedPackets = 0;
    if (this.state !== 'established') return;
    const above = [...this.received].map((t) => (t - this.peerCumTsn) >>> 0).sort((a, b) => a - b);
    const gaps: Array<[number, number]> = [];
    for (const o of above) {
      const last = gaps[gaps.length - 1];
      if (last && o === last[1] + 1) last[1] = o;
      else if (gaps.length < 64) gaps.push([o, o]);
    }
    const dups = this.duplicates.splice(0);
    const v = Buffer.alloc(12 + gaps.length * 4 + dups.length * 4);
    v.writeUInt32BE(this.peerCumTsn, 0);
    v.writeUInt32BE(1024 * 1024, 4);
    v.writeUInt16BE(gaps.length, 8);
    v.writeUInt16BE(dups.length, 10);
    gaps.forEach(([s, e], i) => { v.writeUInt16BE(Math.min(s, 0xffff), 12 + i * 4); v.writeUInt16BE(Math.min(e, 0xffff), 14 + i * 4); });
    dups.forEach((t, i) => v.writeUInt32BE(t, 12 + gaps.length * 4 + i * 4));
    this.sendRaw(this.packet(this.peerTag, [chunk(CH_SACK, 0, v)]));
  }

  // ---- sending -------------------------------------------------------------------

  private onSack(v: Buffer): void {
    if (v.length < 12) return;
    const cum = v.readUInt32BE(0);
    const nGaps = v.readUInt16BE(8);
    if (tsnLt(this.peerCumAck, cum)) this.peerCumAck = cum;
    let highest = cum;
    for (const t of [...this.outstanding.keys()]) if (tsnLte(t, cum)) this.outstanding.delete(t);
    for (let i = 0; i < nGaps && 12 + i * 4 + 4 <= v.length; i++) {
      const s = v.readUInt16BE(12 + i * 4);
      const e = v.readUInt16BE(14 + i * 4);
      for (let o = s; o <= e; o++) this.outstanding.delete((cum + o) >>> 0);
      const end = (cum + e) >>> 0;
      if (tsnLt(highest, end)) highest = end;
    }
    // Anything still outstanding below the highest acked TSN was lost; never resent.
    let lost = false;
    for (const t of [...this.outstanding.keys()]) if (tsnLt(t, highest)) { this.outstanding.delete(t); lost = true; }
    if (lost) this.forwardTsn();
  }

  /** Abandons what has waited longer than one RTO and moves the peer past it. */
  private armAbandonTimer(): void {
    if (this.abandonTimer || this.state !== 'established') return;
    this.abandonTimer = setTimeout(() => {
      this.abandonTimer = null;
      const cutoff = Date.now() - this.rtoMs;
      let lost = false;
      for (const [t, at] of [...this.outstanding]) if (at <= cutoff) { this.outstanding.delete(t); lost = true; }
      if (lost) this.forwardTsn();
      if (this.outstanding.size) this.armAbandonTimer();
    }, this.rtoMs);
  }

  /** FORWARD-TSN to just below the oldest TSN still in flight (or the last one sent). */
  private forwardTsn(): void {
    let oldest: number | null = null;
    for (const t of this.outstanding.keys()) if (oldest === null || tsnLt(t, oldest)) oldest = t;
    const newCum = oldest === null ? (this.nextTsn - 1) >>> 0 : (oldest - 1) >>> 0;
    if (!tsnLt(this.peerCumAck, newCum) || this.state !== 'established') return;
    const v = Buffer.alloc(4);
    v.writeUInt32BE(newCum, 0); // unordered streams need no stream/sequence entries
    this.sendRaw(this.packet(this.peerTag, [chunk(CH_FORWARD_TSN, 0, v)]));
  }

  // ---- framing -------------------------------------------------------------------

  private packet(vtag: number, chunks: Buffer[]): Buffer {
    const h = Buffer.alloc(12);
    h.writeUInt16BE(this.port, 0);
    h.writeUInt16BE(this.port, 2);
    h.writeUInt32BE(vtag >>> 0, 4);
    const pkt = Buffer.concat([h, ...chunks]);
    pkt.writeUInt32LE(crc32c(pkt), 8);
    return pkt;
  }

  private shutdown(err: Error | undefined): void {
    if (this.state === 'closed' && !this.settle) return;
    this.state = 'closed';
    this.clearT1();
    for (const t of [this.deadline, this.sackTimer, this.abandonTimer]) if (t) clearTimeout(t);
    this.deadline = this.sackTimer = this.abandonTimer = null;
    const s = this.settle;
    this.settle = null;
    if (s) s.reject(err || new SctpError('association closed during setup'));
    this.emit('close', err);
  }
}
