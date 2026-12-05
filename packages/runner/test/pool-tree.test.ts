// The `tree` call option and `maxRunningPerKey` on the real pool and the in-process runner (ADR 0023 amendment 2026-12-04, #301).
// A malformed tree is the caller's bug: host-error before anything runs, on every driver. The queue discipline itself is in
// scheduler-fair.test.ts; the last test here shows it end to end on real workers. None of these touch the process executor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, fail, makeRunner, ok, verb } from "./invoke-helpers.ts";
import { makePool, type Pool } from "./pool-helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

const D = 30_000;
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
  ["no tenant", { token: "ok" }],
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
    invoke: await calls.invoke(verb("return 1"), bytes(""), { deadlineMs: D, tree }),
    validate: await calls.validate("1", { tree }),
    compile: await v.compile(fixture("probe"), { recompile: false, tree } as never),
    wasmInvoke: await v.invoke(
      built.value.artifact,
      new Uint8Array([9]),
      wasmCall(built.value, { tree }),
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

test("pool tree: a malformed tree is host-error on invoke, validate, compile and wasm invoke", async () => {
  const p = (await makePool({ size: 1 })) as unknown as Pool & { wasmVerbs: Wasm };
  try {
    for (const [label, tree] of BAD_TREES) expectHostError(label, await allFour(p, tree));
  } finally {
    await p.close();
  }
});

test("pool tree: a well-formed tree is accepted on all four calls (anon, hex, nested)", async () => {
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

test("pool tree: maxRunningPerKey outside 1..size is a RangeError from createPool, and 1..size is accepted", async () => {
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
  const bad: [string, object][] = [
    ["0", { maxRunningPerKey: 0 }],
    ["-1", { maxRunningPerKey: -1 }],
    ["1.5", { maxRunningPerKey: 1.5 }],
    ["NaN", { maxRunningPerKey: Number.NaN }],
    ["size + 1", { size: 2, maxRunningPerKey: 3 }],
    ["a string", { maxRunningPerKey: "1" }],
    ["null", { maxRunningPerKey: null }],
  ];
  for (const [label, o] of bad) {
    const err = await refused(o);
    assert.ok(err instanceof RangeError, "maxRunningPerKey " + label + " gave " + String(err));
  }
  for (const o of [
    { size: 2, maxRunningPerKey: 1 },
    { size: 2, maxRunningPerKey: 2 },
    { size: 3 },
  ]) {
    assert.equal(await refused(o), undefined, "a valid " + JSON.stringify(o) + " was refused");
  }
});

// Two spinning calls of one tenant at size 2 used to take both places (#301). Real workers; the spins end by their deadline
// or abort, so no test waits on them.
test("pool tree: with two spinning calls of one tenant at size 2, another tenant's call still runs", async () => {
  const p = await makePool({ size: 2 });
  const ac = new AbortController();
  try {
    await Promise.all([1, 2].map(() => p.invoke(verb("return 1"), bytes(""), { deadlineMs: D })));
    await new Promise((r) => setTimeout(r, 500)); // both workers up
    const spin = (token: string, o: object) =>
      (p.invoke as (...a: unknown[]) => Promise<{ ok: boolean }>)(verb("for (;;) {}"), bytes(""), {
        tree: { token, tenant: HEX_A },
        ...o,
      });
    let spin1Done = false;
    let spin2Done = false;
    const s1 = spin("spin-1", { deadlineMs: 2_500 }).then((o) => {
      spin1Done = true;
      return o;
    });
    const s2 = spin("spin-2", { deadlineMs: 30_000, signal: ac.signal }).then((o) => {
      spin2Done = true;
      return o;
    });
    await new Promise((r) => setTimeout(r, 300)); // spin-1 is on a worker
    const other = await (p.invoke as (...a: unknown[]) => Promise<{ ok: boolean }>)(
      verb("return 'b'"),
      bytes(""),
      { tree: { token: "b-1", tenant: HEX_B }, deadlineMs: 1_500 },
    );
    assert.equal(
      spin1Done,
      false,
      "spin-1 ended before the other tenant's call: the test proved nothing",
    );
    assert.equal(spin2Done, false, "the second spin of the same tenant ran beside the first");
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
