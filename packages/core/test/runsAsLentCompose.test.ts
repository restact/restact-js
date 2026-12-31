// ADR 0038 section 6: below a switch a composed verb runs only code its own owner wrote, and the record must carry
// codeFullAuthority: true (full authority wrote it). The cells run on a stub that reports what a composing driver does,
// as the runsAsCompose cells do; the shipped one is the pool, on Node, Deno and Bun
// (ADR 0010, amendment of 2026-12-15).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy, putPolicy } from "./deploy.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { run } from "./object.helpers.ts";
import {
  as,
  type FRig,
  fRig,
  members,
  OWNER_WRITE,
  player,
  type Step,
  seed,
  trace,
  verbAt,
} from "./runsAsFrame.helpers.ts";
import { assertAdmitted, assertWithheld, thrown } from "./withheld.helpers.ts";

const NOT_OWNER =
  "a composed verb's code was not written by its owner, so it cannot run with lent authority now";
const DELEGATED_CHILD =
  "a composed verb's code was not written with its owner's full authority, so it cannot run with lent authority; its owner saving it again ends this";
// The record member set true when a full-authority principal wrote the code, beside codeBy. Absent means unmarked.
const MARK = "codeFullAuthority";
const JS = { "content-type": "text/javascript" };
const DELEGATED = as("alice", { claims: { act: '{"sub":"svc"}' } });
const WRITE = ["owner", "sub:bob"];

const prog = (...s: Step[]) => JSON.stringify(s);
const PARENT: Step[] = [["call", "a/c:v"]];
// A second owner-run parent that lets the compose error out, so the response shows what the call was refused with.
const LEAKY = "leaky";
type Compose = { invoke?: (...a: unknown[]) => unknown };

// An owner-run parent a/r:v that composes a/c:v and catches what it is refused with, an owner-run a/u:v that does not
// catch, and a child that writes m, so a run of the child shows as a write.
async function world(
  child: { owner?: string; codeBy?: string | null; fullAuthority?: unknown } = {},
) {
  const r = fRig();
  const play = player();
  r.use((obj, c) => {
    if (c.source !== LEAKY) return play(obj, c);
    const compose = (c.opts.imports as { compose?: Compose } | undefined)?.compose;
    return compose?.invoke?.call(compose, "a/c:v", new Uint8Array(), { remainingMs: 5000 });
  });
  await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
  await verbAt(r, "a/c:v", [["set", "m", "child ran"]], {
    owner: child.owner ?? "alice",
    codeBy: child.codeBy === undefined ? (child.owner ?? "alice") : child.codeBy,
    ...("fullAuthority" in child ? { fullAuthority: child.fullAuthority } : {}),
  });
  // The deploy of each parent recorded the child's owner for the edge, as a real deploy does.
  const pins = { "a/c:v": child.owner ?? "alice" };
  await verbAt(r, "a/r:v", PARENT, { runs: true, pins });
  // The same record with the sentinel as its program, so the harness passes the compose error through.
  await putRaw(r, "a/u:v", {
    owner: "alice",
    codeBy: "alice",
    codeFullAuthority: true,
    callOwners: pins,
    policy: { execute: ["public"] },
    src: LEAKY,
    declarations: {
      kind: "action",
      runsAs: "owner",
      runsAsBy: "alice",
      callGraph: [{ verb: "a/c:v", kind: "action" }],
    },
  });
  return r;
}
const grantBob = async (r: FRig) => {
  const res = await putPolicy(r, "/a/c:v", { execute: ["public"], write: WRITE });
  assert.ok(res.status < 300, await res.clone().text());
};
const replaceBy = async (r: FRig, who: string, src = prog(["set", "m", "replaced"])) => {
  const res = await r.call("PUT", "/a/c:v/code", { as: who, body: src, headers: JS });
  assert.ok(res.status < 300, await res.clone().text());
};
const childRecord = (r: FRig) =>
  r.innerVerbs.get("a/c", "v") as Promise<Record<string, unknown> | undefined>;

// What the parent's call of the child reported, through the parent's own trace.
async function viaParent(r: FRig, caller = "bob") {
  const res = await run(r, "a/r:v", caller);
  assert.equal(res.status, 200, JSON.stringify(res.out));
  return trace(res.out);
}
// The parent catches the refusal and still returns its own result; a parent that does not catch ends with it.
const refusedChild = async (r: FRig, status: number, code: string, detail: string) => {
  const t = await viaParent(r);
  assert.equal(t.codes.length, 1);
  assert.notEqual(t.codes[0], "ok", "the compose call failed");
  assert.equal(t.child, undefined, "no child trace came back");
  const res = await r.call("POST", "/a/u:v", { as: "bob", body: "x" });
  assert.equal(res.status, status, await res.clone().text());
  const b = (await res.json()) as Record<string, unknown>;
  assert.equal(b.restact_code, code);
  assert.ok(String(b.detail).startsWith(detail), String(b.detail));
  assert.equal((await members(r, "/a/c"))?.m, undefined, "nothing of the child ran");
};

describe("below a switch: a child whose code its owner did not write", () => {
  it("a child replaced by a write grantee is refused unavailable with the fixed detail, and nothing of it runs", async () => {
    const r = await world();
    await grantBob(r);
    await replaceBy(r, "bob");
    assert.equal((await childRecord(r))?.codeBy, "bob", "the replacement is recorded as bob's");
    await refusedChild(r, 503, "unavailable", NOT_OWNER);
  });
  it("a child replaced by alice's delegated credential is 403 delegation-bound, and nothing of it runs", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    await refusedChild(r, 403, "delegation-bound", DELEGATED_CHILD);
    assert.ok(!(await childRecord(r))?.[MARK], "a delegated write leaves no full-authority mark");
  });
  it("alice's full-authority PUT :code of the same child sets the mark, and the parent runs it again", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    await refusedChild(r, 403, "delegation-bound", DELEGATED_CHILD);
    await replaceBy(r, "alice", prog(["set", "m", "alice again"]));
    assert.equal((await childRecord(r))?.[MARK], true, "a full-authority write sets the mark");
    const t = await viaParent(r);
    assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
    assert.equal((await members(r, "/a/c"))?.m, "alice again");
  });
  it("a two-level chain: the switch at the root, a grand-child written by a non-owner, is refused", async () => {
    const r = fRig();
    await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/g:v", [["set", "m", "grand ran"]], { codeBy: "bob" });
    await verbAt(r, "a/c:v", [["call", "a/g:v"]], { codeBy: "alice" });
    await verbAt(r, "a/r:v", PARENT, { runs: true });
    const t = await viaParent(r);
    // The middle verb is alice's and runs; its own call of the grand-child is refused.
    assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
    assert.deepEqual(t.child?.codes, ["unavailable"], JSON.stringify(t));
    assert.equal((await members(r, "/a/c"))?.m, undefined, "the grand-child did not run");
  });
});

describe("below a switch: the record must carry codeFullAuthority true, nothing else", () => {
  // codeBy is the owner, so the owner check passes and only the mark decides.
  for (const [what, mark] of [
    ["absent", undefined],
    ["false", false],
    ["the number 1", 1],
    ['the string "true"', "true"],
  ] as const) {
    it(`${what}: 403 delegation-bound with the fixed detail, and nothing of it runs`, async () => {
      const r = await world({ fullAuthority: mark });
      assert.equal((await childRecord(r))?.codeBy, "alice");
      await refusedChild(r, 403, "delegation-bound", DELEGATED_CHILD);
    });
  }
  it("the same unmarked child runs when the parent does not switch", async () => {
    for (const mark of [undefined, false, 1, "true"]) {
      const r = await world({ fullAuthority: mark });
      await verbAt(r, "a/p:v", PARENT); // no opt-in: no lent authority
      const res = await run(r, "a/p:v", "alice");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      assert.deepEqual(trace(res.out).codes, ["ok"], String(mark));
    }
  });
  it("lent authority that starts below the root: caller-run root, a child that switches, a grandchild a grantee wrote", async () => {
    const r = fRig();
    await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/g:v", [["set", "m", "grand ran"]], { codeBy: "bob" });
    await verbAt(r, "a/c:v", [["call", "a/g:v"]], { runs: true });
    await verbAt(r, "a/root:v", [["call", "a/c:v"]]); // caller-run: no lent authority at the root
    const res = await run(r, "a/root:v", "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    const t = trace(res.out);
    assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
    assert.deepEqual(t.child?.codes, ["unavailable"], JSON.stringify(t));
    assert.equal((await members(r, "/a/c"))?.m, undefined, "the grandchild did not run");
  });
});

describe("controls: what runs below a switch", () => {
  it("a library verb carol wrote and owns runs as before, with alice's lent authority", async () => {
    const r = await world({ owner: "carol" });
    const t = await viaParent(r);
    assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
    assert.deepEqual(t.child?.codes, ["ok"]);
  });
  it("a child alice wrote herself runs", async () => {
    const r = await world();
    const t = await viaParent(r);
    assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
    assert.equal((await members(r, "/a/c"))?.m, "child ran");
  });
  it("the same replaced children still run when the parent runs as its caller", async () => {
    for (const how of ["grantee", "delegated"] as const) {
      const r = await world();
      await verbAt(r, "a/p:v", PARENT); // no opt-in: no lent authority
      if (how === "grantee") {
        await grantBob(r);
        await replaceBy(r, "bob");
      } else await replaceBy(r, DELEGATED);
      const res = await run(r, "a/p:v", "alice");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      assert.deepEqual(trace(res.out).codes, ["ok"], how);
    }
  });
  it("a replaced child still runs when its caller calls it directly", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    const res = await run(r, "a/c:v", "alice");
    assert.equal(res.status, 200, JSON.stringify(res.out));
  });
});

describe("the full-authority mark is written beside codeBy on every code write path", () => {
  const RT = "a/c:v";
  const modules = (r: FRig, as: string) => deploy(r, RT, { as, src: "export default () => 1" });

  it("deploy: a full-authority create is marked, a delegated create is not", async () => {
    const d = fRig();
    const res = await modules(d, DELEGATED);
    assert.ok(res.status < 300, await res.clone().text());
    assert.ok(!(await childRecord(d))?.[MARK]);
    const f = fRig();
    assert.ok((await modules(f, "alice")).status < 300);
    assert.equal((await childRecord(f))?.[MARK], true);
    assert.equal((await childRecord(f))?.codeBy, "alice");
  });
  it("replacement through POST /modules: unmarked when delegated, marked by a full-authority one", async () => {
    const r = fRig();
    assert.ok((await modules(r, "alice")).status < 300);
    assert.ok((await modules(r, DELEGATED)).status < 300);
    assert.ok(!(await childRecord(r))?.[MARK], "delegated replacement leaves no mark");
    assert.ok((await modules(r, "alice")).status < 300);
    assert.equal((await childRecord(r))?.[MARK], true, "full-authority replacement sets it");
  });
  it("PUT :code: unmarked when delegated, with codeBy the principal, marked by a full-authority one", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    const rec = await childRecord(r);
    assert.ok(!rec?.[MARK]);
    assert.equal(rec?.codeBy, "alice");
    await replaceBy(r, "alice");
    assert.equal((await childRecord(r))?.[MARK], true);
  });
  it("a policy write keeps the mark with the code it describes", async () => {
    const r = await world();
    assert.equal((await childRecord(r))?.[MARK], true, "the fixture is marked");
    assert.ok((await putPolicy(r, "/a/c:v", { execute: ["public"], write: WRITE })).status < 300);
    assert.equal((await childRecord(r))?.[MARK], true);
  });
  it("a policy write keeps the mark absent on code a delegated credential wrote", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    assert.ok((await putPolicy(r, "/a/c:v", { execute: ["public"], write: WRITE })).status < 300);
    assert.ok(!(await childRecord(r))?.[MARK]);
  });
});

// ADR 0045 section 4: below a switch the message goes to the failed verb's owner with full authority, and nobody else.
describe("the message of a child that failed on lent authority", () => {
  const DELEGATED_CAROL = as("carol", { claims: { act: '{"sub":"svc"}' } });
  // carol's child throws; alice (the lender) and bob both hold a write grant, so only the lent test can refuse them.
  async function failing() {
    const r = fRig();
    const play = player();
    r.use((obj, c) => {
      if (c.source === "throws") {
        return { fail: { code: "script-error", message: thrown(), minted: false } };
      }
      if (c.source !== LEAKY) return play(obj, c);
      const compose = (c.opts.imports as { compose?: Compose } | undefined)?.compose;
      return compose?.invoke?.call(compose, "a/c:v", new Uint8Array(), { remainingMs: 5000 });
    });
    await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await putRaw(r, "a/c:v", {
      owner: "carol",
      codeBy: "carol",
      codeFullAuthority: true,
      policy: { execute: ["public"], write: ["owner", "sub:alice", "sub:bob"] },
      src: "throws",
    });
    await putRaw(r, "a/u:v", {
      owner: "alice",
      codeBy: "alice",
      codeFullAuthority: true,
      callOwners: { "a/c:v": "carol" },
      policy: { execute: ["public"] },
      src: LEAKY,
      declarations: {
        kind: "action",
        runsAs: "owner",
        runsAsBy: "alice",
        callGraph: [{ verb: "a/c:v", kind: "action" }],
      },
    });
    return r;
  }
  const post = (r: FRig, route: string, by: string) =>
    r.call("POST", `/${route}`, { as: by, body: "x" });

  it("carol, who owns the child, is told it through alice's verb", async () => {
    const r = await failing();
    await assertAdmitted(await post(r, "a/u:v", "carol"), "a/c:v");
  });

  for (const [who, by] of [
    ["the lender", "alice"],
    ["a write grantee", "bob"],
    ["the owner's delegated credential", DELEGATED_CAROL],
  ] as const) {
    it(`${who} is not, though each may replace the child and is told it when calling it directly`, async () => {
      const r = await failing();
      await assertWithheld(await post(r, "a/u:v", by));
      await assertAdmitted(await post(r, "a/c:v", by), "a/c:v");
      const code = await r.call("PUT", "/a/c:v/code", { as: by, body: prog(), headers: JS });
      assert.ok(code.ok, await code.clone().text());
    });
  }
});
