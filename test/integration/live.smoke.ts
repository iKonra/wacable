/**
 * Live smoke test against the real WhatsApp servers: a brand-new, throwaway
 * identity connects with wacable's own engine and must receive a pairing QR.
 * Proves the WebSocket, Noise handshake, binary codec and login payload work
 * end to end. Nothing is linked and nothing is kept.
 *
 *   npm run test:live
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Line, TraceBus } from '../../src';

test('own engine reaches WhatsApp and receives a QR', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wacable-live-'));
  const trace = new TraceBus();
  const line = new Line({ id: 'live', authDir: path.join(dir, 'live'), phone: '5491100000000', trace });
  try {
    const qr = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no QR within 45 s')), 45_000);
      line.once('qr', (q) => { clearTimeout(timer); resolve(q); });
      line.on('close', (c) => { if (c.reason !== 'transient') { clearTimeout(timer); reject(new Error(`closed: ${c.reason} ${c.info.message}`)); } });
      void line.start();
    });
    assert.ok(qr.length > 50, 'QR payload looks complete');
    const snap = trace.snapshot();
    assert.ok(snap.frames.in > 0 && snap.frames.out > 0, 'trace saw traffic both ways');
  } finally {
    await line.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
