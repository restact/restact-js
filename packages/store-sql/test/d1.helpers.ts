// What the d1 test files share: one Miniflare instance per test file (each file imports this module afresh in its own
// process), and a store on its own table prefix per test (ADR 0016). There is no environment gate.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after } from "node:test";
import type { ArtifactStore, ObjectStore, VerbStore } from "@restact/core";
import { Miniflare } from "miniflare";
import type { D1Like } from "../src/d1.ts";

export const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('ok'); } }",
  d1Databases: { DB: "store-sql-test" },
});
// Without this the test process does not exit.
after(() => mf.dispose());
export const dbP = mf.getD1Database("DB");

// Loaded lazily, so a missing module fails each test and not the whole file.
export const load = () => import("../src/d1.ts");

let seq = 0;
export const freshPrefix = () => `d1t_${(seq++).toString(36)}_${randomBytes(3).toString("hex")}_`;

export type Opts = { namespace?: string; pageSize?: number };
export type Stores = {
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
