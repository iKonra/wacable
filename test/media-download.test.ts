// Downloading what people send, and through which network it goes.
import { afterEach, expect, test } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { LineManager } from '../src';
import { createFakeWhatsApp } from '../src/testing';
// @ts-ignore engine JS module
import { downloadContentFromMessage, encryptedStream, getHttpStream } from '../src/engine/Utils/messages-media.js';
// @ts-ignore engine JS module
import { downloadHistory } from '../src/engine/Utils/history.js';

let server: http.Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

/** A stand-in for a proxy: every connection lands on a local server, and is noted. */
async function proxied(handler: http.RequestListener) {
  server = http.createServer(handler);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const hosts: string[] = [];
  class Agent extends https.Agent {
    override createConnection(opts: any) {
      hosts.push(opts.host);
      return net.connect((server!.address() as AddressInfo).port, '127.0.0.1') as any;
    }
  }
  return { agent: new Agent(), hosts };
}

const collect = async (stream: AsyncIterable<Buffer>) => { const out: Buffer[] = []; for await (const c of stream) out.push(c); return Buffer.concat(out); };

test('a media download goes through the line agent, redirects included, and decrypts', async () => {
  const plain = crypto.randomBytes(100_000);
  const enc = await encryptedStream(plain, 'image', {});
  const body = fs.readFileSync(enc.encFilePath);
  fs.rmSync(enc.encFilePath);
  const { agent, hosts } = await proxied((req, res) => {
    if (req.url!.startsWith('/first')) { res.writeHead(302, { location: 'https://media.whatsapp.net/second' }); res.end(); } else res.end(body);
  });
  const stream = await downloadContentFromMessage({ mediaKey: enc.mediaKey, url: 'https://mmg.whatsapp.net/first' }, 'image', { options: { agent } as any });
  expect((await collect(stream)).equals(plain)).toBe(true);
  expect(hosts).toEqual(['mmg.whatsapp.net', 'media.whatsapp.net']);
});

test('history sync uses the agent too', async () => {
  const { agent, hosts } = await proxied((_req, res) => { res.writeHead(404); res.end(); });
  await expect(downloadHistory({ mediaKey: Buffer.alloc(32), directPath: '/v/x' }, { agent } as any)).rejects.toMatchObject({ output: { statusCode: 404 } });
  expect(hosts).toHaveLength(1);
});

test('a download cut half way fails instead of hanging', async () => {
  const { agent } = await proxied((_req, res) => { res.writeHead(200, { 'content-length': '1000' }); res.write(Buffer.alloc(160)); setTimeout(() => res.destroy(), 20); });
  const stream = await downloadContentFromMessage({ mediaKey: Buffer.alloc(32), url: 'https://mmg.whatsapp.net/x' }, 'image', { options: { agent } as any });
  await expect(collect(stream)).rejects.toThrow();
});

test('files you send from your own URLs do not go through the proxy', async () => {
  const { agent, hosts } = await proxied((_req, res) => res.end('mine'));
  const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/logo.png`;
  expect((await collect(await getHttpStream(url, { agent } as any))).toString()).toBe('mine');
  expect(hosts).toEqual([]);
});

test('line.downloadMedia() returns what the user sent', async () => {
  const wa = createFakeWhatsApp();
  const bot = new LineManager({ ...wa.options() });
  bot.add('bot');
  await bot.startAll();
  bot.on('message', async (line, msg) => {
    const file = await line.downloadMedia(msg);
    await line.reply(msg, `${Object.keys(msg.message!)[0]} ${file.length} ${msg.message!.imageMessage.caption}`);
  });
  await wa.user('5491100000001').ask({ image: Buffer.alloc(1234), caption: 'mirá' }, 'imageMessage 1234 mirá');
  expect(bot.get('bot')!.socket).toBeNull(); // nothing behind the fake
  await bot.stopAll();
  await expect(bot.get('bot')!.downloadMedia({ key: {} })).rejects.toMatchObject({ code: 'LINE_OFFLINE' });
  wa.close();
});
