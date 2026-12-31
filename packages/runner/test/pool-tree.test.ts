// The `tree` call option and `maxRunningPerKey` on the real pool and the in-process runner (ADR 0023 amendment 2026-12-04, #301).
// A malformed tree is the caller's bug: host-error before anything runs, on every driver. The queue discipline itself is in
// scheduler-fair.test.ts; the last test here shows it end to end on real workers. None of these touch the process executor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, fail, makeRunner, type ok, verb } from "./invoke-helpers.ts";
import { makePool, type Pool } from "./pool-helpers.ts";
import { fixture, type wasmVerbsOf } from "./wasm-contract.ts";

const D = 30_000;
// For calls judged by whether their tree was accepted: the first loads a build's modules, and a loaded machine stretches
// that past any figure. setTimeout's longest delay.
const NO_DEADLINE = 2_147_483_647;
const MiB = 1024 * 1024;
const HEX_A = "a1".repeat(8);
const HEX_B = "b2".repeat(8);

const BAD_TREES: [string, unknown][] = [
  ["a string", "tree"],
  ["an array", []],
  ["null", null],
  ["no members", {}],
  ["an empty token", { token: "", tenant: "anon" }],
  ["a token over 128 characters", { token: "x".repeat(129), tenant: "anon" }],
  ["a token with a newline", { token: "line\nbreak", tenant: "anon" }],
  ["an uppercase tenant", { token: "ok", tenant: "ANON" }],
  ["a tenant of 15 hex characters", { token: "ok", tenant: "a".repeat(15) }],
  ["a tenant of 65 hex characters", { token: "ok", tenant: "a".repeat(65) }],
  ["a non-hex tenant", { token: "ok", tenant: "g".repeat(16) }],
  ["nested as a string", { token: "ok", tenant: "anon", nested: "true" }],
  ["nested as a number", { token: "ok", tenant: "anon", nested: 1 }],
  ["nested as null", { token: "ok", tenant: "anon", nested: null }],
];
const GOOD_TREES: [string, unknown][] = [
  ["anon", { token: "t1", tenant: "anon" }],
  ["no tenant, read as anon", { token: "t0" }],
  ["hex", { token: "t2", tenant: HEX_A }],
  ["nested", { token: "t3", tenant: HEX_A, nested: true }],
  ["nested false", { token: "t4", tenant: HEX_A, nested: false }],
];

type Calls = {
  validate(s: string, o: { tree?: unknown }): Promise<ReturnType<typeof ok> | unknown>;
  invoke(s: string, i: Uint8Array, o: Record<string, unknown>): Promise<{ ok: boolean }>;
};
type Wasm = ReturnType<typeof wasmVerbsOf>;
const wasmCall = (artifact: { artifact: Uint8Array; artifactSha256: string }, o: object) =>
  ({
    expectedSha256: artifact.artifactSha256,
    fuel: 10_000_000_000,
    memoryBytes: 32 * MiB,
    deadlineMs: D,
    ...o,
  }) as never;

// Each of the four calls that take a tree, run with the given one, against a component that is otherwise valid so that only
// the tree can make a call fail.
async function allFour(d: { validate: unknown; invoke: unknown; wasmVerbs?: Wasm }, tree: unknown) {
  const calls = d as unknown as Calls;
  const v = d.wasmVerbs as Wasm;
  const built = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(built.ok, "the probe component did not compile");
  return {
    invoke: await calls.invoke(verb("return 1"), bytes(""), { deadlineMs: NO_DEADLINE, tree }),
    validate: await calls.validate("1", { tree }),
    compile: await v.compile(fixture("probe"), { recompile: false, tree } as never),
    wasmInvoke: await v.invoke(
      built.value.artifact,
      new Uint8Array([9]),
      wasmCall(built.value, { tree, deadlineMs: NO_DEADLINE }),
    ),
  } as Record<string, { ok: boolean; error?: { code: string; minted: boolean } }>;
}

function expectHostError(label: string, res: Awaited<ReturnType<typeof allFour>>) {
  for (const [call, o] of Object.entries(res)) {
    assert.equal(o.ok, false, label + ": " + call + " accepted a malformed tree");
    assert.equal(o.error?.code, "host-error", label + ": " + call);
    assert.equal(o.error?.minted, true, label + ": " + call + " is the host's, so minted");
  }
}

test("pool tree: a malformed tree is host-error on invoke, validate, compile and wasm invoke", {
  timeout: 600_000, // a worker that never answers fails here by name
}, async () => {
  const p = (await makePool({ size: 1 })) as unknown as Pool & { wasmVerbs: Wasm };
  try {
    for (const [label, tree] of BAD_TREES) expectHostError(label, await allFour(p, tree));
  } finally {
    await p.close();
  }
});

test("pool tree: a well-formed tree is accepted on all four calls (anon, hex, nested)", {
  timeout: 600_000, // a worker that never answers fails here by name
}, async () => {
  const p = (await makePool({ size: 1 })) as unknown as Pool & { wasmVerbs: Wasm };
  try {
    for (const [label, tree] of GOOD_TREES) {
      for (const [call, o] of Object.entries(await allFour(p, tree)))
        assert.equal(o.ok, true, label + ": " + call + " " + JSON.stringify(o));
    }
  } finally {
    await p.close();
  }
});

test("in-process tree: a malformed tree is host-error on every call, so a core bug shows on every driver", async () => {
  const r = await makeRunner();
  try {
    for (const [label, tree] of BAD_TREES) expectHostError(label, await allFour(r as never, tree));
  } finally {
    await r.close();
  }
});

test("in-process tree: a well-formed tree is checked and otherwise ignored", async () => {
  const r = await makeRunner();
  try {
    for (const [label, tree] of GOOD_TREES) {
      for (const [call, o] of Object.entries(await allFour(r as never, tree)))
        assert.equal(o.ok, true, label + ": " + call + " " + JSON.stringify(o));
    }
  } finally {
    await r.close();
  }
});

test("pool tree: a maxRunningPerKey that is not a number is a TypeError and one outside 1..size a RangeError from createPool; 1..size is accepted", async () => {
  const refused = async (o: Parameters<typeof makePool>[0] & { maxRunningPerKey?: unknown }) => {
    let pool: Pool | undefined;
    let err: unknown;
    try {
      pool = await makePool(o as never);
    } catch (e) {
      err = e;
    }
    await pool?.close();
    return err;
  };
  const bad: [string, object, ErrorConstructor][] = [
    ["0", { maxRunningPerKey: 0 }, RangeError],
    ["-1", { maxRunningPerKey: -1 }, RangeError],
    ["1.5", { maxRunningPerKey: 1.5 }, RangeError],
    ["NaN", { maxRunningPerKey: Number.NaN }, RangeError],
    ["size + 1", { size: 2, maxRunningPerKey: 3 }, RangeError],
    ["a string", { maxRunningPerKey: "1" }, TypeError],
    ["null", { maxRunningPerKey: null }, TypeError],
  ];
  for (const [label, o, type] of bad) {
    const err = await refused(o);
    assert.ok(err instanceof type, "maxRunningPerKey " + label + " gave " + String(err));
  }
  for (const o of [
    { size: 2, maxRunningPerKey: 1 },
    { size: 2, maxRunningPerKey: 2 },
    { size: 3 },
  ]) {
    assert.equal(await refused(o), undefined, "a valid " + JSON.stringify(o) + " was refused");
  }
});

const invokeAny = (p: Pool, o: object) =>
  (p.invoke as (...a: unknown[]) => Promise<{ ok: boolean; error?: { code: string } }>)(
    verb("return 'b'"),
    bytes(""),
    o,
  );
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Two spinning calls of one tenant at size 2 must not take both places (#301). Real workers; the spin ends by abort, so no
// test waits on its deadline.
test("pool tree: with two spinning calls of one tenant at size 2, another tenant's call still runs", async () => {
  const p = await makePool({ size: 2 });
  const ac = new AbortController();
  try {
    await Promise.all([1, 2].map(() => p.invoke(verb("return 1"), bytes(""), { deadlineMs: D })));
    await nap(500); // both workers up
    const spin = (token: string, o: object) =>
      (p.invoke as (...a: unknown[]) => Promise<{ ok: boolean }>)(verb("for (;;) {}"), bytes(""), {
        tree: { token, tenant: HEX_A },
        ...o,
      });
    let spin1Done = false;
    const s1 = spin("spin-1", { deadlineMs: 2_500 }).then((o) => {
      spin1Done = true;
      return o;
    });
    const s2 = spin("spin-2", { deadlineMs: 30_000, signal: ac.signal });
    await nap(300); // spin-1 is on a worker
    const other = await invokeAny(p, { tree: { token: "b-1", tenant: HEX_B }, deadlineMs: 1_500 });
    assert.equal(
      spin1Done,
      false,
      "spin-1 ended before the other tenant's call: the test proved nothing",
    );
    assert.ok(
      other.ok,
      "the other tenant's call waited behind one tenant's spins: " + JSON.stringify(other),
    );
    ac.abort();
    assert.equal(fail((await s2) as never).code, "timeout");
    assert.equal(fail((await s1) as never).code, "timeout");
  } finally {
    ac.abort(); // a failed assertion must not leave the queued spin to run out its 30 s
    await p.close();
  }
});

// validate, compile and wasm invoke each hand the tree to the scheduler: a second root of a tenant that already holds its
// share waits, while another tenant's call of the same kind runs on the free place. With no tree passed the second root
// would take that place and finish. The calls are judged by the order they end in, which no machine speed changes.
test("pool tree: validate, compile and wasm invoke pass the tree, so a tenant's second root waits and another tenant's runs", async () => {
  const p = (await makePool({ size: 2 })) as unknown as Pool & { wasmVerbs: Wasm };
  const ac = new AbortController();
  const seconds: AbortController[] = [];
  try {
    await Promise.all([1, 2].map(() => p.invoke(verb("return 1"), bytes(""), { deadlineMs: D })));
    const built = await p.wasmVerbs.compile(fixture("probe"), { recompile: false });
    assert.ok(built.ok, "the probe component did not compile");
    const art = built.value;
    const kinds: Record<string, (tree: object, signal?: AbortSignal) => Promise<{ ok: boolean }>> =
      {
        validate: (tree, signal) =>
          (p.validate as (s: string, o: object) => Promise<{ ok: boolean }>)("1", { tree, signal }),
        compile: (tree, signal) =>
          p.wasmVerbs.compile(fixture("probe"), { recompile: false, tree, signal } as never),
        wasmInvoke: (tree, signal) =>
          p.wasmVerbs.invoke(art.artifact, new Uint8Array([9]), wasmCall(art, { tree, signal })),
      };
    // Control: each kind succeeds with a tree when nothing else runs.
    for (const [name, call] of Object.entries(kinds))
      assert.ok(
        (await call({ token: "ctl-" + name, tenant: HEX_A })).ok,
        name + " failed with nothing else running",
      );
    let spinDone = false;
    const spin = (p.invoke as (...a: unknown[]) => Promise<{ ok: boolean }>)(
      verb("for (;;) {}"),
      bytes(""),
      { tree: { token: "spin", tenant: HEX_A }, deadlineMs: 30_000, signal: ac.signal },
    ).then((o) => {
      spinDone = true;
      return o;
    });
    // The spin holds A's whole share; it counts toward it from submission, before it reaches a worker.
    for (const [name, call] of Object.entries(kinds)) {
      // The second root is submitted first, in this turn, so without its tree it would reach the free place first and
      // the other tenant's call would end after it.
      const c = new AbortController();
      seconds.push(c);
      let secondDone = false;
      const second = call({ token: "a2-" + name, tenant: HEX_A }, c.signal).then((o) => {
        secondDone = true;
        return o;
      });
      // Two of the other tenant's calls in a row: a second root let go when the first one ends would still end first.
      for (const k of [1, 2]) {
        const other = await call({ token: "b" + k + "-" + name, tenant: HEX_B });
        assert.ok(other.ok, name + ": another tenant's call failed: " + JSON.stringify(other));
      }
      assert.equal(
        spinDone,
        false,
        name + ": the spin ended first, so the other tenant's call may have waited behind it",
      );
      assert.equal(
        secondDone,
        false,
        name + ": a second root of the tenant at its share ran: the pool did not pass the tree",
      );
      c.abort();
      assert.equal(
        fail((await second) as never).code,
        "timeout",
        name + ": the second root should end on its abort",
      );
    }
    ac.abort();
    assert.equal(fail((await spin) as never).code, "timeout");
  } finally {
    ac.abort();
    for (const c of seconds) c.abort();
    await p.close();
  }
});

// On the real pool (#593): close() waits for the job's executor to end, not for a held nested outcome whose
// compose import (the core's store call) never returns. The test releases the import in finally so a red run ends.
test("pool tree: close() resolves while a nested call's compose import never returns, and the outcome is still held", {
  timeout: 60_000,
}, async () => {
  const p = await makePool({ size: 1, maxWorkers: 1 });
  let release!: () => void;
  const never = new Promise<void>((r) => (release = r));
  let out: Awaited<ReturnType<Pool["invoke"]>> | undefined;
  let closed = false;
  let entered!: () => void;
  const inImport = new Promise<void>((r) => (entered = r));
  const DEADLINE_MS = 5000; // room for a slow worker start: the import must be running when the deadline comes
  try {
    const started = performance.now();
    const call = p.invoke(verb("return compose('v', '')"), bytes(""), {
      deadlineMs: DEADLINE_MS,
      tree: { token: "held-close", tenant: HEX_A, nested: true },
      imports: {
        compose: {
          invoke: async () => {
            entered();
            await never;
            return bytes("v");
          },
        },
      },
    } as never);
    void call.then((o) => (out = o));
    await Promise.race([inImport, call]);
    assert.equal(out, undefined, "setup: the call ended before it reached its compose import");
    // past the call's own deadline: it is killed, its outcome held
    await new Promise((r) =>
      setTimeout(r, Math.max(0, DEADLINE_MS + 700 - (performance.now() - started))),
    );
    void p.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 7000)); // past the executors' end bound
    assert.equal(closed, true, "close() is still pending while the held import runs");
    assert.equal(out, undefined, "close() delivered the held outcome before its import returned");
  } finally {
    release();
    await p.close();
  }
});

// On the real pool (#646): the compose import's signal aborts when the frame ends while the import is open.
test("pool tree: a nested call ended while composing aborts the signal its compose import was given", {
  timeout: 60_000,
}, async () => {
  const p = await makePool({ size: 1, maxWorkers: 1 });
  const ac = new AbortController();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let entered!: (s: unknown) => void;
  const inImport = new Promise<unknown>((r) => (entered = r));
  try {
    const call = p.invoke(verb("return compose('v', '')"), bytes(""), {
      deadlineMs: NO_DEADLINE,
      signal: ac.signal,
      tree: { token: "held-signal", tenant: HEX_A, nested: true },
      imports: {
        compose: {
          invoke: async (_v: string, _i: Uint8Array, c: { signal?: unknown }) => {
            entered(c.signal);
            await held;
            return bytes("v");
          },
        },
      },
    } as never);
    const signal = await inImport;
    assert.ok(signal instanceof AbortSignal, "compose was given no signal");
    assert.equal(signal.aborted, false);
    const aborted = new Promise<void>((r) => signal.addEventListener("abort", () => r()));
    ac.abort();
    await aborted;
    release();
    assert.equal(fail((await call) as never).code, "timeout");
  } finally {
    release();
    ac.abort();
    await p.close();
  }
});
