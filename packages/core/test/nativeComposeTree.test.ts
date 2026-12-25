// ADR 0040 section 7, the caller tree: a native frame makes no driver call, so the uploaded children it composes open
// driver trees of their own, one token each, and a late grandchild of an ended child never joins a later sibling's tree.
// Stub-driver cases first (the stub can apply the workerd front's rule), then the Node pool.
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { parseTree } from "../../runner/src/tree.ts";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { tenantOf } from "../src/callTree.ts";
import type { VerbStore } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { keepStrict, outErr, outOk, type StubCall, type StubOutcome } from "./helpers.ts";
import { putFn, putFnPublic } from "./invoke.helpers.ts";
import {
  act,
  type Ctx,
  capCheck,
  enc,
  fn,
  gate,
  modal,
  NOTHING_RAN,
  post,
  until,
  verbProblem,
} from "./native.helpers.ts";
import {
  composeFrom,
  dec,
  sleep,
  stored,
  type TreeRec,
  treeStub,
} from "./nativeCompose.helpers.ts";
import { FRONT_NOTHING_RAN, front, HOSTED } from "./workerdFront.helpers.ts";

type Behave = Record<string, (c: StubCall, rec: TreeRec) => StubOutcome | Promise<StubOutcome>>;
// A core over a stub driver that records each call's tree; a verb's source is the name of its behaviour.
function trig(
  entries: unknown,
  by: Behave,
  o: { front?: boolean; composes?: false; over?: Parameters<typeof rig>[0] } = {},
) {
  const s = treeStub((c, rec) => {
    const f = by[c.source];
    if (!f) throw new Error(`no behaviour for the source ${c.source}`);
    return f(c, rec);
  }, o);
  return Object.assign(rig({ ...o.over, runner: s as never, nativeVerbs: entries }), { s });
}
type TR = ReturnType<typeof trig>;
const edges = (...routes: string[]) => ({
  calls: routes.map((route) => ({ route, kind: "function" as const })),
});
const recOf = (r: TR, source: string) => {
  const rec = r.s.recs.find((x) => x.source === source);
  assert.ok(rec, `the driver took a call for ${source}`);
  return rec;
};
const treeOf = (r: TR, source: string) => {
  const t = recOf(r, source).tree;
  assert.ok(t, `the call for ${source} carries a tree`);
  return t;
};
// A root that composes each route in turn and answers the bytes joined.
const seq =
  (...routes: string[]) =>
  async (c: Ctx) => {
    const out: string[] = [];
    for (const route of routes) out.push(dec(await c.compose(route)));
    return enc(out.join("+"));
  };

describe("a native root's uploaded child opens a driver tree of its own", () => {
  it("alice: the child's call carries its own call id as token, the root's tenant, and no nested mark; each request a new token", async () => {
    const r = trig([act("n:r", seq("c:one"), edges("c:one"))], { C1: () => outOk("c1") });
    await stored(r, "c:one", "function", "C1");
    for (let i = 0; i < 2; i++) assert.equal((await post(r, "n:r")).status, 200);
    const [first, second] = r.s.recs;
    assert.ok(first?.tree && second?.tree, "both calls carry a tree");
    assert.notEqual(parseTree(first.tree), null, "the runner's tree parser accepts it");
    assert.equal(first.tree.token, first.id, "the token is the child's own call id");
    assert.equal(first.tree.tenant, await tenantOf(true, "alice"));
    assert.notEqual(first.tree.nested, true);
    assert.notEqual(first.tree.token, second.tree.token, "a second request carries another token");
  });

  it("the anonymous principal is tenant anon", async () => {
    const r = trig([act("n:r", seq("c:one"), edges("c:one"))], { C1: () => outOk("c1") });
    await stored(r, "c:one", "function", "C1");
    assert.equal((await post(r, "n:r", { as: null })).status, 200);
    assert.equal(treeOf(r, "C1").tenant, "anon");
  });

  it("a core with no principal provider: a token and no tenant", async () => {
    const r = trig(
      [act("n:r", seq("c:one"), edges("c:one"))],
      { C1: () => outOk("c1") },
      {
        over: { configured: false },
      },
    );
    await stored(r, "c:one", "function", "C1");
    assert.equal((await post(r, "n:r", { as: null })).status, 200);
    const t = treeOf(r, "C1");
    assert.equal(typeof t.token, "string");
    assert.equal(Object.hasOwn(t, "tenant"), false, "no callers to tell apart");
  });

  it("two uploaded children in sequence: two tokens, each its own call id, one tenant, the second starts after the first settled", async () => {
    const order: string[] = [];
    const r = trig([act("n:r", seq("c:one", "c:two"), edges("c:one", "c:two"))], {
      C1: async () => {
        order.push("start1");
        await sleep(20);
        order.push("end1");
        return outOk("c1");
      },
      C2: () => {
        order.push("start2");
        return outOk("c2");
      },
    });
    await stored(r, "c:one", "function", "C1");
    await stored(r, "c:two", "function", "C2");
    const res = await post(r, "n:r");
    assert.equal(await res.text(), "c1+c2");
    assert.deepEqual(order, ["start1", "end1", "start2"]);
    const [a, b] = [recOf(r, "C1"), recOf(r, "C2")];
    assert.equal(a.tree?.token, a.id);
    assert.equal(b.tree?.token, b.id);
    assert.notEqual(a.tree?.token, b.tree?.token, "the second must not reuse the first's token");
    assert.equal(a.tree?.tenant, await tenantOf(true, "alice"));
    assert.equal(b.tree?.tenant, a.tree?.tenant);
    assert.ok(a.tree?.nested !== true && b.tree?.nested !== true);
  });
});

describe("the tree below a native frame", () => {
  it("a native root, a native child and an uploaded grandchild: the grandchild opens its own tree under the root's tenant", async () => {
    const r = trig(
      [
        act("n:r", seq("n:mid"), { calls: [{ route: "n:mid", kind: "function" }] }),
        fn("n:mid", seq("c:one"), edges("c:one")),
      ],
      { C1: () => outOk("c1") },
    );
    await stored(r, "c:one", "function", "C1");
    assert.equal((await post(r, "n:r")).status, 200);
    const rec = recOf(r, "C1");
    assert.equal(rec.tree?.token, rec.id);
    assert.equal(rec.tree?.tenant, await tenantOf(true, "alice"));
    assert.notEqual(rec.tree?.nested, true);
  });

  it("an uploaded root, a native child and an uploaded grandchild: the grandchild joins the root's tree, nested", async () => {
    const r = trig([fn("n:mid", seq("c:one"), edges("c:one"))], {
      U1: (c) => composeFrom(c, "n:mid").then((b) => outOk(b)),
      C1: () => outOk("c1"),
    });
    await stored(r, "u:root", "action", "U1", [["n:mid", "function"]]);
    await stored(r, "c:one", "function", "C1");
    assert.equal((await post(r, "u:root")).status, 200);
    const root = recOf(r, "U1");
    assert.equal(root.tree?.token, root.id, "the root opens the tree with its own call id");
    assert.deepEqual(treeOf(r, "C1"), { ...root.tree, nested: true });
  });

  it("a native root, an uploaded child and an uploaded grandchild: the grandchild carries the child's token, nested", async () => {
    const r = trig([act("n:r", seq("c:one"), edges("c:one"))], {
      C1: (c) => composeFrom(c, "c:two").then((b) => outOk(b)),
      C2: () => outOk("c2"),
    });
    await stored(r, "c:one", "function", "C1", [["c:two", "function"]]);
    await stored(r, "c:two", "function", "C2");
    assert.equal((await post(r, "n:r")).status, 200);
    const child = recOf(r, "C1");
    assert.deepEqual(treeOf(r, "C2"), { ...child.tree, nested: true });
    assert.equal(child.tree?.token, child.id);
  });
});

describe("a native root's tenant digest", () => {
  // The memo is per process, so each case names a subject no other test has used.
  const failing = () => {
    const real = crypto.subtle.digest.bind(crypto.subtle);
    const hits = { n: 0 };
    const spy = mock.method(
      crypto.subtle,
      "digest",
      (alg: AlgorithmIdentifier, data: BufferSource) => {
        const b = new Uint8Array(data as ArrayBuffer);
        if (new TextDecoder().decode(b.slice(4, 29)) !== "restact-js/tree-tenant/v1") {
          return real(alg, data);
        }
        hits.n++;
        return Promise.reject(new Error("digest failed"));
      },
    );
    return { hits, restore: () => spy.mock.restore() };
  };
  const sub = (s: string) => JSON.stringify({ sub: s });

  it("a root that can compose and whose digest fails: 500 internal, its handler is not called, and the cap check passes afterwards", async () => {
    const m = modal();
    const r = trig([act("n:r", m.handler, { ...edges("c:one"), maxConcurrent: 2 })], {});
    const d = failing();
    try {
      const res = await post(r, "n:r", { as: sub("digest-native-edge") });
      await verbProblem(res, 500, "internal", ":r");
      assert.ok(d.hits.n >= 1, "the digest was reached");
    } finally {
      d.restore();
    }
    assert.equal(m.entered, 0, "the handler was not called");
    await capCheck(r, m, "n:r", 2);
  });

  it("a root with no calls computes no digest: its handler runs and answers 200", async () => {
    const m = modal();
    const r = trig([act("n:r", m.handler)], {});
    const d = failing();
    try {
      const res = await post(r, "n:r", { as: sub("digest-native-nocalls"), body: "ok" });
      assert.equal(res.status, 200, await res.clone().text());
    } finally {
      d.restore();
    }
    assert.equal(m.entered, 1);
  });

  it("a driver that reports composes: false computes none either, with an edge declared", async () => {
    const m = modal();
    const r = trig([act("n:r", m.handler, edges("c:one"))], {}, { composes: false });
    const d = failing();
    try {
      const res = await post(r, "n:r", { as: sub("digest-native-nocompose"), body: "ok" });
      assert.equal(res.status, 200, await res.clone().text());
    } finally {
      d.restore();
    }
    assert.equal(m.entered, 1);
  });
});

// A VerbStore whose reads of one verb name wait on a gate, so a late grandchild's record read is held.
function holding(name: string, g: ReturnType<typeof gate>, seen: { held: number }) {
  const waits = (a: unknown[]) => JSON.stringify(a).includes(name);
  return (v: VerbStore): VerbStore =>
    keepStrict(
      {
        atomicConditional: v.atomicConditional,
        list: (...a: Parameters<VerbStore["list"]>) => v.list(...a),
        async candidates(...a: Parameters<VerbStore["candidates"]>) {
          if (waits(a)) {
            seen.held++;
            await g.p;
          }
          return v.candidates(...a);
        },
        async get(...a: Parameters<VerbStore["get"]>) {
          if (waits(a)) {
            seen.held++;
            await g.p;
          }
          return v.get(...a);
        },
        put: v.put?.bind(v) as VerbStore["put"],
        delete: v.delete?.bind(v) as VerbStore["delete"],
      },
      v,
    );
}

// The scenario of section 7's "No token opens two driver trees", on a stub that applies the front's rule.
async function lateGrandchild(front: boolean) {
  const g = gate();
  const seen = { held: 0 };
  let ranGc = 0;
  let gcAnswer: { code?: string } | "bytes" | undefined;
  const r = trig(
    [
      act(
        "n:r",
        async (c: Ctx) => {
          // C1 ends early, as a lost session does; the root goes on to C2.
          await c.compose("c:one").catch(() => undefined);
          return c.compose("c:two");
        },
        edges("c:one", "c:two"),
      ),
    ],
    {
      C1: (c) => {
        // Not awaited: the compose call outlives C1's frame.
        void composeFrom(c, "g:gcone").then(
          () => {
            gcAnswer = "bytes";
          },
          (e: { code?: string }) => {
            gcAnswer = e;
          },
        );
        return outErr("unavailable", NOTHING_RAN, true);
      },
      C2: async () => {
        g.open();
        await until(() => gcAnswer !== undefined, "the late grandchild was answered");
        return outOk("c2 bytes");
      },
      GC1: () => {
        ranGc++;
        return outOk("gc1 ran");
      },
    },
    { front, over: { verbs: holding("gcone", g, seen) } },
  );
  await stored(r, "c:one", "function", "C1", [["g:gcone", "function"]]);
  await stored(r, "c:two", "function", "C2");
  await stored(r, "g:gcone", "function", "GC1");
  const res = await post(r, "n:r");
  return { r, res, ranGc, seen, answer: () => gcAnswer, gate: g };
}

describe("a stub driver that applies the workerd front's tree rule", () => {
  it("a native root composing two uploaded functions in sequence gets both children's bytes, each admitted under the caller's tenant, and no token opens two trees", async () => {
    const r = trig(
      [act("n:r", seq("c:one", "c:two"), edges("c:one", "c:two"))],
      { C1: () => outOk("c1"), C2: () => outOk("c2") },
      { front: true },
    );
    await stored(r, "c:one", "function", "C1");
    await stored(r, "c:two", "function", "C2");
    const res = await post(r, "n:r");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "c1+c2");
    const tenant = await tenantOf(true, "alice");
    assert.deepEqual(
      [treeOf(r, "C1").tenant, treeOf(r, "C2").tenant],
      [tenant, tenant],
      "admitted under the root caller's tenant",
    );
    assert.deepEqual(r.s.reopened, [], "no token opened a second tree");
  });

  it("a late grandchild of an ended uploaded child is refused with nothing run, and does not join the next child's tree", async () => {
    const x = await lateGrandchild(true);
    assert.equal(x.res.status, 200, await x.res.clone().text());
    assert.equal(await x.res.text(), "c2 bytes", "C2's bytes reach the root");
    assert.ok(x.seen.held >= 1, "the late grandchild's record read was held");
    const c1 = treeOf(x.r, "C1");
    const gc = treeOf(x.r, "GC1");
    assert.deepEqual(gc, { ...c1, nested: true }, "the grandchild carries C1's token, nested");
    assert.notEqual(treeOf(x.r, "C2").token, c1.token, "C2 must not reuse C1's token");
    assert.equal((x.answer() as { code?: string }).code, "unavailable");
    assert.equal(x.ranGc, 0, "nothing ran");
    assert.deepEqual(x.r.s.reopened, []);
    assert.deepEqual(x.r.s.refused, ["GC1"], "the front refused it");
  });
});

// The same scenario with no stub rule: the front's own tree table refuses. Its executor is the runner tests' fake, which
// answers by source, and a lost session is a rejected run.
describe("the real workerd front under a native root", () => {
  it("the late grandchild on the workerd driver", async () => {
    const g = gate();
    const seen = { held: 0 };
    const ran: string[] = [];
    const calls: { source: string; tree: { token: string }; out?: unknown }[] = [];
    const { driver, fake } = await front(HOSTED, {
      frozen: true,
      behave: {
        async run(rec) {
          const len = new DataView(rec.frame.buffer, rec.frame.byteOffset).getUint32(3, true);
          const source = dec(rec.frame.subarray(7, 7 + len));
          ran.push(source);
          if (source === "C1") {
            // Not awaited: the compose call outlives C1's frame, which ends once the grandchild's read is held.
            void rec.bridge.call("compose", "invoke", ["g:gcone", new Uint8Array()]);
            await until(() => seen.held >= 1, "the late grandchild's record read was held");
            throw new Error("the session was lost");
          }
          if (source === "C2") {
            g.open();
            await until(
              () => calls.some((c) => c.source === "GC1" && c.out !== undefined),
              "the late grandchild was answered",
            );
            return { kind: "result", value: { ok: true, value: enc("c2 bytes") } };
          }
          return { kind: "result", value: { ok: true, value: enc("gc1 ran") } };
        },
      },
    });
    assert.equal(driver.preempts, true, `the front, unaltered: ${driver.preemptsReason}`);
    // Passes every call through; it only records what the core asked and what the front answered.
    const spied = {
      ...driver,
      async invoke(...[source, input, opts]: Parameters<typeof driver.invoke>) {
        const call: (typeof calls)[number] = { source, tree: opts.tree as { token: string } };
        calls.push(call);
        call.out = await driver.invoke(source, input, opts);
        return call.out as Awaited<ReturnType<typeof driver.invoke>>;
      },
    };
    const r = rig({
      runner: spied as never,
      verbs: holding("gcone", g, seen),
      nativeVerbs: [
        act(
          "n:r",
          async (c: Ctx) => {
            await c.compose("c:one").catch(() => undefined);
            return c.compose("c:two");
          },
          edges("c:one", "c:two"),
        ),
      ],
    });
    await stored(r, "c:one", "function", "C1", [["g:gcone", "function"]]);
    await stored(r, "c:two", "function", "C2");
    await stored(r, "g:gcone", "function", "GC1");
    const res = await post(r, "n:r");

    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "c2 bytes");
    const of = (source: string) => {
      const c = calls.find((x) => x.source === source);
      assert.ok(c, `the core asked the front to run ${source}`);
      return c;
    };
    assert.deepEqual(of("GC1").tree, { ...of("C1").tree, nested: true }, "C1's token, nested");
    assert.notEqual(of("C2").tree.token, of("C1").tree.token, "C2 must not reuse C1's token");
    assert.deepEqual(of("GC1").out, {
      ok: false,
      error: { code: "unavailable", message: FRONT_NOTHING_RAN, minted: true },
    });
    assert.deepEqual(ran, ["C1", "C2"], "nothing of the late grandchild reached an executor");
    assert.equal(fake.ops("tryAdmit").length, 2, "the refused frame took no slot");
    assert.deepEqual(
      fake.sessions.map((s) => s.released),
      [1, 1],
    );
  });
});

// The Node pool: real executors, so the share per key is the scheduler's own.
type Pool = Awaited<ReturnType<typeof makePool>>;
type Invoke = Pool["invoke"];
type Opts = Parameters<Invoke>[2];
const SPIN = verb("while (true) {}");
const QUICK = verb("return 'quick'");
const C1_SRC = verb("return 'c1'");
const C2_SRC = verb("return 'c2'");
const QA_SRC = verb("return 'qa'");
const LEAF = verb("return 'leaf'");
const WALL = "wall_ms=300";

// The pool with a hook in front of invoke; everything else passes through.
function fronted(
  pool: Pool,
  hook: (
    source: string,
    input: Uint8Array,
    opts: Opts,
    real: () => ReturnType<Invoke>,
  ) => ReturnType<Invoke>,
) {
  return new Proxy(pool, {
    get(t, k) {
      if (k === "invoke") {
        return (source: string, input: Uint8Array, opts: Opts) =>
          hook(source, input, opts, () => t.invoke(source, input, opts));
      }
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as Pool;
}
const mark = (log: { what: string; at: number }[], what: string) =>
  log.push({ what, at: performance.now() });

// Two quick calls at once start both workers, so "a worker took a job" reads as spare dropping below two.
const warm = async (p: Pool) => {
  const run = () => p.invoke(QUICK, new Uint8Array(), { deadlineMs: 3000 });
  await Promise.all([run(), run()]);
  await until(() => p.executors.spare === 2, "both workers warm", 4000);
};

describe("on the Node pool, at size 2 and one place per key", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool({ size: 2, maxRunningPerKey: 1 } as never);
  });
  after(() => pool.close());
  const pr = (p: Pool, entries: unknown) => rig({ runner: p as never, nativeVerbs: entries });

  it("a late grandchild holds its own token, so the next child waits for the key's place instead of joining the dead tree", {
    timeout: 10_000,
  }, async () => {
    await warm(pool);
    const done: { what: string; at: number }[] = [];
    let gc1Reached = false;
    const driver = fronted(pool, async (source, _input, opts, real) => {
      if (source === C1_SRC) {
        const imp = (
          opts.imports as {
            compose?: {
              invoke?: (route: string, input: Uint8Array, o: { remainingMs: number }) => unknown;
            };
          }
        ).compose;
        // GC1 gets 2 s, far beyond the pool's wall: only the wall ends its spin.
        void (async () => {
          await imp?.invoke?.call(imp, "g:gcone", new Uint8Array(), { remainingMs: 2000 });
        })().catch(() => undefined);
        return {
          ok: false,
          error: { code: "unavailable", message: NOTHING_RAN, minted: true },
        } as never;
      }
      if (source === SPIN) {
        gc1Reached = true;
        const out = await real();
        mark(done, "gc1");
        return out;
      }
      await until(() => gc1Reached, "GC1 reached the pool", 4000);
      // GC1's job holds a worker once one of the two is no longer spare.
      await until(() => pool.executors.spare <= 1, "GC1's worker took the place", 4000);
      const out = await real();
      mark(done, "c2");
      return out;
    });
    const r = pr(driver, [
      act(
        "n:r",
        async (c: Ctx) => {
          await c.compose("c:one").catch(() => undefined);
          return c.compose("c:two");
        },
        { ...edges("c:one", "c:two"), wallMs: 8000 },
      ),
    ]);
    await putFn(r, "c:one", { src: C1_SRC, query: `${WALL}&calls=g%3Agcone` });
    // C2 queues behind GC1's spin and the pool's job timer starts at submit (ADR 0023), so its wall must outlast
    // GC1's: the test proves who runs first, not what a waiting child is given.
    await putFn(r, "c:two", { src: C2_SRC, query: "wall_ms=3000" });
    await putFn(r, "g:gcone", { src: SPIN, query: WALL });
    const res = await post(r, "n:r");
    assert.equal(res.status, 200, await res.clone().text());
    await until(() => done.length === 2, "both calls settled", 4000);
    assert.deepEqual(
      done.map((d) => d.what),
      ["gc1", "c2"],
      "C2 settles only after GC1 has: it waits for the key's one place",
    );
  });

  it("no self-deadlock: an uploaded root composing a native function composing an uploaded function answers 200", {
    timeout: 10_000,
  }, async () => {
    const r = pr(pool, [fn("n:mid", (c: Ctx) => c.compose("c:leaf"), edges("c:leaf"))]);
    await putFn(r, "c:leaf", { src: LEAF, query: "wall_ms=3000" });
    await putFn(r, "u:root", {
      src: verb("return compose('n:mid', '')"),
      query: "wall_ms=3000&calls=n%3Amid",
    });
    const res = await r.call("GET", "/u:root", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "leaf");
  });

  it("no self-deadlock: a native root composing two uploaded functions in sequence answers 200", {
    timeout: 10_000,
  }, async () => {
    const r = pr(pool, [act("n:r", seq("c:one", "c:two"), edges("c:one", "c:two"))]);
    await putFn(r, "c:one", { src: C1_SRC, query: "wall_ms=3000" });
    await putFn(r, "c:two", { src: C2_SRC, query: "wall_ms=3000" });
    const res = await post(r, "n:r");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "c1+c2");
  });

  it("caller A's two native roots hold one place between them, so caller B's plain call is not starved", {
    timeout: 10_000,
  }, async () => {
    const log: { what: string; at: number }[] = [];
    const submitted = new Set<string>();
    const driver = fronted(pool, async (source, _input, _opts, real) => {
      const what = source === SPIN ? "spin" : source === QA_SRC ? "qa" : "plain";
      submitted.add(what);
      const out = await real();
      mark(log, what);
      return out;
    });
    const r = pr(driver, [
      act("n:ra", seq("s:spin"), { ...edges("s:spin"), wallMs: 8000 }),
      act("n:rb", seq("s:qa"), { ...edges("s:qa"), wallMs: 8000 }),
    ]);
    await putFn(r, "s:spin", { src: SPIN, query: WALL });
    // The queued child's job timer runs from submit (ADR 0023), so it gets a wall that outlasts the spin's.
    await putFn(r, "s:qa", { src: QA_SRC, query: "wall_ms=3000" });
    await putFnPublic(r, "u:plain", { src: QUICK, query: "wall_ms=3000" });
    // A warm worker, so B's timing is the scheduler's and not a cold start's.
    assert.equal((await r.call("GET", "/u:plain", { as: "bob" })).status, 200);
    log.length = 0;
    await warm(pool);
    const a1 = post(r, "n:ra");
    await until(() => submitted.has("spin"), "A's first child reached the pool", 4000);
    // The spin's job holds a worker once one of the two is no longer spare.
    await until(() => pool.executors.spare <= 1, "A's first child took its worker", 4000);
    const a2 = post(r, "n:rb");
    await until(() => submitted.has("qa"), "A's second root's child reached the pool", 4000);
    const b = await r.call("GET", "/u:plain", { as: "bob" });
    assert.equal(b.status, 200, await b.clone().text());
    await Promise.all([a1, a2].map(async (p) => (await p).arrayBuffer()));
    const at = (n: number, what: string) => log.filter((e) => e.what === what)[n]?.at ?? Number.NaN;
    assert.equal(
      log.filter((e) => e.what === "qa").length,
      1,
      "A's second root's child ran: no deadlock",
    );
    assert.ok(at(0, "plain") < at(0, "spin"), "B finished while A's first child still spun");
    assert.ok(
      at(0, "spin") < at(0, "qa"),
      "A's second child ran only after the first freed the one place the two roots share",
    );
  });
});
