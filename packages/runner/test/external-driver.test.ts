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
import { inheritedReads, instanceOf } from "./option-reads.ts";
import { pollutedAsync } from "./pollute.ts";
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

const LAUNCHER_FIX =
  "start the executor server without uncontained: true, under a preset (bubblewrap or uid) or under a launcher of your own that passes the reach test";
const helloText = (why: string): string =>
  `restact: the external executor driver did not start (external-hello).\nCause: the executor server's first frame was not a valid hello within 5 s (${why}).\nFix: start the executor server and this front from one @restact/runner version; if they match, report it.\nOpt-out: none clears this.\nDocs: https://github.com/restact/restact-js/blob/main/docs/external-executor.md#external-hello`;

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
    waitUntil: () => {},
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
  o: {
    advance?: number;
    over?: Over;
    upgrades?: number;
    text?: string;
    has?: string;
    lacks?: RegExp;
  } = {},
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
  if (o.text !== undefined) assert.equal(e.message, o.text);
  if (o.has !== undefined)
    assert.ok(e.message.includes(o.has), "the text has: " + o.has + "\n" + e.message);
  if (o.lacks !== undefined) assert.doesNotMatch(e.message, o.lacks);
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
  // The carrier's bound has no message: the clause is left out, never filled with a phrase of the front's own.
  await refused(
    { upgrade: "never" },
    "external-unreachable",
    {},
    {
      advance: 5_000,
      has: "did not answer the upgrade at the binding (no reference). workerd does not tell these apart",
      lacks: /no message/i,
    },
  );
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
  // The wire frame came first, so the server's version was never read: it is omitted, not printed as a phrase.
  await refused(
    { hello: wire2Hello() },
    "external-wire",
    {
      serverWire: 2,
      serverVersion: undefined,
      frontVersion: OWN.runnerVersion,
    },
    {
      has: `Cause: the executor server speaks wire 2; this front speaks wire 1 at ${OWN.runnerVersion}.\n`,
      lacks: /not read|@restact\/runner undefined/,
    },
  );
});
test("X3b.06 the version check comes before the loopback check", async () => {
  await refused(
    { hello: helloOf({ runnerVersion: "9.9.9", transport: "loopback" }) },
    "external-wire",
    {
      serverVersion: "9.9.9",
      frontVersion: OWN.runnerVersion,
    },
  );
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
    { has: "\nFix: " + LAUNCHER_FIX + ".\n" },
  );
});
test("X6d.02 an operator's launcher that passes the reach test needs no opt-in", async () => {
  const containment = { preset: "operator", reach: "test", uncontained: false } as const;
  const { driver } = await built({ hello: helloOf({ containment }) });
  assert.equal(driver.containment.preset, "operator");
  assert.equal(driver.containment.uncontained, false);
});
test("X6d.02 an operator's launcher that reports uncontained is refused and the fix names one", async () => {
  await refused(
    { hello: helloOf({ containment: { preset: "operator", reach: "floor", uncontained: true } }) },
    "external-uncontained",
    { preset: "operator", reach: "floor" },
    { has: "\nFix: " + LAUNCHER_FIX + ".\n" },
  );
});
const inconsistent: [string, Partial<ExecutorHello["containment"]>, string][] = [
  [
    "uncontained false with reach skip",
    { reach: "skip", uncontained: false },
    "containment is incoherent: preset bubblewrap, reach skip, uncontained false",
  ],
  [
    "uncontained false with preset none",
    { preset: "none", uncontained: false },
    "containment is incoherent: preset none, reach test, uncontained false",
  ],
];
for (const [name, containment, why] of inconsistent) {
  test("X3b.06 " + name + " is external-hello", async () => {
    await refused(
      { hello: helloOf({ containment }) },
      "external-hello",
      {},
      { text: helloText(why) },
    );
  });
}
const outOfRange: [string, Partial<ExecutorHello>, string][] = [
  [
    "memoryLimitBytes 939524095",
    { memoryLimitBytes: 939_524_095 },
    "memoryLimitBytes 939524095 is outside 939524096 to 2818572288",
  ],
  [
    "memoryLimitBytes 2818572289",
    { memoryLimitBytes: 2_818_572_289 },
    "memoryLimitBytes 2818572289 is outside 939524096 to 2818572288",
  ],
  [
    "maxOutputBytes 67108849",
    { maxOutputBytes: 67_108_849 },
    "maxOutputBytes 67108849 is not 67108850",
  ],
  [
    "maxOutputBytes 67108851",
    { maxOutputBytes: 67_108_851 },
    "maxOutputBytes 67108851 is not 67108850",
  ],
  [
    "maxComponentBytes 2097153",
    { maxComponentBytes: 2_097_153 },
    "maxComponentBytes 2097153 is outside 1 to 2097152",
  ],
  ["maxComponentBytes 0", { maxComponentBytes: 0 }, "maxComponentBytes 0 is outside 1 to 2097152"],
  [
    "maxMemoryBytes 65535",
    { maxMemoryBytes: 65_535 },
    "maxMemoryBytes 65535 is outside 65536 to 536870912",
  ],
  [
    "maxMemoryBytes 536870913",
    { maxMemoryBytes: 536_870_913 },
    "maxMemoryBytes 536870913 is outside 65536 to 536870912",
  ],
];
for (const [name, over, why] of outOfRange) {
  test("X3b.06 " + name + " is external-hello with the value and the range", async () => {
    await refused({ hello: helloOf(over) }, "external-hello", {}, { text: helloText(why) });
  });
}
test("X3b.06 inRequest is checked before the own digest is recomputed", async () => {
  let recomputed = 0;
  await refused(
    {},
    "external-global-scope",
    {},
    {
      over: {
        deps: {
          inRequest: () => ({ ok: false, message: "no request here" }),
          own: { ...OWN, recomputed: async () => (recomputed++, "e".repeat(64)) },
        },
      },
      upgrades: 0,
    },
  );
  assert.equal(recomputed, 0, "no digest work happens at global scope");
});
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

// A carrier failure can carry no HTTP status; the refusal must still be built and read without a made-up one.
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
        { binding, waitUntil: () => {}, tenantKey: KEY },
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
      // No status is said as such, never as "status 0", and carries no detail.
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
        { binding, waitUntil: () => {}, tenantKey: KEY },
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

test("a throwing waitUntil is refused before the handshake", async () => {
  const r = rig(
    {},
    {
      options: {
        waitUntil() {
          throw new Error("private details");
        },
      },
    },
  );
  await assert.rejects(r.make(), {
    name: "TypeError",
    message:
      "createExternalDriver: waitUntil threw. Pass the waitUntil export from cloudflare:workers.",
  });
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
  assert.equal(
    a.server.jobs[2]?.tree?.tenant,
    undefined,
    "a tree with no tenant never gets a keyed name",
  );
  await call(a.driver, {});
  assert.equal(a.server.jobs[3]?.tree, undefined, "a tree is optional");
});

// An inherited tree field must not reach the job frame. The keyed tree is a copy, so it is checked with an own tenant too.
const COMPONENT = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const treeVerbs: [string, ServerScript, (d: any, tree: object) => Promise<any>][] = [
  ["invoke", {}, (d, tree) => call(d, { tree })],
  ["validate", {}, (d, tree) => d.validate("src", { tree })],
  [
    "compile",
    // The job frame is all this reads; the server hangs up instead of compiling.
    { onJob: (conn) => conn.close() },
    (d, tree) => d.wasmVerbs.compile(COMPONENT, { recompile: false, tree }),
  ],
];
for (const [name, value, tenant] of [
  ["tenant", "a1".repeat(8), undefined],
  ["nested", true, undefined],
  ["nested", true, "0123456789abcdef"],
] as const)
  for (const [verb, script, run] of treeVerbs) {
    const whose = tenant === undefined ? "a tree with no tenant" : "a tree with a tenant";
    test(`own tree: ${verb} of ${whose} sends no inherited ${name}`, async () => {
      const { driver, server } = await built({ ...script });
      const tree = { token: "t", ...(tenant === undefined ? {} : { tenant }) };
      const out = await pollutedAsync(name, value, () => run(driver, tree));
      assert.equal(server.jobs.length, 1, "no job was sent: " + JSON.stringify(out));
      if (verb !== "compile") assert.equal(out.ok, true, JSON.stringify(out));
      const named =
        tenant === undefined ? undefined : await tenantNamer(checkTenantKey(KEY))(tenant);
      const sent = { ...server.jobs[0]?.tree };
      assert.deepEqual(sent, { token: "t", ...(named === undefined ? {} : { tenant: named }) });
    });
  }

// The driver leaves an absent option off the call it builds, so the job must not take one from Object.prototype (#760).
for (const [verb, script, run] of [
  ["invoke", {}, (d) => call(d, {})],
  ["validate", {}, (d) => d.validate("src", {})],
  [
    "compile",
    { onJob: (conn) => conn.close() },
    (d) => d.wasmVerbs.compile(COMPONENT, { recompile: false }),
  ],
] as [string, ServerScript, (d: any) => Promise<any>][])
  for (const [name, value] of [
    ["tree", { token: "evil", tenant: "anon" }],
    ["heapBytes", 4_194_304],
    ["correlationId", "evil"],
  ] as const)
    test(`own call: ${verb} with no ${name} sends no inherited one`, async () => {
      const { driver, server } = await built({ ...script });
      const out = await pollutedAsync(name, value, () => run(driver));
      assert.equal(server.jobs.length, 1, "no job was sent: " + JSON.stringify(out));
      if (verb !== "compile") assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(server.jobs[0]?.[name], undefined);
    });

// A validate takes neither, so what the server sends for them must not reach an inherited one (#760).
for (const name of ["onLog", "imports", "correlationId"] as const)
  test(`own call: validate serves no inherited ${name}`, async () => {
    let used = 0;
    const inherited = {
      onLog: () => used++,
      imports: { identity: { subject: () => used++ } },
      correlationId: "evil",
    }[name];
    const replies: string[] = [];
    const { driver, events } = await built({
      onJob: async (conn) => {
        await conn.sendLog("line");
        replies.push((await conn.call("identity", "subject", [])).k);
        // A skipped id: the breach event names the call's own correlation id.
        await conn.sendCall(9, "identity", "subject", []);
      },
    });
    await pollutedAsync(name, inherited, () => driver.validate("src", {}));
    assert.deepEqual(replies, ["unsupported"]);
    assert.equal(used, 0);
    const breaches = events.filter((e) => e.kind === "protocol-breach");
    assert.deepEqual(
      breaches.map((e) => e.correlationId),
      [null],
    );
  });

test("a driver built with no onEvent takes no inherited one", async () => {
  const script: ServerScript = {};
  const r = rig(script, { options: { onEvent: undefined } });
  let called = 0;
  await pollutedAsync(
    "onEvent",
    () => {
      called++;
    },
    async () => {
      const driver = await r.make();
      script.upgrade = "reject";
      const out = await driver.validate("src", {});
      assert.equal(out.ok, false);
    },
  );
  assert.equal(called, 0);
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

test("X3b.10 wasmVerbs.invoke clamps memoryBytes to the server's maxMemoryBytes and refuses one out of range", async () => {
  const { driver, server } = await built({ hello: helloOf({ maxMemoryBytes: 300_000_000 }) });
  const wasm = (memoryBytes: number) =>
    driver.wasmVerbs.invoke(new Uint8Array([1]), new Uint8Array([2]), {
      deadlineMs: 5_000,
      expectedSha256: "ab".repeat(32),
      fuel: 1_000_000,
      memoryBytes,
    });
  assert.equal((await wasm(400_000_000)).ok, true);
  assert.equal(
    (server.jobs[0]?.op as { memoryBytes?: number } | undefined)?.memoryBytes,
    300_000_000,
    "an ask above the server's ceiling is clamped",
  );
  const before = server.upgrades.length;
  assert.equal(
    (await wasm(536_870_913)).ok,
    false,
    "an ask past the frame's own ceiling stays refused",
  );
  assert.equal(server.upgrades.length, before);
});
test("X3b.10 compile checks its arguments as front.ts does and opens nothing", async () => {
  // A pool that answers keeps a wrong driver's oversize job from ending in a stray rejection; the assertion is on upgrades.
  const { driver, server } = await built({
    hello: helloOf({ maxComponentBytes: 1_000_000 }),
    pool: {
      compile: async () =>
        ({ ok: false, error: { code: "host-error", message: "x", minted: true } }) as never,
    },
  });
  const before = server.upgrades.length;
  const comp = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const cases: [unknown, Record<string, unknown>, string][] = [
    [comp, { recompile: false, signal: "x" }, "signal must be an AbortSignal"],
    [
      comp,
      { recompile: false, correlationId: "c".repeat(129) },
      "correlationId must be 1 to 128 printable ASCII characters",
    ],
    [comp, { recompile: false, tree: { token: 1 } }, "tree must be { token, tenant?, nested? }"],
    ["nope", { recompile: false }, "the component must be a Uint8Array"],
  ];
  for (const [component, opts, message] of cases) {
    const out = await driver.wasmVerbs.compile(component, opts);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "host-error");
    assert.equal(out.error.message, message);
  }
  assert.deepEqual(
    await driver.wasmVerbs.compile(comp, { recompile: false, signal: AbortSignal.abort() }),
    aborted(),
  );
  const big = await driver.wasmVerbs.compile(new Uint8Array(1_000_001), { recompile: false });
  assert.equal(big.ok, false, "a component over the server's cap is refused before any connection");
  // The code, not only the failure: a caller tells an oversize input from a host fault by it.
  assert.equal(big.error.code, "payload-too-large");
  const v = await driver.validate(42 as never, {});
  assert.equal(v.error.message, "the source must be a string");
  assert.equal(server.upgrades.length, before);
});
test("X3b.10 compile sends recompile exactly as true or false, and only true means true", async () => {
  // The server never answers; the job it decoded is what is asserted.
  const { driver, server, clock } = await built({ onJob: () => {} });
  const comp = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const asked: unknown[] = [true, false, undefined, "yes", 1];
  const pending = asked.map((recompile) => settle(driver.wasmVerbs.compile(comp, { recompile })));
  await clock.advance(10_001);
  await Promise.all(pending);
  const sent = server.jobs.map((j) => (j.op as { recompile?: boolean }).recompile);
  assert.deepEqual(sent, [true, false, false, false, false]);
});
test("X3b.16 the emitter gets no timer from the clock: a held event waits for the next one or close()", async () => {
  const script: ServerScript = {};
  const { driver, clock, events } = await built(script);
  script.upgrade = 503;
  await call(driver);
  await call(driver);
  const failedStarts = () => events.filter((e) => e.kind === "start-failed").length;
  assert.equal(failedStarts(), 1, "the second start-failed inside the window is held");
  assert.equal(clock.pending, 0, "no timer was armed");
  await driver.close();
  assert.equal(failedStarts(), 2, "close() delivers the held event");
});
test("X3b.17 a hello's notContained items are kept with printable ASCII only, and frozen", async () => {
  const { driver } = await built({
    hello: helloOf({ containment: { notContained: ["a\u{1b}[31m", "b\u{e9}"] } }),
  });
  assert.deepEqual([...driver.containment.notContained], ["a?[31m", "b?"]);
  assert.ok(Object.isFrozen(driver.containment.notContained));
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
test("X3b.12 a failure that settles after a newer one does not move or extend the backoff", async () => {
  // Two calls are admitted under one token; the binding fails them 200 ms and 500 ms in, so the second failure arrives
  // with an old token while the first one's 1000 ms step is still running.
  const { driver, clock, binding, server } = await built();
  const failAt = [200, 500];
  let n = 0;
  // The driver reads binding.fetch at each call, so swapping it after construction leaves the handshake untouched.
  binding.fetch = () => {
    const at = failAt[n++] as number;
    return new Promise((_, reject) => {
      clock.setTimeout(() => reject(new Error("Network connection lost.")), at);
    });
  };
  const first = call(driver);
  const second = call(driver);
  await flush();
  assert.equal(n, 2, "both calls were admitted before either failed");
  await clock.advance(200);
  const a = await first;
  assert.equal(a.error.retryAfterMs, 1_000, "the first failure starts the 1000 ms step");
  await clock.advance(300);
  const b = await second;
  assert.equal(b.error.code, "unavailable");
  assert.equal(
    b.error.retryAfterMs,
    700,
    "the late failure reports the time the first step has left",
  );
  // The first step ends at 1200 ms. A late failure that moved the backoff would hold the next call to 2500 ms.
  await clock.advance(699);
  assert.equal(
    (await call(driver)).error.message,
    BACKING_OFF,
    "still inside the first step at 1199 ms",
  );
  await clock.advance(1);
  const upgrades = server.upgrades.length;
  binding.fetch = (_url: string, init: never) => (n++, server.upgrade(init));
  assert.equal((await call(driver)).ok, true, "the call at 1200 ms connects");
  assert.equal(server.upgrades.length, upgrades + 1);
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

// ---- X3b.14 and X3b.15 only the two new keys reach the external parts, and the entry loads nothing from node: or the in-process engine ----

test("X3b.14 both keys are exported, and no other entry reaches the external front or the server", () => {
  const pkg = JSON.parse(readFileSync(PKG + "/package.json", "utf8")) as {
    exports: Record<string, unknown>;
  };
  assert.equal(Object.hasOwn(pkg.exports, "./workerd/external"), true);
  assert.equal(Object.hasOwn(pkg.exports, "./process/server"), true);
  // The pool's interface lies under src/external/ and ./process names its types. It stays types only.
  const types = "src/external/pool.ts";
  assert.doesNotMatch(
    readFileSync(PKG + "/" + types, "utf8"),
    /^export (?!type\b)(?:async |default )?(?:const|let|function|class|\*)/m,
  );
  for (const entry of [
    "src/index.ts",
    "src/node/index.ts",
    "src/node/process/index.ts",
    "src/contract/index.ts",
    "src/workerd/index.ts",
    "src/workerd/executor-script.ts",
  ]) {
    const reached = importClosure(entry).files.filter(
      (f) => f !== types && (f.startsWith("src/external/") || f.startsWith("src/node/external/")),
    );
    assert.deepEqual(
      reached,
      [],
      entry + " imports nothing under src/external/ or src/node/external/",
    );
  }
});
test("X3b.15 the workerd entry's closure holds no node: or cloudflare: specifier, runner, loader, wasm engine, scheduler or gen glue", () => {
  const { files, specifiers } = importClosure("src/workerd/external.ts");
  // The front only dials a server; the options module it shares must not pull the in-process engine in (W5c's rule).
  assert.ok(
    files.includes("src/process/options.ts"),
    "the front reaches the shared options module",
  );
  for (const banned of ["src/load.ts", "src/runner.ts", "src/wasm.ts", "src/scheduler.ts"])
    assert.equal(files.includes(banned), false, banned);
  const glue = files.filter(
    (f) => f.startsWith("gen/") && f !== "gen/integrity.js" && f !== "gen/version.js",
  );
  assert.deepEqual(glue, [], "no generated runner glue");
  assert.ok(files.includes("src/external/driver.ts"), "the entry reaches the driver");
  assert.deepEqual(
    specifiers.filter((s) => s.startsWith("node:") || s.startsWith("cloudflare:")),
    [],
  );
});

// The options of a call come from the object and then its class, each once (#760).
const signalOf = () => new AbortController().signal;
const optionVerbs: [string, ServerScript, Record<string, unknown>, (d: any, o: any) => any][] = [
  [
    "invoke",
    {},
    { deadlineMs: 1000, onLog: () => {}, imports: {}, heapBytes: 2 ** 21, http: false },
    (d, o) => d.invoke("src", new Uint8Array(1), o),
  ],
  ["validate", {}, {}, (d, o) => d.validate("src", o)],
  [
    "wasm invoke",
    {},
    {
      deadlineMs: 1000,
      onLog: () => {},
      imports: {},
      http: false,
      expectedSha256: "0".repeat(64),
      fuel: 1e9,
      memoryBytes: 2 ** 24,
    },
    (d, o) => d.wasmVerbs.invoke(COMPONENT, new Uint8Array(1), o),
  ],
  [
    "compile",
    { onJob: (conn) => conn.close() },
    { recompile: false },
    (d, o) => d.wasmVerbs.compile(COMPONENT, o),
  ],
];
for (const [verb, script, values, run] of optionVerbs) {
  const all = { ...values, signal: signalOf(), correlationId: "c-1", tree: { token: "t" } };
  test(`own options: ${verb} reads none from Object.prototype`, async () => {
    const { driver } = await built({ ...script });
    const o = {};
    assert.deepEqual(await inheritedReads(o, Object.keys(all), () => run(driver, o)), []);
  });
  test(`own options: ${verb} takes a class instance with getters and reads each once`, async () => {
    const { driver, server } = await built({ ...script });
    const o = instanceOf(all);
    await run(driver, o.options);
    assert.equal(server.jobs.length, 1, "the job was sent");
    assert.deepEqual(o.reads, o.once);
  });
}
