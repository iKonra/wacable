'use strict';
/**
 * libsignal (the crypto library Baileys uses) writes with `console.*` every
 * time it opens or closes a session with a contact, printing the WHOLE object:
 * ephemeral private keys, root and chain keys. That ends up in process logs.
 *
 * `installQuietLibsignal()` drops only those messages (recognised by how they
 * start); everything else passes through. Call it once, before loading the
 * transport. Unlike a require-time side effect, it is explicit and reversible.
 */

const NOISY = /^(Closing session|Opening session|Removing old closed session|Session already (closed|open)|Closing open session in favor of incoming prekey bundle|Decrypted message with closed session|Migrating session to)/;
const METHODS = ['log', 'info', 'warn', 'debug'];
const originals = new Map();

function installQuietLibsignal({ target = console } = {}) {
  for (const method of METHODS) {
    const original = target[method];
    if (typeof original !== 'function' || original.__wacableQuiet) continue;
    const filtered = function (first, ...rest) {
      if (typeof first === 'string' && NOISY.test(first)) return undefined;
      return original.call(this, first, ...rest);
    };
    filtered.__wacableQuiet = true;
    originals.set(method, original);
    target[method] = filtered;
  }
  return () => uninstallQuietLibsignal({ target });
}

function uninstallQuietLibsignal({ target = console } = {}) {
  for (const [method, original] of originals) target[method] = original;
  originals.clear();
}

module.exports = { installQuietLibsignal, uninstallQuietLibsignal, NOISY };
