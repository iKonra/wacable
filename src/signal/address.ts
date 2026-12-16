/** A Signal peer: user id plus device id, written `user.device`. */
export class ProtocolAddress {
  static from(encoded: string): ProtocolAddress {
    const match = typeof encoded === 'string' ? /^(.*)\.(\d+)$/.exec(encoded) : null;
    if (!match) throw new Error('Invalid address encoding');
    return new ProtocolAddress(match[1]!, Number(match[2]));
  }

  constructor(readonly id: string, readonly deviceId: number) {
    if (typeof id !== 'string') throw new TypeError('id required for addr');
    if (id.includes('.')) throw new TypeError('encoded addr detected');
    if (typeof deviceId !== 'number') throw new TypeError('number required for deviceId');
  }

  toString(): string {
    return `${this.id}.${this.deviceId}`;
  }

  is(other: unknown): boolean {
    return other instanceof ProtocolAddress && other.id === this.id && other.deviceId === this.deviceId;
  }
}

/** Runs jobs one at a time per key (one Signal address), in order. */
const tails = new Map<string, Promise<unknown>>();

export function queueJob<T>(bucket: string, job: () => Promise<T>): Promise<T> {
  const previous = tails.get(bucket) ?? Promise.resolve();
  const result = previous.then(job);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(bucket, tail);
  void tail.then(() => {
    if (tails.get(bucket) === tail) tails.delete(bucket);
  });
  return result;
}
