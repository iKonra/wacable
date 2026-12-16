import { expect, test } from 'vitest';
import { Line, LineManager, TimeoutError, AckError, textOf } from '../src';
import { tmpDir, fakeTransport } from './helpers';

async function openLine() {
  const transport = fakeTransport();
  const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
  await line.start();
  const conn = transport.conns[0]!;
  conn.open();
  return { line, conn, transport };
}

const incoming = (from: string, text: string, id = 'IN' + Math.random()) => ({
  type: 'notify',
  messages: [{ key: { id, remoteJid: `${from}@s.whatsapp.net` }, message: { conversation: text } }],
});

test('chat.send returns a handle whose waitForAck follows server ack → delivered → read', async () => {
  const { line, conn } = await openLine();
  const sent = await line.chat('5491100000002').send('hola', { typing: false });
  expect(sent.key.remoteJid).toBe('5491100000002@s.whatsapp.net');
  const read = sent.waitForAck('read', { timeout: 1000 });
  conn.emit('ack', { id: sent.id });
  expect(await sent.waitForAck()).toBe('server_ack');
  conn.emit('receipt', { id: sent.id, status: 'delivered' });
  expect(sent.stage).toBe('delivered');
  conn.emit('receipt', { id: sent.id, status: 'read' });
  expect(await read).toBe('read');
  // stages never go back, and an already reached stage resolves at once
  conn.emit('receipt', { id: sent.id, status: 'delivered' });
  expect(await sent.waitForAck('delivered', { timeout: 10 })).toBe('read');
  await line.stop();
});

test('a rejected message fails waitForAck with the server error', async () => {
  const { line, conn } = await openLine();
  const sent = await line.chat('5491100000002').send('hola', { typing: false });
  const wait = sent.waitForAck('delivered', { timeout: 1000 });
  conn.emit('ack', { id: sent.id, error: '463' });
  await expect(wait).rejects.toBeInstanceOf(AckError);
  await expect(wait).rejects.toMatchObject({ serverError: '463', code: 'REJECTED' });
  await line.stop();
});

test('waitForMessage filters by chat and matcher; times out with TimeoutError', async () => {
  const { line, conn } = await openLine();
  const chat = line.chat('5491100000002');
  const menu = chat.waitForMessage(/menú/i, { timeout: 1000 });
  conn.emit('messages', incoming('5491100000003', 'Menú de otro chat'));
  conn.emit('messages', incoming('5491100000002', 'hola'));
  conn.emit('messages', incoming('5491100000002', 'Este es el MENÚ'));
  expect(textOf(await menu)).toBe('Este es el MENÚ');
  const byFn = line.waitForMessage((m) => textOf(m)?.length === 3, { timeout: 1000 });
  conn.emit('messages', incoming('5491100000009', 'abc'));
  expect(textOf(await byFn)).toBe('abc');
  await expect(chat.waitForMessage('nunca', { timeout: 20 })).rejects.toBeInstanceOf(TimeoutError);
  expect(line.listenerCount('message')).toBe(0); // waiters clean up after themselves
  await line.stop();
});

test('ask sends and waits for the reply, listening before the send', async () => {
  const { line, conn } = await openLine();
  const origSend = conn.send.bind(conn);
  conn.send = async (jid: string, content: any) => {
    const msg = await origSend(jid, content);
    conn.emit('messages', incoming('5491100000002', 'respuesta inmediata')); // replies before send() even returns
    return msg;
  };
  const reply = await line.chat('5491100000002').ask('pregunta', 'respuesta', { timeout: 50, send: { typing: false } });
  expect(textOf(reply)).toBe('respuesta inmediata');
  await line.stop();
});

test('ask aborts its wait when the send fails', async () => {
  const { line } = await openLine();
  await line.stop();
  await expect(line.chat('5491100000002').ask('hola', 'x', { timeout: 5000 })).rejects.toMatchObject({ code: 'LINE_OFFLINE' });
  expect(line.listenerCount('message')).toBe(0);
});

test('waitForState and AbortSignal', async () => {
  const { line } = await openLine();
  expect(await line.waitForState('open')).toBe('open');
  const stopped = line.waitForState(['stopped', 'logged_out'], { timeout: 1000 });
  await line.stop();
  expect(await stopped).toBe('stopped');
  const controller = new AbortController();
  const wait = line.waitForMessage('x', { signal: controller.signal });
  controller.abort(new Error('cancelled'));
  await expect(wait).rejects.toThrow('cancelled');
});

test('LineManager forwards ack and receipt events', async () => {
  const transport = fakeTransport();
  const manager = new LineManager({ transport, authRoot: tmpDir(), versionStore: null });
  const line = manager.add('A');
  await line.start();
  transport.conns[0]!.open();
  const seen: string[] = [];
  manager.on('receipt', (l, r) => seen.push(`${l.id}:${r.id}:${r.status}`));
  manager.on('ack', (l, a) => seen.push(`${l.id}:${a.id}:ack`));
  transport.conns[0]!.emit('ack', { id: 'M1' });
  transport.conns[0]!.emit('receipt', { id: 'M1', status: 'read' });
  expect(seen).toEqual(['A:M1:ack', 'A:M1:read']);
  await manager.stopAll();
});

test('textOf reads captions and unwraps containers', () => {
  expect(textOf({ key: {}, message: { imageMessage: { caption: 'foto' } } } as any)).toBe('foto');
  expect(textOf({ key: {}, message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'efímero' } } } } } as any)).toBe('efímero');
  expect(textOf({ key: {}, message: { stickerMessage: {} } } as any)).toBeUndefined();
});

test('ask times out from the send, not from the call', async () => {
  const { line } = await openLine();
  const started = Date.now();
  await expect(line.chat('5491100000002').ask('hola', 'nunca', { timeout: 30 })).rejects.toBeInstanceOf(TimeoutError);
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000); // typing (≈1.2 s) + 30 ms
  expect(line.listenerCount('message')).toBe(0);
  await line.stop();
});
