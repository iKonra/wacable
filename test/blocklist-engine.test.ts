/**
 * The engine's block request, run against a stubbed socket: the server does
 * not notify the device that made the change, so the engine reports it itself.
 */
import { EventEmitter } from 'node:events';
import { beforeEach, expect, test, vi } from 'vitest';

const LID = '123456789@lid';
const PN = '5491100000002@s.whatsapp.net';
const state = vi.hoisted(() => ({ ev: null as any, query: null as any }));

vi.mock('../src/engine/Socket/socket.js', () => ({
  makeSocket: () => ({
    ev: state.ev,
    ws: new EventEmitter(),
    query: (node: unknown) => state.query(node),
    authState: { creds: {}, keys: {} },
    signalRepository: {
      lidMapping: {
        getLIDForPN: async (pn: string) => (pn === PN ? LID : null),
        getPNForLID: async (lid: string) => (lid === LID ? PN : null)
      }
    },
    registerSocketEndHandler: () => {},
    registerConnectionEndHandler: () => {}
  })
}));

const { makeChatsSocket } = await import('../src/engine/Socket/chats.js');

let updates: unknown[];
let sent: any[];
beforeEach(() => {
  updates = [];
  sent = [];
  state.ev = Object.assign(new EventEmitter(), { createBufferedFunction: (fn: unknown) => fn });
  state.ev.on('blocklist.update', (u: unknown) => updates.push(u));
  state.query = async (node: unknown) => { sent.push(node); };
});

const open = () => makeChatsSocket({ logger: { info() {}, warn() {}, debug() {}, trace() {}, error() {} } } as any);

test('a block or unblock made here is reported with the id the block list uses', async () => {
  const sock = open();
  await sock.updateBlockStatus(PN, 'block');
  await sock.updateBlockStatus(PN, 'unblock');
  await sock.updateBlockStatus(LID, 'block');
  expect(sent.map((n) => n.content[0].attrs)).toEqual([
    { action: 'block', jid: LID, pn_jid: PN },
    { action: 'unblock', jid: LID },
    { action: 'block', jid: LID, pn_jid: PN }
  ]);
  expect(updates).toEqual([
    { blocklist: [LID], type: 'add' },
    { blocklist: [LID], type: 'remove' },
    { blocklist: [LID], type: 'add' }
  ]);
});

test('nothing is reported until the server confirms, nor when it refuses', async () => {
  const sock = open();
  let confirm!: () => void;
  state.query = () => new Promise<void>((resolve) => { confirm = resolve; });
  const pending = sock.updateBlockStatus(LID, 'unblock');
  await new Promise((r) => setImmediate(r));
  expect(updates).toEqual([]);
  confirm();
  await pending;
  expect(updates).toHaveLength(1);

  state.query = async () => { throw new Error('refused'); };
  await expect(sock.updateBlockStatus(LID, 'block')).rejects.toThrow('refused');
  expect(updates).toHaveLength(1);
});
