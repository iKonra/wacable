import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { TraceBus, toPrometheus, recordNdjson, readNdjson } from '../src';
import { tmpDir } from './helpers';

function busWithTraffic() {
  const bus = new TraceBus();
  bus.frame('L1', 'out', { tag: 'iq', attrs: { id: 'q1', type: 'get', xmlns: 'w:p' } }, 40, 1000);
  bus.frame('L1', 'in', { tag: 'iq', attrs: { id: 'q1', type: 'result' } }, 30, 1120);
  bus.frame('L1', 'out', { tag: 'message', attrs: { id: 'm1', to: 'x@s.whatsapp.net' }, content: Buffer.from([1, 2, 3]) }, 200, 2000);
  bus.frame('L1', 'in', { tag: 'ack', attrs: { id: 'm1', class: 'message' } }, 20, 2150);
  bus.frame('L1', 'in', { tag: 'receipt', attrs: { id: 'm1' } }, 20, 2900);
  return bus;
}

test('Prometheus text exposition', () => {
  const text = toPrometheus(busWithTraffic(), { labels: { instance: 'bot "1"' } });
  expect(text).toContain('# TYPE wacable_frames_total counter');
  expect(text).toContain('wacable_frames_total{instance="bot \\"1\\"",dir="out"} 2');
  expect(text).toContain('wacable_iq_latency_ms{instance="bot \\"1\\"",xmlns="w:p",quantile="0.5"} 120');
  expect(text).toContain('wacable_messages_total{instance="bot \\"1\\"",stage="delivered"} 1');
  expect(text).toContain('wacable_message_ack_latency_ms_count{instance="bot \\"1\\""} 1');
  expect(text).toContain('wacable_nodes_total{instance="bot \\"1\\"",tag="receipt",dir="in"} 1');
  // every sample line is `name{labels} number`
  for (const line of text.trim().split('\n').filter((l) => !l.startsWith('#'))) {
    expect(line).toMatch(/^[a-z_]+(\{.*\})? -?\d+(\.\d+)?$/);
  }
});

test('NDJSON recording round-trips, binary as base64, frames optional', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sub', 'trace.ndjson');
  const bus = new TraceBus();
  const all = recordNdjson(bus, { file });
  const stream = new PassThrough();
  const chunks: string[] = [];
  stream.on('data', (c) => chunks.push(String(c)));
  const spansOnly = recordNdjson(bus, { stream, frames: false });
  bus.frame('L1', 'out', { tag: 'message', attrs: { id: 'm1' }, content: Buffer.from('hola') }, 10, 1);
  bus.frame('L1', 'in', { tag: 'ack', attrs: { id: 'm1', class: 'message' } }, 10, 5);
  await all.stop();
  await spansOnly.stop();
  bus.frame('L1', 'out', { tag: 'iq', attrs: { id: 'late' } }, 1, 9); // after stop: not recorded
  expect(all.count).toBe(4); // 2 frames + sent + server_ack
  expect(spansOnly.count).toBe(2);
  expect(fs.readFileSync(file, 'utf8')).toContain('"$bytes":"aG9sYQ=="');
  const events = readNdjson(file);
  expect(events.map((e) => e.type)).toEqual(['frame', 'message', 'frame', 'message']);
  expect((events[0] as any).node.content).toEqual(Buffer.from('hola'));
  expect(chunks.join('').trim().split('\n').map((l) => JSON.parse(l).stage)).toEqual(['sent', 'server_ack']);
});
