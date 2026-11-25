// The request deadline at the steps of a deploy that run the runner or the driver (#240, the request deadline record,
// section 4 and choice 10): `validate` for a script and `compile` for a component. Held past the deadline each answers
// 504, writes nothing, and was given the request's signal; failing before the deadline they keep their own answers.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rig } from "./dataPlane.helpers.ts";
import { clock, DETAIL, flush, MS, slowStore, until } from "./deadline.helpers.ts";
import { deploy, ROUTE } from "./deploy.helpers.ts";
import { assertProblem, stubRunner } from "./helpers.ts";
import { deployWasm, envelope, fakeWasm, wasmRig } from "./wasm.helpers.ts";

const aborted = (s: AbortSignal | undefined) => s instanceof AbortSignal && s.aborted;

// A runner whose validate is held until the test settles it; every call's source and signal are kept.
function holdingValidate() {
  const signals: (AbortSignal | undefined)[] = [];
  let settle: (
    v: { ok: true } | { ok: false; error: { code: string; message: string; minted: true } },
  ) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const runner = Object.assign(stubRunner(), {
    preempts: true,
    validate(_src: string, o?: { signal?: AbortSignal }) {
      signals.push(o?.signal);
      return new Promise<
        { ok: true } | { ok: false; error: { code: string; message: string; minted: true } }
      >((res, rej) => {
        settle = res;
        reject = rej;
      });
    },
  });
  return {
    runner,
    signals,
    settle: (v: Parameters<typeof settle>[0]) => settle(v),
    reject: (e: unknown) => reject(e),
  };
}
const puts = (slow: ReturnType<typeof slowStore>) =>
  slow.calls.filter((c) => c.store === "verbs" && c.method === "put");

describe("deploy: validate", () => {
  it("held past the deadline is 504 with the fixed detail, writes nothing, and had the request's signal", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const v = holdingValidate();
    const r = rig({ runner: v.runner, verbs: slow.verbs, requestTimeoutMs: MS });
    const p = deploy(r, ROUTE, { as: "alice" });
    await until(() => v.signals.length === 1, "validate was called");
    assert.ok(v.signals[0] instanceof AbortSignal, "validate got opts.signal");
    assert.equal(v.signals[0]?.aborted, false, "not aborted before the deadline");
    await c.advance(MS);
    const res = await p;
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
    assert.equal(aborted(v.signals[0]), true, "aborted at the deadline");
    assert.equal(puts(slow).length, 0, "verbs.put was never called");
    v.settle({ ok: true });
    await flush();
    assert.equal(puts(slow).length, 0, "nor after the validation finishes late");
  });

  it("failing before the deadline keeps its own answer: a validate that throws is 503, not 504", async (t) => {
    clock(t);
    const v = holdingValidate();
    const r = rig({ runner: v.runner, requestTimeoutMs: MS });
    const p = deploy(r, ROUTE, { as: "alice" });
    await until(() => v.signals.length === 1, "validate was called");
    v.reject(new Error("boom"));
    await assertProblem(await p, 503, "unavailable");
  });
});

describe("deploy: compile", () => {
  it("held past the deadline is 504 with the fixed detail, writes nothing, and had the request's signal", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    let open: () => void = () => {};
    const w = fakeWasm(
      () =>
        new Promise((res) => {
          open = () => res(envelope());
        }),
    );
    const r = wasmRig({ wasm: w, verbs: slow.verbs, requestTimeoutMs: MS });
    const p = deployWasm(r, ROUTE);
    await until(() => w.compileSignals.length === 1, "compile was called");
    assert.ok(w.compileSignals[0] instanceof AbortSignal, "compile got the request's signal");
    assert.equal(w.compileSignals[0]?.aborted, false, "not aborted before the deadline");
    await c.advance(MS);
    const res = await p;
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
    assert.equal(aborted(w.compileSignals[0]), true, "aborted at the deadline");
    assert.equal(puts(slow).length, 0, "verbs.put was never called");
    open();
    await flush();
    assert.equal(puts(slow).length, 0, "nor after the compile finishes late");
  });

  it("an unavailable outcome before the deadline is 503, a thrown compile is 500", async (t) => {
    clock(t);
    const w = fakeWasm(() => ({
      ok: false,
      error: { code: "unavailable", message: "pool busy", minted: true },
    }));
    const r = wasmRig({ wasm: w, requestTimeoutMs: MS });
    await assertProblem(await deployWasm(r, ROUTE), 503, "unavailable");
    const w2 = fakeWasm(() => {
      throw new Error("boom");
    });
    const r2 = wasmRig({ wasm: w2, requestTimeoutMs: MS });
    await assertProblem(await deployWasm(r2, ROUTE), 500, "internal");
  });
});
