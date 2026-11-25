// An already-aborted signal is `timeout` before any other check of a wasm call, on the pool as in process (#240).
// A call whose request is over has no use for the answer a bad header, an oversize component or a missing build
// would give, so the abort comes first in both drivers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compileModules } from "../src/load.ts";
import type { CreateRunner, Outcome } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture, type WasmRunner } from "./wasm-contract.ts";

type Call = { expectedSha256: string; fuel: number; memoryBytes: number; deadlineMs: number };
type Driver = {
  readonly maxComponentBytes: number;
  compile(
    c: Uint8Array,
    o: { recompile: boolean; signal?: AbortSignal },
  ): Promise<Outcome<unknown>>;
  invoke(
    a: Uint8Array,
    i: Uint8Array,
    o: Call & { signal?: AbortSignal },
  ): Promise<Outcome<Uint8Array>>;
};
type Made = { v: Driver; close(): Promise<void> };

const bytesFrom = () => {
  const gen = ensureGen();
  return async (n: string) => new Uint8Array(readFileSync(join(gen, n)));
};
// A modules source that holds only the js runner's build: no wasm compiler and no wasm runner.
const jsOnly = async () => ({ modules: await compileModules({ bytes: bytesFrom() }) });

const inProcess = async (wasm?: unknown): Promise<Made> => {
  const ns = (await import("../src/index.ts")) as unknown as { createRunner: CreateRunner };
  const r = ns.createRunner({ wasm: wasm ?? { bytes: bytesFrom() } } as never) as WasmRunner;
  return { v: r.wasmVerbs as unknown as Driver, close: () => r.close() };
};
const onPool = async (wasm?: unknown): Promise<Made> => {
  const p = await makePool({ size: 1, maxWorkers: 1, ...(wasm ? { wasm: wasm as never } : {}) });
  return { v: (p as unknown as { wasmVerbs: Driver }).wasmVerbs, close: () => p.close() };
};

const probe = fixture("probe");
const GOOD: Call = {
  expectedSha256: "0".repeat(64),
  fuel: 1_000_000,
  memoryBytes: 32 * 1024 * 1024,
  deadlineMs: 8_000,
};
const timeout = (o: Outcome<unknown>, why: string) => {
  assert.ok(!o.ok, `${why}: expected an error outcome`);
  assert.equal(o.error.code, "timeout", why);
};

for (const [label, make] of [
  ["pool", onPool],
  ["in process", inProcess],
] as const) {
  test(`${label}: an aborted compile of a component over the cap is timeout, not payload-too-large`, async () => {
    const { v, close } = await make();
    try {
      const big = new Uint8Array(v.maxComponentBytes + 1);
      timeout(
        await v.compile(big, { recompile: false, signal: AbortSignal.abort() }),
        "aborted, oversize",
      );
      const live = await v.compile(big, { recompile: false });
      assert.ok(!live.ok);
      assert.notEqual(live.error.code, "timeout", "positive control: unaborted, the cap answers");
    } finally {
      await close();
    }
  });

  test(`${label}: an aborted wasm invoke with a refused header or artifact is timeout`, async () => {
    const { v, close } = await make();
    try {
      const signal = AbortSignal.abort();
      for (const [why, bad] of [
        ["a malformed expectedSha256", { expectedSha256: "not-a-hash" }],
        ["a fuel the header refuses", { fuel: -1 }],
        ["a memoryBytes the header refuses", { memoryBytes: 1.5 }],
      ] as const) {
        timeout(await v.invoke(probe, new Uint8Array([0]), { ...GOOD, ...bad, signal }), why);
        const live = await v.invoke(probe, new Uint8Array([0]), { ...GOOD, ...bad });
        assert.ok(!live.ok);
        assert.notEqual(live.error.code, "timeout", `positive control, ${why}`);
      }
      timeout(
        await v.invoke("not bytes" as unknown as Uint8Array, new Uint8Array([0]), {
          ...GOOD,
          signal,
        }),
        "an artifact that is not a Uint8Array",
      );
    } finally {
      await close();
    }
  });

  test(`${label}: an aborted wasm call on a host with no wasm build is timeout, not unavailable`, async () => {
    const { v, close } = await make(await jsOnly());
    try {
      const signal = AbortSignal.abort();
      timeout(await v.compile(probe, { recompile: false, signal }), "compile, no compiler");
      timeout(await v.invoke(probe, new Uint8Array([0]), { ...GOOD, signal }), "invoke, no runner");
      const live = await v.compile(probe, { recompile: false });
      assert.ok(!live.ok);
      assert.equal(live.error.code, "unavailable", "positive control: the build is really absent");
    } finally {
      await close();
    }
  });
}
