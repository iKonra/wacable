// Call signaling stanzas: shape, child order (load-bearing), parsers, and a
// round trip through the engine's binary codec.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
// @ts-ignore engine JS module
import { encodeBinaryNode } from '../src/engine/WABinary/encode.js';
// @ts-ignore engine JS module
import { decodeDecompressedBinaryNode } from '../src/engine/WABinary/decode.js';
// @ts-ignore engine JS module
import * as constants from '../src/engine/WABinary/constants.js';
import * as voip from '../src/voip';
import type { CallNode } from '../src/voip';

const SELF = '111111111111111:0@lid';
const PEER = '222222222222222@lid';
const CALL = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const tags = (n: CallNode) => voip.nodeChildren(n).map((c) => c.tag);
const act = (n: CallNode) => voip.nodeChildren(n)[0];
const roundTrip = (n: CallNode): CallNode => decodeDecompressedBinaryNode(encodeBinaryNode(n as any).subarray(1), constants) as CallNode;

test('call ids are 32 uppercase hex chars', () => {
  const id = voip.newCallId();
  assert.match(id, /^[0-9A-F]{32}$/);
  assert.notEqual(id, voip.newCallId());
});

test('latency encoding round-trips', () => {
  assert.equal(voip.encodeLatency(42), String(0x02000000 + 42));
  assert.equal(voip.decodeLatency(voip.encodeLatency(42)), 42);
  assert.equal(voip.decodeLatency('12'), 0);
  assert.equal(voip.decodeLatency('x'), 0);
});

test('offer: one device → <enc>, mandatory child order', () => {
  const offer = voip.buildOffer({
    callId: CALL, to: PEER, creator: SELF,
    deviceKeys: [{ jid: '222222222222222:0@lid', ciphertext: Buffer.from('ct'), type: 'pkmsg' }],
    privacyToken: Buffer.from('tok'), deviceIdentity: Buffer.from('id')
  });
  assert.deepEqual(offer.attrs, { to: PEER });
  const o = act(offer);
  assert.equal(o.tag, 'offer');
  assert.deepEqual(o.attrs, { 'call-id': CALL, 'call-creator': SELF });
  assert.deepEqual(tags(o), ['privacy', 'audio', 'audio', 'net', 'capability', 'enc', 'encopt', 'device-identity']);
  const kids = voip.nodeChildren(o);
  assert.deepEqual(kids[1].attrs, { enc: 'opus', rate: '8000' });
  assert.deepEqual(kids[2].attrs, { enc: 'opus', rate: '16000' });
  assert.deepEqual(kids[3].attrs, { medium: '3' });
  assert.deepEqual(kids[5].attrs, { v: '2', type: 'pkmsg', count: '0' });
  assert.deepEqual(kids[6].attrs, { keygen: '2' });
  assert.equal(voip.nodeBytes(kids[4])!.toString('hex'), voip.CAPABILITY_OFFER.toString('hex'));
});

test('offer: several devices → <destination><to jid><enc/></to>…', () => {
  const o = act(voip.buildOffer({
    callId: CALL, to: PEER, creator: SELF,
    deviceKeys: [
      { jid: '222222222222222:0@lid', ciphertext: Buffer.from('a'), type: 'msg' },
      { jid: '222222222222222:5@lid', ciphertext: Buffer.from('b'), type: 'pkmsg' }
    ]
  }));
  assert.deepEqual(tags(o), ['audio', 'audio', 'net', 'capability', 'destination', 'encopt']);
  const dest = voip.nodeChildren(o)[4];
  assert.deepEqual(voip.nodeChildren(dest).map((t) => [t.attrs.jid, tags(t)]), [
    ['222222222222222:0@lid', ['enc']],
    ['222222222222222:5@lid', ['enc']]
  ]);
});

test('accept, preaccept, transport, relaylatency, heartbeat, terminate, mute, reject', () => {
  const acc = act(voip.buildAccept({ callId: CALL, to: PEER, creator: PEER, metadata: { peer_abtest_bucket_id_list: '125208,94276' } }));
  assert.deepEqual(tags(acc), ['audio', 'net', 'encopt', 'metadata']);
  assert.deepEqual(voip.nodeChildren(acc)[0].attrs.rate, '16000');
  const accOpus = act(voip.buildAccept({ callId: CALL, to: PEER, creator: PEER, audioRates: ['8000'], relayTe: Buffer.from('te'), voipSettings: Buffer.from('{}') }));
  assert.deepEqual(tags(accOpus), ['audio', 'te', 'net', 'encopt', 'voip_settings']);
  assert.deepEqual(voip.nodeChildren(accOpus)[4].attrs, { uncompressed: '1' });

  const pre = voip.buildPreaccept(CALL, PEER, PEER, 'W1');
  assert.deepEqual(pre.attrs, { to: PEER, id: 'W1' });
  assert.deepEqual(tags(act(pre)), ['audio', 'encopt', 'capability']);

  const tr = act(voip.buildTransport({ callId: CALL, to: PEER, creator: SELF, transportMessageType: '9' }));
  assert.deepEqual(voip.nodeChildren(tr).at(-1)!.attrs, { medium: '2' });
  assert.equal(tr.attrs['transport-message-type'], '9');
  const tr2 = act(voip.buildTransport({ callId: CALL, to: PEER, creator: SELF, relayTe: Buffer.from('x') }));
  assert.deepEqual(tags(tr2), ['te', 'net']);
  assert.deepEqual(voip.nodeChildren(tr2)[1].attrs, { medium: '2', protocol: '0' });

  const rl = act(voip.buildRelayLatency({ callId: CALL, to: PEER, creator: SELF, latencyMs: 30, relayName: 'gru1', address: Buffer.from([1, 2, 3, 4, 0, 80]), devices: ['222222222222222:0@lid'] }));
  assert.deepEqual(tags(rl), ['te', 'destination']);
  assert.deepEqual(voip.nodeChildren(rl)[0].attrs, { latency: voip.encodeLatency(30), relay_name: 'gru1' });

  const hb = voip.buildHeartbeat(CALL, SELF, 'H1');
  assert.deepEqual(hb.attrs, { to: `${CALL}@call`, id: 'H1' });
  assert.equal(act(hb).tag, 'heartbeat');

  const term = act(voip.buildTerminate({ callId: CALL, to: PEER, creator: SELF, reason: 'timeout' }));
  assert.deepEqual(term.attrs, { 'call-id': CALL, 'call-creator': SELF, reason: 'timeout' });
  assert.equal(term.content, undefined);

  assert.deepEqual(act(voip.buildMute(CALL, PEER, SELF, true)).attrs, { 'call-id': CALL, 'call-creator': SELF, 'mute-state': '1' });
  assert.deepEqual(act(voip.buildReject(CALL, PEER, PEER)).attrs, { 'call-id': CALL, 'call-creator': PEER, count: '0' });
});

test('stanzas survive the engine binary codec', () => {
  const offer = voip.buildOffer({ callId: CALL, to: PEER, creator: SELF, deviceKeys: [{ jid: '222222222222222:0@lid', ciphertext: Buffer.from([1, 2, 3]), type: 'msg' }] });
  offer.attrs.id = 'MSG1';
  const back = roundTrip(offer);
  assert.equal(back.tag, 'call');
  const o = act(back);
  assert.equal(o.attrs['call-id'], CALL);
  assert.deepEqual(tags(o), ['audio', 'audio', 'net', 'capability', 'enc', 'encopt']);
  assert.deepEqual([...voip.nodeBytes(voip.nodeChildren(o)[4])!], [1, 2, 3]);
});

const relayNode = (): CallNode => ({
  tag: 'relay', attrs: { peer_pid: '2' },
  content: [
    { tag: 'key', attrs: {}, content: Buffer.from('relay-key') },
    { tag: 'token', attrs: { id: '0' }, content: Buffer.from('t0') },
    { tag: 'token', attrs: { id: '1' }, content: Buffer.from('t1') },
    { tag: 'participant', attrs: { pid: '1', jid: SELF } },
    { tag: 'participant', attrs: { pid: '2', jid: '222222222222222:7@lid' } },
    { tag: 'te2', attrs: { relay_id: '5', relay_name: 'gru1', token_id: '1', auth_token_id: '3' }, content: Buffer.from([157, 240, 226, 133, 0x0d, 0x96]) },
    { tag: 'te2', attrs: { relay_id: '6', relay_name: 'eze1', xtoken_id: '0', is_fna: '1' }, content: Buffer.from([10, 0, 0, 1, 0x0d, 0x96]) },
    { tag: 'te2', attrs: { relay_name: 'v6' }, content: Buffer.alloc(18) }
  ]
});

test('relay data: key, indexed tokens, endpoints, peer and endpoint choice', () => {
  const rd = voip.parseRelay(relayNode());
  assert.equal(rd.key!.toString(), 'relay-key');
  assert.deepEqual(rd.tokens.map((t) => t!.toString()), ['t0', 't1']);
  assert.equal(rd.peerJid, '222222222222222:7@lid');
  assert.equal(rd.endpoints.length, 2, 'IPv6 endpoint skipped');
  assert.deepEqual(rd.endpoints[0], { relayId: 5, relayName: 'gru1', tokenId: 1, authTokenId: 3, isFna: false, ipv4: '157.240.226.133', port: 3478 });
  assert.equal(rd.endpoints[1].tokenId, 0, 'xtoken_id used when token_id is absent');
  assert.equal(voip.pickRelayEndpoint(rd, true)!.relayName, 'eze1', 'incoming call: FNA relay');
  assert.equal(voip.pickRelayEndpoint(rd, false)!.relayName, 'gru1', 'outgoing call: authenticated non-FNA relay');
  assert.equal(voip.pickRelayEndpoint({ ...rd, endpoints: [] }, false), null);
});

test('voip settings', () => {
  const sample = fs.readFileSync(path.join(__dirname, 'fixtures/voip/voip_settings_sample.json'));
  const vs = voip.parseVoipSettings(sample);
  assert.deepEqual([vs.useMlow, vs.frameMs, vs.targetBitrate, vs.present], [true, 60, 24000, true]);
  assert.equal(vs.raw!.rc.dtx, '1');
  assert.deepEqual(voip.parseVoipSettings(''), { useMlow: true, frameMs: 0, targetBitrate: 0, present: false, raw: null });
  assert.equal(voip.parseVoipSettings('{"encode":{"use_mlow_codec_v1":"false"}}').useMlow, false);
  assert.throws(() => voip.parseVoipSettings('{nope'));
});

test('inbound offer parsing', () => {
  const offer: CallNode = {
    tag: 'offer', attrs: { 'call-id': CALL, 'call-creator': PEER },
    content: [
      { tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
      { tag: 'enc', attrs: { v: '2', type: 'pkmsg', count: '0' }, content: Buffer.from('cipher') },
      relayNode(),
      { tag: 'voip_settings', attrs: { uncompressed: '1' }, content: Buffer.from('{"encode":{"frame_ms":"20"}}') }
    ]
  };
  const info = voip.parseOffer(offer);
  assert.equal(info.callId, CALL);
  assert.equal(info.creator, PEER);
  assert.equal(info.isVideo, false);
  assert.equal(info.ended, false);
  assert.deepEqual(info.enc, { type: 'pkmsg', ciphertext: Buffer.from('cipher') });
  assert.equal(info.relay!.endpoints.length, 2);
  assert.equal(info.voipSettings!.frameMs, 20);
  const ended = voip.parseOffer({ tag: 'offer', attrs: { 'call-id': CALL, is_call_ended: '1' } });
  assert.equal(ended.ended, true);
  assert.equal(ended.enc, null);
  assert.equal(ended.relay, null);
});
