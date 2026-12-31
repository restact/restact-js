// ADR 0028 section 7: a component may import the identity interface only while identity is configured, never the
// invoker or the actor, and the driver is handed the identity import when it runs one.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discovery, entryFor, member, putPolicy, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { expectedPairwise, KEY } from "./identity.helpers.ts";
import {
  COMPONENT,
  deployWasm,
  envelope,
  fakeWasm,
  IMPORTS,
  type RunCall,
  wasmRig,
} from "./wasm.helpers.ts";

const ROUTE = "animals/dogs/fido:noise";
const IDENT = "rest-act:plugin/identity";
const ID_IMPORTS = ["rest-act:plugin/types@0.1.0", `${IDENT}@0.1.0`];
const fns = (...names: string[]) => names.map((n) => `${IDENT}@0.1.0#${n}`);
const READS = ["subject", "subject-kind", "is-anonymous", "roles", "scopes", "groups", "claim"];
const rigWith = (identity: unknown, functions: string[], imports = ID_IMPORTS) =>
  wasmRig({ identity, wasm: fakeWasm(() => envelope({ imports, functions })) });

describe("component imports of identity", () => {
  for (const [what, id] of [
    ["pairwise", { pairwiseKey: KEY }],
    ["disclosure", { discloseRealIdentity: true }],
  ] as const) {
    it(`${what}: a component importing the seven reading methods is accepted and records the import`, async () => {
      const r = rigWith(id, fns(...READS));
      const res = await deployWasm(r, ROUTE);
      assert.equal(res.status, 201, await res.clone().text());
      const rec = (await stored(r))[0];
      assert.ok(
        (rec?.declarations as { imports?: string[] } | undefined)?.imports?.includes(IDENT),
        JSON.stringify(rec?.declarations),
      );
    });
  }

  it("a component importing the interface with no function entries is accepted while configured", async () => {
    const r = rigWith({ pairwiseKey: KEY }, []);
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
  });

  it("without identity configured the same component is 403 disallowed-import naming the interface", async () => {
    const r = rigWith(undefined, fns(...READS));
    const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
    assert.match(String(b.detail), /rest-act:plugin\/identity/);
    assert.equal((await stored(r)).length, 0);
  });

  // The invoker and the actor are separately tokened and not implemented here (l.1227-1235).
  for (const method of ["invoker", "actor"]) {
    it(`while configured, a component importing ${method} is 403 disallowed-import naming the method and stores nothing`, async () => {
      const r = rigWith({ pairwiseKey: KEY }, fns("subject", method));
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.match(String(b.detail), new RegExp(method));
      assert.equal(r.wasm.compiles.length, 1, "compiled, then refused by the core");
      assert.equal((await stored(r)).length, 0, "no record");
    });
  }

  it("disclosure mode refuses invoker and actor as well", async () => {
    const r = rigWith({ discloseRealIdentity: true }, fns("invoker", "actor"));
    await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
  });

  it("an unknown identity method is refused as any unknown method is", async () => {
    const r = rigWith({ pairwiseKey: KEY }, fns("real-subject"));
    await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
  });
});

describe("a component run with identity", () => {
  type Seen = { has: boolean; subject?: string | null; kind?: string | null; anonymous?: boolean };
  function runnerOf(wasm: ReturnType<typeof fakeWasm>) {
    wasm.run = (_i, o: RunCall) => {
      const id = o.imports?.identity;
      const out: Seen = { has: id !== undefined };
      if (id) {
        out.subject = (id.subject?.() as string | undefined) ?? null;
        out.kind = (id.subjectKind?.() as string | undefined) ?? null;
        out.anonymous = id.isAnonymous?.() as boolean;
      }
      return { ok: true, value: new TextEncoder().encode(JSON.stringify(out)) };
    };
  }
  async function ready(identity: unknown, imports: string[]) {
    // The default envelope's own function list matches the default imports; an identity import adds the reads.
    const wasm = fakeWasm(() =>
      imports === IMPORTS
        ? envelope()
        : envelope({ imports, functions: fns("subject", "subject-kind", "is-anonymous") }),
    );
    runnerOf(wasm);
    const r = wasmRig({ identity, wasm });
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    assert.ok((await putPolicy(r, `/${ROUTE}`, { execute: ["public"] })).status < 300);
    return r;
  }
  const call = async (r: Awaited<ReturnType<typeof ready>>, as: string | null) => {
    const res = await r.call("POST", `/${ROUTE}`, { ...(as === null ? {} : { as }), body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    return JSON.parse(await res.text()) as Seen;
  };

  it("pairwise: the driver gets identity and its subject is P(owner, caller)", async () => {
    const r = await ready({ pairwiseKey: KEY }, ID_IMPORTS);
    const s = await call(r, "bob");
    assert.ok(r.wasm.invokes.length > 0, "the driver ran");
    assert.equal(s.has, true);
    assert.equal(s.subject, expectedPairwise("alice", "bob"));
    assert.equal(s.kind, "pairwise");
    assert.equal(s.anonymous, false);
  });

  it("disclosure: the driver's subject is the real one", async () => {
    const r = await ready({ discloseRealIdentity: true }, ID_IMPORTS);
    const s = await call(r, "bob");
    assert.equal(s.subject, "bob");
    assert.equal(s.kind, "real");
  });

  it("anonymous caller: no subject, anonymous true", async () => {
    const r = await ready({ pairwiseKey: KEY }, ID_IMPORTS);
    const s = await call(r, null);
    assert.equal(s.subject, null);
    assert.equal(s.anonymous, true);
  });

  it("a component that did not import identity is handed none, though identity is configured", async () => {
    const r = await ready({ pairwiseKey: KEY }, IMPORTS);
    const s = await call(r, "bob");
    assert.ok(r.wasm.invokes.length > 0, "the driver ran");
    assert.equal(s.has, false);
  });

  it("lists the identity interface for the importing component only", async () => {
    const withId = await ready({ pairwiseKey: KEY }, ID_IMPORTS);
    const without = await ready({ pairwiseKey: KEY }, IMPORTS);
    const list = async (r: typeof withId) =>
      (member(await entryFor(r, ROUTE, "alice"), "capabilities") as { interfaces: string[] })
        .interfaces;
    assert.ok((await list(withId)).includes(IDENT));
    assert.ok(!(await list(without)).includes(IDENT));
    void discovery;
    void COMPONENT;
  });
});
