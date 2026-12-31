// The request deadline at the artifact steps of a component verb (#240, the request deadline record, sections 3 and 5): the artifact read, a
// cold build, the figure the driver is handed and the writes around a build. Time is the mocked clock; the build is a
// held promise the test opens.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import {
  answeredAfter,
  clock,
  DETAIL,
  flush,
  gate,
  MS,
  slowStore,
  until,
} from "./deadline.helpers.ts";
import { assertProblem } from "./helpers.ts";
import {
  deployWasm,
  ENV_SHA,
  envelope,
  fakeWasm,
  PIN,
  putWasmRaw,
  steerStore,
  wasmRig,
} from "./wasm.helpers.ts";

const timeout = async (p: Promise<Response>) => {
  const body = await assertProblem(await answeredAfter(p), 504, "timeout");
  assert.equal(body.detail, DETAIL, "the fixed detail");
};

// A core on a fake driver behind the slow wrapper and a steerable artifact store, with the clock mocked.
// The stores keep `sync` (keepSync): in process, ADR 0025 section 6 refuses a component that imports object over async
// stores (403 disallowed-import), and the sync flag is only what the grant reads. asyncImports instead would put the
// driver on the async-import path, which is not what these tests exercise. The holds still make the held calls async.
// `build` holds every compile until the test opens it.
function wasmCore(t: TestContext, ms = MS) {
  const c = clock(t);
  const slow = slowStore(t, { keepSync: true });
  const steer = steerStore();
  const build = gate();
  const w = fakeWasm();
  const r = wasmRig({
    wasm: w,
    objects: slow.objects,
    verbs: slow.verbs,
    artifacts: (i) => slow.artifacts(steer.wrap(i)),
    requestTimeoutMs: ms,
  });
  // The deploy compiles at once; after it, a cold build waits for the test.
  const goCold = () => {
    steer.mode = "miss";
    w.next = async () => {
      await build.p;
      return envelope();
    };
  };
  const reset = () => {
    slow.calls.length = 0;
    steer.gets.length = 0;
    steer.puts.length = 0;
    w.compiles.length = 0;
    w.invokes.length = 0;
    r.spy.calls.length = 0;
    r.verbs.calls.length = 0;
  };
  return { c, slow, steer, build, w, r, goCold, reset };
}
type Core = ReturnType<typeof wasmCore>;
// The cold build has been started, so the build's wait timer exists.
const built = (k: Core) => until(() => k.w.compiles.length >= 1, "the build started");

async function deployed(t: TestContext, o: { ms?: number; query?: string } = {}) {
  const k = wasmCore(t, o.ms);
  const res = await deployWasm(k.r, "k:v", o.query === undefined ? {} : { query: o.query });
  assert.equal(res.status, 201, "deploying k:v");
  k.reset();
  return k;
}
const call = (k: Core) => k.r.call("POST", "/k:v", { as: "alice", body: "x" });

describe("a component verb's artifact steps end at the request deadline", () => {
  it("an artifact read held past the deadline is 504 timeout", async (t) => {
    const k = await deployed(t);
    k.slow.hold("artifacts.get");
    const p = call(k);
    await k.slow.reached("artifacts.get");
    await k.c.advance(MS);
    await timeout(p);
    assert.equal(k.w.invokes.length, 0, "the driver never ran");
  });

  it("a cold build held past the deadline is 504, not the 503 of a build that outran its wait", async (t) => {
    const k = await deployed(t);
    k.goCold();
    const p = call(k);
    await built(k);
    await k.c.advance(MS - 1);
    await k.c.advance(1);
    await timeout(p);
    assert.equal(k.w.invokes.length, 0, "the driver never ran");
    k.build.open();
    await flush();
  });

  it("a build wait that the request deadline bounded is 504 even when its timer fires before the abort", async (t) => {
    const k = await deployed(t);
    k.goCold();
    const held = k.slow.hold("artifacts.get");
    const p = call(k);
    await k.slow.reached("artifacts.get");
    // The read ends 5 ms into the request: the build's wait is then due 5 ms before the deadline.
    await k.c.skew(5);
    await held.release();
    await built(k);
    // The wait timer fires first, while the clock still reads before the deadline and the abort has not run.
    t.mock.timers.tick(MS - 5);
    await flush();
    await timeout(p);
    assert.equal(k.w.invokes.length, 0, "the driver never ran");
    k.build.open();
    await flush();
  });

  it("a build held past 30 s with time left is still 503 unavailable, and the read was given the live signal", async (t) => {
    const k = await deployed(t, { ms: 60_000 });
    k.goCold();
    const p = call(k);
    await built(k); // the build's wait timer exists before time passes
    await k.c.advance(30_000);
    await assertProblem(await answeredAfter(p), 503, "unavailable");
    const sig = k.slow.calls.find((x) => x.method === "get" && x.store === "artifacts")?.signal;
    assert.ok(sig instanceof AbortSignal, "the artifact read got opts.signal");
    // The request's end aborted it once the answer was out; the deadline (30 s away) never did.
    assert.equal(
      (sig.reason as Error | undefined)?.name,
      "AbortError",
      "the request deadline is 30 s away",
    );
    k.build.open();
    await flush();
  });

  it("a build that ends with time left runs the driver under the smaller of wall_ms and the time left", async (t) => {
    const k = await deployed(t, { query: "wall_ms=30000" });
    k.goCold();
    const p = call(k);
    await built(k);
    await k.c.skew(4_000);
    k.build.open();
    assert.equal((await answeredAfter(p)).status, 200);
    const ms = k.w.invokes[0]?.opts.deadlineMs ?? Number.POSITIVE_INFINITY;
    assert.ok(ms > 0 && ms <= MS - 4_000, `deadlineMs ${ms}`);
  });
});

describe("the writes around a shared build", () => {
  it("a throwing hold reports the failure without failing the compile or its writes", async (t) => {
    const k = await deployed(t);
    const warn = t.mock.method(console, "warn", () => {});
    Object.assign(k.w, {
      hold() {
        throw new Error("private details");
      },
    });
    k.goCold();
    const p = call(k);
    await built(k);
    k.build.open();
    assert.equal((await answeredAfter(p)).status, 200);
    assert.equal(k.steer.puts.length, 1);
    assert.deepEqual(
      warn.mock.calls.map((c) => c.arguments),
      [["restact: wasmVerbs.hold threw. Shared build writes may stop when the request ends."]],
    );
  });

  it("a stalled put releases the hold 30 s from compile start, even after the leader timed out", async (t) => {
    const k = await deployed(t);
    const holds: Promise<unknown>[] = [];
    Object.assign(k.w, { hold: (p: Promise<unknown>) => holds.push(p) });
    k.goCold();
    k.slow.hold("artifacts.put");
    const p = call(k);
    await built(k);
    assert.equal(holds.length, 1);
    let released = false;
    void holds[0]?.then(() => {
      released = true;
    });
    await k.c.advance(2000);
    k.build.open();
    await k.slow.reached("artifacts.put");
    await k.c.advance(MS - 2000);
    await timeout(p);
    await k.c.advance(29_999 - MS);
    assert.equal(released, false);
    await k.c.advance(1);
    assert.equal(released, true);
  });

  it("a build released after the 504 still stores its artifact and lists the pin on the record", async (t) => {
    const k = wasmCore(t);
    const enlist = k.slow.hold("verbs.put");
    let released = false;
    Object.assign(k.w, {
      hold: (p: Promise<unknown>) =>
        p.then(() => {
          released = true;
        }),
    });
    // The record does not list this pin, so the leader's writes are an artifact put and an enlist.
    await putWasmRaw(k.r, "k:v", {}, { artifactHashes: [] });
    k.reset();
    k.goCold();
    const p = call(k);
    await built(k);
    await k.c.advance(MS);
    await timeout(p);
    assert.deepEqual(k.steer.puts, [], "nothing stored while the build is held");
    k.build.open();
    await until(() => k.steer.puts.length >= 1, "the artifact put");
    assert.equal(k.steer.puts.length, 1, "the artifact is stored although its caller is gone");
    await until(() => k.slow.methods("verbs").includes("verbs.put"), "the enlist");
    await flush();
    assert.equal(released, false, "still held through the record write");
    await enlist.release();
    await until(() => released, "the hold ends when the writes settle");
    const rec = await k.r.innerVerbs.get("k", "v");
    assert.deepEqual(
      (rec?.artifactHashes ?? []).map((h) => [h.pin, h.sha256]),
      [[PIN, ENV_SHA]],
      "the record lists the pin",
    );
  });

  it("the deploy's own artifact put is skipped once the deadline has passed, and the answer is 504", async (t) => {
    const k = wasmCore(t);
    // a strict create is written through putBound (ADR 0027), so that is the write held here
    const h = k.slow.hold("verbs.putBound");
    const p = deployWasm(k.r, "k:v", { as: "alice" });
    await k.slow.reached("verbs.putBound");
    await k.c.skew(MS);
    await h.release();
    await timeout(p);
    assert.deepEqual(k.slow.methods("artifacts"), [], "no artifact put after the deadline");
    assert.equal(k.steer.puts.length, 0);
  });

  // The record is written first, so the deploy's answer for a put that outlasts the request is the deadline's, and the
  // put is told to stop through the request's signal.
  it("the deploy's own artifact put held past the deadline is 504, the record is written, and the put got the live signal", async (t) => {
    const k = wasmCore(t);
    const h = k.slow.hold("artifacts.put");
    const p = deployWasm(k.r, "k:v", { as: "alice" });
    await k.slow.reached("artifacts.put");
    const sig = k.slow.calls.find((x) => x.store === "artifacts" && x.method === "put")?.signal;
    assert.ok(sig instanceof AbortSignal, "the put was given the request's signal");
    assert.equal(sig.aborted, false, "live before the deadline");
    await k.c.advance(MS);
    await timeout(p);
    assert.equal(sig.aborted, true, "aborted at the deadline");
    assert.ok(await k.r.innerVerbs.get("k", "v"), "the record was written before the put");
    await h.release();
  });

  it("the deploy's own artifact put failing before the deadline is ignored: the deploy is still 201", async (t) => {
    const k = wasmCore(t);
    const h = k.slow.hold("artifacts.put");
    const p = deployWasm(k.r, "k:v", { as: "alice" });
    await k.slow.reached("artifacts.put");
    await h.fail(new Error("artifact store down"));
    const res = await answeredAfter(p);
    assert.equal(res.status, 201, await res.clone().text());
    assert.ok(await k.r.innerVerbs.get("k", "v"), "the record stands");
  });
});
