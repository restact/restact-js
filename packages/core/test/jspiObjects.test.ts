// ADR 0013 amendment of 2026-11-29 (#15): the in-process runner on an engine with JSPI awaits any store, so the object
// tier follows ADR 0025's `asyncImports` rows. Real runner, real core, stores whose methods return promises.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { deploy, discovery } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";
import { asyncStore, keepEvidence, readOnly, run, tracedRunner } from "./object.helpers.ts";
import { fixture, WASM } from "./wasm.helpers.ts";

keepEvidence();

const w = WebAssembly as unknown as { Suspending?: unknown; promising?: unknown };
const skip =
  typeof w.Suspending === "function" && typeof w.promising === "function"
    ? false
    : `WebAssembly.Suspending is absent on Node ${process.version}; JSPI needs Node 24 or newer`;

type Runner = Awaited<ReturnType<typeof tracedRunner>>;
const PUB = { read: ["public"] };
const FULL_TOKENS = [
  "object-data-read",
  "object-data-access",
  "object-self-path",
  "object-cas",
  "object-remove",
  "object-delete",
];
const features = async (r: ReturnType<typeof rig>) =>
  ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
    .features;

// A store whose reads of `path` (getObject and getAccess) never settle until the test settles them.
function hanging(path: string) {
  const held: { ok: () => void; no: (e: unknown) => void }[] = [];
  let reached = 0;
  const hang = <T>(p: string, f: () => Promise<T>): Promise<T> => {
    if (p !== path) return f();
    reached++;
    return new Promise<T>((res, rej) => {
      held.push({ ok: () => void f().then(res, rej), no: rej });
    });
  };
  return {
    objects: (i: ObjectStore): ObjectStore => {
      const a = asyncStore(i);
      const out: ObjectStore = { ...a, getObject: (p) => hang(p, async () => i.getObject(p)) };
      if (i.getAccess) {
        const g = i.getAccess.bind(i);
        out.getAccess = (p) => hang(p, async () => g(p));
      }
      return out;
    },
    reached: () => reached,
    resolveAll: () => {
      for (const h of held) h.ok();
    },
    rejectAll: (e: unknown) => {
      for (const h of held) h.no(e);
    },
  };
}

describe("the in-process runner in JSPI mode", { skip, timeout: 120_000 }, () => {
  let runner: Runner;
  before(async () => {
    runner = await tracedRunner();
  });
  after(() => runner.close());

  it("reports asyncImports and still does not preempt, so the default build is the JSPI one", () => {
    assert.equal(runner.asyncImports, true);
    assert.equal((runner as { preempts?: boolean }).preempts, false);
  });

  it("a writable async store with children gets the full tier: the object tokens, and path, get, set and shape work end to end", async () => {
    const r = rig({ runner: runner as never, objects: asyncStore });
    await seed(r.inner, "/a/b", { policy: PUB, members: { n: 1 } });
    await seed(r.inner, "/a/b/c", { policy: PUB });
    assert.deepEqual(
      (await features(r)).filter((t) => FULL_TOKENS.includes(t)).sort(),
      [...FULL_TOKENS].sort(),
    );
    await put(r, "a/b:v", {
      src: verb(
        "var before = obj.get('n'); obj.set('n', 7); var mid = obj.get('n');" +
          "return JSON.stringify([obj.path(), before, mid, obj.shape().children]);",
      ),
    });
    const res = await run(r, "a/b:v");
    assert.deepEqual([res.status, res.out], [200, ["a/b", 1, 7, ["a/b/c"]]]);
    assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 7 }, "the commit landed");
  });

  it("a read-only async store gets the read tier: path and get work, a write is refused and stores nothing", async () => {
    const r = rig({ runner: runner as never, objects: (i) => readOnly(asyncStore(i)) });
    await seed(r.inner, "/a/b", { policy: PUB, members: { n: 1 } });
    const f = await features(r);
    assert.ok(f.includes("object-data-read"), "the read token is listed");
    assert.ok(!f.includes("object-data-access"), "the write token is not");
    await put(r, "a/b:v", { src: verb("return JSON.stringify([obj.path(), obj.get('n')])") });
    await put(r, "a/b:w", {
      src: verb("try { obj.set('n', 9); return 'wrote'; } catch (e) { return 'refused'; }"),
    });
    assert.deepEqual((await run(r, "a/b:v")).out, ["a/b", 1]);
    // The refusal may end the call or reach the verb's catch; either way nothing is written.
    assert.notEqual((await run(r, "a/b:w")).out, "wrote");
    assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 1 });
  });

  it("a store without children gets the read tier too", async () => {
    const r = rig({
      runner: runner as never,
      objects: (i) => {
        const { children: _c, ...rest } = asyncStore(i);
        return rest;
      },
    });
    await seed(r.inner, "/a/b", { policy: PUB, members: { n: 1 } });
    const f = await features(r);
    assert.ok(f.includes("object-data-read"));
    assert.ok(!f.includes("object-data-access"));
    await put(r, "a/b:v", { src: verb("return obj.get('n') + '@' + obj.path()") });
    assert.equal((await run(r, "a/b:v")).out, "1@a/b");
  });

  describe("a store failure is a store failure (ADR 0013 section 5)", () => {
    const failing = (i: ObjectStore): ObjectStore => ({
      ...asyncStore(i),
      getObject: (p) =>
        p === "/x/y" ? Promise.reject(new Error("db down")) : Promise.resolve(i.getObject(p)),
    });
    const READ = verb(
      "try { return String(obj.getAt('/x/y', 'n')); } catch (e) { return 'caught'; }",
    );

    it("a rejected read ends 503 unavailable out of reach of the verb's catch, without the store's text, and the host answers the next call", async () => {
      const r = rig({ runner: runner as never, objects: failing });
      await seed(r.inner, "/x/y", { policy: PUB });
      await put(r, "a/b:v", { src: READ });
      await put(r, "ok:v", { src: verb("return 'up'") });
      const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
      assert.ok(
        !(await res.clone().text()).includes("db down"),
        "store text never reaches the caller",
      );
      await verbProblem(res, 503, "unavailable");
      assert.equal((await run(r, "ok:v")).out, "up");
    });

    it("a rejected commit ends 503 unavailable, without the store's text", async () => {
      const r = rig({
        runner: runner as never,
        objects: (i) => ({
          ...asyncStore(i),
          putObject: (p, n, v) =>
            p === "/a/b" && v !== null
              ? Promise.reject(new Error("db down"))
              : Promise.resolve(i.putObject?.(p, n, v) ?? false),
        }),
      });
      await seed(r.inner, "/a/b", { policy: PUB, members: { n: 1 } });
      await put(r, "a/b:v", { src: verb("obj.set('n', 2); return 'done'") });
      const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
      assert.ok(!(await res.clone().text()).includes("db down"));
      await verbProblem(res, 503, "unavailable");
      assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 1 });
    });
  });

  describe("a store that never settles", () => {
    const MS = 400;
    const GETAT = verb("return String(obj.getAt('/x/y', 'n'));");
    async function rigged() {
      const h = hanging("/x/y");
      // The cap under test is the runner's, so the core's own per-caller cap is off.
      const r = rig({
        runner: runner as never,
        objects: h.objects,
        requestTimeoutMs: MS,
        admission: false,
      } as never);
      await seed(r.inner, "/x/y", { policy: PUB, members: { n: 1 } });
      await put(r, "a/b:v", { src: GETAT });
      await put(r, "ok:v", { src: verb("return 'up'") });
      return { h, r };
    }

    it("answers 504 timeout at the deadline, and a late result is dropped", async () => {
      const { h, r } = await rigged();
      const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
      assert.ok(h.reached() > 0, "the call reached the held read (the intercept fired)");
      await assertProblem(res, 504, "timeout");
      h.resolveAll();
      await new Promise((f) => setTimeout(f, 100));
      assert.equal((await run(r, "ok:v")).out, "up");
    });

    it("a late rejection is dropped too, and nothing is left unhandled", async () => {
      const { h, r } = await rigged();
      await assertProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        504,
        "timeout",
      );
      assert.ok(h.reached() > 0, "the call reached the held read (the intercept fired)");
      h.rejectAll(new Error("late failure"));
      await new Promise((f) => setTimeout(f, 100));
      assert.equal((await run(r, "ok:v")).out, "up");
    });

    it("holds no place past the deadline: more hung calls than the default cap all time out, then a call runs", async () => {
      const { h, r } = await rigged();
      const outs = await Promise.all(
        Array.from({ length: 12 }, () => r.call("POST", "/a/b:v", { as: "alice", body: "x" })),
      );
      assert.ok(h.reached() > 0, "calls reached the held read (the intercept fired)");
      for (const o of outs) await assertProblem(o, 504, "timeout");
      assert.equal((await run(r, "ok:v")).out, "up");
    });
  });

  it("composition is still not advertised: calls is 400, requires=composition is 501, and nothing is stored", async () => {
    const r = rig({ runner: runner as never, objects: asyncStore });
    for (const [query, status] of [
      [calls("b:v"), 400],
      ["calls=", 400],
      ["requires=composition", 501],
    ] as const) {
      const res = await deploy(r, "a:v", { as: "alice", query, src: verb("return 1") });
      assert.equal(res.status, status, query);
    }
    assert.ok(!(await features(r)).includes("composition"));
    assert.deepEqual((await r.innerVerbs.list()).items, []);
  });

  it("a component over an async store reads what a script's commit wrote", async () => {
    const r = rig({ runner: runner as never, objects: asyncStore });
    await seed(r.inner, "/a/b", { policy: PUB, members: { s: "before" } });
    await put(r, "a/b:w", { src: verb("obj.set('s', 'written'); return 'ok'") });
    const d = await deploy(r, "a/b:v", { as: "alice", ct: WASM, src: fixture("objects") });
    assert.equal(d.status, 201, await d.clone().text());
    const read = async () => {
      const res = await r.call("POST", "/a/b:v", { as: "alice", body: "s" });
      assert.equal(res.status, 200, await res.clone().text());
      return res.text();
    };
    assert.equal(await read(), "before");
    assert.equal((await run(r, "a/b:w")).out, "ok");
    assert.equal(await read(), "written");
  });
});
