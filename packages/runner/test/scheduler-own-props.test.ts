// The scheduler reads an embedder's imports, its options, a call's tree and an executor's exit report as own properties
// (#681, #736), so neither an inherited member nor a polluted Object.prototype steers it. Fake executor and clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { aborted } from "../src/call.ts";
import { member, own } from "../src/own.ts";
import { LEVELS, proxied } from "./guard-proxy.ts";
import { bytes } from "./invoke-helpers.ts";
import { polluted } from "./pollute.ts";
import {
  code,
  FakeClock,
  type FakeExec,
  fakeFactory,
  finish,
  flush,
  loadScheduler,
  makeSched,
  tracedFactory,
  watch,
} from "./scheduler-helpers.ts";

const HEX_A = "a1".repeat(8);

// ---- R1: imports ----------------------------------------------------------------------------------------------------

async function oneRequest(imports: unknown, iface = "object", fn = "get", args: unknown[] = ["k"]) {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ factory: f, clock });
  const w = t.submit({ imports: imports as never });
  await flush();
  const e = f.busy();
  assert.ok(e, "no executor holds the job");
  e.post({ t: "bridge", id: 1, iface, fn, args });
  await flush();
  assert.equal(e.replies.length, 1, "the request was not answered");
  return { t, w, e, clock, reply: e.replies[0]?.r };
}

// The pair was handed: an executor's minted claim of it stays minted.
async function claimUnsupported(e: FakeExec, pair: string) {
  e.done({
    ok: false,
    error: { code: "unsupported-feature", message: `${pair} is not supplied`, minted: true },
  } as never);
  await flush();
}

const shapes: [string, (ran: () => void) => unknown][] = [
  ["an inherited function", (ran) => ({ object: Object.create({ get: ran }) })],
  ["an inherited interface object", (ran) => Object.create({ object: { get: ran } })],
  [
    "a getter for the function",
    (ran) => ({
      object: {
        get get() {
          ran();
          return ran;
        },
      },
    }),
  ],
  [
    "a getter for the interface object",
    (ran) => ({
      get object() {
        ran();
        return { get: ran };
      },
    }),
  ],
];

for (const [label, make] of shapes) {
  test(`own imports: ${label} is unsupported, nothing runs and the pair counts as handed`, async () => {
    let ran = 0;
    const r = await oneRequest(make(() => void ran++));
    assert.deepEqual(r.reply, { k: "unsupported" });
    assert.equal(ran, 0, "an inherited function or a getter ran");
    await claimUnsupported(r.e, "object.get");
    assert.equal(code(r.w.value), "unsupported-feature");
    assert.equal(r.w.value?.ok === false && r.w.value.error.minted, true);
    await finish(r.t, r.clock);
  });
}

test("own imports: an own function is served with this the interface object", async () => {
  let self: unknown;
  const object = {
    get(this: unknown) {
      self = this;
      return "v";
    },
  };
  const r = await oneRequest({ object });
  assert.deepEqual(r.reply, { k: "ok", v: "v" });
  assert.equal(self, object);
  r.e.done();
  await finish(r.t, r.clock);
});

class Store {
  ran = 0;
  value = "field";
  get = () => this.value;
  path() {
    this.ran++;
    return "method";
  }
}

test("own imports: a class instance's prototype method is unsupported", async () => {
  const object = new Store();
  const r = await oneRequest({ object }, "object", "path", []);
  assert.deepEqual(r.reply, { k: "unsupported" });
  assert.equal(object.ran, 0);
  await claimUnsupported(r.e, "object.path");
  assert.equal(r.w.value?.ok === false && r.w.value.error.minted, true);
  await finish(r.t, r.clock);
});

test("own imports: a class instance's arrow field is served", async () => {
  const r = await oneRequest({ object: new Store() });
  assert.deepEqual(r.reply, { k: "ok", v: "field" });
  r.e.done();
  await finish(r.t, r.clock);
});

for (const level of LEVELS) {
  test(`guarding Proxy as ${level}: the function its get trap returns is the one called`, async () => {
    const p = proxied(level, "object", "get");
    const r = await oneRequest(p.guarding());
    assert.deepEqual(r.reply, { k: "ok", v: "v" });
    assert.deepEqual(p.trail, p.guarded);
    assert.equal(p.seen.self, p.seen.object, "this is not the interface object looked up");
    r.e.done();
    await finish(r.t, r.clock);
  });

  test(`trap-only Proxy as ${level}: unsupported, and its function never runs`, async () => {
    const p = proxied(level, "object", "get");
    const r = await oneRequest(p.trapOnly());
    assert.deepEqual(r.reply, { k: "unsupported" });
    assert.ok(!p.trail.includes("raw"), "the trap's function ran");
    await claimUnsupported(r.e, "object.get");
    assert.equal(r.w.value?.ok === false && r.w.value.error.minted, true);
    await finish(r.t, r.clock);
  });

  test(`guarding Proxy as ${level}: a trap that hands out nothing is unsupported`, async () => {
    const p = proxied(level, "object", "get");
    const r = await oneRequest(p.denying());
    assert.deepEqual(r.reply, { k: "unsupported" });
    assert.deepEqual(p.trail, p.read, "the raw function ran past the guard");
    r.e.done();
    await finish(r.t, r.clock);
  });

  test(`guarding Proxy as ${level}: a get trap that throws is a host failure`, async () => {
    const p = proxied(level, "object", "get");
    const r = await oneRequest(p.throwing());
    assert.deepEqual(r.reply, { k: "host" });
    assert.deepEqual(p.trail, p.read, "the raw function ran past the guard");
    r.e.done();
    await finish(r.t, r.clock);
  });
}

// An unsupported compose opens no import, so a nested frame's outcome is not held for one.
test("own imports: an inherited compose is unsupported and holds no nested outcome", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ factory: f, clock });
  let ran = 0;
  const invoke = () => {
    ran++;
    return new Promise(() => {});
  };
  const w = t.submit({
    tree: { token: "t", tenant: HEX_A, nested: true },
    imports: { compose: Object.create({ invoke }) },
  });
  await flush();
  const e = f.busy() as FakeExec;
  e.bridge(1, "compose");
  await flush();
  assert.equal(ran, 0, "the inherited compose ran");
  assert.deepEqual(e.replies[0]?.r, { k: "unsupported" });
  e.done();
  await flush();
  assert.equal(code(w.value), "ok");
  await finish(t, clock);
});

// A function or an array is not an interface object, whatever own members it has.
for (const [label, make] of [
  ["a function", (get: () => void) => Object.assign(() => {}, { get })],
  ["an array", (get: () => void) => Object.assign([], { get })],
] as const)
  test(`own imports: ${label} as the interface object is unsupported`, async () => {
    let ran = 0;
    const r = await oneRequest({ object: make(() => void ran++) });
    assert.deepEqual(r.reply, { k: "unsupported" });
    assert.equal(ran, 0);
    await claimUnsupported(r.e, "object.get");
    assert.equal(r.w.value?.ok === false && r.w.value.error.minted, true);
    await finish(r.t, r.clock);
  });

// An accessor has no value of its own, so a polluted `value` must not stand in for one.
for (const read of [own, member])
  test(`own reads: ${read.name} leaves an accessor undefined with value on Object.prototype`, () => {
    let ran = 0;
    const o = {
      get x() {
        return ++ran;
      },
      y: 1,
    };
    const got = polluted("value", "polluted", () => [read(o, "x"), read(o, "y"), read(o, "z")]);
    assert.deepEqual(got, [undefined, 1, undefined]);
    assert.equal(ran, 0, "the getter ran");
  });

// ---- R2: options ----------------------------------------------------------------------------------------------------

// No now, setTimeout or clearTimeout in the options: each name on Object.prototype must lose to the default. The read is
// at construction, so the pollution covers that alone.
async function realSched(name: string, value: unknown) {
  const { createScheduler } = await loadScheduler();
  const f = fakeFactory();
  const s = polluted(name, value, () =>
    createScheduler({ factory: f, size: 1, maxWorkers: 1, onEvent: () => {} }),
  );
  const submit = (deadlineMs: number) =>
    s.submit({ kind: "run", source: "s", input: bytes(""), deadlineMs } as never);
  return { f, s, submit };
}

test("own options: now on Object.prototype is not the clock", async () => {
  let t = 0;
  // Each read is an hour after the last, so a scheduler that used it would end the call timeout.
  const r = await realSched("now", () => (t += 3_600_000));
  const w = watch(r.submit(60_000));
  await flush();
  r.f.busy()?.done();
  await flush();
  assert.equal(code(w.value), "ok");
  assert.equal(t, 0, "the inherited clock was read");
  await r.s.close();
});

test("own options: setTimeout on Object.prototype is not the timer", async () => {
  let armed = 0;
  const r = await realSched("setTimeout", () => ++armed);
  const p = r.submit(20);
  let guard: unknown;
  const out = await Promise.race([
    p,
    new Promise<undefined>((res) => {
      guard = setTimeout(res, 2_000);
    }),
  ]);
  clearTimeout(guard as NodeJS.Timeout);
  if (!out) r.f.busy()?.done(); // let close() finish when the deadline never came
  assert.equal(code(out), "timeout", "the deadline never fired");
  assert.equal(armed, 0);
  await r.s.close();
});

test("own options: clearTimeout on Object.prototype is not the timer's cancel", async () => {
  let cleared = 0;
  const kept: unknown[] = [];
  const r = await realSched("clearTimeout", (h: NodeJS.Timeout) => {
    cleared++;
    kept.push(h);
  });
  const w = watch(r.submit(60_000));
  await flush();
  r.f.busy()?.done();
  await flush();
  assert.equal(code(w.value), "ok");
  await r.s.close();
  for (const h of kept) clearTimeout(h as NodeJS.Timeout); // a red run must not wait out the timers it kept
  assert.equal(cleared, 0, "the inherited clearTimeout was called");
});

// An own option that is not a function is as good as absent.
async function ownOption(name: "now" | "setTimeout" | "clearTimeout") {
  const { createScheduler } = await loadScheduler();
  const f = fakeFactory();
  const s = createScheduler({
    factory: f,
    size: 1,
    maxWorkers: 1,
    onEvent: () => {},
    [name]: 5,
  } as never);
  const submit = (deadlineMs: number) =>
    s.submit({ kind: "run", source: "s", input: bytes(""), deadlineMs } as never);
  return { f, s, submit };
}

for (const name of ["now", "clearTimeout"] as const)
  test(`own options: an own ${name} that is not a function gives the default`, async () => {
    const r = await ownOption(name);
    const w = watch(r.submit(60_000));
    await flush();
    r.f.busy()?.done();
    await flush();
    assert.equal(code(w.value), "ok");
    await r.s.close();
  });

test("own options: an own setTimeout that is not a function gives the default", async () => {
  const r = await ownOption("setTimeout");
  const p = r.submit(20);
  let guard: unknown;
  const out = await Promise.race([
    p,
    new Promise<undefined>((res) => {
      guard = setTimeout(res, 2_000);
    }),
  ]);
  clearTimeout(guard as NodeJS.Timeout);
  if (!out) r.f.busy()?.done();
  assert.equal(code(out), "timeout", "the deadline never fired");
  await r.s.close();
});

// ---- R3: the tree ---------------------------------------------------------------------------------------------------

// Two places and a share of one, so a tenant's second root waits.
async function share() {
  const clock = new FakeClock();
  const tf = tracedFactory();
  const t = await makeSched({ factory: tf.f, clock, size: 2, maxRunningPerKey: 1 });
  const end = async () => {
    for (const e of tf.f.execs) if (e.busy) e.done();
    await finish(t, clock);
  };
  return { ...tf, t, clock, end };
}

test("own tree: an inherited tenant does not put keyless roots under a share", async () => {
  const s = await share();
  polluted("tenant", HEX_A, () => {
    s.t.submit({ source: "k1", tree: { token: "k1" } as never });
    s.t.submit({ source: "k2", tree: { token: "k2" } as never });
  });
  await flush();
  assert.deepEqual(s.starts(), ["k1", "k2"]);
  await s.end();
});

test("own tree: an inherited tenant does not count a keyless root against that tenant", async () => {
  const s = await share();
  polluted("tenant", HEX_A, () => {
    s.t.submit({ source: "keyless", tree: { token: "k" } as never });
    s.t.submit({ source: "a", tree: { token: "a", tenant: HEX_A } });
  });
  await flush();
  assert.deepEqual(s.starts(), ["keyless", "a"]);
  await s.end();
});

test("own tree: a tenant that is not a string is absent", async () => {
  const s = await share();
  s.t.submit({ source: "n1", tree: { token: "n1", tenant: 5 } as never });
  s.t.submit({ source: "n2", tree: { token: "n2", tenant: 5 } as never });
  await flush();
  assert.deepEqual(s.starts(), ["n1", "n2"]);
  await s.end();
});

test("own tree: an inherited nested does not lift a queued root's share", async () => {
  const s = await share();
  polluted("nested", true, () => {
    s.t.submit({ source: "a1", tree: { token: "a1", tenant: HEX_A } });
    s.t.submit({ source: "a2", tree: { token: "a2", tenant: HEX_A } });
  });
  await flush();
  assert.deepEqual(s.starts(), ["a1"]);
  await s.end();
});

test("own tree: an inherited nested does not keep a reserved root out of its tenant's share", async () => {
  const s = await share();
  const held = polluted("nested", true, () =>
    s.t.reserve(0, false, { token: "a1", tenant: HEX_A }),
  );
  assert.ok(held);
  assert.equal(s.t.wouldWait({ token: "a2", tenant: HEX_A }), true);
  held.release();
  await s.end();
});

// A root P of tree "T" with a compose import that has not returned.
async function composing(abort?: AbortSignal) {
  const s = await share();
  let release!: () => void;
  const gate = new Promise<Uint8Array>((r) => {
    release = () => r(bytes("v"));
  });
  const p = s.t.submit({
    source: "p",
    tree: { token: "T", tenant: HEX_A },
    imports: { compose: { invoke: () => gate } },
    signal: abort,
  });
  await flush();
  s.execOf("p").bridge(1, "compose");
  await flush();
  return { ...s, p, release };
}

test("own tree: an inherited nested does not refuse a root as a late frame", async () => {
  const ac = new AbortController();
  const s = await composing(ac.signal);
  ac.abort();
  const late = polluted("nested", true, () =>
    s.t.submit({ source: "again", tree: { token: "T", tenant: HEX_A } }),
  );
  await flush();
  assert.equal(code(late.value), "pending", `refused: ${JSON.stringify(late.value)}`);
  assert.ok(s.starts().includes("again"));
  s.release();
  await s.end();
});

test("own tree: an inherited nested does not hold a root's outcome for its compose", async () => {
  const ac = new AbortController();
  const s = await composing(ac.signal);
  polluted("nested", true, () => ac.abort());
  await flush();
  assert.deepEqual(s.p.value, aborted());
  s.release();
  await s.end();
});

// ---- R4: the exit report --------------------------------------------------------------------------------------------

// One job on one executor whose exit callback the test calls itself with a report of its own.
async function reporting(autoReady: boolean) {
  const clock = new FakeClock();
  const f = fakeFactory({ autoReady });
  let report: ((e: object) => void) | undefined;
  const start = f.start.bind(f);
  f.start = (slot: number) => {
    const e = start(slot);
    const onExit = e.onExit.bind(e);
    e.onExit = (cb) => {
      report = cb as (e: object) => void;
      onExit(cb);
    };
    return e;
  };
  const t = await makeSched({ factory: f, clock });
  const w = t.submit();
  await flush();
  assert.ok(report, "the scheduler did not take the exit callback");
  const said = (kind: string) => t.events.filter((e) => e.kind === kind);
  return { t, f, w, clock, report, said };
}

test("own cause: a report with none is an error, so the executor is ended", async () => {
  const r = await reporting(true);
  polluted("cause", "exit", () => r.report({}));
  await flush();
  assert.equal(r.f.execs[0]?.endCalls, 1, "taken for a clean exit");
  assert.equal(r.said("executor-lost")[0]?.classification, "error");
  assert.equal(code(r.w.value), "host-error");
  r.f.execs[0]?.settleEnd();
  await finish(r.t, r.clock);
});

test("own cause: an inherited messageerror does not mark an executor started", async () => {
  const r = await reporting(false);
  polluted("cause", "messageerror", () => r.report({}));
  await flush();
  assert.equal(r.said("start-failed").length, 1, "counted as started");
  assert.equal(r.said("executor-lost").length, 0);
  await finish(r.t, r.clock);
});

test("own cause: a cause that is not a string is an error", async () => {
  const r = await reporting(true);
  r.report({ cause: 5 });
  await flush();
  assert.equal(r.said("executor-lost")[0]?.classification, "error");
  r.f.execs[0]?.settleEnd();
  await finish(r.t, r.clock);
});
