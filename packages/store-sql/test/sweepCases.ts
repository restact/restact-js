// The artifact sweep (stackumi/restact-js#173) over one backend: the cases are shared, each backend's test file passes
// the way it makes a store's tables. Tables are seeded and read with raw SQL, so the cases pin the effect on the rows
// and never how a sweep is written; the one thing read from the statements is which kind ran and how many rows it
// bound or changed. Every test gets its own table prefix, because the automatic sweep's interval state is per process.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as store from "../src/index.ts";
import { same } from "./helpers.ts";

export type Env = { driver: store.Driver; dialect: store.Dialect; prefix: string };
export type Backend = { name: string; make(): Promise<Env> };

type SweepOptions = NonNullable<store.StoreOptions["artifactSweep"]>;
export type Opts = store.StoreOptions & { artifactSweep?: false | SweepOptions };

const HOUR = 3_600_000;
const DAY = 86_400_000;
const EXPIRE = 30 * DAY;
const T0 = 1_700_000_000_000;
const MiB = 1_048_576;
const tiny = new Uint8Array([7, 8, 9]);
const bytesOf = (n: number, seed = 1) =>
  Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);
const boom = new Error("rjs173 injected failure");

type Seen = { sql: string; params: readonly unknown[]; changed?: number };
type Hooks = {
  before?(sql: string): void | Promise<void>;
  after?(sql: string): void;
  fail?(sql: string): boolean;
  report?(sql: string, changed: number): number;
  perRead?: number;
};

// A driver over the backend's that records every statement and can wait, throw, or misreport a row count.
function spy(inner: store.Driver, h: Hooks = {}) {
  const log: Seen[] = [];
  const enter = async (sql: string, params: readonly unknown[]) => {
    const seen: Seen = { sql, params };
    log.push(seen);
    await h.before?.(sql);
    if (h.fail?.(sql)) throw boom;
    return seen;
  };
  const perRead = h.perRead ?? inner.chunksPerRead;
  const driver: store.Driver = {
    all: async (sql, params) => {
      await enter(sql, params);
      const rows = await inner.all(sql, params);
      h.after?.(sql);
      return rows;
    },
    run: async (sql, params) => {
      const seen = await enter(sql, params);
      const n = Number(await inner.run(sql, params));
      seen.changed = n;
      h.after?.(sql);
      return h.report ? h.report(sql, n) : n;
    },
    ...(inner.lostRace ? { lostRace: inner.lostRace } : {}),
    ...(perRead === undefined ? {} : { chunksPerRead: perRead }),
  };
  return { driver, log };
}

function kit(env: Env) {
  const arts = `${env.prefix}artifacts`;
  const chunks = `${env.prefix}artifact_chunks`;
  const fix = (sql: string) => {
    let i = 0;
    return sql.replace(/\?/g, () => env.dialect.param(++i));
  };
  const run = async (sql: string, params: unknown[] = []) => {
    await env.driver.run(fix(sql), params);
  };
  const rows = async (sql: string, params: unknown[] = []) =>
    (await env.driver.all(fix(sql), params)) as Record<string, unknown>[];
  const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
  const into = (n: string, table: string) =>
    n === `DELETE FROM ${table}` || n.startsWith(`DELETE FROM ${table} `);
  const kindOf = (sql: string) => {
    const n = norm(sql);
    if (into(n, arts)) return "headSweep";
    if (into(n, chunks)) return /put_at/.test(n) ? "chunkSweep" : "drop";
    if (/^(UPDATE|INSERT INTO) /.test(n) && n.split(" ")[n.startsWith("UPDATE") ? 1 : 2] === arts)
      return "swap";
    if (n.startsWith(`INSERT INTO ${chunks} `)) return "chunkInsert";
    if (n.startsWith(`SELECT bytes FROM ${chunks} `)) return "chunkRead";
    return "other";
  };
  return {
    arts,
    chunks,
    kindOf,
    // The sweep statements among the logged ones, as "head" and "chunk" in the order they ran.
    sweeps: (log: Seen[]) =>
      log.flatMap((s) => {
        const k = kindOf(s.sql);
        return k === "headSweep" ? ["head"] : k === "chunkSweep" ? ["chunk"] : [];
      }),
    // A head with n chunk rows; the chunk rows carry chunkAt, the head putAt.
    head: async (ns: string, key: string, gen: string, putAt: number, n = 1, chunkAt = putAt) => {
      await run(
        "INSERT INTO " +
          arts +
          " (ns, key, gen, chunks, bytes_len, put_at) VALUES (?, ?, ?, ?, ?, ?)",
        [ns, key, gen, n, n * tiny.length, putAt],
      );
      for (let i = 0; i < n; i++) await kitChunk(ns, key, gen, i, chunkAt);
    },
    chunk: (ns: string, key: string, gen: string, i: number, putAt: number) =>
      kitChunk(ns, key, gen, i, putAt),
    orphans: async (ns: string, n: number, putAt: number, tag = "o") => {
      for (let j = 0; j < n; j++) await kitChunk(ns, tag + j, "gx", 0, putAt);
    },
    heads: async (ns: string) =>
      (await rows(`SELECT key FROM ${arts} WHERE ns = ? ORDER BY key`, [ns])).map((r) =>
        String(r.key),
      ),
    chunkIds: async (ns: string) =>
      (await rows(`SELECT key, gen, i FROM ${chunks} WHERE ns = ? ORDER BY key, gen, i`, [ns])).map(
        (r) => `${r.key}/${r.gen}/${r.i}`,
      ),
    headPutAt: async (ns: string, key: string) =>
      (await rows(`SELECT put_at FROM ${arts} WHERE ns = ? AND key = ?`, [ns, key])).map((r) =>
        Number(r.put_at),
      ),
  };
  async function kitChunk(ns: string, key: string, gen: string, i: number, putAt: number) {
    await run(`INSERT INTO ${chunks} (ns, key, gen, i, bytes, put_at) VALUES (?, ?, ?, ?, ?, ?)`, [
      ns,
      key,
      gen,
      i,
      tiny,
      putAt,
    ]);
  }
}

const others = (ids: string[], key: string) => ids.filter((x) => !x.startsWith(`${key}/`));

export function sweepCases(backend: Backend) {
  async function setup(ns = "mine") {
    const env = await backend.make();
    const k = kit(env);
    const clock = { t: T0 };
    const now = () => clock.t;
    const open = (opts: Opts = {}, hooks?: Hooks, namespace = ns) => {
      const s = spy(env.driver, hooks);
      const st = store.sqlStore(s.driver, env.dialect, {
        prefix: env.prefix,
        namespace,
        now,
        ...opts,
      });
      return { s, a: st.artifacts, st };
    };
    // The primitive over a raw driver, scoped to the store's own tables and namespace unless told otherwise.
    const sweep = (o: Record<string, unknown> = {}, driver: store.Driver = env.driver) =>
      store.sweepArtifacts(driver, env.dialect, { prefix: env.prefix, namespace: ns, now, ...o });
    return { env, k, clock, now, open, sweep, ns };
  }

  describe(`${backend.name}: the automatic sweep`, () => {
    it("runs by default on the default windows: run 1 deletes expired heads, run 2 orphan chunks", async () => {
      const { k, a, clock } = await setup().then((c) => ({ ...c, a: c.open().a }));
      await k.head("mine", "old", "g-old", T0 - EXPIRE - 1000);
      await k.head("mine", "young", "g-young", T0 - EXPIRE + 60_000);
      await k.chunk("mine", "orph", "g-o1", 0, T0 - 10);
      await k.chunk("mine", "orph", "g-o2", 0, T0 + 60_000);

      await a.put("live", tiny);
      assert.deepEqual(
        await k.heads("mine"),
        ["live", "young"],
        "the expired head is gone when put resolves",
      );
      let ids = others(await k.chunkIds("mine"), "live");
      assert.ok(
        ids.includes("old/g-old/0"),
        "run 1 touches heads only: the chunk of the deleted head waits",
      );
      assert.ok(ids.includes("orph/g-o1/0"), "run 1 touches heads only: the orphan waits");

      clock.t = T0 + HOUR + 1;
      await a.put("live", tiny);
      ids = await k.chunkIds("mine");
      assert.deepEqual(
        others(ids, "live"),
        ["orph/g-o2/0", "young/g-young/0"],
        "run 2 removed the old orphans, kept the young orphan and the chunk a head names",
      );
      assert.equal(ids.filter((x) => x.startsWith("live/")).length, 1);
    });

    it("honours artifactSweep windows and interval", async () => {
      const c = await setup();
      const { a } = c.open({
        artifactSweep: { intervalMs: 1000, orphanAfterMs: 5000, expireAfterMs: 20_000 },
      });
      await c.k.head("mine", "h-old", "g1", T0 - 20_001);
      await c.k.head("mine", "h-new", "g2", T0 - 19_000);
      await c.k.chunk("mine", "o", "gA", 0, T0 - 4000);
      await c.k.chunk("mine", "o", "gB", 0, T0 - 3000);
      await a.put("live", tiny);
      assert.deepEqual(await c.k.heads("mine"), ["h-new", "live"]);
      c.clock.t = T0 + 1001;
      await a.put("live", tiny);
      assert.deepEqual(others(await c.k.chunkIds("mine"), "live"), ["h-new/g2/0", "o/gB/0"]);
    });

    it("runs at most once per interval and alternates head and chunk statements", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: { intervalMs: 1000 } });
      const counts: number[] = [];
      for (const dt of [0, 999, 1001, 1500, 2002]) {
        c.clock.t = T0 + dt;
        await a.put("live", tiny);
        counts.push(c.k.sweeps(s.log).length);
      }
      assert.deepEqual(counts, [1, 1, 2, 2, 3], "no run inside the interval");
      assert.deepEqual(c.k.sweeps(s.log), ["head", "chunk", "head"]);
    });

    it("each run is one statement and does only its own kind of work", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: { intervalMs: 1000 } });
      const at = async (dt: number) => {
        c.clock.t = T0 + dt;
        const before = c.k.sweeps(s.log).length;
        await a.put("live", tiny);
        return c.k.sweeps(s.log).slice(before);
      };
      await c.k.head("mine", "e1", "ge1", T0 - EXPIRE - 1);
      await c.k.chunk("mine", "o1", "gx", 0, T0 - 2 * HOUR);
      assert.deepEqual(await at(0), ["head"]);
      assert.deepEqual(await c.k.heads("mine"), ["live"]);
      assert.deepEqual(others(await c.k.chunkIds("mine"), "live"), ["e1/ge1/0", "o1/gx/0"]);
      assert.deepEqual(await at(1001), ["chunk"]);
      assert.deepEqual(others(await c.k.chunkIds("mine"), "live"), []);

      await c.k.head("mine", "e2", "ge2", T0 - EXPIRE - 1);
      await c.k.chunk("mine", "o2", "gx", 0, T0 - 2 * HOUR);
      assert.deepEqual(await at(2002), ["head"]);
      assert.deepEqual(await c.k.heads("mine"), ["live"]);
      assert.deepEqual(others(await c.k.chunkIds("mine"), "live"), ["e2/ge2/0", "o2/gx/0"]);
      assert.deepEqual(await at(3003), ["chunk"]);
      assert.deepEqual(others(await c.k.chunkIds("mine"), "live"), []);
    });

    it("deletes at most 100 expired heads per run", async () => {
      const c = await setup();
      const { a } = c.open({ artifactSweep: { intervalMs: 1000 } });
      for (let j = 0; j < 150; j++)
        await c.k.head("mine", `e${String(j).padStart(3, "0")}`, "g", T0 - EXPIRE - 1, 0);
      const left = async () => (await c.k.heads("mine")).filter((x) => x !== "live").length;
      await a.put("live", tiny);
      assert.equal(await left(), 50, "run 1: 100 of 150");
      c.clock.t = T0 + 1001;
      await a.put("live", tiny);
      assert.equal(await left(), 50, "run 2 is the chunk pass");
      c.clock.t = T0 + 2002;
      await a.put("live", tiny);
      assert.equal(await left(), 0, "run 3: the other 50");
    });

    it("deletes at most 100 orphan chunk rows per run, so 150 need two chunk runs", async () => {
      const c = await setup();
      const { a } = c.open({ artifactSweep: { intervalMs: 1000 } });
      await c.k.orphans("mine", 150, T0 - 2 * HOUR);
      const left = async () => others(await c.k.chunkIds("mine"), "live").length;
      await a.put("live", tiny);
      assert.equal(await left(), 150, "run 1 is the head pass");
      c.clock.t = T0 + 1001;
      await a.put("live", tiny);
      assert.equal(await left(), 50, "run 2: 100 of 150");
      c.clock.t = T0 + 2002;
      await a.put("live", tiny);
      assert.equal(await left(), 50);
      c.clock.t = T0 + 3003;
      await a.put("live", tiny);
      assert.equal(await left(), 0, "run 4: the other 50");
    });

    it("binds at most 100 parameters in a sweep statement (D1's cap) and changes at most 100 rows", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: { intervalMs: 1000 } });
      await c.k.orphans("mine", 120, T0 - 2 * HOUR);
      for (let j = 0; j < 120; j++) await c.k.head("mine", `e${j}`, "g", T0 - EXPIRE - 1, 0);
      for (const dt of [0, 1001, 2002, 3003]) {
        c.clock.t = T0 + dt;
        await a.put("live", tiny);
      }
      const sweeps = s.log.filter((x) => ["headSweep", "chunkSweep"].includes(c.k.kindOf(x.sql)));
      assert.equal(sweeps.length, 4);
      for (const x of sweeps) {
        assert.ok(x.params.length <= 100, `params ${x.params.length}`);
        assert.ok((x.changed ?? 0) <= 100);
      }
      assert.ok(
        sweeps.some((x) => x.changed === 100),
        "the bound was reached",
      );
    });

    it("never deletes chunk rows of a generation a head names, however old", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: { intervalMs: 1000 } });
      await c.k.head("mine", "five-days", "g5", T0 - 5 * DAY, 3);
      await c.k.head("mine", "fresh-head", "gf", T0, 2, T0 - 10 * DAY);
      const before = await c.k.chunkIds("mine");
      for (const dt of [0, 1001, 2002, 3003]) {
        c.clock.t = T0 + dt;
        await a.put("live", tiny);
      }
      assert.equal(c.k.sweeps(s.log).length, 4, "every run happened");
      const after = others(await c.k.chunkIds("mine"), "live");
      assert.deepEqual(after, before);
    });

    it("leaves a put in progress alone: its chunks are newer than orphanAfterMs", async () => {
      const c = await setup();
      let result: unknown;
      let swapped = false;
      const { a } = c.open(
        { artifactSweep: false },
        {
          before: async (sql) => {
            if (c.k.kindOf(sql) !== "swap" || swapped) return;
            swapped = true;
            assert.equal(
              (await c.k.chunkIds("mine")).length,
              2,
              "both chunks are written, no head yet",
            );
            c.clock.t = T0 + HOUR - 1000;
            result = await c.sweep();
          },
        },
      );
      const data = bytesOf(2 * MiB, 5);
      await a.put("k", data);
      assert.ok(swapped, "the hook ran between the chunk inserts and the swap");
      assert.deepEqual(result, { artifacts: 0, chunks: 0, done: true });
      assert.ok(same(await a.get("k"), data));
    });

    it("runs after the put's own write, including the replaced generation's delete", async () => {
      const c = await setup();
      await c.k.head("mine", "k", "g0", T0);
      const { a, s } = c.open();
      await a.put("k", tiny);
      const kinds = s.log.map((x) => c.k.kindOf(x.sql));
      const swap = kinds.indexOf("swap");
      const drop = kinds.indexOf("drop");
      const sweepAt = kinds.indexOf("headSweep");
      assert.ok(swap >= 0 && drop > swap && sweepAt > drop, kinds.join(","));
    });

    it("swallows a sweep error: the put resolves and the bytes are readable", async () => {
      const c = await setup();
      const { a, s } = c.open(
        { artifactSweep: { intervalMs: 1000 } },
        { fail: (sql) => ["headSweep", "chunkSweep"].includes(c.k.kindOf(sql)) },
      );
      for (const [dt, data] of [
        [0, bytesOf(10, 1)],
        [1001, bytesOf(10, 2)],
      ] as const) {
        c.clock.t = T0 + dt;
        await a.put("k", data);
        assert.ok(same(await a.get("k"), data));
      }
      assert.deepEqual(
        c.k.sweeps(s.log),
        ["head", "chunk"],
        "both kinds were attempted and failed",
      );
    });

    it("skips the run when the put's signal aborted, and runs it otherwise", async () => {
      const c = await setup();
      await c.k.head("mine", "old", "go", T0 - EXPIRE - 1, 0);
      await c.k.head("ctl", "old", "go", T0 - EXPIRE - 1, 0);
      const ac = new AbortController();
      const aborted = c.open(
        {},
        { after: (sql) => (c.k.kindOf(sql) === "swap" ? ac.abort(new Error("stop")) : undefined) },
      );
      await aborted.a.put("k", tiny, { signal: ac.signal });
      assert.ok(ac.signal.aborted, "the abort fired after the head landed");
      assert.deepEqual(c.k.sweeps(aborted.s.log), []);
      assert.deepEqual(await c.k.heads("mine"), ["k", "old"]);

      const control = c.open({}, undefined, "ctl");
      await control.a.put("k", tiny);
      assert.deepEqual(c.k.sweeps(control.s.log), ["head"]);
      assert.deepEqual(await c.k.heads("ctl"), ["k"]);
    });

    it("is scoped to the store's own namespace", async () => {
      const c = await setup();
      const { a } = c.open({ artifactSweep: { intervalMs: 1000 } });
      await c.k.head("other", "old", "go", T0 - EXPIRE - 1);
      await c.k.chunk("other", "orph", "gx", 0, T0 - 2 * HOUR);
      await c.k.head("mine", "old", "go", T0 - EXPIRE - 1);
      await c.k.chunk("mine", "orph", "gx", 0, T0 - 2 * HOUR);
      await a.put("live", tiny);
      c.clock.t = T0 + 1001;
      await a.put("live", tiny);
      assert.deepEqual(await c.k.heads("mine"), ["live"]);
      assert.deepEqual(others(await c.k.chunkIds("mine"), "live"), []);
      assert.deepEqual(await c.k.heads("other"), ["old"]);
      assert.deepEqual(await c.k.chunkIds("other"), ["old/go/0", "orph/gx/0"]);
    });

    it("artifactSweep: false runs no sweep statement, while the default does", async () => {
      const c = await setup();
      await c.k.head("off", "old", "go", T0 - EXPIRE - 1, 0);
      await c.k.head("ctl", "old", "go", T0 - EXPIRE - 1, 0);
      const off = c.open({ artifactSweep: false }, undefined, "off");
      const ctl = c.open({}, undefined, "ctl");
      for (const dt of [0, 10 * HOUR, 20 * HOUR]) {
        c.clock.t = T0 + dt;
        await off.a.put("k", tiny);
        await ctl.a.put("k", tiny);
      }
      assert.ok(c.k.sweeps(ctl.s.log).length > 0, "the control sweeps");
      assert.deepEqual(await c.k.heads("ctl"), ["k"]);
      assert.deepEqual(c.k.sweeps(off.s.log), []);
      assert.ok(!off.s.log.some((x) => c.k.kindOf(x.sql) === "headSweep"));
      assert.deepEqual(await c.k.heads("off"), ["k", "old"]);
    });

    it("two stores on one prefix and namespace share one interval; another namespace has its own", async () => {
      const c = await setup();
      const first = c.open();
      const second = c.open();
      const elsewhere = c.open({}, undefined, "elsewhere");
      await first.a.put("a", tiny);
      c.clock.t = T0 + 1;
      await second.a.put("b", tiny);
      await elsewhere.a.put("c", tiny);
      assert.equal(c.k.sweeps(first.s.log).length, 1);
      assert.deepEqual(c.k.sweeps(second.s.log), [], "ran once for the pair");
      assert.equal(c.k.sweeps(elsewhere.s.log).length, 1);
    });
  });

  describe(`${backend.name}: sweepArtifacts`, () => {
    it("deletes expired heads and orphan chunks and reports the rows", async () => {
      const c = await setup();
      for (const j of [1, 2, 3]) await c.k.head("mine", `e${j}`, `ge${j}`, T0 - EXPIRE - 1000);
      await c.k.chunk("mine", "o1", "gx", 0, T0 - 2 * HOUR);
      await c.k.chunk("mine", "o2", "gx", 0, T0 - 2 * HOUR);
      await c.k.chunk("mine", "recent", "gx", 0, T0 - 10 * 60_000);
      await c.k.head("mine", "live", "gl", T0 - DAY, 2);
      const r = await c.sweep();
      assert.deepEqual(r, { artifacts: 3, chunks: 5, done: true });
      assert.deepEqual(await c.k.heads("mine"), ["live"]);
      assert.deepEqual(await c.k.chunkIds("mine"), ["live/gl/0", "live/gl/1", "recent/gx/0"]);
      assert.deepEqual(await c.sweep(), { artifacts: 0, chunks: 0, done: true });
    });

    it("takes the windows from its options, strictly older", async () => {
      const c = await setup();
      await c.k.head("mine", "gone", "g1", T0 - 10_001, 0);
      await c.k.head("mine", "kept", "g2", T0 - 9999, 0);
      await c.k.chunk("mine", "o1", "gx", 0, T0 - 1001);
      await c.k.chunk("mine", "o2", "gx", 0, T0 - 999);
      const r = await c.sweep({ orphanAfterMs: 1000, expireAfterMs: 10_000 });
      assert.deepEqual(r, { artifacts: 1, chunks: 1, done: true });
      assert.deepEqual(await c.k.heads("mine"), ["kept"]);
      assert.deepEqual(await c.k.chunkIds("mine"), ["o2/gx/0"]);
    });

    it("loops in bounded statements until each kind comes up short", async () => {
      const c = await setup();
      await c.k.orphans("mine", 250, T0 - 2 * HOUR);
      const s = spy(c.env.driver);
      const r = await c.sweep({}, s.driver);
      assert.deepEqual(r, { artifacts: 0, chunks: 250, done: true });
      const stmts = s.log.filter((x) => ["headSweep", "chunkSweep"].includes(c.k.kindOf(x.sql)));
      assert.deepEqual(
        c.k.sweeps(s.log),
        ["head", "chunk", "chunk", "chunk"],
        "a kind that comes up short is not asked again",
      );
      for (const x of stmts) {
        assert.ok(x.params.length <= 100);
        assert.ok((x.changed ?? 0) <= 100);
      }
      assert.ok(await c.k.chunkIds("mine").then((ids) => ids.length === 0));
    });

    it("an empty namespace is two statements and done", async () => {
      const c = await setup();
      const s = spy(c.env.driver);
      assert.deepEqual(await c.sweep({}, s.driver), { artifacts: 0, chunks: 0, done: true });
      assert.deepEqual(c.k.sweeps(s.log).sort(), ["chunk", "head"]);
    });

    it("stops at maxStatements with done: false", async () => {
      const c = await setup();
      await c.k.orphans("mine", 250, T0 - 2 * HOUR);
      for (let j = 0; j < 150; j++)
        await c.k.head("mine", `e${String(j).padStart(3, "0")}`, "g", T0 - EXPIRE - 1, 0);
      const s = spy(c.env.driver);
      const one = await c.sweep({ maxStatements: 1 }, s.driver);
      assert.equal(one.done, false);
      assert.equal(one.artifacts + one.chunks, 100, "one statement, one bound of 100 rows");
      assert.equal(c.k.sweeps(s.log).length, 1);
      const two = await c.sweep({ maxStatements: 2 }, s.driver);
      assert.equal(two.done, false);
      assert.equal(c.k.sweeps(s.log).length, 3);
      const all = await c.sweep();
      assert.equal(all.done, true);
      assert.deepEqual(await c.k.heads("mine"), []);
      assert.deepEqual(await c.k.chunkIds("mine"), []);
    });

    it("counts 150 expired heads as 150, in two statements of one kind", async () => {
      const c = await setup();
      for (let j = 0; j < 150; j++)
        await c.k.head("mine", `e${String(j).padStart(3, "0")}`, "g", T0 - EXPIRE - 1, 0);
      assert.deepEqual(await c.sweep(), { artifacts: 150, chunks: 0, done: true });
    });

    it("expires from the head's put_at; the chunks of a deleted head wait for orphanAfterMs", async () => {
      const c = await setup();
      await c.k.head("mine", "chunks-old", "g1", T0 - DAY, 1, T0 - 40 * DAY);
      await c.k.head("mine", "head-old", "g2", T0 - EXPIRE - 1000, 1, T0 - 10 * 60_000);
      assert.deepEqual(await c.sweep(), { artifacts: 1, chunks: 0, done: true });
      assert.deepEqual(await c.k.heads("mine"), ["chunks-old"]);
      assert.deepEqual(await c.k.chunkIds("mine"), ["chunks-old/g1/0", "head-old/g2/0"]);
      c.clock.t = T0 + 2 * HOUR;
      assert.deepEqual(await c.sweep(), { artifacts: 0, chunks: 1, done: true });
      assert.deepEqual(await c.k.chunkIds("mine"), ["chunks-old/g1/0"]);
    });

    it("never deletes the rows a head names, however old they are", async () => {
      const c = await setup();
      await c.k.head("mine", "a", "g1", T0 - 5 * DAY, 3);
      await c.k.head("mine", "b", "g2", T0, 2, T0 - 100 * DAY);
      const before = await c.k.chunkIds("mine");
      assert.deepEqual(await c.sweep(), { artifacts: 0, chunks: 0, done: true });
      assert.deepEqual(await c.k.chunkIds("mine"), before);
    });

    it("is scoped to the namespace it is given", async () => {
      const c = await setup();
      for (const ns of ["", "x"]) {
        await c.k.head(ns, "old", "go", T0 - EXPIRE - 1);
        await c.k.chunk(ns, "orph", "gx", 0, T0 - 2 * HOUR);
      }
      assert.deepEqual(await c.sweep({ namespace: undefined }), {
        artifacts: 1,
        chunks: 2,
        done: true,
      });
      assert.deepEqual(await c.k.heads(""), []);
      assert.deepEqual(await c.k.heads("x"), ["old"]);
      assert.deepEqual(await c.k.chunkIds("x"), ["old/go/0", "orph/gx/0"]);
    });

    it("an aborted signal rejects and deletes nothing", async () => {
      const c = await setup();
      await c.k.head("mine", "old", "go", T0 - EXPIRE - 1);
      const ac = new AbortController();
      ac.abort(new Error("stop"));
      await assert.rejects(async () => c.sweep({ signal: ac.signal }), /stop/);
      assert.deepEqual(await c.k.heads("mine"), ["old"]);
    });

    it("a get never writes; expiry happens only in a sweep, and a re-put writes a fresh head", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: false });
      await a.put("k", tiny);
      const before = await c.k.headPutAt("mine", "k");
      s.log.length = 0;
      c.clock.t = T0 + EXPIRE + HOUR;
      assert.ok(
        same(await a.get("k"), tiny),
        "an expired head still reads until a sweep removes it",
      );
      assert.ok(
        s.log.every((x) => /^\s*SELECT/i.test(x.sql)),
        "a get sends no write",
      );
      assert.deepEqual(await c.k.headPutAt("mine", "k"), before);
      assert.deepEqual(await c.sweep(), { artifacts: 1, chunks: 1, done: true });
      assert.equal(await a.get("k"), undefined);
      await a.put("k", tiny);
      assert.deepEqual(await c.k.headPutAt("mine", "k"), [T0 + EXPIRE + HOUR]);
      assert.ok(same(await a.get("k"), tiny));
    });

    it("a get that races the head's delete is a miss, never partial bytes", async () => {
      const c = await setup();
      const writer = c.open({ artifactSweep: false }).a;
      await writer.put("r", bytesOf(3 * MiB, 3));
      let reads = 0;
      let swept: unknown;
      const reader = c.open(
        { artifactSweep: false },
        {
          perRead: 1,
          before: async (sql) => {
            if (c.k.kindOf(sql) !== "chunkRead" || ++reads !== 2) return;
            c.clock.t = T0 + EXPIRE + 2 * HOUR;
            swept = await c.sweep();
          },
        },
      ).a;
      assert.equal(await reader.get("r"), undefined);
      assert.deepEqual(
        swept,
        { artifacts: 1, chunks: 3, done: true },
        "the sweep ran between chunk reads",
      );
    });
  });

  describe(`${backend.name}: what a failed or misreported put leaves behind`, () => {
    it("a chunk insert that throws part-way leaves its chunks until orphanAfterMs, then the sweep removes them", async () => {
      const c = await setup();
      const old = bytesOf(10, 1);
      await c.open({ artifactSweep: false }).a.put("k", old);
      let inserts = 0;
      const { a } = c.open(
        { artifactSweep: false },
        { fail: (sql) => c.k.kindOf(sql) === "chunkInsert" && ++inserts % 3 === 0 },
      );
      await assert.rejects(a.put("k", bytesOf(3 * MiB + 5, 2)) as Promise<void>, /injected/);
      await assert.rejects(a.put("fresh", bytesOf(3 * MiB + 5, 3)) as Promise<void>, /injected/);
      assert.ok(same(await a.get("k"), old), "the replaced artifact still reads");
      const ids = await c.k.chunkIds("mine");
      assert.equal(ids.filter((x) => x.startsWith("k/")).length, 1 + 2);
      assert.equal(ids.filter((x) => x.startsWith("fresh/")).length, 2);
      assert.deepEqual(await c.sweep({ now: () => T0 + HOUR - 1 }), {
        artifacts: 0,
        chunks: 0,
        done: true,
      });
      assert.equal(
        (await c.k.chunkIds("mine")).length,
        ids.length,
        "nothing goes before orphanAfterMs",
      );
      assert.deepEqual(await c.sweep({ now: () => T0 + HOUR + 1 }), {
        artifacts: 0,
        chunks: 4,
        done: true,
      });
      assert.deepEqual(await c.k.chunkIds("mine"), [`k/${await headGen(c, "k")}/0`]);
      assert.ok(same(await a.get("k"), old));
    });

    it("a swap that throws leaves every chunk of the generation until orphanAfterMs", async () => {
      const c = await setup();
      const { a } = c.open({ artifactSweep: false }, { fail: (sql) => c.k.kindOf(sql) === "swap" });
      await assert.rejects(a.put("k", bytesOf(2 * MiB, 4)) as Promise<void>, /injected/);
      assert.equal(await a.get("k"), undefined);
      assert.equal((await c.k.chunkIds("mine")).length, 2);
      assert.deepEqual(await c.sweep({ now: () => T0 + HOUR - 1 }), {
        artifacts: 0,
        chunks: 0,
        done: true,
      });
      assert.equal((await c.k.chunkIds("mine")).length, 2);
      assert.deepEqual(await c.sweep({ now: () => T0 + HOUR + 1 }), {
        artifacts: 0,
        chunks: 2,
        done: true,
      });
      assert.deepEqual(await c.k.chunkIds("mine"), []);
    });

    it("a driver that under-reports the head swap leaves the replaced generation, which the sweep removes", async () => {
      const c = await setup();
      await c.open({ artifactSweep: false }).a.put("k", bytesOf(2 * MiB, 6));
      c.clock.t = T0 + 30 * 60_000;
      const next = bytesOf(10, 7);
      const { a } = c.open(
        { artifactSweep: false },
        { report: (sql, n) => (c.k.kindOf(sql) === "swap" ? 0 : n) },
      );
      await a.put("k", next);
      assert.ok(same(await a.get("k"), next), "the key stays readable");
      assert.equal((await c.k.chunkIds("mine")).length, 3, "the old generation's rows are left");
      assert.deepEqual(await c.sweep({ now: () => T0 + HOUR - 1 }), {
        artifacts: 0,
        chunks: 0,
        done: true,
      });
      assert.deepEqual(await c.sweep({ now: () => T0 + HOUR + 1 }), {
        artifacts: 0,
        chunks: 2,
        done: true,
      });
      assert.equal((await c.k.chunkIds("mine")).length, 1);
      assert.ok(same(await a.get("k"), next));
    });
  });
  describe(`${backend.name}: the automatic kind follows the clock slot`, () => {
    it("a process whose first run falls in an odd slot starts with the chunk pass", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: { intervalMs: 1000 } });
      await c.k.orphans("mine", 1, T0 - 2 * HOUR);
      await c.k.head("mine", "old", "go", T0 - EXPIRE - 1, 0);
      c.clock.t = T0 + 1001;
      await a.put("live", tiny);
      assert.deepEqual(c.k.sweeps(s.log), ["chunk"]);
      assert.deepEqual(await c.k.heads("mine"), ["live", "old"], "no head pass ran");
      assert.deepEqual(others(await c.k.chunkIds("mine"), "live"), []);
    });

    it("the kind is the slot's, not the run count's", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: { intervalMs: 1000 } });
      for (const dt of [1001, 3002, 4004, 6006]) {
        c.clock.t = T0 + dt;
        await a.put("live", tiny);
      }
      assert.deepEqual(c.k.sweeps(s.log), ["chunk", "chunk", "head", "head"]);
    });

    it("a put exactly one interval after the last run runs", async () => {
      const c = await setup();
      const { a, s } = c.open({ artifactSweep: { intervalMs: 1000 } });
      await a.put("live", tiny);
      c.clock.t = T0 + 999;
      await a.put("live", tiny);
      assert.equal(c.k.sweeps(s.log).length, 1);
      c.clock.t = T0 + 1000;
      await a.put("live", tiny);
      assert.deepEqual(c.k.sweeps(s.log), ["head", "chunk"]);
    });
  });

  describe(`${backend.name}: a sweep racing a put of the same key`, () => {
    it("a head sweep between the put's head read and its swap does not lose the put", async () => {
      const c = await setup();
      await c.open({ artifactSweep: false }).a.put("k", tiny);
      c.clock.t = T0 + EXPIRE + HOUR;
      let swept: unknown;
      const data = bytesOf(10, 9);
      const { a } = c.open(
        { artifactSweep: false },
        {
          before: async (sql) => {
            if (c.k.kindOf(sql) !== "swap" || swept !== undefined) return;
            swept = await c.sweep();
          },
        },
      );
      await a.put("k", data);
      assert.ok(swept, "the sweep ran before the swap");
      assert.equal((swept as { artifacts: number }).artifacts, 1, "it deleted the expired head");
      assert.ok(same(await a.get("k"), data), "the put resolved, so its bytes read");
      assert.deepEqual(await c.k.heads("mine"), ["k"]);
    });

    it("the automatic head pass of another key's put does the same", async () => {
      const c = await setup();
      await c.open({ artifactSweep: false }).a.put("k", tiny);
      c.clock.t = T0 + EXPIRE + 2 * HOUR;
      const other = c.open();
      let fired = false;
      const data = bytesOf(10, 4);
      const { a } = c.open(
        { artifactSweep: false },
        {
          before: async (sql) => {
            if (c.k.kindOf(sql) !== "swap" || fired) return;
            fired = true;
            await other.a.put("other", tiny);
          },
        },
      );
      await a.put("k", data);
      assert.deepEqual(c.k.sweeps(other.s.log), ["head"], "the other put ran the head pass");
      assert.ok(same(await a.get("k"), data));
    });

    it("a head another put changed still wins over the slower put", async () => {
      const c = await setup();
      await c.open({ artifactSweep: false }).a.put("k", tiny);
      const winner = bytesOf(10, 2);
      let fired = false;
      const { a } = c.open(
        { artifactSweep: false },
        {
          before: async (sql) => {
            if (c.k.kindOf(sql) !== "swap" || fired) return;
            fired = true;
            await c.open({ artifactSweep: false }).a.put("k", winner);
          },
        },
      );
      await a.put("k", bytesOf(10, 3));
      assert.ok(fired);
      assert.ok(same(await a.get("k"), winner));
      assert.equal((await c.k.chunkIds("mine")).length, 1, "the loser's chunks are gone");
    });

    it("a first put that loses to a concurrent first put still loses", async () => {
      const c = await setup();
      const winner = bytesOf(10, 2);
      let fired = false;
      const { a } = c.open(
        { artifactSweep: false },
        {
          before: async (sql) => {
            if (c.k.kindOf(sql) !== "swap" || fired) return;
            fired = true;
            await c.open({ artifactSweep: false }).a.put("k", winner);
          },
        },
      );
      await a.put("k", bytesOf(10, 3));
      assert.ok(fired);
      assert.ok(same(await a.get("k"), winner));
      assert.equal((await c.k.chunkIds("mine")).length, 1, "the loser's chunks are gone");
    });
  });

  describe(`${backend.name}: the bound sweepArtifacts of a store`, () => {
    it("sweeps the store's own namespace at the store's clock, with no driver or prefix to pass", async () => {
      const c = await setup();
      await c.k.head("mine", "old", "go", T0 - EXPIRE - 1);
      await c.k.head("other", "old", "go", T0 - EXPIRE - 1);
      const { st } = c.open({ artifactSweep: false });
      assert.deepEqual(await st.sweepArtifacts(), { artifacts: 1, chunks: 1, done: true });
      assert.deepEqual(await c.k.heads("mine"), []);
      assert.deepEqual(await c.k.heads("other"), ["old"]);
      assert.deepEqual(await c.k.chunkIds("other"), ["old/go/0"]);
    });

    it("takes the windows, maxStatements and signal", async () => {
      const c = await setup();
      const { st } = c.open({ artifactSweep: false });
      await c.k.orphans("mine", 250, T0 - 2 * HOUR);
      await c.k.chunk("mine", "young", "gy", 0, T0 - 1500);
      const r = await st.sweepArtifacts({ orphanAfterMs: 1000, maxStatements: 2 });
      assert.equal(r.done, false);
      assert.equal(r.chunks, 100);
      const ac = new AbortController();
      ac.abort(new Error("stop"));
      await assert.rejects(async () => st.sweepArtifacts({ signal: ac.signal }), /stop/);
      assert.deepEqual(await st.sweepArtifacts({ orphanAfterMs: 1000 }), {
        artifacts: 0,
        chunks: 151,
        done: true,
      });
    });
  });

  describe(`${backend.name}: the sweep's bounds`, () => {
    it("keeps rows exactly at a cutoff and deletes the one just past it", async () => {
      const c = await setup();
      await c.k.head("mine", "at", "g1", T0 - EXPIRE, 0);
      await c.k.head("mine", "past", "g2", T0 - EXPIRE - 1, 0);
      await c.k.chunk("mine", "o-at", "gx", 0, T0 - HOUR);
      await c.k.chunk("mine", "o-past", "gx", 0, T0 - HOUR - 1);
      assert.deepEqual(await c.sweep(), { artifacts: 1, chunks: 1, done: true });
      assert.deepEqual(await c.k.heads("mine"), ["at"]);
      assert.deepEqual(await c.k.chunkIds("mine"), ["o-at/gx/0"]);
    });

    it("exactly 100 rows of a kind is one more statement of it, which finds none", async () => {
      const c = await setup();
      await c.k.orphans("mine", 100, T0 - 2 * HOUR);
      const s = spy(c.env.driver);
      assert.deepEqual(await c.sweep({}, s.driver), { artifacts: 0, chunks: 100, done: true });
      assert.deepEqual(c.k.sweeps(s.log), ["head", "chunk", "chunk"]);
    });

    it("150 expired heads take three statements", async () => {
      const c = await setup();
      for (let j = 0; j < 150; j++) await c.k.head("mine", `e${j}`, "g", T0 - EXPIRE - 1, 0);
      const s = spy(c.env.driver);
      assert.deepEqual(await c.sweep({}, s.driver), { artifacts: 150, chunks: 0, done: true });
      assert.deepEqual(c.k.sweeps(s.log), ["head", "chunk", "head"]);
    });

    it("maxStatements is a count of statements: enough is done, one short is not", async () => {
      const c = await setup();
      await c.k.orphans("mine", 100, T0 - 2 * HOUR);
      assert.equal((await c.sweep({ maxStatements: 2 })).done, false);
      await c.k.orphans("mine", 100, T0 - 2 * HOUR, "p");
      const enough = await c.sweep({ maxStatements: 3 });
      assert.equal(enough.done, true);
      assert.equal(enough.chunks, 100);
    });

    it("an abort after the first statement stops the loop", async () => {
      const c = await setup();
      await c.k.orphans("mine", 250, T0 - 2 * HOUR);
      const ac = new AbortController();
      const s = spy(c.env.driver, { after: () => ac.abort(new Error("stop")) });
      await assert.rejects(async () => c.sweep({ signal: ac.signal }, s.driver), /stop/);
      assert.equal(c.k.sweeps(s.log).length, 1, "one statement ran");
    });
  });
}

async function headGen(c: { env: Env; k: ReturnType<typeof kit> }, key: string) {
  const fix = (sql: string) => {
    let i = 0;
    return sql.replace(/\?/g, () => c.env.dialect.param(++i));
  };
  const rows = await c.env.driver.all(fix(`SELECT gen FROM ${c.k.arts} WHERE ns = ? AND key = ?`), [
    "mine",
    key,
  ]);
  return String(rows[0]?.gen);
}
