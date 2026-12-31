// The request's AbortController exists only for a holder that asks for the signal: ending a request nobody listened to
// must build no DOMException and abort nothing, while a signal that was read is still always aborted.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { bodyTimeout, type GateOpts, RequestTimeout, startDeadline } from "../src/deadline.ts";
import type { ObjectStore } from "../src/index.ts";
import { readBytes } from "../src/objects.ts";
import { chain, composeRig, post } from "./compose.helpers.ts";
import { PATH, rig, seed } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, MS, noUnhandled, optsOf, until } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { stubRunner } from "./helpers.ts";
import { asyncStore } from "./object.helpers.ts";
import { as, ask, bulk, mk, num, type Page } from "./objectQuery.helpers.ts";
import { source } from "./readBytes.helpers.ts";
import { deployWasm, envelope, fakeWasm, wasmRig } from "./wasm.helpers.ts";

// Counts what an abort costs from here on. Code under test resolves both names at call time.
function costs(t: TestContext) {
  const Real = globalThis.DOMException;
  const seen = { made: 0 };
  globalThis.DOMException = class extends Real {
    constructor(message?: string, name?: string) {
      super(message, name);
      seen.made++;
    }
  } as typeof DOMException;
  t.after(() => {
    globalThis.DOMException = Real;
  });
  const abort = t.mock.method(AbortController.prototype, "abort");
  return () => ({ DOMException: seen.made, abort: abort.mock.callCount() });
}
const FREE = { DOMException: 0, abort: 0 };
const never = <T>() => new Promise<T>(() => {});
const reason = (s: AbortSignal) => {
  const r = s.reason as DOMException;
  return [r.name, r.message];
};
const ENDED = ["AbortError", "the request ended"];
const TIMED_OUT = ["TimeoutError", "the request timed out"];

describe("a signal nothing read costs no abort", () => {
  // Guards the zeros below: a rename of what is counted would otherwise pass them all.
  it("the counters see the abort of a signal that was read", (t) => {
    clock(t);
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    assert.equal(dl.signal.aborted, false);
    done();
    assert.deepEqual(count(), { DOMException: 1, abort: 1 });
  });

  it("done()", (t) => {
    clock(t);
    const count = costs(t);
    startDeadline(MS).done();
    assert.deepEqual(count(), FREE);
  });

  it("the deadline's timer firing", async (t) => {
    const c = clock(t);
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    await c.advance(MS);
    assert.equal(dl.expired(), true);
    done();
    assert.deepEqual(count(), FREE);
  });

  it("expired() is true after done()", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    assert.equal(dl.expired(), false);
    done();
    assert.equal(dl.expired(), true);
  });

  it("a gate that settled on a promise whose call never read opts.signal", async (t) => {
    clock(t);
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    assert.equal(await dl.gate(() => Promise.resolve(1)), 1);
    await assert.rejects(async () => dl.gate(() => Promise.reject(new Error("boom"))), /boom/);
    done();
    assert.deepEqual(count(), FREE);
  });

  it("a gate still pending at done(), which still rejects RequestTimeout", async (t) => {
    clock(t);
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    const p = Promise.resolve(dl.gate(() => never()));
    done();
    await assert.rejects(answeredAfter(p), RequestTimeout);
    assert.deepEqual(count(), FREE);
  });

  it("a gate still pending at the deadline, which still rejects RequestTimeout", async (t) => {
    const c = clock(t);
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    const p = Promise.resolve(dl.gate(() => never()));
    const out = assert.rejects(p, RequestTimeout);
    await c.advance(MS);
    await out;
    done();
    assert.deepEqual(count(), FREE);
  });

  it("a body read, finished or timed out", async (t) => {
    const c = clock(t);
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    const whole = source((i) => (i === 0 ? new Uint8Array([1, 2]) : undefined));
    assert.deepEqual(await readBytes(whole.req, 10, dl), new Uint8Array([1, 2]));
    let waiting = false;
    const stalled = source(() => undefined, {
      atEnd: () => {
        waiting = true;
        return never<void>();
      },
      cancel: () => never<void>(),
    });
    const p = readBytes(stalled.req, 10, dl);
    await until(() => waiting, "the stalled read");
    await c.advance(MS);
    const out = await answeredAfter(p);
    assert.ok(out instanceof Response);
    assert.equal(out.status, bodyTimeout().status);
    done();
    assert.deepEqual(count(), FREE);
  });
});

describe("a whole request that hands its signal to nobody who reads it", () => {
  for (const [kind, objects] of [
    ["a sync store", undefined],
    ["an async store that ignores the signal", asyncStore],
  ] as const) {
    it(`object GET and PUT on ${kind}`, async (t) => {
      const r = rig(objects ? { objects } : {});
      await seed(r.inner, PATH);
      const count = costs(t);
      const got = await r.call("GET", PATH, { as: "alice" });
      assert.equal(got.status, 200);
      assert.deepEqual(count(), FREE, "GET");
      const put = await r.call("PUT", PATH, { as: "alice", body: { n: 2 } });
      assert.equal(put.status, 200);
      assert.deepEqual(count(), FREE, "PUT");
    });
  }

  it("a verb GET with a runner that ignores its options", async (t) => {
    const r = rig();
    assert.equal((await deploy(r, "k:v", { as: "alice", kind: "function" })).status, 201);
    const count = costs(t);
    const res = await r.call("GET", "/k:v", { as: "alice" });
    assert.equal(res.status, 200);
    assert.equal(r.stub.calls.length, 1, "the runner ran");
    assert.deepEqual(count(), FREE);
  });

  it("a chain of composed calls whose runner ignores its options", async (t) => {
    const r = composeRig();
    await chain(r, 4);
    r.stub.calls.length = 0;
    const count = costs(t);
    const res = await post(r, "k0:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, 4, "every frame ran");
    assert.deepEqual(count(), FREE);
  });

  it("a wasm verb GET with a driver that ignores its options", async (t) => {
    const r = wasmRig();
    assert.equal((await deployWasm(r, "k:w", { kind: "function" })).status, 201);
    const count = costs(t);
    const res = await r.call("GET", "/k:w", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1, "the driver ran");
    assert.deepEqual(count(), FREE);
  });
});

type Kept = Record<string, unknown> & { signal: AbortSignal };

// The request is over by now, so a signal read this late is made already aborted.
function assertLateSignal(o: Kept) {
  assert.ok(o.signal instanceof AbortSignal);
  assert.equal(o.signal.aborted, true);
}

describe("options the core adds to, for a callee that ignores them, cost no abort", () => {
  it("a deploy whose runner validates the source", async (t) => {
    const seen: Kept[] = [];
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      heapCap: true,
      validate: (_source: string, o: Kept) => {
        seen.push(o);
        return Promise.resolve({ ok: true as const });
      },
    });
    const r = rig({ runner });
    const count = costs(t);
    assert.equal((await deploy(r, "k:v", { as: "alice", kind: "function" })).status, 201);
    assert.equal(seen.length, 1, "validate ran");
    assert.deepEqual(count(), FREE);
    const o = seen[0] as Kept;
    assert.equal(typeof o.correlationId, "string");
    assert.ok(o.tree, "the caller tree is handed over");
    assertLateSignal(o);
  });

  it("a component deploy whose driver compiles", async (t) => {
    const seen: Kept[] = [];
    const wasm = fakeWasm();
    // The fake's own compile takes the options apart, which reads the signal.
    wasm.compile = (_component, o) => {
      seen.push(o as unknown as Kept);
      return Promise.resolve(envelope());
    };
    const r = wasmRig({ wasm });
    const count = costs(t);
    assert.equal((await deployWasm(r, "k:w", { kind: "function" })).status, 201);
    assert.equal(seen.length, 1, "compile ran");
    assert.deepEqual(count(), FREE);
    const o = seen[0] as Kept;
    assert.equal(o.recompile, false);
    assert.equal(typeof o.correlationId, "string");
    assert.ok(o.tree, "the caller tree is handed over");
    assertLateSignal(o);
  });

  it("a wasm action call", async (t) => {
    const r = wasmRig();
    assert.equal((await deployWasm(r, "k:w")).status, 201);
    const count = costs(t);
    const res = await r.call("POST", "/k:w", { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1, "the driver ran");
    assert.deepEqual(count(), FREE);
    const o = r.wasm.invokes[0]?.opts as unknown as Kept;
    for (const k of ["expectedSha256", "fuel", "memoryBytes", "deadlineMs", "correlationId"])
      assert.ok(o[k], k);
    assert.ok(o.tree && o.imports);
    assertLateSignal(o);
  });

  for (const descending of [false, true]) {
    const order = descending ? "descending" : "ascending";
    it(`a verb's ${order} object query on a store that ignores its options`, async (t) => {
      const seen: (Kept | undefined)[] = [];
      const spy = (i: ObjectStore): ObjectStore => ({
        ...i,
        scan: (prefix, after, limit, o) => {
          seen.push(o as Kept | undefined);
          // Only the direction is taken: handing `o` on would let the store under test read more of it.
          return i.scan?.(prefix, after, limit, { descending: o?.descending === true }) as never;
        },
      });
      const r = await mk({ name: "the pool, full", tier: "full", pool: true }, { objects: spy });
      await bulk(r.inner, 3, (i) => `/s/${num(i)}`);
      const count = costs(t);
      const got = await as<Page>(r, "bob", (o) => ask(o, { prefix: "s/", descending }));
      assert.equal(got.objects.length, 3);
      assert.ok(seen.length > 0, "the store was scanned");
      assert.deepEqual(count(), FREE);
      for (const o of seen) {
        assert.ok(o);
        assert.equal(o.descending === true, descending);
        assertLateSignal(o);
      }
    });
  }
});

// The options hold a limit the driver enforces, so nothing on Object.prototype may take one out.
describe("options are own data properties, whatever Object.prototype holds", () => {
  const POLLUTED = ["heapBytes", "deadlineMs", "memoryBytes", "fuel", "recompile"];
  // A setter that drops the value: an assignment calls it and makes no own property.
  const pollute = (t: TestContext) => {
    const clean = () => {
      for (const k of POLLUTED) delete (Object.prototype as Record<string, unknown>)[k];
    };
    t.after(clean);
    for (const k of POLLUTED)
      Object.defineProperty(Object.prototype, k, {
        get: () => undefined,
        set() {},
        configurable: true,
      });
    return clean;
  };
  const own = (o: object | undefined, keys: string[]) =>
    keys.map((k) => typeof Object.getOwnPropertyDescriptor(o ?? {}, k)?.value);

  it("for a verb's runner", async (t) => {
    const runner = Object.assign(stubRunner(), { preempts: true, heapCap: true });
    const r = rig({ runner });
    assert.equal(
      (await deploy(r, "k:v", { as: "alice", kind: "function", query: "mem_mb=1" })).status,
      201,
    );
    const clean = pollute(t);
    const res = await r.call("GET", "/k:v", { as: "alice" });
    clean();
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(own(runner.calls[0]?.opts, ["heapBytes", "deadlineMs"]), ["number", "number"]);
  });

  it("for a component's driver", async (t) => {
    const seen: object[] = [];
    const wasm = fakeWasm();
    wasm.compile = (_component, o) => {
      seen.push(o as object);
      return Promise.resolve(envelope());
    };
    const r = wasmRig({ wasm });
    const clean = pollute(t);
    const put = await deployWasm(r, "k:w");
    const res = await r.call("POST", "/k:w", { as: "alice", body: "x" });
    clean();
    assert.deepEqual([put.status, res.status], [201, 200]);
    assert.deepEqual(own(seen[0], ["recompile"]), ["boolean"]);
    assert.deepEqual(own(r.wasm.invokes[0]?.opts, ["memoryBytes", "fuel", "deadlineMs"]), [
      "number",
      "number",
      "number",
    ]);
  });
});

// A store or driver may treat its options as its own, the signal as any other property of them.
describe("a callee may assign its options' signal", () => {
  const derive = (o: { signal?: AbortSignal }) => {
    const next = AbortSignal.any([o.signal as AbortSignal, AbortSignal.timeout(60_000)]);
    o.signal = next;
    return next;
  };

  it("and reads the value back, with another call's options unaffected", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    const mine = new AbortController().signal;
    dl.gate((o) => {
      o.signal = mine;
      assert.equal(o.signal, mine);
      assert.equal({ ...o }.signal, mine);
      return 0;
    });
    dl.gate((o) => {
      assert.equal(o.signal, dl.signal);
      return 0;
    });
    assert.notEqual(dl.signal, mine);
    done();
  });

  it("an object GET on a store that does so", async () => {
    const assigned: [unknown, unknown][] = [];
    const later: unknown[] = [];
    const store = (i: ObjectStore): ObjectStore => ({
      ...i,
      getObject: (path, o) => {
        if (o) {
          later.push(o.signal);
          assigned.push([derive(o), o.signal]);
        }
        return i.getObject(path);
      },
    });
    const r = rig({ objects: store });
    await seed(r.inner, PATH);
    for (const n of [1, 2]) {
      const res = await r.call("GET", PATH, { as: "alice" });
      assert.equal(res.status, 200, `GET ${n}: ${await res.clone().text()}`);
    }
    assert.ok(assigned.length >= 2, "getObject was given options");
    for (const [set, read] of assigned) assert.equal(read, set);
    for (const s of later)
      assert.ok(!assigned.some(([set]) => set === s), "no assigned value leaks");
  });

  it("a verb GET with a runner that does so", async () => {
    const assigned: [unknown, unknown][] = [];
    const before: unknown[] = [];
    const runner = stubRunner((c) => {
      const o = c.opts as { signal?: AbortSignal };
      before.push(o.signal);
      assigned.push([derive(o), o.signal]);
      return { ok: true, value: new Uint8Array() };
    });
    const r = rig({ runner: Object.assign(runner, { preempts: true }) });
    assert.equal((await deploy(r, "k:v", { as: "alice", kind: "function" })).status, 201);
    for (const n of [1, 2]) {
      const res = await r.call("GET", "/k:v", { as: "alice" });
      assert.equal(res.status, 200, `GET ${n}: ${await res.clone().text()}`);
    }
    assert.equal(assigned.length, 2, "the runner ran");
    for (const [set, read] of assigned) assert.equal(read, set);
    assert.notEqual(before[1], assigned[0]?.[0]);
  });
});

describe("a signal that was read is always aborted", () => {
  it("at done(), with the AbortError, though nothing listens", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    const { signal } = dl;
    const stop = () => {};
    signal.addEventListener("abort", stop);
    signal.removeEventListener("abort", stop);
    const any = AbortSignal.any([signal]);
    assert.equal(signal.aborted, false);
    done();
    assert.equal(signal.aborted, true);
    assert.deepEqual(reason(signal), ENDED);
    assert.equal(any.aborted, true, "a derived signal follows");
  });

  it("at the deadline, with the TimeoutError, which done() does not replace", async (t) => {
    const c = clock(t);
    const { dl, done } = startDeadline(MS);
    const { signal } = dl;
    await c.advance(MS);
    assert.deepEqual(reason(signal), TIMED_OUT);
    const first = signal.reason;
    done();
    assert.equal(signal.reason, first);
  });

  it("when first read after done()", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    done();
    assert.equal(dl.signal.aborted, true);
    assert.deepEqual(reason(dl.signal), ENDED);
  });

  it("when first read after the timeout and done()", async (t) => {
    const c = clock(t);
    const { dl, done } = startDeadline(MS);
    await c.advance(MS);
    done();
    assert.equal(dl.signal.aborted, true);
    assert.deepEqual(reason(dl.signal), TIMED_OUT);
  });

  it("and is one object for every reader, spread opts included", async (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    const seen: AbortSignal[] = [];
    const call = (o: GateOpts) => {
      assert.ok("signal" in o);
      const copy = { ...o };
      assert.ok(copy.signal instanceof AbortSignal);
      seen.push(copy.signal, o.signal);
      return 0;
    };
    dl.gate(call);
    dl.gate(call);
    seen.push(dl.signal);
    assert.equal(new Set(seen).size, 1);
    done();
    assert.equal(seen[0]?.aborted, true);
  });

  it("when a call reads it from kept opts only after the request ended", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    let kept: GateOpts | undefined;
    dl.gate((o) => {
      kept = o;
      return 0;
    });
    done();
    assert.equal(kept?.signal.aborted, true);
  });

  for (const late of [false, true]) {
    it(`for a runner that kept it, ${late ? "read after" : "read during"} the call`, async () => {
      let signal: AbortSignal | undefined;
      let during: boolean | undefined;
      const runner = stubRunner((c) => {
        if (!late) {
          signal = (c.opts as { signal?: AbortSignal }).signal;
          during = signal?.aborted;
        }
        return { ok: true, value: new Uint8Array() };
      });
      const r = rig({ runner });
      assert.equal((await deploy(r, "k:v", { as: "alice" })).status, 201);
      const res = await r.call("POST", "/k:v", { as: "alice", body: "x" });
      assert.ok(res.ok, `status ${res.status}`);
      assert.equal(runner.calls.length, 1, "the runner ran");
      if (late) signal = optsOf(runner).signal;
      else assert.equal(during, false, "not aborted while the run is on");
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, true);
      assert.deepEqual(reason(signal), ENDED);
    });
  }

  it("a store's listener and the gates reject in the order they were registered", async (t) => {
    const unhandled = noUnhandled(t);
    clock(t);
    const { dl, done } = startDeadline(MS);
    const order: string[] = [];
    const first = Promise.resolve(dl.gate(() => never())).catch((e) => {
      assert.ok(e instanceof RequestTimeout);
      order.push("first gate");
    });
    const second = Promise.resolve(
      dl.gate(
        ({ signal }) =>
          new Promise((_, no) => {
            signal.addEventListener("abort", () => {
              order.push("store listener");
              no(new Error("store stopped"));
            });
          }),
      ),
    ).catch((e) => {
      assert.ok(e instanceof RequestTimeout, "the gate's refusal, not the store's error");
      order.push("second gate");
    });
    done();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["store listener", "first gate", "second gate"]);
    await unhandled.check();
  });
});

describe("dl.onAbort", () => {
  it("runs once at done(), and builds no abort of its own", (t) => {
    clock(t);
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    let n = 0;
    dl.onAbort(() => n++);
    assert.equal(n, 0);
    done();
    done();
    assert.equal(n, 1);
    assert.deepEqual(count(), FREE);
  });

  it("runs once when the deadline passes, and not again at done()", async (t) => {
    const c = clock(t);
    const { dl, done } = startDeadline(MS);
    let n = 0;
    dl.onAbort(() => n++);
    await c.advance(MS);
    assert.equal(n, 1);
    done();
    assert.equal(n, 1);
  });

  it("does not run once removed", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    const ran: string[] = [];
    const remove = dl.onAbort(() => ran.push("removed"));
    dl.onAbort(() => ran.push("kept"));
    remove();
    remove();
    done();
    assert.deepEqual(ran, ["kept"]);
  });

  for (const how of ["done()", "the timeout"] as const) {
    it(`does nothing when registered after ${how}`, async (t) => {
      const c = clock(t);
      const { dl, done } = startDeadline(MS);
      if (how === "done()") done();
      else await c.advance(MS);
      let n = 0;
      const remove = dl.onAbort(() => n++);
      remove();
      dl.onAbort(() => n++);
      done();
      await c.advance(MS);
      assert.equal(n, 0);
    });
  }

  it("runs `fn` with a read signal already aborted, though registered before the read", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    const seen: unknown[] = [];
    const removed = dl.onAbort(() => seen.push("removed"));
    dl.onAbort(() => seen.push(signal.aborted, reason(signal)));
    const { signal } = dl;
    removed();
    done();
    assert.deepEqual(seen, [true, ENDED]);
  });

  it("keeps registration order across the first read of the signal", (t) => {
    clock(t);
    const { dl, done } = startDeadline(MS);
    const ran: number[] = [];
    dl.onAbort(() => ran.push(1));
    dl.onAbort(() => ran.push(2));
    assert.equal(dl.signal.aborted, false);
    dl.onAbort(() => ran.push(3));
    done();
    assert.deepEqual(ran, [1, 2, 3]);
    assert.equal(dl.signal.aborted, true);
  });
});

describe("a composed call's deadline", () => {
  const COMPOSER = ["AbortError", "the invocation has ended"];

  it("stops with its composer, and builds the reason only when a signal is read", (t) => {
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    t.after(done);
    const child = dl.child().dl;
    const grandchild = child.child().dl;
    const ran: string[] = [];
    child.onAbort(() => ran.push("child"));
    grandchild.onAbort(() => ran.push("grandchild"));
    assert.equal(child.stopped(), false);
    dl.endComposed();
    assert.deepEqual([dl.stopped(), child.stopped(), grandchild.stopped()], [false, true, true]);
    assert.equal(child.expired(), true);
    assert.deepEqual(ran, ["child", "grandchild"]);
    assert.deepEqual(count(), FREE);
    assert.deepEqual(reason(child.signal), COMPOSER);
    assert.equal(grandchild.signal.reason, child.signal.reason, "one end, one reason");
    assert.equal(dl.child().dl.signal.reason, child.signal.reason, "born after the end");
  });

  it("aborts a child's read signal though nothing read its composer's", (t) => {
    const { dl, done } = startDeadline(MS);
    t.after(done);
    const child = dl.child().dl;
    const { signal } = child;
    dl.endComposed();
    assert.deepEqual(reason(signal), COMPOSER);
    assert.equal(dl.signal.aborted, false);
  });

  it("stops with the signal its driver gave, and builds the reason only when a signal is read", (t) => {
    const { dl, done } = startDeadline(MS);
    t.after(done);
    const driver = new AbortController();
    const why = new Error("the driver's own reason");
    const child = dl.child(driver.signal).dl;
    const over = dl.child(driver.signal);
    over.done();
    const count = costs(t);
    driver.abort(why);
    const late = dl.child(driver.signal).dl;
    assert.deepEqual(
      [dl, child, late, over.dl].map((d) => d.stopped()),
      [false, true, true, false],
    );
    assert.deepEqual(count(), { DOMException: 0, abort: 1 }, "the driver's own abort alone");
    assert.deepEqual([reason(child.signal), reason(late.signal)], [COMPOSER, COMPOSER]);
  });

  it("whose commit started, or whose call is over, stops only with the request", (t) => {
    const count = costs(t);
    const { dl, done } = startDeadline(MS);
    const committing = dl.child().dl;
    const over = dl.child();
    committing.committing();
    over.done();
    dl.endComposed();
    assert.deepEqual([committing.stopped(), over.dl.stopped()], [false, false]);
    done();
    assert.deepEqual([committing.stopped(), over.dl.stopped()], [true, true]);
    assert.deepEqual(count(), FREE);
    assert.deepEqual(reason(over.dl.signal), ENDED);
    assert.equal(committing.signal.reason, dl.signal.reason);
  });

  it("stopped() reads no clock", (t) => {
    const { dl, done } = startDeadline(MS);
    t.after(done);
    t.mock.method(performance, "now", () => Number.POSITIVE_INFINITY);
    assert.deepEqual([dl.expired(), dl.stopped()], [true, false]);
  });
});
