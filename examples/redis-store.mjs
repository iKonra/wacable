// Every line in Redis: session, queue, limits and polls. npm install redis
//
//   const redis = await createClient({ url: process.env.REDIS_URL }).connect();
//   const manager = new LineManager({ store: redisStore(redis) });
//
// Turn on persistence in Redis (appendonly yes): without it, restarting the
// server unlinks every phone.
export const redisStore = (redis, prefix = 'wacable') => {
  const all = `${prefix}:lines`, key = (line) => `${prefix}:line:${line}`;
  return {
    lines: () => redis.sMembers(all),
    get: (line, names) => redis.hmGet(key(line), names),
    names: async (line, start) => (await redis.hKeys(key(line))).filter((name) => name.startsWith(start)),
    set(line, entries) {
      const tx = redis.multi().sAdd(all, line);
      for (const [name, text] of Object.entries(entries)) text === null ? tx.hDel(key(line), name) : tx.hSet(key(line), name, text);
      return tx.exec();
    },
    delete: (line) => redis.multi().del(key(line)).sRem(all, line).exec()
  };
};
