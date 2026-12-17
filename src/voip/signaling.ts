/**
 * Call signaling stanzas (audio, 1:1): builders for what this side sends and
 * parsers for what the server and the peer send.
 *
 * The child order inside <offer> is load-bearing: the server answers 439 when
 * it is wrong. Builders leave the outer `<call id>` to the caller (it must be
 * a fresh message id).
 *
 * Ported from meowcaller (MIT, Rajeh Taher), signaling/stanza.go,
 * signaling/voipsettings.go and the relay parsing in engine.go.
 */
import { randomBytes } from 'node:crypto';

/** Same shape as the engine's BinaryNode. */
export interface CallNode {
  tag: string;
  attrs: Record<string, string>;
  content?: CallNode[] | string | Uint8Array;
}

/** <capability ver=1> of <offer> / <accept>. */
export const CAPABILITY_OFFER = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe0, 0xbb, 0x13]);
/** <capability ver=1> of <preaccept>. */
export const CAPABILITY_PREACCEPT = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe0, 0xbb, 0x07]);

/** A call id the way WhatsApp makes them: 16 random bytes, uppercase hex. */
export function newCallId(): string { return randomBytes(16).toString('hex').toUpperCase(); }

/** Relay latency on the wire: 0x2000000 + rtt ms. */
export function encodeLatency(rttMs: number): string { return String(0x02000000 + (rttMs >>> 0)); }

export function decodeLatency(encoded: string): number {
  const v = Number(encoded);
  return Number.isFinite(v) && v >= 0x02000000 ? v - 0x02000000 : 0;
}

const audio = (rate: string): CallNode => ({ tag: 'audio', attrs: { enc: 'opus', rate } });
const action = (tag: string, callId: string, creator: string, content?: CallNode[], extra: Record<string, string> = {}): CallNode => ({
  tag, attrs: { 'call-id': callId, 'call-creator': creator, ...extra }, ...(content && content.length ? { content } : {})
});
const wrap = (to: string, act: CallNode, id?: string): CallNode => ({ tag: 'call', attrs: id ? { to, id } : { to }, content: [act] });
const destination = (devices: string[]): CallNode => ({ tag: 'destination', attrs: {}, content: devices.map((jid) => ({ tag: 'to', attrs: { jid } })) });

/** The call key encrypted to one of the peer's devices. */
export interface OfferDeviceKey {
  jid: string;
  ciphertext: Uint8Array;
  /** 'pkmsg' (new Signal session) or 'msg' */
  type: 'pkmsg' | 'msg';
}

export interface OfferParams {
  callId: string;
  /** the peer (LID) */
  to: string;
  /** this account (LID) */
  creator: string;
  deviceKeys: OfferDeviceKey[];
  /** the peer's privacy token, when known (required for contacts with privacy on) */
  privacyToken?: Uint8Array | null;
  capability?: Uint8Array | null;
  /** our signed device identity; required when any key is a pkmsg */
  deviceIdentity?: Uint8Array | null;
  /** offered audio rates (default ['8000', '16000']); ['8000'] alone steers the peer onto RFC Opus */
  audioRates?: string[];
}

/** <offer>: privacy → audio 8k → audio 16k → net → capability → enc|destination → encopt → device-identity. */
export function buildOffer(p: OfferParams): CallNode {
  const enc = (k: OfferDeviceKey): CallNode => ({ tag: 'enc', attrs: { v: '2', type: k.type, count: '0' }, content: k.ciphertext });
  const children: CallNode[] = [];
  if (p.privacyToken) children.push({ tag: 'privacy', attrs: {}, content: p.privacyToken });
  children.push(...(p.audioRates || ['8000', '16000']).map(audio), { tag: 'net', attrs: { medium: '3' } });
  const capability = p.capability === undefined ? CAPABILITY_OFFER : p.capability;
  if (capability) children.push({ tag: 'capability', attrs: { ver: '1' }, content: capability });
  if (p.deviceKeys.length > 1) {
    children.push({ tag: 'destination', attrs: {}, content: p.deviceKeys.map((k) => ({ tag: 'to', attrs: { jid: k.jid }, content: [enc(k)] })) });
  } else if (p.deviceKeys.length === 1) {
    children.push(enc(p.deviceKeys[0]));
  }
  children.push({ tag: 'encopt', attrs: { keygen: '2' } });
  if (p.deviceIdentity) children.push({ tag: 'device-identity', attrs: {}, content: p.deviceIdentity });
  return wrap(p.to, action('offer', p.callId, p.creator, children));
}

export interface AcceptParams {
  callId: string;
  /** who sent the offer (device JID) */
  to: string;
  creator: string;
  /** default ['16000'] (MLow); ['8000'] steers the peer onto RFC Opus */
  audioRates?: string[];
  relayTe?: Uint8Array | null;
  rte?: Uint8Array | null;
  voipSettings?: Uint8Array | null;
  capability?: Uint8Array | null;
  metadata?: Record<string, string> | null;
}

/** <accept>: audio → [te priority=2] → net medium=2 → encopt → [capability] → [metadata] → [rte] → [voip_settings]. */
export function buildAccept(p: AcceptParams): CallNode {
  const children: CallNode[] = (p.audioRates || ['16000']).map(audio);
  if (p.relayTe) children.push({ tag: 'te', attrs: { priority: '2' }, content: p.relayTe });
  children.push({ tag: 'net', attrs: { medium: '2' } }, { tag: 'encopt', attrs: { keygen: '2' } });
  if (p.capability) children.push({ tag: 'capability', attrs: { ver: '1' }, content: p.capability });
  if (p.metadata) children.push({ tag: 'metadata', attrs: { ...p.metadata } });
  if (p.rte) children.push({ tag: 'rte', attrs: {}, content: p.rte });
  if (p.voipSettings) children.push({ tag: 'voip_settings', attrs: { uncompressed: '1' }, content: p.voipSettings });
  return wrap(p.to, action('accept', p.callId, p.creator, children));
}

/** <preaccept>: audio → encopt → capability, wrapped with its own id. */
export function buildPreaccept(callId: string, to: string, creator: string, wrapperId: string, audioRates: string[] = ['16000']): CallNode {
  const children: CallNode[] = [
    ...audioRates.map(audio),
    { tag: 'encopt', attrs: { keygen: '2' } },
    { tag: 'capability', attrs: { ver: '1' }, content: CAPABILITY_PREACCEPT }
  ];
  return wrap(to, action('preaccept', callId, creator, children), wrapperId);
}

export interface TransportParams {
  callId: string;
  to: string;
  creator: string;
  p2pCandRound?: string;
  transportMessageType?: string;
  relayTe?: Uint8Array | null;
}

/** <transport>: [te priority=1] → net medium=2 (protocol=0 unless message type 9). */
export function buildTransport(p: TransportParams): CallNode {
  const extra: Record<string, string> = {};
  if (p.p2pCandRound != null) extra['p2p-cand-round'] = p.p2pCandRound;
  if (p.transportMessageType != null) extra['transport-message-type'] = p.transportMessageType;
  const children: CallNode[] = [];
  if (p.relayTe) children.push({ tag: 'te', attrs: { priority: '1' }, content: p.relayTe });
  children.push({ tag: 'net', attrs: p.transportMessageType === '9' ? { medium: '2' } : { medium: '2', protocol: '0' } });
  return wrap(p.to, action('transport', p.callId, p.creator, children, extra));
}

export interface RelayLatencyParams {
  callId: string;
  to: string;
  creator: string;
  latencyMs: number;
  relayName: string;
  address: Uint8Array;
  /** the peer's devices (caller side); omitted by the callee */
  devices?: string[];
}

/** <relaylatency>: one <te latency relay_name> and, for the caller, a <destination>. */
export function buildRelayLatency(p: RelayLatencyParams): CallNode {
  const children: CallNode[] = [{ tag: 'te', attrs: { latency: encodeLatency(p.latencyMs), relay_name: p.relayName }, content: p.address }];
  if (p.devices && p.devices.length) children.push(destination(p.devices));
  return wrap(p.to, action('relaylatency', p.callId, p.creator, children));
}

/** <call to="{callId}@call" id><heartbeat/></call> */
export function buildHeartbeat(callId: string, creator: string, wrapperId: string): CallNode {
  return { tag: 'call', attrs: { to: `${callId}@call`, id: wrapperId }, content: [action('heartbeat', callId, creator)] };
}

export interface TerminateParams {
  callId: string;
  to: string;
  creator: string;
  reason?: string;
  targetDevices?: string[];
}

/** <terminate [reason]> with an optional <destination>. */
export function buildTerminate(p: TerminateParams): CallNode {
  return wrap(p.to, action('terminate', p.callId, p.creator, p.targetDevices && p.targetDevices.length ? [destination(p.targetDevices)] : undefined, p.reason ? { reason: p.reason } : {}));
}

/** <mute_v2 mute-state="0|1"> */
export function buildMute(callId: string, to: string, creator: string, muted: boolean): CallNode {
  return wrap(to, action('mute_v2', callId, creator, undefined, { 'mute-state': muted ? '1' : '0' }));
}

/** <reject count="0"> */
export function buildReject(callId: string, to: string, creator: string): CallNode {
  return wrap(to, action('reject', callId, creator, undefined, { count: '0' }));
}

// ---- parsing ---------------------------------------------------------------------

export const nodeChildren = (n: CallNode | null | undefined): CallNode[] => (n && Array.isArray(n.content) ? n.content : []);

export function nodeBytes(n: CallNode | null | undefined): Buffer | null {
  if (!n || n.content == null || Array.isArray(n.content)) return null;
  return typeof n.content === 'string' ? Buffer.from(n.content, 'utf8') : Buffer.from(n.content);
}

/** First node with `tag` at or below `n` (depth-first). */
export function findNode(n: CallNode | null | undefined, tag: string): CallNode | null {
  if (!n) return null;
  if (n.tag === tag) return n;
  for (const c of nodeChildren(n)) {
    const hit = findNode(c, tag);
    if (hit) return hit;
  }
  return null;
}

export interface RelayEndpoint {
  relayId: number;
  relayName: string;
  /** index of the relay token this endpoint signs its allocate with */
  tokenId: number;
  authTokenId: number;
  /** marked "first network address": an incoming call's media lands here */
  isFna: boolean;
  ipv4: string;
  port: number;
}

export interface RelayData {
  /** STUN MESSAGE-INTEGRITY key (raw <key>) */
  key: Buffer | null;
  /** relay tokens by id */
  tokens: Array<Buffer | undefined>;
  endpoints: RelayEndpoint[];
  /** the peer device the relay names (participant with pid = peer_pid) */
  peerJid: string | null;
  /** hop-by-hop key (<hbh_key>), when present */
  hbhKey: Buffer | null;
}

const MAX_RELAY_TOKENS = 64;
const uint = (v: string | undefined): number => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

/** Parses a <relay> node: key, indexed tokens, IPv4 te2 endpoints and the peer. */
export function parseRelay(relay: CallNode): RelayData {
  const kids = nodeChildren(relay);
  const tokens: Array<Buffer | undefined> = [];
  for (const c of kids) {
    if (c.tag !== 'token') continue;
    const b = nodeBytes(c);
    if (!b) continue;
    const id = c.attrs.id != null && /^\d+$/.test(c.attrs.id) ? Number(c.attrs.id) : tokens.length;
    if (id < MAX_RELAY_TOKENS) tokens[id] = b;
  }
  const peerPid = relay.attrs.peer_pid;
  let peerJid: string | null = null;
  const endpoints: RelayEndpoint[] = [];
  for (const c of kids) {
    if (c.tag === 'participant' && peerPid && c.attrs.pid === peerPid) { peerJid = c.attrs.jid || null; continue; }
    if (c.tag !== 'te2') continue;
    const ab = nodeBytes(c);
    if (!ab || ab.length !== 6) continue; // IPv4:port only
    // A cross-region relay names its token xtoken_id; token_id wins when valid.
    const tokenId = /^\d+$/.test(c.attrs.token_id || '') ? Number(c.attrs.token_id) : /^\d+$/.test(c.attrs.xtoken_id || '') ? Number(c.attrs.xtoken_id) : 0;
    endpoints.push({
      relayId: uint(c.attrs.relay_id),
      relayName: c.attrs.relay_name || '',
      tokenId,
      authTokenId: uint(c.attrs.auth_token_id),
      isFna: c.attrs.is_fna === '1',
      ipv4: `${ab[0]}.${ab[1]}.${ab[2]}.${ab[3]}`,
      port: ab.readUInt16BE(4)
    });
  }
  const key = kids.find((c) => c.tag === 'key');
  const hbh = kids.find((c) => c.tag === 'hbh_key');
  return { key: nodeBytes(key), tokens, endpoints, peerJid, hbhKey: nodeBytes(hbh) };
}

/**
 * The relay endpoint to allocate on. An incoming call must use the FNA-marked
 * relay (the caller's media lands there); otherwise prefer a non-FNA endpoint
 * with an auth token, then any non-FNA one, then the first.
 */
export function pickRelayEndpoint(rd: RelayData, inbound: boolean): RelayEndpoint | null {
  if (inbound) {
    const fna = rd.endpoints.find((e) => e.isFna);
    if (fna) return fna;
  }
  return rd.endpoints.find((e) => !e.isFna && e.authTokenId !== 0)
    || rd.endpoints.find((e) => !e.isFna)
    || rd.endpoints[0]
    || null;
}

export interface VoipSettings {
  /** MLow (16 kHz) when true, RFC Opus when false; defaults to true */
  useMlow: boolean;
  /** encode.frame_ms (0 if absent) */
  frameMs: number;
  /** rc.target_bitrate in bit/s (0 if absent) */
  targetBitrate: number;
  /** a non-empty blob was parsed */
  present: boolean;
  /** the whole parsed document */
  raw: Record<string, any> | null;
}

/** Parses the <voip_settings> JSON (values are strings on the wire). Throws on malformed JSON. */
export function parseVoipSettings(raw: Uint8Array | string | null | undefined): VoipSettings {
  const text = raw == null ? '' : typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
  if (!text.trim()) return { useMlow: true, frameMs: 0, targetBitrate: 0, present: false, raw: null };
  const doc = JSON.parse(text) as Record<string, any>;
  const int = (v: unknown) => { const n = parseInt(String(v ?? ''), 10); return Number.isFinite(n) ? n : 0; };
  return {
    useMlow: doc?.encode?.use_mlow_codec_v1 !== 'false',
    frameMs: int(doc?.encode?.frame_ms),
    targetBitrate: int(doc?.rc?.target_bitrate),
    present: true,
    raw: doc
  };
}

export interface CallOfferInfo {
  callId: string;
  /** the caller (call-creator) */
  creator: string;
  isVideo: boolean;
  isGroup: boolean;
  /** an "already ended" notice shaped like an offer, not a live call */
  ended: boolean;
  /** the encrypted call key for this device */
  enc: { type: 'pkmsg' | 'msg'; ciphertext: Buffer } | null;
  relay: RelayData | null;
  voipSettings: VoipSettings | null;
}

/** Reads an inbound <offer> (the child of <call>). */
export function parseOffer(offer: CallNode): CallOfferInfo {
  const kids = nodeChildren(offer);
  const encNode = kids.find((c) => c.tag === 'enc') || findNode(kids.find((c) => c.tag === 'destination'), 'enc');
  const encBytes = nodeBytes(encNode);
  const relayNode = findNode(offer, 'relay');
  const vs = kids.find((c) => c.tag === 'voip_settings');
  let voipSettings: VoipSettings | null = null;
  try { voipSettings = vs ? parseVoipSettings(nodeBytes(vs)) : null; } catch { voipSettings = null; }
  return {
    callId: offer.attrs['call-id'] || '',
    creator: offer.attrs['call-creator'] || '',
    isVideo: kids.some((c) => c.tag === 'video'),
    isGroup: offer.attrs.type === 'group' || !!offer.attrs['group-jid'],
    ended: offer.attrs.is_call_ended === '1' || !!offer.attrs.terminate_reason,
    enc: encNode && encBytes ? { type: encNode.attrs.type === 'pkmsg' ? 'pkmsg' : 'msg', ciphertext: encBytes } : null,
    relay: relayNode ? parseRelay(relayNode) : null,
    voipSettings
  };
}
