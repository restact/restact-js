// What the d1 test files share: one Miniflare instance per test file (each file imports this module afresh in its own
// process), and a store on its own table prefix per test (ADR 0016). There is no environment gate.
//
// The D1 database lives in a worker, where D1 runs in production, and the tests reach it by HTTP. Miniflare's Node proxy
// (getD1Database) does not serve a concurrent test: it answers `prepare`, `bind` and the first call of every
// statement with a blocking `Atomics.wait` on the main thread, and workerd closes a connection that has sent no
// request headers for 15 s. A starved machine holds the thread in those waits that long, and a request opened before
// them fails with "other side closed" (restact-js#626).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Agent, type IncomingMessage, request } from "node:http";
import { json } from "node:stream/consumers";
import { after, afterEach } from "node:test";
import type { ArtifactStore, ObjectStore, VerbStore } from "@restact/core";
import { Miniflare } from "miniflare";
import type { D1Like } from "../src/d1.ts";

// A statement, or a batch of them, per request. A blob crosses as base64 and comes back as D1 gives it, an array of numbers.
const worker = `
const bytes = (v) => {
  if (v === null || typeof v !== "object" || typeof v.$bytes !== "string") return v;
  const bin = atob(v.$bytes);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
export default {
  async fetch(request, env) {
    try {
      const { batch, statements } = await request.json();
      const bound = (s) => env.DB.prepare(s.sql).bind(...s.params.map(bytes));
      if (batch) return Response.json(await env.DB.batch(statements.map(bound)));
      const [s] = statements;
      return Response.json(await bound(s)[s.op]());
    } catch (e) {
      return Response.json({ error: String(e?.message ?? e) }, { status: 500 });
    }
  },
};`;
const mf = new Miniflare({
  host: "127.0.0.1",
  modules: true,
  script: worker,
  d1Databases: { DB: "store-sql-test" },
});
// Without this the test process does not exit.
after(() => mf.dispose());

// JSON carries what the store binds: strings, numbers, null and bytes. Anything else fails here rather than binding wrong.
const wire = (_: string, v: unknown) => {
  if (v === undefined) throw new TypeError("a statement parameter is undefined");
  if (v instanceof ArrayBuffer) return { $bytes: Buffer.from(v).toString("base64") };
  if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString("base64") };
  if (typeof v === "bigint" || (typeof v === "number" && !Number.isFinite(v)))
    throw new TypeError(`a statement parameter JSON cannot carry: ${String(v)}`);
  return v;
};
// A fresh connection per statement exhausts local ports on a large suite. Reuse them within
// a case, but never hand the next case a socket workerd may have closed while a large result
// was being compared on the main thread. A failed statement must never be replayed.
let agent = new Agent({ keepAlive: true });
afterEach(() => {
  agent.destroy();
  agent = new Agent({ keepAlive: true });
});

const send = async (body: object) => {
  const url = await mf.ready;
  const data = JSON.stringify(body, wire);
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(url, { agent, method: "POST" }, resolve);
    req.on("error", reject);
    req.end(data);
  });
  const out = (await json(res)) as { error?: string };
  if (res.statusCode !== 200) throw new Error(out.error ?? `D1 worker returned ${res.statusCode}`);
  return out;
};

type Stmt = {
  all(): Promise<{ results: Record<string, unknown>[] }>;
  run(): Promise<{ meta: { changes: number } }>;
};
type Db = {
  prepare(sql: string): Stmt & { bind(...params: unknown[]): Stmt };
  batch(statements: Stmt[]): Promise<{ meta: { changes: number } }[]>;
};
const sent = new WeakMap<object, { sql: string; params: unknown[] }>();
const stmt = (sql: string, params: unknown[]): Stmt => {
  const one = (op: "all" | "run") => send({ statements: [{ sql, params, op }] }) as never;
  const s: Stmt = { all: () => one("all"), run: () => one("run") };
  sent.set(s, { sql, params });
  return s;
};
const db: Db = {
  prepare: (sql) => ({ ...stmt(sql, []), bind: (...params) => stmt(sql, params) }),
  batch: (statements) =>
    send({
      batch: true,
      statements: statements.map((s) => {
        const t = sent.get(s);
        assert.ok(t, "a statement from this binding");
        return t;
      }),
    }) as never,
};
export const dbP = Promise.resolve(db);
// The suites run on the HTTP binding above, which passes D1's own results through. Miniflare's binding is
// pinned only as a D1Like, in d1.test.ts.
export const miniflareBinding = () => mf.getD1Database("DB");

// Loaded lazily, so a missing module fails each test and not the whole file.
export const load = () => import("../src/d1.ts");

let seq = 0;
export const freshPrefix = () => `d1t_${(seq++).toString(36)}_${randomBytes(3).toString("hex")}_`;

type Opts = { namespace?: string; pageSize?: number };
type Stores = {
  objects: Required<ObjectStore>;
  verbs: Required<VerbStore>;
  artifacts: ArtifactStore;
};
export const storeOn = async (db: D1Like, prefix: string, opts: Opts = {}) =>
  (await load()).d1Store(db, { prefix, ...opts }) as Stores;
export const install = async (prefix: string, db?: D1Like) => {
  const target = db ?? (await dbP);
  for (const s of (await load()).d1Schema({ prefix })) await target.prepare(s).bind().run();
};
// A store on its own table set, with the schema run as a host's migration would.
export async function make(opts: Opts = {}, wrap: (db: D1Like) => D1Like = (d) => d) {
  const prefix = freshPrefix();
  await install(prefix);
  return { prefix, ...(await storeOn(wrap(await dbP), prefix, opts)) };
}

// A D1Like that tells `hook` about every statement and the rows each SELECT returned.
export function spy(inner: D1Like, hook: (sql: string, rows?: number) => void): D1Like {
  return {
    prepare: (sql) => {
      const st = inner.prepare(sql);
      return {
        bind: (...p) => {
          const b = st.bind(...p);
          return {
            all: async () => {
              const r = await b.all();
              hook(sql, r.results.length);
              return r;
            },
            run: () => {
              hook(sql);
              return b.run();
            },
          };
        },
      };
    },
  };
}

export const won = (v: unknown): string => {
  assert.equal(typeof v, "string", "the write wins");
  return v as string;
};
