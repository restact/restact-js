// ADR 0038 sections 5 and 6: a composed child of a frame that runs as its owner runs as that frame's principal, the
// attenuated owner, and its execute is checked against it; a child that runs as its owner switches again in its own
// frame. The stub runner advertises composition as the Node pool does; the real pool is runsAsReal.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectedPairwise } from "./identity.helpers.ts";
import { run } from "./object.helpers.ts";
import { fRig, members, OPEN, OWNER_WRITE, seed, trace, verbAt } from "./runsAsFrame.helpers.ts";

// Every path is alice's and writable by her alone, except those named in `open`.
const world = async (open: string[] = []) => {
  const r = fRig();
  for (const p of ["/a/r", "/a/c", "/a/k"]) {
    await seed(r.inner, p, {
      owner: "alice",
      policy: open.includes(p) ? OPEN : OWNER_WRITE,
      members: {},
    });
  }
  return r;
};

describe("execute of a child is checked against the calling frame's principal", () => {
  it("a child that admits only its owner runs under alice's switched parent and writes", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["set", "m", "y"]], { execute: ["owner"], codeBy: "alice" });
    await verbAt(r, "a/r:v", [["call", "a/c:v"]], { runs: true });
    const res = await run(r, "a/r:v", "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(trace(res.out).codes, ["ok"]);
    assert.deepEqual(trace(res.out).child?.codes, ["ok"]);
    assert.equal((await members(r, "/a/c"))?.m, "y");
  });
  it("control: the same child is 403 under bob's unswitched parent, and nothing is written", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["set", "m", "y"]], { execute: ["owner"] });
    await verbAt(r, "a/r:v", [["call", "a/c:v"]]);
    const res = await run(r, "a/r:v", "bob");
    assert.deepEqual(trace(res.out).codes, ["forbidden"]);
    assert.equal(trace(res.out).child, undefined);
    assert.deepEqual(await members(r, "/a/c"), {});
  });
  it("a child that admits sub:alice runs, and one that admits sub:bob is refused: the principal is alice's, not the request's", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["id"]], { execute: ["sub:alice"], codeBy: "alice" });
    await verbAt(r, "a/k:v", [["id"]], { execute: ["sub:bob"], codeBy: "alice" });
    await verbAt(
      r,
      "a/r:v",
      [
        ["call", "a/c:v"],
        ["call", "a/k:v"],
      ],
      { runs: true },
    );
    const res = await run(r, "a/r:v", "bob");
    assert.deepEqual(trace(res.out).codes, ["ok", "forbidden"], JSON.stringify(res.out));
  });
});

describe("a child that runs as its owner switches in its own frame", () => {
  it("after its execute is checked against the parent's principal: carol's child admits sub:alice", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["id"]], { owner: "carol", runs: true, execute: ["sub:alice"] });
    await verbAt(r, "a/r:v", [["call", "a/c:v"]], { runs: true });
    const res = await run(r, "a/r:v", "bob");
    assert.deepEqual(trace(res.out).codes, ["ok"], JSON.stringify(res.out));
    // carol's frame is carol's: her identifier for her own verb, never alice's or bob's.
    assert.equal(trace(res.out).child?.view?.subject, expectedPairwise("carol", "carol"));
  });
});

describe("the own chain (setSubject), over the switched principal", () => {
  it("alice's opted-in root and opted-in child each store alice's sub with no consent from bob", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["setSubject", "for"]], { runs: true });
    await verbAt(
      r,
      "a/r:v",
      [
        ["setSubject", "for"],
        ["call", "a/c:v"],
      ],
      { runs: true },
    );
    const res = await run(r, "a/r:v", "bob");
    assert.deepEqual(trace(res.out).codes, ["ok", "ok"], JSON.stringify(res.out));
    assert.deepEqual(trace(res.out).child?.codes, ["ok"]);
    assert.equal((await members(r, "/a/r"))?.for, "alice");
    assert.equal((await members(r, "/a/c"))?.for, "alice");
  });
  it("a child that runs as its owner below a frame that did not run as its own owner is off the chain: setSubject is forbidden", async () => {
    const r = await world(["/a/c"]);
    // The parent is alice's verb but bob is its caller, so it breaks the chain for itself and everything below it.
    await verbAt(r, "a/c:v", [["setSubject", "for"]], { owner: "carol", runs: true });
    await verbAt(r, "a/r:v", [["call", "a/c:v"]]);
    const res = await run(r, "a/r:v", "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(trace(res.out).codes, ["ok"]);
    assert.deepEqual(trace(res.out).child?.codes, ["forbidden"]);
    assert.ok(!("for" in ((await members(r, "/a/c")) ?? {})), "nothing was stored");
  });
});

describe("the executor context of a composed child", () => {
  const ctxOf = (r: Awaited<ReturnType<typeof world>>, i: number) => {
    const id = (r.calls[i]?.opts as { correlationId?: string } | undefined)?.correlationId;
    assert.equal(typeof id, "string", `call ${i} carries a correlationId`);
    return (
      r.core as unknown as { executorContext(id: string): Record<string, unknown> | undefined }
    ).executorContext(id as string);
  };
  it("names the request's caller, bob, and not the switched parent's alice", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["id"]], { runs: true });
    await verbAt(r, "a/r:v", [["call", "a/c:v"]], { runs: true });
    assert.equal((await run(r, "a/r:v", "bob")).status, 200);
    assert.equal(r.calls.length, 2, "the root and the child ran (the intercept fired)");
    // calls[0] is the root, calls[1] the child: the composed call starts inside the root's run.
    assert.equal(ctxOf(r, 0)?.caller, "bob");
    assert.equal(ctxOf(r, 1)?.caller, "bob");
  });
});

describe("identifiers in a tree", () => {
  const seen = (t: ReturnType<typeof trace>) => [t.view?.subject, t.child?.view?.subject];
  it("a tree that returns to the owner reads each frame's own identifier, not the first one cached", async () => {
    const r = await world();
    // Root: alice's verb, bob the caller. Child: alice's opted-in verb, so the principal is alice's.
    await verbAt(r, "a/c:v", [["id"]], { runs: true });
    await verbAt(r, "a/r:v", [["id"], ["call", "a/c:v"]]);
    const t = trace((await run(r, "a/r:v", "bob")).out);
    assert.deepEqual(seen(t), [
      expectedPairwise("alice", "bob"),
      expectedPairwise("alice", "alice"),
    ]);
  });
  it("the other order: an opted-in root, then alice's plain child, reads alice's identifier in both", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["id"]], { codeBy: "alice" });
    await verbAt(r, "a/r:v", [["id"], ["call", "a/c:v"]], { runs: true });
    const t = trace((await run(r, "a/r:v", "bob")).out);
    assert.deepEqual(seen(t), [
      expectedPairwise("alice", "alice"),
      expectedPairwise("alice", "alice"),
    ]);
  });
  it("a plain child of another owner below a switch reads alice's identifier, and bob's appears nowhere", async () => {
    const r = await world();
    await verbAt(r, "a/c:v", [["id"]], { owner: "dave", codeBy: "dave" });
    // Dave's child is another owner's library: alice's deploy of r recorded him as the owner of the edge.
    await verbAt(r, "a/r:v", [["id"], ["call", "a/c:v"]], {
      runs: true,
      pins: { "a/c:v": "dave" },
    });
    const res = await run(r, "a/r:v", "bob");
    const t = trace(res.out);
    assert.equal(t.child?.view?.subject, expectedPairwise("dave", "alice"));
    const text = JSON.stringify(res.out);
    for (const owner of ["alice", "dave"]) {
      assert.ok(
        !text.includes(expectedPairwise(owner, "bob")),
        `bob's identifier for ${owner} is absent`,
      );
    }
  });
});
