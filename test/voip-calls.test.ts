// Calls: SSRC preparation, the media session end to end through a fake relay
// (real SRTP + WARP between two sessions), and the signaling state machine
// against a fake connection adapter.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as voip from '../src/voip';
import type { AudioCodec, CallAdapter, CallMedia, CallMediaOptions, CallNode, MediaChannelLike, RelayData } from '../src/voip';

const ALICE = '111111111111111:0@lid';
const BOB = '222222222222222:0@lid';
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('until timed out'); await tick(5); }
}

test('relay stream SSRCs: derived slots, unique auxiliary slots, audio = slot 0', () => {
  const callId = voip.newCallId();
  const a = voip.relayStreamSsrcs(callId, ALICE);
  const b = voip.relayStreamSsrcs(callId, ALICE);
  const derived = voip.deriveRelayStreamSsrcs(callId, voip.formatParticipantId(ALICE));
  assert.deepEqual(a.streams.slice(0, 6), derived.slice(0, 6));
  assert.deepEqual(a.streams.slice(0, 6), b.streams.slice(0, 6));
  assert.equal(new Set([...a.streams, a.appData]).size, 10);
  assert.equal(a.audio, voip.deriveParticipantSsrc(callId, voip.formatParticipantId(ALICE), 0));
  assert.equal(a.appData, voip.deriveParticipantSsrc(callId, voip.formatParticipantId(ALICE), 6));
});

/** PCM in the clear, tagged so it never looks like DTX or a priming frame. */
const fakeCodec = (): AudioCodec & { closed: boolean } => ({
  name: 'fake', closed: false,
  encode: (pcm) => Buffer.concat([Buffer.from([0x55]), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]),
  decode: (p) => { const b = Buffer.from(p.subarray(1)); return new Int16Array(b.buffer, b.byteOffset, b.length >> 1); },
  close() { this.closed = true; }
});

const relayData = (): RelayData => ({
  key: Buffer.from('relay-key'), tokens: [Buffer.from('token-0')], hbhKey: null, peerJid: null,
  endpoints: [{ relayId: 1, relayName: 'test1', tokenId: 0, authTokenId: 1, isFna: true, ipv4: '10.0.0.1', port: 3478 }]
});

/** A relay that answers allocate and ping, and bridges RTP between its two clients. */
class FakeRelay {
  clients: FakeChannel[] = [];
  allocates = 0;
  pings = 0;
  /** corrupts the next audio packet of the first client (the caller) */
  tamperNext = false;
  connect = async (): Promise<MediaChannelLike> => { const c = new FakeChannel(this); this.clients.push(c); return c; };
  fromClient(src: FakeChannel, p: Buffer) {
    const kind = voip.classifyRelayPacket(p);
    if (kind === 'stun') {
      const type = voip.stunMessageType(p);
      const reply = Buffer.alloc(20);
      reply.writeUInt32BE(0x2112a442, 4);
      p.copy(reply, 8, 8, 20);
      if (type === voip.STUN_MSG.allocateRequest) { this.allocates++; reply.writeUInt16BE(voip.STUN_MSG.allocateSuccess, 0); }
      else if (type === voip.STUN_MSG.whatsappPing) { this.pings++; reply.writeUInt16BE(voip.STUN_MSG.whatsappPong, 0); }
      else return;
      setImmediate(() => src.emit('packet', reply));
      return;
    }
    const out = Buffer.from(p);
    if (this.tamperNext && kind === 'rtp' && src === this.clients[0]) { this.tamperNext = false; out[out.length - 6] ^= 1; }
    for (const c of this.clients) if (c !== src) setImmediate(() => c.emit('packet', out));
  }
}
class FakeChannel extends EventEmitter implements MediaChannelLike {
  closed = false;
  constructor(private relay: FakeRelay) { super(); }
  send(p: Uint8Array) { if (this.closed) throw new Error('closed'); this.relay.fromClient(this, Buffer.from(p)); }
  close() { this.closed = true; }
}

test('media session: allocate, ping, audio both ways with real SRTP; tampered packets rejected', async () => {
  const relay = new FakeRelay();
  const callId = voip.newCallId();
  const callKey = Buffer.alloc(32, 7);
  const codecA = fakeCodec(), codecB = fakeCodec();
  const alice = await voip.CallMedia.start({ callId, callKey, selfJid: ALICE, peerJid: BOB, relay: relayData(), inbound: false, codec: codecA, connect: relay.connect, keepaliveMs: 100 });
  const bob = await voip.CallMedia.start({ callId, callKey, selfJid: BOB, peerJid: ALICE, relay: relayData(), inbound: true, codec: codecB, connect: relay.connect, keepaliveMs: 100 });
  let allocated = 0;
  alice.on('allocated', () => allocated++);
  const heardByBob: Int16Array[] = [];
  const heardByAlice: Int16Array[] = [];
  bob.on('audio', (pcm: Int16Array) => heardByBob.push(pcm));
  alice.on('audio', (pcm: Int16Array) => heardByAlice.push(pcm));

  const tone = new Int16Array(voip.AUDIO_FRAME_SAMPLES).map((_, i) => Math.round(8000 * Math.sin(i / 5)));
  alice.pushAudio(tone);
  await until(() => heardByBob.some((f) => f[5] === tone[5] && f[100] === tone[100]));
  await until(() => heardByAlice.length > 0);
  await until(() => relay.allocates >= 3 && relay.pings >= 3, 2000);
  assert.ok(alice.stats().lastPongAt !== null);
  assert.equal(allocated, 1, 'allocated once');
  assert.ok(heardByAlice.every((f) => f.every((s) => s === 0)), 'silence while Bob says nothing');

  relay.tamperNext = true;
  const rejectedBefore = bob.stats().rejected;
  await until(() => bob.stats().rejected > rejectedBefore);

  alice.muted = true;
  alice.pushAudio(tone);
  const n = heardByBob.length;
  await until(() => heardByBob.length > n + 3);
  assert.ok(heardByBob.slice(n).every((f) => f.every((s) => s === 0)), 'muted: silence goes out');

  const closed = new Promise((r) => alice.once('close', r));
  alice.close();
  await closed;
  bob.close();
  assert.ok(codecA.closed && codecB.closed);
  assert.ok(relay.clients.every((c) => c.closed));
});

test('media session: MLow audio, consent checks answered, SRTCP reports both ways, late packets dropped', async () => {
  const relay = new FakeRelay();
  const callId = voip.newCallId();
  const callKey = Buffer.alloc(32, 7);
  const base = { callId, callKey, relay: relayData(), connect: relay.connect };
  const alice = await voip.CallMedia.start({ ...base, selfJid: ALICE, peerJid: BOB, inbound: false, codec: voip.createMlowCodec() });
  const bob = await voip.CallMedia.start({ ...base, selfJid: BOB, peerJid: ALICE, inbound: true, codec: voip.createMlowCodec() });
  const [toAlice, toBob] = relay.clients;

  const sent: Buffer[] = [];
  const bridge = relay.fromClient.bind(relay);
  relay.fromClient = (src, p) => { if (src === toAlice) sent.push(p); bridge(src, p); };
  const heard: Int16Array[] = [];
  bob.on('audio', (pcm: Int16Array) => heard.push(pcm));
  alice.pushAudio(Int16Array.from({ length: 16000 }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000))));
  const level = (f: Int16Array) => Math.sqrt(f.reduce((s, v) => s + v * v, 0) / f.length);
  await until(() => heard.filter((f) => level(f) > 4000).length >= 3);

  const tx = Buffer.from('abcdefghijkl');
  const before = sent.length;
  toAlice.emit('packet', voip.encodeStunRequest(voip.STUN_MSG.bindingRequest, tx, Buffer.alloc(0), null));
  const answer = sent.slice(before).find((p) => voip.stunMessageType(p) === voip.STUN_MSG.bindingSuccess)!;
  assert.deepEqual(answer, voip.encodeStunRequest(voip.STUN_MSG.bindingSuccess, tx, Buffer.alloc(0), Buffer.from('relay-key'), true));
  assert.equal(alice.stats().bindingRequests, 1);

  const audio = sent.filter((p) => voip.classifyRelayPacket(p) === 'rtp');
  const decoded = bob.stats().audioFramesDecoded;
  toBob.emit('packet', audio[audio.length - 2]);
  assert.deepEqual([bob.stats().late, bob.stats().audioFramesDecoded], [1, decoded]);

  await until(() => alice.stats().reportsReceived >= 1 && bob.stats().reportsReceived >= 1, 4000);
  alice.close();
  bob.close();
});

test('call report: layout, loss, jitter and round-trip fields', () => {
  const r = new voip.ReceptionStats(16000);
  assert.equal(r.report(0), null);
  [65534, 65535, 1, 2].forEach((seq, i) => r.observe(9, seq, (i + (i > 1 ? 1 : 0)) * 960, 1000 + (i + (i > 1 ? 1 : 0)) * 60));
  assert.deepEqual([r.isLate(9, 1), r.isLate(9, 2), r.isLate(9, 3), r.isLate(8, 1)], [true, true, false, false]);
  r.observeSenderReport(9, 0x12345678, 2000);
  const report = r.report(3000)!;
  assert.deepEqual(report, {
    ssrc: 9, fractionLost: 51, cumulativeLost: 1, extendedHighestSequence: 65538, jitter: 0, lastSenderReport: 0x12345678, delaySinceLastSenderReport: 65536
  });
  assert.equal(r.report(3000)!.fractionLost, 0, 'loss is per interval');
  r.observe(9, 40000, 0, 5000);
  assert.equal(r.report(5000)!.extendedHighestSequence, 40000, 'a restarted stream starts over');

  const cname = voip.whatsappRtcpCname(Buffer.from('0123456789ab', 'hex'));
  assert.equal(cname, '01234@pj56789a.org');
  const stats = { packetsSent: 5, octetsSent: 500, rtpTimestamp: 4800 };
  const b = voip.buildCallReport(0x01020304, stats, 1_700_000_000_500, cname, report);
  assert.equal(b.length, 76 + 32);
  assert.deepEqual([b[0], b[1], b.readUInt16BE(2)], [0x81, 200, 18]);
  assert.deepEqual([b[76], b[77], b.readUInt16BE(78)], [0x81, 202, 7]);
  assert.equal(b.subarray(86, 104).toString(), cname);
  assert.equal(voip.parseSenderReport(b)!.ssrc, 0x01020304);
  assert.equal(voip.parseSenderReport(b)!.compactNtp, (((b.readUInt32BE(8) << 16) >>> 0) + (b.readUInt32BE(12) >>> 16)) >>> 0);
  assert.equal(voip.buildCallReport(1, stats, 0, cname, null).length, 28 + 32);
  assert.equal(voip.parseSenderReport(b.subarray(0, 20)), null);
});

test('media session refuses relay data without a token or key', async () => {
  const base = { callId: 'X', callKey: Buffer.alloc(32), selfJid: ALICE, peerJid: BOB, inbound: false, codec: fakeCodec() };
  await assert.rejects(voip.CallMedia.start({ ...base, relay: { ...relayData(), tokens: [] } }), /no relay token/);
  await assert.rejects(voip.CallMedia.start({ ...base, relay: { ...relayData(), key: null } }), /no <key>/);
  await assert.rejects(voip.CallMedia.start({ ...base, relay: { ...relayData(), endpoints: [] } }), /no usable/);
});

// ---- signaling state machine -------------------------------------------------------

class FakeAdapter implements CallAdapter {
  sent: CallNode[] = [];
  decrypted: Array<[string, string]> = [];
  private handler: ((n: CallNode) => void) | null = null;
  private ids = 0;
  selfLid() { return ALICE; }
  async resolveLid(jid: string) { return jid.includes('@') ? jid : '222222222222222@lid'; }
  async devices() { return ['222222222222222:0@lid', '222222222222222:3@lid']; }
  async encryptCallKey(jid: string, key: Uint8Array) { return { type: jid.endsWith(':3@lid') ? 'pkmsg' as const : 'msg' as const, ciphertext: Buffer.concat([Buffer.from(jid), Buffer.from(key)]) }; }
  async decryptCallKey(from: string, type: string) { this.decrypted.push([from, type]); return Buffer.alloc(32, 9); }
  deviceIdentity() { return Buffer.from('identity'); }
  messageId() { return `ID${++this.ids}`; }
  async sendNode(n: CallNode) { this.sent.push(n); }
  onCallNode(fn: (n: CallNode) => void) { this.handler = fn; return () => { this.handler = null; }; }
  deliver(n: CallNode) { this.handler?.(n); }
  last(tag: string) { return [...this.sent].reverse().find((n) => voip.nodeChildren(n)[0]?.tag === tag); }
}

class FakeMedia extends EventEmitter {
  muted = false;
  rekeyed: string[] = [];
  closed = false;
  rekeyPeer(p: string) { this.rekeyed.push(p); }
  pushAudio() {}
  stats() { return { packetsSent: 0, packetsReceived: 0, audioFramesDecoded: 0, rejected: 0, late: 0, bindingRequests: 0, reportsSent: 0, reportsReceived: 0, lastPongAt: null }; }
  close() { this.closed = true; this.emit('close'); }
}

function controller(adapter: FakeAdapter, extra: Partial<voip.CallControllerOptions> = {}) {
  const started: CallMediaOptions[] = [];
  const medias: FakeMedia[] = [];
  const ctl = new voip.CallController(adapter, {
    codec: fakeCodec,
    startMedia: async (o) => { started.push(o); const m = new FakeMedia(); medias.push(m); return m as unknown as CallMedia; },
    ...extra
  });
  return { ctl, started, medias };
}

const relayNode = (callId: string): CallNode => ({
  tag: 'relay', attrs: { 'call-id': callId },
  content: [
    { tag: 'key', attrs: {}, content: Buffer.from('k') },
    { tag: 'token', attrs: { id: '0' }, content: Buffer.from('t') },
    { tag: 'te2', attrs: { relay_name: 'r1', token_id: '0', auth_token_id: '1' }, content: Buffer.from([10, 0, 0, 1, 0x0d, 0x96]) }
  ]
});

test('outgoing call: offer → ack relay (media starts) → preaccept → accept (re-key) → active → peer hangs up', async () => {
  const a = new FakeAdapter();
  const { ctl, started, medias } = controller(a);
  const call = await ctl.place('5491100000000');
  const states: string[] = [];
  call.on('state', (s: string) => states.push(s));
  const offerStanza = a.sent[0];
  assert.deepEqual(offerStanza.attrs, { to: '222222222222222@lid', id: 'ID1' });
  const offer = voip.nodeChildren(offerStanza)[0];
  assert.equal(offer.attrs['call-creator'], ALICE);
  assert.deepEqual(voip.nodeChildren(offer).map((c) => c.tag), ['audio', 'audio', 'net', 'capability', 'destination', 'encopt', 'device-identity']);
  assert.deepEqual(voip.nodeChildren(offer).slice(0, 2).map((c) => c.attrs.rate), ['8000', '16000']);

  a.deliver({ tag: 'ack', attrs: { class: 'call', type: 'offer', id: 'ID1' }, content: [relayNode(call.id)] });
  await until(() => started.length === 1);
  assert.equal(started[0].inbound, false);
  assert.equal(started[0].selfJid, ALICE);
  assert.equal(started[0].peerJid, '222222222222222@lid');
  assert.equal(call.state, 'calling');

  a.deliver({ tag: 'call', attrs: { from: '222222222222222:3@lid' }, content: [{ tag: 'preaccept', attrs: { 'call-id': call.id } }] });
  assert.equal(call.state, 'ringing');
  assert.equal(voip.nodeChildren(a.last('mute_v2')!)[0].attrs['mute-state'], '0', 'microphone state announced');
  a.deliver({ tag: 'call', attrs: { from: '222222222222222:3@lid' }, content: [{ tag: 'accept', attrs: { 'call-id': call.id } }] });
  assert.equal(call.state, 'connecting');
  assert.deepEqual(medias[0].rekeyed, ['222222222222222:3@lid'], 're-keyed to the answering device');
  assert.equal(a.last('terminate')!.attrs.to, '222222222222222:0@lid', 'the other device stops ringing');
  assert.equal(voip.nodeChildren(a.last('terminate')!)[0].attrs.reason, 'accepted_elsewhere');
  a.deliver({ tag: 'call', attrs: { from: '222222222222222:0@lid' }, content: [{ tag: 'accept', attrs: { 'call-id': call.id } }] });
  assert.equal(medias[0].rekeyed.length, 1, 'a second answer is ignored');
  medias[0].emit('flowing');
  assert.equal(call.state, 'active');

  await call.mute(true);
  assert.equal(voip.nodeChildren(a.last('mute_v2')!)[0].attrs['mute-state'], '1');
  assert.equal(a.last('mute_v2')!.attrs.to, '222222222222222:3@lid');

  const ended = new Promise((r) => call.once('ended', r));
  a.deliver({ tag: 'call', attrs: { from: '222222222222222:3@lid' }, content: [{ tag: 'terminate', attrs: { 'call-id': call.id, reason: 'hangup' } }] });
  assert.equal(await ended, 'hangup');
  assert.deepEqual(states, ['ringing', 'connecting', 'active', 'ended']);
  assert.ok(medias[0].closed);
  assert.equal(ctl.active().length, 0);
});

test('incoming call: offer → preaccept, relaylatency echoed, answer → accept + media, hangup → terminate', async () => {
  const a = new FakeAdapter();
  const { ctl, started } = controller(a);
  const incoming: voip.VoiceCall[] = [];
  ctl.on('incoming', (c: voip.VoiceCall) => incoming.push(c));
  const callId = voip.newCallId();
  const from = '222222222222222:3@lid';
  a.deliver({ tag: 'call', attrs: { from, id: 'S1', t: '1' }, content: [{
    tag: 'offer', attrs: { 'call-id': callId, 'call-creator': '222222222222222@lid' },
    content: [{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' } }, { tag: 'enc', attrs: { v: '2', type: 'pkmsg', count: '0' }, content: Buffer.from('ct') }, relayNode(callId)]
  }] });
  await until(() => incoming.length === 1);
  const call = incoming[0];
  assert.equal(call.state, 'ringing');
  assert.deepEqual(a.decrypted, [[from, 'pkmsg']]);
  const pre = a.last('preaccept')!;
  assert.equal(pre.attrs.to, from);
  assert.equal(voip.nodeChildren(voip.nodeChildren(pre)[0])[0].attrs.rate, '16000');

  a.deliver({ tag: 'call', attrs: { from }, content: [{ tag: 'relaylatency', attrs: { 'call-id': callId }, content: [{ tag: 'te', attrs: { latency: voip.encodeLatency(25), relay_name: 'r1' }, content: Buffer.from([1, 2, 3, 4, 5, 6]) }] }] });
  const rl = voip.nodeChildren(a.last('relaylatency')!)[0];
  assert.deepEqual(voip.nodeChildren(rl)[0].attrs, { latency: voip.encodeLatency(25), relay_name: 'r1' });

  assert.equal(started.length, 0, 'no media before answering');
  await call.answer();
  const acc = voip.nodeChildren(a.last('accept')!)[0];
  assert.equal(acc.attrs['call-creator'], '222222222222222@lid');
  assert.equal(voip.nodeChildren(acc)[0].attrs.rate, '16000');
  await until(() => started.length === 1);
  assert.equal(started[0].inbound, true);
  assert.equal(started[0].selfJid, ALICE);
  assert.equal(call.state, 'connecting');

  await call.hangup();
  assert.equal(call.state, 'ended');
  assert.equal(call.endReason, 'hangup');
  assert.equal(a.last('terminate')!.attrs.to, from);
});

test('outgoing call: busy device, early audio, early mute, a device without keys', async () => {
  const a = new FakeAdapter();
  const encrypt = a.encryptCallKey.bind(a);
  a.devices = async () => ['222222222222222:0@lid', '222222222222222:3@lid', '222222222222222:9@lid'];
  a.encryptCallKey = async (jid, key) => { if (jid.includes(':9@')) throw new Error('no session'); return encrypt(jid, key); };
  const { ctl, medias } = controller(a);
  const warnings: string[] = [];
  ctl.on('warn', (w: { code: string }) => warnings.push(w.code));
  const call = await ctl.place('5491100000000');
  assert.deepEqual(warnings, ['CALL_KEY_FAILED']);
  const from = (device: number, tag: string, attrs = {}) =>
    a.deliver({ tag: 'call', attrs: { from: `222222222222222:${device}@lid` }, content: [{ tag, attrs: { 'call-id': call.id, ...attrs } }] });

  await call.mute(true);
  assert.equal(a.last('mute_v2'), undefined, 'the callee does not know the call yet');
  a.deliver({ tag: 'ack', attrs: { class: 'call', type: 'offer' }, content: [relayNode(call.id)] });
  await until(() => medias.length === 1);
  from(3, 'preaccept');
  assert.equal(voip.nodeChildren(a.last('mute_v2')!)[0].attrs['mute-state'], '1');

  from(3, 'reject', { reason: 'busy' });
  assert.equal(call.state, 'ringing', 'one busy device leaves the others ringing');
  medias[0].emit('flowing');
  assert.equal(call.state, 'ringing');
  from(0, 'accept');
  assert.equal(call.state, 'active', 'audio arrived before the accept');
  await call.hangup();

  const declined = await ctl.place('5491100000000');
  a.deliver({ tag: 'call', attrs: { from: '222222222222222:0@lid' }, content: [{ tag: 'reject', attrs: { 'call-id': declined.id } }] });
  assert.equal(declined.endReason, 'rejected');
  assert.equal(voip.nodeChildren(a.last('terminate')!)[0].attrs.reason, 'rejected_elsewhere');

  a.devices = async () => ['222222222222222:9@lid'];
  await assert.rejects(ctl.place('5491100000000'), /no session/);
});

test('ignored offers, server errors, reject and the ring timeout', async () => {
  const a = new FakeAdapter();
  const { ctl } = controller(a, { ringTimeoutMs: 50 });
  const incoming: voip.VoiceCall[] = [];
  ctl.on('incoming', (c: voip.VoiceCall) => incoming.push(c));
  const offer = (id: string, attrs: Record<string, string> = {}, stanzaAttrs: Record<string, string> = {}): CallNode => ({
    tag: 'call', attrs: { from: '222222222222222:3@lid', ...stanzaAttrs }, content: [{
      tag: 'offer', attrs: { 'call-id': id, 'call-creator': '222222222222222@lid', ...attrs },
      content: [{ tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from('ct') }, relayNode(id)]
    }]
  });
  a.deliver(offer('OFF1', {}, { offline: '1' }));
  a.deliver(offer('OFF2', { is_call_ended: '1' }));
  a.deliver(offer('OFF3', { type: 'group' }));
  await tick(20);
  assert.equal(incoming.length, 0);

  a.deliver(offer('LIVE'));
  await until(() => incoming.length === 1);
  await incoming[0].reject();
  assert.equal(incoming[0].endReason, 'rejected');
  assert.equal(voip.nodeChildren(a.last('reject')!)[0].attrs.count, '0');

  const c1 = await ctl.place('5491100000000');
  a.deliver({ tag: 'ack', attrs: { class: 'call', type: 'offer', error: '403' }, content: [{ tag: 'error', attrs: { 'call-id': c1.id } }] });
  assert.equal(c1.endReason, 'server:403');

  const c2 = await ctl.place('5491100000000');
  await until(() => c2.state === 'ended');
  assert.equal(c2.endReason, 'timeout');
  assert.equal(voip.nodeChildren(a.last('terminate')!)[0].attrs.reason, 'timeout');
  ctl.dispose();
});
