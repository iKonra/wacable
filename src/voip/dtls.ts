/**
 * DTLS 1.2 client (RFC 6347 / RFC 5246), only what the WhatsApp relay needs:
 * ECDHE key exchange (X25519 or P-256), AES-GCM suites with an ECDSA or RSA
 * server certificate, extended master secret, client certificate on request,
 * cookie exchange, handshake fragment reassembly and flight retransmission.
 *
 * The server certificate is not checked against any authority (the relay
 * presents a self-signed one; media is authenticated end to end by SRTP), but
 * the ServerKeyExchange signature is verified against it.
 *
 * Transport-agnostic: give it a `send` for outgoing datagrams and feed it
 * incoming ones with `handleDatagram`.
 */
import {
  X509Certificate, constants as cryptoConstants, createCipheriv, createDecipheriv, createECDH, createHash,
  createHmac, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, sign, verify, type KeyObject
} from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createSelfSignedCertificate, type SelfSignedCertificate } from './cert';

const CT_CCS = 20, CT_ALERT = 21, CT_HANDSHAKE = 22, CT_APP = 23;
const HS_CLIENT_HELLO = 1, HS_SERVER_HELLO = 2, HS_HELLO_VERIFY = 3, HS_CERTIFICATE = 11, HS_SERVER_KEY_EXCHANGE = 12,
  HS_CERTIFICATE_REQUEST = 13, HS_SERVER_HELLO_DONE = 14, HS_CERTIFICATE_VERIFY = 15, HS_CLIENT_KEY_EXCHANGE = 16, HS_FINISHED = 20;
const DTLS12 = 0xfefd;
const GROUP_X25519 = 0x001d, GROUP_P256 = 0x0017;
const EXT_SUPPORTED_GROUPS = 0x000a, EXT_EC_POINT_FORMATS = 0x000b, EXT_SIGNATURE_ALGORITHMS = 0x000d,
  EXT_EXTENDED_MASTER_SECRET = 0x0017, EXT_RENEGOTIATION_INFO = 0xff01;
const SIG_ECDSA_SHA256 = 0x0403;
const SIGNATURE_ALGORITHMS = [0x0403, 0x0503, 0x0804, 0x0805, 0x0401, 0x0501];

interface Suite { id: number; hash: 'sha256' | 'sha384'; keyLen: number }
const SUITES: Suite[] = [
  { id: 0xc02b, hash: 'sha256', keyLen: 16 }, // ECDHE_ECDSA_WITH_AES_128_GCM_SHA256
  { id: 0xc02f, hash: 'sha256', keyLen: 16 }, // ECDHE_RSA_WITH_AES_128_GCM_SHA256
  { id: 0xc02c, hash: 'sha384', keyLen: 32 }, // ECDHE_ECDSA_WITH_AES_256_GCM_SHA384
  { id: 0xc030, hash: 'sha384', keyLen: 32 }  // ECDHE_RSA_WITH_AES_256_GCM_SHA384
];

export class DtlsError extends Error {
  constructor(message: string, readonly alert?: number) {
    super(message);
    this.name = 'DtlsError';
  }
}

/** TLS 1.2 PRF: P_hash(secret, label || seed). */
export function tlsPrf(hash: 'sha256' | 'sha384', secret: Buffer, label: string, seed: Buffer, length: number): Buffer {
  const labelSeed = Buffer.concat([Buffer.from(label, 'ascii'), seed]);
  const out: Buffer[] = [];
  let a = labelSeed;
  let total = 0;
  while (total < length) {
    a = createHmac(hash, secret).update(a).digest();
    const block = createHmac(hash, secret).update(a).update(labelSeed).digest();
    out.push(block);
    total += block.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u24 = (n: number) => Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
const vec8 = (b: Buffer) => Buffer.concat([Buffer.from([b.length]), b]);
const vec16 = (b: Buffer) => Buffer.concat([u16(b.length), b]);
const vec24 = (b: Buffer) => Buffer.concat([u24(b.length), b]);
const ext = (type: number, body: Buffer) => Buffer.concat([u16(type), vec16(body)]);
const seq48 = (n: number) => { const b = Buffer.alloc(6); b.writeUIntBE(n, 0, 6); return b; };

class Reader {
  off = 0;
  constructor(readonly b: Buffer) {}
  need(n: number) { if (this.off + n > this.b.length) throw new DtlsError('truncated handshake message', 50); }
  u8() { this.need(1); return this.b[this.off++]; }
  u16() { this.need(2); const v = this.b.readUInt16BE(this.off); this.off += 2; return v; }
  u24() { this.need(3); const v = this.b.readUIntBE(this.off, 3); this.off += 3; return v; }
  bytes(n: number) { this.need(n); const v = this.b.subarray(this.off, this.off + n); this.off += n; return v; }
  vec8() { return this.bytes(this.u8()); }
  vec16() { return this.bytes(this.u16()); }
  vec24() { return this.bytes(this.u24()); }
  get left() { return this.b.length - this.off; }
}

interface Fragmented { type: number; length: number; body: Buffer; filled: Uint8Array; have: number }

interface Keys { writeKey: Buffer; writeIv: Buffer; readKey: Buffer; readIv: Buffer }

export interface DtlsClientOptions {
  /** puts one datagram on the wire */
  send: (datagram: Buffer) => void;
  /** client certificate (one is generated when omitted) */
  certificate?: SelfSignedCertificate;
  /** whole-handshake timeout, ms (default 12000) */
  timeoutMs?: number;
  /** first retransmission timeout, ms (default 1000, doubles each time) */
  retransmitMs?: number;
  /** largest datagram to send (default 1200) */
  mtu?: number;
}

type State = 'idle' | 'hello' | 'server-flight' | 'finishing' | 'connected' | 'closed';

/**
 * Events: `data` (Buffer, decrypted application data), `close` (Error | undefined).
 */
export class DtlsClient extends EventEmitter {
  private state: State = 'idle';
  private readonly sendRaw: (d: Buffer) => void;
  private readonly cert: SelfSignedCertificate;
  private readonly timeoutMs: number;
  private readonly baseRetransmitMs: number;
  private readonly mtu: number;

  private writeEpoch = 0;
  private writeSeq = [0, 0];
  private readEpoch = 0;
  private keys: Keys | null = null;
  private pendingEpoch1: Buffer[] = [];

  private sendMsgSeq = 0;
  private recvMsgSeq = 0;
  private fragments = new Map<number, Fragmented>();
  private transcript: Buffer[] = [];

  private clientRandom = randomBytes(32);
  private serverRandom: Buffer | null = null;
  private cookie = Buffer.alloc(0);
  private suite: Suite | null = null;
  private extendedMasterSecret = false;
  private serverPublicKey: KeyObject | null = null;
  private serverEcdhe: { group: number; key: Buffer } | null = null;
  private certificateRequested = false;
  private masterSecret: Buffer | null = null;

  private lastFlight: Buffer[] = [];
  private lastFlightSentAt = 0;
  private retransmitMs: number;
  private retransmitTimer: NodeJS.Timeout | null = null;
  private deadline: NodeJS.Timeout | null = null;
  private settle: { resolve: () => void; reject: (e: Error) => void } | null = null;

  constructor(opts: DtlsClientOptions) {
    super();
    this.sendRaw = opts.send;
    this.cert = opts.certificate || createSelfSignedCertificate();
    this.timeoutMs = opts.timeoutMs ?? 12_000;
    this.baseRetransmitMs = opts.retransmitMs ?? 1000;
    this.retransmitMs = this.baseRetransmitMs;
    this.mtu = opts.mtu ?? 1200;
  }

  get connected(): boolean { return this.state === 'connected'; }
  /** the negotiated cipher suite id, once connected */
  get cipherSuite(): number | null { return this.suite ? this.suite.id : null; }

  /** Runs the handshake; resolves once the server's Finished checks out. */
  connect(): Promise<void> {
    if (this.state !== 'idle') return Promise.reject(new DtlsError('connect() called twice'));
    return new Promise<void>((resolve, reject) => {
      this.settle = { resolve, reject };
      this.deadline = setTimeout(() => this.fail(new DtlsError(`handshake timed out after ${this.timeoutMs} ms`)), this.timeoutMs);
      this.state = 'hello';
      this.sendFlight([this.handshakeRecord(HS_CLIENT_HELLO, this.clientHello())]);
    });
  }

  /** Feeds one datagram received from the server. */
  handleDatagram(datagram: Buffer): void {
    if (this.state === 'closed' || this.state === 'idle') return;
    try {
      let off = 0;
      while (off + 13 <= datagram.length) {
        const len = datagram.readUInt16BE(off + 11);
        if (off + 13 + len > datagram.length) break;
        this.handleRecord(datagram.subarray(off, off + 13 + len));
        off += 13 + len;
        if ((this.state as State) === 'closed') return;
      }
    } catch (err) {
      this.fail(err instanceof Error ? err : new DtlsError(String(err)));
    }
  }

  /** Sends application data (one record per call). */
  write(data: Uint8Array): void {
    if (this.state !== 'connected') throw new DtlsError('DTLS connection is not open');
    this.sendRaw(this.record(CT_APP, Buffer.from(data)));
  }

  /** Sends close_notify and stops. */
  close(): void {
    if (this.state === 'closed') return;
    if (this.state === 'connected') {
      try { this.sendRaw(this.record(CT_ALERT, Buffer.from([1, 0]))); } catch { /* best effort */ }
    }
    this.shutdown(undefined);
  }

  // ---- records -------------------------------------------------------------------

  private record(type: number, fragment: Buffer): Buffer {
    const epoch = this.writeEpoch;
    const seqNo = this.writeSeq[epoch]++;
    const header = Buffer.alloc(13);
    header[0] = type;
    header.writeUInt16BE(DTLS12, 1);
    header.writeUInt16BE(epoch, 3);
    header.writeUIntBE(seqNo, 5, 6);
    let body = fragment;
    if (epoch > 0) {
      const k = this.keys!;
      const explicit = Buffer.concat([u16(epoch), seq48(seqNo)]);
      const aad = Buffer.concat([explicit, Buffer.from([type]), u16(DTLS12), u16(fragment.length)]);
      const cipher = createCipheriv(this.gcmName(), k.writeKey, Buffer.concat([k.writeIv, explicit]));
      cipher.setAAD(aad);
      body = Buffer.concat([explicit, cipher.update(fragment), cipher.final(), cipher.getAuthTag()]);
    }
    header.writeUInt16BE(body.length, 11);
    return Buffer.concat([header, body]);
  }

  private gcmName(): 'aes-128-gcm' | 'aes-256-gcm' {
    return this.suite!.keyLen === 32 ? 'aes-256-gcm' : 'aes-128-gcm';
  }

  private handleRecord(rec: Buffer): void {
    const type = rec[0];
    const epoch = rec.readUInt16BE(3);
    let fragment = rec.subarray(13);
    if (epoch !== this.readEpoch) {
      // A record from the next epoch that raced ahead of the server's CCS.
      if (epoch === this.readEpoch + 1 && this.pendingEpoch1.length < 16) this.pendingEpoch1.push(Buffer.from(rec));
      else if (epoch < this.readEpoch && type === CT_HANDSHAKE) this.onPeerRetransmission();
      return;
    }
    if (epoch > 0) {
      const opened = this.open(rec, fragment);
      if (!opened) return; // bad tag: drop silently (RFC 6347 §4.1.2.7)
      fragment = opened;
    }
    switch (type) {
      case CT_HANDSHAKE: this.handleHandshakeFragments(fragment); break;
      case CT_CCS:
        if (this.state !== 'finishing') return;
        this.readEpoch = 1;
        for (const r of this.pendingEpoch1.splice(0)) this.handleRecord(r);
        break;
      case CT_ALERT:
        if (fragment.length >= 2) {
          if (fragment[1] === 0) this.shutdown(undefined);
          else if (fragment[0] === 2) this.fail(new DtlsError(`fatal alert ${fragment[1]} from server`, fragment[1]));
        }
        break;
      case CT_APP:
        if (this.state === 'connected') this.emit('data', Buffer.from(fragment));
        break;
    }
  }

  private open(rec: Buffer, fragment: Buffer): Buffer | null {
    if (!this.keys || fragment.length < 8 + 16) return null;
    const explicit = fragment.subarray(0, 8);
    const ct = fragment.subarray(8, fragment.length - 16);
    const tag = fragment.subarray(fragment.length - 16);
    const aad = Buffer.concat([rec.subarray(3, 11), Buffer.from([rec[0]]), u16(DTLS12), u16(ct.length)]);
    try {
      const d = createDecipheriv(this.gcmName(), this.keys.readKey, Buffer.concat([this.keys.readIv, explicit]));
      d.setAAD(aad);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]);
    } catch {
      return null;
    }
  }

  // ---- handshake messages ----------------------------------------------------------

  /** One handshake message, unfragmented, as a record; the message joins the transcript. */
  private handshakeRecord(type: number, body: Buffer, addToTranscript = true): Buffer {
    const msg = Buffer.concat([Buffer.from([type]), u24(body.length), u16(this.sendMsgSeq++), u24(0), u24(body.length), body]);
    if (addToTranscript) this.transcript.push(msg);
    return this.record(CT_HANDSHAKE, msg);
  }

  private handleHandshakeFragments(data: Buffer): void {
    let off = 0;
    while (off + 12 <= data.length) {
      const type = data[off];
      const length = data.readUIntBE(off + 1, 3);
      const msgSeq = data.readUInt16BE(off + 4);
      const fragOff = data.readUIntBE(off + 6, 3);
      const fragLen = data.readUIntBE(off + 9, 3);
      if (off + 12 + fragLen > data.length || fragOff + fragLen > length) throw new DtlsError('bad handshake fragment', 50);
      const frag = data.subarray(off + 12, off + 12 + fragLen);
      off += 12 + fragLen;
      if (msgSeq < this.recvMsgSeq) { this.onPeerRetransmission(); continue; }
      if (msgSeq > this.recvMsgSeq + 8) continue;
      let m = this.fragments.get(msgSeq);
      if (!m) {
        m = { type, length, body: Buffer.alloc(length), filled: new Uint8Array(length), have: 0 };
        this.fragments.set(msgSeq, m);
      }
      if (m.type !== type || m.length !== length) throw new DtlsError('inconsistent handshake fragments', 47);
      for (let i = 0; i < fragLen; i++) {
        if (!m.filled[fragOff + i]) { m.filled[fragOff + i] = 1; m.have++; m.body[fragOff + i] = frag[i]; }
      }
    }
    for (let m = this.fragments.get(this.recvMsgSeq); m && m.have === m.length; m = this.fragments.get(this.recvMsgSeq)) {
      this.fragments.delete(this.recvMsgSeq);
      const seqNo = this.recvMsgSeq++;
      const full = Buffer.concat([Buffer.from([m.type]), u24(m.length), u16(seqNo), u24(0), u24(m.length), m.body]);
      this.handleMessage(m.type, m.body, full);
      if (this.state === 'closed' || this.state === 'connected') return;
    }
  }

  private handleMessage(type: number, body: Buffer, full: Buffer): void {
    if (type === HS_HELLO_VERIFY) {
      if (this.state !== 'hello') return;
      const r = new Reader(body);
      r.u16();
      this.cookie = Buffer.from(r.vec8());
      if (this.cookie.length > 255) throw new DtlsError('cookie too long', 47);
      this.transcript = []; // the cookie-less exchange is not part of the handshake hash
      this.retransmitMs = this.baseRetransmitMs;
      this.sendFlight([this.handshakeRecord(HS_CLIENT_HELLO, this.clientHello())]);
      return;
    }
    if (type === HS_FINISHED) {
      if (this.state !== 'finishing' || this.readEpoch !== 1) throw new DtlsError('unexpected Finished', 10);
      const expected = tlsPrf(this.suite!.hash, this.masterSecret!, 'server finished', this.transcriptHash(), 12);
      if (body.length !== 12 || !expected.equals(body)) throw new DtlsError('server Finished does not verify', 51);
      this.state = 'connected';
      this.clearTimers();
      const s = this.settle;
      this.settle = null;
      s?.resolve();
      return;
    }
    if (this.state === 'hello' && type === HS_SERVER_HELLO) this.state = 'server-flight';
    if (this.state !== 'server-flight') throw new DtlsError(`unexpected handshake message ${type}`, 10);
    this.transcript.push(full);
    switch (type) {
      case HS_SERVER_HELLO: this.onServerHello(body); break;
      case HS_CERTIFICATE: this.onCertificate(body); break;
      case HS_SERVER_KEY_EXCHANGE: this.onServerKeyExchange(body); break;
      case HS_CERTIFICATE_REQUEST: this.certificateRequested = true; break;
      case HS_SERVER_HELLO_DONE: this.onServerHelloDone(); break;
      default: throw new DtlsError(`unexpected handshake message ${type}`, 10);
    }
  }

  private clientHello(): Buffer {
    const exts = Buffer.concat([
      ext(EXT_SUPPORTED_GROUPS, vec16(Buffer.concat([u16(GROUP_X25519), u16(GROUP_P256)]))),
      ext(EXT_EC_POINT_FORMATS, vec8(Buffer.from([0]))),
      ext(EXT_SIGNATURE_ALGORITHMS, vec16(Buffer.concat(SIGNATURE_ALGORITHMS.map(u16)))),
      ext(EXT_EXTENDED_MASTER_SECRET, Buffer.alloc(0)),
      ext(EXT_RENEGOTIATION_INFO, Buffer.from([0]))
    ]);
    return Buffer.concat([
      u16(DTLS12), this.clientRandom, vec8(Buffer.alloc(0)), vec8(this.cookie),
      vec16(Buffer.concat(SUITES.map((s) => u16(s.id)))), vec8(Buffer.from([0])), vec16(exts)
    ]);
  }

  private onServerHello(body: Buffer): void {
    const r = new Reader(body);
    if (r.u16() !== DTLS12) throw new DtlsError('server did not pick DTLS 1.2', 70);
    this.serverRandom = Buffer.from(r.bytes(32));
    r.vec8(); // session id
    const id = r.u16();
    this.suite = SUITES.find((s) => s.id === id) || null;
    if (!this.suite) throw new DtlsError(`server picked unsupported cipher suite 0x${id.toString(16)}`, 47);
    if (r.u8() !== 0) throw new DtlsError('server picked compression', 47);
    if (r.left >= 2) {
      const er = new Reader(r.vec16());
      while (er.left >= 4) {
        const t = er.u16();
        er.vec16();
        if (t === EXT_EXTENDED_MASTER_SECRET) this.extendedMasterSecret = true;
      }
    }
  }

  private onCertificate(body: Buffer): void {
    const r = new Reader(body);
    const list = new Reader(r.vec24());
    if (!list.left) throw new DtlsError('server sent no certificate', 42);
    this.serverPublicKey = new X509Certificate(Buffer.from(list.vec24())).publicKey;
  }

  private onServerKeyExchange(body: Buffer): void {
    const r = new Reader(body);
    if (r.u8() !== 3) throw new DtlsError('ServerKeyExchange is not a named curve', 47);
    const group = r.u16();
    if (group !== GROUP_X25519 && group !== GROUP_P256) throw new DtlsError(`server picked unsupported group 0x${group.toString(16)}`, 47);
    const key = Buffer.from(r.vec8());
    const params = body.subarray(0, r.off);
    const sigAlg = r.u16();
    const sig = r.vec16();
    if (!this.serverPublicKey) throw new DtlsError('ServerKeyExchange before Certificate', 10);
    const signed = Buffer.concat([this.clientRandom, this.serverRandom!, params]);
    if (!verifySignature(sigAlg, signed, this.serverPublicKey, sig)) throw new DtlsError('ServerKeyExchange signature does not verify', 51);
    this.serverEcdhe = { group, key };
  }

  private onServerHelloDone(): void {
    if (!this.suite || !this.serverEcdhe) throw new DtlsError('incomplete server flight', 10);
    const { publicKey, secret } = ecdhe(this.serverEcdhe.group, this.serverEcdhe.key);
    const hash = this.suite.hash;
    const records: Buffer[] = [];
    if (this.certificateRequested) records.push(this.handshakeRecord(HS_CERTIFICATE, vec24(vec24(this.cert.der))));
    records.push(this.handshakeRecord(HS_CLIENT_KEY_EXCHANGE, vec8(publicKey)));
    this.masterSecret = this.extendedMasterSecret
      ? tlsPrf(hash, secret, 'extended master secret', this.transcriptHash(), 48)
      : tlsPrf(hash, secret, 'master secret', Buffer.concat([this.clientRandom, this.serverRandom!]), 48);
    if (this.certificateRequested) {
      const sig = sign('sha256', Buffer.concat(this.transcript), this.cert.privateKey);
      records.push(this.handshakeRecord(HS_CERTIFICATE_VERIFY, Buffer.concat([u16(SIG_ECDSA_SHA256), vec16(sig)])));
    }
    const kl = this.suite.keyLen;
    const block = tlsPrf(hash, this.masterSecret, 'key expansion', Buffer.concat([this.serverRandom!, this.clientRandom]), 2 * kl + 8);
    this.keys = {
      writeKey: block.subarray(0, kl), readKey: block.subarray(kl, 2 * kl),
      writeIv: block.subarray(2 * kl, 2 * kl + 4), readIv: block.subarray(2 * kl + 4, 2 * kl + 8)
    };
    records.push(this.record(CT_CCS, Buffer.from([1])));
    this.writeEpoch = 1;
    const verifyData = tlsPrf(hash, this.masterSecret, 'client finished', this.transcriptHash(), 12);
    records.push(this.handshakeRecord(HS_FINISHED, verifyData));
    this.state = 'finishing';
    this.retransmitMs = this.baseRetransmitMs;
    this.sendFlight(records);
  }

  private transcriptHash(): Buffer {
    return createHash(this.suite!.hash).update(Buffer.concat(this.transcript)).digest();
  }

  // ---- flights and timers --------------------------------------------------------

  private sendFlight(records: Buffer[]): void {
    this.lastFlight = records;
    this.transmitFlight();
  }

  /**
   * (Re)sends the last flight. Records keep their original sequence numbers on
   * a retransmission; the server tolerates that for handshake records, and an
   * encrypted Finished is not replayable anyway.
   */
  private transmitFlight(): void {
    let datagram: Buffer[] = [];
    let size = 0;
    for (const r of this.lastFlight) {
      if (size + r.length > this.mtu && datagram.length) { this.sendRaw(Buffer.concat(datagram)); datagram = []; size = 0; }
      datagram.push(r);
      size += r.length;
    }
    if (datagram.length) this.sendRaw(Buffer.concat(datagram));
    this.lastFlightSentAt = Date.now();
    if (this.retransmitTimer) clearTimeout(this.retransmitTimer);
    if (this.state === 'connected') return;
    this.retransmitTimer = setTimeout(() => {
      this.retransmitMs = Math.min(this.retransmitMs * 2, 60_000);
      this.transmitFlight();
    }, this.retransmitMs);
  }

  /** The server resent an earlier flight: it lost ours, so resend it (at most every 250 ms). */
  private onPeerRetransmission(): void {
    if (!this.lastFlight.length || Date.now() - this.lastFlightSentAt < 250) return;
    if (this.state === 'finishing' || this.state === 'connected') this.transmitFlight();
  }

  private clearTimers(): void {
    if (this.retransmitTimer) clearTimeout(this.retransmitTimer);
    if (this.deadline) clearTimeout(this.deadline);
    this.retransmitTimer = this.deadline = null;
  }

  private fail(err: Error): void {
    if (this.state === 'closed') return;
    if (this.state !== 'connected' && this.state !== 'idle' && err instanceof DtlsError && err.alert != null) {
      try { this.sendRaw(this.record(CT_ALERT, Buffer.from([2, err.alert]))); } catch { /* best effort */ }
    }
    this.shutdown(err);
  }

  private shutdown(err: Error | undefined): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.clearTimers();
    const s = this.settle;
    this.settle = null;
    if (s) s.reject(err || new DtlsError('connection closed during handshake'));
    this.emit('close', err);
  }
}

function ecdhe(group: number, serverKey: Buffer): { publicKey: Buffer; secret: Buffer } {
  if (group === GROUP_X25519) {
    if (serverKey.length !== 32) throw new DtlsError('bad X25519 key', 47);
    const { privateKey, publicKey } = generateKeyPairSync('x25519');
    const peer = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, serverKey]), format: 'der', type: 'spki' });
    const raw = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(X25519_SPKI_PREFIX.length);
    return { publicKey: Buffer.from(raw), secret: diffieHellman({ privateKey, publicKey: peer }) };
  }
  const ecdh = createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  try {
    return { publicKey, secret: ecdh.computeSecret(serverKey) };
  } catch {
    throw new DtlsError('bad P-256 key', 47);
  }
}

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function verifySignature(alg: number, data: Buffer, key: KeyObject, sig: Buffer): boolean {
  const hash = alg >> 8 === 5 || alg === 0x0805 ? 'sha384' : 'sha256';
  try {
    switch (alg) {
      case 0x0403: case 0x0503:
        return key.asymmetricKeyType === 'ec' && verify(hash, data, key, sig);
      case 0x0401: case 0x0501:
        return key.asymmetricKeyType === 'rsa' && verify(hash, data, key, sig);
      case 0x0804: case 0x0805:
        return key.asymmetricKeyType === 'rsa' && verify(hash, data, {
          key, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: hash === 'sha256' ? 32 : 48
        }, sig);
      default:
        return false;
    }
  } catch {
    return false;
  }
}
