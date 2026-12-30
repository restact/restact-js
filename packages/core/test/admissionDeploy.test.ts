// Admission over deploys and builds (ADR 0036 sections 12 and 13, R7, B4): a deploy's validate or compile holds a slot of the
// deployer's share until it settles, and a cold build holds its leader's, never a waiter's.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { Slot } from "../src/admit.ts";
import { adm, MiB, spyBody, until } from "./admission.helpers.ts";
import { NOTHING_RAN } from "./clientTexts.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { clock, MS, streamRequest, trickleBody } from "./deadline.helpers.ts";
import { deploy, JS, putCode, putPolicy, ROUTE, SRC } from "./deploy.helpers.ts";
import { assertProblem, BASE, stubRunner } from "./helpers.ts";
import { putRaw, verbProblem } from "./invoke.helpers.ts";
import {
  COMPONENT,
  deployWasm,
  envelope,
  fakeWasm,
  steerStore,
  WASM,
  wasmRig,
} from "./wasm.helpers.ts";

for (const [method, path] of [
  ["POST", "/modules?verb=k%3Av&kind=action"],
  ["PUT", "/k:v/code"],
] as const) {
  describe(`${method} ${path} deployment body`, () => {
    const bytes = 16 * MiB;
    const chunks = (...parts: Uint8Array[]) => spyBody(parts).body;

    async function setup(t: TestContext) {
      const r = wasmRig({ admission: adm({ calls: 1, bytes }), requestTimeoutMs: MS });
      assert.equal((await deploy(r, "k:v", { as: "alice" })).status, 201);
      const release = t.mock.method(Slot.prototype, "release");
      const target = `${BASE}/act${path}`;
      const send = (body: ReadableStream<Uint8Array>, type = JS, headers = {}) =>
        r.core.fetch(
          streamRequest(method, target, body, { "content-type": type, ...headers }),
          {},
          target,
        );
      return { r, send, releases: () => release.mock.callCount() };
    }

    it("refuses an excessive declared length before reading or acquiring a slot", async (t) => {
      const { send, releases } = await setup(t);
      const stream = spyBody([]);
      await assertProblem(
        await send(stream.body, JS, { "content-length": String(bytes + 1) }),
        413,
        "payload-too-large",
      );
      assert.equal(stream.pulls, 0);
      assert.equal(releases(), 0);
    });

    it("refuses invalid UTF-8 source", async (t) => {
      const { send, releases } = await setup(t);
      await assertProblem(await send(chunks(Uint8Array.of(0xff))), 400, "invalid-input");
      assert.equal(releases(), 1);
    });

    it("refuses source above the JavaScript limit", async (t) => {
      const { send, releases } = await setup(t);
      await assertProblem(
        await send(chunks(new Uint8Array(256 * 1024 + 1))),
        413,
        "payload-too-large",
      );
      assert.equal(releases(), 1);
    });

    it("refuses an oversized component before compilation", async (t) => {
      const { r, send, releases } = await setup(t);
      await assertProblem(
        await send(chunks(new Uint8Array(r.wasm.maxComponentBytes + 1)), WASM),
        413,
        "payload-too-large",
      );
      assert.equal(r.wasm.compiles.length, 0);
      assert.equal(releases(), 1);
    });

    it("stops reading when the cumulative charge exceeds the caller share", async (t) => {
      const { send, releases } = await setup(t);
      // Neither chunk alone exceeds the share. Admission must charge their cumulative size
      // before the source cap would produce a plain 413.
      const streamed = spyBody([Uint8Array.of(1), new Uint8Array(bytes), Uint8Array.of(2)]);
      const refusal = await assertProblem(await send(streamed.body), 413, "payload-too-large");
      assert.ok(String(refusal.detail).includes(NOTHING_RAN));
      assert.equal(streamed.pulls, 2);
      assert.equal(releases(), 1);
    });

    it("releases the slot when a stream fails after the first chunk", async (t) => {
      const { send, releases } = await setup(t);
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1));
        },
        pull(controller) {
          controller.error(new Error("connection reset"));
        },
      });
      await assert.rejects(send(broken), /connection reset/);
      assert.equal(releases(), 1);
    });

    it("holds the slot until the body deadline and then releases it", async (t) => {
      const c = clock(t);
      const { send, releases } = await setup(t);
      const slow = trickleBody();
      const pending = send(slow.body);
      await until(() => slow.waiting, "first chunk charged");
      await assertProblem(await send(chunks()), 429, "quota");
      assert.equal(releases(), 0, "the pending read still owns the slot");
      await c.advance(MS);
      await assertProblem(await pending, 408, "timeout");
      assert.equal(releases(), 1);
    });

    it("accepts streamed JavaScript source", async (t) => {
      const { send, releases } = await setup(t);
      const source = new TextEncoder().encode(SRC);
      assert.equal((await send(chunks(source.slice(0, 3), source.slice(3)))).status, 200);
      assert.equal(releases(), 1);
    });

    it("passes binary Wasm through without UTF-8 validation", async (t) => {
      const { r, send, releases } = await setup(t);
      const binary = Uint8Array.of(...COMPONENT, 0xff);
      assert.equal((await send(chunks(binary), WASM)).status, 200);
      assert.deepEqual(r.wasm.compiles[0]?.component, binary);
      assert.equal(r.wasm.compiles.length, 1);
      assert.equal(releases(), 1);
    });
  });
}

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
