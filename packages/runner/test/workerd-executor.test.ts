// CONTRACT, the executor Durable Object (ADR 0026 sections 1, 2, 3, 5, 7, 8, 9).
//
// Module: packages/runner/src/workerd/executor.ts. It has no node: and no cloudflare: import, so Node loads it with a
// fake loader. The Durable Object subclass that shipped script needs is a thin wrapper added later.
//
//   new Executor(ctx, env, opts)
//     env   must own LOADER and nothing else (checked with Reflect.ownKeys); {} constructs. ctx is the Durable Object
//           state.
//     opts  { build, slot, code(kind), reuse?: "L2" | "L1", retire?(id, stub): Promise<void> }
//           reuse defaults to "L2". Any other value is refused at construction, and "L1" needs a retire function.
//           retire is the injected abortIsolate hook; its promise settles when the old isolate's end is observed.
//   await executor.tryAdmit()        -> { status: "admitted", session } | { status: "busy" }   never queues
//   await executor.admit({ signal? }) -> { status: "admitted", session } | { status: "unavailable", message }
//           queues FIFO until the slot is free. The front owns the deadline and ends the wait with the signal.
//   Waiting is capped per slot: frames waiting for an id plus trees waiting in admit are at most 16 in total.
//   session.run(frame, bridge, cpuMs, kind, opts) -> { kind: "result", value }
//                                                 | { kind: "error", code: "unavailable" | "host-error", message }
//           never rejects. opts.token is a string the front chooses, unique among the session's live frames; a
//           missing or live-duplicate token is unavailable. cpuMs is a safe integer of at least 1. The rest of opts goes
//           to the child; the token is stripped from opts before the child sees them. A token is free again once its
//           frame has ended or been cancelled.
//   session.cancel(token)            a queued frame never starts and its run() answers unavailable
//   session.release()                the front is done with the tree; queued frames answer unavailable and never
//                                    start; the slot frees once every child has ended
//
// The child entrypoint is loader.get(id, code).getEntrypoint("Runner", { limits: { cpuMs } }), and the executor calls
// run(frame, fwd, opts) on it. fwd forwards call(iface, fn, args), log(line) and poll(seq) to the front's bridge until
// the child ends, then all three are revoked.
//
// Errors: a throw from loader.get, getEntrypoint or the run call itself means the child did not start, so the answer
// is unavailable with "nothing ran" and the id is freed. host-error is only for a rejection after the call was sent.
// Neither message carries the child's or the loader's error text.
//
// Under "L1" an id stays leased until retire settles, and the slot stays busy until then. A retire that throws,
// rejects with anything other than "abortIsolate() was called.", or returns a non-thenable quarantines the id for the
// life of the executor instance, across trees. After 10 quarantines the instance refuses every run with "nothing ran".
// biome-ignore-all lint/suspicious/noExplicitAny: the fake child's forwarder, the fake loader's options, the spy ctx and the forged host are loose on purpose
import assert from "node:assert/strict";
import { mock, test as nodeTest } from "node:test";
import {
  Executor,
  type ExecutorOptions,
  ExecutorSession,
  type FrontBridge,
} from "../src/workerd/executor.ts";

// A frame that never answers must fail its own test, not cancel the rest of the file.
// The timer is the original setTimeout, captured before the no-timer test spies on the global one.
const realSetTimeout = globalThis.setTimeout;
const test = (name: string, fn: () => Promise<void>) =>
  nodeTest(name, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hang = new Promise<never>((_, reject) => {
      timer = realSetTimeout(
        () => reject(new Error("test never settled: a frame was never answered")),
        3000,
      );
    });
    try {
      await Promise.race([fn(), hang]);
    } finally {
      clearTimeout(timer);
    }
  });
// env and opts are cast because several tests pass bad values on purpose; the rest of the API is typed, so tsc checks it.
const construct = (env: unknown, opts: unknown): Executor =>
  new Executor(spyCtx().ctx, env as Record<string, unknown>, opts as ExecutorOptions);
// The two answers a test must narrow before it reads a session or a message.
const admittedSession = (r: { status: string; session?: ExecutorSession }): ExecutorSession => {
  assert.equal(r.status, "admitted");
  assert.ok(r.session);
  return r.session;
};
const refusal = (r: { status: string; message?: string }): string => {
  assert.equal(r.status, "unavailable");
  return String(r.message);
};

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
const frameOf = (n: number) => new Uint8Array([n]);
const tokenOf = (n: number) => `t${n}`;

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
  const spy = spyCtx();
  const executor = new Executor(spy.ctx, { LOADER: fake.loader }, {
    build: "b1",
    slot: "acme:0",
    code: (kind: string) => CODE[kind],
    ...extra,
  } as ExecutorOptions);
  const admit = async (): Promise<ExecutorSession> => admittedSession(await executor.tryAdmit());
  return { executor, fake, spy, admit };
}

const bridge = (): FrontBridge & { calls: unknown[][]; logs: unknown[]; polls: unknown[] } => ({
  calls: [] as unknown[][],
  logs: [] as unknown[],
  polls: [] as unknown[],
  call(...a: unknown[]) {
    this.calls.push(a);
    return "ok";
  },
  log(l: unknown) {
    this.logs.push(l);
  },
  poll(seq: unknown) {
    this.polls.push(seq);
    return { seq, stop: false };
  },
});
// The token defaults to one per frame number; a test that needs none, or a bad one, overrides it through opts.
const run = (
  s: ExecutorSession,
  n: number,
  extra: { cpuMs?: unknown; kind?: string; opts?: Record<string, unknown> } = {},
) =>
  s.run(frameOf(n), bridge(), "cpuMs" in extra ? extra.cpuMs : 1000, extra.kind ?? "js", {
    token: tokenOf(n),
    ...extra.opts,
  });
// A refusal must come back at once; a frame that would start or wait fails here instead of hanging the file.
type Answer = { kind?: string; status?: string; code?: string; message?: string };
const prompt = async <T>(p: Promise<T>): Promise<T & Answer> => {
  const pending = Symbol("pending");
  const r = await Promise.race([p, tick().then(() => pending)]);
  assert.notEqual(r, pending, "the call was not answered");
  return r as T & Answer;
};
const finishAll = async (fake: ReturnType<typeof fakeLoader>) => {
  for (let i = 0; i < 40; i++) {
    for (const c of fake.children) c.done.resolve("x");
    await tick();
  }
};
// A retire hook that settles at once; the log shows which ids were retired.
const retireInto = (log: string[]) => (id: string) => {
  log.push(id);
  return Promise.resolve();
};

test("env: any binding other than LOADER is refused at construction", async () => {
  const fake = fakeLoader();
  const opts = { build: "b1", slot: "acme:0", code: () => ({}) };
  for (const extra of ["DB", "SECRET", "EXECUTOR", "BUDGET"]) {
    assert.throws(() => construct({ LOADER: fake.loader, [extra]: {} }, opts), /./, extra);
  }
  // The control: the same call with LOADER alone constructs, so the refusals above are about the extra binding.
  assert.doesNotThrow(() => construct({ LOADER: fake.loader }, opts));
});

test("env: a non-enumerable or symbol-keyed binding is refused too, and an empty env constructs", async () => {
  const fake = fakeLoader();
  const opts = { build: "b1", slot: "acme:0", code: () => ({}) };
  const hidden: Record<string | symbol, unknown> = { LOADER: fake.loader };
  Object.defineProperty(hidden, "HIDDEN", { value: {}, enumerable: false });
  assert.throws(() => construct(hidden, opts), /./, "non-enumerable");
  assert.throws(
    () => construct({ LOADER: fake.loader, [Symbol("s")]: {} }, opts),
    /./,
    "symbol key",
  );
  assert.doesNotThrow(() => construct({}, opts), "an empty env holds no binding to refuse");
});

test("reuse: only L2 and L1 construct, and L1 needs a retire function", async () => {
  const fake = fakeLoader();
  const base = { build: "b1", slot: "acme:0", code: () => ({}) };
  const env = { LOADER: fake.loader };
  const retire = () => Promise.resolve();
  assert.doesNotThrow(() => construct(env, base), "reuse defaults to L2");
  assert.doesNotThrow(() => construct(env, { ...base, reuse: "L2" }));
  assert.doesNotThrow(() => construct(env, { ...base, reuse: "L1", retire }));
  for (const reuse of ["L3", "l1", "", 0, "L1 "]) {
    assert.throws(() => construct(env, { ...base, reuse, retire }), /./, `reuse ${String(reuse)}`);
  }
  // Without retire, L1 would quietly behave as L2 and a verb's state would persist across callers.
  assert.throws(() => construct(env, { ...base, reuse: "L1" }), /./, "L1 without retire");
  assert.throws(
    () => construct(env, { ...base, reuse: "L1", retire: "yes" }),
    /./,
    "retire not a function",
  );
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
  const a = executor.admit().then((r) => {
    order.push("a");
    return r;
  });
  const b = executor.admit().then((r) => {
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
  assert.match(String(r.message), /nothing ran/);
  await s1.release();
  // If the abandoned waiter still held its place, the slot would be gone.
  assert.equal((await executor.tryAdmit()).status, "admitted");
});

test("admission: an admit whose signal is already aborted never takes the slot", async () => {
  const { executor } = await make();
  const r = await executor.admit({ signal: AbortSignal.abort() });
  assert.equal(r.status, "unavailable");
  assert.match(String(r.message), /nothing ran/);
  // A session opened for the aborted call would hold the slot and answer busy here.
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
  await s.cancel(tokenOf(1)); // the front timed out and settled; the child is still burning its overrun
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

// Mutant: cancel frees the token. The front's cancel does not end the child, so a frame reusing the token is still a duplicate.
test("tokens: a front cancel of a running frame does not free its token until the child ends", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const a = run(s, 1);
  await tick();
  await s.cancel(tokenOf(1));
  const again = await prompt(run(s, 2, { opts: { token: tokenOf(1) } }));
  assert.equal(again.kind, "error");
  assert.equal(again.code, "unavailable");
  assert.equal(
    fake.children.some((c) => c.frame[0] === 2),
    false,
    "the duplicate started while the first child still ran",
  );
  fake.byFrame(1).done.resolve("late");
  await a;
  const b = run(s, 3, { opts: { token: tokenOf(1) } });
  await tick();
  assert.ok(
    fake.children.some((c) => c.frame[0] === 3),
    "the token stayed taken after the child ended",
  );
  fake.byFrame(3).done.resolve("x");
  await b;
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
  assert.match(String(over.message), /nothing ran/);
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
  const fill = Array.from({ length: 15 }, (_, i) => run(s, 100 + i)); // the queue is now at its cap of 16
  await tick();
  await s.cancel(tokenOf(50));
  const r = await prompt(waiting);
  assert.equal(r.kind, "error");
  assert.equal(r.code, "unavailable");
  fake.byFrame(1).done.resolve("x"); // an id frees; the cancelled frame must not take it
  await tick();
  assert.equal(
    fake.children.some((c) => c.frame[0] === 50),
    false,
    "a cancelled queued frame never starts",
  );
  // The cancelled frame's place is free: a new frame waits instead of being refused.
  let answered = false;
  const next = run(s, 200).then((r) => {
    answered = true;
    return r;
  });
  await tick();
  assert.equal(answered, false, "the freed queue place took the new frame");
  await finishAll(fake);
  await Promise.all([...inflight, ...fill, next]);
});

test("queue: cancel takes the front's token; an unknown token or a frame object cancels nothing", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const waiting = run(s, 50);
  await tick();
  await s.cancel("no-such-token");
  await s.cancel(frameOf(50)); // an object never names a frame; it would not survive RPC
  await s.cancel(tokenOf(3)); // a running frame is untouched too
  fake.byFrame(1).done.resolve("x");
  await tick();
  assert.equal(fake.byFrame(50).id, "js:b1:acme:0:0", "the queued frame still started");
  await finishAll(fake);
  await Promise.all([...inflight, waiting]);
});

test("tokens: a missing or non-string token starts nothing, and a live duplicate is refused without disturbing the first", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  for (const token of [undefined, null, 7, {}]) {
    const r = await prompt(run(s, 1, { opts: { token } }));
    assert.equal(r.kind, "error", String(token));
    assert.equal(r.code, "unavailable", String(token));
    assert.match(String(r.message), /nothing ran/, String(token));
  }
  assert.deepEqual(fake.gets, [], "a refused frame never reached the loader");
  const first = run(s, 1, { opts: { token: "dup" } });
  await tick();
  const second = await prompt(run(s, 2, { opts: { token: "dup" } }));
  assert.equal(second.kind, "error");
  assert.equal(second.code, "unavailable");
  assert.equal(
    fake.children.some((c) => c.frame[0] === 2),
    false,
    "the duplicate never started",
  );
  fake.byFrame(1).done.resolve("first");
  assert.deepEqual(await first, { kind: "result", value: "first" });
});

test("tokens: a duplicate of a queued frame's token is refused as well", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const queued = run(s, 50, { opts: { token: "q" } });
  await tick();
  const dup = await prompt(run(s, 51, { opts: { token: "q" } }));
  assert.equal(dup.code, "unavailable");
  await s.cancel("q"); // names the first, queued frame only
  const answer = await queued;
  assert.equal(answer.kind === "error" && answer.code, "unavailable");
  await finishAll(fake);
  await Promise.all(inflight);
  assert.equal(
    fake.children.some((c) => c.frame[0] === 50 || c.frame[0] === 51),
    false,
  );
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
  // Fractions are refused: how the platform treats a limit that truncates to 0 is unmeasured.
  const bad = [
    undefined,
    null,
    0,
    -1,
    0.5,
    0.0001,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "100",
  ];
  for (const cpuMs of [...bad, Number.MAX_SAFE_INTEGER + 1]) {
    const r = await prompt(run(s, 1, { cpuMs }));
    assert.equal(r.kind, "error", String(cpuMs));
    assert.equal(r.code, "unavailable", String(cpuMs));
  }
  assert.deepEqual(fake.entrypoints, []);
  assert.deepEqual(fake.children, []);
  // The control: the smallest allowed value starts a child, so the refusals above are about the value.
  const ok = run(s, 2, { cpuMs: 1 });
  await tick();
  assert.equal(fake.byFrame(2).cpuMs, 1);
  fake.byFrame(2).done.resolve("x");
  await ok;
});

test("errors: a throw before the child runs, from get, getEntrypoint or the run call, is unavailable with nothing run", async () => {
  for (const point of ["failGet", "failEntrypoint", "syncThrowOnRun"] as const) {
    const fake = fakeLoader();
    fake[point] = new Error("SECRET-loader-text");
    const { admit } = await make({}, fake);
    const s = await admit();
    const r = await run(s, 1);
    assert.equal(r.kind, "error", point);
    assert.equal(r.code, "unavailable", point);
    assert.match(String(r.message), /nothing ran/, point);
    assert.doesNotMatch(
      JSON.stringify(r),
      /SECRET-loader-text/,
      `${point}: the error text stays out of the message`,
    );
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

test("errors: a rejection after the call was sent is host-error, never claims nothing ran, and hides the child's text", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  for (const [n, reason] of [
    [1, new Error("SECRET-child-text")],
    [2, "SECRET-child-text"],
    [3, { message: "SECRET-child-text" }],
  ] as const) {
    const rejected = run(s, n);
    await tick();
    fake.byFrame(n).done.reject(reason);
    const r = await rejected;
    assert.equal(r.kind, "error");
    assert.equal(r.code, "host-error");
    assert.doesNotMatch(r.message, /nothing ran/);
    assert.doesNotMatch(
      JSON.stringify(r),
      /SECRET-child-text/,
      "the child's error text stays out of the message",
    );
  }
});

test("results: the child's value comes back as the result, and run opts reach the child without the token", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const opts = { heapBytes: 1234, maxTicks: 99 };
  const p = run(s, 7, { opts });
  await tick();
  const c = fake.byFrame(7);
  // The token is the executor's: the child sees the rest and the checked kind, never the token.
  assert.deepEqual(c.opts, { heapBytes: 1234, maxTicks: 99, kind: "js" });
  c.done.resolve({ outcome: "ok" });
  assert.deepEqual(await p, { kind: "result", value: { outcome: "ok" } });
});

test("results: the child is told the kind the executor checked, whatever kind the caller's opts name", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const wr = run(s, 8, { kind: "wr", opts: { kind: "js" } });
  const js = run(s, 9, { kind: "js", opts: { kind: "wr" } });
  await tick();
  assert.equal((fake.byFrame(8).opts as { kind: string }).kind, "wr");
  assert.equal((fake.byFrame(9).opts as { kind: string }).kind, "js");
  await finishAll(fake);
  await Promise.all([wr, js]);
});

test("forwarder: call, log and poll reach the front's bridge while the child runs and are revoked once it ends", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const b = bridge();
  const p = s.run(frameOf(1), b, 1000, "js", { token: tokenOf(1) });
  await tick();
  const { fwd, done } = fake.byFrame(1);
  assert.equal(await fwd.call("iface", "fn", [1]), "ok");
  fwd.log("line one");
  // Without poll the child's verbs would stop at the first tick budget (ADR 0026 section 5).
  assert.deepEqual(await fwd.poll(4), { seq: 4, stop: false });
  assert.deepEqual(b.calls, [["iface", "fn", [1]]]);
  assert.deepEqual(b.logs, ["line one"]);
  assert.deepEqual(b.polls, [4]);
  done.resolve("x");
  await p;
  // A stale child holding fwd must not reach the front's bridge after its end.
  await assert.rejects(async () => fwd.call("iface", "fn", [2]));
  await assert.rejects(async () => fwd.poll(5));
  try {
    fwd.log("late line");
  } catch {
    // Throwing is as good as dropping; the bridge must not see the line either way.
  }
  assert.equal(b.calls.length, 1, "no call reached the bridge after the child's end");
  assert.deepEqual(b.logs, ["line one"], "no log line reached the bridge after the child's end");
  assert.deepEqual(b.polls, [4], "no poll reached the bridge after the child's end");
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
  const { fake, admit } = await make({ reuse: "L1", retire: retireInto(retired) });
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

test("reuse: L1 keeps a frame queued behind a retiring id off that id until retire settles", async () => {
  const retireP = new Map<string, Deferred<void>>();
  const retire = (id: string) => {
    const d = deferred<void>();
    retireP.set(id, d);
    return d.promise;
  };
  const { fake, admit } = await make({ reuse: "L1", retire });
  const s = await admit();
  const runs = Array.from({ length: 11 }, (_, i) => run(s, i + 1)); // frame 11 waits: all ten ids are leased
  await tick();
  assert.equal(fake.children.length, 10);
  fake.byFrame(1).done.resolve("x");
  await tick();
  assert.ok(retireP.has("js:b1:acme:0:0"), "the ended child's isolate was retired");
  assert.equal(
    fake.children.some((c) => c.frame[0] === 11),
    false,
    "the old isolate may still be running its abort, so its id is not leased yet",
  );
  retireP.get("js:b1:acme:0:0")?.resolve();
  await tick();
  assert.equal(fake.byFrame(11).id, "js:b1:acme:0:0", "the id is leased again once retire settled");
  for (let i = 0; i < 40; i++) {
    for (const c of fake.children) c.done.resolve("x");
    for (const d of retireP.values()) d.resolve();
    await tick();
  }
  await Promise.all(runs);
});

test("reuse: L1 gives a frame that arrives while id 0 retires the next free id", async () => {
  const pending: Deferred<void>[] = [];
  const retire = () => {
    const d = deferred<void>();
    pending.push(d);
    return d.promise;
  };
  const { fake, admit } = await make({ reuse: "L1", retire });
  const s = await admit();
  const p1 = run(s, 1);
  await tick();
  fake.byFrame(1).done.resolve("x");
  await tick();
  const p2 = run(s, 2);
  await tick();
  assert.equal(fake.byFrame(2).id, "js:b1:acme:0:1");
  for (const d of pending) d.resolve();
  fake.byFrame(2).done.resolve("x");
  await Promise.all([p1, p2]);
});

test("reuse: the abort's own rejection counts as the isolate's end, so the id is leased again", async () => {
  const retire = () => Promise.reject(new Error("abortIsolate() was called."));
  const { fake, admit } = await make({ reuse: "L1", retire });
  const s = await admit();
  for (const n of [1, 2]) {
    const p = run(s, n);
    await tick();
    fake.byFrame(n).done.resolve("x");
    await p;
    await tick();
  }
  assert.deepEqual(
    fake.children.map((c) => c.id),
    ["js:b1:acme:0:0", "js:b1:acme:0:0"],
  );
});

test("reuse: a retire that throws or rejects otherwise quarantines the id; it is never leased again and the next free k is used", async () => {
  const failures: [string, (id: string) => Promise<void>][] = [
    [
      "throws",
      (id) => {
        if (id.endsWith(":0")) throw new Error("retire exploded");
        return Promise.resolve();
      },
    ],
    [
      "rejects",
      (id) => (id.endsWith(":0") ? Promise.reject(new Error("not the abort")) : Promise.resolve()),
    ],
  ];
  for (const [how, retire] of failures) {
    const { fake, admit } = await make({ reuse: "L1", retire });
    const s = await admit();
    for (const n of [1, 2, 3]) {
      const p = run(s, n);
      await tick();
      fake.byFrame(n).done.resolve("x");
      await p;
      await tick();
    }
    // An isolate that may still hold the last caller's state must not serve the next caller.
    assert.deepEqual(
      fake.children.map((c) => c.id),
      ["js:b1:acme:0:0", "js:b1:acme:0:1", "js:b1:acme:0:1"],
      how,
    );
  }
});

test("admission: waiting is capped at sixteen in total across frames and trees; beyond it nothing ran", async () => {
  const { executor, fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const frames = Array.from({ length: 8 }, (_, i) => run(s, 100 + i)); // eight frames wait for an id
  const aborts = Array.from({ length: 8 }, () => new AbortController());
  const trees = aborts.map((a) => executor.admit({ signal: a.signal })); // eight trees wait in admit
  await tick();
  const treeOver = await prompt(executor.admit());
  assert.equal(treeOver.status, "unavailable");
  assert.match(String(treeOver.message), /nothing ran/);
  const loads = fake.gets.length;
  const frameOver = await prompt(run(s, 200));
  assert.equal(frameOver.code, "unavailable");
  assert.match(String(frameOver.message), /nothing ran/);
  assert.equal(fake.gets.length, loads, "the refused frame never reached the loader");
  // The cap counts live waiters: an abandoned admit gives its place back.
  const first = trees[0];
  assert.ok(first);
  aborts[0]?.abort();
  refusal(await first);
  let answered = false;
  const again = run(s, 201).then((r) => {
    answered = true;
    return r;
  });
  await tick();
  assert.equal(answered, false, "the freed place took the frame");
  for (const a of aborts) a.abort();
  await finishAll(fake);
  await Promise.all([...inflight, ...frames, again]);
});

test("admission: sixteen waiting trees fill the cap, and a frame that would wait is refused", async () => {
  const { executor, fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const aborts = Array.from({ length: 16 }, () => new AbortController());
  for (const a of aborts) void executor.admit({ signal: a.signal });
  await tick();
  const over = await prompt(run(s, 11));
  assert.equal(over.code, "unavailable");
  assert.match(String(over.message), /nothing ran/);
  assert.equal(
    fake.children.some((c) => c.frame[0] === 11),
    false,
  );
  for (const a of aborts) a.abort();
  await finishAll(fake);
  await Promise.all(inflight);
});

test("release: queued frames answer unavailable and never start, even after ids free", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const queued = run(s, 11);
  await tick();
  await s.release();
  const r = await prompt(queued);
  assert.equal(r.kind, "error");
  assert.equal(r.code, "unavailable");
  assert.match(String(r.message), /nothing ran/);
  await finishAll(fake);
  await Promise.all(inflight);
  assert.equal(fake.children.length, 10, "the released frame never reached a child");
  assert.equal(
    fake.children.some((c) => c.frame[0] === 11),
    false,
  );
});

test("internals: the executor exposes no slot-free, loader or options member", async () => {
  const { executor } = await make();
  const names = new Set<string>();
  for (let o: object | null = executor; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Reflect.ownKeys(o)) names.add(String(k));
  }
  const exposed = [...names].filter((k) => /^_/.test(k) || /slotFree|loader|options/i.test(k));
  assert.deepEqual(
    exposed,
    [],
    "a member that frees the slot or hands out LOADER is reachable from the object",
  );
});

test("internals: a session cannot be built outside admit, so a forged one cannot free the real tree's slot", async () => {
  const { executor, admit } = await make();
  const held = await admit();
  // The export must exist, so a rename fails here instead of skipping the check.
  assert.equal(typeof ExecutorSession, "function");
  // A host that works, so only the mint check can refuse: with a missing check the constructor would succeed.
  const freed: unknown[] = [];
  const host = {
    loader: () => ({}),
    options: {},
    quarantine: { js: new Set(), wr: new Set(), cc: new Set() },
    waiting: () => 0,
    bindQueued: () => {},
    free: (s: unknown) => freed.push(s),
  };
  const Forged = ExecutorSession as any;
  for (const mint of [Symbol("session"), "session", undefined, executor]) {
    assert.throws(() => new Forged(mint, host), /./, String(typeof mint));
  }
  assert.deepEqual(freed, [], "no forged session reached the host");
  assert.deepEqual(
    await executor.tryAdmit(),
    { status: "busy" },
    "two trees never run in one slot",
  );
  held.release();
  assert.equal((await executor.tryAdmit()).status, "admitted");
});

test("no storage, alarm, waitUntil or timers: a full scenario touches none of them", async () => {
  const timers = [mock.method(globalThis, "setTimeout"), mock.method(globalThis, "setInterval")];
  try {
    const { executor, fake, spy, admit } = await make();
    const s = await admit();
    const runs = Array.from({ length: 12 }, (_, i) => run(s, i + 1)); // two frames queue
    await tick();
    await s.cancel(tokenOf(12));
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

// Retire hooks whose settling the test controls; each call adds one entry.
function controlledRetire() {
  const pending: Deferred<void>[] = [];
  const ids: string[] = [];
  const retire = (id: string) => {
    ids.push(id);
    const d = deferred<void>();
    pending.push(d);
    return d.promise;
  };
  return { pending, ids, retire };
}
const endFrame = async (fake: ReturnType<typeof fakeLoader>, p: Promise<unknown>, n: number) => {
  fake.byFrame(n).done.resolve("x");
  await p;
  await tick();
};

test("reuse: under L1 the slot stays busy while a retire is pending, and the next tree skips an id whose retire failed", async () => {
  const { pending, retire } = controlledRetire();
  const { executor, fake, admit } = await make({ reuse: "L1", retire });
  const a = await admit();
  const p1 = run(a, 1);
  await tick();
  fake.byFrame(1).done.resolve("x");
  await p1;
  await tick();
  assert.equal(pending.length, 1, "the ended child's isolate was retired");
  a.release();
  // The old isolate may still be aborting, so a second tree must not start beside it.
  assert.deepEqual(await executor.tryAdmit(), { status: "busy" });
  pending[0]?.reject(new Error("not the abort"));
  await tick();
  const b = await admit();
  const p2 = run(b, 2);
  await tick();
  assert.equal(
    fake.byFrame(2).id,
    "js:b1:acme:0:1",
    "the quarantined id outlives the tree that quarantined it",
  );
  await endFrame(fake, p2, 2);
});

test("reuse: under L1 a child that rejects is retired too, with its id and stub, and its id waits for the retire", async () => {
  const { pending, ids, retire } = controlledRetire();
  const stubs: unknown[] = [];
  const retired: unknown[] = [];
  const fake = fakeLoader();
  const get = fake.loader.get;
  // Records each stub the loader hands out, so the retire call can be compared with the real one.
  fake.loader.get = (id, code) => {
    const stub = get(id, code);
    stubs.push(stub);
    return stub;
  };
  const { admit } = await make(
    {
      reuse: "L1",
      retire: (id: string, stub: unknown) => {
        retired.push(stub);
        return retire(id);
      },
    },
    fake,
  );
  const s = await admit();
  const p1 = run(s, 1);
  await tick();
  fake.byFrame(1).done.reject(new Error("boom"));
  const r1 = await p1;
  assert.equal(r1.kind === "error" && r1.code, "host-error");
  await tick();
  assert.equal(stubs.length, 1, "the fake loader's get was intercepted");
  assert.deepEqual(ids, ["js:b1:acme:0:0"], "a rejection ends the isolate, so it is retired");
  assert.equal(retired[0], stubs[0], "retire receives the stub of the isolate that ended");
  const p2 = run(s, 2);
  await tick();
  assert.equal(
    fake.byFrame(2).id,
    "js:b1:acme:0:1",
    "id 0 is not leased while its retire is pending",
  );
  pending[0]?.resolve();
  await tick();
  const p3 = run(s, 3);
  await tick();
  assert.equal(fake.byFrame(3).id, "js:b1:acme:0:0", "id 0 is leased again once retire settled");
  fake.byFrame(2).done.resolve("x");
  fake.byFrame(3).done.resolve("x");
  await Promise.all([p2, p3]);
});

test("reuse: a retire that returns a non-thenable quarantines the id", async () => {
  // An async hook that forgets to await the abort still returns a promise; only a plain return is detectable.
  for (const value of [undefined, null, true, {}]) {
    const { fake, admit } = await make({ reuse: "L1", retire: () => value });
    const s = await admit();
    for (const n of [1, 2]) {
      const p = run(s, n);
      await tick();
      await endFrame(fake, p, n);
    }
    assert.deepEqual(
      fake.children.map((c) => c.id),
      ["js:b1:acme:0:0", "js:b1:acme:0:1"],
      String(value),
    );
  }
});

test("quarantine cap: after ten quarantines the executor starts nothing, in this tree or a new one", async () => {
  const retire = () => Promise.reject(new Error("not the abort"));
  const { executor, fake, admit } = await make({ reuse: "L1", retire });
  const s = await admit();
  // Nine quarantines still leave the instance usable: the control for the refusal below.
  for (let n = 1; n <= 9; n++) {
    const p = run(s, n);
    await tick();
    await endFrame(fake, p, n);
  }
  const tenth = run(s, 10);
  await tick();
  assert.equal(fake.byFrame(10).id, "js:b1:acme:0:9");
  await endFrame(fake, tenth, 10);
  assert.equal(fake.children.length, 10);
  const loads = fake.gets.length;
  const refused = await prompt(run(s, 11));
  assert.equal(refused.kind, "error");
  assert.equal(refused.code, "unavailable");
  assert.match(String(refused.message), /nothing ran/);
  // A new tree on the same executor is refused as well: the quarantine belongs to the instance.
  s.release();
  const next = admittedSession(await executor.tryAdmit());
  const again = await prompt(run(next, 12));
  assert.equal(again.code, "unavailable");
  assert.match(String(again.message), /nothing ran/);
  next.release();
  assert.equal(fake.gets.length, loads, "no loader call after the cap");
  assert.equal(fake.children.length, 10, "no child after the cap");
});

test("reuse: under L1 a failed retire quarantines its id before a frame queued behind ten in flight is leased", async () => {
  const { pending, ids, retire } = controlledRetire();
  const { fake, admit } = await make({ reuse: "L1", retire });
  const s = await admit();
  const runs = Array.from({ length: 11 }, (_, i) => run(s, i + 1)); // the eleventh waits: all ten ids are leased
  await tick();
  assert.equal(fake.children.length, 10);
  fake.byFrame(1).done.resolve("x");
  await tick();
  assert.deepEqual(ids, ["js:b1:acme:0:0"], "the ended child was retired");
  // The id is only freed once the failure is known, and it must be marked bad first, or the queued frame takes it.
  pending[0]?.reject(new Error("not the abort"));
  await tick();
  assert.equal(
    fake.byFrame(11).id,
    "js:b1:acme:0:10",
    "the queued frame skips the id whose retire failed",
  );
  for (let i = 0; i < 40; i++) {
    for (const c of fake.children) c.done.resolve("x");
    for (const d of pending) d.resolve();
    await tick();
  }
  await Promise.all(runs);
});

test("quarantine cap: ten quarantines spread across js, wr and cc stop every kind", async () => {
  const retire = () => Promise.reject(new Error("not the abort"));
  const { fake, admit } = await make({ reuse: "L1", retire });
  const s = await admit();
  const kinds = ["js", "js", "js", "js", "wr", "wr", "wr", "cc", "cc", "cc"];
  for (const [i, kind] of kinds.entries()) {
    const p = run(s, i + 1, { kind });
    await tick();
    // The ninth is the control: nine across kinds is still below the cap, so the tenth starts too.
    assert.equal(fake.children.length, i + 1, `frame ${i + 1} started`);
    await endFrame(fake, p, i + 1);
  }
  const loads = fake.gets.length;
  for (const kind of ["js", "wr", "cc"]) {
    const refused = await prompt(run(s, 100, { kind }));
    assert.equal(refused.code, "unavailable", kind);
    assert.match(String(refused.message), /nothing ran/, kind);
  }
  assert.equal(fake.gets.length, loads, "no loader call after the cap");
});

test("quarantine cap: frames queued when the cap is reached answer nothing ran, and the slot still frees", async () => {
  const retire = () => Promise.reject(new Error("not the abort"));
  const { executor, fake, admit } = await make({ reuse: "L1", retire });
  const s = await admit();
  for (let n = 1; n <= 9; n++) {
    const p = run(s, n);
    await tick();
    await endFrame(fake, p, n);
  }
  // Ten in flight fill every id; six more wait. None of the six is refused yet: the cap is not reached.
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, 20 + i));
  const queued = Array.from({ length: 6 }, (_, i) => run(s, 30 + i));
  await tick();
  assert.equal(fake.children.length, 19);
  const loads = fake.gets.length;
  // This retire fails and is the tenth quarantine; the queue must not start on the ids it frees.
  fake.byFrame(20).done.resolve("x");
  await tick();
  for (const q of queued) {
    const r = await prompt(q);
    assert.equal(r.code, "unavailable");
    assert.match(String(r.message), /nothing ran/);
  }
  assert.equal(fake.gets.length, loads, "no loader call once the cap was reached");
  assert.equal(fake.children.length, 19, "no queued frame started");
  for (let i = 1; i < 10; i++) fake.byFrame(20 + i).done.resolve("x");
  await Promise.all(inflight);
  s.release();
  await tick();
  assert.equal((await executor.tryAdmit()).status, "admitted", "the slot is free after release");
});

test("tokens: a token is free again after its queued frame was cancelled", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const inflight = Array.from({ length: 10 }, (_, i) => run(s, i + 1));
  const first = run(s, 50, { opts: { token: "reuse" } });
  await tick();
  s.cancel("reuse");
  assert.equal((await prompt(first)).code, "unavailable");
  const again = run(s, 51, { opts: { token: "reuse" } });
  await tick();
  fake.byFrame(1).done.resolve("x");
  await tick();
  assert.equal(
    fake.byFrame(51).id,
    "js:b1:acme:0:0",
    "the reused token's frame was queued and started",
  );
  await finishAll(fake);
  await Promise.all([...inflight, again]);
});

test("tokens: a token is free again once its frame has ended, on a result and on a rejection", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  for (const [n, end] of [
    [1, (c: ChildCall) => c.done.resolve("x")],
    [2, (c: ChildCall) => c.done.reject(new Error("boom"))],
  ] as const) {
    const p = run(s, n, { opts: { token: "same" } });
    await tick();
    end(fake.byFrame(n));
    await p;
  }
  const third = run(s, 3, { opts: { token: "same" } });
  await tick();
  assert.equal(fake.byFrame(3).frame[0], 3, "the third frame with the same token started");
  fake.byFrame(3).done.resolve("x");
  assert.equal((await third).kind, "result");
});

// W5b (ADR 0026 section 2, #364): the forwarder hands back the front's own log promise, so a child that waits for its
// lines waits for the front. Without it the child's end can overtake a line the front has not yet taken.
test("forwarder: log returns the bridge's promise, so a line sent just before the child returns reaches a front that acks late", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const ack = deferred<void>();
  const b = bridge() as any;
  b.log = function (l: unknown) {
    this.logs.push(l);
    return ack.promise;
  };
  const p = s.run(frameOf(1), b, 1000, "js", { token: tokenOf(1) });
  await tick();
  const { fwd, done } = fake.byFrame(1);
  const sent = fwd.log("last line");
  assert.equal(typeof sent?.then, "function", "fwd.log returned no promise to wait on");
  assert.deepEqual(b.logs, ["last line"], "the line did not reach the bridge");
  let acked = false;
  // The child's shape: wait for the log's ack, then return.
  void Promise.resolve(sent).then(() => {
    acked = true;
    done.resolve("x");
  });
  await tick();
  assert.equal(acked, false, "the log promise settled before the front acked");
  ack.resolve();
  const r = await p;
  assert.equal(acked, true);
  assert.deepEqual(r, { kind: "result", value: "x" });
  assert.deepEqual(b.logs, ["last line"]);
});

test("forwarder: a log after the child's end does not reach the bridge and returns no live promise of it", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const b = bridge() as any;
  b.log = function (l: unknown) {
    this.logs.push(l);
    return Promise.resolve();
  };
  const p = s.run(frameOf(1), b, 1000, "js", { token: tokenOf(1) });
  await tick();
  const { fwd, done } = fake.byFrame(1);
  done.resolve("x");
  await p;
  try {
    await fwd.log("late");
  } catch {
    // Throwing is as good as dropping.
  }
  assert.deepEqual(b.logs, [], "a log after the end reached the bridge");
});

test("cancel: a running frame's forwarder refuses at once, its id stays leased, and another frame's forwarder is untouched", async () => {
  const { fake, admit } = await make();
  const s = await admit();
  const b1 = bridge();
  const b2 = bridge();
  const p1 = s.run(frameOf(1), b1, 1000, "js", { token: tokenOf(1) });
  const p2 = s.run(frameOf(2), b2, 1000, "js", { token: tokenOf(2) });
  await tick();
  const one = fake.byFrame(1);
  const two = fake.byFrame(2);
  // Control: both forwarders work before the cancel, so the refusals below are about it.
  assert.equal(await one.fwd.call("iface", "fn", [1]), "ok");
  assert.equal(await two.fwd.call("iface", "fn", [1]), "ok");
  s.cancel("no-such-token");
  s.cancel(7 as never);
  assert.equal(
    await one.fwd.call("iface", "fn", [2]),
    "ok",
    "a cancel of another token revoked a forwarder",
  );
  s.cancel(tokenOf(1));
  await assert.rejects(async () => one.fwd.call("iface", "fn", [3]), "call after cancel");
  await assert.rejects(async () => one.fwd.poll(9), "poll after cancel");
  try {
    await one.fwd.log("after cancel");
  } catch {
    // Throwing is as good as dropping; the bridge must not see the line either way.
  }
  assert.equal(b1.calls.length, 2, "a call reached the front after the cancel");
  assert.deepEqual(b1.polls, [], "a poll reached the front after the cancel");
  assert.deepEqual(b1.logs, [], "a log line reached the front after the cancel");
  assert.equal(
    await two.fwd.call("iface", "fn", [4]),
    "ok",
    "the cancel revoked another frame's forwarder",
  );
  // The id frees only at the child's observed end: a third frame does not get frame 1's id.
  const p3 = s.run(frameOf(3), bridge(), 1000, "js", { token: tokenOf(3) });
  await tick();
  assert.notEqual(
    fake.byFrame(3).id,
    one.id,
    "the cancelled frame's id was leased again before its child ended",
  );
  one.done.resolve("late");
  await p1;
  for (const x of [two, fake.byFrame(3)]) x.done.resolve("x");
  await Promise.all([p2, p3]);
});
