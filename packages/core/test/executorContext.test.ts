// ADR 0023 section 5: the core mints a correlation id for each driver call and Core.executorContext
// maps it back to the frame, so an operator's event can name the route, the owner and the caller.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { actPublic, composeRig, post, prog } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { until } from "./deadline.helpers.ts";
import { deploy, putPolicy, ROUTE, VERB } from "./deploy.helpers.ts";
import { makeCore, stubRunner } from "./helpers.ts";
import { put, putPublic, who } from "./invoke.helpers.ts";
import { deployWasm, fakeWasm, wasmRig } from "./wasm.helpers.ts";

// What the call options carry; the types do not name correlationId until the option exists.
const ID = /^[\x21-\x7e]{1,128}$/;
type Ctx = { route: string; depth: number; owner: string | null; caller: unknown };
type WithContext = { executorContext?: (id: string) => Ctx | undefined };
const lookup = (core: unknown, id: string) => {
  const f = (core as WithContext).executorContext;
  assert.equal(typeof f, "function", "Core.executorContext is a function");
  return (f as (id: string) => Ctx | undefined).call(core, id);
};
const idOf = (opts: unknown) => (opts as { correlationId?: unknown } | undefined)?.correlationId;
const goodId = (v: unknown): string => {
  assert.equal(typeof v, "string", "the call carries a correlationId");
  assert.match(v as string, ID);
  return v as string;
};

describe("the core mints a correlation id for each driver call", () => {
  it("invoke, validate, compile and the wasm invoke each get one, distinct and well formed", async () => {
    const validated: unknown[] = [];
    const w = fakeWasm();
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      httpFrames: true,
      heapCap: true,
      wasmVerbs: w,
      validate(_src: string, o?: unknown) {
        validated.push(o);
        return Promise.resolve({ ok: true as const });
      },
    });
    const r = rig({ runner });
    // A script deploy runs validate; a component deploy runs compile; each then runs once.
    assert.equal((await deploy(r, "a:s", { as: "alice" })).status, 201);
    assert.equal((await deployWasm(r, "a:w")).status, 201);
    assert.equal((await r.call("POST", "/a:s", { as: "alice", body: "x" })).status, 200);
    assert.equal((await r.call("POST", "/a:w", { as: "alice", body: "x" })).status, 200);
    // The intercepts fired, so a renamed seam cannot leave the ids unchecked.
    assert.equal(validated.length, 1, "validate was called");
    assert.equal(w.compileIds.length, 1, "compile was called");
    assert.equal(runner.calls.length, 1, "the script ran");
    assert.equal(w.invokes.length, 1, "the component ran");
    const ids = [
      goodId(idOf(validated[0])),
      goodId(w.compileIds[0]),
      goodId(idOf(runner.calls[0]?.opts)),
      goodId(idOf(w.invokes[0]?.opts)),
    ];
    assert.equal(new Set(ids).size, 4, "one id per call");
  });

  it("every call of a run of requests has an id nobody else had", async () => {
    const r = rig();
    await put(r, "a:v");
    // 20 calls, a fixed count.
    for (let i = 0; i < 20; i++) await r.call("POST", "/a:v", { as: "alice", body: "x" });
    const ids = r.stub.calls.map((c) => goodId(idOf(c.opts)));
    assert.equal(ids.length, 20);
    assert.equal(new Set(ids).size, 20);
  });

  it("a runner and a wasm driver that ignore the option still serve", async () => {
    // Plain objects with no knowledge of correlationId, as a driver written before the option is.
    const w = fakeWasm();
    const r = rig({
      runner: Object.assign(
        { preempts: true, httpFrames: true, heapCap: true, wasmVerbs: w },
        {
          invoke: (_s: string, input: Uint8Array) =>
            Promise.resolve({ ok: true as const, value: input }),
        },
      ) as never,
    });
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    assert.equal((await deployWasm(r, "a:w")).status, 201);
    const a = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "echo" });
    assert.equal(a.status, 200);
    assert.equal(await a.text(), "echo");
    assert.equal((await r.call("POST", "/a:w", { as: "alice", body: "x" })).status, 200);
    assert.equal(w.invokes.length, 1, "the component ran through the driver");
  });
});

describe("Core.executorContext", () => {
  const CRED = "CRED-claim-91c2";
  const BODY = "BODY-marker-55aa";
  const BEARER = "Bearer SECRET-bearer-17ef";

  it("maps a live frame's id to its route, depth, owner and caller, and keeps it after the call settles", async () => {
    const r = rig();
    await putPublic(r, "a:v");
    let release: () => void = () => {};
    let seen: string | undefined;
    let reached = false;
    const held = new Promise<void>((res) => {
      release = res;
    });
    r.stub.handler = async (c) => {
      reached = true;
      seen = idOf(c.opts) as string | undefined;
      await held;
      return { ok: true, value: new Uint8Array() };
    };
    const p = r.call("POST", "/a:v", { as: "bob", body: BODY });
    await until(() => reached, "the runner was reached");
    // Looked up while the driver call is still pending: the frame is live.
    let live: Ctx | undefined;
    try {
      live = lookup(r.core, goodId(seen));
    } finally {
      release();
    }
    assert.deepEqual(Object.keys(live ?? {}).sort(), ["caller", "depth", "owner", "route"]);
    assert.equal(live?.route, "a:v");
    assert.equal(live?.depth, 0);
    assert.equal(live?.owner, "alice");
    // The caller's shape is the core's to choose; it names bob.
    assert.ok(JSON.stringify(live?.caller).includes("bob"), "the caller is named");
    assert.equal((await p).status, 200);
    assert.deepEqual(lookup(r.core, goodId(seen)), live, "the settled frame is still known");
  });

  it("an unknown id is undefined", () => {
    const r = rig();
    for (const id of [
      "",
      "nope",
      "00000000-0000-4000-8000-000000000000",
      "__proto__",
      "toString",
    ]) {
      assert.equal(lookup(r.core, id), undefined, JSON.stringify(id));
    }
  });

  it("never carries the caller's credentials or the request body", async () => {
    const r = rig();
    await putPublic(r, "a:v");
    const res = await r.call("POST", "/a:v", {
      as: { sub: "bob", claims: { token: CRED } },
      body: BODY,
      headers: { authorization: BEARER },
    });
    assert.equal(res.status, 200);
    const ctx = lookup(r.core, goodId(idOf(r.stub.calls[0]?.opts)));
    assert.ok(ctx, "the frame is known");
    const text = JSON.stringify(ctx);
    for (const secret of [CRED, BODY, BEARER, "SECRET-bearer"]) {
      assert.ok(!text.includes(secret), `the context carries no ${secret}`);
    }
  });

  it("keeps the last 256 settled frames and lets older ones go", async () => {
    const r = rig();
    await put(r, "a:v");
    const bytes = new Uint8Array();
    // 300 calls, a fixed count: 44 past the bound.
    for (let i = 0; i < 300; i++) {
      const out = await r.core.invoke("a:v", bytes, { principal: who("alice") });
      assert.equal(out.ok, true);
    }
    const ids = r.stub.calls.map((c) => goodId(idOf(c.opts)));
    assert.equal(ids.length, 300);
    assert.equal(lookup(r.core, ids[0] as string), undefined, "the oldest is gone");
    for (const id of ids.slice(-256)) assert.ok(lookup(r.core, id), "the last 256 are kept");
  });

  it("a composed child's id maps to the child's route and depth, with the root's caller", async () => {
    const r = composeRig();
    await putPublic(r, "c:v", { src: prog(["out", "child"]) });
    await actPublic(r, "p:v", [["call", "c:v"]], ["c:v"]);
    assert.equal((await post(r, "p:v", "bob")).status, 200);
    assert.equal(r.stub.calls.length, 2, "the parent and the child both ran");
    const [root, child] = r.stub.calls.map((c) => lookup(r.core, goodId(idOf(c.opts))));
    assert.equal(root?.route, "p:v");
    assert.equal(root?.depth, 0);
    assert.equal(child?.route, "c:v");
    assert.equal(child?.depth, 1);
    assert.equal(child?.owner, "alice");
    assert.deepEqual(child?.caller, root?.caller, "the root's caller, not the parent's verb");
    assert.notEqual(idOf(r.stub.calls[0]?.opts), idOf(r.stub.calls[1]?.opts));
  });

  // A redeploy keeps the stored owner, so the validate call names the owner and the redeployer as the caller.
  it("a redeploy by a write-grantee names the stored owner, and the grantee as the caller", async () => {
    const validated: unknown[] = [];
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      validate(_src: string, o?: unknown) {
        validated.push(o);
        return Promise.resolve({ ok: true as const });
      },
    });
    // Implicit binding: strict binding refuses a grantee who does not own the anchor, which is not this test's subject.
    const r = rig({ runner, objectBinding: "implicit" });
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    assert.equal((await putPolicy(r, VERB, { write: ["sub:bob"] })).status, 200);
    assert.equal(
      (await deploy(r, ROUTE, { as: "bob", src: "export default () => 'meow'" })).status,
      200,
      "the grantee's redeploy",
    );
    assert.equal(validated.length, 2, "validate ran for both deploys");
    const first = lookup(r.core, goodId(idOf(validated[0])));
    const second = lookup(r.core, goodId(idOf(validated[1])));
    assert.equal(first?.owner, "alice");
    assert.equal(second?.route, ROUTE);
    assert.equal(second?.owner, "alice", "the redeployer is not the owner");
    assert.ok(JSON.stringify(second?.caller).includes("bob"), "the caller is the redeployer");
  });

  // Validate comes before any store read (ADR 0015 section 3), so the stored owner is not known while the deploy's own
  // validate or compile runs. The context says owner null until the record is read, then the stored owner, so an
  // operator's event never names a redeploying grantee as the owner.
  it("during a redeploy's own validate the owner is null, afterwards the stored owner", async () => {
    const during: (Ctx | undefined)[] = [];
    const ids: unknown[] = [];
    const holder: { core?: unknown } = {};
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      validate(_src: string, o?: unknown) {
        ids.push(idOf(o));
        during.push(lookup(holder.core, goodId(idOf(o))));
        return Promise.resolve({ ok: true as const });
      },
    });
    const r = rig({ runner, objectBinding: "implicit" });
    holder.core = r.core;
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    assert.equal((await putPolicy(r, VERB, { write: ["sub:bob"] })).status, 200);
    assert.equal(
      (await deploy(r, ROUTE, { as: "bob", src: "export default () => 'meow'" })).status,
      200,
    );
    assert.equal(ids.length, 2, "validate ran for both deploys");
    assert.equal(during[1]?.owner, null, "the grantee is not named the owner while validating");
    assert.ok(JSON.stringify(during[1]?.caller).includes("bob"), "the caller is the redeployer");
    assert.equal(lookup(r.core, goodId(ids[1]))?.owner, "alice", "the stored owner afterwards");
    // A first deploy has no stored owner to wait for; the deployer becomes the owner once the record is written.
    assert.equal(during[0]?.owner, null);
    assert.equal(lookup(r.core, goodId(ids[0]))?.owner, "alice");
  });

  it("during a redeploy's own compile the owner is null, afterwards the stored owner", async () => {
    const w = fakeWasm();
    const during: (Ctx | undefined)[] = [];
    const holder: { core?: unknown } = {};
    const inner = w.next;
    w.next = (c) => {
      during.push(lookup(holder.core, goodId(w.compileIds.at(-1))));
      return inner(c);
    };
    const r = wasmRig({ wasm: w, objectBinding: "implicit" });
    holder.core = r.core;
    assert.equal((await deployWasm(r, "a:w")).status, 201);
    assert.equal((await putPolicy(r, "/a:w", { write: ["sub:bob"] })).status, 200);
    assert.equal((await deployWasm(r, "a:w", { as: "bob" })).status, 200);
    assert.equal(during.length, 2, "compile ran for both deploys");
    assert.equal(during[1]?.owner, null);
    assert.ok(JSON.stringify(during[1]?.caller).includes("bob"));
    assert.equal(lookup(r.core, goodId(w.compileIds[1]))?.owner, "alice");
  });

  // The retry decides on fresh reads: the first attempt names the stored owner, and the one that finds the record gone
  // creates it, so the deployer is the owner.
  it("a deploy retry that finds the record gone names the deployer the owner", async () => {
    const validated: unknown[] = [];
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      validate(_src: string, o?: unknown) {
        validated.push(o);
        return Promise.resolve({ ok: true as const });
      },
    });
    const holder: { core?: unknown } = {};
    const atWrite: { named: string | null | undefined; written: unknown }[] = [];
    let armed = false;
    const r = rig({
      runner,
      objectBinding: "implicit",
      verbs: (v) => ({
        ...v,
        async put(rec, version, o) {
          if (!armed) return v.put?.(rec, version, o) ?? false;
          const named = lookup(holder.core, goodId(idOf(validated[1])))?.owner;
          atWrite.push({ named, written: rec.owner });
          // The record goes between the attempt's read and its write, so the write loses and the deploy retries.
          if (atWrite.length === 1) await v.delete?.(rec.pattern, rec.name, version as string);
          return v.put?.(rec, version, o) ?? false;
        },
      }),
    });
    holder.core = r.core;
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    assert.equal((await putPolicy(r, VERB, { write: ["sub:bob"] })).status, 200);
    armed = true;
    const res = await deploy(r, ROUTE, { as: "bob", src: "export default () => 'meow'" });
    assert.equal(res.status, 201, "the retry creates the record");
    assert.equal(validated.length, 2, "the retry does not validate again");
    assert.deepEqual(
      atWrite,
      [
        { named: "alice", written: "alice" },
        { named: "bob", written: "bob" },
      ],
      "each attempt names the owner its write keeps",
    );
    assert.equal(lookup(r.core, goodId(idOf(validated[1])))?.owner, "bob");
  });

  it("covers a wasm frame's invoke id", async () => {
    const w = fakeWasm();
    const r = wasmRig({ wasm: w });
    assert.equal((await deployWasm(r, "a:w", { query: "exec=public" })).status, 201);
    assert.equal((await r.call("POST", "/a:w", { as: "bob", body: "x" })).status, 200);
    assert.equal(w.invokes.length, 1, "the driver ran");
    const ctx = lookup(r.core, goodId(idOf(w.invokes[0]?.opts)));
    assert.equal(ctx?.route, "a:w");
    assert.equal(ctx?.depth, 0);
  });
});

describe("createCore's refusal of a runner that cannot preempt", () => {
  it("9c.01 names the four preempting drivers, each beside its import path, and no other path", () => {
    let message = "";
    try {
      makeCore({ runner: { invoke: () => Promise.reject(new Error("never")) } as never });
    } catch (e) {
      message = (e as Error).message;
    }
    assert.match(message, /cannot preempt/);
    for (const [make, path] of [
      ["createPool", "node"],
      ["createProcessPool", "process"],
      ["createWorkerdDriver", "workerd"],
      ["createExternalDriver", "workerd/external"],
    ]) {
      assert.match(message, new RegExp(`\\b${make} from @restact/runner/${path}\\b`));
    }
    assert.deepEqual(message.match(/@restact\/[\w/-]+/g)?.sort(), [
      "@restact/runner/node",
      "@restact/runner/process",
      "@restact/runner/workerd",
      "@restact/runner/workerd/external",
    ]);
    // A renamed entry of the package fails here, not in the host that follows the message.
    const { exports } = JSON.parse(
      readFileSync(new URL("../../runner/package.json", import.meta.url), "utf8"),
    ) as { exports: Record<string, unknown> };
    for (const path of message.match(/@restact\/runner\/[\w/-]+/g) ?? [])
      assert.ok(Object.hasOwn(exports, path.replace("@restact/runner", ".")), `no export ${path}`);
    assert.match(message, /trustedVerbs: true/);
  });
});
