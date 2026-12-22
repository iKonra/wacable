// Our QR encoder against the `qrcode` package (dev only), module by module.
import { expect, test } from 'vitest';
import QRCode from 'qrcode';
import { qrMatrix, renderQr } from '../src';

const reference = (text: string, maskPattern?: number): { rows: boolean[][]; mask: number } => {
  const qr = QRCode.create([{ data: Buffer.from(text), mode: 'byte' } as any], { errorCorrectionLevel: 'L', ...(maskPattern !== undefined ? { maskPattern: maskPattern as any } : {}) });
  const { size, data } = qr.modules;
  return { rows: Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => !!data[y * size + x])), mask: qr.maskPattern as number };
};

const pairing = `2@${'aB3+/xYz'.repeat(12)},${'Q'.repeat(43)}=,${'r'.repeat(43)}=,${'s'.repeat(43)}=,1`;

test('every mask matches the reference on a pairing-sized payload', () => {
  for (let mask = 0; mask < 8; mask++) expect(qrMatrix(pairing, { mask })).toEqual(reference(pairing, mask).rows);
});

test('every version from 1 to 40 matches the reference', () => {
  const seen = new Set<number>();
  for (let len = 1; len <= 2953; len += 24) {
    const text = 'k'.repeat(len);
    const ours = qrMatrix(text, { mask: len % 8 });
    seen.add((ours.length - 17) / 4);
    expect(ours).toEqual(reference(text, len % 8).rows);
  }
  expect(seen.size).toBe(40);
}, 30_000);

test('the chosen mask gives a valid code; too much text is refused', () => {
  const ours = qrMatrix('hola, ñandú');
  const candidates = [0, 1, 2, 3, 4, 5, 6, 7].map((mask) => reference('hola, ñandú', mask).rows);
  expect(candidates).toContainEqual(ours);
  expect(() => qrMatrix('x'.repeat(2954))).toThrow(RangeError);
});

test('renderQr draws two modules per character, margin included', () => {
  const size = qrMatrix('hi').length + 4;
  const plain = renderQr('hi', { ansi: false }).split('\n');
  expect(plain).toHaveLength(Math.ceil(size / 2));
  expect(plain.every((row) => row.length === size)).toBe(true);
  expect(plain.join('')).toMatch(/^[█▀▄ ]+$/);
  expect(renderQr('hi', { ansi: true })).toContain('\x1b[');
});
