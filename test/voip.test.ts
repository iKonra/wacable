/**
 * Call media building blocks against meowcaller's known-answer vectors
 * (test/fixtures/voip/kats.json, MIT, Rajeh Taher).
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as voip from '../src/voip';

const K = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/voip/kats.json'), 'utf8'));
const hex = (s: string) => Buffer.from(s, 'hex');
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const I = K.inputs;

test('HKDF-SHA256 matches RFC 5869 test case 1 and 3', () => {
  assert.equal(
    toHex(voip.hkdfSha256(hex('000102030405060708090a0b0c'), hex('0b'.repeat(22)), hex('f0f1f2f3f4f5f6f7f8f9'), 42)),
    '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'
  );
  assert.equal(
    toHex(voip.hkdfSha256(Buffer.alloc(0), hex('0b'.repeat(22)), Buffer.alloc(0), 42)),
    '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8'
  );
});

test('participant ids', () => {
  assert.equal(voip.formatParticipantId('222222222222222@lid'), '222222222222222:0@lid');
  assert.equal(voip.formatParticipantId('222222222222222:3@lid/res'), '222222222222222:3@lid');
  assert.equal(voip.formatParticipantId('5491100000000@s.whatsapp.net'), '5491100000000@s.whatsapp.net');
  assert.deepEqual(voip.participantIdVariants('1:2@lid'), ['1:2@lid', '1:0@lid', '1@lid']);
});

test('E2E SRTP keys for both participants', () => {
  const peer = voip.deriveE2eKeys(hex(I.callKey), I.peerLid);
  assert.equal(toHex(peer.cipherKey), K.e2e_srtp.peer_cipherKey);
  assert.equal(toHex(peer.salt), K.e2e_srtp.peer_salt);
  assert.equal(toHex(peer.authKey), K.e2e_srtp.peer_authKey);
  const self = voip.deriveE2eKeys(hex(I.callKey), I.selfLid);
  assert.equal(toHex(self.cipherKey), K.e2e_srtp.self_cipherKey);
  assert.equal(toHex(self.salt), K.e2e_srtp.self_salt);
  assert.equal(toHex(self.authKey), K.e2e_srtp.self_authKey);
  assert.throws(() => voip.deriveE2eKeys(Buffer.alloc(31), I.peerLid), RangeError);
});

test('E2E RTP IV and payload cipher round-trip', () => {
  const keys = voip.deriveE2eKeys(hex(I.callKey), I.peerLid);
  assert.equal(toHex(voip.buildE2eRtpIv(keys.salt, I.ssrc, I.roc, I.seq)), K.e2e_srtp.rtpIv);
  const ct = voip.cryptPayload(keys, I.ssrc, I.seq, I.roc, hex(I.payload));
  assert.equal(toHex(ct), K.e2e_srtp.cipher_out);
  assert.equal(toHex(voip.cryptPayload(keys, I.ssrc, I.seq, I.roc, ct)), I.payload);
});

test('WARP MI tag: compute, append and reject tampering', () => {
  const key = hex(K.e2e_srtp.peer_authKey);
  const packet = hex(I.samplePacket);
  const tag = voip.computeWarpMiTag(key, packet, I.roc);
  assert.equal(toHex(tag), K.e2e_srtp.warp_mi_tag4);
  assert.equal(toHex(voip.appendWarpMiTag(key, packet, I.roc)), I.samplePacket + K.e2e_srtp.warp_mi_tag4);
  assert.equal(voip.verifyWarpMiTag(key, packet, I.roc, tag), true);
  const bad = Buffer.from(tag); bad[0] ^= 0x80;
  assert.equal(voip.verifyWarpMiTag(key, packet, I.roc, bad), false);
  assert.equal(voip.verifyWarpMiTag(key, packet, I.roc + 1, tag), false, 'wrong ROC');
  assert.equal(voip.verifyWarpMiTag(key, packet, I.roc, tag.subarray(0, 3)), false, 'truncated');
  assert.equal(voip.verifyWarpMiTag(key, packet, I.roc, Buffer.alloc(0), 0), false, 'empty');
  assert.equal(voip.verifyWarpMiTag(key, packet, I.roc, Buffer.alloc(21), 21), false, 'oversized');
  assert.equal(voip.audioPiggybackExtension(0, true), null);
  assert.equal(voip.audioPiggybackExtension(2, false), null);
  assert.equal(voip.audioPiggybackExtension(2, true), 0x30010000);
});

test('hop-by-hop SRTP: uplink key, libsrtp expansion, AES-ICM', () => {
  const H = K.hbh_srtp;
  assert.equal(toHex(voip.deriveHbhUplinkKey(hex(I.hbhKey))), H.uplinkKey30);
  const keying = voip.hbhUplinkKeying(hex(I.hbhKey));
  assert.equal(toHex(keying.masterKey), H.masterKey);
  assert.equal(toHex(keying.masterSalt), H.masterSalt);
  const s = voip.expandLibsrtpSessionKeys(keying);
  assert.equal(toHex(s.sessionKey), H.sessionKey);
  assert.equal(toHex(s.sessionSalt), H.sessionSalt);
  assert.equal(toHex(s.authKey), H.authKey);
  const index = (BigInt(I.roc) << 16n) | BigInt(I.seq);
  assert.equal(toHex(voip.buildRtpIcmNonce(I.ssrc, index)), H.rtpIcmNonce);
  const ct = voip.cryptHbhRtpPayload(s, I.ssrc, index, hex(I.payload));
  assert.equal(toHex(ct), H.cipher_out);
  assert.equal(toHex(voip.cryptHbhRtpPayload(s, I.ssrc, index, ct)), I.payload);
  assert.throws(() => voip.deriveHbhUplinkKey(Buffer.alloc(29)), RangeError);
});

test('SRTCP protect / unprotect round-trip and tamper rejection', () => {
  const keys = voip.deriveE2eSrtcpKeys(hex(I.callKey), I.selfLid);
  const sr = voip.buildSenderReport(I.ssrc, { packetsSent: 5, octetsSent: 600, rtpTimestamp: 1600 }, 1718000000000);
  const p = voip.protectSrtcp(keys, I.ssrc, 3, sr);
  assert.equal(p.length, sr.length + voip.SRTCP_TRAILER_LEN);
  const back = voip.unprotectSrtcp(keys, I.ssrc, p);
  assert.ok(back);
  assert.equal(back!.index, 3);
  assert.equal(toHex(back!.rtcp), toHex(sr));
  const bad = Buffer.from(p); bad[10] ^= 1;
  assert.equal(voip.unprotectSrtcp(keys, I.ssrc, bad), null);
});

test('RTP headers, wire-size estimate and classifiers', () => {
  const speech = voip.encodeRtpHeader({ marker: true, payloadType: 120, sequenceNumber: 1, timestamp: 0, ssrc: I.ssrc });
  assert.equal(toHex(speech), K.rtp.speechHeader16);
  const dtx = voip.encodeRtpHeader({ marker: false, payloadType: 120, sequenceNumber: 2, timestamp: 320, ssrc: I.ssrc, extensionWord: 0x30010000 });
  assert.equal(toHex(dtx), K.rtp.dtxHeader20);
  assert.equal(voip.estimateSrtpWireBytes(hex(I.payload)), K.rtp.estimateSpeech12);
  assert.equal(voip.estimateSrtpWireBytes(Buffer.from([0x10])), K.rtp.estimateDtx1);
  assert.equal(voip.estimateSrtpWireBytes(voip.OPUS_PRIMING_FRAME_2), K.rtp.estimatePriming2);
  assert.ok(voip.isDtxPayload(Buffer.from([0x10])) && voip.isDtxPayload(Buffer.from([0x90])) && !voip.isDtxPayload(Buffer.alloc(0)));
  assert.ok(voip.isPrimingPayload(voip.OPUS_PRIMING_FRAME_1) && !voip.isPrimingPayload(Buffer.from([0x12, 0x36])));
  assert.ok(voip.isMlowSpeechPayload(Buffer.alloc(20, 0x48)) && !voip.isMlowSpeechPayload(Buffer.alloc(4, 0x48)));
  assert.ok(voip.isWhatsappAudioPayloadType(120) && voip.isWhatsappAudioPayloadType(121) && !voip.isWhatsappAudioPayloadType(96));
  const parsed = voip.parseRtpHeader(dtx);
  assert.deepEqual(parsed, { marker: false, payloadType: 120, sequenceNumber: 2, timestamp: 320, ssrc: I.ssrc, extensionWord: null });
  assert.equal(voip.rtpHeaderLength(dtx), 20);
  assert.equal(voip.parseRtpHeader(Buffer.alloc(11)), null);
});

test('RTP stream: sequence, timestamp and marker latch', () => {
  const s = new voip.RtpStream(0xabcd, 320);
  const p0 = s.nextPacket(voip.OPUS_PRIMING_FRAME_2);
  assert.deepEqual([p0.sequenceNumber, p0.timestamp, p0.marker], [1, 0, false]);
  const d1 = s.nextPacket(Buffer.from([0x10]));
  assert.deepEqual([d1.sequenceNumber, d1.timestamp, d1.marker, d1.extensionWord], [2, 320, false, 0x30010000]);
  const sp = s.nextPacket(Buffer.alloc(40, 0x48));
  assert.deepEqual([sp.sequenceNumber, sp.timestamp, sp.marker], [3, 640, true]);
  assert.equal(s.nextPacket(Buffer.alloc(40, 0x48)).marker, false);
});

test('RTCP compact reports and sender report', () => {
  assert.equal(toHex(voip.buildCompactRtcp208(I.ssrc, K.rtcp.remoteSsrc)), K.rtcp.compact208);
  assert.equal(toHex(voip.buildCompactRtcp209(I.ssrc)), K.rtcp.compact209);
  assert.equal(toHex(voip.buildSenderReport(I.ssrc, K.rtcp.stats, K.rtcp.nowMs)), K.rtcp.senderReport);
  assert.ok(voip.isRtcpPacket(hex(K.rtcp.senderReport)));
  assert.equal(voip.rtcpSenderSsrc(hex(K.rtcp.compact209)), I.ssrc);
});

test('participant SSRCs derive from call id and LID', () => {
  assert.equal(voip.deriveParticipantSsrc(I.callId, I.peerLid, 0), K.voip_crypto.ssrc_slot0);
  assert.equal(voip.deriveParticipantSsrc(I.callId, I.peerLid, 1), K.voip_crypto.ssrc_slot1);
  const all = voip.deriveRelayStreamSsrcs(I.callId, I.peerLid);
  assert.equal(all.length, 9);
  assert.equal(all[0], K.voip_crypto.ssrc_slot0);
});

test('relay packet classification', () => {
  assert.equal(voip.classifyRelayPacket(hex(K.stun.ping)), 'stun');
  assert.equal(voip.classifyRelayPacket(hex(K.rtcp.senderReport)), 'rtcp');
  assert.equal(voip.classifyRelayPacket(hex(K.rtp.speechHeader16)), 'rtp');
  assert.equal(voip.classifyRelayPacket(Buffer.from([0x80])), 'other');
});

test('STUN: CRC-32, endpoint, MI, fingerprint, allocate and ping', () => {
  const S = K.stun;
  const tx = hex(S.tx);
  assert.equal(voip.crc32(Buffer.from('abc')), S.crc32_abc);
  assert.equal(toHex(voip.stunAttr(0x4000, hex(S.relayToken))), S.attr_token);
  const ep = voip.encodeXorRelayEndpoint('157.240.226.133', 3478);
  assert.equal(toHex(ep!), S.xorEndpoint);
  assert.equal(voip.encodeXorRelayEndpoint('1.2.3', 1), null);
  assert.equal(voip.encodeXorRelayEndpoint('1.2.3.999', 1), null);
  assert.equal(toHex(voip.nativeSenderSubscription(I.ssrc)), S.nativeSenderSub);
  const attrs = voip.stunAttr(voip.STUN_ATTR.relayToken, hex(S.relayToken));
  assert.equal(toHex(voip.encodeStunRequest(voip.STUN_MSG.allocateRequest, tx, attrs, hex(S.miKey), false)), S.minimalMi);
  assert.equal(toHex(voip.encodeStunRequest(voip.STUN_MSG.allocateRequest, tx, attrs, hex(S.miKey), true)), S.withFp);
  assert.equal(toHex(voip.buildWebAllocateRequest(tx, hex(S.relayToken), ep!, hex(S.miKey))), S.wasmAllocate);
  assert.equal(toHex(voip.buildWhatsappPing(tx)), S.ping);
});

test('STUN: derived stream descriptors reproduce the Web template shape', () => {
  // The template carries SSRCs; re-encoding the same SSRCs must give the same bytes.
  const tpl = voip.WEB_STREAM_DESCRIPTORS_TEMPLATE;
  const ssrcs: number[] = [];
  let off = 0;
  while (off < tpl.length) {
    const len = tpl[off + 1];
    const inner = tpl.subarray(off + 2, off + 2 + len);
    let i = 0; let ssrc = 0;
    while (i < inner.length) {
      const tag = inner[i++];
      let v = 0n; let shift = 0n;
      for (;;) { const b = inner[i++]; v |= BigInt(b & 0x7f) << shift; shift += 7n; if (!(b & 0x80)) break; }
      if (tag >> 3 === 3) ssrc = Number(v);
    }
    ssrcs.push(ssrc);
    off += 2 + len;
  }
  assert.equal(ssrcs.length, 9);
  assert.equal(toHex(voip.webStreamDescriptors(ssrcs)), toHex(tpl));
});

test('STUN parsers', () => {
  const S = K.stun;
  const tx = hex(S.tx);
  const pong = Buffer.from(voip.buildWhatsappPing(tx)); pong.writeUInt16BE(0x0802, 0);
  assert.ok(voip.isWhatsappPong(pong, tx));
  assert.ok(voip.isWhatsappPong(pong));
  assert.ok(!voip.isWhatsappPong(pong, Buffer.alloc(12)));
  const attrs = voip.parseStunAttributes(hex(S.withFp));
  assert.deepEqual(attrs.map((a) => a.type), [0x4000, 0x0008, 0x8028]);
  assert.equal(toHex(attrs[0].value), S.relayToken);
  const ok = Buffer.from(pong); ok.writeUInt16BE(0x0103, 0);
  assert.ok(voip.isAllocateOrBindingSuccess(ok));
  const err = Buffer.concat([voip.buildWhatsappPing(tx), voip.stunAttr(0x0009, Buffer.from([0, 0, 4, 1]))]);
  err.writeUInt16BE(0x0113, 0); err.writeUInt16BE(8, 2);
  assert.ok(voip.isAllocateError(err));
  assert.equal(voip.parseStunErrorCode(err), 401);
  assert.equal(voip.parseStunErrorCode(ok), -1);
});

test('media pipeline: protect on one side, unprotect on the other', () => {
  const callKey = hex(I.callKey);
  const alice = new voip.MediaPipeline({ callKey, selfJid: I.selfLid, peerJid: I.peerLid, ssrc: 0x11111111, samplesPerPacket: 960 });
  const bob = new voip.MediaPipeline({ callKey, selfJid: I.peerLid, peerJid: I.selfLid, ssrc: 0x22222222, samplesPerPacket: 960 });
  const frames = [voip.OPUS_PRIMING_FRAME_2, Buffer.from([0x10]), Buffer.alloc(40, 0x48), Buffer.alloc(41, 0x49)];
  for (const f of frames) {
    const pkt = alice.protectAudio(f);
    const got = bob.unprotectAudio(pkt);
    assert.ok(got, 'packet authenticates');
    assert.equal(toHex(got!.payload), toHex(f));
    assert.equal(got!.header.ssrc, 0x11111111);
  }
  assert.deepEqual(alice.senderStats(), { packetsSent: 4, octetsSent: 5 + 1 + 40 + 41, rtpTimestamp: 2880 });
  // tampered or foreign packets are rejected
  const pkt = alice.protectAudio(Buffer.alloc(30, 0x48));
  const bad = Buffer.from(pkt); bad[bad.length - 6] ^= 1;
  assert.equal(bob.unprotectAudio(bad), null);
  assert.equal(alice.unprotectAudio(pkt), null, 'own packet does not verify under the peer key');
  assert.ok(bob.unprotectAudio(pkt), 'a rejected packet did not desync the receiver');
});

test('media pipeline survives a 16-bit sequence wrap (ROC)', () => {
  const callKey = hex(I.callKey);
  const tx = new voip.MediaPipeline({ callKey, selfJid: I.selfLid, peerJid: I.peerLid, ssrc: 1, samplesPerPacket: 960 });
  const rx = new voip.MediaPipeline({ callKey, selfJid: I.peerLid, peerJid: I.selfLid, ssrc: 2, samplesPerPacket: 960 });
  let last: ReturnType<voip.MediaPipeline['unprotectAudio']> = null;
  for (let i = 0; i < 65540; i++) {
    const frame = Buffer.from([0x48, i & 0xff, (i >> 8) & 0xff, ...Buffer.alloc(20)]);
    const pkt = tx.protectAudio(frame);
    if (i < 65530 && i % 4096 !== 0) continue; // only verify near the wrap (and a few along the way)
    last = rx.unprotectAudio(pkt);
    assert.ok(last, `packet ${i} authenticates`);
    assert.equal(last!.payload[1], i & 0xff);
  }
  assert.equal(last!.header.sequenceNumber, 65540 & 0xffff);
});
