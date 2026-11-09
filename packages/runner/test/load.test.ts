// Loader integrity: the expected hashes ship as gen/integrity.js (imported by src/load.ts), never through
// the byte source, so whoever serves the .wasm files cannot also vouch for them. bytes() serves .wasm only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadRunner, RunnerIntegrityError } from "../src/load.ts";
import { ensureGen } from "./helpers.ts";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function cores() {
  const gen = ensureGen();
  const names = readdirSync(gen)
    .filter((f) => f.endsWith(".wasm"))
    .sort();
  assert.ok(names.length > 0, "gen has no core modules");
  return { gen, names };
}

// Counts WebAssembly.compile calls, so a test can prove refused bytes never reached the compiler.
async function countingCompile<T>(
  fn: () => Promise<T>,
): Promise<{ calls: number; result: PromiseSettledResult<T> }> {
  const real = WebAssembly.compile;
  let calls = 0;
  WebAssembly.compile = (...a: Parameters<typeof real>) => {
    calls++;
    return real(...a);
  };
  try {
    const result = await Promise.allSettled([fn()]).then(([r]) => r as PromiseSettledResult<T>);
    return { calls, result };
  } finally {
    WebAssembly.compile = real;
  }
}

test("a core module whose bytes miss the shipped hashes is refused with RunnerIntegrityError", async () => {
  const { gen, names } = cores();
  const victim = names[0] as string;
  const requested: string[] = [];
  const bytes = async (name: string) => {
    requested.push(name);
    const b = new Uint8Array(readFileSync(join(gen, name)));
    if (name === victim) b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 0xff;
    return b;
  };
  const { calls, result } = await countingCompile(() => loadRunner({ bytes }));
  assert.equal(result.status, "rejected");
  const e = (result as PromiseRejectedResult).reason;
  assert.ok(e instanceof RunnerIntegrityError);
  assert.equal(e.name, "RunnerIntegrityError");
  assert.match(e.message, new RegExp(victim.replace(/\./g, "\\.")));
  assert.ok(requested.includes(victim), "the tampered fetch must have been exercised");
  assert.equal(calls, 0, "refused bytes must not reach WebAssembly.compile");
});

test("a modified module served with a matching recomputed integrity.json is still refused", async () => {
  const { gen, names } = cores();
  const victim = names[0] as string;
  const served = new Map<string, Uint8Array>();
  for (const n of names) served.set(n, new Uint8Array(readFileSync(join(gen, n))));
  // A valid custom section (id 0, size 5, name "xxxx") appended: still a well-formed module.
  const orig = served.get(victim) as Uint8Array;
  served.set(victim, Uint8Array.from([...orig, 0, 5, 4, 0x78, 0x78, 0x78, 0x78]));
  const forged = Object.fromEntries([...served].map(([n, b]) => [n, sha256(b)]));
  served.set("integrity.json", new TextEncoder().encode(JSON.stringify(forged)));
  const requested: string[] = [];
  const bytes = async (name: string) => {
    requested.push(name);
    const b = served.get(name);
    if (!b) throw new Error(`not served: ${name}`);
    return b;
  };
  await assert.rejects(loadRunner({ bytes }), RunnerIntegrityError);
  assert.deepEqual(
    requested.filter((n) => !n.endsWith(".wasm")),
    [],
    "bytes() must serve .wasm files only",
  );
});

test("untampered bytes load, and compile is what runs (control for the refusals above)", async () => {
  const { gen } = cores();
  const bytes = async (name: string) => new Uint8Array(readFileSync(join(gen, name)));
  const { calls, result } = await countingCompile(() => loadRunner({ bytes }));
  assert.equal(result.status, "fulfilled");
  assert.ok(calls > 0, "the spy did not see WebAssembly.compile");
});

test("{modules}: exactly the right names are accepted", async () => {
  const { gen, names } = cores();
  const modules = Object.fromEntries(
    await Promise.all(
      names.map(async (n) => [n, await WebAssembly.compile(readFileSync(join(gen, n)))] as const),
    ),
  );
  const runner = await loadRunner({ modules });
  await runner.instantiate();
});

test("{modules}: a missing or extra name is refused before instantiate", async () => {
  const { gen, names } = cores();
  const compiled = await Promise.all(
    names.map(async (n) => [n, await WebAssembly.compile(readFileSync(join(gen, n)))] as const),
  );
  const missing = Object.fromEntries(compiled.slice(1));
  const extra = {
    ...Object.fromEntries(compiled),
    "extra.core.wasm": compiled[0]?.[1] as WebAssembly.Module,
  };
  await assert.rejects(loadRunner({ modules: missing }), RunnerIntegrityError);
  await assert.rejects(loadRunner({ modules: extra }), RunnerIntegrityError);
});

test("supplied bytes are copied before hashing: a buffer mutated after the hash still loads", async () => {
  const { gen } = cores();
  const served: Uint8Array[] = [];
  const bytes = async (name: string) => {
    // A Node Buffer, as an fs-backed source returns: its slice() is a view, not a copy.
    const b = readFileSync(join(gen, name));
    served.push(b);
    return b;
  };
  // Mutate the served buffers at the instant the loader calls compile, i.e. after the hash was checked.
  const real = WebAssembly.compile;
  let mutations = 0;
  WebAssembly.compile = (...a: Parameters<typeof real>) => {
    for (const b of served) b.fill(0);
    mutations++;
    return real(...a);
  };
  try {
    const runner = await loadRunner({ bytes });
    assert.ok(mutations > 0, "the compile spy did not fire");
    await runner.instantiate();
  } finally {
    WebAssembly.compile = real;
  }
});
