// The in-process driver builds a replacement spare only after the call that took one has run, so the build never sits
// between a call and its verb. A build step is a core module read or a WebAssembly.instantiate.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import integrity, { jspiRunner } from "../gen/integrity.js";
import { createRunner, poolCap, warmUp } from "../src/runner.ts";
import { ensureGen } from "./helpers.ts";
import {
  D,
  enc,
  err,
  gate,
  type JRunner,
  okV,
  skipNoJspi,
  until,
  verb,
} from "./inprocess-jspi-helpers.ts";

type Kind = "sync" | "jspi";
const KINDS: [Kind, false | string][] = [
  ["sync", false],
  ["jspi", skipNoJspi],
];
const GET = verb("return String(obj.get('k'))");
const UP = verb("return 'up'");
const VAL = { tag: "text", val: "x" };

const compiled = new Map<Kind, Record<string, WebAssembly.Module>>();
async function coreModules(kind: Kind) {
  let m = compiled.get(kind);
  if (!m) {
    const gen = ensureGen();
    const names = Object.keys(kind === "jspi" ? jspiRunner : integrity);
    m = Object.fromEntries(
      await Promise.all(
        names.map(async (n) => [
          n,
          await WebAssembly.compile(new Uint8Array(readFileSync(join(gen, n)))),
        ]),
      ),
    ) as Record<string, WebAssembly.Module>;
    compiled.set(kind, m);
  }
  return m;
}

// Records build steps in `log`; `armed` makes the next module read throw once.
async function watch(t: TestContext, kind: Kind) {
  const real = await coreModules(kind);
  const names = Object.keys(real);
  const reads = new Map<string, number>(names.map((n) => [n, 0]));
  const log: string[] = [];
  const state = { armed: false, thrown: 0, pending: 0 };
  const modules = new Proxy(real, {
    get(target, k) {
      if (typeof k === "string" && k in target) {
        log.push("build");
        if (state.armed) {
          state.armed = false;
          state.thrown++;
          throw new Error("transient instantiate failure");
        }
        reads.set(k, (reads.get(k) as number) + 1);
      }
      return target[k as string];
    },
  });

  const W = WebAssembly as unknown as { instantiate: (...a: unknown[]) => Promise<unknown> };
  const instantiate = W.instantiate;
  W.instantiate = (...a) => {
    log.push("build");
    state.pending++;
    return instantiate.apply(WebAssembly, a).finally(() => state.pending--);
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    W.instantiate = instantiate;
    process.off("unhandledRejection", onUnhandled);
  });

  // Waits until no instantiate is pending and nothing new was recorded for many turns.
  const settle = async () => {
    let quiet = 0;
    let last = -1;
    for (let i = 0; quiet < 200; i++) {
      assert.ok(i < 100_000, "the builds never settled");
      await new Promise<void>((r) => setImmediate(r));
      quiet = state.pending === 0 && log.length === last ? quiet + 1 : 0;
      last = log.length;
    }
  };
  // Instances whose build read every module.
  const instances = () => {
    const counts = new Set(reads.values());
    assert.equal(counts.size, 1, `uneven module reads: ${JSON.stringify([...reads])}`);
    return [...counts][0] as number;
  };
  const reset = () => {
    log.length = 0;
    for (const n of names) reads.set(n, 0);
  };
  const make = (extra: Record<string, unknown> = {}) =>
    createRunner({
      wasm: { modules },
      asyncImports: kind === "jspi",
      ...extra,
    } as never) as unknown as JRunner & { [warmUp]: () => Promise<void> };
  // A runner whose first call has run and whose spare is built.
  const warm = async () => {
    const r = make();
    okV(await r.invoke(UP, enc(""), { deadlineMs: D }));
    await settle();
    assert.equal(instances(), 2, "control: the intercept sees the call's instance and the spare");
    reset();
    return r;
  };
  return { log, state, settle, instances, reset, make, warm, unhandled };
}

// `import` is recorded when the verb calls it.
const sync = (log: string[], during?: () => void) => ({
  object: {
    get: () => {
      log.push("import");
      during?.();
      return VAL;
    },
  },
});

// `import` is recorded, then the call stays suspended until `release`.
function held(log: string[]) {
  const g = gate<typeof VAL>();
  return {
    imports: {
      object: {
        get: () => {
          log.push("import");
          return g.wait;
        },
      },
    },
    release: () => g.open(VAL),
  };
}

const order = (log: string[]) => log.filter((e, i) => e !== "build" || log[i - 1] !== "build");

for (const [name, source] of [
  ["a verb that returns", GET],
  ["a verb that throws", verb("obj.get('k'); throw new Error('boom')")],
] as const) {
  test(`sync: the replacement is built after the caller has the result, ${name}`, async (t) => {
    const w = await watch(t, "sync");
    const r = await w.warm();
    const o = await r.invoke(source, enc(""), { deadlineMs: D, imports: sync(w.log) });
    w.log.push("result");
    await w.settle();
    assert.equal(o.ok, source === GET);
    assert.deepEqual(order(w.log), ["import", "result", "build"]);
    assert.equal(w.instances(), 1, "exactly one replacement");
    await r.close();
  });
}

test("sync: validate builds its replacement after the caller has the result", async (t) => {
  const w = await watch(t, "sync");
  const r = await w.warm();
  const o = await r.validate(UP);
  w.log.push("result");
  await w.settle();
  assert.ok(o.ok);
  assert.deepEqual(order(w.log), ["result", "build"]);
  assert.equal(w.instances(), 1);
  await r.close();
});

test("jspi: nothing is built while the call is suspended", { skip: skipNoJspi }, async (t) => {
  const w = await watch(t, "jspi");
  const r = await w.warm();
  const h = held(w.log);
  const p = r.invoke(GET, enc(""), { deadlineMs: D, imports: h.imports });
  await until(() => w.log.includes("import"), "the call to suspend");
  await w.settle();
  assert.deepEqual(order(w.log), ["import"], "a build ran before or during the suspension");
  h.release();
  assert.equal(okV(await p), "x");
  w.log.push("result");
  await w.settle();
  assert.deepEqual(order(w.log), ["import", "result", "build"]);
  assert.equal(w.instances(), 1, "exactly one replacement");
  await r.close();
});

for (const [kind, skip] of KINDS) {
  test(`${kind}: a call refused after it took the spare is followed by one replacement`, {
    skip,
  }, async (t) => {
    const w = await watch(t, kind);
    const r = await w.warm();
    const ctl = new AbortController();
    const p = r.invoke(GET, enc(""), {
      deadlineMs: D,
      signal: ctl.signal,
      imports: sync(w.log),
    });
    ctl.abort(); // the call is now waiting on the spare it took
    assert.equal(err(await p).code, "timeout");
    await w.settle();
    assert.ok(!w.log.includes("import"), "the refused verb ran");
    assert.equal(w.instances(), 1);
    await r.close();
  });

  test(`${kind}: a replacement that fails to build costs no call`, { skip }, async (t) => {
    const w = await watch(t, kind);
    const r = await w.warm();
    const imports = sync(w.log, () => {
      w.state.armed = true;
    });
    assert.equal(okV(await r.invoke(GET, enc(""), { deadlineMs: D, imports })), "x");
    await w.settle();
    assert.equal(w.state.thrown, 1, "the failure was not hit by the replacement of that call");
    w.reset();
    // The next call builds an instance of its own, then its replacement.
    for (const expected of [2, 1]) {
      const o = await r.invoke(GET, enc(""), { deadlineMs: D, imports: sync(w.log) });
      assert.equal(okV(o), "x");
      await w.settle();
      assert.equal(w.instances(), expected);
      w.reset();
    }
    assert.deepEqual(w.unhandled, []);
    await r.close();
  });

  test(`${kind}: a close() queued right after a call with a ready spare does not stop it`, {
    skip,
  }, async (t) => {
    const w = await watch(t, kind);
    const r = await w.warm();
    const p = r.invoke(GET, enc(""), { deadlineMs: D, imports: sync(w.log) });
    // Two turns: the ready spare's await, then this. A turn added in front of the closed check would let close() win.
    queueMicrotask(() => {
      w.log.push("microtask");
      r.close();
    });
    assert.equal(okV(await p), "x");
    // The JSPI glue reaches the import after the queued microtask.
    const expected = ["import", "microtask"];
    assert.deepEqual(w.log, kind === "sync" ? expected : expected.reverse());
  });

  test(`${kind}: a call that takes a replacement before it fails builds its own`, {
    skip,
  }, async (t) => {
    const w = await watch(t, kind);
    const r = await w.warm();
    const first = sync(w.log, () => {
      w.state.armed = true;
    });
    assert.equal(okV(await r.invoke(GET, enc(""), { deadlineMs: D, imports: first })), "x");
    // At once: the replacement is started and has not failed yet.
    assert.equal(w.state.thrown, 0, "the replacement failed before the next call took it");
    const next = await r.invoke(GET, enc(""), { deadlineMs: D, imports: sync(w.log) });
    assert.equal(w.state.thrown, 1, "the failure was not hit by the replacement");
    assert.equal(okV(next), "x");
    await w.settle();
    assert.deepEqual(w.unhandled, []);
    await r.close();
  });

  for (const method of ["invoke", "validate"] as const) {
    test(`${kind}: ${method} aborted while it holds a replacement that fails is timeout`, {
      skip,
    }, async (t) => {
      const w = await watch(t, kind);
      const r = await w.warm();
      const first = sync(w.log, () => {
        w.state.armed = true;
      });
      okV(await r.invoke(GET, enc(""), { deadlineMs: D, imports: first }));
      w.reset();
      const ctl = new AbortController();
      const opts = { deadlineMs: D, signal: ctl.signal };
      const p = method === "invoke" ? r.invoke(UP, enc(""), opts) : r.validate(UP, opts);
      ctl.abort();
      const e = err((await p) as Awaited<ReturnType<typeof r.invoke>>);
      assert.equal(w.state.thrown, 1, "the failure was not hit by the replacement");
      assert.equal(e.code, "timeout");
      await w.settle();
      assert.equal(w.instances(), 0, "an instance was built for an aborted call");
      assert.equal(okV(await r.invoke(UP, enc(""), { deadlineMs: D })), "up");
      assert.deepEqual(w.unhandled, []);
      await r.close();
    });
  }

  test(`${kind}: a source that always fails to load is tried once per call`, {
    skip,
  }, async (t) => {
    const w = await watch(t, kind); // for the unhandledRejection listener and settle
    const first = Object.keys(kind === "jspi" ? jspiRunner : integrity).sort()[0];
    let loads = 0;
    const r = w.make({
      wasm: {
        bytes: async (n: string) => {
          if (n === first) loads++;
          throw new Error("network down");
        },
      },
    });
    for (let call = 1; call <= 3; call++) {
      assert.equal(err(await r.invoke(UP, enc(""), { deadlineMs: D })).code, "unavailable");
      await w.settle();
      await new Promise((res) => setTimeout(res, 20));
      assert.equal(loads, call);
    }
    assert.deepEqual(w.unhandled, []);
    await r.close();
  });

  test(`${kind}: close() while a call runs builds no replacement`, { skip }, async (t) => {
    const w = await watch(t, kind);
    const r = await w.warm();
    const h = held(w.log);
    let closing: Promise<void> | undefined;
    const imports =
      kind === "jspi"
        ? h.imports
        : sync(w.log, () => {
            closing = r.close();
          });
    const p = r.invoke(GET, enc(""), { deadlineMs: D, imports });
    await until(() => w.log.includes("import"), "the verb to reach its import");
    if (kind === "jspi") {
      closing = r.close();
      h.release();
    }
    await p;
    await closing;
    await w.settle();
    assert.deepEqual(w.log, ["import"]);
  });

  test(`${kind}: close() right after the result builds no replacement`, { skip }, async (t) => {
    const w = await watch(t, kind);
    const r = await w.warm();
    okV(await r.invoke(GET, enc(""), { deadlineMs: D, imports: sync(w.log) }));
    await r.close();
    await w.settle();
    assert.deepEqual(w.log, ["import"]);
  });

  test(`${kind}: with ownerRefills only warmUp builds a replacement`, { skip }, async (t) => {
    const w = await watch(t, kind);
    const r = w.make({ [poolCap]: { ownerRefills: true } });
    await r[warmUp]();
    await w.settle();
    assert.equal(w.instances(), 1, "control: warmUp builds the spare");
    w.reset();
    const imports = sync(w.log);
    assert.equal(okV(await r.invoke(GET, enc(""), { deadlineMs: D, imports })), "x");
    await w.settle();
    assert.equal(w.instances(), 0, "the call built a replacement itself");
    await r[warmUp]();
    await w.settle();
    assert.equal(w.instances(), 1);
    await r[warmUp]();
    await w.settle();
    assert.equal(w.instances(), 1, "a second warmUp built again");
    await r.close();
  });
}

// Fresh instance state between calls in turn is proved by "fresh instance per call" in api.test.ts.
test("sync: two overlapping calls each get an instance", async (t) => {
  const w = await watch(t, "sync");
  const r = await w.warm();
  const src = verb("globalThis.n = (globalThis.n || 0) + 1; return String(globalThis.n)");
  const both = await Promise.all([0, 1].map(() => r.invoke(src, enc(""), { deadlineMs: D })));
  assert.deepEqual(both.map(okV), ["1", "1"]);
  await w.settle();
  assert.equal(w.instances(), 2, "one built for the second call, one as the next spare");
  await r.close();
});

test("jspi: a queued call builds its own instance once the running call has ended", {
  skip: skipNoJspi,
}, async (t) => {
  const w = await watch(t, "jspi");
  const r = w.make({ maxSuspended: 1 });
  okV(await r.invoke(UP, enc(""), { deadlineMs: D }));
  await w.settle();
  w.reset();
  const hs = [held(w.log), held(w.log)];
  const ps = hs.map((h) => r.invoke(GET, enc(""), { deadlineMs: D, imports: h.imports }));
  await until(() => w.log.includes("import"), "the first call to suspend");
  await w.settle();
  assert.deepEqual(w.log, ["import"], "a build ran while one call was suspended and one queued");
  hs[0]?.release();
  await until(() => w.log.filter((e) => e === "import").length === 2, "the queued call to run");
  await w.settle();
  assert.equal(w.instances(), 2, "the queued call's instance and one spare");
  hs[1]?.release();
  assert.deepEqual((await Promise.all(ps)).map(okV), ["x", "x"]);
  await w.settle();
  assert.equal(w.instances(), 2, "a second spare was built beside the first");
  await r.close();
});

test("sync: a call that joins a first load that fails is unavailable and does not load again", async (t) => {
  const w = await watch(t, "sync");
  const real = await coreModules("sync");
  const gen = ensureGen();
  const reads = new Map<string, number>();
  const r = w.make({
    wasm: {
      bytes: async (n: string) => {
        reads.set(n, (reads.get(n) ?? 0) + 1);
        if (reads.get(n) === 1) throw new Error("network blip");
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  });
  // Starts the load and throws RunnerNotReadyError.
  assert.throws(() => r.invokeSync(UP, enc(""), { deadlineMs: D }), {
    name: "RunnerNotReadyError",
  });
  assert.equal(err(await r.invoke(UP, enc(""), { deadlineMs: D })).code, "unavailable");
  await w.settle();
  assert.ok(reads.size > 0 && reads.size <= Object.keys(real).length);
  assert.deepEqual([...new Set(reads.values())], [1], "the call loaded again");
  assert.equal(okV(await r.invoke(UP, enc(""), { deadlineMs: D })), "up");
  assert.deepEqual(w.unhandled, []);
  await r.close();
});

test("sync: a load that fails after close() is not started again", async (t) => {
  const w = await watch(t, "sync");
  const first = Object.keys(integrity).sort()[0];
  const g = gate<void>();
  let loads = 0;
  const r = w.make({
    wasm: {
      bytes: async (n: string) => {
        if (n === first) loads++;
        await g.wait;
        throw new Error("network down");
      },
    },
  });
  const warming = r[warmUp]().catch(() => {});
  const p = r.invoke(UP, enc(""), { deadlineMs: D }); // takes the load warmUp started
  await r.close();
  g.open();
  assert.equal(err(await p).code, "unavailable");
  await warming;
  await w.settle();
  assert.equal(loads, 1);
  assert.deepEqual(w.unhandled, []);
});

test("jspi: two suspended calls hold an instance each and build no third", {
  skip: skipNoJspi,
}, async (t) => {
  const w = await watch(t, "jspi");
  const r = await w.warm();
  const src = verb(
    "globalThis.n = (globalThis.n || 0) + 1; obj.get('k'); return String(globalThis.n)",
  );
  const hs = [held(w.log), held(w.log)];
  const ps = hs.map((h) => r.invoke(src, enc(""), { deadlineMs: D, imports: h.imports }));
  await until(() => w.log.filter((e) => e === "import").length === 2, "both calls to suspend");
  await w.settle();
  assert.equal(w.instances(), 1, "only the second call's own instance is built");
  for (const h of hs) h.release();
  assert.deepEqual((await Promise.all(ps)).map(okV), ["1", "1"]);
  await w.settle();
  assert.equal(w.instances(), 2);
  await r.close();
});
