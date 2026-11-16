// The in-process driver's run path (ADR 0015 sections 2, 4, 5; restactd wasm-runner.md H3, H4, H7, H11).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { CreateRunner } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { defineRunContract, fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

// A {bytes} source that records every module name asked for, so a test can assert what was (not) fetched.
function counting() {
  const gen = ensureGen();
  const names: string[] = [];
  return {
    names,
    wasm: {
      bytes: async (n: string) => {
        names.push(n);
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  };
}
async function make(wasm: ReturnType<typeof counting>["wasm"]): Promise<WasmRunner> {
  const ns = (await import("../src/index.ts")) as unknown as { createRunner?: CreateRunner };
  assert.equal(typeof ns.createRunner, "function", "src/index.ts must export createRunner");
  return ns.createRunner?.({ wasm: wasm as never }) as unknown as WasmRunner;
}

defineRunContract("in-process", () => make(counting().wasm));

test("a refused header never loads the runtime build", async () => {
  const c = counting();
  const r = await make(c.wasm);
  const v = wasmVerbsOf(r);
  const e = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(e.ok);
  assert.ok(
    c.names.length > 0,
    "the compile must have fetched the compiler, or this proves nothing",
  );
  const before = c.names.length;
  const o = await v.invoke(e.value.artifact, new Uint8Array(), {
    expectedSha256: "xyz",
    fuel: 1,
    memoryBytes: 65536,
    deadlineMs: 20_000,
  });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "host-error");
  assert.deepEqual(c.names.slice(before), [], "a refused header must not fetch any module");
  await r.close();
});

test("a closed runner refuses a run as unavailable", async () => {
  const r = await make(counting().wasm);
  const v = wasmVerbsOf(r);
  const e = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(e.ok);
  await r.close();
  const o = await v.invoke(e.value.artifact, new Uint8Array(), {
    expectedSha256: e.value.artifactSha256,
    fuel: 1_000_000,
    memoryBytes: 1 << 25,
    deadlineMs: 20_000,
  });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "unavailable");
});

// A fake host whose wire() throws: it proves the spent-deadline refusal comes before any instance is wired,
// and (counting calls) that every RUN wires its own instance (H4).
test("a spent deadline refuses before wiring; every run wires a fresh instance", async () => {
  const c = counting();
  const r = await make(c.wasm);
  const e = await wasmVerbsOf(r).compile(fixture("probe"), { recompile: false });
  assert.ok(e.ok);
  let wired = 0;
  const host = {
    wire() {
      wired++;
      throw new Error("stop");
    },
    runOn() {
      throw new Error("unreachable");
    },
  };
  const { createWasmVerbs } = await import("../src/wasm.ts");
  const v = createWasmVerbs(c.wasm as never, () => false, undefined, host as never);
  const call = (deadlineMs: number) =>
    v.invoke(e.value.artifact, new Uint8Array(), {
      expectedSha256: e.value.artifactSha256,
      fuel: 1_000_000,
      memoryBytes: 1 << 25,
      deadlineMs,
    });
  const spent = await call(0);
  assert.ok(!spent.ok);
  assert.equal(spent.error.code, "timeout");
  assert.equal(wired, 0);
  await call(20_000);
  await call(20_000);
  assert.equal(wired, 2);
  await r.close();
});
