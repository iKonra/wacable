import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConnectOptions, Connection, ConnStatus, Transport, WaMessage } from '../src/transport/transport';

export function tmpDir(prefix = 'wacable-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Close error with a status code and the server node, as the engine produces it. */
export function boom(statusCode: number, message = 'Connection Closed', data?: unknown): Error {
  return Object.assign(new Error(message), { output: { statusCode }, data });
}

export interface FakeConnection extends Connection {
  opts: ConnectOptions;
  sent: WaMessage[];
  presences: string[];
  /** block / unblock calls, in order */
  blocks: Array<{ jid: string; action: 'block' | 'unblock' }>;
  /** server-side block list the fake reports */
  blocked: Set<string>;
  /** declined calls */
  rejectedCalls: Array<{ callId: string; from: string }>;
  open(me?: { id: string }): void;
  close(err: unknown): void;
}

export type FakeTransport = Transport & { conns: FakeConnection[] };

/** In-memory transport for driving Line in tests. */
export function fakeTransport(fake: { extend?: (conn: FakeConnection) => void } = {}): FakeTransport {
  const conns: FakeConnection[] = [];
  let n = 0;
  return {
    name: 'fake',
    bundledVersion: [2, 3000, 1],
    createCreds: () => ({ noiseKey: { k: Buffer.from('n') }, signedIdentityKey: { k: Buffer.from('s') }, registrationId: ++n }),
    reviveKey: (_t, v) => v,
    conns,
    async connect(opts) {
      const c = new EventEmitter() as FakeConnection;
      let status: ConnStatus = 'connecting';
      Object.assign(c, {
        opts,
        sent: [] as WaMessage[],
        presences: [] as string[],
        blocks: [] as Array<{ jid: string; action: 'block' | 'unblock' }>,
        blocked: new Set<string>(),
        rejectedCalls: [] as Array<{ callId: string; from: string }>,
        status: () => status,
        ping: async () => {},
        requestOfflineBatch: async () => {},
        send: async (jid: string, content: { text?: string }) => {
          const msg: WaMessage = { key: { remoteJid: jid, id: 'OUT' + c.sent.length, fromMe: true }, message: { conversation: content.text } };
          c.sent.push(msg);
          return msg;
        },
        presence: async (_jid: string, type: string) => { c.presences.push(type); },
        read: async () => {},
        requestPairingCode: async () => 'ABCD1234',
        end: () => { if (status !== 'closed') { status = 'closed'; c.emit('close', new Error('Connection Closed')); } },
        logout: async () => {},
        updateBlock: async (jid: string, action: 'block' | 'unblock') => {
          c.blocks.push({ jid, action });
          if (action === 'block') c.blocked.add(jid); else c.blocked.delete(jid);
        },
        fetchBlocklist: async () => [...c.blocked],
        rejectCall: async (callId: string, from: string) => { c.rejectedCalls.push({ callId, from }); },
        open: (me = { id: '5490000000001:1@s.whatsapp.net' }) => { status = 'open'; c.emit('open', { me }); },
        close: (err: unknown) => { status = 'closed'; c.emit('close', err); }
      });
      if (fake.extend) fake.extend(c);
      conns.push(c);
      return c;
    }
  };
}

export const tick = () => new Promise<void>((r) => setImmediate(r));
