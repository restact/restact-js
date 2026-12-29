// The core asks the driver to hold each shared build, with the writes that store it, so that a platform which drops an
// ended request's work keeps the build for the requests that wait on it (#707). The held promise is the build and its
// writes; a deploy's compile and a warm call are held by nothing.
import assert from "node:assert/strict";
import { it } from "node:test";
import { until } from "./deadline.helpers.ts";
import { deployWasm, envelope, fakeWasm, gate, steerStore, wasmRig } from "./wasm.helpers.ts";

async function rig(hold: (p: Promise<unknown>) => void) {
  const w = Object.assign(fakeWasm(), { hold });
  const steer = steerStore();
  const put = gate();
  const r = wasmRig({
    wasm: w,
    artifacts: (i) => {
      const s = steer.wrap(i);
      return {
        get: (key, o) => s.get(key, o),
        put: async (key, bytes, o) => {
          if (steer.mode === "miss") await put.p;
          await s.put(key, bytes, o);
        },
      };
    },
  });
  assert.equal((await deployWasm(r, "k:v")).status, 201);
  return { w, steer, put, call: () => r.call("POST", "/k:v", { as: "alice", body: "x" }) };
}

it("one shared build is held once, until its artifact is written", async () => {
  const held: Promise<unknown>[] = [];
  const k = await rig((p) => void held.push(p));
  assert.equal((await k.call()).status, 200);
  assert.equal(held.length, 0, "neither the deploy nor a call that finds its artifact");

  const build = gate();
  k.steer.mode = "miss";
  k.steer.puts.length = 0;
  k.w.compiles.length = 0;
  k.w.next = async () => {
    await build.p;
    return envelope();
  };
  const calls = [k.call(), k.call()];
  await until(() => k.w.compiles.length >= 1, "the build started");
  assert.equal(held.length, 1);
  let settled = false;
  void held[0]?.then(() => {
    settled = true;
  });
  build.open();
  await Promise.race(calls); // the waiter needs the build alone
  assert.equal(settled, false, "still held while the artifact is being written");
  k.put.open();
  for (const c of await Promise.all(calls)) assert.equal(c.status, 200);
  await held[0];
  assert.equal(k.steer.puts.length, 1);
  assert.equal(k.w.compiles.length, 1);
  assert.equal(held.length, 1);
});

it("a hold that throws fails the call, so a wrong one is seen", async () => {
  const k = await rig(() => {
    throw new TypeError("Illegal invocation");
  });
  const build = gate();
  k.steer.mode = "miss";
  k.steer.puts.length = 0;
  k.w.compiles.length = 0;
  k.w.next = async () => {
    await build.p;
    return envelope();
  };
  k.put.open();
  const calls = [k.call(), k.call()];
  await until(() => k.w.compiles.length >= 1, "the build started");
  build.open();
  const got = await Promise.all(calls);
  assert.deepEqual(got.map((r) => r.status).sort(), [200, 500], "a waiter keeps its answer");
  for (const r of got) assert.doesNotMatch(await r.text(), /Illegal/);
  assert.equal(k.w.compiles.length, 1);
  assert.equal(k.steer.puts.length, 1);
  k.steer.mode = "pass";
  assert.equal((await k.call()).status, 200, "the stored artifact serves the next call");
});
