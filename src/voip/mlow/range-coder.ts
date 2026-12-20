/**
 * Range coder used by MLow (the Opus `ec_dec` / `ec_enc` layout, with CDFs that
 * carry their own total). Values are kept as unsigned 32-bit numbers.
 *
 * Ported from meowcaller (MIT).
 */

const CODE_TOP = 0x80000000;
const CODE_BOT = CODE_TOP >>> 8;
const CODE_MASK = 0x7fffffff;

const ilog = (x: number): number => 32 - Math.clz32(x);

export class RangeDecoder {
  /** set when the stream is malformed; output after that is meaningless */
  error = false;
  private endOffs = 0;
  private endWindow = 0;
  private endBits = 0;
  private offs = 0;
  private rng = 128;
  private val: number;
  private ext = 0;
  private rem: number;

  constructor(private readonly buf: Uint8Array) {
    this.rem = this.readByte();
    this.val = this.rng - 1 - (this.rem >> 1);
    this.normalize();
  }

  private readByte(): number {
    return this.offs < this.buf.length ? this.buf[this.offs++] : 0;
  }

  private readByteFromEnd(): number {
    return this.endOffs < this.buf.length ? this.buf[this.buf.length - ++this.endOffs] : 0;
  }

  private normalize(): void {
    while (this.rng <= CODE_BOT) {
      this.rng *= 256;
      const prev = this.rem;
      this.rem = this.readByte();
      const sym = ((prev << 8) | this.rem) >> 1;
      this.val = ((this.val << 8) + (255 & ~sym)) & CODE_MASK;
      if (this.rng === 0) { this.error = true; this.rng = CODE_TOP; }
    }
  }

  private setExt(v: number): boolean {
    if (v === 0) { this.error = true; this.ext = 1; return false; }
    this.ext = v;
    return true;
  }

  decode(ft: number): number {
    if (ft === 0 || !this.setExt(Math.floor(this.rng / ft))) { this.error = true; this.ext = 1; return 0; }
    return ft - Math.min(Math.floor(this.val / this.ext) + 1, ft);
  }

  update(fl: number, fh: number, ft: number): void {
    const s = this.ext * (ft - fh);
    this.val = (this.val - s) >>> 0;
    this.rng = (fl > 0 ? this.ext * (fh - fl) : this.rng - s) >>> 0;
    this.normalize();
  }

  rawSymbol(nbits: number): number {
    const ft = 1 << nbits;
    if (!this.setExt(this.rng >>> nbits)) return 0;
    const sym = ft - Math.min(Math.floor(this.val / this.ext) + 1, ft);
    this.update(sym, sym + 1, ft);
    return sym;
  }

  bitLogp(logp: number): number {
    const s = this.rng >>> logp;
    const ret = this.val < s ? 1 : 0;
    if (ret) this.rng = s;
    else { this.val -= s; this.rng -= s; }
    this.normalize();
    return ret;
  }

  icdf(icdf: ArrayLike<number>, ftb: number): number {
    const r = this.rng >>> ftb;
    let ret = -1;
    let s = this.rng;
    let t: number;
    do {
      t = s;
      ret++;
      s = r * icdf[ret];
    } while (this.val < s && ret < icdf.length - 1);
    this.val = (this.val - s) >>> 0;
    this.rng = t - s;
    this.normalize();
    return ret;
  }

  /** Symbol from the window `cdf[start .. start + n)`; entries outside the table read as 0. */
  cdf(cdf: ArrayLike<number>, start = 0, n = cdf.length - start): number {
    const at = (i: number) => (start + i >= 0 && start + i < cdf.length ? cdf[start + i] : 0);
    if (n < 2) { this.error = true; return 0; }
    const base = at(0);
    const ft = at(n - 1) - base;
    if (ft <= 0) { this.error = true; return 0; }
    const target = base + this.decode(ft);
    let k = 0;
    while (k < n - 1 && at(k + 1) <= target) k++;
    this.update(at(k) - base, at(k + 1) - base, ft);
    return k;
  }

  /** raw bits taken from the end of the buffer */
  bits(n: number): number {
    if (this.endBits < n) {
      do {
        this.endWindow = (this.endWindow | (this.readByteFromEnd() << this.endBits)) >>> 0;
        this.endBits += 8;
      } while (this.endBits <= 24);
    }
    const ret = n === 0 ? 0 : (this.endWindow & ((1 << n) - 1)) >>> 0;
    this.endWindow >>>= n;
    this.endBits -= n;
    return ret;
  }

  uint(ft0: number): number {
    const ft = ft0 - 1;
    const ftb = ilog(ft) - 8;
    if (ftb > 0) {
      const t = (ft >>> ftb) + 1;
      const s = this.decode(t);
      this.update(s, s + 1, t);
      const v = ((s << ftb) | this.bits(ftb)) >>> 0;
      if (v <= ft) return v;
      this.error = true;
      return ft;
    }
    return this.uniform(ft0);
  }

  uniform(n: number): number {
    const s = this.decode(n);
    this.update(s, s + 1, n);
    return s;
  }

  /** one of 64 equiprobable symbols (the fine part of the first pitch lag) */
  fine64(): number {
    if (!this.setExt(this.rng >>> 6)) return 0;
    const sym = Math.max(0, 63 - Math.floor(this.val / this.ext));
    this.update(sym, sym + 1, 64);
    return sym;
  }
}

export class RangeEncoder {
  error = false;
  private readonly buf: Uint8Array;
  private endOffs = 0;
  private endWindow = 0;
  private endBits = 0;
  private offs = 0;
  private rng = CODE_TOP;
  private val = 0;
  private ext = 0;
  private rem = -1;

  constructor(size: number) { this.buf = new Uint8Array(size); }

  private writeByte(b: number): void {
    if (this.offs + this.endOffs < this.buf.length) this.buf[this.offs++] = b;
    else this.error = true;
  }

  private writeByteAtEnd(b: number): void {
    if (this.offs + this.endOffs < this.buf.length) this.buf[this.buf.length - ++this.endOffs] = b;
    else this.error = true;
  }

  private carryOut(c: number): void {
    if (c === 255) { this.ext++; return; }
    const carry = c >> 8;
    if (this.rem >= 0) this.writeByte(this.rem + carry);
    for (; this.ext > 0; this.ext--) this.writeByte((255 + carry) & 255);
    this.rem = c & 255;
  }

  private normalize(): void {
    while (this.rng <= CODE_BOT) {
      if (this.rng === 0) { this.error = true; this.rng = CODE_TOP; return; }
      this.carryOut(this.val >>> 23);
      this.val = (this.val << 8) & CODE_MASK;
      this.rng *= 256;
    }
  }

  encode(fl: number, fh: number, ft: number): void {
    if (!(ft > 0)) { this.error = true; return; }
    const r = Math.floor(this.rng / ft);
    if (fl > 0) {
      this.val = (this.val + this.rng - r * (ft - fl)) >>> 0;
      this.rng = (r * (fh - fl)) >>> 0;
    } else {
      this.rng = (this.rng - r * (ft - fh)) >>> 0;
    }
    this.normalize();
  }

  bitLogp(bit: number, logp: number): void {
    const s = this.rng >>> logp;
    const rest = this.rng - s;
    if (bit) { this.val = (this.val + rest) >>> 0; this.rng = s; } else this.rng = rest;
    this.normalize();
  }

  icdf(s: number, icdf: ArrayLike<number>, ftb: number): void {
    const r = this.rng >>> ftb;
    if (s > 0) {
      this.val = (this.val + this.rng - r * icdf[s - 1]) >>> 0;
      this.rng = r * (icdf[s - 1] - icdf[s]);
    } else {
      this.rng -= r * icdf[s];
    }
    this.normalize();
  }

  /** Symbol `s` of the window `cdf[start .. start + n)`; mirrors RangeDecoder.cdf. */
  cdf(s: number, cdf: ArrayLike<number>, start = 0, n = cdf.length - start): void {
    const at = (i: number) => (start + i >= 0 && start + i < cdf.length ? cdf[start + i] : 0);
    if (n < 2 || s < 0 || s + 1 >= n) { this.error = true; return; }
    const base = at(0);
    if (at(n - 1) <= base) { this.error = true; return; }
    this.encode(at(s) - base, at(s + 1) - base, at(n - 1) - base);
  }

  bits(value: number, n: number): void {
    if (this.endBits + n > 32) {
      do {
        this.writeByteAtEnd(this.endWindow & 255);
        this.endWindow >>>= 8;
        this.endBits -= 8;
      } while (this.endBits >= 8);
    }
    if (n > 0) this.endWindow = (this.endWindow | (value << this.endBits)) >>> 0;
    this.endBits += n;
  }

  uint(value: number, ft0: number): void {
    const ft = ft0 - 1;
    const shift = ilog(ft) - 8;
    if (shift > 0) {
      const hi = value >>> shift;
      this.encode(hi, hi + 1, (ft >>> shift) + 1);
      this.bits(value & ((1 << shift) - 1), shift);
    } else {
      this.encode(value, value + 1, ft0);
    }
  }

  rawSymbol(sym: number, nbits: number): void { this.encode(sym, sym + 1, 1 << nbits); }

  /** Flushes everything; `bytes()` is valid afterwards. */
  done(): void {
    let l = 32 - ilog(this.rng);
    let msk = CODE_MASK >>> l;
    let end = ((this.val + msk) & ~msk) >>> 0;
    if (((end | msk) >>> 0) >= this.val + this.rng) {
      l++;
      msk >>>= 1;
      end = ((this.val + msk) & ~msk) >>> 0;
    }
    for (; l > 0; l -= 8) {
      this.carryOut(end >>> 23);
      end = (end << 8) & CODE_MASK;
    }
    if (this.rem >= 0 || this.ext > 0) this.carryOut(0);
    let window = this.endWindow;
    let used = this.endBits;
    for (; used >= 8; used -= 8) {
      this.writeByteAtEnd(window & 255);
      window >>>= 8;
    }
    if (this.error) return;
    this.buf.fill(0, this.offs, this.buf.length - this.endOffs);
    if (used > 0) {
      if (this.endOffs >= this.buf.length - this.offs) this.error = true;
      else this.buf[this.buf.length - this.endOffs - 1] |= window;
    }
  }

  bytes(): Uint8Array { return this.buf; }
  get length(): number { return this.offs + this.endOffs; }
}
