// ADR 0042 slice X3c: the construction wrapper. handlerWith runs on a fake create, a fake clock and a recording print and
// waitUntil, so no handshake, no timer and no workerd is involved. The wrapper holds no timer: the clock decides.
// biome-ignore-all lint/suspicious/noExplicitAny: hostile and malformed inputs are the point of these tests
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutorEvent } from "../src/events.ts";
import { refuseExternal } from "../src/external/refusals.ts";
import { escapeAndCut } from "../src/stubs.ts";
import { pollutedAsync } from "./pollute.ts";
import { flush } from "./scheduler-helpers.ts";

// Copied from the plan's Interfaces so a drifting constant fails here by value.
const UNAVAILABLE_BODY =
  '{"type":"about:blank","title":"Service unavailable","status":503,"restact_code":"unavailable","detail":"the verb runner is unavailable; nothing ran, so the request can be retried"}';
const STEPS_S = [1, 2, 4, 8, 16, 30, 30];

type Mod = { handlerWith(spec: unknown, deps: unknown): any; HANDLER_STEPS_MS: readonly number[] };
// A variable specifier: a literal path would fail typecheck while the module is absent, and the failure names the file.
async function loadHandler(): Promise<Mod> {
  const path = "../src/external/handler.ts";
  try {
    return (await import(path)) as Mod;
  } catch (e) {
    assert.fail(`${path} must exist and load: ${(e as Error).message}`);
  }
}

// A promise whose awaiters the test can hold back one by one: each then() call is a numbered awaiter, and hold(i) keeps
// awaiter i's callback from running after the promise settles. This is how a continuation that runs late, or never, is
// staged without a timer.
type Deferred = { promise: Promise<void>; resolve(): void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

class Gated<T> extends Promise<T> {
  static get [Symbol.species]() {
    return Promise;
  }
  awaiters: { gate?: Deferred }[] = [];
  settle!: { resolve(v: T): void; reject(e: unknown): void };
  hold(i: number): void {
    (this.awaiters[i] as { gate?: Deferred }).gate = deferred();
  }
  release(i: number): void {
    this.awaiters[i]?.gate?.resolve();
  }
  // A thenable on purpose: the test stages when each awaiter's continuation runs.
  // biome-ignore lint/suspicious/noThenProperty: see above
  override then<A = T, B = never>(
    onF?: ((v: T) => A | PromiseLike<A>) | null,
    onR?: ((e: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    const entry: { gate?: Deferred } = {};
    this.awaiters.push(entry);
    const later = <V>(f: () => V): Promise<V> =>
      entry.gate ? entry.gate.promise.then(f) : Promise.resolve().then(f);
    return super.then(
      (v) => later(() => (onF ? onF(v) : (v as unknown as A))),
      (e) =>
        later(() => {
          if (onR) return onR(e);
          throw e;
        }),
    ) as Promise<A | B>;
  }
}
function gated<T>(): Gated<T> {
  let settle!: Gated<T>["settle"];
  const p = new Gated<T>((resolve, reject) => {
    settle = { resolve, reject };
  });
  p.settle = settle;
  // The test settles it; a rejection nobody awaited yet is not a stray one.
  Promise.prototype.then.call(p, undefined, () => {});
  return p;
}

const CONTAINMENT = {
  preset: "bubblewrap",
  presetVersion: "0.11.0",
  reach: "test",
  uncontained: false,
  notContained: [],
};
const fakeDriver = () => ({ containment: CONTAINMENT, invoke: async () => ({ ok: true }) });
const unreachable = () =>
  refuseExternal({
    code: "external-unreachable",
    values: { where: "the binding", message: "Network connection lost." },
  });

async function rig() {
  const mod = await loadHandler();
  const state = {
    t: 0,
    creates: [] as { options: unknown; promise: Gated<any> }[],
    waited: [] as Promise<unknown>[],
    printed: [] as string[],
    events: [] as ExecutorEvent[],
    builds: 0,
    seen: [] as { request: Request; env: unknown; ctx: unknown }[],
  };
  const driverOptions = {
    binding: {},
    waitUntil: () => {},
    tenantKey: "k".repeat(32),
    onEvent: (e: ExecutorEvent) => void state.events.push(e),
  };
  const spec = () => ({
    driver: driverOptions,
    app: (runner: unknown) => {
      state.builds++;
      return {
        fetch: (request: Request, env: unknown, ctx: unknown) => {
          state.seen.push({ request, env, ctx });
          return new Response(`app:${(runner as any).containment.preset}`);
        },
      };
    },
  });
  const deps = {
    create: (options: unknown) => {
      const promise = gated<any>();
      state.creates.push({ options, promise });
      return promise;
    },
    now: () => state.t,
    print: (line: string) => void state.printed.push(line),
  };
  let current: (env: unknown) => unknown = spec;
  const setSpec = (f: () => never) => {
    current = f;
  };
  const handler = mod.handlerWith((e: unknown) => current(e), deps);
  const env = { name: "env" };
  const ctx = { waitUntil: (p: Promise<unknown>) => void state.waited.push(p) };
  const send = (path = "/") =>
    handler.fetch(new Request(`http://front${path}`), env, ctx) as Promise<Response>;
  return { state, handler, send, env, ctx, driverOptions, mod, deps, setSpec };
}

async function unavailable(res: Response, retryAfter: string) {
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Content-Type"), "application/problem+json");
  assert.equal(res.headers.get("Retry-After"), retryAfter);
  assert.equal(await res.text(), UNAVAILABLE_BODY, "the body is the core's, byte for byte");
}

test("X3c.01 one construction serves every request, the app is built once and the containment is printed once", async () => {
  const { state, send, driverOptions, env, ctx } = await rig();
  const first = send();
  await flush();
  assert.equal(state.creates.length, 1);
  assert.equal(state.creates[0]?.options, driverOptions, "create gets the spec's driver object");
  assert.equal(
    state.waited[0],
    state.creates[0]?.promise,
    "the construction is handed to waitUntil",
  );
  const second = send();
  await flush();
  assert.equal(state.creates.length, 1, "a request during construction starts no second one");
  state.creates[0]?.promise.settle.resolve(fakeDriver());
  const [a, b] = await Promise.all([first, second]);
  assert.equal(await a.text(), "app:bubblewrap");
  assert.equal(await b.text(), "app:bubblewrap");
  assert.equal(state.builds, 1);
  assert.deepEqual(state.printed, [
    `restact: external executor containment: ${JSON.stringify(CONTAINMENT)}`,
  ]);
  const third = await send();
  assert.equal(await third.text(), "app:bubblewrap");
  assert.equal(state.creates.length, 1, "a built handler constructs nothing");
  assert.equal(state.printed.length, 1);
  assert.equal(state.builds, 1);
  assert.equal(state.seen.length, 3);
  for (const s of state.seen) {
    assert.equal(s.env, env, "the app gets the request's env");
    assert.equal(s.ctx, ctx, "the app gets the request's ctx");
  }
});

test("X3c.02 a refused construction answers the core's 503 with no refusal text, and the text reaches onEvent only", async () => {
  const { state, send } = await rig();
  const one = send();
  const two = send();
  await flush();
  const refusal = unreachable();
  state.creates[0]?.promise.settle.reject(refusal);
  const [a, b] = await Promise.all([one, two]);
  const bodies = [await a.clone().text(), await b.clone().text()];
  await unavailable(a, "1");
  await unavailable(b, "1");
  for (const body of bodies) {
    assert.doesNotMatch(body, /Network connection lost|restact:|external-unreachable|Cause:/);
  }
  assert.equal(state.events.length, 1, "one start-failed for one failed construction");
  const e = state.events[0] as ExecutorEvent;
  assert.equal(e.kind, "start-failed");
  assert.equal(e.slot, null);
  assert.equal(e.correlationId, null);
  assert.equal(e.security, false);
  assert.equal(e.classification, "external-unreachable");
  assert.equal(
    e.fix,
    escapeAndCut(refusal.message).line,
    "the fix is the message through escapeAndCut",
  );
  assert.ok(
    e.fix?.includes("Network connection lost."),
    "the refusal's own words are in the event",
  );
  assert.equal(state.printed.length, 0, "nothing was built, so nothing is printed");
});

test("a refused construction with no onEvent reaches no inherited one", async () => {
  const { state, send, driverOptions } = await rig();
  delete (driverOptions as { onEvent?: unknown }).onEvent;
  let called = 0;
  await pollutedAsync(
    "onEvent",
    () => {
      called++;
    },
    async () => {
      const one = send();
      await flush();
      state.creates[0]?.promise.settle.reject(unreachable());
      await unavailable(await one, "1");
    },
  );
  assert.equal(called, 0);
});

test("X3c.03 the backoff is 1, 2, 4, 8, 16, then 30 s, with no create and no handshake inside a step", async () => {
  const { state, send, mod } = await rig();
  assert.deepEqual([...mod.HANDLER_STEPS_MS], [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
  for (const [i, step] of STEPS_S.entries()) {
    const before = state.creates.length;
    const failing = send();
    await flush();
    assert.equal(state.creates.length, before + 1, `step ${i} starts one construction`);
    state.creates.at(-1)?.promise.settle.reject(unreachable());
    await unavailable(await failing, String(step));
    assert.equal(state.events.length, i + 1, "one start-failed per failed construction");
    // Inside the step: a 503 at once, no create. The Retry-After counts the seconds left, rounded up and at least 1.
    state.t += 500;
    await unavailable(await send(), String(Math.ceil((step * 1_000 - 500) / 1_000)));
    state.t += step * 1_000 - 1_000;
    await unavailable(await send(), "1");
    state.t += 499;
    await unavailable(await send(), "1");
    assert.equal(state.creates.length, before + 1, "no create inside the step");
    state.t += 1;
  }
  assert.equal(state.events.length, STEPS_S.length);
});

test("X3c.04 after failures a success serves, and a later request starts no construction", async () => {
  // The backoff is reset by the first success, but a built handler never constructs again, so the reset has no second
  // failure to show it. What is observable is that the retry after two failures is the one that builds.
  const { state, send } = await rig();
  for (const step of [1, 2]) {
    const failing = send();
    await flush();
    state.creates.at(-1)?.promise.settle.reject(unreachable());
    await unavailable(await failing, String(step));
    state.t += step * 1_000;
  }
  const ok = send();
  await flush();
  state.creates.at(-1)?.promise.settle.resolve(fakeDriver());
  assert.equal(await (await ok).text(), "app:bubblewrap");
  assert.equal(state.creates.length, 3);
  assert.equal((await send()).status, 200);
  assert.equal(state.creates.length, 3);
});

test("X3c.05 a rejection that a request sees after a newer construction was cached drops nothing", async () => {
  const { state, send } = await rig();
  const a = send();
  await flush();
  const p1 = state.creates[0]?.promise as Gated<any>;
  const awaiters = p1.awaiters.length;
  assert.ok(awaiters >= 1, "request A awaits the construction");
  const b = send();
  await flush();
  // Request A's continuation is the last awaiter A registered; it runs after the newer construction is cached.
  const aOwn = awaiters - 1;
  p1.hold(aOwn);
  p1.settle.reject(unreachable());
  const bResult = await b;
  await unavailable(bResult, "1");
  assert.equal(state.events.length, 1);
  state.t = 1_000;
  const c = send();
  await flush();
  assert.equal(state.creates.length, 2, "past failUntil, a new construction starts");
  const p2 = state.creates[1]?.promise as Gated<any>;
  p1.release(aOwn);
  await unavailable(await a, "1");
  assert.equal(state.events.length, 1, "the late rejection raised no second event");
  const d = send();
  await flush();
  assert.equal(state.creates.length, 2, "the newer construction stayed cached");
  p2.settle.resolve(fakeDriver());
  assert.equal(await (await c).text(), "app:bubblewrap");
  assert.equal(await (await d).text(), "app:bubblewrap");
  assert.equal(state.creates.length, 2);
});

test("X3c.06 a TypeError or RangeError from create is classified options, anything else host", async () => {
  const cases: [unknown, string][] = [
    [new TypeError("restact: invalid external executor options: tenantKey: required."), "options"],
    [new RangeError("out of range"), "options"],
    ["a thrown string", "host"],
    [new Error("boom"), "host"],
  ];
  for (const [error, classification] of cases) {
    const { state, send } = await rig();
    const res = send();
    await flush();
    state.creates[0]?.promise.settle.reject(error);
    await unavailable(await res, "1");
    assert.equal(state.events.length, 1);
    assert.equal(state.events[0]?.classification, classification, String(error));
    assert.equal(state.events[0]?.kind, "start-failed");
    assert.equal(state.events[0]?.security, false);
  }
});

test("X3c.07 a second request settles with the construction though the first one's continuation never runs", async () => {
  const { state, send } = await rig();
  const first = send();
  await flush();
  const p = state.creates[0]?.promise as Gated<any>;
  const firstOwn = p.awaiters.length - 1;
  // The first request's own await is held for good, as a request that was dropped never resumes.
  p.hold(firstOwn);
  const second = send();
  await flush();
  assert.equal(state.creates.length, 1, "the second request awaits the same construction");
  p.settle.resolve(fakeDriver());
  const res = await Promise.race([
    second,
    flush()
      .then(() => flush())
      .then(() => undefined),
  ]);
  assert.ok(res, "the second request answered without the first one's continuation");
  assert.equal(await (res as Response).text(), "app:bubblewrap");
  assert.equal(state.builds, 1);
  void first;
});

test("X3c.08 the wrapper arms no timer", async () => {
  const realSet = globalThis.setTimeout;
  const realInt = globalThis.setInterval;
  let armed = 0;
  // Counting rather than replacing: the node:test runner's own timers go through the same globals.
  globalThis.setTimeout = ((...a: Parameters<typeof setTimeout>) => {
    armed++;
    return realSet(...a);
  }) as typeof setTimeout;
  globalThis.setInterval = ((...a: Parameters<typeof setInterval>) => {
    armed++;
    return realInt(...a);
  }) as typeof setInterval;
  try {
    const { state, send } = await rig();
    const before = armed;
    const res = send();
    await flush();
    state.creates[0]?.promise.settle.reject(unreachable());
    await res;
    for (let i = 0; i < 3; i++) await send();
    assert.equal(armed, before, "no timer was armed by the wrapper");
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.setInterval = realInt;
  }
});

test("X3c.09 a create or a spec that throws synchronously is a failed construction", async () => {
  // create throws: 503, one start-failed, and the backoff holds the next request.
  const a = await rig();
  a.deps.create = () => {
    throw new RangeError("create threw");
  };
  await unavailable(await a.send(), "1");
  assert.equal(a.state.events.length, 1);
  assert.equal(a.state.events[0]?.kind, "start-failed");
  assert.equal(a.state.events[0]?.classification, "options");
  await unavailable(await a.send(), "1");
  assert.equal(a.state.events.length, 1, "a request inside the step starts nothing");
  // spec throws: still a 503, never a rejected request; there is no onEvent to tell.
  const b = await rig();
  b.setSpec(() => {
    throw new Error("spec threw");
  });
  await unavailable(await b.send(), "1");
  await unavailable(await b.send(), "1");
  assert.equal(b.state.creates.length, 0);
});
