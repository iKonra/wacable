// SCTP: CRC-32C vectors and a client/server pair over an in-memory lossy link.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { SctpAssociation, crc32c, PPID } from '../src/voip';

test('CRC-32C vectors (RFC 3720 B.4)', () => {
  assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283);
  assert.equal(crc32c(Buffer.alloc(32, 0)), 0x8a9136aa);
  assert.equal(crc32c(Buffer.alloc(32, 0xff)), 0x62a8ab43);
});

type Filter = (pkt: Buffer, from: 'client' | 'server') => boolean;
const chunkType = (pkt: Buffer) => pkt[12];

function pair(filter: Filter = () => true) {
  const log: Array<{ from: 'client' | 'server'; type: number; pkt: Buffer }> = [];
  let client!: SctpAssociation, server!: SctpAssociation;
  const link = (from: 'client' | 'server') => (pkt: Buffer) => {
    log.push({ from, type: chunkType(pkt), pkt });
    if (!filter(pkt, from)) return;
    setImmediate(() => (from === 'client' ? server : client).handlePacket(pkt));
  };
  client = new SctpAssociation({ send: link('client'), role: 'client', rtoMs: 100, timeoutMs: 3000 });
  server = new SctpAssociation({ send: link('server'), role: 'server', rtoMs: 100, timeoutMs: 3000 });
  const inbox = { client: [] as Buffer[], server: [] as Buffer[] };
  client.on('message', (_s: number, _p: number, d: Buffer) => inbox.client.push(d));
  server.on('message', (_s: number, _p: number, d: Buffer) => inbox.server.push(d));
  return { client, server, inbox, log, connect: () => Promise.all([server.connect(), client.connect()]) };
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('until timed out'); await tick(5); }
}

test('handshake, messages both ways, fragmentation, empty message', async () => {
  const p = pair();
  await p.connect();
  assert.ok(p.client.established && p.server.established);
  assert.deepEqual(p.log.slice(0, 4).map((l) => [l.from, l.type]), [['client', 1], ['server', 2], ['client', 10], ['server', 11]]);
  p.client.sendMessage(0, PPID.BINARY, Buffer.from('ping'));
  p.server.sendMessage(0, PPID.BINARY, Buffer.from('pong'));
  const big = Buffer.alloc(5000).map((_, i) => i & 0xff);
  p.client.sendMessage(0, PPID.BINARY, big);
  p.client.sendMessage(0, PPID.BINARY, Buffer.alloc(0));
  await until(() => p.inbox.server.length === 3 && p.inbox.client.length === 1);
  assert.equal(p.inbox.server[0].toString(), 'ping');
  assert.ok(p.inbox.server[1].equals(big));
  assert.equal(p.inbox.server[2].length, 0);
  assert.equal(p.inbox.client[0].toString(), 'pong');
  // every packet carries the WebRTC port on both ends and a valid checksum
  for (const l of p.log) {
    assert.equal(l.pkt.readUInt16BE(0), 5000);
    const c = Buffer.from(l.pkt); c.writeUInt32LE(0, 8);
    assert.equal(crc32c(c), l.pkt.readUInt32LE(8));
  }
  p.client.close();
  p.server.close();
});

test('a lost message is skipped with FORWARD-TSN, never resent', async () => {
  let dropped = 0;
  const p = pair((pkt, from) => {
    if (from === 'client' && chunkType(pkt) === 0 && pkt.subarray(28).toString() === 'lost' && !dropped) { dropped++; return false; }
    return true;
  });
  await p.connect();
  for (const m of ['a', 'lost', 'b', 'c']) p.client.sendMessage(0, PPID.BINARY, Buffer.from(m));
  await until(() => p.inbox.server.length === 3);
  await until(() => p.log.some((l) => l.from === 'client' && l.type === 192));
  assert.deepEqual(p.inbox.server.map(String), ['a', 'b', 'c']);
  const lostSends = p.log.filter((l) => l.from === 'client' && l.type === 0 && l.pkt.subarray(28).toString() === 'lost');
  assert.equal(lostSends.length, 1, 'not retransmitted');
  // the receiver moved past the hole: a SACK with no gap blocks follows
  p.client.sendMessage(0, PPID.BINARY, Buffer.from('d'));
  p.client.sendMessage(0, PPID.BINARY, Buffer.from('e'));
  await until(() => p.inbox.server.length === 5);
  await tick(50);
  const lastSack = p.log.filter((l) => l.from === 'server' && l.type === 3).at(-1)!;
  assert.equal(lastSack.pkt.readUInt16BE(12 + 4 + 8), 0, 'no gap blocks left');
  p.client.close();
});

test('lost INIT and COOKIE-ECHO are retransmitted', async () => {
  const seen = new Set<number>();
  const p = pair((pkt, from) => {
    const t = chunkType(pkt);
    if (from === 'client' && (t === 1 || t === 10) && !seen.has(t)) { seen.add(t); return false; }
    return true;
  });
  await p.connect();
  assert.equal(p.log.filter((l) => l.type === 1).length, 2);
  assert.equal(p.log.filter((l) => l.type === 10).length, 2);
  p.client.close();
});

test('bad checksum and wrong verification tag are dropped; heartbeat is answered; abort closes', async () => {
  const p = pair();
  await p.connect();
  p.client.sendMessage(0, PPID.BINARY, Buffer.from('x'));
  await until(() => p.inbox.server.length === 1);
  const data = p.log.filter((l) => l.from === 'client' && l.type === 0).at(-1)!.pkt;

  const corrupt = Buffer.from(data); corrupt[corrupt.length - 5] ^= 1;
  const wrongTag = Buffer.from(data); wrongTag.writeUInt32BE((wrongTag.readUInt32BE(4) ^ 1) >>> 0, 4);
  wrongTag.writeUInt32LE(0, 8); wrongTag.writeUInt32LE(crc32c(wrongTag), 8);
  p.server.handlePacket(corrupt);
  p.server.handlePacket(wrongTag);
  await tick(20);
  assert.equal(p.inbox.server.length, 1);

  // a HEARTBEAT to the server, built by hand with its verification tag
  const tag = data.readUInt32BE(4);
  const hb = Buffer.alloc(12 + 4 + 8);
  hb.writeUInt16BE(5000, 0); hb.writeUInt16BE(5000, 2); hb.writeUInt32BE(tag, 4);
  hb[12] = 4; hb.writeUInt16BE(12, 14); hb.writeUInt16BE(1, 16); hb.writeUInt16BE(8, 18); hb.write('info', 20);
  hb.writeUInt32LE(crc32c(hb), 8);
  const before = p.log.length;
  p.server.handlePacket(hb);
  const ack = p.log.slice(before).find((l) => l.type === 5);
  assert.ok(ack, 'HEARTBEAT ACK sent');
  assert.equal(ack!.pkt.subarray(20, 24).toString(), 'info');

  const closed = new Promise<Error | undefined>((r) => p.server.once('close', r));
  p.client.close();
  const why = await closed;
  assert.match(String(why), /aborted/);
  assert.throws(() => p.server.sendMessage(0, PPID.BINARY, Buffer.from('late')), /not established/);
});

test('association setup times out against a silent peer', async () => {
  const a = new SctpAssociation({ send: () => {}, rtoMs: 20, timeoutMs: 150 });
  await assert.rejects(a.connect(), /timed out/);
});
