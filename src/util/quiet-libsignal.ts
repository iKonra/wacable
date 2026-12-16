/**
 * TEMPORARY (until wacable's own Signal implementation lands, see
 * docs/ROADMAP.md): the legacy Signal library writes with `console.*` every
 * time it opens or closes a session, printing the WHOLE object: ephemeral
 * private keys, root and chain keys. That ends up in process logs.
 *
 * `installQuietLibsignal()` drops only those messages (recognised by how they
 * start); everything else passes through. Explicit and reversible.
 */

export const NOISY = /^(Closing session|Opening session|Removing old closed session|Session already (closed|open)|Closing open session in favor of incoming prekey bundle|Decrypted message with closed session|Migrating session to)/;
const METHODS = ['log', 'info', 'warn', 'debug'] as const;
type Method = typeof METHODS[number];
type ConsoleLike = Partial<Record<Method, (...args: unknown[]) => void>>;
const originals = new Map<Method, (...args: unknown[]) => void>();

export function installQuietLibsignal({ target = console as ConsoleLike } = {}): () => void {
  for (const method of METHODS) {
    const original = target[method];
    if (typeof original !== 'function' || (original as { __wacableQuiet?: boolean }).__wacableQuiet) continue;
    const filtered = function (this: unknown, first?: unknown, ...rest: unknown[]) {
      if (typeof first === 'string' && NOISY.test(first)) return undefined;
      return original.call(this, first, ...rest);
    };
    (filtered as { __wacableQuiet?: boolean }).__wacableQuiet = true;
    originals.set(method, original);
    target[method] = filtered;
  }
  return () => uninstallQuietLibsignal({ target });
}

export function uninstallQuietLibsignal({ target = console as ConsoleLike } = {}): void {
  for (const [method, original] of originals) target[method] = original;
  originals.clear();
}
