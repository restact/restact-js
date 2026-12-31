// ADR 0038 section 5: the switch sits in frameBody, which every entry shares. core.invoke is an entry the other cells
// do not use, and a read is the other half of what an object write checks.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { who } from "./invoke.helpers.ts";
import { run } from "./object.helpers.ts";
import {
  fRig,
  members,
  OWNER_WRITE,
  type Step,
  seed,
  trace,
  verbAt,
} from "./runsAsFrame.helpers.ts";

const R = "a/b:v";
const world = async () => {
  const r = fRig();
  // Alice's alone to read and to write: bob reaches it only through a verb that runs as her.
  await seed(r.inner, "/a/b", {
    owner: "alice",
    policy: { read: ["owner"], write: ["owner"] },
    members: { secret: "s" },
  });
  return r;
};
const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));

describe("core.invoke", () => {
  const steps: Step[] = [["set", "n", "x"]];
  it("switches a verb that runs as its owner: bob's call writes what only alice may write", async () => {
    const r = await world();
    await verbAt(r, R, steps, { runs: true });
    const out = await r.core.invoke(R, new TextEncoder().encode("x"), { principal: who("bob") });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(r.calls.length, 1, "the verb ran (the intercept fired)");
    assert.deepEqual(trace(dec((out as { output: Uint8Array }).output)).codes, ["ok"]);
    assert.equal((await members(r))?.n, "x");
  });
  it("control: the same verb without the opt-in is refused bob's write and stores nothing", async () => {
    const r = await world();
    await verbAt(r, R, steps);
    const out = await r.core.invoke(R, new TextEncoder().encode("x"), { principal: who("bob") });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(r.calls.length, 1, "the verb ran");
    // The object is unreadable to bob too, so the refusal is not-found, never ok.
    assert.deepEqual(trace(dec((out as { output: Uint8Array }).output)).codes, ["not-found"]);
    assert.equal((await members(r))?.n, undefined);
  });
  it("a record whose code was not the owner's is 503 here too, and nothing runs", async () => {
    const r = await world();
    await verbAt(r, R, steps, { runs: true, codeBy: "bob" });
    const out = await r.core.invoke(R, new TextEncoder().encode("x"), { principal: who("bob") });
    assert.equal(out.ok, false);
    assert.equal((out as { status: number }).status, 503);
    assert.equal(r.calls.length, 0);
  });
});

describe("a switched frame reads what only its owner may read", () => {
  const steps: Step[] = [
    ["get", "secret"],
    ["getAt", "/a/b", "secret"],
  ];
  it("bob's call reads alice's object through a verb that runs as her", async () => {
    const r = await world();
    await verbAt(r, R, steps, { runs: true });
    const res = await run(r, R, "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    const t = trace(res.out);
    assert.deepEqual(t.codes, ["ok", "ok"]);
    assert.deepEqual(t.got, [
      { tag: "text", val: "s" },
      { tag: "text", val: "s" },
    ]);
  });
  it("control: the same reads without the opt-in are refused bob and return nothing", async () => {
    const r = await world();
    await verbAt(r, R, steps);
    const res = await run(r, R, "bob");
    assert.equal(r.calls.length, 1, "the verb ran");
    const t = trace(res.out);
    // A read the caller may not make answers none, not an error (O l.490-497).
    assert.deepEqual(
      t.got?.map((v) => v ?? null),
      t.got?.map(() => null),
      JSON.stringify(t),
    );
    assert.ok(!JSON.stringify(t.got).includes('"s"'), "bob learned nothing of the secret");
  });
  it("the owner's switch is not bob's own authority: a path alice may not read stays closed to the verb", async () => {
    const r = fRig();
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await seed(r.inner, "/a/x", {
      owner: "carol",
      policy: { read: ["owner"], write: ["owner"] },
      members: { secret: "c" },
    });
    await verbAt(r, R, [["getAt", "/a/x", "secret"]], { runs: true });
    const t = trace((await run(r, R, "bob")).out);
    // A read the caller may not make answers none, not an error (O l.490-497).
    assert.deepEqual(
      t.got?.map((v) => v ?? null),
      t.got?.map(() => null),
      JSON.stringify(t),
    );
    assert.ok(!JSON.stringify(t.got).includes('"c"'));
  });
});
