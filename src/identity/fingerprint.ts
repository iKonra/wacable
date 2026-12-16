/**
 * The identity a line presents to WhatsApp.
 *
 * - Browser fingerprint: [OS, browser, OS version]. Getting the order wrong
 *   registers a device "running Chrome as its OS", a combination no real
 *   client sends. The fingerprint is only sent when a device is LINKED (new
 *   QR); existing sessions are not affected.
 * - Deterministic per phone: the same number always looks like the same
 *   computer, instead of a new random browser on every pairing.
 * - Country: a +54 line always connecting "from the United States" does not
 *   look like a real Argentinian browser.
 * - Language: a real browser in Argentina sends 'es', not 'en'.
 */
import type { Identity } from '../transport/transport';

export type BrowserTuple = readonly [os: string, browser: string, osVersion: string];

export const BROWSER_POOL: readonly BrowserTuple[] = Object.freeze(([
  ['Windows', 'Chrome', '10.0.22631'],
  ['Windows', 'Chrome', '10.0.26100'],
  ['Windows', 'Chrome', '10.0.19045'],
  ['Windows', 'Edge', '10.0.22631'],
  ['Windows', 'Edge', '10.0.26100'],
  ['Windows', 'Firefox', '10.0.22631'],
  ['Mac OS', 'Chrome', '14.7.1'],
  ['Mac OS', 'Chrome', '15.3.2'],
  ['Mac OS', 'Safari', '15.4.1'],
  ['Mac OS', 'Firefox', '14.6.1'],
  ['Ubuntu', 'Chrome', '22.04.4'],
  ['Ubuntu', 'Firefox', '24.04.1']
] as const).map((b) => Object.freeze(b) as BrowserTuple));

// Longest prefixes first (1 is NANP).
export const COUNTRY_BY_PREFIX: ReadonlyArray<readonly [string, string]> = [
  ['598', 'UY'], ['595', 'PY'], ['593', 'EC'], ['591', 'BO'], ['507', 'PA'],
  ['506', 'CR'], ['503', 'SV'], ['502', 'GT'], ['504', 'HN'], ['505', 'NI'],
  ['351', 'PT'], ['54', 'AR'], ['52', 'MX'], ['57', 'CO'], ['56', 'CL'],
  ['51', 'PE'], ['58', 'VE'], ['55', 'BR'], ['34', 'ES'], ['44', 'GB'],
  ['49', 'DE'], ['33', 'FR'], ['39', 'IT'], ['91', 'IN'], ['62', 'ID'],
  ['1', 'US']
];

export const LANGUAGE_BY_COUNTRY: Readonly<Record<string, string>> = {
  AR: 'es', UY: 'es', PY: 'es', EC: 'es', BO: 'es', PA: 'es', CR: 'es', SV: 'es',
  GT: 'es', HN: 'es', NI: 'es', MX: 'es', CO: 'es', CL: 'es', PE: 'es', VE: 'es',
  ES: 'es', BR: 'pt', PT: 'pt', US: 'en', GB: 'en', DE: 'de', FR: 'fr', IT: 'it',
  IN: 'en', ID: 'id'
};

function hashString(s: string): number {
  let hash = 0;
  for (let i = 0; i < s.length; i++) { hash = ((hash << 5) - hash) + s.charCodeAt(i); hash |= 0; }
  return Math.abs(hash);
}

/** Stable [OS, browser, version] for a phone number. */
export function browserForPhone(phone: string | number, pool: readonly BrowserTuple[] = BROWSER_POOL): BrowserTuple {
  return pool[hashString(String(phone)) % pool.length]!;
}

/** ISO 3166-1 alpha-2 country for an international phone number ('US' if unknown). */
export function countryForPhone(phone: string | number | null | undefined): string {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  const hit = COUNTRY_BY_PREFIX.find(([prefix]) => digits.startsWith(prefix));
  return hit ? hit[1] : 'US';
}

/** ISO 639-1 language a real browser in that country would send ('en' if unknown). */
export function languageForCountry(countryCode: string | null | undefined): string {
  return LANGUAGE_BY_COUNTRY[String(countryCode || '').toUpperCase()] || 'en';
}

/** Everything a transport needs to present a coherent identity for `phone`. */
export function identityForPhone(phone: string | number, { pool }: { pool?: readonly BrowserTuple[] } = {}): Identity {
  const country = countryForPhone(phone);
  return { browser: browserForPhone(phone, pool), country, language: languageForCountry(country) };
}
