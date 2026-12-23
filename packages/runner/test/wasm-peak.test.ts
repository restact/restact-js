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

// One call at the corner: probe mode 11 grows to the 16 MiB ceiling as restactd's D12 does, then echoes the 12 MiB input.
// Measured: the frame's live buffers (the sample, less what was alive before the call), the runner's linear memory and
// the output. Constants: the host baseline and the 1.3 MiB artifact the store holds. The probe's own artifact is a few
// KiB, so the frame's artifact part is raised to 1.3 MiB.
test("the worst corner, D12 growth at the 16 MiB ceiling and a 12 MiB echo in one call, fits the 122.1 MiB isolate", async () => {
  const { createRunner } = await import("../src/index.ts");
  const r = createRunner({ wasm } as never) as unknown as WasmRunner;
  const v = wasmVerbs(r);
  const c = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(c.ok);
  const artifact = c.value.artifact;
  // V8 frees a collection's dead buffers in the background, so one gc() can still count the compile's own, which would hide
  // the frame. The second finishes the first one's sweep.
  gc();
  gc();
  const base = process.memoryUsage().arrayBuffers;
  assert.ok(
    base < MiB,
    `${base} bytes of buffers are alive before the call, which would hide the frame`,
  );
  const from = instances.length;
  // The input exists only as this call's argument, as a request body does once the core has read it.
  const make = () => new Uint8Array(MAX_INPUT_BYTES).fill(1, 1).fill(11, 0, 1);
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
  assert.equal(o.value.length, MAX_INPUT_BYTES - 1);
  const memories = new Set<WebAssembly.Memory>();
  for (const i of instances.slice(from))
    for (const m of Object.values(i.exports)) if (m instanceof WebAssembly.Memory) memories.add(m);
  assert.ok(memories.size > 0, "no runner memory was recorded, so nothing was measured");
  assert.ok(samples >= 2, `the call read its memory ${samples} times, so no frame was sampled`);
  let linear = 0;
  for (const m of memories) linear += m.buffer.byteLength;
  assert.ok(linear >= 16 * MiB, "the growth did not reach the ceiling");
  const frame = live - base + (ARTIFACT - artifact.length);
  assert.ok(frame >= MAX_INPUT_BYTES, `the sampled frame is ${frame} bytes, less than the input`);
  const total = HOST_BASELINE + ARTIFACT + frame + linear + o.value.length;
  console.log(
    `peak ${(total / MiB).toFixed(1)} MiB = host ${HOST_BASELINE / MiB} + artifact store ${ARTIFACT / MiB} + ` +
      `frame ${(frame / MiB).toFixed(1)} + runner linear memory ${(linear / MiB).toFixed(1)} + ` +
      `output ${(o.value.length / MiB).toFixed(1)}`,
  );
  await r.close();
  instances.length = 0;
  assert.ok(total <= ISOLATE, `${(total / MiB).toFixed(1)} MiB exceeds ${ISOLATE / MiB} MiB`);
});
