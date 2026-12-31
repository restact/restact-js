// Admission over invocations (ADR 0036 sections 9 to 14, R3 to R8, R12): every verb call holds a slot from its admission
// until it settles, a refused root is "nothing ran" with Retry-After 1 and its body unread, and a refused child is the
// parent's to handle. The runner holds each call it has run until the test lets go, so what a caller holds at once is
// counted without a clock.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adm,
  arig,
  chain,
  enc,
  eventually,
  MiB,
  okVerb,
  okVerbPublic,
  passedUp,
  post,
  prog,
  refusedRoot,
  send,
  spyBody,
  until,
} from "./admission.helpers.ts";
import { NOTHING_RAN } from "./clientTexts.helpers.ts";
import { act, type CRig, calls as edges } from "./compose.helpers.ts";
import { streamRequest, trickleBody } from "./deadline.helpers.ts";
import { deploy, putPolicy, rig } from "./deploy.helpers.ts";
import { BASE, outOk, stubRunner } from "./helpers.ts";
import { put, verbProblem, who } from "./invoke.helpers.ts";

const holdTwo = async (r: ReturnType<typeof arig>, as = "alice") => {
  const held = [post(r, "k:v", as), post(r, "k:v", as)];
  await until(() => r.stub.h.entered === 2, "two calls in the runner");
  return held;
};
const finish = async (r: ReturnType<typeof arig>, held: Promise<Response>[]) => {
  r.stub.h.release();
  for (const res of await Promise.all(held)) assert.equal(res.status, 200);
};

describe("a root over its caller's limit", () => {
  it("is 429 quota at once, nothing ran, its body never read, and the slots return when the held calls settle", async (t) => {
    const r = arig({ admission: adm({ calls: 2 }) });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    const held = await holdTwo(r);
    const spy = spyBody([enc("x")]);
    const res = await send(r, "k:v", spy.body);
    await refusedRoot(res, 429, "quota");
    assert.equal(spy.pulls, 0, "no byte of the body was read");
    assert.equal(r.stub.h.entered, 2, "the runner was not called for it");
    await finish(r, held);
    assert.equal((await post(r, "k:v")).status, 200, "both slots came back");
  });

  it("is refused for a caller's own limit even while another caller has room (the key is the verified subject)", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }) });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    r.stub.h.when = (_s, i) => new TextDecoder().decode(i) === "hold";
    const held = post(r, "k:v", "alice", "hold");
    await until(() => r.stub.h.entered === 1, "alice's call held");
    await refusedRoot(await post(r, "k:v", "alice", "go"), 429, "quota");
    const bob = await post(r, "k:v", "bob", "go");
    assert.equal(bob.status, 200, "a second caller progresses while the first is at its limit");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });
});

describe("the server's total and the order of the two limits", () => {
  it("a full maxBytes is 503 unavailable, nothing ran; a caller over both limits is told about its own (429)", async (t) => {
    const r = arig({ admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }) });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    const first = post(r, "k:v", "alice", new Uint8Array(10 * MiB));
    await until(() => r.stub.h.entered === 1, "alice's call held");
    await refusedRoot(await post(r, "k:v", "bob", new Uint8Array(10 * MiB)), 503, "unavailable");
    await refusedRoot(await post(r, "k:v", "alice", new Uint8Array(10 * MiB)), 429, "quota");
    assert.equal(r.stub.h.entered, 1, "neither refused call reached the runner");
    r.stub.h.release();
    assert.equal((await first).status, 200);
  });
});

describe("the body is charged before it is read (R6, R8)", () => {
  const tight = () => adm({ maxBytes: 16 * MiB, bytes: 16 * MiB });

  it("a declared Content-Length that cannot fit the caller's room is 429, unread", async (t) => {
    const r = arig({ admission: tight() });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    const held = post(r, "k:v", "alice", new Uint8Array(8 * MiB));
    await until(() => r.stub.h.entered === 1, "alice's call held");
    const spy = spyBody([enc("x")]);
    const res = await send(r, "k:v", spy.body, { "content-length": String(9 * MiB) });
    await refusedRoot(res, 429, "quota");
    assert.equal(spy.pulls, 0, "unread");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });

  it("a declared Content-Length that cannot fit the server's room is 503, unread", async (t) => {
    const r = arig({ admission: tight() });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    const held = post(r, "k:v", "alice", new Uint8Array(8 * MiB));
    await until(() => r.stub.h.entered === 1, "alice's call held");
    const spy = spyBody([enc("x")]);
    const res = await send(r, "k:v", spy.body, {
      "content-length": String(9 * MiB),
      "x-as": "bob",
    });
    await refusedRoot(res, 503, "unavailable");
    assert.equal(spy.pulls, 0, "unread");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });

  it("a body with no declared length is charged chunk by chunk and the read stops at the first chunk that does not fit; what it held is returned", async (t) => {
    const r = arig({ admission: tight() });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    const held = post(r, "k:v", "alice", new Uint8Array(8 * MiB));
    await until(() => r.stub.h.entered === 1, "alice's call held");
    const four = () => new Uint8Array(4 * MiB);
    // 8 + 4 + 4 fits the 16 MiB share; the third chunk (20) does not.
    const spy = spyBody([four(), four(), four(), four(), four()]);
    const res = await send(r, "k:v", spy.body);
    await refusedRoot(res, 429, "quota");
    assert.ok(
      spy.pulls >= 1 && spy.pulls <= 3,
      `stopped at the first chunk that did not fit: ${spy.pulls} reads`,
    );
    assert.equal(r.stub.h.entered, 1, "nothing ran");
    r.stub.h.release();
    assert.equal((await held).status, 200);
    // A leaked charge would leave less than 12 MiB of the share for this call.
    assert.equal((await post(r, "k:v", "alice", new Uint8Array(12 * MiB))).status, 200);
  });

  it("a body with no declared length that the server's room cannot hold is 503 with the nothing-ran clause once", async (t) => {
    const r = arig({ admission: tight() });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    const held = post(r, "k:v", "alice", new Uint8Array(8 * MiB));
    await until(() => r.stub.h.entered === 1, "alice's call held");
    const four = () => new Uint8Array(4 * MiB);
    // 8 + 4 + 4 fills the server's 16 MiB; bob's third chunk does not fit, part-way through the read.
    const res = await send(r, "k:v", spyBody([four(), four(), four(), four()]).body, {
      "x-as": "bob",
    });
    const b = await refusedRoot(res, 503, "unavailable");
    assert.equal(String(b.detail).split(NOTHING_RAN).length - 1, 1, String(b.detail));
    assert.equal(r.stub.h.entered, 1, "nothing ran");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });

  it("a declared Content-Length over the 12 MiB input cap is 413 and the body is not read", async () => {
    const r = arig({ admission: adm(), hold: false });
    await okVerb(r);
    const spy = spyBody([enc("x")]);
    const res = await send(r, "k:v", spy.body, { "content-length": String(12 * MiB + 1) });
    await verbProblem(res, 413, "payload-too-large");
    assert.equal(spy.pulls, 0, "unread");
    assert.equal(r.stub.h.entered, 0);
  });
});

describe("a call larger than its whole share or the server's total (R12)", () => {
  // The input is at most 12 MiB and a share at least 16 MiB, so only a component's artifact beside its input can
  // be larger than a whole share. The fake driver's artifact is the size the test chooses.
  it("a component whose input and artifact together exceed the share is 413 payload-too-large, no Retry-After, and the driver is not called", async () => {
    const { wasmRig, deployWasm, envelope, COMPONENT } = await import("./wasm.helpers.ts");
    const r = wasmRig({ admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }) });
    r.wasm.next = () => envelope({ artifact: new Uint8Array(6 * MiB) });
    assert.equal((await deployWasm(r, "w:v", { src: COMPONENT })).status, 201);
    const small = await r.call("POST", "/w:v", { as: "alice", body: "x" });
    assert.equal(small.status, 200, "6 MiB of artifact and one byte of input fit");
    const runs = r.wasm.invokes.length;
    const res = await r.call("POST", "/w:v", { as: "alice", body: new Uint8Array(12 * MiB) });
    const b = await verbProblem(res, 413, "payload-too-large", ":v");
    assert.equal(
      res.headers.get("retry-after"),
      null,
      "a refusal that will not change carries no Retry-After",
    );
    assert.ok(String(b.detail).includes(NOTHING_RAN), String(b.detail));
    assert.doesNotMatch(String(b.detail), /\d/, "no figure");
    assert.equal(r.wasm.invokes.length, runs, "the runner was not called");
  });

  it("the same call on a share with room is a plain 200 (the 413 is the size, not the artifact)", async () => {
    const { wasmRig, deployWasm, envelope, COMPONENT } = await import("./wasm.helpers.ts");
    const r = wasmRig({ admission: adm() });
    r.wasm.next = () => envelope({ artifact: new Uint8Array(6 * MiB) });
    await deployWasm(r, "w:v", { src: COMPONENT });
    const res = await r.call("POST", "/w:v", { as: "alice", body: new Uint8Array(12 * MiB) });
    assert.equal(res.status, 200);
  });
});

describe("a composed call past the limit (R4)", () => {
  it("is refused to its parent as quota, the parent can catch it, and the root is not refused", async () => {
    const r = arig({ admission: adm({ calls: 1 }), hold: false });
    await act(r as unknown as CRig, "c:v", [["out", "leaf"]]);
    await act(r as unknown as CRig, "p:v", [["call", "c:v", { mode: "catch" }]], ["c:v"]);
    const res = await post(r, "p:v");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "caught:quota");
    assert.equal(r.stub.caught[0]?.code, "quota");
  });

  it("passed up, the root answers 429 quota with the verb may have written and no Retry-After", async () => {
    const r = arig({ admission: adm({ calls: 1 }), hold: false });
    await act(r as unknown as CRig, "c:v", [["out", "leaf"]]);
    await act(r as unknown as CRig, "p:v", [["call", "c:v"]], ["c:v"]);
    await passedUp(await post(r, "p:v"), 429, "quota");
    assert.equal(r.stub.h.entered, 1, "the child never reached the runner");
  });

  it("a child that does not fit the server's room is unavailable to its parent", async (t) => {
    const r = arig({ admission: adm({ maxBytes: 24 * MiB, bytes: 16 * MiB }) });
    t.after(() => r.stub.h.release());
    await act(r as unknown as CRig, "c:v", [["out", "leaf"]]);
    await act(
      r as unknown as CRig,
      "p:v",
      [["call", "c:v", { size: 7 * MiB, mode: "catch" }]],
      ["c:v"],
    );
    await okVerbPublic(r, "k:v");
    // bob holds 10 MiB; alice's root takes 8 and its child 7 (15 of her 16, but 25 of the server's 24).
    r.stub.h.when = (_s, i) => i.length === 10 * MiB;
    const bob = post(r, "k:v", "bob", new Uint8Array(10 * MiB));
    await until(() => r.stub.h.entered === 1, "bob's call held");
    const res = await post(r, "p:v", "alice", new Uint8Array(8 * MiB));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "caught:unavailable");
    r.stub.h.release();
    assert.equal((await bob).status, 200);
  });

  it("a chain of 8 fits calls: 8, a chain of 9 is still 508, and calls: 4 refuses the fifth frame 429", async () => {
    const eight = arig({ admission: adm({ calls: 8 }), hold: false });
    assert.equal(
      await (await post(eight, await chain(eight as unknown as CRig, 8))).text(),
      "leaf",
    );
    const nine = arig({ admission: adm({ calls: 8 }), hold: false });
    assert.equal((await post(nine, await chain(nine as unknown as CRig, 9))).status, 508);
    const four = arig({ admission: adm({ calls: 4 }), hold: false });
    assert.equal(await (await post(four, await chain(four as unknown as CRig, 4))).text(), "leaf");
    const five = arig({ admission: adm({ calls: 4 }), hold: false });
    await passedUp(await post(five, await chain(five as unknown as CRig, 5)), 429, "quota");
  });
});

describe("who is charged", () => {
  it("a verb owned by bob and called by carol charges carol, not bob", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }) });
    t.after(() => r.stub.h.release());
    const res = await deploy(r, "own:v", { as: "bob", src: prog(["out", "ok"]) });
    assert.equal(res.status, 201);
    assert.ok((await putPolicy(r, "/own:v", { execute: ["public"] }, "bob")).status < 300);
    r.stub.h.when = (_s, i) => new TextDecoder().decode(i) === "hold";
    const carol = post(r, "own:v", "carol", "hold");
    await until(() => r.stub.h.entered === 1, "carol's call held");
    await refusedRoot(await post(r, "own:v", "carol", "go"), 429, "quota");
    assert.equal(
      (await post(r, "own:v", "bob", "go")).status,
      200,
      "the owner's own share is untouched",
    );
    r.stub.h.release();
    assert.equal((await carol).status, 200);
  });

  it("anonymous callers share one bucket and identified callers are untouched by it, and the reverse", async (t) => {
    const r = arig({ admission: adm({ calls: 8, anonCalls: 1 }) });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    r.stub.h.when = (_s, i) => new TextDecoder().decode(i) === "hold";
    const anon = post(r, "k:v", null, "hold");
    await until(() => r.stub.h.entered === 1, "an anonymous call held");
    await refusedRoot(await post(r, "k:v", null, "go"), 429, "quota");
    assert.equal(
      (await post(r, "k:v", "alice", "go")).status,
      200,
      "an identified caller is untouched",
    );
    // A subject that merely reads like the bucket is its own caller.
    const named = await r.call("POST", "/k:v", { as: { sub: "anonymous" }, body: "go" });
    assert.equal(named.status, 200, "a caller named anonymous is not the anonymous bucket");
    r.stub.h.release();
    assert.equal((await anon).status, 200);
  });

  it("an identified caller at its limit does not refuse the anonymous bucket", async (t) => {
    const r = arig({ admission: adm({ calls: 1, anonCalls: 8 }) });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    r.stub.h.when = (_s, i) => new TextDecoder().decode(i) === "hold";
    const alice = post(r, "k:v", "alice", "hold");
    await until(() => r.stub.h.entered === 1, "alice's call held");
    assert.equal((await post(r, "k:v", null, "go")).status, 200);
    r.stub.h.release();
    assert.equal((await alice).status, 200);
  });
});

describe("what is admitted (R7) and where the check sits (R8)", () => {
  it("object data reads and writes are not admitted: a caller at its call limit and a full maxBytes still read and write objects", async (t) => {
    const r = arig({ admission: adm({ calls: 1, maxBytes: 16 * MiB, bytes: 16 * MiB }) });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    const held = post(r, "k:v", "alice", new Uint8Array(10 * MiB));
    await until(() => r.stub.h.entered === 1, "alice's call held");
    const put = await r.call("PUT", "/pets/fido", { as: "alice", body: { n: 1 } });
    assert.ok(put.status === 200 || put.status === 201, `the write was ${put.status}`);
    assert.equal((await r.call("GET", "/pets/fido", { as: "alice" })).status, 200);
    assert.equal(r.stub.h.entered, 1);
    await refusedRoot(await post(r, "k:v", "alice", "x"), 429, "quota");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });

  it("the refusals that run nothing come before admission: 404, 405, 403 and 401 for a caller at its limit", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }) });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    assert.equal((await deploy(r, "priv:v", { as: "bob", src: prog(["out", "ok"]) })).status, 201);
    assert.ok((await putPolicy(r, "/priv:v", { execute: ["owner"] }, "bob")).status < 300);
    r.stub.h.when = (_s, i) => new TextDecoder().decode(i) === "hold";
    const held = post(r, "k:v", "alice", "hold");
    await until(() => r.stub.h.entered === 1, "alice's call held");
    await verbProblem(await post(r, "nope:v", "alice", "go"), 404, "not-found");
    await verbProblem(await r.call("GET", "/k:v", { as: "alice" }), 405, "method-not-allowed");
    await verbProblem(await post(r, "priv:v", "alice", "go"), 403, "forbidden");
    await verbProblem(await post(r, "priv:v", null, "go"), 401, "unauthorized");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });
});

describe("core.invoke refuses as HTTP does (R5)", () => {
  const go = (r: ReturnType<typeof arig>, sub: string, input = new Uint8Array()) =>
    r.core.invoke("k:v", input, { principal: who(sub) });

  it("a root over its caller's limit is { ok: false, status: 429, code: quota } with a nothing-ran detail and no header", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }) });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    const held = go(r, "alice");
    await until(() => r.stub.h.entered === 1, "the first call held");
    const out = await go(r, "alice");
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.equal(out.status, 429);
    assert.equal(out.code, "quota");
    assert.ok(String(out.detail).includes(NOTHING_RAN), String(out.detail));
    assert.equal(r.stub.h.entered, 1);
    r.stub.h.release();
    assert.equal((await held).ok, true);
  });

  it("a full maxBytes is 503 unavailable", async (t) => {
    const r = arig({ admission: adm({ maxBytes: 16 * MiB, bytes: 16 * MiB }) });
    t.after(() => r.stub.h.release());
    await okVerbPublic(r);
    const held = go(r, "alice", new Uint8Array(10 * MiB));
    await until(() => r.stub.h.entered === 1, "the first call held");
    const out = await go(r, "bob", new Uint8Array(10 * MiB));
    assert.equal(out.ok, false);
    if (!out.ok) assert.deepEqual([out.status, out.code], [503, "unavailable"]);
    r.stub.h.release();
    await held;
  });
});

describe("a slot is released exactly once on every way a call ends (R3)", () => {
  const next = (r: ReturnType<typeof arig>) => () => post(r, "k:v");

  it("success, a verb error and a runner that throws each give the slot back at once", async () => {
    const r = arig({ admission: adm({ calls: 1 }), hold: false });
    await okVerb(r);
    assert.equal((await post(r, "k:v")).status, 200);
    await act(r as unknown as CRig, "e:v", [["err", "trap", "boom", true]]);
    assert.notEqual((await post(r, "e:v")).status, 429);
    const fine = r.stub.handler;
    r.stub.handler = () => {
      throw new Error("the driver broke");
    };
    assert.notEqual((await post(r, "k:v")).status, 429);
    r.stub.handler = fine;
    assert.equal((await next(r)()).status, 200, "the runner's recovery leaves the slot usable");
  });

  it("a body over the input cap (413) gives the slot back", async () => {
    const r = arig({ admission: adm({ calls: 1 }), hold: false });
    await okVerb(r);
    assert.equal((await post(r, "k:v", "alice", new Uint8Array(12 * MiB + 1))).status, 413);
    assert.equal((await post(r, "k:v")).status, 200);
  });

  it("a call the request deadline answers 504 gives the slot back, by the deadline and its grace at the latest", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }), requestTimeoutMs: 100 });
    t.after(() => r.stub.h.release());
    await okVerb(r);
    // The runner answers its own deadline as a timeout; the slot must come back by the tree deadline and its grace.
    r.stub.h.valveMs = 300;
    r.stub.h.expire = true;
    assert.equal((await post(r, "k:v")).status, 504);
    r.stub.h.release();
    assert.equal((await eventually(next(r))).status, 200);
  });

  it("a body that stalls past the request deadline (408) gives the slot back", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }), requestTimeoutMs: 150, hold: false });
    await okVerb(r);
    const slow = trickleBody("x");
    t.after(() => slow.finish());
    const target = `${BASE}/act/k:v`;
    const res = await r.core.fetch(streamRequest("POST", target, slow.body), {}, target);
    assert.equal(res.status, 408);
    assert.equal((await eventually(next(r))).status, 200);
  });

  it("a parent that settles before its child frees nothing early: the child stays counted until it settles", async (t) => {
    let openChild!: () => void;
    const childGate = new Promise<void>((f) => {
      openChild = f;
    });
    let openHeld!: () => void;
    const heldGate = new Promise<void>((f) => {
      openHeld = f;
    });
    let childEntered!: () => void;
    const childIn = new Promise<void>((f) => {
      childEntered = f;
    });
    const runner = Object.assign(
      stubRunner(async (c) => {
        if (c.source === "C") {
          childEntered();
          await childGate;
          return outOk("c");
        }
        if (c.source === "H") {
          await heldGate;
          return outOk("h");
        }
        const imp = (
          c.opts.imports as { compose: { invoke: (...a: unknown[]) => Promise<unknown> } }
        ).compose;
        void Promise.resolve(
          imp.invoke("c:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs }),
        ).catch(() => {});
        // The parent answers only once its child is in the runner, then returns without waiting for it.
        await childIn;
        return outOk("early");
      }),
      { asyncImports: true, preempts: true },
    );
    const r = rig({ runner, admission: adm({ calls: 2 }) });
    t.after(() => {
      openChild();
      openHeld();
    });
    // Without a refusal the second call would wait for a release that comes after its own assertion.
    const valve = setTimeout(openHeld, 3000);
    t.after(() => clearTimeout(valve));
    await put(r, "c:v", { src: "C" });
    await put(r, "p:v", { src: "P", query: edges("c:v") });
    await put(r, "h:v", { src: "H" });
    const parent = await r.call("POST", "/p:v", { as: "alice", body: "x" });
    assert.equal(parent.status, 200);
    assert.equal(await parent.text(), "early");
    // The parent is done and its child still runs: alice holds one slot, so exactly one more call fits.
    const held = r.call("POST", "/h:v", { as: "alice", body: "x" });
    await until(
      () => runner.calls.filter((c) => c.source === "H").length === 1,
      "one more call held",
    );
    await refusedRoot(await r.call("POST", "/h:v", { as: "alice", body: "x" }), 429, "quota");
    openChild();
    openHeld();
    assert.equal((await held).status, 200);
    assert.equal(
      (await r.call("POST", "/p:v", { as: "alice", body: "x" })).status,
      200,
      "all slots came back",
    );
  });
});
