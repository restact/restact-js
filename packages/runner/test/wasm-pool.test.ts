// The pool's wasm verbs (ADR 0015 sections 2, 3, 5): the shared contracts bound to createPool, plus what only
// the pool does: terminate() at the deadline, a validate limit, a crash during a compile, the bridge, and one
// main-thread load of the pair. Each test owns its pool and closes it. The probe's byte table is in
// fixtures/wasm/README.md. Test seams (internal, untyped, like __crashFirstWorker): `__validateMs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pin, wasmCompiler, wasmRunner } from "../gen/integrity.js";
import { compileModules } from "../src/load.ts";
import type { Pool } from "../src/node/pool.ts";
import { ensureGen } from "./helpers.ts";
import { makePool } from "./pool-helpers.ts";
import {
  defineCompileContract,
  defineRunContract,
  fixture,
  type WasmRunner,
  wasmVerbsOf,
} from "./wasm-contract.ts";

const MiB = 1024 * 1024;
const b = (...xs: number[]) => new Uint8Array(xs);
const cat = (...xs: Uint8Array[]) => Uint8Array.from(xs.flatMap((x) => [...x]));
const utf8 = (s: string) => new TextEncoder().encode(s);
const pool = async (o: Parameters<typeof makePool>[0] = {}) =>
  (await makePool(o)) as unknown as WasmRunner;

// The contracts (which include artifacts.json's hashes) run on the pool as they do in process.
defineCompileContract("pool", () => pool());
defineRunContract("pool", () => pool());

test("pool: the limits and the pin are ADR 0015 section 5's", async () => {
  const p = await pool();
  try {
    const v = wasmVerbsOf(p);
    assert.equal(v.maxComponentBytes, 2 * MiB); // ruling D
    assert.equal(v.maxMemoryBytes, 512 * MiB);
    assert.equal(v.pin, pin);
  } finally {
    await p.close();
  }
});

// The worker runs the in-process code, so its 16 MiB clamp must not apply: the pool's ceiling is 512 MiB.
test("pool: a 32 MiB run is not clamped to the in-process 16 MiB", async () => {
  const p = await pool({ size: 1 });
  try {
    const v = wasmVerbs(p);
    const e = await v.compile(fixture("probe"), { recompile: false });
    assert.ok(e.ok);
    const o = await v.invoke(e.value.artifact, b(9), {
      expectedSha256: e.value.artifactSha256,
      fuel: 10_000_000_000,
      memoryBytes: 32 * MiB,
      deadlineMs: 60_000,
    });
    assert.ok(o.ok, JSON.stringify(o));
    assert.equal(new DataView(o.value.buffer, o.value.byteOffset, 4).getUint32(0, true), 512);
  } finally {
    await p.close();
  }
});

test("pool: a loop at the maximum fuel ends timeout at the deadline, and the worker is replaced", async () => {
  const p = await pool({ size: 1 }); // one slot: the echo below can only run on a replacement worker
  try {
    const v = wasmVerbs(p);
    const e = await v.compile(fixture("probe"), { recompile: false });
    assert.ok(e.ok);
    const call = {
      expectedSha256: e.value.artifactSha256,
      fuel: 100_000_000_000,
      memoryBytes: 32 * MiB,
    };
    const t0 = performance.now();
    const o = await v.invoke(e.value.artifact, b(1), { ...call, deadlineMs: 1_500 });
    const took = performance.now() - t0;
    assert.ok(!o.ok);
    assert.equal(o.error.code, "timeout");
    assert.ok(took >= 1_400 && took < 8_000, `ended at the deadline, took ${took} ms`);
    const again = await v.invoke(e.value.artifact, cat(b(0), utf8("ok")), {
      ...call,
      deadlineMs: 20_000,
    });
    assert.ok(again.ok, "the pool must stay responsive");
    assert.deepEqual(again.value, utf8("ok"));
  } finally {
    await p.close();
  }
});

// Precompiled modules and a warm worker, so the limit lands inside the compile on a worker, not in a load.
test("pool: a compile past the validate limit is timeout on its worker, and the pool recovers", async () => {
  const gen = ensureGen();
  const bytes = async (n: string) => new Uint8Array(readFileSync(join(gen, n)));
  const modules = {
    ...(await compileModules({ bytes })),
    ...(await compileModules({ bytes }, wasmCompiler)),
  };
  const p = await makePool({ size: 1, wasm: { modules }, __validateMs: 5 });
  try {
    assert.ok((await p.validate("1")).ok); // the worker is up
    const o = await (p as unknown as Pool).wasmVerbs.compile(fixture("probe"), {
      recompile: false,
    });
    assert.ok(!o.ok);
    assert.equal(o.error.code, "timeout");
    assert.ok((await p.validate("1")).ok, "the killed worker is replaced");
  } finally {
    await p.close();
  }
});

// ADR 0015 section 6: a composed child's recompile runs under the smaller of the validate limit and the tree's time.
test("pool: a compile with a short deadline is terminated near it, under the validate limit", async () => {
  const gen = ensureGen();
  const bytes = async (n: string) => new Uint8Array(readFileSync(join(gen, n)));
  const modules = {
    ...(await compileModules({ bytes })),
    ...(await compileModules({ bytes }, wasmCompiler)),
  };
  const p = await makePool({ size: 1, wasm: { modules }, __validateMs: 60_000 });
  try {
    assert.ok((await p.validate("1")).ok);
    const t0 = performance.now();
    const o = await (p as unknown as Pool).wasmVerbs.compile(fixture("probe"), {
      recompile: false,
      deadlineMs: 5,
    });
    assert.ok(!o.ok);
    assert.equal(o.error.code, "timeout");
    assert.ok(performance.now() - t0 < 5_000, "the deadline, not the validate limit, ended it");
  } finally {
    await p.close();
  }
});

// The build load runs under the call's timer: a source that never answers cannot hold the call past its deadline.
test("pool: a source that never answers ends the call timeout at its deadline", async () => {
  const gen = ensureGen();
  const p = await makePool({
    wasm: {
      bytes: (n: string) =>
        n.startsWith("wasm_")
          ? new Promise<Uint8Array>(() => {})
          : Promise.resolve(new Uint8Array(readFileSync(join(gen, n)))),
    },
  });
  try {
    const t0 = performance.now();
    const o = await (p as unknown as Pool).wasmVerbs.invoke(fixture("probe"), b(0), {
      expectedSha256: "0".repeat(64),
      fuel: 1_000,
      memoryBytes: 32 * MiB,
      deadlineMs: 300,
    });
    assert.ok(!o.ok);
    assert.equal(o.error.code, "timeout");
    assert.ok(performance.now() - t0 < 3_000);
  } finally {
    await p.close();
  }
});

test("pool: a worker crash during a compile is host-error, and the replacement compiles", async () => {
  const p = await pool({ size: 1, __crashFirstWorker: true });
  try {
    const v = wasmVerbs(p);
    const o = await v.compile(fixture("probe"), { recompile: false });
    assert.ok(!o.ok);
    assert.equal(o.error.code, "host-error");
    const next = await v.compile(fixture("identity"), { recompile: false });
    assert.ok(next.ok, "a replacement worker must serve the next compile");
  } finally {
    await p.close();
  }
});

test("pool: a promise-returning main-thread import reaches the verb through the bridge", async () => {
  const p = await pool();
  try {
    const v = (p as unknown as Pool).wasmVerbs; // typed with the pool's async imports
    const e = await v.compile(fixture("probe"), { recompile: false });
    assert.ok(e.ok);
    let calls = 0;
    const o = await v.invoke(e.value.artifact, cat(b(5, 5), utf8("child"), utf8("xyz")), {
      expectedSha256: e.value.artifactSha256,
      fuel: 100_000_000,
      memoryBytes: 32 * MiB,
      deadlineMs: 20_000,
      imports: {
        compose: {
          async invoke(verb: string, input: Uint8Array) {
            calls++;
            await new Promise((r) => setTimeout(r, 20)); // a real async hop on the main thread
            return utf8(`${verb}:${new TextDecoder().decode(input)}`);
          },
        },
      },
    });
    assert.equal(calls, 1, "the import must have been called");
    assert.ok(o.ok, JSON.stringify(!o.ok && o.error));
    assert.deepEqual(o.value, utf8("child:xyz"));
  } finally {
    await p.close();
  }
});

// Seam: the `wasm` source's bytes() calls. A core module fetched twice was compiled twice on the main thread.
test("pool: two concurrent first wasm jobs fetch each of the compiler's core modules once", async () => {
  const gen = ensureGen();
  const names: string[] = [];
  const p = await pool({
    size: 2,
    wasm: {
      bytes: async (n: string) => {
        names.push(n);
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  });
  try {
    const v = wasmVerbs(p);
    const [x, y] = await Promise.all([
      v.compile(fixture("identity"), { recompile: false }),
      v.compile(fixture("objects"), { recompile: false }),
    ]);
    assert.ok(x.ok && y.ok);
    for (const n of Object.keys(wasmCompiler)) {
      assert.equal(names.filter((m) => m === n).length, 1, `${n} fetched once`);
    }
  } finally {
    await p.close();
  }
});

// The same rule for the runner build: a first-run race must not compile its modules twice on the main thread.
test("pool: two concurrent first runs fetch each of the runner's core modules once", async () => {
  const gen = ensureGen();
  const names: string[] = [];
  const p = await pool({
    size: 2,
    wasm: {
      bytes: async (n: string) => {
        names.push(n);
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  });
  try {
    const v = wasmVerbs(p);
    const e = await v.compile(fixture("probe"), { recompile: false });
    assert.ok(e.ok);
    const run = () =>
      v.invoke(e.value.artifact, cat(b(0), utf8("hi")), {
        expectedSha256: e.value.artifactSha256,
        fuel: 100_000_000,
        memoryBytes: 32 * MiB,
        deadlineMs: 20_000,
      });
    const [x, y] = await Promise.all([run(), run()]);
    assert.ok(x.ok && y.ok);
    for (const n of Object.keys(wasmRunner)) {
      assert.equal(names.filter((m) => m === n).length, 1, `${n} fetched once`);
    }
  } finally {
    await p.close();
  }
});

function wasmVerbs(p: WasmRunner) {
  return wasmVerbsOf(p);
}
