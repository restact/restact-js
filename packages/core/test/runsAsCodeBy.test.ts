// ADR 0038 section 3 (amended 2026-12-06): a verb runs as its owner only when its owner also wrote its current code.
// A host without the feature that shares the store keeps the declarations on a grantee's PUT …/code and records the
// grantee as codeBy; that grantee's code must never run with the owner's authority.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { putCode, SRC2 } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { run } from "./object.helpers.ts";
import { dep, PATH, ROUTE, raRig } from "./runsAs.helpers.ts";
import { CANNOT, fRig, members, OWNER_WRITE, seed, trace, verbAt } from "./runsAsFrame.helpers.ts";

const R = "a/b:v";
const world = async (over: Record<string, unknown> = {}, o: Parameters<typeof fRig>[1] = {}) => {
  const r = fRig(over, o);
  await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
  return r;
};
const cannot = async (r: Awaited<ReturnType<typeof world>>) => {
  const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
  const b = await assertProblem(res, 503, "unavailable");
  // The core adds its client text after the fixed detail, as it does to every 5xx of an invocation.
  assert.ok(String(b.detail).startsWith(CANNOT), String(b.detail));
  assert.equal(r.calls.length, 0, "nothing ran");
  assert.deepEqual(await members(r), {}, "nothing was written as the owner");
};

describe("the run-time check reads codeBy", () => {
  it("codeBy absent: 503 unavailable with the fixed detail, and nothing runs", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { runs: true, codeBy: null });
    await cannot(r);
  });
  it("codeBy a grantee: 503 unavailable with the fixed detail, and nothing runs", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { runs: true, codeBy: "bob" });
    await cannot(r);
  });
  it("control: codeBy the owner runs as the owner and writes what only alice may write", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { runs: true, codeBy: "alice" });
    const res = await run(r, R, "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(trace(res.out).codes, ["ok"]);
    assert.equal((await members(r))?.n, "x");
  });
  it("the order: a caller execute refuses gets 403 and learns nothing of the record", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { runs: true, codeBy: "bob", execute: ["owner"] });
    const b = await assertProblem(
      await r.call("POST", "/a/b:v", { as: "bob", body: "x" }),
      403,
      "forbidden",
    );
    assert.notEqual(b.detail, CANNOT);
  });
  it("a getter that throws on codeBy is 503 and nothing runs", async () => {
    let hits = 0;
    // The memory store clones on put, so the getter is planted on what get hands back.
    const wrap = (v: VerbStore): VerbStore => ({
      ...v,
      get: async (p, n) => {
        const rec = await v.get(p, n);
        if (!rec) return rec;
        return Object.defineProperty({ ...rec }, "codeBy", {
          enumerable: true,
          get() {
            hits++;
            throw new Error("store read failed");
          },
        });
      },
    });
    const r = await world({}, { verbs: wrap });
    await verbAt(r, R, [["set", "n", "x"]], { runs: true });
    const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
    assert.ok(hits > 0, "the getter was read (the intercept fired)");
    await assertProblem(res, 503, "unavailable");
    assert.equal(r.calls.length, 0);
    assert.deepEqual(await members(r), {});
  });
});

// Every code write this core allows on an opted-in verb is the owner's, so none of them is refused afterwards.
describe("control: the owner's code writes keep the verb running as its owner", () => {
  const ready = async () => {
    const r = raRig();
    assert.equal((await dep(r, "alice", "runs_as=owner&exec=public")).status, 201);
    return r;
  };
  const codeBy = async (r: Awaited<ReturnType<typeof ready>>) =>
    (
      await r.innerVerbs.get(
        ROUTE.slice(0, ROUTE.lastIndexOf(":")),
        ROUTE.slice(ROUTE.lastIndexOf(":") + 1),
      )
    )?.codeBy;
  const runs = async (r: Awaited<ReturnType<typeof ready>>) => {
    const before = r.stub.calls.length;
    const res = await r.call("POST", PATH, { as: "bob", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, before + 1, "the verb ran");
  };
  it("deploy records the owner as codeBy, and bob's call runs", async () => {
    const r = await ready();
    assert.equal(await codeBy(r), "alice");
    await runs(r);
  });
  it("the owner's replacement keeps codeBy the owner, and the verb still runs", async () => {
    const r = await ready();
    assert.equal((await dep(r, "alice", "runs_as=owner")).status, 200);
    assert.equal(await codeBy(r), "alice");
    await runs(r);
  });
  it("the owner's PUT :code keeps codeBy the owner, and the verb still runs", async () => {
    const r = await ready();
    const res = await putCode(r, PATH, { as: "alice", src: SRC2 });
    assert.ok(res.status < 300, await res.clone().text());
    assert.equal(await codeBy(r), "alice");
    await runs(r);
  });
});
