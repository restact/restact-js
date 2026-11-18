import { DatabaseSync } from "node:sqlite";
import { type Driver, schema, sqliteDialect } from "../src/index.ts";

export type Call = { sql: string; params: readonly unknown[] };

// What the store's driver sees, so a test can pin the statements a store sends and the ones it must not send.
export type Recorder = { driver: Driver; calls: Call[]; reads: Call[]; writes: Call[] };

type Kind = "sync" | "async";

// A Driver over node:sqlite. `async` drops the `sync` flag and answers with promises, so one database serves both
// paths of the shared code.
export function driverFor(db: DatabaseSync, kind: Kind = "sync", log?: Call[]): Driver {
  const all = (sql: string, params: readonly unknown[]) => {
    log?.push({ sql, params });
    return db.prepare(sql).all(...(params as never[])) as Record<string, unknown>[];
  };
  const run = (sql: string, params: readonly unknown[]) => {
    log?.push({ sql, params });
    return Number(db.prepare(sql).run(...(params as never[])).changes);
  };
  if (kind === "sync") return { sync: true, all, run };
  return {
    all: (s, p) => Promise.resolve().then(() => all(s, p)),
    run: (s, p) => Promise.resolve().then(() => run(s, p)),
  };
}

export function recorder(db: DatabaseSync, kind: Kind = "sync"): Recorder {
  const calls: Call[] = [];
  const reads: Call[] = [];
  const writes: Call[] = [];
  const inner = driverFor(db, kind, calls);
  const driver: Driver = {
    ...(inner.sync ? { sync: true as const } : {}),
    all: (s, p) => {
      reads.push({ sql: s, params: p });
      return inner.all(s, p);
    },
    run: (s, p) => {
      writes.push({ sql: s, params: p });
      return inner.run(s, p);
    },
  };
  return { driver, calls, reads, writes };
}

// The exported schema, installed the way a host's migration would install it.
export function install(db: DatabaseSync, prefix?: string) {
  for (const stmt of schema(sqliteDialect, prefix === undefined ? {} : { prefix })) db.exec(stmt);
}

export function freshDb(opts: { prefix?: string; schema?: boolean } = {}): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  if (opts.schema !== false) install(db, opts.prefix);
  return db;
}

export const enc = (s: string) => new TextEncoder().encode(s);
