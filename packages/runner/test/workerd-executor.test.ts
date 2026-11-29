// CONTRACT, the executor Durable Object (ADR 0026 sections 1, 2, 3, 7, 8, 9; #314 W4).
//
// Module: packages/runner/src/workerd/executor.ts. It has no node: and no cloudflare: import, so Node loads it with a
// fake loader. The Durable Object subclass that shipped script needs is a thin wrapper added later (W5).
//
//   new Executor(ctx, env, opts)
//     env   must hold exactly { LOADER }; any other binding throws. ctx is the Durable Object state.
//     opts  { build, slot, code(kind), reuse?: "L2" | "L1", retire?(id, stub) }
//           build, slot  the id parts; code(kind) returns the WorkerCode for a kind (the runner modules are the
//           caller's to supply); reuse defaults to "L2"; retire is the injected abortIsolate hook, used by "L1".
//   await executor.tryAdmit()        -> { status: "admitted", session } | { status: "busy" }   never queues
//   await executor.admit({ signal? }) -> { status: "admitted", session } | { status: "unavailable", message }
//           queues FIFO until the slot is free. The front owns the deadline and ends the wait with the signal.
//   session.run(frame, bridge, cpuMs, kind, opts?) -> { kind: "result", value }
//                                                   | { kind: "error", code: "unavailable" | "host-error", message }
//           never rejects. frame is a Uint8Array; opts goes to the child verbatim.
//   session.cancel(frame)            a queued frame never starts and its run() answers unavailable
//   session.release()                the front is done with the tree; the slot frees once every child has ended
//
// The child entrypoint is loader.get(id, code).getEntrypoint("Runner", { limits: { cpuMs } }), and the executor calls
// run(frame, fwd, opts) on it. fwd forwards call(iface, fn, args) and log(line) to the bridge until the child ends.
// biome-ignore-all lint/suspicious/noExplicitAny: the module under test has no types yet; fakes are untyped on purpose
import assert from "node:assert/strict";
import { mock, test } from "node:test";

const MODULE = new URL("../src/workerd/executor.ts", import.meta.url).href;
// A computed specifier keeps typecheck green while the module does not exist; the red is the import failing.
// The implementer can switch this to a static import.
const load = async (): Promise<{
  Executor: new (ctx: unknown, env: unknown, opts: unknown) => any;
}> => await import(MODULE);

type Deferred<T = unknown> = { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void };
function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
// Lets pending promise chains run. setImmediate is not a timer the no-timer test spies on.
const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
// Memoized: cancel(frame) identifies a frame by the object the front passed to run().
const frames = new Map<number, Uint8Array>();
const frameOf = (n: number) => {
  let f = frames.get(n);
  if (!f) {
    f = new Uint8Array([n]);
    frames.set(n, f);
  }
  return f;
};

type ChildCall = {
  id: string;
  cpuMs: unknown;
  frame: Uint8Array;
  fwd: any;
  opts: unknown;
  done: Deferred;
};

// A fake loader. Each child run stays pending until the test ends it, so "a late child still running" is expressible.
function fakeLoader() {
  const gets: { id: string; code: unknown }[] = [];
  const entrypoints: { id: string; name: string; options: any }[] = [];
  const children: ChildCall[] = [];
  const f = {
    failGet: undefined as unknown,
    failEntrypoint: undefined as unknown,
    syncThrowOnRun: undefined as unknown,
    gets,
    entrypoints,
    children,
    loader: {
      get(id: string, code: unknown) {
        if (f.failGet) throw f.failGet;
        gets.push({ id, code });
        return {
          getEntrypoint(name: string, options: any) {
            if (f.failEntrypoint) throw f.failEntrypoint;
            entrypoints.push({ id, name, options });
            return {
              run(frame: Uint8Array, fwd: any, opts: unknown) {
                if (f.syncThrowOnRun) throw f.syncThrowOnRun;
                const done = deferred();
                children.push({ id, cpuMs: options?.limits?.cpuMs, frame, fwd, opts, done });
                return done.promise;
              },
            };
          },
        };
      },
    },
    byFrame(n: number) {
      const c = children.find((x) => x.frame[0] === n);
      assert.ok(c, `child for frame ${n} was never started`);
      return c;
    },
  };
  return f;
}

// A ctx that records every property read, so the test can prove storage, alarms and waitUntil stay untouched.
function spyCtx() {
  const touched: string[] = [];
  const ctx = new Proxy(
    {},
    {
      get(_t, key) {
        touched.push(String(key));
        return undefined;
      },
    },
  );
  return { ctx, touched };
}

const CODE = {
  js: { mainModule: "js" },
  wr: { mainModule: "wr" },
  cc: { mainModule: "cc" },
} as Record<string, unknown>;

async function make(extra: Record<string, unknown> = {}, fake = fakeLoader()) {
  const { Executor } = await load();
  const spy = spyCtx();
  const executor = new Executor(
    spy.ctx,
    { LOADER: fake.loader },
    {
      build: "b1",
      slot: "acme:0",
      code: (kind: string) => CODE[kind],
      ...extra,
    },
  );
  const admit = async () => {
    const r = await executor.tryAdmit();
    assert.equal(r.status, "admitted");
    return r.session;
  };
  return { executor, fake, spy, admit };
}

const bridge = () => ({
  calls: [] as unknown[][],
  logs: [] as unknown[],
  call(...a: unknown[]) {
    this.calls.push(a);
    return "ok";
  },
  log(l: unknown) {
    this.logs.push(l);
  },
});
const run = (s: any, n: number, extra: { cpuMs?: unknown; kind?: string; opts?: unknown } = {}) =>
  s.run(
    frameOf(n),
    bridge(),
    "cpuMs" in extra ? extra.cpuMs : 1000,
    extra.kind ?? "js",
    extra.opts,
  );

test("env: any binding other than LOADER is refused at construction", async () => {
  const { Executor } = await load();
  const fake = fakeLoader();
  const opts = { build: "b1", slot: "acme:0", code: () => ({}) };
  for (const extra of ["DB", "SECRET", "EXECUTOR", "BUDGET"]) {
    assert.throws(
      () => new Executor(spyCtx().ctx, { LOADER: fake.loader, [extra]: {} }, opts),
      /./,
      extra,
    );
  }
  // The control: the same call with LOADER alone constructs, so the refusals above are about the extra binding.
  assert.doesNotThrow(() => new Executor(spyCtx().ctx, { LOADER: fake.loader }, opts));
});

test("admission: tryAdmit on a busy slot answers busy and leaves no queued waiter behind", async () => {
  const { executor, admit } = await make();
  const s1 = await admit();
  assert.deepEqual(await executor.tryAdmit(), { status: "busy" });
  await s1.release();
  // A phantom queued tryAdmit would take the slot here; the next caller must get it.
  assert.equal((await executor.tryAdmit()).status, "admitted");
});

test("admission: admit queues in order and each waiter gets the slot only after the one before released", async () => {
  const { executor, admit } = await make();
  const s1 = await admit();
  const order: string[] = [];
  const a = executor.admit().then((r: any) => {
    order.push("a");
    return r;
  });
  const b = executor.admit().then((r: any) => {
    order.push("b");
    return r;
  });
  await tick();
  assert.deepEqual(order, [], "no waiter is admitted while the slot is held");
  await s1.release();
  const ra = await a;
  assert.equal(ra.status, "admitted");
  await tick();
  assert.deepEqual(order, ["a"], "one tree per slot: b still waits");
  await ra.session.release();
  assert.equal((await b).status, "admitted");
  assert.deepEqual(order, ["a", "b"]);
});

test("admission: an admit whose caller gave up never takes the slot", async () => {
  const { executor, admit } = await make();
  const s1 = await admit();
  const ac = new AbortController();
  const waiting = executor.admit({ signal: ac.signal });
  ac.abort();
  const r = await waiting;
  assert.equal(r.status, "unavailable");
  assert.match(r.message, /nothing ran/);
  await s1.release();
  // If the abandoned waiter still held its place, the slot would be gone.
  assert.equal((await executor.tryAdmit()).status, "admitted");
});

test("admission: the slot is held until every child has ended, not until the front settles", async () => {
  const { executor, fake, admit } = await make();
  const s1 = await admit();
  const r1 = run(s1, 1);
  await tick();
  await s1.release(); // the front settled and is done with the tree; the child is still running
  assert.deepEqual(await executor.tryAdmit(), { status: "busy" });
  const queued = executor.admit();
  let admitted = false;
  queued.then(() => {
    admitted = true;
  });
  await tick();
  assert.equal(admitted, false, "a stale child keeps the slot");
  fake.byFrame(1).done.resolve("late");
  await r1;
  assert.equal((await queued).status, "admitted");
});

test("admission: a released session starts no more frames and asks the loader for nothing", async () => {
  const { fake, admit } = await make();
  const s1 = await admit();
  await s1.release();
  const r = await run(s1, 1);
  assert.equal(r.kind, "error");
  assert.equal(r.code, "unavailable");
  assert.deepEqual(fake.gets, []);
});

test("ids: kind:build:slot:k, lowest free first, reused after the child's end", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const a = run(s, 1);
  const b = run(s, 2);
  await tick();
  assert.deepEqual(
    fake.children.map((c) => c.id),
    ["js:b1:acme:0:0", "js:b1:acme:0:1"],
  );
  fake.byFrame(1).done.resolve("a");
  await a;
  const c = run(s, 3);
  await tick();
  assert.equal(fake.byFrame(3).id, "js:b1:acme:0:0", "the freed lowest id is leased again");
  fake.byFrame(2).done.resolve("b");
  fake.byFrame(3).done.resolve("c");
  await Promise.all([b, c]);
});

test("ids: the kind prefixes the id, and a kind outside js, wr and cc is refused before the loader is asked", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const wr = run(s, 1, { kind: "wr" });
  await tick();
  assert.equal(fake.byFrame(1).id, "wr:b1:acme:0:0");
  fake.byFrame(1).done.resolve("x");
  await wr;
  const before = fake.gets.length;
  for (const kind of ["evil", "js:b1:other:0", "", "../x"]) {
    const r = await run(s, 2, { kind });
    assert.equal(r.kind, "error", kind);
    assert.equal(r.code, "unavailable", kind);
  }
  assert.equal(fake.gets.length, before, "an attacker-chosen kind never reaches the loader");
});

test("ids: ten frames in flight hold ten distinct ids, the eleventh waits, and none shares an id", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const runs = Array.from({ length: 11 }, (_, i) => run(s, i + 1));
  await tick();
  assert.equal(fake.children.length, 10, "one call in flight per id, ten ids");
  assert.deepEqual(
    fake.children.map((c) => c.id).sort(),
    Array.from({ length: 10 }, (_, k) => `js:b1:acme:0:${k}`).sort(),
  );
  assert.equal(new Set(fake.children.map((c) => c.id)).size, 10);
  fake.byFrame(4).done.resolve("x"); // frees k = 3
  await tick();
  assert.equal(fake.children.length, 11);
  assert.equal(fake.byFrame(11).id, "js:b1:acme:0:3", "the waiting frame takes the id that freed");
  for (const c of fake.children) c.done.resolve("done");
  await Promise.all(runs);
});

test("ids: an id is free only when its child's end is observed; the front's cancel of a running frame does not free it", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const a = run(s, 1);
  await tick();
  await s.cancel(frameOf(1)); // the front timed out and settled; the child is still burning its overrun
  const b = run(s, 2);
  await tick();
  assert.equal(fake.byFrame(2).id, "js:b1:acme:0:1", "id 0 is still in use by the late child");
  fake.byFrame(1).done.resolve("late");
  await a;
  const c = run(s, 3);
  await tick();
  assert.equal(fake.byFrame(3).id, "js:b1:acme:0:0", "the late child's arrival freed id 0");
  for (const x of [2, 3]) fake.byFrame(x).done.resolve("x");
  await Promise.all([b, c]);
});

test("ids: a child that rejects ends too, and its id is leased again", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const a = run(s, 1);
  await tick();
  fake.byFrame(1).done.reject(new Error("boom"));
  await a;
  const b = run(s, 2);
  await tick();
  assert.equal(fake.byFrame(2).id, "js:b1:acme:0:0");
  fake.byFrame(2).done.resolve("x");
  await b;
});

test("queue: sixteen frames wait for an id, the seventeenth is unavailable with nothing run", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const queued = Array.from({ length: 16 }, (_, i) => run(s, 100 + i));
  await tick();
  assert.equal(fake.children.length, 10);
  const loads = fake.gets.length;
  const over = await run(s, 200);
  assert.equal(over.kind, "error");
  assert.equal(over.code, "unavailable");
  assert.match(over.message, /nothing ran/);
  assert.equal(fake.gets.length, loads, "the refused frame never reached the loader");
  // The queue drains: a freed id starts the oldest waiting frame.
  fake.byFrame(1).done.resolve("x");
  await tick();
  assert.equal(fake.children.length, 11);
  assert.equal(fake.children[10]?.frame[0], 100);
  for (let i = 0; i < 40; i++) {
    for (const c of fake.children) c.done.resolve("x");
    await tick();
  }
  await Promise.all([...inflight, ...queued]);
});

test("queue: cancel of a queued frame means it never starts, and its slot in the queue frees", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const waiting = run(s, 50);
  await tick();
  await s.cancel(frameOf(50));
  const r = await waiting;
  assert.equal(r.kind, "error");
  assert.equal(r.code, "unavailable");
  fake.byFrame(1).done.resolve("x"); // an id frees; the cancelled frame must not take it
  await tick();
  assert.equal(
    fake.children.some((c) => c.frame[0] === 50),
    false,
    "a cancelled queued frame never starts",
  );
  fake.byFrame(2).done.resolve("x");
  for (const c of fake.children) c.done.resolve("x");
  await Promise.all(inflight);
});

test("cpuMs: every getEntrypoint carries limits.cpuMs, whatever the id or kind", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const runs = [
    run(s, 1, { cpuMs: 111 }),
    run(s, 2, { cpuMs: 222, kind: "wr" }),
    run(s, 3, { cpuMs: 333, kind: "cc" }),
  ];
  await tick();
  assert.equal(fake.entrypoints.length, 3);
  for (const e of fake.entrypoints) assert.equal(e.name, "Runner");
  assert.deepEqual(
    fake.entrypoints.map((e) => e.options?.limits?.cpuMs),
    [111, 222, 333],
  );
  for (const c of fake.children) c.done.resolve("x");
  await Promise.all(runs);
});

test("cpuMs: a missing or unusable cpuMs starts no child, since a child without a limit could burn unbounded", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  for (const cpuMs of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "100"]) {
    const r = await run(s, 1, { cpuMs });
    assert.equal(r.kind, "error", String(cpuMs));
    assert.equal(r.code, "unavailable", String(cpuMs));
  }
  assert.deepEqual(fake.entrypoints, []);
  assert.deepEqual(fake.children, []);
});

test("errors: a loader failure before the child starts is unavailable and says nothing ran", async () => {
  for (const point of ["failGet", "failEntrypoint"] as const) {
    const fake = fakeLoader();
    fake[point] = new Error("loader down");
    const { admit } = await make({}, fake);
    const s = await admit();
    const r = await run(s, 1);
    assert.equal(r.kind, "error", point);
    assert.equal(r.code, "unavailable", point);
    assert.match(r.message, /nothing ran/, point);
    assert.deepEqual(fake.children, [], point);
    // The failed lease must not strand the id: with the loader back, id 0 is usable.
    fake[point] = undefined;
    const ok = run(s, 2);
    await tick();
    assert.equal(fake.byFrame(2).id, "js:b1:acme:0:0", point);
    fake.byFrame(2).done.resolve("fine");
    assert.deepEqual(await ok, { kind: "result", value: "fine" });
  }
});

test("errors: a failure after the child may have started is host-error, and never claims nothing ran", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const rejected = run(s, 1);
  await tick();
  fake.byFrame(1).done.reject(new Error("child blew up"));
  const r = await rejected;
  assert.equal(r.kind, "error");
  assert.equal(r.code, "host-error");
  assert.doesNotMatch(r.message, /nothing ran/);

  fake.syncThrowOnRun = new Error("rpc broke at dispatch");
  const r2 = await run(s, 2);
  assert.equal(r2.code, "host-error", "run was issued, so the child may have started");
  assert.doesNotMatch(r2.message, /nothing ran/);
});

test("results: the child's value comes back as the result, and run opts reach the child verbatim", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const opts = { heapBytes: 1234, maxTicks: 99 };
  const p = run(s, 7, { opts });
  await tick();
  const c = fake.byFrame(7);
  assert.deepEqual(c.opts, opts);
  c.done.resolve({ outcome: "ok" });
  assert.deepEqual(await p, { kind: "result", value: { outcome: "ok" } });
});

test("forwarder: fwd reaches the front's bridge while the child runs and is revoked once it ends", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const b = bridge();
  const p = s.run(frameOf(1), b, 1000, "js");
  await tick();
  const { fwd, done } = fake.byFrame(1);
  assert.equal(await fwd.call("iface", "fn", [1]), "ok");
  assert.deepEqual(b.calls, [["iface", "fn", [1]]]);
  done.resolve("x");
  await p;
  // A stale child holding fwd must not reach the front's bridge after its end.
  await assert.rejects(async () => fwd.call("iface", "fn", [2]));
  assert.equal(b.calls.length, 1, "no call reached the bridge after the child's end");
});

test("reuse: L2 is the default; ids repeat within the slot and no retire hook runs", async () => {
  const retired: string[] = [];
  const { fake, admit } = await make({ retire: (id: string) => retired.push(id) });
  const s = await admit();
  for (const n of [1, 2, 3]) {
    const p = run(s, n);
    await tick();
    fake.byFrame(n).done.resolve("x");
    await p;
  }
  assert.deepEqual(
    fake.children.map((c) => c.id),
    ["js:b1:acme:0:0", "js:b1:acme:0:0", "js:b1:acme:0:0"],
  );
  assert.deepEqual(retired, []);
});

test("reuse: L1 retires the isolate after each call's end, never before, and the retired id is leased again", async () => {
  const retired: string[] = [];
  const { fake, admit } = await make({ reuse: "L1", retire: (id: string) => retired.push(id) });
  const s = await admit();
  const p1 = run(s, 1);
  await tick();
  assert.deepEqual(retired, [], "a running child is never retired");
  fake.byFrame(1).done.resolve("x");
  await p1;
  await tick();
  assert.deepEqual(retired, ["js:b1:acme:0:0"]);
  const p2 = run(s, 2);
  await tick();
  fake.byFrame(2).done.resolve("x");
  await p2;
  await tick();
  assert.deepEqual(retired, ["js:b1:acme:0:0", "js:b1:acme:0:0"], "one retire per call");
});

test("no storage, alarm, waitUntil or timers: a full scenario touches none of them", async () => {
  const timers = [mock.method(globalThis, "setTimeout"), mock.method(globalThis, "setInterval")];
  try {
    const { executor, fake, spy, admit } = await make();
    const s = await admit();
    const runs = Array.from({ length: 12 }, (_, i) => run(s, i + 1)); // two frames queue
    await tick();
    await s.cancel(frameOf(12));
    const waiting = executor.admit();
    await s.release();
    for (let i = 0; i < 5; i++) {
      for (const c of fake.children) c.done.resolve("x");
      await tick();
    }
    await Promise.all(runs);
    assert.equal((await waiting).status, "admitted");
    // The spy would also catch a read of ctx.id; the class takes slot and build from opts instead.
    const forbidden = spy.touched.filter((k) =>
      /storage|alarm|waitUntil|blockConcurrency|acceptWebSocket/i.test(k),
    );
    assert.deepEqual(forbidden, []);
    for (const t of timers) assert.equal(t.mock.callCount(), 0, "the executor sets no timer");
    // Prove the spy sees reads at all, so a rename cannot make the test pass vacuously.
    void (spy.ctx as any).storage;
    assert.ok(spy.touched.includes("storage"));
  } finally {
    for (const t of timers) t.mock.restore();
  }
});

test("ids: ten children in flight across kinds is the slot-wide cap; the eleventh frame waits whatever its kind", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const kinds = ["js", "js", "js", "js", "js", "wr", "wr", "wr", "wr", "wr"];
  const runs = kinds.map((kind, i) => run(s, i + 1, { kind }));
  const extra = run(s, 11, { kind: "cc" });
  await tick();
  assert.equal(fake.children.length, 10, "ten per slot in total, not ten per kind");
  assert.equal(
    fake.children.some((c) => c.frame[0] === 11),
    false,
  );
  fake.byFrame(1).done.resolve("x");
  await tick();
  assert.equal(fake.byFrame(11).id, "cc:b1:acme:0:0");
  for (const c of fake.children) c.done.resolve("x");
  await Promise.all([...runs, extra]);
});
