// What a newcomer runs into first: replying, being told to wait, a handler that throws.
import { expect, test, vi } from 'vitest';
import { Line, LineManager, SendGuard } from '../src';
import { fakeTransport, tick, tmpDir } from './helpers';

const from = '5491100000002@s.whatsapp.net';
const incoming = (text: string) => ({ type: 'notify' as const, messages: [{ key: { id: 'IN' + Math.random(), remoteJid: from }, message: { conversation: text } }] });

async function openLine(opts = {}) {
  const transport = { ...fakeTransport(), simulated: true };
  const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null, ...opts });
  await line.start();
  const conn = transport.conns[0]!;
  conn.open();
  return { line, conn };
}

test('send() takes a plain text; reply() quotes and answers in the same chat', async () => {
  const { line, conn } = await openLine();
  const send = vi.spyOn(conn, 'send');
  await line.send(from, 'hola');
  expect(send).toHaveBeenLastCalledWith(from, { text: 'hola' }, undefined);
  const msg = incoming('x').messages[0]!;
  await line.reply(msg, 'pong');
  expect(send).toHaveBeenLastCalledWith(from, { text: 'pong' }, { quoted: msg });
  await expect(line.reply({ key: {} }, 'x')).rejects.toThrow(/remoteJid/);
  await line.stop();
});

test('wait: a block that lifts by itself is waited out, within the budget', async () => {
  const { line, conn } = await openLine({ sendGuard: new SendGuard({ limits: { reconnectWarmupMs: 80, warmupMs: 80 } }) });
  conn.emit('messages', incoming('hola'));
  await expect(line.send(from, 'ya')).rejects.toMatchObject({ code: 'LINE_WARMUP' });
  await expect(line.send(from, 'ya', { wait: 5 })).rejects.toMatchObject({ code: 'LINE_WARMUP' });
  await line.send(from, 'ahora sí', { wait: 5000 });
  expect(conn.sent).toHaveLength(1);
  // no retryInMs: waiting would not help, it fails at once
  await expect(line.send('5491100000099', 'hola', { wait: true })).rejects.toMatchObject({ code: 'NOT_A_REPLY' });
  await line.stop();
});

test('wait: gives up if the line is stopped meanwhile', async () => {
  const { line, conn } = await openLine({ sendGuard: new SendGuard({ limits: { reconnectWarmupMs: 60, warmupMs: 60 } }) });
  conn.emit('messages', incoming('hola'));
  const sending = line.send(from, 'tarde', { wait: true });
  sending.catch(() => {});
  await line.stop();
  await expect(sending).rejects.toMatchObject({ code: 'LINE_OFFLINE' });
});

test('an async handler that fails becomes a HANDLER_FAILED warning, on the line or the manager', async () => {
  const boom = new Error('db down');
  for (const where of ['line', 'manager'] as const) {
    const transport = { ...fakeTransport(), simulated: true };
    const manager = new LineManager({ transport, authRoot: tmpDir() });
    const line = manager.add('L1');
    await manager.startAll();
    transport.conns[0]!.open();
    const warnings: any[] = [];
    manager.on('warn', (l, w) => warnings.push([l.id, w]));
    if (where === 'line') line.on('message', async () => { throw boom; });
    else manager.on('message', async () => { throw boom; });
    transport.conns[0]!.emit('messages', incoming('x'));
    await tick();
    expect(warnings).toEqual([['L1', { code: 'HANDLER_FAILED', event: 'message', error: boom }]]);
    expect(line.state).toBe('open');
    await manager.stopAll();
  }
});

test('with nobody listening to warnings, a failed handler stays an uncaught error', async () => {
  const boom = new Error('db down');
  const nextTick = vi.spyOn(process, 'nextTick');
  const thrown = () => nextTick.mock.calls.map(([fn]) => String(fn)).filter((s) => /throw/.test(s));
  nextTick.mockImplementation(((fn: () => void) => { if (!/throw/.test(String(fn))) queueMicrotask(fn); }) as any);
  try {
    const transport = { ...fakeTransport(), simulated: true };
    const manager = new LineManager({ transport, authRoot: tmpDir() });
    const line = manager.add('L1');
    await manager.startAll();
    transport.conns[0]!.open();
    line.on('message', async () => { throw boom; });
    transport.conns[0]!.emit('messages', incoming('x'));
    await tick();
    expect(thrown()).toHaveLength(1);
    await manager.stopAll();
  } finally {
    nextTick.mockRestore();
  }
});
