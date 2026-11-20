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

export const obj = (over: Record<string, unknown> = {}) => ({
  owner: "alice",
  members: {},
  ...over,
});
export const verb = (over: Record<string, unknown> = {}) =>
  ({
    pattern: "/animals/dogs",
    name: "noise",
    declarations: { kind: "function" },
    owner: "alice",
    lang: "javascript",
    code: enc("export default () => 'woof'"),
    ...over,
  }) as never;
// The two schema refusals every backend reports.
export const MSG = (prefix = "restact_") =>
  `@restact/store-sql: schema 1 is not installed under prefix ${prefix}; run the exported schema`;
export const NEWER = (compat: number, prefix = "restact_") =>
  `@restact/store-sql: the tables under prefix ${prefix} need schema ${compat} ` +
  `or newer and this build is schema 1; upgrade @restact/store-sql`;

// A driver over node:sqlite whose statements matching `fails` throw (or reject) `error`, for pinning which
// statements consult `lostRace`. `seen` holds every error `lostRace` was asked about; `calls` every statement tried.
export function faulty(
  db: DatabaseSync,
  kind: Kind,
  fails: (sql: string) => boolean,
  error: unknown,
  lostRace?: (e: unknown) => boolean,
) {
  const inner = driverFor(db, kind);
  const calls: string[] = [];
  const seen: unknown[] = [];
  const state = { fired: 0 };
  const boom = (): never => {
    state.fired++;
    if (kind === "sync") throw error;
    return Promise.reject(error) as never;
  };
  const driver: Driver = {
    ...inner,
    all: (sql, params) => {
      calls.push(sql);
      return fails(sql) ? boom() : inner.all(sql, params);
    },
    run: (sql, params) => {
      calls.push(sql);
      return fails(sql) ? boom() : inner.run(sql, params);
    },
    ...(lostRace
      ? {
          lostRace: (e: unknown) => {
            seen.push(e);
            return lostRace(e);
          },
        }
      : {}),
  };
  return { driver, calls, seen, state };
}

// Byte equality that prints nothing large on failure.
export const same = (a: Uint8Array | undefined, b: Uint8Array) =>
  a !== undefined && Buffer.from(a).equals(Buffer.from(b));
