// Every line in one Postgres table: session, queue, limits and polls. npm install pg
//
//   const manager = new LineManager({ store: await postgresStore(new Pool()) });
export const postgresStore = async (pool, table = 'wacable') => {
  await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (line text, name text COLLATE "C", value text NOT NULL, PRIMARY KEY (line, name))`);
  return {
    lines: async () => (await pool.query(`SELECT DISTINCT line FROM ${table}`)).rows.map((r) => r.line),
    async get(line, names) {
      const { rows } = await pool.query(`SELECT name, value FROM ${table} WHERE line = $1 AND name = ANY($2)`, [line, names]);
      const found = new Map(rows.map((r) => [r.name, r.value]));
      return names.map((name) => found.get(name));
    },
    names: async (line, start) => (await pool.query(`SELECT name FROM ${table} WHERE line = $1 AND starts_with(name, $2)`, [line, start])).rows.map((r) => r.name),
    // one statement, so it is all or nothing without a transaction
    set(line, entries) {
      const gone = Object.keys(entries).filter((name) => entries[name] === null), kept = Object.entries(entries).filter(([, text]) => text !== null);
      return pool.query(`WITH gone AS (DELETE FROM ${table} WHERE line = $1 AND name = ANY($2))
        INSERT INTO ${table} (line, name, value) SELECT $1, * FROM unnest($3::text[], $4::text[]) ON CONFLICT (line, name) DO UPDATE SET value = excluded.value`,
      [line, gone, kept.map(([name]) => name), kept.map(([, text]) => text)]);
    },
    delete: (line) => pool.query(`DELETE FROM ${table} WHERE line = $1`, [line])
  };
};
