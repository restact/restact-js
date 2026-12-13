// Kill-rate backoff in the executor (ADR 0026 section 10; #317).
//
// Module: packages/runner/src/workerd/executor.ts, over a fake loader and an injected clock.
//
//   new Executor(ctx, env, { ..., now?: () => number })   now defaults to Date.now; tests inject one
//   A child whose run() rejects is a kill. More than 3 kills in 60,000 ms on the executor's clock trip a backoff of 1,000 ms
//   (see workerd-killrate.test.ts for the rule). While backing off the slot:
//     tryAdmit()  -> { status: "backoff" }
//     admit()     -> { status: "unavailable", message }, at once, and a tree already waiting is refused when the slot frees
//     a held session's run() and a frame still queued in it -> unavailable, "nothing ran", no loader.get for it
//   Frames already running are untouched. Not kills: a run that resolves (whatever the value), a throw before the child
//   started, a frame refused for the quarantine cap or a duplicate token, and a failed retire.
// biome-ignore-all lint/suspicious/noExplicitAny: the fake child's forwarder and the fake loader's options are loose on purpose
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  Executor,
  type ExecutorOptions,
  type ExecutorSession,
  type FrontBridge,
} from "../src/workerd/executor.ts";

const realSetTimeout = globalThis.setTimeout;
// A frame that never answers fails its own test instead of stalling the file.
const test = (name: string, fn: () => Promise<void>) =>
  nodeTest(name, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hang = new Promise<never>((_, reject) => {
      timer = realSetTimeout(() => reject(new Error("test never settled")), 3000);
    });
    try {
      await Promise.race([fn(), hang]);
    } finally {
      clearTimeout(timer);
    }
  });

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
const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const SECRET = "child-secret-text-3c9e";

function fakeLoader() {
  const gets: string[] = [];
  const children: { id: string; frame: Uint8Array; done: Deferred }[] = [];
  const f = {
    failGet: undefined as unknown,
    failEntrypoint: undefined as unknown,
    syncThrowOnRun: undefined as unknown,
    gets,
    children,
    loader: {
      get(id: string, _code: unknown) {
        if (f.failGet) throw f.failGet;
        gets.push(id);
        return {
          getEntrypoint(_name: string, _options: any) {
            if (f.failEntrypoint) throw f.failEntrypoint;
            return {
              run(frame: Uint8Array) {
                if (f.syncThrowOnRun) throw f.syncThrowOnRun;
                const done = deferred();
                children.push({ id, frame, done });
                return done.promise;
              },
            };
          },
        };
      },
    },
    /** The child that was started for frame n. */
    byFrame(n: number) {
      const c = children.find((x) => x.frame[0] === n);
      assert.ok(c, `child for frame ${n} was never started`);
      return c;
    },
    started: (n: number) => children.some((x) => x.frame[0] === n),
  };
  return f;
}

async function make(extra: Record<string, unknown> = {}) {
  const fake = fakeLoader();
  const clock = { t: 5_000_000 };
  const executor = new Executor({}, { LOADER: fake.loader }, {
    build: "b1",
    slot: "acme:0",
    code: () => ({}),
    now: () => clock.t,
    ...extra,
  } as ExecutorOptions);
  const admit = async (): Promise<ExecutorSession> => {
    const r = await executor.tryAdmit();
    assert.equal(r.status, "admitted", JSON.stringify(r));
    return (r as { session: ExecutorSession }).session;
  };
  return { executor, fake, clock, admit };
}

const bridge = (): FrontBridge => ({
  call: () => "ok",
  log: () => undefined,
  poll: (seq) => ({ seq, stop: false }),
});
const run = (s: ExecutorSession, n: number, opts: Record<string, unknown> = {}) =>
  s.run(Uint8Array.of(n), bridge(), 1000, "js", { token: `t${n}`, ...opts });
type Answer = { kind?: string; status?: string; code?: string; message?: string };
const prompt = async <T>(p: Promise<T>): Promise<T & Answer> => {
  const pending = Symbol("pending");
  const r = await Promise.race([p, tick().then(() => pending)]);
  assert.notEqual(r, pending, "the call was not answered");
  return r as T & Answer;
};

/** Runs frame n and ends its child with a rejection: a kill. Returns the frame's answer. */
async function kill(fake: ReturnType<typeof fakeLoader>, s: ExecutorSession, n: number) {
  const p = run(s, n);
  await tick();
  fake.byFrame(n).done.reject(new Error(SECRET));
  const r = await prompt(p);
  assert.equal(r.kind, "error", JSON.stringify(r));
  assert.equal(r.code, "host-error", "a rejected child is a host-error");
  return r;
}
/** Releases the session and waits until the slot is free again. */
async function freeSlot(s: ExecutorSession) {
  s.release();
  await tick();
}
/** Four kills 10 s apart, then the session is released. */
async function trip(h: Awaited<ReturnType<typeof make>>, from = 1) {
  const s = await h.admit();
  for (let n = from; n < from + 4; n++) {
    await kill(h.fake, s, n);
    // No step after the last kill, so the clock still reads inside the 1 s backoff.
    if (n < from + 3) h.clock.t += 10_000;
  }
  return s;
}

test("four rejected runs in a minute back the slot off: tryAdmit says backoff", async () => {
  const h = await make();
  const s = await trip(h);
  await freeSlot(s);
  const r = await prompt(h.executor.tryAdmit());
  assert.equal(r.status, "backoff", JSON.stringify(r));
  assert.equal((r as any).session, undefined, "a backing-off slot handed out a session");
});

test("three rejected runs do not back the slot off", async () => {
  const h = await make();
  const s = await h.admit();
  for (let n = 1; n <= 3; n++) await kill(h.fake, s, n);
  await freeSlot(s);
  assert.equal((await prompt(h.executor.tryAdmit())).status, "admitted");
});

test("kills spread over more than a minute do not back the slot off", async () => {
  const h = await make();
  const s = await h.admit();
  for (let n = 1; n <= 8; n++) {
    await kill(h.fake, s, n);
    h.clock.t += 25_000;
  }
  await freeSlot(s);
  assert.equal((await prompt(h.executor.tryAdmit())).status, "admitted");
});

test("admit during a backoff is refused at once as unavailable, with no session", async () => {
  const h = await make();
  await freeSlot(await trip(h));
  const r = await prompt(h.executor.admit());
  assert.equal(r.status, "unavailable", JSON.stringify(r));
  // The front reads this field alone, so a refusal without it is a wire-level failure of the backoff.
  assert.equal((r as any).reason, "backoff", "the refusal does not name the backoff");
  assert.equal((r as any).session, undefined);
  assert.ok(!String(r.message).includes(SECRET), "the child's text reached the refusal");
});

test("a held session's next run is refused with nothing run, and the loader is not asked", async () => {
  const h = await make();
  const s = await trip(h);
  const gets = h.fake.gets.length;
  const r = await prompt(run(s, 9));
  assert.equal(r.kind, "error", JSON.stringify(r));
  assert.equal(r.code, "unavailable");
  assert.match(String(r.message), /nothing ran/);
  assert.ok(!String(r.message).includes("acme"), "the refusal names the slot");
  assert.ok(!String(r.message).includes(SECRET));
  assert.equal(h.fake.gets.length, gets, "a refused frame reached loader.get");
  assert.equal(h.fake.started(9), false);
  // The token of a refused frame is free again, so it was not held against the session.
  await freeSlot(s);
});

test("frames queued when the slot trips are refused as they would start, nothing run", async () => {
  const h = await make();
  const s = await h.admit();
  // 10 frames run (the platform's ceiling) and 6 wait behind them.
  const answers = new Map<number, Promise<any>>();
  for (let n = 1; n <= 16; n++) answers.set(n, run(s, n));
  await tick();
  assert.equal(h.fake.children.length, 10);
  // Each rejection frees an id and starts one queued frame, until the 4th rejection trips the slot.
  for (let n = 1; n <= 4; n++) {
    h.fake.byFrame(n).done.reject(new Error(SECRET));
    await tick();
  }
  const started = h.fake.children.map((c) => c.frame[0]);
  for (const n of [14, 15, 16]) {
    assert.ok(!started.includes(n), `frame ${n} started during the backoff`);
    const r = await prompt(answers.get(n) as Promise<any>);
    assert.equal(r.code, "unavailable", `frame ${n}: ${JSON.stringify(r)}`);
    assert.match(String(r.message), /nothing ran/);
  }
  // The frames running when the slot tripped finish normally.
  for (const n of [5, 6, 7, 8, 9, 10, 11, 12, 13]) h.fake.byFrame(n).done.resolve("v" + n);
  for (const n of [5, 6, 7, 8, 9, 10, 11, 12, 13]) {
    const r = await prompt(answers.get(n) as Promise<any>);
    assert.deepEqual(r, { kind: "result", value: "v" + n }, `frame ${n} did not finish normally`);
  }
  await freeSlot(s);
});

test("a tree waiting in admit is refused when the holder releases during the backoff", async () => {
  const h = await make();
  const s = await h.admit();
  const waiter = h.executor.admit();
  for (let n = 1; n <= 4; n++) await kill(h.fake, s, n);
  s.release();
  const r = await prompt(waiter);
  assert.equal(r.status, "unavailable", JSON.stringify(r));
  assert.equal((r as any).reason, "backoff", "the waiter's refusal does not name the backoff");
  assert.equal((r as any).session, undefined, "the waiter was admitted into a backing-off slot");
  // The slot is not left held for the refused waiter: once the backoff ends it admits again.
  h.clock.t += 1000;
  assert.equal((await prompt(h.executor.tryAdmit())).status, "admitted");
});

test("the backoff ends after 1,000 ms and the slot admits and runs again", async () => {
  const h = await make();
  const s = await h.admit();
  for (let n = 1; n <= 4; n++) await kill(h.fake, s, n);
  await freeSlot(s);
  h.clock.t += 999;
  assert.equal((await prompt(h.executor.tryAdmit())).status, "backoff", "ended early");
  h.clock.t += 1;
  const s2 = await h.admit();
  const p = run(s2, 20);
  await tick();
  h.fake.byFrame(20).done.resolve("ok");
  assert.deepEqual(await prompt(p), { kind: "result", value: "ok" });
  await freeSlot(s2);
});

test("a kill is counted when the child ends, not when the front's request does", async () => {
  // Frames 1 to 3 end by rejection while the session is still held; frame 4 is the late child that trips the slot
  // after the front has released.
  const h = await make();
  const s = await h.admit();
  for (let n = 1; n <= 3; n++) await kill(h.fake, s, n);
  const late = run(s, 4);
  await tick();
  s.release();
  h.fake.byFrame(4).done.reject(new Error(SECRET));
  await prompt(late);
  await tick();
  assert.equal((await prompt(h.executor.tryAdmit())).status, "backoff");
});

test("not kills: a run that resolves with an error-shaped value", async () => {
  const h = await make();
  const s = await h.admit();
  for (let n = 1; n <= 6; n++) {
    const p = run(s, n);
    await tick();
    h.fake.byFrame(n).done.resolve({ kind: "error", code: "host-error", message: SECRET });
    assert.equal((await prompt(p)).kind, "result");
  }
  await freeSlot(s);
  assert.equal((await prompt(h.executor.tryAdmit())).status, "admitted");
});

test("not kills: a throw from loader.get, getEntrypoint or run before the child started", async () => {
  for (const field of ["failGet", "failEntrypoint", "syncThrowOnRun"] as const) {
    const h = await make();
    const s = await h.admit();
    (h.fake as any)[field] = new Error(SECRET);
    for (let n = 1; n <= 6; n++) {
      const r = await prompt(run(s, n));
      assert.equal(r.code, "unavailable", `${field}: ${JSON.stringify(r)}`);
    }
    (h.fake as any)[field] = undefined;
    await freeSlot(s);
    assert.equal((await prompt(h.executor.tryAdmit())).status, "admitted", field);
  }
});

test("not kills: frames refused for a duplicate token", async () => {
  const h = await make();
  const s = await h.admit();
  const first = run(s, 1);
  await tick();
  for (let i = 0; i < 6; i++) {
    const r = await prompt(run(s, 2, { token: "t1" }));
    assert.equal(r.code, "unavailable", JSON.stringify(r));
  }
  h.fake.byFrame(1).done.resolve("ok");
  await prompt(first);
  await freeSlot(s);
  assert.equal((await prompt(h.executor.tryAdmit())).status, "admitted");
});

test("not kills: failed retires that fill the quarantine, then frames refused for the cap", async () => {
  const h = await make({ reuse: "L1", retire: () => Promise.reject(new Error("not the abort")) });
  const s = await h.admit();
  for (let n = 1; n <= 10; n++) {
    const p = run(s, n);
    await tick();
    h.fake.byFrame(n).done.resolve("ok");
    assert.equal((await prompt(p)).kind, "result");
  }
  for (let n = 11; n <= 17; n++) {
    const r = await prompt(run(s, n));
    assert.equal(r.code, "unavailable", `frame ${n}: ${JSON.stringify(r)}`);
  }
  await freeSlot(s);
  assert.equal(
    (await prompt(h.executor.tryAdmit())).status,
    "admitted",
    "the cap's refusals counted as kills",
  );
});

test("under L1 rejected runs count and every id is still retired", async () => {
  const retired: string[] = [];
  const h = await make({
    reuse: "L1",
    retire: (id: string) => {
      retired.push(id);
      return Promise.resolve();
    },
  });
  const s = await h.admit();
  for (let n = 1; n <= 4; n++) await kill(h.fake, s, n);
  assert.equal(retired.length, 4, "a rejected run was not retired");
  assert.deepEqual(
    retired,
    h.fake.gets,
    "retire was not called with the ids the children ran under",
  );
  await freeSlot(s);
  assert.equal((await prompt(h.executor.tryAdmit())).status, "backoff");
  assert.equal(retired.length, 4, "a refusal retired an isolate that never started");
});
