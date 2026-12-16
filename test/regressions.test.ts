/**
 * Regression tests for defects found in the 0.2.0 audit. Each test failed
 * before its fix.
 */
import { describe, expect, test } from 'vitest';
import { classifyClose, describeClose, isProxyFailure, CloseReason } from '../src/core/close';
import { WacableError } from '../src/util/errors';
import { Line } from '../src';
import { tmpDir, fakeTransport, tick } from './helpers';

/** The exact error the engine builds when the WebSocket upgrade gets an HTTP error (socket.js mapWebSocketError). */
function wsUpgradeError(httpStatus: number): Error {
  const raw = new Error(`Unexpected server response: ${httpStatus}`);
  return new WacableError(`WebSocket Error (${raw.message})`, { statusCode: httpStatus, data: raw });
}

describe('close classification: HTTP errors on the WebSocket upgrade are not account verdicts', () => {
  test('a 403 from a proxy or CDN is transient, not a ban', () => {
    const info = describeClose(wsUpgradeError(403));
    expect(info.source).toBe('websocket');
    expect(classifyClose(info)).toBe(CloseReason.TRANSIENT);
  });

  test('a 401 / 402 / 405 / 411 on the upgrade is transient too', () => {
    for (const code of [401, 402, 405, 406, 411, 440, 515]) {
      expect(classifyClose(describeClose(wsUpgradeError(code))), String(code)).toBe(CloseReason.TRANSIENT);
    }
  });

  test('real server verdicts keep their meaning', () => {
    const failure = (code: number) => new WacableError('Connection Failure', { statusCode: code, data: { reason: String(code) } });
    expect(classifyClose(describeClose(failure(403)))).toBe(CloseReason.BANNED);
    expect(classifyClose(describeClose(failure(401)))).toBe(CloseReason.LOGGED_OUT);
    expect(classifyClose(describeClose(new WacableError('Intentional Logout', { statusCode: 401 })))).toBe(CloseReason.LOGGED_OUT);
    expect(classifyClose(describeClose(new WacableError('Stream Errored (restart required)', { statusCode: 515 })))).toBe(CloseReason.RESTART_REQUIRED);
  });

  test('an upgrade refused through a proxy counts as a proxy failure', () => {
    const info = describeClose(wsUpgradeError(403));
    expect(isProxyFailure({ reason: info.message, statusCode: info.statusCode, hasProxy: true, established: false, source: info.source })).toBe(true);
    expect(isProxyFailure({ reason: info.message, statusCode: info.statusCode, hasProxy: false, established: false, source: info.source })).toBe(false);
  });

  test('a Line whose upgrade gets a 403 keeps reconnecting and keeps its session', async () => {
    const transport = fakeTransport();
    const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
    await line.start();
    const banned: unknown[] = [];
    line.on('banned', (i) => banned.push(i));
    transport.conns[0]!.close(wsUpgradeError(403));
    await tick();
    expect(banned).toHaveLength(0);
    expect(line.state).toBe('reconnecting');
    await line.stop();
  });
});

describe('Line lifecycle', () => {
  test('start() after stop() reconnects (the session was kept for that)', async () => {
    const transport = fakeTransport();
    const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
    await line.start();
    transport.conns[0]!.open();
    await line.stop();
    expect(line.state).toBe('stopped');
    await line.start();
    expect(transport.conns).toHaveLength(2);
    expect(line.state).toBe('connecting');
    transport.conns[1]!.open();
    expect(line.state).toBe('open');
    await line.stop();
  });

  test('start() never revives a banned line', async () => {
    const transport = fakeTransport();
    const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
    await line.start();
    transport.conns[0]!.close(new WacableError('Connection Failure', { statusCode: 403, data: { reason: '403' } }));
    await tick();
    expect(line.state).toBe('banned');
    await line.start();
    expect(transport.conns).toHaveLength(1);
    expect(line.state).toBe('banned');
  });
});

describe('automation', () => {
  test('ask() does not leave listeners on a long-lived outer AbortSignal', async () => {
    const transport = fakeTransport();
    const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
    await line.start();
    const conn = transport.conns[0]!;
    conn.open();
    const shutdown = new AbortController();
    let added = 0;
    let removed = 0;
    const signal = shutdown.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...a: Parameters<typeof add>) => { added++; return add(...a); }) as typeof add;
    signal.removeEventListener = ((...a: Parameters<typeof remove>) => { removed++; return remove(...a); }) as typeof remove;
    const chat = line.chat('5491100000002');
    for (let i = 0; i < 5; i++) {
      const reply = chat.ask('hola', 'ok', { timeout: 1000, signal, send: { typing: false } });
      await tick();
      conn.emit('messages', { type: 'notify', messages: [{ key: { id: 'R' + i, remoteJid: '5491100000002@s.whatsapp.net' }, message: { conversation: 'ok' } }] });
      await reply;
    }
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
    await line.stop();
  });

  test('timeout: Infinity waits instead of firing at once', async () => {
    const transport = fakeTransport();
    const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
    await line.start();
    transport.conns[0]!.open();
    const ctrl = new AbortController();
    const wait = line.waitForMessage('x', { timeout: Infinity, signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 20));
    ctrl.abort(new Error('done waiting'));
    await expect(wait).rejects.toThrow('done waiting');
    await line.stop();
  });
});

describe('stale connections', () => {
  test('late events from a replaced connection are ignored', async () => {
    const transport = fakeTransport();
    const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
    await line.start();
    const first = transport.conns[0]!;
    first.open();
    first.close(new WacableError('Connection Terminated', { statusCode: 428 }));
    await tick();
    expect(line.state).toBe('reconnecting');
    await line.start(); // reconnect now instead of waiting for the backoff
    const second = transport.conns[1]!;
    second.open();
    const got: string[] = [];
    line.on('message', (m) => got.push(m.key.id!));
    first.emit('messages', { type: 'notify', messages: [{ key: { id: 'OLD', remoteJid: 'x@s.whatsapp.net' }, message: { conversation: 'x' } }] });
    first.emit('close', new WacableError('Connection Failure', { statusCode: 401, data: { reason: '401' } }));
    second.emit('messages', { type: 'notify', messages: [{ key: { id: 'NEW', remoteJid: 'x@s.whatsapp.net' }, message: { conversation: 'y' } }] });
    await tick();
    expect(got).toEqual(['NEW']);
    expect(line.state).toBe('open');
    await line.stop();
  });

  test('many lines closing at once each reschedule independently', async () => {
    const transport = fakeTransport();
    const root = tmpDir();
    const lines = Array.from({ length: 20 }, (_, i) => new Line({ id: 'L' + i, transport, authDir: `${root}/L${i}`, versionStore: null }));
    await Promise.all(lines.map((l) => l.start()));
    transport.conns.forEach((c) => c.open());
    transport.conns.forEach((c) => c.close(new WacableError('Connection Terminated', { statusCode: 428 })));
    await tick();
    expect(lines.every((l) => l.state === 'reconnecting')).toBe(true);
    await Promise.all(lines.map((l) => l.stop()));
    expect(lines.every((l) => l.state === 'stopped')).toBe(true);
  });
});
