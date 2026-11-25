// #195: a component's run holds one copy of the input, the frame the driver builds. The core lets go of the request
// body once the call is made, so a driver that lets go of its argument leaves nothing else holding it.
import assert from "node:assert/strict";
import { it } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { ROUTE } from "./deploy.helpers.ts";
import { who } from "./invoke.helpers.ts";
import { deployWasm, fakeWasm, MiB, wasmRig } from "./wasm.helpers.ts";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

// The driver's part: it has built its frame and lets go of both arguments, as wasm.ts does.
function releasing() {
  const w = fakeWasm();
  const seen = { held: undefined as boolean | undefined };
  w.invoke = (async (a: Uint8Array | null, i: Uint8Array | null) => {
    const input = new WeakRef(i as Uint8Array);
    const artifact = new WeakRef(a as Uint8Array);
    a = i = null;
    for (let n = 0; n < 5; n++) {
      await new Promise((r) => setTimeout(r, 5));
      gc();
    }
    seen.held = input.deref() !== undefined || artifact.deref() !== undefined;
    return { ok: true as const, value: new Uint8Array() };
  }) as never;
  return { w, seen };
}
const WHAT = "the core held the input or the artifact while the run was on";

it("the core keeps no reference to a request body or an artifact once the driver has the call", async () => {
  const { w, seen } = releasing();
  const r = wasmRig({ wasm: w });
  const res = await deployWasm(r, ROUTE);
  assert.equal(res.status, 201, await res.clone().text());
  const body = new Uint8Array(2 * MiB).fill(5);
  const out = await r.call("POST", `/${ROUTE}`, { as: "alice", body });
  assert.equal(out.status, 200, await out.clone().text());
  assert.equal(seen.held, false, WHAT);
});

it("core.invoke holds no reference to the caller's input once the driver has the call", async () => {
  const { w, seen } = releasing();
  const r = wasmRig({ wasm: w });
  const res = await deployWasm(r, ROUTE);
  assert.equal(res.status, 201, await res.clone().text());
  // The input is created in the call's argument list, so this frame keeps no reference of its own.
  const out = await r.core.invoke(ROUTE, new Uint8Array(2 * MiB).fill(5), {
    principal: who("alice"),
  });
  assert.equal(out.ok, true);
  assert.equal(seen.held, false, WHAT);
});
