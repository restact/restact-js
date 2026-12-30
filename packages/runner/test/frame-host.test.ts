// CONTRACT, the transport-neutral frame host extracted from workerd/bridge.ts (ADR 0042 slice X2a).
// Module: packages/runner/src/frameHost.ts. The caller supplies request ids and the clock; the module reads no
// runtime global and imports nothing from node: or cloudflare:, so both workerd fronts and the external front share it.
// biome-ignore-all lint/suspicious/noExplicitAny: hostile and malformed inputs are the point of these tests
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { aborted } from "../src/call.ts";
import { WORKER_FAILED } from "../src/dispatch.ts";
import { createFrameHost, type FrameHostOptions, type HostBreachEvent } from "../src/frameHost.ts";
import { sha256Hex } from "../src/workerd/digest.ts";
import { timeLeft } from "./bridge-serve-cases.ts";
import { LEVELS, proxied } from "./guard-proxy.ts";
import { pollutedAsync } from "./pollute.ts";
import { FakeClock } from "./scheduler-helpers.ts";

const LIMIT = 60_000;

function mk(o: Partial<FrameHostOptions> = {}) {
  const clock = new FakeClock();
  const events: HostBreachEvent[] = [];
  let settles = 0;
  const host = createFrameHost({
    kind: "js",
    expect: "bytes",
    deadlineAt: LIMIT,
    now: clock.now,
    emit: (e) => events.push(e),
    correlationId: "corr-1",
    onSettle: () => settles++,
    ...o,
  });
  return { host, clock, events, settles: () => settles };
}

const hostFailed = {
  ok: false,
  error: { code: "host-error", message: WORKER_FAILED, minted: true },
};
const bytes = (...b: number[]) => new Uint8Array(b);

test("X2a.01 ids come from the caller: a skipped id is a wrong-id breach", async () => {
  const { host, events } = mk({ imports: { object: { get: () => ({ tag: "text", val: "v" }) } } });
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), {
    k: "ok",
    v: { tag: "text", val: "v" },
  });
  assert.deepEqual(await host.call(3, "object", "get", ["k"]), { k: "host" });
  assert.deepEqual(await host.outcome, hostFailed);
  assert.equal(events.length, 1, "exactly one breach event");
  assert.equal(events[0]?.classification, "wrong-id");
  assert.equal(events[0]?.security, true);
  assert.equal(events[0]?.correlationId, "corr-1");
});

test("X2a.02 an inherited import function is unsupported, never served, and its pair counts as handed", async () => {
  let ran = 0;
  const proto = { get: () => ran++ };
  const { host } = mk({ imports: { object: Object.create(proto) } });
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), { k: "unsupported" });
  assert.equal(ran, 0, "the inherited function never ran");
  assert.equal(host.served, false);
  const claim = {
    ok: false,
    error: { code: "unsupported-feature", message: "object.get is not supplied", minted: true },
  };
  const r: any = await host.deriveDone(claim);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "unsupported-feature");
  assert.equal(r.error.minted, true);
});

test("X2a.02 an inherited interface object is unsupported too", async () => {
  const imports = Object.create({ object: { get: () => 1 } });
  const { host } = mk({ imports });
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), { k: "unsupported" });
  assert.equal(host.served, false);
});

for (const level of LEVELS) {
  const run = async (shape: "guarding" | "trapOnly" | "denying" | "throwing") => {
    const p = proxied(level, "object", "get");
    const { host } = mk({ imports: p[shape]() as never });
    const reply = await host.call(1, "object", "get", ["k"]);
    return { p, host, reply };
  };

  test(`X2a.02 a guarding Proxy as ${level}: the function its get trap returns is called`, async () => {
    const { p, reply } = await run("guarding");
    assert.deepEqual(reply, { k: "ok", v: "v" });
    assert.deepEqual(p.trail, p.guarded);
    assert.equal(p.seen.self, p.seen.object, "this is not the interface object looked up");
  });

  test(`X2a.02 a trap-only Proxy as ${level} is unsupported and its function never runs`, async () => {
    const { p, host, reply } = await run("trapOnly");
    assert.deepEqual(reply, { k: "unsupported" });
    assert.ok(!p.trail.includes("raw"), "the trap's function ran");
    assert.equal(host.served, false);
  });

  test(`X2a.02 a guarding Proxy as ${level} that hands out nothing is unsupported`, async () => {
    const { p, host, reply } = await run("denying");
    assert.deepEqual(reply, { k: "unsupported" });
    assert.deepEqual(p.trail, p.read, "the raw function ran past the guard");
    assert.equal(host.served, false);
  });

  test(`X2a.02 a get trap that throws on ${level} is a host failure`, async () => {
    const { p, reply } = await run("throwing");
    assert.deepEqual(reply, { k: "host" });
    assert.deepEqual(p.trail, p.read, "the raw function ran past the guard");
  });
}

test("X2a.03 compose.invoke gets remainingMs from the injected clock", async () => {
  const seen: unknown[] = [];
  const { host, clock } = mk({
    imports: {
      compose: {
        invoke: (...a: unknown[]) => {
          seen.push(a.at(-1));
          return new Uint8Array(0);
        },
      },
    },
  });
  await host.call(1, "compose", "invoke", ["a", new Uint8Array(0)]);
  clock.t = 10_000;
  await host.call(2, "compose", "invoke", ["b", new Uint8Array(0)]);
  assert.deepEqual(seen.map(timeLeft), [{ remainingMs: LIMIT }, { remainingMs: LIMIT - 10_000 }]);
});

test("X2a.03 compose with no time left settles aborted and never reaches the import", async () => {
  let called = 0;
  const { host, clock } = mk({
    imports: { compose: { invoke: () => called++ } },
  });
  clock.t = LIMIT;
  assert.deepEqual(await host.call(1, "compose", "invoke", ["a", new Uint8Array(0)]), {
    k: "host",
  });
  assert.equal(called, 0);
  assert.deepEqual(await host.outcome, aborted());
});

// js validate, wr and cc share one envelope builder with the bridge's tests.
const sha = async (u: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", u as BufferSource));
async function envelopeBytes(artifact: Uint8Array, hash?: Uint8Array) {
  const enc = new TextEncoder();
  const parts: number[] = [2, ...(hash ?? (await sha(artifact)))];
  const list = (names: string[]) => {
    parts.push(...new Uint8Array(new Uint32Array([names.length]).buffer));
    for (const n of names) {
      const b = enc.encode(n);
      parts.push(b.length & 0xff, b.length >> 8, ...b);
    }
  };
  list(["rest-act:plugin/object"]);
  list(["main#run"]);
  return new Uint8Array([...parts, ...artifact]);
}

test("X2a.04 expect envelope: a claim with the artifact's own hash derives that value with a fresh artifact copy", async () => {
  const artifact = bytes(0, 97, 115, 109, 1, 2, 3);
  const hash = await sha256Hex(artifact);
  const { host } = mk({ kind: "cc", expect: "envelope" });
  const claim = {
    ok: true,
    value: {
      artifactSha256: hash,
      imports: ["rest-act:plugin/object"],
      functions: ["main#run"],
      artifact,
    },
  };
  const r: any = await host.deriveDone(claim);
  assert.equal(r.ok, true);
  assert.equal(r.value.artifactSha256, hash);
  assert.deepEqual(r.value.imports, ["rest-act:plugin/object"]);
  assert.deepEqual(r.value.functions, ["main#run"]);
  assert.deepEqual([...r.value.artifact], [...artifact]);
  assert.notEqual(r.value.artifact, artifact, "a fresh copy, not the executor's view");
  assert.notEqual(r.value.artifact.buffer, artifact.buffer);
});

test("X2a.04 expect envelope: a wrong hash derives bad-outcome", async () => {
  const { host } = mk({ kind: "cc", expect: "envelope" });
  const claim = {
    ok: true,
    value: {
      artifactSha256: "0".repeat(64),
      imports: [],
      functions: ["main#run"],
      artifact: bytes(1, 2, 3, 4),
    },
  };
  assert.equal(await host.deriveDone(claim), "bad-outcome");
});

test("X2a.04 expect bytes with kind cc decodes the envelope bytes and checks the same hash", async () => {
  const artifact = bytes(0, 97, 115, 109, 9);
  const { host } = mk({ kind: "cc" });
  const r: any = await host.deriveDone({ ok: true, value: await envelopeBytes(artifact) });
  assert.equal(r.ok, true);
  assert.equal(r.value.artifactSha256, await sha256Hex(artifact));
  assert.deepEqual([...r.value.artifact], [...artifact]);
  const bad = mk({ kind: "cc" });
  assert.equal(
    await bad.host.deriveDone({
      ok: true,
      value: await envelopeBytes(artifact, new Uint8Array(32).fill(7)),
    }),
    "bad-outcome",
  );
});

test("X2a.04 a js validate frame succeeds with no value", async () => {
  const { host } = mk({ validate: true });
  assert.deepEqual(await host.deriveDone({ ok: true, value: bytes(1) }), {
    ok: true,
    value: undefined,
  });
});

// The front maps the runner's parser stack overflow on a validate frame to memory-limit, as the in-process driver does.
const STACK = "Error: Maximum call stack size exceeded";
const syntaxClaim = (message: string) => ({
  ok: false,
  error: { code: "syntax-error", message, minted: false },
});

test("a js validate frame's stack-overflow syntax-error becomes minted memory-limit", async () => {
  const { host } = mk({ validate: true });
  assert.deepEqual(await host.deriveDone(syntaxClaim(`${STACK}\n`)), {
    ok: false,
    error: { code: "memory-limit", message: "script stack limit exceeded", minted: true },
  });
});

test("the same claim on a run frame stays syntax-error", async () => {
  const { host } = mk();
  const r: any = await host.deriveDone(syntaxClaim(`${STACK}\n`));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "syntax-error");
  assert.equal(r.error.message, `${STACK}\n`);
});

test("a validate syntax-error that only quotes the overflow text stays syntax-error", async () => {
  const { host } = mk({ validate: true });
  const message = `Error: could not load module '${STACK}'`;
  const r: any = await host.deriveDone(syntaxClaim(message));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "syntax-error");
  assert.equal(r.error.message, message);
});

test("a non-js frame's stack-overflow syntax-error is not rewritten", async () => {
  const { host } = mk({ kind: "wr", expect: "bytes", validate: true } as Partial<FrameHostOptions>);
  const r: any = await host.deriveDone(syntaxClaim(STACK));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "syntax-error");
});

test("X2a.05 served, ran and pending follow the frame's own events", async () => {
  let release!: () => void;
  const gate = new Promise<unknown>((r) => {
    release = () => r({ tag: "text", val: "v" });
  });
  const { host } = mk({ imports: { object: { get: () => gate } } });
  assert.equal(host.served, false);
  assert.equal(host.ran, false);
  assert.equal(host.pending, false);
  const reply = host.call(1, "object", "get", ["k"]);
  assert.equal(host.ran, true, "an accepted call marks the frame as having run");
  assert.equal(host.pending, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(host.served, true, "the closure ran");
  release();
  assert.equal((await reply).k, "ok");
  assert.equal(host.pending, false);
});

test("X2a.05 an accepted log marks ran but not served; an unsupported call marks ran but not served", async () => {
  const a = mk();
  a.host.log({ stream: "log", level: "info", line: "hello" });
  assert.equal(a.host.ran, true);
  assert.equal(a.host.served, false);
  const b = mk({ imports: {} });
  await b.host.call(1, "object", "get", ["k"]);
  assert.equal(b.host.ran, true);
  assert.equal(b.host.served, false);
  const c = mk();
  c.host.markRan();
  assert.equal(c.host.ran, true);
});

test("X2a.06 after settle nothing is served, logged or changed, and onSettle ran once", async () => {
  let served = 0;
  const logged: unknown[] = [];
  const { host, settles } = mk({
    imports: { object: { get: () => served++ } },
    onLog: (e) => logged.push(e),
  });
  host.expire();
  assert.equal(host.settled, true);
  assert.deepEqual(await host.outcome, aborted());
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), { k: "host" });
  host.log({ stream: "log", level: "info", line: "late" });
  host.finishWith({ ok: true, value: bytes(1) });
  host.breach("malformed");
  host.expire();
  assert.equal(served, 0, "no closure ran after settle");
  assert.deepEqual(logged, []);
  assert.deepEqual(await host.outcome, aborted(), "the first outcome stays");
  assert.equal(settles(), 1);
});

test("X2a.06 settling with an import outstanding answers it host at once", async () => {
  const never = new Promise<unknown>(() => {});
  const { host } = mk({ imports: { object: { get: () => never } } });
  const reply = host.call(1, "object", "get", ["k"]);
  await new Promise((r) => setImmediate(r));
  assert.equal(host.pending, true);
  host.expire();
  assert.deepEqual(await reply, { k: "host" });
});

test("X2a.06 finishWith turns a breach string into a breach event and a host-error", async () => {
  const { host, events } = mk();
  host.finishWith("bad-outcome");
  assert.deepEqual(await host.outcome, hostFailed);
  assert.equal(events[0]?.classification, "bad-outcome");
});

test("X2a.07 an onLog that throws makes the next ok claim a host-error with the fixed text", async () => {
  const { host } = mk({
    onLog: () => {
      throw new Error("sink down");
    },
  });
  host.log({ stream: "log", level: "info", line: "hello" });
  const r: any = await host.deriveDone({ ok: true, value: bytes(1) });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "host-error");
  assert.equal(r.error.message, "onLog failed in the host");
});

test("X2a.07 after an onLog failure imports are no longer served", async () => {
  let served = 0;
  const { host } = mk({
    imports: { object: { get: () => served++ } },
    onLog: () => {
      throw new Error("sink down");
    },
  });
  host.log({ stream: "log", level: "info", line: "hello" });
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), { k: "host" });
  assert.equal(served, 0);
});

test("X2a.08 allowed: js takes call, log and poll; wr call and log; cc none", () => {
  const ops = ["call", "log", "poll"] as const;
  const table = (kind: "js" | "wr" | "cc") => {
    const { host } = mk({ kind });
    return ops.map((op) => host.allowed(op));
  };
  assert.deepEqual(table("js"), [true, true, true]);
  assert.deepEqual(table("wr"), [true, true, false]);
  assert.deepEqual(table("cc"), [false, false, false]);
});

test("X2a.08 a cc frame's call is a malformed breach", async () => {
  const { host, events } = mk({ kind: "cc", imports: { object: { get: () => 1 } } });
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), { k: "host" });
  assert.equal(events[0]?.classification, "malformed");
  assert.deepEqual(await host.outcome, hostFailed);
});

test("X2a: the module imports nothing from node: or cloudflare: and sits outside src/node and src/workerd", async () => {
  const url = new URL("../src/frameHost.ts", import.meta.url);
  assert.match(url.pathname, /\/src\/frameHost\.ts$/);
  const text = await readFile(url, "utf8");
  assert.doesNotMatch(text, /from\s+["'](node|cloudflare):/);
  assert.doesNotMatch(text, /import\(\s*["'](node|cloudflare):/);
});

// An own accessor is not a data property: reading it would run host-visible code on the executor's say-so.
test("X2a.09 an own getter for a function is unsupported, never called, and its pair counts as handed", async () => {
  let calls = 0;
  const iface = {};
  Object.defineProperty(iface, "get", {
    enumerable: true,
    get() {
      calls++;
      return () => 1;
    },
  });
  const { host } = mk({ imports: { object: iface } });
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), { k: "unsupported" });
  assert.equal(calls, 0, "the getter never ran");
  assert.equal(host.served, false);
  const r: any = await host.deriveDone({
    ok: false,
    error: { code: "unsupported-feature", message: "object.get is not supplied", minted: true },
  });
  assert.equal(r.error?.minted, true);
});

test("X2a.09 an interface object that is an own getter on imports is unsupported and never called", async () => {
  let calls = 0;
  const imports = {};
  Object.defineProperty(imports, "object", {
    enumerable: true,
    get() {
      calls++;
      return { get: () => 1 };
    },
  });
  const { host } = mk({ imports });
  assert.deepEqual(await host.call(1, "object", "get", ["k"]), { k: "unsupported" });
  assert.equal(calls, 0, "the getter never ran");
  assert.equal(host.served, false);
  const r: any = await host.deriveDone({
    ok: false,
    error: { code: "unsupported-feature", message: "object.get is not supplied", minted: true },
  });
  assert.equal(r.error?.minted, true);
});

test("X2a.10 deriveDone after settle reads nothing from the claim and returns the settled outcome", async () => {
  const { host } = mk();
  host.expire();
  let reads = 0;
  const claim = {};
  for (const k of ["ok", "value", "error"])
    Object.defineProperty(claim, k, {
      get() {
        reads++;
        return undefined;
      },
    });
  const r = await host.deriveDone(claim);
  assert.equal(reads, 0, "the claim was not read");
  assert.deepEqual(r, aborted());
  assert.deepEqual(await host.outcome, aborted());
});

test("X2a.11 onCompose reports true before the import runs and false after it returns", async () => {
  const order: string[] = [];
  const { host } = mk({
    onCompose: (open) => order.push(open ? "open" : "close"),
    imports: {
      compose: {
        invoke: () => {
          order.push("import");
          return new Uint8Array(0);
        },
      },
    },
  });
  await host.call(1, "compose", "invoke", ["a", new Uint8Array(0)]);
  assert.deepEqual(order, ["open", "import", "close"]);
});

test("X2a.11 onCompose still reports false when the frame settled while the import ran", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<unknown>((r) => {
    release = () => r(new Uint8Array(0));
  });
  const { host } = mk({
    onCompose: (open) => order.push(open ? "open" : "close"),
    imports: { compose: { invoke: () => gate } },
  });
  const reply = host.call(1, "compose", "invoke", ["a", new Uint8Array(0)]);
  await new Promise((r) => setImmediate(r));
  host.expire();
  assert.deepEqual(await reply, { k: "host" });
  assert.deepEqual(order, ["open"], "still open while the import runs");
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["open", "close"]);
});

// Callers leave an absent option off, so none may come from Object.prototype (#760).
for (const name of [
  "validate",
  "imports",
  "onLog",
  "correlationId",
  "onSettle",
  "onCompose",
] as const)
  test(`own options: a frame host given no ${name} takes no inherited one`, async () => {
    let used = 0;
    const inherited = {
      validate: true,
      imports: { compose: { invoke: () => used++ } },
      onLog: () => used++,
      correlationId: "evil",
      onSettle: () => used++,
      onCompose: () => used++,
    }[name];
    const events: HostBreachEvent[] = [];
    await pollutedAsync(name, inherited, async () => {
      const mkHost = () =>
        createFrameHost({
          kind: "js",
          expect: "bytes",
          deadlineAt: LIMIT,
          now: () => 0,
          emit: (e) => events.push(e),
          ...(name === "imports" ? {} : { imports: { compose: { invoke: () => bytes(1) } } }),
        });
      const host = mkHost();
      host.log({ stream: "log", line: "x" });
      const reply = await host.call(1, "compose", "invoke", ["v", bytes(2)]);
      assert.equal(reply.k, name === "imports" ? "unsupported" : "ok");
      host.finishWith(await host.deriveDone({ ok: true, value: bytes(7) }));
      assert.deepEqual(await host.outcome, { ok: true, value: bytes(7) });
      mkHost().breach("malformed");
    });
    assert.equal(used, 0);
    assert.deepEqual(
      events.map((e) => e.correlationId),
      [null],
    );
  });

// The compose import's signal (#646).
function composingHost(over: Partial<FrameHostOptions> = {}) {
  const calls: { signal?: unknown }[] = [];
  const answers: (() => void)[] = [];
  const r = mk({
    imports: {
      compose: {
        invoke: (_v: string, _i: Uint8Array, call: { signal?: unknown }) => {
          calls.push(call);
          return new Promise<Uint8Array>((res) => answers.push(() => res(bytes(1))));
        },
      },
    },
    ...over,
  });
  const open = async (id = 1) => {
    void r.host.call(id, "compose", "invoke", ["a", new Uint8Array(0)]);
    await new Promise((res) => setImmediate(res));
  };
  const signal = (i = 0): AbortSignal => {
    const s = calls[i]?.signal;
    assert.ok(s instanceof AbortSignal, `compose import ${i} was given no signal`);
    return s;
  };
  return { ...r, open, signal, answer: (i = 0) => answers[i]?.() };
}

for (const [name, lose] of [
  ["expiry", (r: ReturnType<typeof composingHost>) => r.host.expire()],
  ["a breach", (r: ReturnType<typeof composingHost>) => r.host.breach("malformed")],
  ["a settle from outside", (r: ReturnType<typeof composingHost>) => r.host.settle(aborted())],
  [
    "a second call, a protocol breach,",
    (r: ReturnType<typeof composingHost>) => void r.host.call(9, "object", "get", ["k"]),
  ],
] as const)
  test(`compose signal: ${name} while the import is open aborts it`, async () => {
    const r = composingHost();
    await r.open();
    const signal = r.signal();
    assert.equal(signal.aborted, false);
    lose(r);
    assert.equal(r.host.settled, true, "setup: the frame did not settle");
    assert.equal(signal.aborted, true);
    r.answer();
  });

test("compose signal: it aborts after onSettle, where a front ends the frame's descendants", async () => {
  let settledDone = false;
  const r = composingHost({
    onSettle: () => {
      settledDone = true;
    },
  });
  await r.open();
  let afterOnSettle: boolean | undefined;
  r.signal().addEventListener("abort", () => {
    afterOnSettle = settledDone;
  });
  r.host.expire();
  assert.equal(afterOnSettle, true);
  r.answer();
});

test("compose signal: an import that returned is never aborted, and each import has its own", async () => {
  const r = composingHost();
  await r.open(1);
  const first = r.signal(0);
  r.answer(0);
  await new Promise((res) => setImmediate(res));
  await r.open(2);
  const second = r.signal(1);
  assert.notEqual(first, second);
  r.host.expire();
  assert.equal(second.aborted, true);
  assert.equal(first.aborted, false);
  r.answer(1);
});

test("compose signal: a normal end aborts nothing", async () => {
  const r = composingHost();
  await r.open();
  const signal = r.signal();
  r.answer();
  await new Promise((res) => setImmediate(res));
  r.host.finishWith(await r.host.deriveDone({ ok: true, value: bytes(7) }));
  assert.deepEqual(await r.host.outcome, { ok: true, value: bytes(7) });
  assert.equal(signal.aborted, false);
});
