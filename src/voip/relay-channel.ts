/**
 * The relay media channel: UDP → DTLS → SCTP → the pre-negotiated WebRTC data
 * channel (id 0, unordered, no retransmissions) that WhatsApp's relays carry
 * STUN, RTP and RTCP on, one packet per message.
 *
 * Ported from meowcaller (MIT, Rajeh Taher), relay/relay.go, on our own DTLS
 * and SCTP instead of pion.
 */
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { DtlsClient } from './dtls';
import { PPID, SctpAssociation } from './sctp';
import type { SelfSignedCertificate } from './cert';

/** The data channel label WA Web gives the pre-negotiated channel. */
export const DATA_CHANNEL_LABEL = 'pre-negotiated';
export const DATA_CHANNEL_ID = 0;

export interface RelayChannelOptions {
  host: string;
  port: number;
  /** DTLS + SCTP setup budget, ms (default 12000) */
  timeoutMs?: number;
  certificate?: SelfSignedCertificate;
  /** bring your own UDP socket (already bound); it is closed with the channel */
  socket?: dgram.Socket;
}

export class RelayChannelError extends Error {
  constructor(readonly op: 'connect' | 'send', message: string, override readonly cause?: unknown) {
    super(`relay ${op}: ${message}`);
    this.name = 'RelayChannelError';
  }
}

/** Events: `packet` (Buffer: one STUN / RTP / RTCP packet), `close` (Error | undefined). */
export class RelayMediaChannel extends EventEmitter {
  private closed = false;

  private constructor(
    private readonly socket: dgram.Socket,
    private readonly dtls: DtlsClient,
    private readonly sctp: SctpAssociation,
    readonly remote: { host: string; port: number }
  ) {
    super();
  }

  /** Connects the whole stack to one relay endpoint. */
  static async connect(opts: RelayChannelOptions): Promise<RelayMediaChannel> {
    const timeoutMs = opts.timeoutMs ?? 12_000;
    const started = Date.now();
    const socket = opts.socket || dgram.createSocket('udp4');
    const remote = { host: opts.host, port: opts.port };
    const sendUdp = (d: Buffer) => socket.send(d, opts.port, opts.host);
    const dtls = new DtlsClient({ send: sendUdp, certificate: opts.certificate, timeoutMs });
    let sctp: SctpAssociation | null = null;
    const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      if (rinfo.port === opts.port && rinfo.address === opts.host) dtls.handleDatagram(msg);
    };
    socket.on('message', onMessage);
    dtls.on('data', (d: Buffer) => sctp?.handlePacket(d));
    const socketError = new Promise<never>((_, reject) => socket.once('error', (e) => reject(e)));
    socketError.catch(() => {});
    try {
      if (!opts.socket) await new Promise<void>((resolve) => socket.bind(0, () => resolve()));
      await Promise.race([dtls.connect(), socketError]);
      sctp = new SctpAssociation({
        send: (p) => { if (dtls.connected) dtls.write(p); },
        role: 'client',
        timeoutMs: Math.max(1000, timeoutMs - (Date.now() - started))
      });
      await Promise.race([sctp.connect(), socketError]);
    } catch (err) {
      sctp?.close();
      dtls.close();
      try { socket.close(); } catch { /* already closed */ }
      throw new RelayChannelError('connect', err instanceof Error ? err.message : String(err), err);
    }
    const ch = new RelayMediaChannel(socket, dtls, sctp, remote);
    sctp.on('message', (stream: number, ppid: number, data: Buffer) => {
      if (stream === DATA_CHANNEL_ID && (ppid === PPID.BINARY || ppid === PPID.BINARY_EMPTY)) ch.emit('packet', data);
    });
    const lost = (err?: Error) => ch.teardown(err);
    sctp.on('close', lost);
    dtls.on('close', lost);
    socket.on('error', (e) => ch.teardown(e));
    return ch;
  }

  get isOpen(): boolean { return !this.closed; }

  /** Sends one packet as a binary data channel message. */
  send(packet: Uint8Array): void {
    if (this.closed) throw new RelayChannelError('send', 'channel is closed');
    try {
      this.sctp.sendMessage(DATA_CHANNEL_ID, PPID.BINARY, packet);
    } catch (err) {
      throw new RelayChannelError('send', err instanceof Error ? err.message : String(err), err);
    }
  }

  close(): void { this.teardown(undefined); }

  private teardown(err: Error | undefined): void {
    if (this.closed) return;
    this.closed = true;
    this.sctp.close();
    this.dtls.close();
    try { this.socket.close(); } catch { /* already closed */ }
    this.emit('close', err);
  }
}
