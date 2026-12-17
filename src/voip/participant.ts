/**
 * Participant ids used as HKDF info by the call media keys.
 *
 * Ported from meowcaller (MIT, Rajeh Taher), util/participant.go and
 * rtp/ssrc.go.
 */

/**
 * The device-qualified id used as HKDF info for E2E SRTP: drops the resource,
 * gives a bare `@lid` the implicit `:0` device, passes anything else through.
 */
export function formatParticipantId(jid: string): string {
  const bare = jid.split('/')[0].trim();
  const at = bare.lastIndexOf('@');
  if (at <= 0) return bare;
  const user = bare.slice(0, at);
  const domain = bare.slice(at + 1);
  if (domain === 'lid' && !user.includes(':')) return `${user}:0@${domain}`;
  return bare;
}

/**
 * Ids the receive path tries as HKDF info for a peer, deduplicated in order:
 * the bare JID, its formatted form, and for a `user:device@lid` also
 * `user:0@lid` and `user@lid`.
 */
export function participantIdVariants(jid: string): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    const t = s.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  const bare = jid.split('/')[0].trim();
  push(bare);
  push(formatParticipantId(jid));
  const at = bare.lastIndexOf('@');
  if (at > 0) {
    const user = bare.slice(0, at);
    const domain = bare.slice(at + 1);
    if (domain === 'lid' && user.includes(':')) {
      const base = user.split(':')[0];
      push(`${base}:0@${domain}`);
      push(`${base}@${domain}`);
    }
  }
  return out;
}
