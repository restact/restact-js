// ADR 0042 slice X3b: createExternalDriver's construction (section 6's checks and their codes), its calls over the
// scripted server, the keyed tenant, the connect backoff and close(). Every driver is built with createDriverWith and a
// fake clock; every test ends with the scripted server's open connections back at zero (read after its close events).
// biome-ignore-all lint/suspicious/noExplicitAny: hostile and malformed inputs are the point of these tests
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import * as gen from "../gen/integrity.js";
import { runnerVersion } from "../gen/version.js";
import { aborted } from "../src/call.ts";
import type { ExecutorEvent } from "../src/events.ts";
import { ExternalExecutorRefusedError, externalRefusalText } from "../src/external/refusals.ts";
import {
  BACKING_OFF,
  CLOSED,
  CONNECT_FAILED,
  SERVER_CHANGED,
  SERVER_FULL,
} from "../src/external/texts.ts";
import { type ExecutorHello, encodeRefused, encodeServerHello } from "../src/external/wire.ts";
import { encodeLog } from "../src/process/frames.ts";
import { integrityDigestOf } from "../src/workerd/digest.ts";
import { checkTenantKey, tenantNamer } from "../src/workerd/slots.ts";
import {
  type FakeBinding,
  fakeBinding,
  HELLO,
  okBytes,
  type ServerConn,
  type ServerScript,
  scriptedServer,
  upgraded,
  wire2Hello,
} from "./external-helpers.ts";
import { importClosure, PKG } from "./helpers.ts";
import { FakeClock, flush } from "./scheduler-helpers.ts";

const KEY = "k".repeat(32);
const DIGEST = await integrityDigestOf(gen);
const OWN = {
  pin: gen.pin as string,
  integrityDigest: DIGEST,
  runnerVersion: runnerVersion as string,
  recomputed: async () => DIGEST,
};
// A hello that agrees with this front's own build, so only the field a test changes differs.
const helloOf = (
  over: Partial<Omit<ExecutorHello, "containment">> & {
    containment?: Partial<ExecutorHello["containment"]>;
  } = {},
): ExecutorHello => {
  const { containment, ...rest } = over;
  return {
    ...HELLO,
    runnerVersion: OWN.runnerVersion,
    pin: OWN.pin,
    integrityDigest: OWN.integrityDigest,
    ...rest,
    containment: { ...HELLO.containment, ...containment },
  };
};

type Mod = {
  createDriverWith(options: unknown, deps: unknown): Promise<any>;
  createExternalDriver(options: unknown): Promise<any>;
};
// A variable specifier: a literal path would fail typecheck while the module is absent, and the failure names the file.
async function loadDriver(): Promise<Mod> {
  const path = "../src/external/driver.ts";
  try {
    return (await import(path)) as Mod;
  } catch (e) {
    assert.fail(path + " must exist and load: " + (e as Error).message);
  }
}

const live: ReturnType<typeof scriptedServer>[] = [];
afterEach(async () => {
  for (const s of live.splice(0)) {
    await s.settled();
    assert.equal(s.openCount, 0, "X3b the server's open connections returned to zero");
  }
});

type Over = {
  options?: Record<string, unknown>;
  deps?: Record<string, unknown>;
  script?: ServerScript;
};
function rig(script: ServerScript = {}, over: Over = {}) {
  const clock = new FakeClock();
  // By reference: a test that writes script.hello or script.upgrade later must reach the server.
  script.hello ??= helloOf();
  const server = scriptedServer(script, clock);
  live.push(server);
  const binding: FakeBinding = fakeBinding((init) => server.upgrade(init as never));
  const events: ExecutorEvent[] = [];
  const options = {
    binding,
    tenantKey: KEY,
    onEvent: (e: ExecutorEvent) => void events.push(e),
    ...over.options,
  };
  const deps = {
    clock,
    inRequest: () => ({ ok: true }),
    own: OWN,
    ...over.deps,
  };
  const make = async () => (await loadDriver()).createDriverWith(options, deps);
  return { clock, server, binding, events, options, deps, make };
}

async function built(script: ServerScript = {}, over: Over = {}) {
  const r = rig(script, over);
  const driver = await r.make();
  return { ...r, driver };
}

type Settled = { ok: true; value: any } | { ok: false; error: any };
const settle = (p: Promise<any>): Promise<Settled> =>
  p.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );

async function refused(
  script: ServerScript,
  code: string,
  values: Record<string, unknown> = {},
  o: { advance?: number; over?: Over; upgrades?: number } = {},
) {
  const r = rig(script, o.over);
  const s = settle(r.make());
  if (o.advance !== undefined) await r.clock.advance(o.advance);
  const res = await s;
  assert.equal(res.ok, false, "construction must reject");
  if (res.ok) return;
  const e = res.error;
  assert.ok(
    e instanceof ExternalExecutorRefusedError,
    "an ExternalExecutorRefusedError, got " + String(e?.stack ?? e),
  );
  assert.equal(e.code, code);
  for (const [k, v] of Object.entries(values))
    assert.equal((e.refusal.values as any)[k], v, "value " + k);
  assert.equal(e.message, externalRefusalText(e.refusal), "the message is the catalogue's text");
  assert.doesNotMatch(e.message, /undefined|NaN|\[object/, "no unset value in the text");
  if (o.upgrades !== undefined) assert.equal(r.server.upgrades.length, o.upgrades, "upgrades made");
  return e;
}

const BYTES = new Uint8Array([1, 2, 3]);
const call = (d: any, opts: Record<string, unknown> = {}) =>
  d.invoke("src", new Uint8Array([9]), { deadlineMs: 5_000, ...opts });

// ---- X3b.05 success ----

test("X3b.05 a driver reports the facts it took from the hello", async () => {
  const hello = helloOf({
    memoryLimitBytes: 1_200_000_000,
    maxMemoryBytes: 300_000_000,
    maxComponentBytes: 1_000_000,
    containment: { presetVersion: "0.11\u{7f}", notContained: ["a"] },
  });
  const { driver, server } = await built({ hello });
  assert.equal(driver.preempts, true);
  assert.equal(driver.asyncImports, true);
  assert.equal(driver.heapCap, true);
  assert.equal(driver.httpFrames, true);
  assert.equal(driver.preemptsReason, undefined);
  assert.equal("fuelClamp" in driver, false);
  assert.equal(driver.memoryLimitBytes, 1_200_000_000);
  assert.equal(driver.maxOutputBytes, 67_108_850);
  assert.equal(driver.wasmVerbs.pin, OWN.pin);
  assert.equal(driver.wasmVerbs.maxComponentBytes, 1_000_000);
  assert.equal(driver.wasmVerbs.maxMemoryBytes, 300_000_000);
  assert.ok(Object.isFrozen(driver.containment));
  assert.equal(
    driver.containment.presetVersion,
    "0.11?",
    "a server string is shown through printableAscii",
  );
  assert.equal(driver.containment.preset, hello.containment.preset);
  assert.equal(server.upgrades.length, 1, "the hello was read over one upgrade");
  assert.equal(server.jobs.length, 0, "construction sends no job");
});

// ---- X3b.06 construction refusals, one per row ----

const upgradeRows: [string, ServerScript, Record<string, unknown>][] = [
  ["404", { upgrade: 404 }, { status: 404 }],
  ["503", { upgrade: 503 }, { status: 503 }],
  ["302", { upgrade: 302 }, { status: 302 }],
  ["101 without a socket", { upgrade: "no-socket" }, { status: 101 }],
  ["101 with an extension", { upgrade: "extension" }, { status: 101, why: "extension" }],
];
for (const [name, script, values] of upgradeRows) {
  test("X3b.06 upgrade answered " + name + " is external-upgrade", async () => {
    await refused(script, "external-upgrade", values, { upgrades: 1 });
  });
}
test("X3b.06 an upgrade that rejects is external-unreachable with the rejection's message", async () => {
  await refused({ upgrade: "reject" }, "external-unreachable", {
    message: "Network connection lost.",
  });
});
test("X3b.06 an upgrade that never answers is external-unreachable after 5000 ms", async () => {
  // The carrier's bound has no message, and the refusal text still needs one.
  const e = await refused({ upgrade: "never" }, "external-unreachable", {}, { advance: 5_000 });
  assert.equal(typeof (e as any).refusal.values.message, "string");
});

const helloRows: [string, ServerScript, Record<string, unknown>, number?][] = [
  ["no hello", { hello: "none" }, { why: "no frame" }, 5_000],
  [
    "a hello cut short",
    (() => {
      const full = okBytes(encodeServerHello(helloOf()));
      const cut = full.slice(0, 20);
      new DataView(cut.buffer).setUint32(0, 16, true); // a header that agrees with the short body
      return { hello: cut };
    })(),
    { why: "malformed" },
  ],
  [
    "a 32769-byte hello",
    (() => {
      const big = new Uint8Array(32_769);
      new DataView(big.buffer).setUint32(0, 32_765, true);
      big[4] = 0x41;
      return { hello: big };
    })(),
    { why: "over its cap" },
  ],
  [
    "a log frame first",
    { hello: okBytes(encodeLog({ stream: "log", line: "x" })) },
    { why: "another frame first" },
  ],
  [
    "refused closed first",
    { hello: encodeRefused("closed") },
    { why: "the server refused: closed" },
  ],
];
for (const [name, script, values, advance] of helloRows) {
  test("X3b.06 " + name + " is external-hello", async () => {
    await refused(script, "external-hello", values, { advance });
  });
}

test("X3b.06 wire 2 is external-wire", async () => {
  await refused({ hello: wire2Hello() }, "external-wire");
});
test("X3b.06 a server runnerVersion other than the front's is external-wire", async () => {
  await refused({ hello: helloOf({ runnerVersion: "9.9.9" }) }, "external-wire", {
    serverVersion: "9.9.9",
    frontVersion: OWN.runnerVersion,
  });
});
for (const field of ["pin", "integrityDigest"] as const) {
  test("X3b.06 a server " + field + " that differs is external-pin", async () => {
    await refused({ hello: helloOf({ [field]: "q".repeat(64) }) }, "external-pin", { field });
  });
}
test("X3b.06 the front's own recomputed digest differing is external-pin, before any upgrade", async () => {
  await refused(
    {},
    "external-pin",
    { field: "this front's own integrityDigest, recomputed at construction" },
    {
      over: { deps: { own: { ...OWN, recomputed: async () => "e".repeat(64) } } },
      upgrades: 0,
    },
  );
});
test("X3b.06 a loopback server without trustedLocalUsers is external-loopback", async () => {
  await refused({ hello: helloOf({ transport: "loopback" }) }, "external-loopback");
});
test("X3b.06 an uncontained server without the front's uncontained is external-uncontained", async () => {
  await refused(
    { hello: helloOf({ containment: { preset: "none", reach: "skip", uncontained: true } }) },
    "external-uncontained",
    { preset: "none", reach: "skip" },
  );
});
const inconsistent: [string, Partial<ExecutorHello["containment"]>][] = [
  ["uncontained false with reach skip", { reach: "skip", uncontained: false }],
  ["uncontained false with preset none", { preset: "none", uncontained: false }],
];
for (const [name, containment] of inconsistent) {
  test("X3b.06 " + name + " is external-hello", async () => {
    await refused({ hello: helloOf({ containment }) }, "external-hello");
  });
}
const outOfRange: [string, Partial<ExecutorHello>][] = [
  ["memoryLimitBytes 939524095", { memoryLimitBytes: 939_524_095 }],
  ["memoryLimitBytes 2818572289", { memoryLimitBytes: 2_818_572_289 }],
  ["maxOutputBytes 67108849", { maxOutputBytes: 67_108_849 }],
  ["maxOutputBytes 67108851", { maxOutputBytes: 67_108_851 }],
  ["maxComponentBytes 2097153", { maxComponentBytes: 2_097_153 }],
  ["maxComponentBytes 0", { maxComponentBytes: 0 }],
  ["maxMemoryBytes 65535", { maxMemoryBytes: 65_535 }],
  ["maxMemoryBytes 536870913", { maxMemoryBytes: 536_870_913 }],
];
for (const [name, over] of outOfRange) {
  test("X3b.06 " + name + " is external-hello", async () => {
    await refused({ hello: helloOf(over) }, "external-hello");
  });
}
test("X3b.06 an inRequest that refuses is external-global-scope, before any upgrade", async () => {
  await refused(
    {},
    "external-global-scope",
    { message: "no request here" },
    {
      over: { deps: { inRequest: () => ({ ok: false, message: "no request here" }) } },
      upgrades: 0,
    },
  );
});

// The review's case: carrier.ts can fail an upgrade without an HTTP status, and the text of external-upgrade needs one.
const statusless: [string, (init: never) => unknown, Record<string, unknown>][] = [
  ["a non-object", () => "nope", {}],
  ["null", () => null, {}],
  ["an object with no status", () => ({}), {}],
  ["a string status", () => ({ status: "200" }), {}],
  [
    "a 101 whose accept() throws",
    () =>
      upgraded({
        accept() {
          throw new Error("accept failed");
        },
        addEventListener() {},
        close() {},
      }),
    { status: 101 },
  ],
];
for (const [name, answer, values] of statusless) {
  test("X3b.06 an upgrade answer that is " + name + " is a refusal, not a throw", async () => {
    const clock = new FakeClock();
    const binding = fakeBinding(answer as never);
    const make = async () =>
      (await loadDriver()).createDriverWith(
        { binding, tenantKey: KEY },
        { clock, inRequest: () => ({ ok: true }), own: OWN },
      );
    const res = await settle(make());
    assert.equal(binding.calls.length, 1, "the binding was reached, so the intercept fired");
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.ok(
      res.error instanceof ExternalExecutorRefusedError,
      "a refusal, got " + String(res.error?.stack ?? res.error),
    );
    assert.equal(res.error.code, "external-upgrade");
    for (const [k, v] of Object.entries(values))
      assert.equal((res.error.refusal.values as any)[k], v);
    assert.doesNotMatch(res.error.message, /undefined|NaN/);
    if (values.status === undefined) {
      // Orchestrator ruling: no status is said as such, never as "status 0", and carries no detail.
      assert.match(res.error.message, /the binding answered the upgrade with no HTTP status(?!\w)/);
      assert.doesNotMatch(res.error.message, /with status|status 0/);
    } else {
      assert.match(res.error.message, /the binding answered the upgrade with status 101/);
    }
    assert.equal(res.error.message, externalRefusalText(res.error.refusal));
  });
}
test("X3b.06 a binding whose fetch throws, and one that rejects with a non-Error, are external-unreachable", async () => {
  for (const answer of [
    () => {
      throw new Error("sync boom");
    },
    () => Promise.reject(undefined),
  ]) {
    const binding = fakeBinding(answer as never);
    const res = await settle(
      (await loadDriver()).createDriverWith(
        { binding, tenantKey: KEY },
        { clock: new FakeClock(), inRequest: () => ({ ok: true }), own: OWN },
      ),
    );
    assert.equal(binding.calls.length, 1);
    assert.ok(!res.ok && res.error instanceof ExternalExecutorRefusedError, "a refusal");
    if (!res.ok) assert.equal(res.error.code, "external-unreachable");
  }
});

// ---- X3b.07 resolves ----

test("X3b.07 loopback with trustedLocalUsers resolves", async () => {
  await built(
    { hello: helloOf({ transport: "loopback" }) },
    { options: { trustedLocalUsers: true } },
  );
});
test("X3b.07 an uncontained server with uncontained: true resolves", async () => {
  const { driver } = await built(
    { hello: helloOf({ containment: { preset: "none", reach: "skip", uncontained: true } }) },
    { options: { uncontained: true } },
  );
  assert.equal(driver.containment.uncontained, true);
});
test("X3b.07 a contained server with uncontained: true resolves", async () => {
  await built({}, { options: { uncontained: true } });
});
test("X3b.07 the edges of check 7's ranges resolve", async () => {
  for (const over of [
    { memoryLimitBytes: 939_524_096, maxMemoryBytes: 65_536, maxComponentBytes: 1 },
    { memoryLimitBytes: 2_818_572_288, maxMemoryBytes: 536_870_912, maxComponentBytes: 2_097_152 },
  ]) {
    const { driver } = await built({ hello: helloOf(over) });
    assert.equal(driver.memoryLimitBytes, over.memoryLimitBytes);
  }
});

test("X3b.08 options with no tenantKey reject with a TypeError and make no upgrade", async () => {
  const r = rig();
  const { tenantKey: _drop, ...rest } = r.options;
  const res = await settle((await loadDriver()).createDriverWith(rest, r.deps));
  assert.ok(!res.ok && res.error instanceof TypeError, "a TypeError");
  assert.equal(r.server.upgrades.length, 0);
});

// ---- X3b.09 keyed tenant ----

test("X3b.09 a tenant other than anon is replaced by the keyed name", async () => {
  const tenant = "0123456789abcdef";
  const named = await tenantNamer(checkTenantKey(KEY))(tenant);
  const a = await built();
  assert.equal((await call(a.driver, { tree: { token: "t", tenant } })).ok, true);
  const sent = a.server.jobs[0]?.tree;
  assert.equal(sent?.tenant, named);
  assert.notEqual(sent?.tenant, tenant, "the core's tenant is not sent");
  const b = await built();
  await call(b.driver, { tree: { token: "t", tenant } });
  assert.equal(
    b.server.jobs[0]?.tree?.tenant,
    named,
    "a second driver with the same key sends the same value",
  );
  await call(a.driver, { tree: { token: "t2", tenant: "anon" } });
  assert.equal(a.server.jobs[1]?.tree?.tenant, "anon");
  await call(a.driver, { tree: { token: "t3" } });
  assert.equal(a.server.jobs[2]?.tree?.token, "t3");
  assert.notEqual(a.server.jobs[2]?.tree?.tenant, named);
  await call(a.driver, {});
  assert.equal(a.server.jobs[3]?.tree, undefined, "a tree is optional");
});

// ---- X3b.10 calls ----

test("X3b.10 invoke sends the deadline, http, heapBytes and correlationId as given", async () => {
  const { driver, server } = await built();
  const out = await call(driver, {
    deadlineMs: 12_345,
    http: true,
    heapBytes: 4_194_304,
    correlationId: "corr-1",
  });
  assert.equal(out.ok, true);
  const j = server.jobs[0];
  assert.equal(j?.op.k, "invoke");
  assert.equal((j?.op as { ms?: number } | undefined)?.ms, 12_345);
  assert.equal(j?.http, true);
  assert.equal(j?.heapBytes, 4_194_304);
  assert.equal(j?.correlationId, "corr-1");
});
for (const verb of ["validate", "compile"] as const) {
  test("X3b.10 " + verb + " runs under 10000 ms", async () => {
    const hold: ServerScript = { onJob: () => {} }; // the server never answers
    const { driver, clock, server } = await built(hold);
    const p = settle(
      verb === "validate"
        ? driver.validate("src", {})
        : driver.wasmVerbs.compile(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), {
            recompile: false,
          }),
    );
    await clock.advance(9_999);
    assert.equal(server.jobs.length, 1);
    assert.equal(server.jobs[0]?.op.k, verb);
    let done = false;
    void p.then(() => (done = true));
    await flush();
    assert.equal(done, false, "still waiting at 9999 ms");
    await clock.advance(5);
    const res = await p;
    assert.ok(
      res.ok && res.value.ok === false && res.value.error.code === "timeout",
      "timed out at 10000 ms",
    );
  });
}
test("X3b.10 wasmVerbs.invoke sends expectedSha256, fuel and memoryBytes", async () => {
  const { driver, server } = await built();
  const out = await driver.wasmVerbs.invoke(new Uint8Array([1]), new Uint8Array([2]), {
    deadlineMs: 5_000,
    expectedSha256: "ab".repeat(32),
    fuel: 1_000_000,
    memoryBytes: 1_048_576,
  });
  assert.equal(out.ok, true);
  const op = server.jobs[0]?.op as any;
  assert.equal(op.k, "wasm-invoke");
  assert.equal(op.expectedSha256, "ab".repeat(32));
  assert.equal(op.fuel, 1_000_000);
  assert.equal(op.memoryBytes, 1_048_576);
});
test("X3b.10 bad arguments answer host-error with front.ts's messages and open nothing", async () => {
  const { driver, server } = await built();
  const before = server.upgrades.length;
  const cases: [Record<string, unknown>, string][] = [
    [{ signal: "x" }, "signal must be an AbortSignal"],
    [
      { correlationId: "c".repeat(129) },
      "correlationId must be 1 to 128 printable ASCII characters",
    ],
    [{ tree: { token: 1 } }, "tree must be { token, tenant?, nested? }"],
  ];
  for (const [opts, message] of cases) {
    const out = await call(driver, opts);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "host-error");
    assert.equal(out.error.message, message);
  }
  const v = await driver.validate("src", { tree: { token: 1 } });
  assert.equal(v.error.message, "tree must be { token, tenant?, nested? }");
  assert.equal(server.upgrades.length, before, "no connection was opened");
});
test("X3b.10 an aborted signal answers aborted() and opens nothing", async () => {
  const { driver, server } = await built();
  const before = server.upgrades.length;
  const out = await call(driver, { signal: AbortSignal.abort() });
  assert.deepEqual(out, aborted());
  assert.equal(server.upgrades.length, before);
});

// ---- X3b.11 a restarted server ----

test("X3b.11 a server restarted with other facts answers SERVER_CHANGED, and with the same facts the call is ok", async () => {
  const script: ServerScript = {};
  const { driver } = await built(script);
  script.hello = helloOf({ containment: { preset: "uid" } });
  const out = await call(driver);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "unavailable");
  assert.equal(out.error.message, SERVER_CHANGED);
  assert.equal(out.error.retryAfterMs, undefined);
  script.hello = helloOf();
  assert.equal((await call(driver)).ok, true);
});

// ---- X3b.12 connect backoff ----

test("X3b.12 a failed connect backs the next calls off until 1000 ms pass", async () => {
  const script: ServerScript = {};
  const { driver, clock, server, events } = await built(script);
  script.upgrade = "reject";
  const first = await call(driver);
  assert.equal(first.error.code, "unavailable");
  assert.equal(first.error.message, CONNECT_FAILED);
  assert.equal(first.error.retryAfterMs, 1_000);
  const upgrades = server.upgrades.length;
  await clock.advance(10);
  const blocked = await call(driver);
  assert.equal(blocked.error.message, BACKING_OFF);
  assert.equal(blocked.error.retryAfterMs, 990);
  assert.equal(server.upgrades.length, upgrades, "a blocked call makes no upgrade");
  await clock.advance(990);
  script.upgrade = "ok";
  const seen = events.length;
  assert.equal((await call(driver)).ok, true);
  const during = events.slice(seen).map((e) => e.kind);
  assert.equal(
    during.filter((k) => k === "backoff-left").length,
    1,
    "backoff-left once, inside that call",
  );
  assert.equal(events.filter((e) => e.kind === "backoff-entered").length, 1);
});
test("X3b.12 a 503 starts no backoff", async () => {
  const script: ServerScript = {};
  const { driver, server } = await built(script);
  script.upgrade = 503;
  const full = await call(driver);
  assert.equal(full.error.message, SERVER_FULL);
  assert.equal(full.error.retryAfterMs, undefined);
  script.upgrade = "ok";
  const n = server.upgrades.length;
  assert.equal((await call(driver)).ok, true);
  assert.equal(server.upgrades.length, n + 1, "the next call upgraded");
});

// ---- X3b.13 close ----

test("X3b.13 after close() a call answers CLOSED and opens nothing", async () => {
  const { driver, server } = await built();
  await driver.close();
  const n = server.upgrades.length;
  const out = await call(driver);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "unavailable");
  assert.equal(out.error.message, CLOSED);
  assert.equal(server.upgrades.length, n);
});
test("X3b.13 a call in flight at close() completes ok", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const script: ServerScript = {
    onJob: async (conn: ServerConn) => {
      await gate;
      await conn.sendDone({ ok: true, value: BYTES }, "bytes");
      await conn.close();
    },
  };
  const { driver, server } = await built(script);
  const p = settle(call(driver));
  for (let i = 0; i < 20 && server.jobs.length === 0; i++) await flush();
  assert.equal(server.jobs.length, 1, "the job reached the server");
  await driver.close();
  release();
  const res = await p;
  assert.ok(res.ok && res.value.ok === true, "the in-flight call finished ok");
});

// ---- X3b.14 and X3b.15 nothing is exported yet, and the entry loads nothing from node: ----

test("X3b.14 no export and no entry reaches the external front", () => {
  const pkg = JSON.parse(readFileSync(PKG + "/package.json", "utf8")) as {
    exports: Record<string, unknown>;
  };
  assert.equal(Object.hasOwn(pkg.exports, "./workerd/external"), false);
  assert.equal(Object.hasOwn(pkg.exports, "./process/server"), false);
  for (const entry of ["src/index.ts", "src/workerd/index.ts", "src/node/index.ts"]) {
    const reached = importClosure(entry).files.filter(
      (f) => f.startsWith("src/external/") || f.startsWith("src/node/external/"),
    );
    assert.deepEqual(
      reached,
      [],
      entry + " imports nothing under src/external/ or src/node/external/",
    );
  }
});
test("X3b.15 the workerd entry's closure holds no node: or cloudflare: specifier", () => {
  const { files, specifiers } = importClosure("src/workerd/external.ts");
  assert.ok(files.includes("src/external/driver.ts"), "the entry reaches the driver");
  assert.deepEqual(
    specifiers.filter((s) => s.startsWith("node:") || s.startsWith("cloudflare:")),
    [],
  );
});
