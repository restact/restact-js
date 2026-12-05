// The request deadline caps a frame's wall and reaches the runner (#240, the request deadline record, sections 2, 3 and 6): the figure the
// runner is handed, the signal, a composed child, `core.invoke` and the separation of two requests.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, composeRig, post, prog } from "./compose.helpers.ts";
import {
  answered,
  answeredAfter,
  callVerb,
  clock,
  DETAIL,
  deployed,
  flush,
  isPending,
  MS,
  optsOf,
  until,
} from "./deadline.helpers.ts";
import { deploy, ROUTE } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, who } from "./invoke.helpers.ts";
import { COMPONENT, fakeWasm, type RunCall, wasmRig } from "./wasm.helpers.ts";

describe("the request deadline caps a frame's wall", () => {
  it("requestTimeoutMs 10,000 and wall_ms 30,000: the runner's deadlineMs is at most 10,000", async (t) => {
    const { r } = await deployed(t, { ms: 10_000 });
    await put(r, "w:v", { src: "x", query: "wall_ms=30000" });
    const res = await r.call("POST", "/w:v", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    const ms = optsOf(r.stub).deadlineMs;
    assert.ok(ms <= 10_000 && ms > 0, `deadlineMs ${ms}`);
  });

  it("time spent before the runner is taken from the wall: 4 s on the lookup leaves at most 6 s", async (t) => {
    const { c, slow, r } = await deployed(t, { ms: 10_000 });
    await put(r, "w:v", { src: "x", query: "wall_ms=30000" });
    r.stub.calls.length = 0;
    const h = slow.hold("verbs.candidates");
    const p = r.call("POST", "/w:v", { as: "alice", body: "x" });
    await slow.reached("verbs.candidates");
    await c.skew(4_000);
    await h.release();
    assert.equal((await answeredAfter(p)).status, 200);
    const ms = optsOf(r.stub).deadlineMs;
    assert.ok(ms <= 6_000 && ms > 0, `deadlineMs ${ms}`);
  });

  it("requestTimeoutMs 45,000 and the default wall: deadlineMs stays 2000, and the runner gets the signal", async (t) => {
    const { r } = await deployed(t, { ms: 45_000 });
    assert.equal((await callVerb(r)).status, 200);
    assert.equal(optsOf(r.stub).deadlineMs, 2000);
    assert.ok(optsOf(r.stub).signal instanceof AbortSignal, "signal in the runner's options");
  });

  it("a composed child that reports more remainingMs than the tree has is held to the time left", async (t) => {
    clock(t);
    const r = composeRig({ requestTimeoutMs: 10_000 });
    await put(r, "c:v", { src: prog(["out", "ok"]), query: "wall_ms=30000" });
    await act(r, "p:v", [["call", "c:v", { remaining: 60_000 }]], ["c:v"], "wall_ms=30000");
    r.stub.calls.length = 0;
    assert.equal((await post(r, "p:v")).status, 200);
    const child = r.stub.calls[1]?.opts.deadlineMs ?? Number.POSITIVE_INFINITY;
    assert.ok(child <= 10_000, `the child's deadlineMs ${child}`);
  });
});

describe("the signal the runner gets", () => {
  it("it is the request's: live until the deadline, then aborted with a TimeoutError", async (t) => {
    const { c, r } = await deployed(t);
    let open!: () => void;
    const held = new Promise<void>((f) => {
      open = f;
    });
    r.stub.handler = async () => {
      await held;
      return { ok: true, value: new TextEncoder().encode("out") };
    };
    const p = callVerb(r);
    await until(() => r.stub.calls.length > 0, "the runner call");
    const sig = optsOf(r.stub).signal;
    assert.ok(sig instanceof AbortSignal, "the runner call got a signal");
    await c.advance(MS - 1);
    assert.equal(sig.aborted, false);
    await c.advance(1);
    assert.equal(sig.aborted, true);
    assert.equal((sig.reason as Error | undefined)?.name, "TimeoutError");
    open();
    await flush();
    await p;
  });

  // ADR 0022 section 6: deadlineMs ends a driver's run in time, and the signal lets the pool drop a queued job or end a
  // worker once the request has gone.
  it("a component's driver gets the same: live until the deadline, then aborted with a TimeoutError", async (t) => {
    const c = clock(t);
    const w = fakeWasm();
    const r = wasmRig({ wasm: w, requestTimeoutMs: MS });
    const d = await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: COMPONENT });
    assert.equal(d.status, 201, "deploying the component");
    w.invokes.length = 0;
    // A driver that rejects when its signal aborts, as fetch does, ends in the deadline's 504.
    w.run = (_i, o) =>
      new Promise((_ok, no) => {
        (o as RunCall & { signal?: AbortSignal }).signal?.addEventListener("abort", () =>
          no(new Error("aborted")),
        );
      });
    const p = r.call("POST", `/${ROUTE}`, { as: "alice", body: "x" });
    await until(() => w.invokes.length > 0, "the driver call");
    const sig = (w.invokes[0]?.opts as (RunCall & { signal?: unknown }) | undefined)?.signal;
    assert.ok(sig instanceof AbortSignal, "the driver call got a signal");
    await c.advance(MS - 1);
    assert.equal(sig.aborted, false);
    await c.advance(1);
    assert.equal(sig.aborted, true);
    assert.equal((sig.reason as Error | undefined)?.name, "TimeoutError");
    await assertProblem(await answeredAfter(p), 504, "timeout");
  });
});

describe("core.invoke", () => {
  it("a call past the deadline returns { ok: false, status: 504, code: timeout }", async (t) => {
    const { c, slow, r } = await deployed(t);
    slow.hold("verbs.candidates");
    const p = r.core.invoke("k:v", new Uint8Array(), { principal: who("alice") });
    await slow.reached("verbs.candidates");
    await c.advance(MS);
    assert.equal(await isPending(p), false, "invoke returned at the deadline");
    const out = await p;
    assert.deepEqual([out.ok, !out.ok && out.status, !out.ok && out.code], [false, 504, "timeout"]);
    assert.equal(!out.ok && out.detail, DETAIL, "the fixed detail");
  });
});

describe("a runner that ignores the signal", () => {
  it("and returns after the deadline with nothing to commit answers 200: a true answer that wrote nothing (#240)", async (t) => {
    const { c, r } = await deployed(t);
    let finish: () => void = () => {};
    r.stub.handler = () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true, value: new TextEncoder().encode("late") });
      });
    const p = callVerb(r);
    await until(() => r.stub.calls.length === 1, "the runner was called");
    await c.advance(MS);
    finish();
    const res = await answered(p);
    assert.equal(res.status, 200);
  });
});

describe("a runner that rejects when the signal aborts", () => {
  it("is still the deadline's 504 with the fixed detail, not a 500 (#240)", async (t) => {
    const { c, r } = await deployed(t);
    r.stub.handler = (call) =>
      new Promise((_resolve, reject) => {
        (call.opts as { signal?: AbortSignal }).signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "TimeoutError")),
        );
      });
    const p = callVerb(r);
    await until(() => r.stub.calls.length === 1, "the runner was called");
    await c.advance(MS);
    const res = await answered(p);
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
  });
});

describe("one deadline per request", () => {
  it("a store call held for request A times A out and leaves B, which started 6 s later, running", async (t) => {
    const { c, slow, r } = await deployed(t);
    const a = slow.queue("verbs.candidates");
    const pa = callVerb(r);
    await slow.reached("verbs.candidates");
    await c.advance(6_000);
    const b = slow.queue("verbs.candidates");
    const pb = callVerb(r);
    await slow.reached("verbs.candidates", 2);
    await c.advance(4_000);
    const resA = await answered(pa);
    assert.equal((await assertProblem(resA, 504, "timeout")).detail, DETAIL);
    assert.equal(await isPending(pb), true, "B has 6 s left");
    await a.release();
    await b.release();
    assert.equal((await answeredAfter(pb)).status, 200);
  });
});
