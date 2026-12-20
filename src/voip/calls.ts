/**
 * 1:1 voice calls: the signaling state machine on top of a small adapter to
 * the connection (send / receive stanzas, Signal-encrypt the call key, device
 * lists), with the media session started once the relay and the key are known.
 *
 *   outgoing: calling → ringing (peer preaccepted) → connecting (accepted) → active (audio flowing) → ended
 *   incoming: ringing → connecting (answered) → active → ended
 *
 * Ported from meowcaller (MIT, Rajeh Taher), engine.go.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { AudioCodec } from './codec';
import { CallMedia, type AudioFrameInfo, type CallMediaOptions, type CallMediaStats, type MediaChannelLike } from './media-session';
import {
  buildAccept, buildMute, buildOffer, buildPreaccept, buildReject, buildRelayLatency, buildTerminate, decodeLatency, findNode,
  newCallId, nodeBytes, nodeChildren, parseOffer, parseRelay, type CallNode, type OfferDeviceKey, type RelayData, type RelayEndpoint
} from './signaling';

/** What the call layer needs from a live connection. */
export interface CallAdapter {
  /** this device's LID (e.g. 1234:5@lid), null before login */
  selfLid(): string | null;
  /** phone number or JID → the user's LID (1234@lid) */
  resolveLid(jid: string): Promise<string>;
  /** the user's device JIDs (LIDs) */
  devices(userLid: string): Promise<string[]>;
  /** Signal-encrypts Message{call{callKey}} to one device (sessions are set up as needed) */
  encryptCallKey(deviceJid: string, callKey: Uint8Array): Promise<{ type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }>;
  /** decrypts an offer's <enc> from a device and returns the call key */
  decryptCallKey(fromJid: string, type: 'pkmsg' | 'msg', ciphertext: Uint8Array): Promise<Uint8Array>;
  /** our signed device identity, sent along with pkmsg keys */
  deviceIdentity(): Uint8Array | null;
  /** the peer's privacy token, when we hold one */
  privacyToken?(userLid: string): Promise<Uint8Array | null>;
  /** a fresh stanza id */
  messageId(): string;
  sendNode(node: CallNode): Promise<void>;
  /** delivers every <call> stanza and <ack class="call"> from the server; returns an unsubscribe */
  onCallNode(fn: (node: CallNode) => void): () => void;
}

export type VoiceCallState = 'calling' | 'ringing' | 'connecting' | 'active' | 'ended';

export interface CallControllerOptions {
  /** a fresh codec per call */
  codec: () => AudioCodec | Promise<AudioCodec>;
  /** audio rates to advertise (default: 8 and 16 kHz when calling, 16 kHz when answering, both for MLow; ['8000'] asks for plain Opus) */
  audioRates?: string[];
  /** stop ringing an unanswered outgoing call after this long (default 60 s) */
  ringTimeoutMs?: number;
  /** relay channel factory (tests, proxies) */
  connect?: (endpoint: RelayEndpoint) => Promise<MediaChannelLike>;
  /** starts the media session (tests) */
  startMedia?: (opts: CallMediaOptions) => Promise<CallMedia>;
  /**
   * Whether to take an incoming 1:1 audio offer (decrypt it, preaccept, emit
   * `incoming`). Default: always. Offers it declines are left alone.
   */
  acceptIncoming?: (offer: { callId: string; from: string; creator: string }) => boolean | Promise<boolean>;
}

export class CallError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'CallError';
  }
}

/**
 * Events: `state` (VoiceCallState), `audio` (Int16Array 16 kHz mono, AudioFrameInfo),
 * `peer-muted` (boolean), `warn` ({ code, ... }), `ended` (reason: string).
 */
export class VoiceCall extends EventEmitter {
  state: VoiceCallState;
  endReason: string | null = null;
  /** codec warning: the peer's settings ask for MLow but this side only advertises 8 kHz Opus */
  peerWantsMlow = false;
  /** @internal */ callKey: Uint8Array | null = null;
  /** @internal */ relay: RelayData | null = null;
  /** @internal */ to: string;
  /** @internal */ creator: string;
  /** @internal */ keyPeer: string;
  /** @internal */ media: CallMedia | null = null;
  /** @internal */ codec: AudioCodec | null = null;
  /** @internal */ mediaStarting = false;
  /** @internal */ accepted = false;
  /** @internal authenticated audio from the peer has arrived */ flowing = false;
  /** @internal the callee's devices that are ringing */ rungDevices: string[] = [];
  /** @internal */ preaccepted = false;
  /** @internal our microphone state was announced */ muteAnnounced = false;
  /** @internal */ ringTimer: NodeJS.Timeout | null = null;
  private mutedState = false;

  constructor(
    private readonly ctl: CallController,
    readonly id: string,
    readonly direction: 'outgoing' | 'incoming',
    /** the other side (user LID, or device JID for an incoming call) */
    readonly peer: string,
    init: { to: string; creator: string; state: VoiceCallState }
  ) {
    super();
    this.to = init.to;
    this.creator = init.creator;
    this.keyPeer = peer;
    this.state = init.state;
  }

  get muted(): boolean { return this.mutedState; }

  /** Answers an incoming call. */
  answer(): Promise<void> { return this.ctl.answer(this); }
  /** Declines an incoming call. */
  reject(): Promise<void> { return this.ctl.reject(this); }
  /** Ends the call (or stops ringing). */
  hangup(): Promise<void> { return this.ctl.hangup(this); }

  /**
   * Sends PCM (16 kHz mono, any length; cut into 60 ms frames). Silence is sent
   * when nothing is queued. Wait for `active`: nobody hears what is sent while it rings.
   */
  sendAudio(pcm: Int16Array): void { this.media?.pushAudio(pcm); }

  /** Mutes or unmutes: silence goes out, and the peer is told. */
  async mute(muted = true): Promise<void> {
    this.mutedState = muted;
    if (this.media) this.media.muted = muted;
    // Before the callee is ready, the state goes out with the first announcement.
    const early = this.direction === 'outgoing' && !this.muteAnnounced && !this.accepted;
    if (this.state !== 'ended' && !early) await this.ctl.sendMute(this, muted);
  }

  stats(): CallMediaStats | null { return this.media ? this.media.stats() : null; }

  /** @internal */
  setState(s: VoiceCallState): void {
    if (this.state === s || this.state === 'ended') return;
    this.state = s;
    this.emit('state', s);
  }
}

export class CallController extends EventEmitter {
  private readonly calls = new Map<string, VoiceCall>();
  private readonly unsubscribe: () => void;
  private readonly answerRates: string[];

  constructor(private readonly adapter: CallAdapter, private readonly opts: CallControllerOptions) {
    super();
    this.answerRates = opts.audioRates || ['16000'];
    this.unsubscribe = adapter.onCallNode((node) => {
      try {
        this.onNode(node);
      } catch (err) {
        this.emit('warn', { code: 'CALL_NODE_FAILED', error: err });
      }
    });
  }

  /** Calls in progress. */
  active(): VoiceCall[] { return [...this.calls.values()]; }

  get(callId: string): VoiceCall | undefined { return this.calls.get(callId); }

  /** Stops listening and ends every call (without telling peers). */
  dispose(): void {
    this.unsubscribe();
    for (const c of [...this.calls.values()]) this.finish(c, 'disposed');
  }

  // ---- outgoing ------------------------------------------------------------------

  /** Rings a user: phone number or JID. Resolves once the offer is on the wire. */
  async place(target: string): Promise<VoiceCall> {
    const self = this.adapter.selfLid();
    if (!self) throw new CallError('NO_SELF_LID', 'this session has no LID yet (log in first)');
    const codec = await this.opts.codec(); // fail before ringing anyone if there is no codec
    const peer = await this.adapter.resolveLid(target);
    const devices = await this.adapter.devices(peer);
    if (!devices.length) throw new CallError('NO_DEVICES', `${peer} has no devices (not on WhatsApp?)`);
    const callKey = randomBytes(32);
    const deviceKeys: OfferDeviceKey[] = [];
    let failure: unknown;
    for (const jid of devices) {
      try {
        const { type, ciphertext } = await this.adapter.encryptCallKey(jid, callKey);
        deviceKeys.push({ jid, type, ciphertext });
      } catch (err) { // one stale device must not stop the others from ringing
        failure = err;
        this.emit('warn', { code: 'CALL_KEY_FAILED', device: jid, error: err });
      }
    }
    if (!deviceKeys.length) throw failure;
    const needIdentity = deviceKeys.some((k) => k.type === 'pkmsg');
    const callId = newCallId();
    const offer = buildOffer({
      callId, to: peer, creator: self, deviceKeys,
      privacyToken: this.adapter.privacyToken ? await this.adapter.privacyToken(peer) : null,
      deviceIdentity: needIdentity ? this.adapter.deviceIdentity() : null,
      audioRates: this.opts.audioRates
    });
    offer.attrs.id = this.adapter.messageId();
    const call = new VoiceCall(this, callId, 'outgoing', peer, { to: peer, creator: self, state: 'calling' });
    call.callKey = callKey;
    call.codec = codec;
    call.rungDevices = deviceKeys.map((k) => k.jid);
    this.calls.set(callId, call);
    call.ringTimer = setTimeout(() => { if (!call.accepted) this.hangup(call, 'timeout').catch(() => {}); }, this.opts.ringTimeoutMs ?? 60_000);
    try {
      await this.adapter.sendNode(offer);
    } catch (err) {
      this.finish(call, 'offer_failed');
      throw err;
    }
    return call;
  }

  // ---- actions -------------------------------------------------------------------

  async answer(call: VoiceCall): Promise<void> {
    if (call.direction !== 'incoming') throw new CallError('NOT_INCOMING', 'only incoming calls can be answered');
    if (call.state !== 'ringing') throw new CallError('BAD_STATE', `cannot answer a call that is ${call.state}`);
    if (!call.codec) call.codec = await this.opts.codec();
    const accept = buildAccept({
      callId: call.id, to: call.to, creator: call.creator, audioRates: this.answerRates,
      metadata: { peer_abtest_bucket_id_list: '125208,94276' }
    });
    accept.attrs.id = this.adapter.messageId();
    await this.adapter.sendNode(accept);
    call.accepted = true;
    call.setState('connecting');
    this.maybeStartMedia(call);
  }

  async reject(call: VoiceCall): Promise<void> {
    if (call.state === 'ended') return;
    const node = buildReject(call.id, call.to, call.creator);
    node.attrs.id = this.adapter.messageId();
    this.finish(call, 'rejected');
    await this.adapter.sendNode(node);
  }

  async hangup(call: VoiceCall, reason?: string): Promise<void> {
    if (call.state === 'ended') return;
    const node = buildTerminate({ callId: call.id, to: call.to, creator: call.creator, reason });
    node.attrs.id = this.adapter.messageId();
    this.finish(call, reason || 'hangup');
    await this.adapter.sendNode(node);
  }

  /** @internal */
  async sendMute(call: VoiceCall, muted: boolean): Promise<void> {
    call.muteAnnounced = true;
    const node = buildMute(call.id, call.to, call.creator, muted);
    node.attrs.id = this.adapter.messageId();
    await this.adapter.sendNode(node);
  }

  // ---- inbound stanzas -----------------------------------------------------------

  private onNode(node: CallNode): void {
    if (node.tag === 'ack') { this.onAck(node); return; }
    if (node.tag !== 'call') return;
    const from = node.attrs.from || '';
    for (const child of nodeChildren(node)) {
      const callId = child.attrs['call-id'] || '';
      if (child.tag === 'offer') { this.onOffer(node, child, from).catch((err) => this.emit('warn', { code: 'OFFER_FAILED', callId, error: err })); continue; }
      const call = this.calls.get(callId);
      if (!call) continue;
      switch (child.tag) {
        case 'preaccept':
          if (call.direction !== 'outgoing') break;
          if (call.state === 'calling') call.setState('ringing');
          call.preaccepted = true;
          this.announceMute(call);
          break;
        case 'accept':
          if (call.direction === 'outgoing') this.onAccept(call, child, from);
          break;
        case 'relaylatency':
          if (call.direction === 'incoming') this.onRelayLatency(call, child, from);
          break;
        case 'reject':
          this.onReject(call, child, from);
          break;
        case 'terminate':
          this.finish(call, child.attrs.reason || 'terminated');
          break;
        case 'mute_v2':
          call.emit('peer-muted', child.attrs['mute-state'] === '1');
          break;
        default:
          break; // transport, heartbeat, video…: nothing to do for an audio call
      }
    }
  }

  private async onOffer(stanza: CallNode, offerNode: CallNode, from: string): Promise<void> {
    const offer = parseOffer(offerNode);
    // Replays from while offline, "already ended" notices, groups and video are left to the plain `call` event.
    if (stanza.attrs.offline != null || offer.ended || offer.isGroup || offer.isVideo || !offer.callId) return;
    if (this.calls.has(offer.callId) || !offer.enc || !offer.relay) return;
    const creator0 = offer.creator || from;
    if (this.opts.acceptIncoming && !(await this.opts.acceptIncoming({ callId: offer.callId, from, creator: creator0 }))) return;
    if (this.calls.has(offer.callId)) return;
    const callKey = await this.adapter.decryptCallKey(from, offer.enc.type, offer.enc.ciphertext);
    const creator = offer.creator || from;
    const call = new VoiceCall(this, offer.callId, 'incoming', creator, { to: from, creator, state: 'ringing' });
    call.callKey = callKey;
    call.relay = offer.relay;
    if (offer.relay.peerJid) call.keyPeer = offer.relay.peerJid;
    call.peerWantsMlow = !!(offer.voipSettings && offer.voipSettings.present && offer.voipSettings.useMlow && !this.answerRates.includes('16000'));
    this.calls.set(call.id, call);
    const pre = buildPreaccept(call.id, from, creator, this.adapter.messageId(), this.answerRates);
    this.adapter.sendNode(pre).catch((err) => call.emit('warn', { code: 'PREACCEPT_FAILED', error: err }));
    this.emit('incoming', call);
  }

  private onAck(ack: CallNode): void {
    if (ack.attrs.class !== 'call') return;
    if (ack.attrs.error) {
      const callId = findNode(ack, 'error')?.attrs['call-id'] || '';
      const call = this.calls.get(callId);
      if (call && (!ack.attrs.type || ack.attrs.type === 'offer')) this.finish(call, `server:${ack.attrs.error}`);
      return;
    }
    const relayNode = findNode(ack, 'relay');
    if (!relayNode) return;
    const call = this.calls.get(relayNode.attrs['call-id'] || '');
    if (!call || call.direction !== 'outgoing') return;
    call.relay = parseRelay(relayNode);
    if (call.relay.peerJid && call.relay.peerJid !== call.keyPeer) {
      call.keyPeer = call.relay.peerJid;
      call.media?.rekeyPeer(call.keyPeer);
    }
    this.maybeStartMedia(call);
  }

  /**
   * A reject speaks for the device that sent it: `busy` or `enc` leaves the
   * callee's other devices ringing, and on an incoming call it is another device
   * of this account declining for itself (the caller's terminate ends the call).
   */
  private onReject(call: VoiceCall, reject: CallNode, from: string): void {
    if (call.direction === 'incoming' || ['busy', 'enc'].includes(reject.attrs.reason)) return;
    this.dismissOthers(call, from, 'rejected_elsewhere');
    this.finish(call, 'rejected');
  }

  /** Tells the callee's other devices to stop ringing: WhatsApp leaves that to the caller. */
  private dismissOthers(call: VoiceCall, answerer: string, reason: string): void {
    const devices = call.rungDevices;
    call.rungDevices = [];
    // Answered under an address we did not ring: we cannot tell which device it was.
    if (reason === 'accepted_elsewhere' && !devices.some((d) => samePerson(d, answerer))) return;
    for (const to of devices) {
      if (samePerson(to, answerer) && deviceOf(to) === deviceOf(answerer)) continue;
      const node = buildTerminate({ callId: call.id, to, creator: call.creator, reason });
      node.attrs.id = this.adapter.messageId();
      this.adapter.sendNode(node).catch((err) => call.emit('warn', { code: 'DISMISS_FAILED', device: to, error: err }));
    }
  }

  /** The caller's first mute state, once the callee knows the call and our audio is going out. */
  private announceMute(call: VoiceCall): void {
    if (call.direction !== 'outgoing' || call.muteAnnounced || !call.preaccepted || !call.media || call.state === 'ended') return;
    this.sendMute(call, call.muted).catch((err) => call.emit('warn', { code: 'MUTE_FAILED', error: err }));
  }

  private onAccept(call: VoiceCall, accept: CallNode, from: string): void {
    if (call.accepted) return; // the first device to answer has the call
    if (from) {
      call.to = from;
      if (from !== call.keyPeer && !(samePerson(from, call.keyPeer) && /:\d+@/.test(call.keyPeer) && !/:\d+@/.test(from))) {
        call.keyPeer = from;
        call.media?.rekeyPeer(from);
      }
    }
    const vs = findNode(accept, 'voip_settings');
    if (vs) {
      const text = nodeBytes(vs)?.toString('utf8') || '';
      call.peerWantsMlow = /"use_mlow_codec_v1"\s*:\s*"true"/.test(text) && !this.answerRates.includes('16000');
    }
    call.accepted = true;
    if (call.ringTimer) clearTimeout(call.ringTimer);
    call.setState('connecting');
    if (call.flowing) call.setState('active'); // the peer's audio can beat its accept
    this.dismissOthers(call, from, 'accepted_elsewhere');
    this.maybeStartMedia(call);
  }

  private onRelayLatency(call: VoiceCall, rl: CallNode, from: string): void {
    for (const te of nodeChildren(rl)) {
      if (te.tag !== 'te') continue;
      const node = buildRelayLatency({
        callId: call.id, to: from, creator: call.creator, latencyMs: decodeLatency(te.attrs.latency || ''),
        relayName: te.attrs.relay_name || '', address: nodeBytes(te) || Buffer.alloc(0)
      });
      node.attrs.id = this.adapter.messageId();
      this.adapter.sendNode(node).catch((err) => call.emit('warn', { code: 'RELAYLATENCY_FAILED', error: err }));
    }
  }

  // ---- media ---------------------------------------------------------------------

  /** Outgoing: as soon as the relay arrives (the relay needs our stream before the peer answers). Incoming: once answered. */
  private maybeStartMedia(call: VoiceCall): void {
    if (call.media || call.mediaStarting || call.state === 'ended' || !call.relay || !call.callKey) return;
    if (call.direction === 'incoming' && !call.accepted) return;
    call.mediaStarting = true;
    if (call.peerWantsMlow) call.emit('warn', { code: 'CODEC_MISMATCH', message: 'the peer asked for MLow audio, but audioRates only advertises 8 kHz Opus' });
    (async () => {
      const codec = call.codec || (await this.opts.codec());
      call.codec = null; // owned by the media session from here on
      const start = this.opts.startMedia || CallMedia.start;
      const media = await start({
        callId: call.id, callKey: call.callKey!, selfJid: this.selfFor(call),
        peerJid: call.keyPeer, relay: call.relay!, inbound: call.direction === 'incoming', codec, connect: this.opts.connect
      });
      if ((call.state as VoiceCallState) === 'ended') { media.close(); return; }
      call.media = media;
      media.muted = call.muted;
      media.on('audio', (pcm: Int16Array, info: AudioFrameInfo) => call.emit('audio', pcm, info));
      media.on('flowing', () => { call.flowing = true; if (call.accepted) call.setState('active'); });
      media.on('warn', (w: unknown) => call.emit('warn', w));
      media.on('close', (err?: Error) => {
        if (call.state === 'ended') return;
        call.emit('warn', { code: 'MEDIA_LOST', error: err });
        this.hangup(call, 'media_lost').catch(() => {});
      });
      this.announceMute(call);
    })().catch((err) => {
      call.mediaStarting = false;
      call.emit('warn', { code: 'MEDIA_FAILED', error: err });
      this.hangup(call, 'media_failed').catch(() => {});
    });
  }

  /** Our own participant id for this call. */
  private selfFor(call: VoiceCall): string {
    return call.direction === 'outgoing' ? call.creator : this.adapter.selfLid() || '';
  }

  private finish(call: VoiceCall, reason: string): void {
    if (call.state === 'ended') return;
    if (call.ringTimer) clearTimeout(call.ringTimer);
    call.endReason = reason;
    call.setState('ended');
    call.media?.close();
    if (call.codec) { try { call.codec.close?.(); } catch { /* ignore */ } call.codec = null; }
    this.calls.delete(call.id);
    call.emit('ended', reason);
  }
}

const userOf = (jid: string) => jid.split('@')[0].split(':')[0];
const deviceOf = (jid: string) => jid.split('@')[0].split(':')[1] || '0';
const samePerson = (a: string, b: string) => userOf(a) === userOf(b) && a.split('@')[1] === b.split('@')[1];
