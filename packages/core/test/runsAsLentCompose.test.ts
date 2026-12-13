// ADR 0038 section 6, amended 2026-12-12 (#503, Nathan Byrd): below a switch a composed verb runs only code its own
// owner wrote with full authority. Composition is advertised on the Node pool only, so these cells run where the
// runsAsCompose cells run.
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

const NOT_OWNER =
  "a composed verb's code was not written by its owner, so it cannot run with lent authority now";
const DELEGATED_CHILD =
  "a composed verb's code was written by a delegated credential, so it cannot run with lent authority; its owner saving it again ends this";
// The record member that marks code a delegated credential wrote, beside codeBy. The name is the implementer's to
// fix; every read of it is here, so renaming is one edit.
const MARK = "codeDelegated";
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
async function world(child: { owner?: string; codeBy?: string | null } = {}) {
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
  });
  await verbAt(r, "a/r:v", PARENT, { runs: true });
  // The same record with the sentinel as its program, so the harness passes the compose error through.
  await putRaw(r, "a/u:v", {
    owner: "alice",
    codeBy: "alice",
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
    assert.equal((await childRecord(r))?.[MARK], true, "the write is marked delegated");
  });
  it("alice's full-authority PUT :code of the same child clears the mark, and the parent runs it again", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    await refusedChild(r, 403, "delegation-bound", DELEGATED_CHILD);
    await replaceBy(r, "alice", prog(["set", "m", "alice again"]));
    assert.ok(!(await childRecord(r))?.[MARK], "a full-authority write clears the mark");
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

describe("the delegation mark is written beside codeBy on every code write path", () => {
  const RT = "a/c:v";
  const modules = (r: FRig, as: string) => deploy(r, RT, { as, src: "export default () => 1" });

  it("deploy: a delegated create is marked, a full-authority create is not", async () => {
    const d = fRig();
    const res = await modules(d, DELEGATED);
    assert.ok(res.status < 300, await res.clone().text());
    assert.equal((await childRecord(d))?.[MARK], true);
    const f = fRig();
    assert.ok((await modules(f, "alice")).status < 300);
    assert.ok(!(await childRecord(f))?.[MARK]);
    assert.equal((await childRecord(f))?.codeBy, "alice");
  });
  it("replacement through POST /modules: marked when delegated, cleared by a full-authority one", async () => {
    const r = fRig();
    assert.ok((await modules(r, "alice")).status < 300);
    assert.ok((await modules(r, DELEGATED)).status < 300);
    assert.equal((await childRecord(r))?.[MARK], true, "delegated replacement");
    assert.ok((await modules(r, "alice")).status < 300);
    assert.ok(!(await childRecord(r))?.[MARK], "full-authority replacement clears");
  });
  it("PUT :code: marked when delegated, with codeBy the principal, cleared by a full-authority one", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    const rec = await childRecord(r);
    assert.equal(rec?.[MARK], true);
    assert.equal(rec?.codeBy, "alice");
    await replaceBy(r, "alice");
    assert.ok(!(await childRecord(r))?.[MARK]);
  });
  it("a policy write keeps the mark with the code it describes", async () => {
    const r = await world();
    await replaceBy(r, DELEGATED);
    assert.ok((await putPolicy(r, "/a/c:v", { execute: ["public"], write: WRITE })).status < 300);
    assert.equal((await childRecord(r))?.[MARK], true);
  });
});
