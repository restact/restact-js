// A wasm call whose signal is already aborted resolves `timeout` before it builds a frame or loads the runtime (#240).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureGen } from "./helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

test("an aborted signal resolves timeout before the runtime is loaded; an unaborted call loads it", async () => {
  const gen = ensureGen();
  const names: string[] = [];
  const wasm = {
    bytes: async (n: string) => {
      names.push(n);
      return new Uint8Array(readFileSync(join(gen, n)));
    },
  };
  const { createRunner } = await import("../src/index.ts");
  const r = createRunner({ wasm } as never) as unknown as WasmRunner;
  const v = wasmVerbsOf(r);
  const c = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(c.ok);
  const call = (signal: AbortSignal) =>
    v.invoke(c.value.artifact, new Uint8Array([1]), {
      expectedSha256: c.value.artifactSha256,
      fuel: 1_000_000,
      memoryBytes: 16 * 1024 * 1024,
      deadlineMs: 10_000,
      signal,
    } as never);
  const loaded = names.length;
  const ac = new AbortController();
  ac.abort();
  const out = await call(ac.signal);
  assert.ok(!out.ok && out.error.code === "timeout", "resolves timeout");
  assert.equal(names.length, loaded, "no module was fetched for the aborted call");
  await call(new AbortController().signal);
  assert.ok(names.length > loaded, "an unaborted call loads the runtime (positive control)");
  await r.close();
});
