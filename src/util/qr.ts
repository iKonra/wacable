/**
 * QR codes for the terminal, so pairing needs no extra package.
 *
 * Byte mode, error correction level L (what WhatsApp Web shows), versions
 * 1-40, following ISO/IEC 18004. Checked module by module against another
 * implementation in test/qr.test.ts.
 */

// Level L, indexed by version - 1.
const ECC_PER_BLOCK = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30];
const BLOCKS = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25];

const MASKS: ReadonlyArray<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
];

/** Modules left for data and error correction in a version. */
function rawModules(v: number): number {
  let n = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const align = Math.floor(v / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (v >= 7) n -= 36;
  }
  return n;
}

const dataCodewords = (v: number): number => Math.floor(rawModules(v) / 8) - ECC_PER_BLOCK[v - 1]! * BLOCKS[v - 1]!;

function alignmentPositions(v: number): number[] {
  if (v === 1) return [];
  const count = Math.floor(v / 7) + 2;
  const size = v * 4 + 17;
  const step = v === 32 ? 26 : Math.ceil((size - 13) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

function gfMul(a: number, b: number): number {
  let r = 0;
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11d);
    r ^= ((b >>> i) & 1) * a;
  }
  return r;
}

function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMul(out[j]!, root);
      if (j + 1 < degree) out[j]! ^= out[j + 1]!;
    }
    root = gfMul(root, 2);
  }
  return out;
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  const out = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ out.shift()!;
    out.push(0);
    divisor.forEach((c, i) => { out[i]! ^= gfMul(c, factor); });
  }
  return out;
}

function codewords(data: Uint8Array, v: number): number[] {
  const bits: number[] = [];
  const put = (value: number, len: number) => { for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  const capacity = dataCodewords(v) * 8;
  put(4, 4); // byte mode
  put(data.length, v < 10 ? 8 : 16);
  for (const b of data) put(b, 8);
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const bytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8).join(''), 2));

  // split into blocks, add error correction, interleave
  const nBlocks = BLOCKS[v - 1]!;
  const ecc = ECC_PER_BLOCK[v - 1]!;
  const raw = Math.floor(rawModules(v) / 8);
  const nShort = nBlocks - (raw % nBlocks);
  const shortData = Math.floor(raw / nBlocks) - ecc;
  const divisor = rsDivisor(ecc);
  const blocks: { data: number[]; ecc: number[] }[] = [];
  for (let i = 0, k = 0; i < nBlocks; i++) {
    const part = bytes.slice(k, k + shortData + (i < nShort ? 0 : 1));
    k += part.length;
    blocks.push({ data: part, ecc: rsRemainder(part, divisor) });
  }
  const out: number[] = [];
  for (let i = 0; i <= shortData; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]!);
  for (let i = 0; i < ecc; i++) for (const b of blocks) out.push(b.ecc[i]!);
  return out;
}

function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  let dark = 0;
  const finder = [true, false, true, true, true, false, true];
  for (const at of [(a: number, b: number) => m[a]![b]!, (a: number, b: number) => m[b]![a]!]) {
    for (let a = 0; a < size; a++) {
      let run = 1;
      for (let b = 1; b <= size; b++) {
        if (b < size && at(a, b) === at(a, b - 1)) { run++; continue; }
        if (run >= 5) score += run - 2;
        run = 1;
      }
      for (let b = 0; b + 7 <= size; b++) {
        if (!finder.every((v, i) => at(a, b + i) === v)) continue;
        const light = (from: number) => [0, 1, 2, 3].every((i) => from + i < 0 || from + i >= size || !at(a, from + i));
        if (light(b - 4) || light(b + 7)) score += 40;
      }
    }
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (m[y]![x]) dark++;
      if (x + 1 < size && y + 1 < size && m[y]![x] === m[y]![x + 1] && m[y]![x] === m[y + 1]![x] && m[y]![x] === m[y + 1]![x + 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}

/**
 * The QR code of a text as rows of modules (`true` = dark), without margin.
 * @param mask force a mask pattern (0-7); by default the most readable one
 */
export function qrMatrix(text: string, { mask }: { mask?: number } = {}): boolean[][] {
  const data = new TextEncoder().encode(text);
  let v = 1;
  while (v <= 40 && 4 + (v < 10 ? 8 : 16) + data.length * 8 > dataCodewords(v) * 8) v++;
  if (v > 40) throw new RangeError('qrMatrix: the text is too long for a QR code');

  const size = v * 4 + 17;
  const m = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => { m[y]![x] = dark; fixed[y]![x] = true; };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
      }
    }
  }
  const align = alignmentPositions(v);
  const last = align.length - 1;
  align.forEach((cx, i) => align.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (v << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  const format = (pattern: number) => {
    const value = (1 << 3) | pattern; // 1 = level L
    let rem = value;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((value << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0); // reserves the modules

  const bytes = codewords(data, v);
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let n = 0; n < size; n++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - n : n;
        if (fixed[y]![x] || i >= bytes.length * 8) continue;
        m[y]![x] = ((bytes[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }

  const applyMask = (pattern: number) => {
    const f = MASKS[pattern]!;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && f(x, y)) m[y]![x] = !m[y]![x];
  };
  let best = mask ?? -1;
  if (best < 0) {
    let min = Infinity;
    for (let p = 0; p < 8; p++) {
      applyMask(p);
      format(p);
      const score = penalty(m);
      if (score < min) { min = score; best = p; }
      applyMask(p); // xor: undoes it
    }
  }
  if (!MASKS[best]) throw new RangeError('qrMatrix: mask must be 0-7');
  applyMask(best);
  format(best);
  return m;
}

/**
 * Draws a text as a QR code for the terminal, two rows per line.
 *
 *   manager.on('qr', (line, qr) => console.log(renderQr(qr)));
 *
 * @param opts.ansi paint black on white with colour codes, readable on any
 *   theme (default: when stdout is a terminal); without it, light modules are
 *   drawn as blocks, for dark backgrounds
 * @param opts.margin quiet zone in modules (default 2)
 */
export function renderQr(text: string, { ansi = !!process.stdout.isTTY, margin = 2 }: { ansi?: boolean; margin?: number } = {}): string {
  const m = qrMatrix(text);
  const light = (x: number, y: number) => !m[y]?.[x];
  const lines: string[] = [];
  for (let y = -margin; y < m.length + margin; y += 2) {
    let row = '';
    for (let x = -margin; x < m.length + margin; x++) {
      const top = light(x, y);
      const bottom = y + 1 < m.length + margin ? light(x, y + 1) : !ansi ? false : true;
      row += top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' ';
    }
    lines.push(ansi ? `\x1b[38;5;231;48;5;16m${row}\x1b[0m` : row);
  }
  return lines.join('\n');
}
