import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { InboundJournal, type InboundJournalOptions } from '../src/journal/inbound-journal';
import { tmpDir } from './helpers';

const msg = (id) => ({ key: { id, remoteJid: '5491100000001@s.whatsapp.net', fromMe: false }, messageTimestamp: 100, message: { conversation: 'hi ' + id } });

const open: InboundJournal[] = [];
afterEach(() => { for (const j of open.splice(0)) j.close(); });

function journal(opts: InboundJournalOptions): InboundJournal {
  const j = new InboundJournal(opts);
  open.push(j);
  return j;
}

/** The process dies: no close(), its file simply stops being refreshed. */
function crash(j: InboundJournal): void {
  j.flush();
  const file = j.file!;
  (j as any)._stopHeartbeat();
  (j as any)._closeFd();
  j.started = false;
  j.file = null;
  fs.utimesSync(file, 0, 0);
}

const beat = (j: InboundJournal) => (j as any)._beat();
const files = (dir: string) => fs.readdirSync(dir).sort();

test('unfinished messages survive a crash and are replayed', () => {
  const dir = tmpDir();
  const a = journal({ dir, parts: ['store', 'webhook'] });
  a.start();
  assert.equal(a.add('L1', msg('A')), true);
  a.add('L1', msg('B'));
  a.done('L1', 'A', 'store');
  a.done('L1', 'A', 'webhook');
  a.done('L1', 'B', 'store');
  crash(a);

  const b = journal({ dir, parts: ['store', 'webhook'] });
  assert.equal(b.start().pending, 1);
  const [entry] = b.pendingFor('L1');
  assert.equal(entry.key.id, 'B');
  assert.equal(entry.parts.store, true);
  assert.equal(b.toMessage(entry).message.conversation, 'hi B');
  assert.deepEqual(files(dir), [path.basename(b.file!)], 'the dead process file was merged and removed');
});

test('a message that keeps failing is dropped after maxTries', () => {
  const dir = tmpDir();
  const a = journal({ dir, maxTries: 2 });
  a.start();
  a.add('L1', msg('X'));
  a.close();
  for (let i = 0; i < 2; i++) {
    const j = journal({ dir, maxTries: 2 });
    j.start();
    assert.equal(j.noteTry(j.pendingFor('L1')[0]), true);
    j.close();
  }
  const last = journal({ dir, maxTries: 2 });
  assert.equal(last.start().pending, 0);
});

test('replays inside one process are counted too, and stop at maxTries', () => {
  const j = journal({ dir: tmpDir(), maxTries: 2 });
  j.start();
  j.add('L1', msg('X'));
  const entry = () => j.pendingFor('L1')[0];
  assert.equal(j.noteTry(entry()), true);
  assert.equal(j.noteTry(entry()), true);
  assert.equal(j.noteTry(entry()), false, 'third replay refused');
  assert.equal(j.stats().pending, 0);
});

test('encrypts the body when asked', () => {
  const dir = tmpDir();
  const enc = (s) => Buffer.from(s).toString('hex');
  const dec = (s) => Buffer.from(s, 'hex').toString();
  const j = journal({ dir, encrypt: enc, decrypt: dec });
  j.start();
  j.add('L1', msg('E'));
  const raw = fs.readFileSync(j.file!, 'utf8');
  assert.ok(!raw.includes('hi E'));
  assert.equal(j.toMessage(j.pendingFor('L1')[0]).message.conversation, 'hi E');
});

test('without start() it does nothing', () => {
  const j = journal({ dir: tmpDir() });
  assert.equal(j.add('L1', msg('A')), false);
});

test('a message is on disk before add() returns', () => {
  const j = journal({ dir: tmpDir() });
  j.start();
  j.add('L1', msg('A'));
  assert.match(fs.readFileSync(j.file!, 'utf8'), /"k":"L1\|A"/);
});

test('a line torn by a crash mid-append does not swallow what is written after the restart', () => {
  const dir = tmpDir();
  const a = journal({ dir });
  a.start();
  a.add('L1', msg('A'));
  // crash in the middle of the next append: half a JSON line, no newline
  fs.appendFileSync(a.file!, '{"t":"in","k":"L1|B","lineId":"L1","at":1,"key":{"id":"B"},"bo');
  crash(a);
  const b = journal({ dir });
  assert.equal(b.start().pending, 1);
  b.add('L1', msg('C'));
  crash(b);
  const c = journal({ dir });
  c.start();
  assert.deepEqual(c.pendingFor('L1').map((e) => e.key.id).sort(), ['A', 'C']);
});

test('a duplicate delivery is recorded once, and a finished message is not recorded again', () => {
  const dir = tmpDir();
  const j = journal({ dir });
  j.start();
  assert.equal(j.add('L1', msg('A')), true);
  assert.equal(j.add('L1', msg('A')), true, 'already pending: idempotent');
  assert.equal(j.stats().pending, 1);
  j.done('L1', 'A');
  assert.equal(j.add('L1', msg('A')), false, 'recently finished: not journaled again');
  assert.equal(j.stats().pending, 0);
});

test('same message id on two lines are two entries', () => {
  const j = journal({ dir: tmpDir() });
  j.start();
  j.add('L1', msg('A'));
  j.add('L2', msg('A'));
  j.done('L1', 'A');
  assert.deepEqual(j.pendingFor('L2').map((e) => e.lineId), ['L2']);
  assert.equal(j.pendingFor('L1').length, 0);
});

// ── two processes, one folder ──────────────────────────────────────────────

test('overlapping deploy: compaction in one process keeps the other process entries', () => {
  const dir = tmpDir();
  const oldProc = journal({ dir, compactEvery: 1 });
  oldProc.start();
  oldProc.add('L1', msg('OLD'));

  const newProc = journal({ dir, compactEvery: 1 });
  assert.equal(newProc.start().pending, 0, 'a live process file is not taken');
  newProc.add('L1', msg('NEW'));
  newProc.done('L1', 'NEW');
  newProc.compact();
  newProc.close();

  crash(oldProc);
  const next = journal({ dir });
  next.start();
  assert.deepEqual(next.pendingFor('L1').map((e) => e.key.id), ['OLD']);
});

test('a running process adopts the leftovers of one that died, and reports the lines', () => {
  const dir = tmpDir();
  const adopted: string[][] = [];
  const survivor = journal({ dir, onAdopt: (ids) => adopted.push(ids) });
  survivor.start();
  const dying = journal({ dir });
  dying.start();
  dying.add('L7', msg('Z'));
  beat(survivor);
  assert.deepEqual(adopted, [], 'still alive');

  crash(dying);
  beat(survivor);
  assert.deepEqual(adopted, [['L7']]);
  assert.deepEqual(survivor.pendingFor('L7').map((e) => e.fromDisk), [true]);
  assert.deepEqual(files(dir), [path.basename(survivor.file!)]);
});

test('close() with work left releases the file at once; with nothing left it removes it', () => {
  const dir = tmpDir();
  const a = journal({ dir, staleMs: 3_600_000 });
  a.start();
  a.add('L1', msg('A'));
  a.close();
  const b = journal({ dir, staleMs: 3_600_000 });
  assert.equal(b.start().pending, 1, 'no need to wait staleMs after a clean close');
  b.done('L1', 'A');
  b.close();
  assert.deepEqual(files(dir), []);
});

test('start() after close() picks up its own unfinished entries', () => {
  const j = journal({ dir: tmpDir() });
  j.start();
  j.add('L1', msg('A'));
  j.close();
  assert.equal(j.start().pending, 1);
});

test('the legacy single-file journal is adopted', () => {
  const dir = tmpDir();
  const legacy = path.join(dir, 'journal.ndjson');
  fs.writeFileSync(legacy, JSON.stringify({ t: 'in', k: 'L1|OLD', lineId: 'L1', at: Date.now(), key: { id: 'OLD' }, body: '{"conversation":"from 0.2"}' }) + '\n');
  fs.utimesSync(legacy, 0, 0);
  const j = journal({ dir });
  assert.equal(j.start().pending, 1);
  assert.equal(j.toMessage(j.pendingFor('L1')[0]).message.conversation, 'from 0.2');
  assert.ok(!fs.existsSync(legacy));
});

test('a stalled process whose file was adopted writes it again instead of losing entries', () => {
  const dir = tmpDir();
  const stalled = journal({ dir });
  stalled.start();
  stalled.add('L1', msg('S'));
  const file = stalled.file!;
  fs.utimesSync(file, 0, 0); // looked dead for staleMs
  const other = journal({ dir });
  assert.equal(other.start().pending, 1);
  assert.ok(!fs.existsSync(file));

  beat(stalled);
  assert.ok(fs.existsSync(file));
  assert.match(fs.readFileSync(file, 'utf8'), /"k":"L1\|S"/);
  stalled.add('L1', msg('T'));
  assert.equal(stalled.stats().pending, 2);
});

// ── writing ────────────────────────────────────────────────────────────────

test('acknowledgements are batched and flushed on the next tick', async () => {
  const j = journal({ dir: tmpDir() });
  j.start();
  j.add('L1', msg('A'));
  j.done('L1', 'A');
  assert.doesNotMatch(fs.readFileSync(j.file!, 'utf8'), /"t":"done"/);
  await new Promise((r) => setImmediate(r));
  assert.match(fs.readFileSync(j.file!, 'utf8'), /"t":"done"/);
});

test('background compaction keeps what is written while it runs', async () => {
  const dir = tmpDir();
  const j = journal({ dir });
  j.start();
  for (let i = 0; i < 50; i++) j.add('L1', msg('M' + i));
  for (let i = 0; i < 40; i++) j.done('L1', 'M' + i);
  j.flush();
  const running = j.compactInBackground();
  j.add('L1', msg('DURING'));
  j.done('L1', 'M40');
  await running;

  const text = fs.readFileSync(j.file!, 'utf8');
  assert.doesNotMatch(text, /"k":"L1\|M0"/, 'finished entries compacted away');
  crash(j);
  const next = journal({ dir });
  next.start();
  const ids = next.pendingFor('L1').map((e) => e.key.id).sort();
  assert.deepEqual(ids, ['DURING', ...Array.from({ length: 9 }, (_, i) => 'M' + (41 + i))].sort());
});

test('a synchronous compaction supersedes a background one in flight', async () => {
  const dir = tmpDir();
  const j = journal({ dir });
  j.start();
  j.add('L1', msg('A'));
  const running = j.compactInBackground();
  j.add('L1', msg('B'));
  j.compact();
  await running;
  assert.deepEqual(files(dir), [path.basename(j.file!)], 'no temp file left behind');
  crash(j);
  const next = journal({ dir });
  next.start();
  assert.deepEqual(next.pendingFor('L1').map((e) => e.key.id).sort(), ['A', 'B']);
});

test('durable mode still records and replays', () => {
  const dir = tmpDir();
  const a = journal({ dir, durable: true });
  a.start();
  a.add('L1', msg('D'));
  a.compact();
  crash(a);
  const b = journal({ dir, durable: true });
  assert.equal(b.start().pending, 1);
});
