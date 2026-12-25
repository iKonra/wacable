/**
 * Every message to a group needs to know who is in it. Asking WhatsApp each
 * time is slow, and a bot that answers a lot gets its requests refused
 * (`rate-overlimit`). WhatsApp tells every change of a group, so what we know
 * is good until it does; the limit is only in case a notice gets lost. One
 * cache per connection: while it is down, nobody tells.
 */
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_GROUPS = 1000;

export class GroupCache<T> {
  private readonly groups = new Map<string, { at: number; info: Promise<T> }>();

  constructor(private readonly fetch: (group: string) => Promise<T>) {}

  get(group: string): Promise<T> {
    const known = this.groups.get(group);
    if (known && Date.now() - known.at < MAX_AGE_MS) return known.info;
    const info = this.fetch(group);
    const entry = { at: Date.now(), info };
    this.groups.delete(group);
    this.groups.set(group, entry);
    if (this.groups.size > MAX_GROUPS) this.groups.delete(this.groups.keys().next().value as string);
    info.catch(() => { if (this.groups.get(group) === entry) this.groups.delete(group); });
    return info;
  }

  /** The group changed, or may have: whoever is waiting for it gets what was asked, the next one asks again. */
  forget(group: string): void { this.groups.delete(group); }
}
