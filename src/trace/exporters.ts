/**
 * Getting TraceBus data out: Prometheus text exposition for dashboards and
 * alerts, NDJSON for recording sessions and offline analysis.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { LatencyStats, TraceBus, TraceEvent, TraceSnapshot } from './bus';

// ---- Prometheus ------------------------------------------------------------

export interface PrometheusOptions {
  /** metric name prefix (default 'wacable') */
  prefix?: string;
  /** extra labels on every series, e.g. { instance: 'bot-1' } */
  labels?: Record<string, string>;
}

const escapeLabel = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const formatLabels = (labels: Record<string, string | number>) => {
  const entries = Object.entries(labels);
  return entries.length ? `{${entries.map(([k, v]) => `${k}="${escapeLabel(String(v))}"`).join(',')}}` : '';
};

/**
 * Prometheus text format (0.0.4) for a TraceBus or one of its snapshots.
 * Counters restart when the bus is `reset()`.
 *
 *   http.createServer((req, res) => res.end(toPrometheus(trace))).listen(9464);
 */
export function toPrometheus(source: TraceBus | TraceSnapshot, { prefix = 'wacable', labels = {} }: PrometheusOptions = {}): string {
  const snap: TraceSnapshot = 'snapshot' in source && typeof source.snapshot === 'function' ? source.snapshot() : (source as TraceSnapshot);
  const out: string[] = [];
  const metric = (name: string, type: 'counter' | 'gauge' | 'summary', help: string, series: [Record<string, string | number>, number][]) => {
    const full = `${prefix}_${name}`;
    out.push(`# HELP ${full} ${help}`, `# TYPE ${full} ${type}`);
    for (const [l, value] of series) out.push(`${full}${formatLabels({ ...labels, ...l })} ${Number.isFinite(value) ? value : 0}`);
  };
  const summary = (name: string, help: string, entries: [Record<string, string>, LatencyStats][]) => {
    const full = `${prefix}_${name}`;
    out.push(`# HELP ${full} ${help}`, `# TYPE ${full} summary`);
    for (const [l, s] of entries) {
      for (const [q, v] of [['0.5', s.p50], ['0.95', s.p95], ['0.99', s.p99]] as const) {
        out.push(`${full}${formatLabels({ ...labels, ...l, quantile: q })} ${v}`);
      }
      out.push(`${full}_sum${formatLabels({ ...labels, ...l })} ${Math.round(s.avg * s.count)}`);
      out.push(`${full}_count${formatLabels({ ...labels, ...l })} ${s.count}`);
    }
  };

  metric('frames_total', 'counter', 'Protocol nodes on the wire.', [[{ dir: 'in' }, snap.frames.in], [{ dir: 'out' }, snap.frames.out]]);
  metric('frame_bytes_total', 'counter', 'Encoded bytes on the wire.', [[{ dir: 'in' }, snap.frames.bytesIn], [{ dir: 'out' }, snap.frames.bytesOut]]);
  metric(
    'nodes_total',
    'counter',
    'Protocol nodes by tag.',
    Object.entries(snap.byTag).flatMap(([tag, t]) => [[{ tag, dir: 'in' }, t.in], [{ tag, dir: 'out' }, t.out]] as [Record<string, string>, number][]),
  );
  summary('iq_latency_ms', 'Query round-trip time by xmlns.', Object.entries(snap.iq).map(([xmlns, s]) => [{ xmlns }, s]));
  metric('iq_errors_total', 'counter', 'Queries answered with an error, by xmlns.', Object.entries(snap.iq).map(([xmlns, s]) => [{ xmlns }, s.errors]));
  const m = snap.messages;
  metric('messages_total', 'counter', 'Outgoing messages by stage reached.', [
    [{ stage: 'sent' }, m.sent],
    [{ stage: 'server_ack' }, m.acked],
    [{ stage: 'rejected' }, m.rejected],
    [{ stage: 'delivered' }, m.delivered],
    [{ stage: 'read' }, m.read],
  ]);
  metric('messages_pending_ack', 'gauge', 'Outgoing messages still waiting for the server ack.', [[{}, m.pendingAck]]);
  summary('message_ack_latency_ms', 'Time from send to server ack.', [[{}, m.ack]]);
  summary('message_delivery_latency_ms', 'Time from send to the first delivery receipt.', [[{}, m.delivery]]);
  return out.join('\n') + '\n';
}

// ---- NDJSON ----------------------------------------------------------------

export interface NdjsonOptions {
  /** file to append to (folders are created); or pass `stream` */
  file?: string;
  stream?: Writable;
  /** record `frame` events too (default true; they are the bulk of the volume) */
  frames?: boolean;
  /** keep only events that pass */
  filter?: (event: TraceEvent) => boolean;
}

export interface NdjsonRecorder {
  /** events written so far */
  readonly count: number;
  /** stops listening; closes the file if it opened one */
  stop(): Promise<void>;
}

/** Binary node content becomes `{ "$bytes": "<base64>" }` so lines stay readable and small. */
function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  if (value && typeof value === 'object' && (value as { type?: string }).type === 'Buffer' && Array.isArray((value as { data?: unknown }).data)) {
    return { $bytes: Buffer.from((value as { data: number[] }).data).toString('base64') };
  }
  return value;
}

/** Serializes one event as an NDJSON line (no trailing newline). */
export function eventToJson(event: TraceEvent): string {
  return JSON.stringify(event, replacer);
}

/**
 * Appends every TraceBus event as one JSON line: a recording of the session
 * you can grep, load in a notebook, or replay later.
 *
 *   const rec = recordNdjson(trace, { file: './data/trace/today.ndjson', frames: false });
 */
export function recordNdjson(bus: TraceBus, { file, stream, frames = true, filter }: NdjsonOptions): NdjsonRecorder {
  if (!file && !stream) throw new Error('recordNdjson needs a file or a stream');
  let out: Writable;
  if (stream) {
    out = stream;
  } else {
    fs.mkdirSync(path.dirname(path.resolve(file!)), { recursive: true });
    out = fs.createWriteStream(file!, { flags: 'a' });
  }
  let count = 0;
  const off = bus.on((event) => {
    if (!frames && event.type === 'frame') return;
    if (filter && !filter(event)) return;
    count++;
    out.write(eventToJson(event) + '\n');
  });
  return {
    get count() {
      return count;
    },
    stop() {
      off();
      if (stream) return Promise.resolve();
      return new Promise<void>((resolve) => out.end(resolve));
    },
  };
}

/** Reads an NDJSON recording back (binary content returns as Buffers). */
export function readNdjson(file: string): TraceEvent[] {
  const events: TraceEvent[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    events.push(
      JSON.parse(line, (_k, v) => (v && typeof v === 'object' && typeof v.$bytes === 'string' && Object.keys(v).length === 1 ? Buffer.from(v.$bytes, 'base64') : v)),
    );
  }
  return events;
}
