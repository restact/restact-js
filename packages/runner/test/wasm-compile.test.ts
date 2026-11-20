// The in-process driver's compile path (ADR 0015 sections 2, 3, 5; restactd wasm-runner.md H4, H12, H14).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import integrity, { pin, wasmCompiler } from "../gen/integrity.js";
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

// Precompiled modules for the named gen/ files, as a Worker would bundle them.
async function mods(names: string[]) {
  const gen = ensureGen();
  return Object.fromEntries(
    await Promise.all(
      names.map(async (n) => [n, await WebAssembly.compile(readFileSync(join(gen, n)))] as const),
    ),
  );
}
const JS = Object.keys(integrity);
const WC = Object.keys(wasmCompiler);

test("a {modules} source with none of the compiler's modules answers compile unavailable", async () => {
  const r = await make({ modules: await mods(JS) });
  const o = await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "unavailable");
  assert.equal(o.error.minted, true);
  ok(await r.invoke(verb("return input"), bytes("hi"), { deadlineMs: 20_000 })); // scripts unaffected
  await r.close();
});

test("one {modules} source holding both builds serves a script and a compile", async () => {
  const r = await make({ modules: await mods([...JS, ...WC]) });
  ok(await r.invoke(verb("return input"), bytes("hi"), { deadlineMs: 20_000 }));
  ok(await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false }));
  await r.close();
});

test("a partial compiler set, or a key that belongs to no build, is refused as host-error", async () => {
  for (const names of [[...JS, ...WC.slice(1)], WC.slice(1)]) {
    const r = await make({ modules: await mods(names) });
    const o = await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
    assert.ok(!o.ok, "a partial compiler set must not compile");
    assert.equal(o.error.code, "host-error");
    await r.close();
  }
  const foreign = {
    ...(await mods([...JS, ...WC])),
    "extra.core.wasm": (await mods(JS))[JS[0] as string],
  };
  const r = await make({ modules: foreign as never });
  const s = await r.invoke(verb("return input"), bytes("hi"), { deadlineMs: 20_000 });
  assert.ok(!s.ok);
  assert.equal(s.error.code, "host-error");
  const c = await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  assert.ok(!c.ok);
  assert.equal(c.error.code, "host-error");
  await r.close();
});

test("a load failure that is not a tamper is unavailable and retried", async () => {
  const gen = ensureGen();
  let fail = true;
  const r = await make({
    bytes: async (n) => {
      if (fail) throw new Error("network down");
      return new Uint8Array(readFileSync(join(gen, n)));
    },
  });
  const v = wasmVerbsOf(r);
  const o = await v.compile(fixture("identity"), { recompile: false });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "unavailable");
  fail = false;
  ok(await v.compile(fixture("identity"), { recompile: false }));
  await r.close();
});

test("a tampered load is cached: the second compile fetches nothing", async () => {
  const c = counting((n, b) => {
    if (n.startsWith("wasm_compiler/")) b[0] = (b[0] ?? 0) ^ 1;
  });
  const r = await make(c.wasm);
  await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  const before = c.names.length;
  const o = await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "host-error");
  assert.equal(c.names.length, before);
  await r.close();
});

test("compile after close, and a close during the load, are unavailable", async () => {
  const gen = ensureGen();
  const r = await make(counting().wasm);
  await r.close();
  const after = await wasmVerbsOf(r).compile(fixture("identity"), { recompile: false });
  assert.ok(!after.ok);
  assert.equal(after.error.code, "unavailable");

  let release: () => void = () => {};
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const r2 = await make({
    bytes: async (n) => {
      await gate;
      return new Uint8Array(readFileSync(join(gen, n)));
    },
  });
  const pending = wasmVerbsOf(r2).compile(fixture("identity"), { recompile: false });
  await r2.close();
  release();
  const o = await pending;
  assert.ok(!o.ok);
  assert.equal(o.error.code, "unavailable");
});

// The seam: a hook that sees the compiler's stubs, so a test can make the real stderr sink receive a marker
// and then trap, which no component can cause cheaply (the 1 GiB ceiling is the compiler's own).
test("H14 end to end: a marker the compiler wrote to stderr before trapping is the memory refusal", async () => {
  const { createWasmVerbs } = await import("../src/wasm.ts");
  const gen = ensureGen();
  const v = createWasmVerbs(
    { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) },
    () => false,
    (stubs) => {
      stubs["wasi:cli/environment"].getEnvironment = () => {
        stubs["wasi:cli/stderr"]
          .getStderr()
          .blockingWriteAndFlush(new TextEncoder().encode(`${VALIDATE_TRAP.markers[0]}9 bytes\n`));
        throw new WebAssembly.RuntimeError("unreachable");
      };
    },
  );
  const o = await v.compile(fixture("identity"), { recompile: false });
  assert.ok(!o.ok);
  assert.equal(o.error.code, "invalid-component");
  assert.equal(o.error.message, VALIDATE_TRAP.outOfMemory.message);
  const re = await v.compile(fixture("identity"), { recompile: true });
  assert.ok(!re.ok);
  assert.equal(re.error.code, "internal");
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

// A compile cannot be preempted in process, so a spent deadline refuses it before it starts (ADR 0015 section 6).
test("in-process: a compile with no time left is timeout, and one with time left runs", async () => {
  const w = wasmVerbsOf(await make(counting().wasm));
  const spent = await w.compile(fixture("probe"), { recompile: true, deadlineMs: 0 });
  assert.ok(!spent.ok);
  assert.equal(spent.error.code, "timeout");
  assert.ok((await w.compile(fixture("probe"), { recompile: false, deadlineMs: 60_000 })).ok);
});
