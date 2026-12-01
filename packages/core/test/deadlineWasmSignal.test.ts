// The signal a component's driver is handed is the request's, as the script runner's is (#240, ADR 0022 section 6): the
// driver cannot end a run by itself at the deadline, so it needs the signal to stop one. Time is the mocked clock.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clock, flush, MS, until } from "./deadline.helpers.ts";
import { deploy, ROUTE } from "./deploy.helpers.ts";
import { COMPONENT, fakeWasm, type RunCall, wasmRig } from "./wasm.helpers.ts";

describe("the signal a component's driver gets", () => {
  it("it is the request's: live until the deadline, then aborted with a TimeoutError", async (t) => {
    const c = clock(t);
    const w = fakeWasm();
    const r = wasmRig({ wasm: w, requestTimeoutMs: MS } as Parameters<typeof wasmRig>[0]);
    const d = await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: COMPONENT });
    assert.equal(d.status, 201, "deploying the component");
    let open!: () => void;
    const held = new Promise<void>((f) => {
      open = f;
    });
    w.invokes.length = 0;
    w.run = async (i) => {
      await held;
      return { ok: true, value: i };
    };
    const p = r.call("POST", `/${ROUTE}`, { as: "alice", body: "x" });
    await until(() => w.invokes.length > 0, "the driver call");
    const sig = (w.invokes[0]?.opts as (RunCall & { signal?: unknown }) | undefined)?.signal;
    assert.ok(sig instanceof AbortSignal, "the driver call got a signal");
    await c.advance(MS - 1);
    assert.equal(sig.aborted, false);
    await c.advance(1);
    assert.equal(sig.aborted, true);
    assert.equal((sig.reason as Error | undefined)?.name, "TimeoutError");
    open();
    await flush();
    await p;
  });
});
