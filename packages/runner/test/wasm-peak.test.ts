// #195: the in-process worst corner against the 122.1 MiB a 128 MB isolate leaves (ADR 0015 ruling K), counted the way
// restactd's accounting counts it: the host's baseline, the JS-side buffers alive when the call is at its peak (the
// input as received, the frame, the artifact the store holds, the output) and the runner's linear memory.
// The corner: a 12 MiB input, a 1 MiB component (a 1.3 MiB artifact), the 16 MiB ceiling, a 12 MiB echo.
// The probe component stands in for the 1 MiB one, so its artifact's size is replaced by 1.3 MiB wherever it counts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { MAX_INPUT_BYTES } from "../src/frame.ts";
import { ensureGen } from "./helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf as wasmVerbs } from "./wasm-contract.ts";

const MiB = 1024 * 1024;
const ISOLATE = 122.1 * MiB;
const HOST_BASELINE = 13 * MiB; // restactd's figure for the host's own use
const ARTIFACT = 1.3 * MiB; // a 1 MiB component's artifact
// The runner's linear memory at the corner as restactd measured it (D12 growth to the 16 MiB ceiling beside a 12 MiB
// frame); the probe cannot grow and echo in one call, so a smaller measurement here does not lower it.
const RUNNER_AT_CORNER = 77.5 * MiB;

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

// Every instance the runner builds, and a sample taken whenever the call reads a linear memory's buffer: the JS-side
// buffers alive then, after a full collection, so only what the call still references counts.
type Instantiate = (
  ...args: unknown[]
) => Promise<WebAssembly.Instance | { instance: WebAssembly.Instance }>;
const instances: WebAssembly.Instance[] = [];
const realInstantiate = WebAssembly.instantiate as unknown as Instantiate;
(WebAssembly as unknown as { instantiate: Instantiate }).instantiate = async (...args) => {
  const out = await realInstantiate.apply(WebAssembly, args);
  instances.push("instance" in out ? out.instance : out);
  return out;
};
let armed = false;
let live = 0;
let samples = 0; // the first read is the runner's own initial memory being set up, before the frame is lowered
const bufferGetter = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, "buffer");
assert.ok(bufferGetter?.get);
const realGet = bufferGetter.get;
Object.defineProperty(WebAssembly.Memory.prototype, "buffer", {
  ...bufferGetter,
  get(this: WebAssembly.Memory) {
    if (armed) {
      gc();
      if (samples++ > 0) live = Math.max(live, process.memoryUsage().arrayBuffers);
    }
    return realGet.call(this);
  },
});

const gen = ensureGen();
const wasm = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };

// The probe cannot both grow to the ceiling and echo, so the corner is two calls on one input size: restactd's D12
// growth at the 16 MiB ceiling (mode 9) gives the runner's linear memory beside a 12 MiB frame, and the echo (mode 0)
// gives the 12 MiB output. The larger linear memory of the two and the larger held set count, with the echo's output.
test("the worst corner, a 12 MiB echo beside D12 growth at the 16 MiB ceiling, fits the 122.1 MiB isolate", async () => {
  const { createRunner } = await import("../src/index.ts");
  const r = createRunner({ wasm } as never) as unknown as WasmRunner;
  const v = wasmVerbs(r);
  const c = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(c.ok);
  const artifact = c.value.artifact;
  const store = new Uint8Array(ARTIFACT); // the artifact store's own copy, which outlives the call
  const measure = async (mode: number) => {
    gc();
    const base = process.memoryUsage().arrayBuffers;
    const from = instances.length;
    // The input exists only as this call's argument, as a request body does once the core has read it.
    const make = () => new Uint8Array(MAX_INPUT_BYTES).fill(1, 1).fill(mode, 0, 1);
    live = 0;
    samples = 0;
    armed = true;
    // The arguments go through an array that is emptied at the call, so no register of this frame keeps the input.
    const args = [
      artifact,
      make(),
      {
        expectedSha256: c.value.artifactSha256,
        fuel: 1e10,
        memoryBytes: v.maxMemoryBytes,
        deadlineMs: 60_000,
      },
    ];
    const pending = Reflect.apply(v.invoke, v, args) as ReturnType<typeof v.invoke>;
    args.length = 0;
    const o = await pending;
    armed = false;
    assert.ok(o.ok, JSON.stringify(o));
    const memories = new Set<WebAssembly.Memory>();
    for (const i of instances.slice(from))
      for (const m of Object.values(i.exports))
        if (m instanceof WebAssembly.Memory) memories.add(m);
    let linear = 0;
    for (const m of memories) linear += m.buffer.byteLength;
    // The artifact counts 1.3 MiB in the frame and in the store; the probe's own is a few KiB.
    return { held: live - base + 2 * (ARTIFACT - artifact.length), linear, out: o.value };
  };
  const growth = await measure(9);
  assert.equal(new DataView(growth.out.buffer, growth.out.byteOffset, 4).getUint32(0, true), 256);
  const echo = await measure(0);
  assert.equal(echo.out.length, MAX_INPUT_BYTES - 1);
  const held = Math.max(growth.held, echo.held);
  const linear = Math.max(growth.linear, echo.linear, RUNNER_AT_CORNER);
  const total = HOST_BASELINE + store.length + held + linear + echo.out.length;
  console.log(
    `peak ${(total / MiB).toFixed(1)} MiB = host ${HOST_BASELINE / MiB} + store ${(store.length / MiB).toFixed(1)} + ` +
      `JS buffers held by the call ${(held / MiB).toFixed(1)} + runner memory ${(linear / MiB).toFixed(1)} + ` +
      `output ${(echo.out.length / MiB).toFixed(1)}`,
  );
  await r.close();
  instances.length = 0;
  assert.ok(total <= ISOLATE, `${(total / MiB).toFixed(1)} MiB exceeds ${ISOLATE / MiB} MiB`);
});
