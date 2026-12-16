/**
 * "Does this sound like a person?" before sending.
 *
 * WhatsApp cannot read messages (end-to-end encryption). What it does see is
 * behaviour and, above all, REPORTS and BLOCKS: when a contact reports, the
 * last messages of the chat are sent to WhatsApp for review. A number with
 * many identical messages, ALL CAPS, shortened links or emoji floods is the
 * one that collects the most reports and fares worst in that review.
 *
 * Two levels:
 *  - 'warn': stop and let a human decide (edit, or "send anyway").
 *  - 'tip':  a suggestion only.
 */
import crypto from 'node:crypto';

export interface NaturalnessConfig {
  templateWindowMs: number;
  templateWarnAt: number;
  templateMinLength: number;
  sameAsLastWindowMs: number;
  stickersInARow: number;
  maxEmojis: number;
  maxLinks: number;
  maxLength: number;
  /** Uppercase tokens that are DATA, not shouting (bank aliases, IDs, labels). */
  dataWords: string[];
}

export const DEFAULT_CONFIG: Readonly<NaturalnessConfig> = Object.freeze({
  templateWindowMs: 60 * 60 * 1000,
  templateWarnAt: 4,
  templateMinLength: 12,
  sameAsLastWindowMs: 24 * 60 * 60 * 1000,
  stickersInARow: 3,
  maxEmojis: 6,
  maxLinks: 2,
  maxLength: 700,
  dataWords: ['CBU', 'CVU', 'ALIAS', 'IBAN', 'SWIFT', 'PIX', 'DNI', 'CUIT', 'CUIL', 'RFC', 'CPF', 'ID', 'PIN', 'OTP', 'URL']
});

export interface NaturalnessWarning { code: string; level: 'warn' | 'tip'; message: string }

export interface NaturalnessContext {
  lineId: string;
  chat: string;
  /** 'text' when omitted */
  kind?: string;
  text?: string | null;
  stickerId?: string;
  now?: number;
}

const SHORTENERS = /\b(bit\.ly|tinyurl\.com|cutt\.ly|is\.gd|t\.co|goo\.gl|rebrand\.ly|shorturl\.at|ow\.ly|tiny\.cc|rb\.gy|s\.id|acortar\.link|bit\.do)\b/i;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s]+/gi;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;

/** Template of a text: no case, accents, numbers, punctuation or emoji. */
export function templateOf(text: string | null | undefined): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(URL_RE, ' link ')
    .replace(/\d[\d.,]*/g, '#')
    .replace(EMOJI_RE, '')
    .replace(/[^\p{L}#\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const fp = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

interface LineState {
  templates: Map<string, number[]>;
  lastByChat: Map<string, { key: string; at: number }>;
  stickerRun: Map<string, number>;
}

export class NaturalnessChecker {
  config: NaturalnessConfig;
  private _dataWords: Set<string>;
  private _lines = new Map<string, LineState>();

  constructor({ config = {} }: { config?: Partial<NaturalnessConfig> } = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this._dataWords = new Set(this.config.dataWords);
  }

  private _proseLetters(text: string): string {
    return String(text || '')
      .replace(URL_RE, ' ')
      .split(/\s+/)
      .filter((tok) => tok && !/[\d._@/]/.test(tok) && !/:$/.test(tok))
      .map((tok) => tok.replace(/[^\p{L}]/gu, ''))
      .filter((w) => !this._dataWords.has(w))
      .join('');
  }

  /** Style rules that do not depend on history. */
  analyzeText(text: string | null | undefined): NaturalnessWarning[] {
    const C = this.config;
    const t = String(text || '');
    const out: NaturalnessWarning[] = [];
    if (!t.trim()) return out;
    const letters = this._proseLetters(t);
    const upper = letters.replace(/[^\p{Lu}]/gu, '');
    if (letters.length >= 12 && upper.length / letters.length > 0.7) out.push({ code: 'ALL_CAPS', level: 'warn', message: 'All caps reads as shouting or advertising.' });
    if (SHORTENERS.test(t)) out.push({ code: 'SHORTENER', level: 'warn', message: 'Shortened links are the most common spam signal; paste the full link.' });
    const links = t.match(URL_RE) || [];
    if (links.length > C.maxLinks) out.push({ code: 'MANY_LINKS', level: 'warn', message: `Contains ${links.length} links; people send one at a time.` });
    if (links.length && !t.replace(URL_RE, '').replace(/[\s\p{P}]/gu, '')) out.push({ code: 'LINK_ONLY', level: 'tip', message: 'A bare link with no text looks automated.' });
    if ((t.match(EMOJI_RE) || []).length > C.maxEmojis) out.push({ code: 'EMOJI_FLOOD', level: 'tip', message: 'Many emojis together look like advertising.' });
    if (/([^\p{L}\p{N}\s])\1{5,}/u.test(t.replace(/\s/g, ''))) out.push({ code: 'REPEATED_CHARS', level: 'tip', message: 'Avoid things like "!!!!!!" or "$$$$$$".' });
    if (t.length > C.maxLength) out.push({ code: 'TOO_LONG', level: 'tip', message: 'Very long message; two or three shorter ones read more naturally.' });
    return out;
  }

  private _state(lineId: string): LineState {
    let s = this._lines.get(lineId);
    if (!s) { s = { templates: new Map(), lastByChat: new Map(), stickerRun: new Map() }; this._lines.set(lineId, s); }
    return s;
  }

  /** Warnings for a send. */
  check(ctx: NaturalnessContext): NaturalnessWarning[] {
    const C = this.config;
    const now = ctx.now || Date.now();
    const s = this._state(ctx.lineId);
    const out: NaturalnessWarning[] = [];
    if (ctx.kind === 'sticker') {
      const last = s.lastByChat.get(ctx.chat);
      if (last && last.key === 'sticker:' + ctx.stickerId && now - last.at < C.sameAsLastWindowMs) out.push({ code: 'SAME_AS_LAST', level: 'warn', message: 'Same sticker as the previous one.' });
      if ((s.stickerRun.get(ctx.chat) || 0) >= C.stickersInARow) out.push({ code: 'STICKER_RUN', level: 'warn', message: 'Several stickers in a row with no reply.' });
      return out;
    }
    out.push(...this.analyzeText(ctx.text));
    const tpl = templateOf(ctx.text);
    if (tpl.length >= C.templateMinLength) {
      const key = fp(tpl);
      const last = s.lastByChat.get(ctx.chat);
      if (last && last.key === key && now - last.at < C.sameAsLastWindowMs) out.push({ code: 'SAME_AS_LAST', level: 'warn', message: 'You already sent this same message to this contact.' });
      for (const [k, arr] of s.templates) {
        while (arr.length && arr[0]! < now - C.templateWindowMs) arr.shift();
        if (!arr.length) s.templates.delete(k);
      }
      const count = (s.templates.get(key) || []).length;
      if (count >= C.templateWarnAt) out.push({ code: 'REPEATED_TEMPLATE', level: 'tip', message: `A nearly identical message was sent ${count} times in the last hour; vary it (name, greeting).` });
    }
    return out;
  }

  record(ctx: NaturalnessContext): void {
    const now = ctx.now || Date.now();
    const s = this._state(ctx.lineId);
    if (ctx.kind === 'sticker') {
      s.lastByChat.set(ctx.chat, { key: 'sticker:' + ctx.stickerId, at: now });
      s.stickerRun.set(ctx.chat, (s.stickerRun.get(ctx.chat) || 0) + 1);
      return;
    }
    s.stickerRun.delete(ctx.chat);
    const tpl = templateOf(ctx.text);
    if (tpl.length < this.config.templateMinLength) return;
    const key = fp(tpl);
    s.lastByChat.set(ctx.chat, { key, at: now });
    if (!s.templates.has(key)) s.templates.set(key, []);
    s.templates.get(key)!.push(now);
    if (s.lastByChat.size > 5000) s.lastByChat.clear();
  }

  recordIncoming(lineId: string, chat: string): void {
    const s = this._lines.get(lineId);
    if (s) s.stickerRun.delete(chat);
  }
}

export class NaturalnessError extends Error {
  code = 'NATURALNESS' as const;
  warnings: NaturalnessWarning[];

  constructor(warnings: NaturalnessWarning[]) {
    super(warnings.map((w) => w.message).join(' '));
    this.name = 'NaturalnessError';
    this.warnings = warnings;
  }
}
