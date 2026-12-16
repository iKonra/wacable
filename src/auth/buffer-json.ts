/**
 * JSON encoding for objects that contain binary keys.
 *
 * Wire format `{ type: 'Buffer', data: <base64> }`, the de-facto standard for
 * WhatsApp Web session folders, so existing sessions load unchanged.
 */

export function replacer(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object') {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return { type: 'Buffer', data: Buffer.from(value).toString('base64') };
    }
    // JSON.stringify calls Buffer#toJSON before the replacer: { type, data: number[] }
    const v = value as { type?: unknown; data?: unknown };
    if (v.type === 'Buffer' && Array.isArray(v.data)) {
      return { type: 'Buffer', data: Buffer.from(v.data as number[]).toString('base64') };
    }
  }
  return value;
}

export function reviver(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'Buffer') {
    const v = value as { data?: unknown; value?: unknown };
    const data = v.data !== undefined ? v.data : v.value;
    if (typeof data === 'string') return Buffer.from(data, 'base64');
    if (Array.isArray(data)) return Buffer.from(data as number[]);
  }
  return value;
}

export const stringify = (obj: unknown, space?: string | number): string => JSON.stringify(obj, replacer, space);
export const parse = <T = any>(text: string): T => JSON.parse(text, reviver) as T;

export const BufferJSON = { replacer, reviver, stringify, parse };
