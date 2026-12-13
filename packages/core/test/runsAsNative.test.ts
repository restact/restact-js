// ADR 0038 section 6, native verbs: below a switch a native verb is exempt from the lent-authority writer check
// (codeBy, codeFullAuthority) because its handler is frozen host code; an upload at its key is a stored record and is
// still checked. Composition is advertised on the Node pool only, so these cells run where runsAsLentCompose runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, fn } from "./native.helpers.ts";
import { run } from "./object.helpers.ts";
import {
  type FRig,
  fRig,
  members,
  OWNER_WRITE,
  type Step,
  seed,
  trace,
  verbAt,
} from "./runsAsFrame.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const PARENT = (route: string): Step[] => [["call", route]];

// A native handler that reports the principal it was given and counts its runs, so "ran" and "as whom" read directly.
function handler() {
  const st = { runs: 0, subs: [] as (string | null)[] };
  return {
    st,
    h: (c: { principal: { sub: string | null } }) => {
      st.runs++;
      st.subs.push(c.principal.sub);
      return enc(JSON.stringify({ codes: ["ok"], sub: c.principal.sub }));
    },
  };
}

// An owner-run parent a/r:v (alice's, full-authority code) that composes the native verb at `route`.
async function world(kind: "function" | "action", entry?: Record<string, unknown>) {
  const n = handler();
  const route = "a/n:f";
  const mk = kind === "function" ? fn : act;
  const r = fRig({ nativeVerbs: [mk(route, n.h, entry)] });
  await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
  await verbAt(r, "a/r:v", PARENT(route), {
    runs: true,
    decl: { callGraph: [{ verb: route, kind }] },
  });
  return { r, n, route };
}
const viaParent = async (r: FRig, caller = "bob") => {
  const res = await run(r, "a/r:v", caller);
  assert.equal(res.status, 200, JSON.stringify(res.out));
  return trace(res.out);
};

describe("below a switch: a native verb is exempt from the writer check", () => {
  for (const kind of ["function", "action"] as const) {
    it(`alice's owner-run verb composes a native ${kind}: it runs and receives alice, not bob`, async () => {
      const { r, n } = await world(kind);
      const t = await viaParent(r);
      assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
      assert.equal(n.st.runs, 1, "the native handler ran once");
      assert.deepEqual(n.st.subs, ["alice"], "it got the frame's principal, the lent owner");
      assert.deepEqual(t.child, { codes: ["ok"], sub: "alice" } as never);
    });
  }
});

describe("below a switch: a stored record at a native verb's exact key is never resolved; a shadowing upload is checked", () => {
  it("a record bob wrote at the native key is ignored: alice's composition runs the native handler, not bob's code", async () => {
    const { r, n, route } = await world("action");
    // Only a store written around the core can hold a record at the key (ADR 0040 section 3); it is bob's code.
    await verbAt(r, route, [["set", "m", "bob ran"]], { owner: "alice", codeBy: "bob" });
    const t = await viaParent(r);
    assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
    assert.equal(n.st.runs, 1, "the native handler ran once");
    assert.deepEqual(n.st.subs, ["alice"]);
    assert.equal((await members(r, "/a/c"))?.m, undefined, "bob's code did not run");
  });
  it("a shadowing upload bob wrote over a shadow: allow native verb is refused 503, and the handler does not run", async () => {
    const n = handler();
    const r = fRig({ nativeVerbs: [act("a/{id}:f", n.h, { shadow: "allow" })] });
    await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/c:f", [["set", "m", "bob ran"]], { owner: "alice", codeBy: "bob" });
    await verbAt(r, "a/r:v", PARENT("a/c:f"), { runs: true });
    const t = await viaParent(r);
    assert.deepEqual(t.codes, ["unavailable"], JSON.stringify(t));
    assert.equal(n.st.runs, 0);
    assert.equal((await members(r, "/a/c"))?.m, undefined, "bob's code did not run");
  });
});

describe("controls: what runs below a switch", () => {
  it("the same shadowing upload, written by alice herself, runs and the native handler does not", async () => {
    const n = handler();
    const r = fRig({ nativeVerbs: [act("a/{id}:f", n.h, { shadow: "allow" })] });
    await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/c:f", [["set", "m", "alice ran"]], { owner: "alice", codeBy: "alice" });
    await verbAt(r, "a/r:v", PARENT("a/c:f"), { runs: true });
    const t = await viaParent(r);
    assert.deepEqual(t.codes, ["ok"], JSON.stringify(t));
    assert.equal(n.st.runs, 0);
    assert.equal((await members(r, "/a/c"))?.m, "alice ran");
  });
});

describe("controls: a native verb outside a switch", () => {
  for (const kind of ["function", "action"] as const) {
    it(`bob calls the native ${kind} directly: it runs as bob`, async () => {
      const { r, n, route } = await world(kind);
      const res = await run(r, route, "bob", kind === "function" ? "GET" : "POST");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      assert.deepEqual(n.st.subs, ["bob"]);
    });
  }
});
