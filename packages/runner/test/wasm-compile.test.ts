// The in-process driver's compile path (ADR 0015 sections 2, 3, 5; restactd wasm-runner.md H4, H12, H14).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pin } from "../gen/integrity.js";
import { VALIDATE_TRAP } from "../src/wasmFrame.ts";
import type { CreateRunner, Runner } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, ok, verb } from "./invoke-helpers.ts";
import { defineCompileContract, fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

const MiB = 1024 * 1024;
type Wasm = { bytes(n: string): Promise<Uint8Array> } | { modules: Record<string, unknown> };
async function make(wasm: Wasm): Promise<Runner & WasmRunner> {
  const ns = (await import("../src/index.ts")) as unknown as { createRunner?: CreateRunner };
  assert.equal(typeof ns.createRunner, "function", "src/index.ts must export createRunner");
  return ns.createRunner?.({ wasm: wasm as never }) as Runner & WasmRunner;
}
// A {bytes} source over gen/ that records every name asked for, so a test can assert what was (not) fetched.
function counting(tamper?: (name: string, b: Uint8Array) => void) {
  const gen = ensureGen();
  const names: string[] = [];
  return {
    names,
    wasm: {
      bytes: async (n: string) => {
        names.push(n);
        const b = new Uint8Array(readFileSync(join(gen, n)));
        tamper?.(n, b);
        return b;
      },
    },
  };
}

defineCompileContract("in-process", () => make(counting().wasm));

test("pin, maxComponentBytes and maxMemoryBytes read as ADR 0015 section 2 says", async () => {
  const c = counting();
  const r = await make(c.wasm);
  const v = wasmVerbsOf(r);
  assert.equal(v.pin, pin);
  assert.match(v.pin, /^[0-9a-f]{64}$/);
  assert.equal(v.maxComponentBytes, 1 * MiB);
  assert.equal(v.maxMemoryBytes, 32 * MiB);
  assert.equal(c.names.length, 0, "reading the limits must not load a module");
  await r.close();
});

test("a component over the cap never reaches the source; exactly at the cap it does", async () => {
  const c = counting();
  const r = await make(c.wasm);
  const v = wasmVerbsOf(r);
  const big = await v.compile(new Uint8Array(v.maxComponentBytes + 1), { recompile: false });
  assert.ok(!big.ok);
  assert.equal(big.error.code, "payload-too-large");
  assert.equal(c.names.length, 0, "the cap comes before any fetch");
  // The cap is inclusive: zeros at the cap reach the compiler, which refuses them as not a component.
  const at = await v.compile(new Uint8Array(v.maxComponentBytes), { recompile: false });
  assert.ok(!at.ok);
  assert.equal(at.error.code, "invalid-component");
  assert.ok(c.names.length > 0, "the intercept must fire, or this test proves nothing");
  await r.close();
});

test("a runner that only runs scripts never fetches a compiler module; compile fetches only them", async () => {
  const c = counting();
  const r = await make(c.wasm);
  ok(await r.invoke(verb("return input"), bytes("hi"), { deadlineMs: 20_000 }));
  assert.ok(c.names.length > 0, "the script run must have fetched the js runner");
  assert.deepEqual(
    c.names.filter((n) => n.startsWith("wasm_")),
    [],
  );
  const before = c.names.length;
  await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  const added = c.names.slice(before);
  assert.ok(added.length > 0, "compile must load the compiler");
  assert.ok(
    added.every((n) => n.startsWith("wasm_compiler/")),
    `compile must not load the runner build or the js runner: ${added}`,
  );
  await r.close();
});

test("a {modules} source lacking the compiler's modules fails closed as host-error", async () => {
  const r = await make({ modules: {} });
  const o = await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "host-error");
  assert.equal(o.error.minted, true);
  await r.close();
});

test("compiler bytes that fail the integrity check never compile: host-error, not unavailable", async () => {
  const c = counting((n, b) => {
    if (n.startsWith("wasm_compiler/")) b[0] = (b[0] ?? 0) ^ 1;
  });
  const r = await make(c.wasm);
  const o = await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "host-error");
  assert.ok(
    c.names.some((n) => n.startsWith("wasm_compiler/")),
    "the tamper must have fired",
  );
  await r.close();
});

// H14, as a pure function of what the trap left behind. The name is the seam's; the texts are the manifest's.
type MapTrap = (o: { capture: Uint8Array; recompile: boolean }) => {
  code: string;
  message: string;
  minted: boolean;
};
async function mapTrap(): Promise<MapTrap> {
  const ns = (await import("../src/wasm.ts")) as unknown as { mapValidateTrap?: MapTrap };
  assert.equal(typeof ns.mapValidateTrap, "function", "src/wasm.ts must export mapValidateTrap");
  return ns.mapValidateTrap as MapTrap;
}
const enc = (s: string) => new TextEncoder().encode(s);

test("H14: a marker in the capture is invalid-component with the memory text, at deploy", async () => {
  const f = await mapTrap();
  for (const m of VALIDATE_TRAP.markers) {
    const e = f({ capture: enc(`thread panicked\n${m}1073741824 bytes\n`), recompile: false });
    assert.equal(e.code, "invalid-component", m);
    assert.equal(e.message, VALIDATE_TRAP.outOfMemory.message);
    assert.equal(e.minted, true);
  }
});

test("H14: any other trap, or an empty capture, is internal with the crash text", async () => {
  const f = await mapTrap();
  for (const capture of [enc("unreachable executed\n"), new Uint8Array()]) {
    const e = f({ capture, recompile: false });
    assert.equal(e.code, "internal");
    assert.equal(e.message, "the host could not compile the component");
    assert.equal(e.minted, true);
  }
});

test("H14: when recompiling a stored component every trap is internal, marker or not", async () => {
  const f = await mapTrap();
  const e = f({ capture: enc(`${VALIDATE_TRAP.markers[0]}9 bytes`), recompile: true });
  assert.equal(e.code, "internal");
  assert.equal(e.message, "the host could not compile the component");
});

// H4: every VALIDATE builds a new compiler instance. The glue instantiates its core modules through
// WebAssembly.instantiate, so a reused instance shows as a compile that instantiates nothing.
test("H4: each compile instantiates the compiler anew", async () => {
  const r = await make(counting().wasm);
  const v = wasmVerbsOf(r);
  ok(await v.compile(fixture("identity"), { recompile: false })); // loads the modules
  const real = WebAssembly.instantiate;
  let n = 0;
  WebAssembly.instantiate = ((...a: unknown[]) => {
    n++;
    return (real as (...x: unknown[]) => unknown)(...a);
  }) as typeof WebAssembly.instantiate;
  try {
    ok(await v.compile(fixture("identity"), { recompile: false }));
    const first = n;
    assert.ok(first > 0, "a compile must instantiate the compiler's core modules");
    ok(await v.compile(fixture("identity"), { recompile: false }));
    assert.equal(n, 2 * first, "the second compile must instantiate again");
  } finally {
    WebAssembly.instantiate = real;
  }
  await r.close();
});

// A real out-of-memory trap is not reachable cheaply (the compiler's 1 GiB ceiling is its own and mutated
// components are refused as parse errors first), so this drives the non-frame path through a real compiler:
// a failure that is not a frame is mapped by H14, never leaked as its own text or a partial result.
test("a failure inside the compiler, not a frame, is internal with the crash text", async () => {
  const r = await make(counting().wasm);
  const v = wasmVerbsOf(r);
  const real = crypto.getRandomValues;
  crypto.getRandomValues = (() => {
    throw new WebAssembly.RuntimeError("injected trap");
  }) as typeof crypto.getRandomValues;
  try {
    for (const recompile of [false, true]) {
      const o = await v.compile(fixture("identity"), { recompile });
      assert.ok(!o.ok);
      assert.equal(o.error.code, "internal");
      assert.equal(o.error.message, "the host could not compile the component");
      assert.equal(o.error.minted, true);
    }
  } finally {
    crypto.getRandomValues = real;
  }
  await r.close();
});
