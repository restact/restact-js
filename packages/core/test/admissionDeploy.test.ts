// Admission over deploys and builds (ADR 0036 sections 12 and 13, R7, B4): a deploy's validate or compile holds a slot of the
// deployer's share until it settles, and a cold build holds its leader's, never a waiter's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm, MiB, until } from "./admission.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { deploy, putCode, putPolicy, ROUTE } from "./deploy.helpers.ts";
import { assertProblem, stubRunner } from "./helpers.ts";
import { putRaw, verbProblem } from "./invoke.helpers.ts";
import { COMPONENT, deployWasm, envelope, fakeWasm, steerStore, wasmRig } from "./wasm.helpers.ts";

describe("a JavaScript deploy holds the deployer's slot while it validates", () => {
  it("a second deploy by the same caller over calls: 1 is 429 quota, nothing stored, its body unread", async (t) => {
    let open!: () => void;
    const gate = new Promise<void>((f) => {
      open = f;
    });
    let validating = 0;
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      async validate() {
        validating++;
        await gate;
        return { ok: true as const };
      },
    });
    const r = rig({ runner, admission: adm({ calls: 1 }) });
    t.after(() => open());
    // A deploy that should have been refused would wait here for a release that comes after its own assertion.
    setTimeout(open, 3000).unref();
    const first = deploy(r, ROUTE, { as: "alice" });
    await until(() => validating === 1, "validate held");
    const res = await deploy(r, "animals/dogs/rex:noise", { as: "alice" });
    await assertProblem(res, 429, "quota");
    assert.equal(res.headers.get("retry-after"), "1");
    assert.equal(validating, 1, "the refused deploy never reached validate");
    // Another deployer is untouched.
    const bob = deploy(r, "animals/dogs/bo:noise", { as: "bob" });
    await until(() => validating === 2, "bob's validate ran");
    open();
    assert.equal((await first).status, 201);
    assert.equal((await bob).status, 201);
    assert.equal(
      (await r.call("GET", "/animals/dogs/rex:noise", { as: "alice" })).status,
      404,
      "the refused deploy stored nothing",
    );
    assert.equal(
      (await deploy(r, "animals/dogs/rex:noise", { as: "alice" })).status,
      201,
      "the slot returned",
    );
  });
});

describe("PUT .../code is admitted like a deploy (R7)", () => {
  it("a second code write by the same caller over calls: 1 is 429 quota and nothing is stored", async (t) => {
    let open!: () => void;
    const gate = new Promise<void>((f) => {
      open = f;
    });
    let validating = 0;
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      async validate() {
        validating++;
        await gate;
        return { ok: true as const };
      },
    });
    const r = rig({ runner, admission: adm({ calls: 1 }) });
    await putRaw(r, "animals:noise"); // what the code writes override
    t.after(() => open());
    // A write that should have been refused would wait here for a release that comes after its own assertion.
    setTimeout(open, 3000).unref();
    const first = putCode(r, "/animals/dogs/fido:noise", { as: "alice" });
    await until(() => validating === 1, "validate held");
    const res = await putCode(r, "/animals/dogs/rex:noise", { as: "alice" });
    await assertProblem(res, 429, "quota");
    assert.equal(res.headers.get("retry-after"), "1");
    assert.equal(validating, 1, "the refused write never reached validate");
    open();
    assert.equal((await first).status, 201);
    assert.equal(
      (await putCode(r, "/animals/dogs/rex:noise", { as: "alice" })).status,
      201,
      "the slot returned",
    );
  });
});

describe("a component deploy holds the deployer's slot while it compiles", () => {
  it("a second deploy by the same caller over calls: 1 is 429 quota and the driver compiled once", async (t) => {
    let open!: () => void;
    const gate = new Promise<void>((f) => {
      open = f;
    });
    const w = fakeWasm();
    w.next = async () => {
      await gate;
      return envelope();
    };
    const r = wasmRig({ wasm: w, admission: adm({ calls: 1 }) });
    t.after(() => open());
    // A deploy that should have been refused would wait here for a release that comes after its own assertion.
    setTimeout(open, 3000).unref();
    const first = deployWasm(r, "a:v", { src: COMPONENT });
    await until(() => w.compiles.length === 1, "compile held");
    await assertProblem(await deployWasm(r, "b:v", { src: COMPONENT }), 429, "quota");
    assert.equal(w.compiles.length, 1);
    open();
    assert.equal((await first).status, 201);
  });
});

describe("a cold build holds its leader's share and no waiter's", () => {
  it("while alice's call leads a build of a 9 MiB component, alice has too little room for 8 MiB more and bob, a waiter on the same build, is not charged for it", async (t) => {
    const steer = steerStore();
    let open!: () => void;
    const gate = new Promise<void>((f) => {
      open = f;
    });
    const w = Object.assign(fakeWasm(), { maxComponentBytes: 10 * MiB });
    const big = new Uint8Array(9 * MiB);
    big.set(COMPONENT);
    const r = wasmRig({
      wasm: w,
      artifacts: (i) => steer.wrap(i),
      admission: adm({ maxBytes: 64 * MiB, bytes: 16 * MiB }),
      maxObjectBytes: 12 * MiB,
    });
    t.after(() => open());
    // A deploy that should have been refused would wait here for a release that comes after its own assertion.
    setTimeout(open, 3000).unref();
    assert.equal((await deployWasm(r, "k:v", { src: big })).status, 201);
    assert.ok((await putPolicy(r, "/k:v", { execute: ["public"] }, "alice")).status < 300);
    steer.mode = "miss";
    w.compiles.length = 0;
    w.next = async () => {
      await gate;
      return envelope();
    };
    const lead = r.call("POST", "/k:v", { as: "alice", body: "x" });
    await until(() => w.compiles.length === 1, "alice leads the build");
    const wait = r.call("POST", "/k:v", { as: "bob", body: "x" });
    await new Promise((f) => setTimeout(f, 100));
    assert.equal(w.compiles.length, 1, "bob waits on alice's build");
    // 9 MiB for the build plus 8 MiB of input is past alice's 16 MiB.
    await verbProblem(
      await r.call("POST", "/k:v", { as: "alice", body: new Uint8Array(8 * MiB) }),
      429,
      "quota",
    );
    open();
    assert.equal((await lead).status, 200);
    assert.equal((await wait).status, 200, "the waiter was not refused");
  });

  it("the leader's charge ends with the build: while its own call still runs it has room again for 8 MiB (no double charge)", async (t) => {
    const steer = steerStore();
    let open!: () => void;
    const gate = new Promise<void>((f) => {
      open = f;
    });
    let hold!: () => void;
    const held = new Promise<void>((f) => {
      hold = f;
    });
    const w = Object.assign(fakeWasm(), { maxComponentBytes: 10 * MiB });
    const big = new Uint8Array(9 * MiB);
    big.set(COMPONENT);
    const r = wasmRig({
      wasm: w,
      artifacts: (i) => steer.wrap(i),
      admission: adm({ maxBytes: 64 * MiB, bytes: 16 * MiB }),
      maxObjectBytes: 12 * MiB,
    });
    t.after(() => {
      open();
      hold();
    });
    // Nothing here may wait past the test: a call that should have been refused would hold for a release that comes
    // after its own assertion.
    setTimeout(open, 3000).unref();
    setTimeout(hold, 3000).unref();
    assert.equal((await deployWasm(r, "k:v", { src: big })).status, 201);
    assert.ok((await putPolicy(r, "/k:v", { execute: ["public"] }, "alice")).status < 300);
    steer.mode = "miss";
    w.compiles.length = 0;
    w.next = async () => {
      await gate;
      return envelope();
    };
    // The leader's own call (a one-byte input) stays in the runner; a larger input answers at once.
    w.run = async (i) => {
      if (i.length < 100) await held;
      return { ok: true, value: new Uint8Array([1]) };
    };
    const lead = r.call("POST", "/k:v", { as: "alice", body: "x" });
    await until(() => w.compiles.length === 1, "alice leads the build");
    open();
    await until(() => w.invokes.length === 1, "the leader's call is running");
    steer.mode = "pass";
    // 9 MiB held by the build would be 9 + 8 past alice's 16 MiB; the build's charge is back, so this fits.
    const more = await r.call("POST", "/k:v", { as: "alice", body: new Uint8Array(8 * MiB) });
    assert.equal(more.status, 200, "the build's charge was given back");
    hold();
    assert.equal((await lead).status, 200);
  });
});
