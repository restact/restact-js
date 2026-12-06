// ADR 0038 sections 3, 5, 9 to 11: a frame of a verb that runs as its owner acts as that owner, attenuated, while
// execute, admission and the executor context stay the real caller's. Every cell that moves a write or an identifier
// has a control: the same program on a verb that does not opt in, so a red cell is the missing switch.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discovery } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { expectedPairwise } from "./identity.helpers.ts";
import { run } from "./object.helpers.ts";
import {
  as,
  CANNOT,
  fRig,
  members,
  OPEN,
  OWNER_WRITE,
  PAIR,
  type Step,
  seed,
  throwingMember,
  trace,
  verbAt,
} from "./runsAsFrame.helpers.ts";

const R = "a/b:v";
const world = async (over: Record<string, unknown> = {}) => {
  const r = fRig(over);
  await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
  return r;
};

describe("discovery", () => {
  it("advertises runs-as-owner while the option is on (R1 added it; kept as a guard)", async () => {
    const r = await world();
    const doc = (await (await discovery(r, "bob")).json()) as { service: { features: string[] } };
    assert.ok(doc.service.features.includes("runs-as-owner"));
  });
});

describe("execute is evaluated against the real caller", () => {
  const steps: Step[] = [["set", "n", "x"]];
  it("bob is refused by an execute of sub:carol, and nothing runs", async () => {
    const r = await world();
    await verbAt(r, R, steps, { runs: true, execute: ["sub:carol"] });
    await assertProblem(await r.call("POST", "/a/b:v", { as: "bob", body: "x" }), 403, "forbidden");
    assert.equal(r.calls.length, 0, "the verb did not run");
    assert.deepEqual(await members(r), {});
  });
  it("carol is admitted, and the verb runs as alice: it writes what only alice may write", async () => {
    const r = await world();
    await verbAt(r, R, steps, { runs: true, execute: ["sub:carol"] });
    const res = await run(r, R, "carol");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.equal(r.calls.length, 1, "the verb ran (the intercept fired)");
    assert.deepEqual(trace(res.out).codes, ["ok"]);
    assert.equal((await members(r))?.n, "x");
  });
});

describe("object writes are the owner's", () => {
  it("bob's call writes an object only alice may write", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { runs: true });
    const res = await run(r, R, "bob");
    assert.deepEqual(trace(res.out).codes, ["ok"], JSON.stringify(res.out));
    assert.equal((await members(r))?.n, "x");
  });
  it("control: the same verb without the opt-in is refused bob's write and stores nothing", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]]);
    const res = await run(r, R, "bob");
    assert.deepEqual(trace(res.out).codes, ["forbidden"]);
    assert.equal(r.calls.length, 1, "the verb ran");
    assert.deepEqual(await members(r), {});
  });
  it("a write to a path with no object records alice as its owner", async () => {
    const r = fRig();
    await verbAt(r, R, [["set", "n", "x"]], { runs: true });
    const res = await run(r, R, "bob");
    assert.deepEqual(trace(res.out).codes, ["ok"], JSON.stringify(res.out));
    assert.equal((await r.inner.getObject("/a/b"))?.owner, "alice");
  });
  it("control: without the opt-in the same create is bob's", async () => {
    const r = fRig();
    await verbAt(r, R, [["set", "n", "x"]]);
    await run(r, R, "bob");
    assert.equal((await r.inner.getObject("/a/b"))?.owner, "bob");
  });
});

describe("attenuation: the owner's code holds the subject and nothing else", () => {
  const ADMIN = { read: ["public"], write: ["role:admin"] };
  it("an object whose write is role:admin refuses the frame, though alice's own credential holds admin", async () => {
    const r = fRig();
    await seed(r.inner, "/a/b", { owner: "alice", policy: ADMIN, members: {} });
    await verbAt(r, R, [["set", "n", "x"]], { runs: true });
    const res = await run(r, R, as("alice", { roles: ["admin"] }));
    assert.equal(r.calls.length, 1, "the verb ran (the intercept fired)");
    assert.deepEqual(trace(res.out).codes, ["forbidden"], JSON.stringify(res.out));
    assert.deepEqual(await members(r), {});
  });
  it("control: an unswitched verb of the same owner is admitted for the credential that holds admin", async () => {
    const r = fRig();
    await seed(r.inner, "/a/b", { owner: "alice", policy: ADMIN, members: {} });
    await verbAt(r, R, [["set", "n", "x"]]);
    const res = await run(r, R, as("alice", { roles: ["admin"] }));
    assert.deepEqual(trace(res.out).codes, ["ok"]);
  });

  const CALLER = as("bob", {
    roles: ["admin"],
    scopes: ["s1"],
    groups: ["g1"],
    claims: { tenant: "t1" },
  });
  const withClaims = { identity: { ...PAIR, claims: ["tenant"] } };
  it("the identity view shows no roles, scopes, groups or claims, and is not anonymous", async () => {
    const r = await world(withClaims);
    await verbAt(r, R, [["id"]], { runs: true });
    const v = trace((await run(r, R, CALLER)).out).view;
    assert.ok(v && !v.absent, "the frame was handed an identity import");
    assert.deepEqual([v.roles, v.scopes, v.groups], [[], [], []]);
    assert.equal(v.claims.tenant, null);
    assert.equal(v.anonymous, false);
  });
  it("control: an unswitched verb sees the caller's roles, scopes, groups and claim", async () => {
    const r = await world(withClaims);
    await verbAt(r, R, [["id"]]);
    const v = trace((await run(r, R, CALLER)).out).view;
    assert.deepEqual(
      [v?.roles, v?.scopes, v?.groups, v?.claims.tenant],
      [["admin"], ["s1"], ["g1"], "t1"],
    );
  });
  it("an anonymous real caller still gets alice's view: not anonymous, alice's identifier", async () => {
    const r = await world();
    await verbAt(r, R, [["id"]], { runs: true });
    const res = await run(r, R, null);
    assert.equal(res.status, 200, JSON.stringify(res.out));
    const v = trace(res.out).view;
    assert.equal(v?.anonymous, false);
    assert.equal(v?.subject, expectedPairwise("alice", "alice"));
  });
});

describe("identity: the subject is the owner's", () => {
  it("equals what alice's own call reads, and differs from an unswitched verb bob calls", async () => {
    const r = await world();
    await verbAt(r, "a/b:opt", [["id"]], { runs: true });
    await verbAt(r, "a/b:plain", [["id"]]);
    const viaBob = trace((await run(r, "a/b:opt", "bob")).out).view?.subject;
    const viaAlice = trace((await run(r, "a/b:opt", "alice")).out).view?.subject;
    const plainBob = trace((await run(r, "a/b:plain", "bob")).out).view?.subject;
    assert.equal(viaBob, expectedPairwise("alice", "alice"));
    assert.equal(viaAlice, viaBob);
    assert.equal(
      plainBob,
      expectedPairwise("alice", "bob"),
      "the control reads the caller's identifier",
    );
    assert.notEqual(viaBob, plainBob);
  });
  it("a disclosing core hands the verb alice's real sub, never bob's", async () => {
    const r = await world({ identity: { discloseRealIdentity: true } });
    await verbAt(r, R, [["id"]], { runs: true });
    const v = trace((await run(r, R, "bob")).out).view;
    assert.equal(v?.subject, "alice");
    assert.equal(v?.kind, "real");
  });
  it("never surfaces the real caller: no invoker or actor, and bob's identifier is nowhere in the view", async () => {
    const r = await world();
    await verbAt(r, R, [["id"]], { runs: true });
    const res = await run(r, R, "bob");
    assert.equal(trace(res.out).view?.noInvokerNoActor, true);
    assert.ok(!JSON.stringify(res.out).includes(expectedPairwise("alice", "bob")));
    assert.ok(!JSON.stringify(res.out).includes("bob"));
  });
});

describe("setSubject", () => {
  const CASES: [string, Step, string][] = [
    ["setSubject", ["setSubject", "for"], "/a/b"],
    ["setSubjectAt", ["setSubjectAt", "/x/y", "for"], "/x/y"],
  ];
  for (const [fn, step, path] of CASES) {
    it(`${fn}: a root that runs as its owner stores alice's sub with no consent from bob`, async () => {
      const r = await world();
      await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
      await verbAt(r, R, [step], { runs: true });
      const res = await run(r, R, "bob");
      assert.deepEqual(trace(res.out).codes, ["ok"], JSON.stringify(res.out));
      assert.equal((await members(r, path))?.for, "alice");
    });
    it(`control, ${fn}: without the opt-in bob is the caller and is refused, so nothing is stored`, async () => {
      const r = await world();
      await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
      await verbAt(r, R, [step]);
      const res = await run(r, R, "bob");
      assert.deepEqual(trace(res.out).codes, ["forbidden"]);
      assert.ok(!("for" in ((await members(r, path)) ?? {})));
    });
  }
});

describe("the record checks (section 3)", () => {
  const cannot = async (r: Awaited<ReturnType<typeof world>>) => {
    const b = await assertProblem(
      await r.call("POST", "/a/b:v", { as: "bob", body: "x" }),
      503,
      "unavailable",
    );
    // The core may add its client text after the fixed detail, as it does to every 5xx of an invocation.
    assert.ok(String(b.detail).startsWith(CANNOT), String(b.detail));
    assert.equal(r.calls.length, 0, "nothing ran");
  };
  it("runsAsBy that is not the owner is 503 and nothing runs", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { decl: { runsAs: "owner", runsAsBy: "mallory" } });
    await cannot(r);
    assert.deepEqual(await members(r), {});
  });
  it("a missing runsAsBy is 503 and nothing runs", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { decl: { runsAs: "owner" } });
    await cannot(r);
  });
  it("a null owner is 503 and nothing runs", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], {
      owner: null,
      decl: { runsAs: "owner", runsAsBy: "alice" },
    });
    await cannot(r);
  });
  it("runsAs with another value is 500 internal, a record this core did not write", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { decl: { runsAs: "x", runsAsBy: "alice" } });
    await assertProblem(await r.call("POST", "/a/b:v", { as: "bob", body: "x" }), 500, "internal");
    assert.equal(r.calls.length, 0);
  });
  for (const member of ["runsAs", "runsAsBy"]) {
    it(`a getter that throws on ${member} is 503 and nothing runs`, async () => {
      const t = throwingMember(member);
      const r = fRig({}, { verbs: t.wrap });
      await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
      await verbAt(r, R, [["set", "n", "x"]], { runs: true });
      const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
      assert.ok(t.st.hits > 0, "the getter was read (the intercept fired)");
      await assertProblem(res, 503, "unavailable");
      assert.equal(r.calls.length, 0);
    });
  }
  it("the order: a caller execute refuses gets 403, and learns nothing of the record", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], {
      execute: ["owner"],
      decl: { runsAs: "owner", runsAsBy: "mallory" },
    });
    const b = await assertProblem(
      await r.call("POST", "/a/b:v", { as: "bob", body: "x" }),
      403,
      "forbidden",
    );
    assert.notEqual(b.detail, CANNOT);
  });
  it("control: a record this core wrote runs", async () => {
    const r = await world();
    await verbAt(r, R, [["set", "n", "x"]], { runs: true });
    assert.equal((await run(r, R, "bob")).status, 200);
    assert.equal(r.calls.length, 1);
  });
});

describe("the executor context (section 10)", () => {
  const ctxOf = (r: Awaited<ReturnType<typeof world>>) => {
    const id = (r.calls[0]?.opts as { correlationId?: string } | undefined)?.correlationId;
    assert.equal(typeof id, "string", "the call carries a correlationId");
    return (
      r.core as unknown as { executorContext(id: string): Record<string, unknown> | undefined }
    ).executorContext(id as string);
  };
  it("names the request's caller, runsAs owner and the owner", async () => {
    const r = await world();
    await verbAt(r, R, [["id"]], { runs: true });
    assert.equal((await run(r, R, "bob")).status, 200);
    const c = ctxOf(r);
    assert.equal(c?.caller, "bob");
    assert.equal(c?.runsAs, "owner");
    assert.equal(c?.owner, "alice");
  });
  it("control: an unswitched frame carries no runsAs", async () => {
    const r = await world();
    await verbAt(r, R, [["id"]]);
    await run(r, R, "bob");
    const c = ctxOf(r);
    assert.equal(c?.caller, "bob");
    assert.ok(!("runsAs" in (c ?? {})), JSON.stringify(c));
  });
});
