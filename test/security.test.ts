/**
 * What a hostile contact can send: each test is an attack published against
 * Baileys (GHSA-j837-5w38-8ccf, GHSA-mpch-h3qj-2v56, GHSA-cwvh-p3gm-x27q).
 * Re-send requests (GHSA-mchp-4q3r-rw7m) are in receive-engine.test.ts.
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';

const wire = vi.hoisted(() => ({ ws: null as any }));
vi.mock('../src/engine/Socket/Client/index.js', async () => {
  const { AbstractSocketClient } = await import('../src/engine/Socket/Client/types.js') as any;
  return {
    WebSocketClient: class extends AbstractSocketClient {
      isOpen = true; isClosed = false; isClosing = false; isConnecting = false;
      constructor(...args: any[]) { super(...args); wire.ws = this; }
      connect() {}
      async close() { this.isOpen = false; this.isClosed = true; }
      send(_data: unknown, cb: () => void) { cb(); }
    }
  };
});
// Frames as plain objects: what matters here is what happens after decryption.
vi.mock('../src/engine/Utils/noise-handler.js', () => ({
  makeNoiseHandler: () => ({
    encodeFrame: (data: Uint8Array) => data, encrypt: (d: unknown) => d, decrypt: (d: unknown) => d, authenticate() {}, mixIntoKey() {},
    finishInit: async () => {}, processHandshake: () => Buffer.alloc(0),
    decodeFrame: async (frames: any, onFrame: (frame: any) => void) => { for (const frame of frames) onFrame(frame); }
  })
}));

const { makeWASocket, initAuthCreds } = await import('../src/engine/index.js') as any;
// @ts-ignore engine JS module
const { downloadContentFromMessage, encryptedStream, getUrlFromDirectPath } = await import('../src/engine/Utils/messages-media.js');
// @ts-ignore engine JS module
const { assertPublicHttpUrl } = await import('../src/engine/Utils/link-preview.js');

const logger: any = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } };
const collect = async (stream: AsyncIterable<Buffer>) => { const out: Buffer[] = []; for await (const c of stream) out.push(c); return Buffer.concat(out); };

let server: http.Server | undefined;
let sock: any;
afterEach(async () => { server?.close(); server = undefined; await sock?.end(undefined); sock = undefined; });

/** Every https connection lands on a local server, and where it wanted to go is noted. */
async function network(handler: http.RequestListener) {
  server = http.createServer(handler);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const hosts: string[] = [];
  class Agent extends https.Agent {
    override createConnection(opts: any) { hosts.push(opts.host); return net.connect((server!.address() as AddressInfo).port, '127.0.0.1') as any; }
  }
  return { agent: new Agent(), hosts };
}

test('a message cannot choose the server its file is downloaded from', async () => {
  const { agent, hosts } = await network((_req, res) => res.end(Buffer.alloc(32)));
  const get = (media: object) => downloadContentFromMessage({ mediaKey: Buffer.alloc(32), ...media }, 'image', { options: { agent } as any });
  for (const url of [
    'https://evil.example/x', 'http://mmg.whatsapp.net/x', 'https://mmg.whatsapp.net:8443/x', 'https://user:pass@mmg.whatsapp.net/x',
    'https://mmg.whatsapp.net.evil.example/x', 'https://evilwhatsapp.net/x', 'http://169.254.169.254/latest/meta-data', 'file:///etc/passwd'
  ]) await expect(get({ url }), url).rejects.toMatchObject({ output: { statusCode: 400 } });
  for (const directPath of ['@evil.example/x', '.evil.example/x', ':8443/x', '//evil.example/x', 'x']) {
    expect(() => getUrlFromDirectPath(directPath), directPath).toThrow(/Invalid media/);
    await expect(get({ directPath, url: 'https://mmg.whatsapp.net/x' }), directPath).rejects.toMatchObject({ output: { statusCode: 400 } });
  }
  expect(hosts).toEqual([]);
});

test('nor can WhatsApp\'s own servers send the download elsewhere', async () => {
  const { agent, hosts } = await network((_req, res) => { res.writeHead(302, { location: 'https://evil.example/x' }); res.end(); });
  await expect(downloadContentFromMessage({ mediaKey: Buffer.alloc(32), directPath: '/x' }, 'image', { options: { agent } as any })).rejects.toThrow(/redirect is not allowed/);
  expect(hosts).toEqual(['mmg.whatsapp.net']);
});

test('a file changed on the way is an error, not a file', async () => {
  const enc = await encryptedStream(crypto.randomBytes(50_000), 'image', {});
  const body = fs.readFileSync(enc.encFilePath);
  fs.rmSync(enc.encFilePath);
  let served = body;
  const { agent } = await network((_req, res) => res.end(served));
  const get = async () => collect(await downloadContentFromMessage({ mediaKey: enc.mediaKey, directPath: '/x' }, 'image', { options: { agent } as any }));
  expect(await get()).toHaveLength(50_000);
  served = Buffer.from(body);
  served[1000]! ^= 1; // decrypts to garbage in the middle, padding still valid
  await expect(get()).rejects.toThrow();
  served = Buffer.concat([body.subarray(0, -10), Buffer.alloc(10)]);
  await expect(get()).rejects.toThrow();
});

test('a malformed stanza or a listener that throws does not take the process down', async () => {
  const crashes: unknown[] = [];
  const note = (err: unknown) => crashes.push(err);
  process.on('unhandledRejection', note);
  process.on('uncaughtException', note);
  try {
    sock = makeWASocket({ auth: { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } }, logger });
    const from = '5491100000001@s.whatsapp.net';
    const seen: string[] = [];
    sock.ev.on('presence.update', ({ presences }: any) => seen.push(presences[from].lastKnownPresence));
    wire.ws.on('CB:presence', () => { throw new Error('a listener of the application'); });
    wire.ws.on('CB:presence', async () => { throw new Error('an async one'); });
    const arrive = (...frames: unknown[]) => wire.ws.emit('message', frames);
    arrive({ tag: 'chatstate', attrs: { from }, content: [] });
    arrive({ tag: 'chatstate', attrs: { from } });
    arrive({ tag: 'chatstate', attrs: { from }, content: Buffer.from('x') });
    arrive({ tag: 'chatstate', attrs: { from }, content: [{ tag: 'composing' }] });
    arrive({ tag: 'message', attrs: {} }, { tag: 'receipt', attrs: {} }, { tag: 'notification', attrs: {} }, { tag: 'call', attrs: {} }, { tag: 'ack', attrs: {} }, { tag: 'status', attrs: {} });
    // what comes behind them, in the same chunk too, still arrives
    arrive({ tag: 'presence', attrs: { from } }, { tag: 'chatstate', attrs: { from }, content: [{ tag: 'paused', attrs: {} }] });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(['composing', 'available', 'available']);
    expect(crashes).toEqual([]);
  } finally {
    process.off('unhandledRejection', note);
    process.off('uncaughtException', note);
  }
});

test('a link preview does not reach the local network', async () => {
  for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.8/admin', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data', 'http://0.0.0.0/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'file:///etc/passwd', 'ftp://example.com/']) {
    await expect(assertPublicHttpUrl(url), url).rejects.toThrow(/public address|http or https/);
  }
  expect(await assertPublicHttpUrl('https://93.184.215.14/')).toBe('93.184.215.14');
});
