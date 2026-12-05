import { dbP, freshPrefix, install, load } from "./d1.helpers.ts";
import { sqlLedgerSuite } from "./ledger.helpers.ts";

// A real D1 binding served by miniflare, one table prefix per case.
sqlLedgerSuite({
  label: "d1Store",
  fresh: freshPrefix,
  migrate: async (p) => {
    await install(p);
  },
  exec: async (sql) => {
    await (await dbP).prepare(sql).bind().run();
  },
  rows: async (sql) => (await (await dbP).prepare(sql).bind().all()).results,
  openInstalled: async (p) => (await load()).d1Store(await dbP, { prefix: p }),
  openRecorded: async (p, sql) => {
    await install(p);
    const db = await dbP;
    return (await load()).d1Store(
      {
        ...db,
        prepare: (s: string) => {
          sql.push(s);
          return db.prepare(s);
        },
        ...(db.batch ? { batch: db.batch.bind(db) } : {}),
      },
      { prefix: p },
    );
  },
  open: async (p, opts) => {
    await install(p);
    return (await load()).d1Store(await dbP, { prefix: p, ...opts });
  },
});
