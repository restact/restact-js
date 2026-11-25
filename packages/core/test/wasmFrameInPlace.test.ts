// #195: a component's run holds one copy of the input, the frame the driver builds. The core lets go of the request
// body once the call is made, so a driver that lets go of its argument leaves nothing else holding it.
import assert from "node:assert/strict";
import { it } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { ROUTE } from "./deploy.helpers.ts";
import { deployWasm, fakeWasm, MiB, wasmRig } from "./wasm.helpers.ts";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

it("the core keeps no reference to a request body or an artifact once the driver has the call", async () => {
  const w = fakeWasm();
  let input: WeakRef<Uint8Array> | undefined;
  let artifact: WeakRef<Uint8Array> | undefined;
  let held: boolean | undefined;
  // The driver's part: it has built its frame and lets go of both arguments, as wasm.ts does.
  w.invoke = (async (a: Uint8Array | null, i: Uint8Array | null) => {
    input = new WeakRef(i as Uint8Array);
    artifact = new WeakRef(a as Uint8Array);
    a = i = null;
    for (let n = 0; n < 5; n++) {
      await new Promise((r) => setTimeout(r, 5));
      gc();
    }
    held = input.deref() !== undefined || artifact.deref() !== undefined;
    return { ok: true as const, value: new Uint8Array() };
  }) as never;
  const r = wasmRig({ wasm: w });
  const res = await deployWasm(r, ROUTE);
  assert.equal(res.status, 201, await res.clone().text());
  const body = new Uint8Array(2 * MiB).fill(5);
  const out = await r.call("POST", `/${ROUTE}`, { as: "alice", body });
  assert.equal(out.status, 200, await out.clone().text());
  assert.equal(held, false, "the core held the input or the artifact while the run was on");
});
