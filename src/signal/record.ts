/**
 * Session state. The JSON produced by `serialize()` is the format already in
 * every wacable auth folder (`session-*.json`), so existing pairings keep
 * working: version 'v1', `_sessions` keyed by base64 base key, buffers as
 * base64 strings.
 */

export const BaseKeyType = { OURS: 1, THEIRS: 2 } as const;
export const ChainType = { SENDING: 1, RECEIVING: 2 } as const;

const CLOSED_SESSIONS_MAX = 40;
const RECORD_VERSION = 'v1';

export interface Ratchet {
  ephemeralKeyPair: { pubKey: Buffer; privKey: Buffer };
  lastRemoteEphemeralKey: Buffer;
  previousCounter: number;
  rootKey: Buffer;
}

export interface IndexInfo {
  baseKey: Buffer;
  baseKeyType: number;
  /** -1 while open, otherwise the close time in ms. */
  closed: number;
  used: number;
  created: number;
  remoteIdentityKey: Buffer;
}

export interface Chain {
  chainKey: { counter: number; key?: Buffer };
  chainType: number;
  messageKeys: Record<string, Buffer>;
}

export interface PendingPreKey {
  baseKey: Buffer;
  signedKeyId: number;
  preKeyId?: number;
}

/* Serialized shapes */
interface ChainJSON {
  chainKey: { counter: number; key?: string };
  chainType: number;
  messageKeys: Record<string, string>;
}
export interface SessionEntryJSON {
  registrationId?: number;
  currentRatchet: {
    ephemeralKeyPair: { pubKey: string; privKey: string };
    lastRemoteEphemeralKey: string;
    previousCounter: number;
    rootKey: string;
  };
  indexInfo: {
    baseKey: string;
    baseKeyType: number;
    closed: number;
    used: number;
    created: number;
    remoteIdentityKey: string;
  };
  _chains: Record<string, ChainJSON>;
  pendingPreKey?: { baseKey: string; signedKeyId: number; preKeyId?: number };
}
export interface SessionRecordJSON {
  _sessions?: Record<string, SessionEntryJSON>;
  version?: string;
  registrationId?: number;
}

const b64 = (b: Buffer): string => b.toString('base64');
const buf = (s: string): Buffer => Buffer.from(s, 'base64');

export class SessionEntry {
  registrationId?: number;
  currentRatchet!: Ratchet;
  indexInfo!: IndexInfo;
  pendingPreKey?: PendingPreKey;
  private _chains: Record<string, Chain> = {};

  addChain(key: Buffer, chain: Chain): void {
    const id = b64(key);
    if (Object.hasOwn(this._chains, id)) throw new Error('Overwrite attempt');
    this._chains[id] = chain;
  }

  getChain(key: Buffer): Chain | undefined {
    return this._chains[b64(key)];
  }

  deleteChain(key: Buffer): void {
    const id = b64(key);
    if (!Object.hasOwn(this._chains, id)) throw new ReferenceError('Not Found');
    delete this._chains[id];
  }

  /**
   * Keeps the `max` most recent receiving chains. Chains are stored in
   * creation order (string keys keep insertion order, also through JSON), so
   * the first receiving chains found are the oldest.
   */
  pruneReceivingChains(max: number): void {
    const receiving = Object.keys(this._chains).filter((id) => this._chains[id]!.chainType === ChainType.RECEIVING);
    for (let i = 0; i < receiving.length - max; i++) delete this._chains[receiving[i]!];
  }

  *chains(): Generator<[Buffer, Chain]> {
    for (const [k, v] of Object.entries(this._chains)) yield [buf(k), v];
  }

  /** Deep copy, so a failed decryption attempt never leaves half-applied state. */
  clone(): SessionEntry {
    return SessionEntry.deserialize(this.serialize());
  }

  toString(): string {
    return `<SessionEntry [baseKey=${this.indexInfo?.baseKey ? b64(this.indexInfo.baseKey) : undefined}]>`;
  }

  // Never print keys, whatever logs the object.
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }

  toJSON(): SessionEntryJSON {
    return this.serialize();
  }

  serialize(): SessionEntryJSON {
    const r = this.currentRatchet;
    const i = this.indexInfo;
    const chains: Record<string, ChainJSON> = {};
    for (const [id, c] of Object.entries(this._chains)) {
      const messageKeys: Record<string, string> = {};
      for (const [idx, key] of Object.entries(c.messageKeys)) messageKeys[idx] = b64(key);
      chains[id] = {
        chainKey: { counter: c.chainKey.counter, key: c.chainKey.key && b64(c.chainKey.key) },
        chainType: c.chainType,
        messageKeys,
      };
    }
    const data: SessionEntryJSON = {
      registrationId: this.registrationId,
      currentRatchet: {
        ephemeralKeyPair: { pubKey: b64(r.ephemeralKeyPair.pubKey), privKey: b64(r.ephemeralKeyPair.privKey) },
        lastRemoteEphemeralKey: b64(r.lastRemoteEphemeralKey),
        previousCounter: r.previousCounter,
        rootKey: b64(r.rootKey),
      },
      indexInfo: {
        baseKey: b64(i.baseKey),
        baseKeyType: i.baseKeyType,
        closed: i.closed,
        used: i.used,
        created: i.created,
        remoteIdentityKey: b64(i.remoteIdentityKey),
      },
      _chains: chains,
    };
    if (this.pendingPreKey) data.pendingPreKey = { ...this.pendingPreKey, baseKey: b64(this.pendingPreKey.baseKey) };
    return data;
  }

  static deserialize(data: SessionEntryJSON): SessionEntry {
    const e = new SessionEntry();
    const r = data.currentRatchet;
    const i = data.indexInfo;
    e.registrationId = data.registrationId;
    e.currentRatchet = {
      ephemeralKeyPair: { pubKey: buf(r.ephemeralKeyPair.pubKey), privKey: buf(r.ephemeralKeyPair.privKey) },
      lastRemoteEphemeralKey: buf(r.lastRemoteEphemeralKey),
      previousCounter: r.previousCounter,
      rootKey: buf(r.rootKey),
    };
    e.indexInfo = {
      baseKey: buf(i.baseKey),
      baseKeyType: i.baseKeyType,
      closed: i.closed,
      used: i.used,
      created: i.created,
      remoteIdentityKey: buf(i.remoteIdentityKey),
    };
    for (const [id, c] of Object.entries(data._chains ?? {})) {
      const messageKeys: Record<string, Buffer> = {};
      for (const [idx, key] of Object.entries(c.messageKeys)) messageKeys[idx] = buf(key);
      e._chains[id] = {
        chainKey: { counter: c.chainKey.counter, key: c.chainKey.key ? buf(c.chainKey.key) : undefined },
        chainType: c.chainType,
        messageKeys,
      };
    }
    if (data.pendingPreKey) e.pendingPreKey = { ...data.pendingPreKey, baseKey: buf(data.pendingPreKey.baseKey) };
    return e;
  }
}

export class SessionRecord {
  sessions: Record<string, SessionEntry> = {};
  version = RECORD_VERSION;

  static createEntry(): SessionEntry {
    return new SessionEntry();
  }

  static deserialize(data: SessionRecordJSON): SessionRecord {
    if (data.version !== RECORD_VERSION) migrate(data);
    const record = new SessionRecord();
    for (const [key, entry] of Object.entries(data._sessions ?? {})) {
      record.sessions[key] = SessionEntry.deserialize(entry);
    }
    return record;
  }

  serialize(): SessionRecordJSON {
    const _sessions: Record<string, SessionEntryJSON> = {};
    for (const [key, entry] of Object.entries(this.sessions)) _sessions[key] = entry.serialize();
    return { _sessions, version: this.version };
  }

  toJSON(): SessionRecordJSON {
    return this.serialize();
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `<SessionRecord [sessions=${Object.keys(this.sessions).length}]>`;
  }

  haveOpenSession(): boolean {
    const open = this.getOpenSession();
    return !!open && typeof open.registrationId === 'number';
  }

  getSession(baseKey: Buffer): SessionEntry | undefined {
    const session = this.sessions[b64(baseKey)];
    if (session && session.indexInfo.baseKeyType === BaseKeyType.OURS) {
      throw new Error('Tried to lookup a session using our basekey');
    }
    return session;
  }

  getOpenSession(): SessionEntry | undefined {
    for (const session of Object.values(this.sessions)) {
      if (!this.isClosed(session)) return session;
    }
    return undefined;
  }

  setSession(session: SessionEntry): void {
    this.sessions[b64(session.indexInfo.baseKey)] = session;
  }

  /** Sessions, most recently used first. */
  getSessions(): SessionEntry[] {
    return Object.values(this.sessions).sort((a, b) => (b.indexInfo.used || 0) - (a.indexInfo.used || 0));
  }

  closeSession(session: SessionEntry): void {
    if (!this.isClosed(session)) session.indexInfo.closed = Date.now();
  }

  openSession(session: SessionEntry): void {
    session.indexInfo.closed = -1;
  }

  isClosed(session: SessionEntry): boolean {
    return session.indexInfo.closed !== -1;
  }

  removeOldSessions(): void {
    while (Object.keys(this.sessions).length > CLOSED_SESSIONS_MAX) {
      let oldestKey: string | undefined;
      let oldestClosed = Infinity;
      for (const [key, session] of Object.entries(this.sessions)) {
        if (session.indexInfo.closed !== -1 && session.indexInfo.closed < oldestClosed) {
          oldestKey = key;
          oldestClosed = session.indexInfo.closed;
        }
      }
      if (!oldestKey) throw new Error('Corrupt sessions object');
      delete this.sessions[oldestKey];
    }
  }

  deleteAllSessions(): void {
    this.sessions = {};
  }
}

/** Records written before versioning stored registrationId at the top level. */
function migrate(data: SessionRecordJSON): void {
  if (data.version !== undefined) throw new Error('Error migrating SessionRecord');
  if (data.registrationId) {
    for (const entry of Object.values(data._sessions ?? {})) {
      entry.registrationId ??= data.registrationId;
    }
  }
}
