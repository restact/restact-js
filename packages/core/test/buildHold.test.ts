// The core and the Dynamic Workers front together: each shared build, with the writes that store it, is passed once to the
// host's waitUntil, for at most 30 s (#707). Nothing holds a deploy's compile or a call that finds its artifact.
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { answeredAfter, clock, gate, MS, slowStore, until } from "./deadline.helpers.ts";
import { deployWasm, envelope, fakeWasm, steerStore, wasmRig } from "./wasm.helpers.ts";
import { front } from "./workerdFront.helpers.ts";

async function rig(t: TestContext) {
  const held: Promise<unknown>[] = [];
  const { driver } = await front(
    { uncontained: true, waitUntil: (p: Promise<unknown>) => void held.push(p) },
    { frozen: false },
  );
  held.length = 0; // the driver tries waitUntil once when it is built
  const { hold } = (driver as unknown as { wasmVerbs: { hold(p: Promise<unknown>): void } })
    .wasmVerbs;
  const c = clock(t);
  const slow = slowStore(t, { keepSync: true });
  const w = Object.assign(fakeWasm(), { hold });
  const steer = steerStore();
  const build = gate();
  const r = wasmRig({
    wasm: w,
    objects: slow.objects,
    verbs: slow.verbs,
    artifacts: (i) => slow.artifacts(steer.wrap(i)),
    requestTimeoutMs: MS,
  });
  const call = () => r.call("POST", "/k:v", { as: "alice", body: "x" });
  assert.equal((await deployWasm(r, "k:v")).status, 201);
  assert.equal((await call()).status, 200);
  assert.equal(held.length, 0, "neither the deploy nor a call that finds its artifact");
  steer.mode = "miss";
  steer.puts.length = 0;
  w.compiles.length = 0;
  slow.calls.length = 0;
  w.next = async () => {
    await build.p;
    return envelope();
  };
  return { held, c, slow, w, steer, build, call };
}

const settled = (p: Promise<unknown> | undefined) => {
  const s = { done: false };
  void p?.then(() => {
    s.done = true;
  });
  return s;
};

it("one shared build is held once, until its artifact is written", async (t) => {
  const k = await rig(t);
  const put = k.slow.hold("artifacts.put");
  const calls = [k.call(), k.call()];
  await until(() => k.w.compiles.length >= 1, "the build started");
  assert.equal(k.held.length, 1);
  const hold = settled(k.held[0]);
  k.build.open();
  await k.slow.reached("artifacts.put");
  assert.equal(
    (await answeredAfter(Promise.race(calls))).status,
    200,
    "a waiter needs the build alone",
  );
  assert.equal(hold.done, false, "still held while the artifact is being written");
  await put.release();
  for (const p of calls) assert.equal((await answeredAfter(p)).status, 200);
  await until(() => hold.done, "the hold ends with the writes");
  assert.deepEqual([k.steer.puts.length, k.w.compiles.length, k.held.length], [1, 1, 1]);
});

it("a store that never answers is held for 30 s from the start of the compile", async (t) => {
  const k = await rig(t);
  k.slow.hold("artifacts.put");
  const leader = k.call();
  await until(() => k.w.compiles.length >= 1, "the build started");
  const hold = settled(k.held[0]);
  const waiter = k.call();
  await k.c.advance(2_000);
  k.build.open();
  await k.slow.reached("artifacts.put");
  assert.equal((await answeredAfter(waiter)).status, 200);
  await k.c.advance(MS - 2_000);
  assert.equal((await answeredAfter(leader)).status, 504);
  await k.c.advance(29_999 - MS);
  assert.equal(hold.done, false);
  await k.c.advance(1);
  assert.equal(hold.done, true);
  assert.equal(k.held.length, 1);
});
