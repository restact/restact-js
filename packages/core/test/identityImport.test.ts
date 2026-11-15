// Issue #100: the `identity` import (caller-identity, caller-groups) against the real, vendored js_runner.wasm, on the
// Node pool and in process, over HTTP and from core.invoke. The values come from the frame's principal (ADR 0006).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { Principal } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { isPrivate, type Rig, rig, varyHas } from "./dataPlane.helpers.ts";
import { deploy, discovery } from "./deploy.helpers.ts";
import { ANON } from "./helpers.ts";
import { put, putFn, verbProblem } from "./invoke.helpers.ts";
import { run } from "./object.helpers.ts";

type Pool = Awaited<ReturnType<typeof makePool>>;
type Runner = Awaited<ReturnType<typeof makeRunner>>;

const PROBE = verb(
  "return JSON.stringify([caller.subject(), caller.isAnonymous(), caller.roles(), caller.scopes(), caller.groups(), caller.claim('s'), caller.claim('n'), caller.claim('b'), caller.claim('nope'), caller.claim('__proto__')]);",
);
const SPEC = {
  sub: "alice",
  roles: ["r1", "r2"],
  scopes: ["a:read", "b:write"],
  groups: ["g1"],
  // Claims are text; a number or boolean claim is its RFC 8785 text (ADR 0006).
  claims: { s: "hello", n: "42", b: "true" },
};
const SEEN = [
  "alice",
  false,
  ["r1", "r2"],
  ["a:read", "b:write"],
  ["g1"],
  "hello",
  "42",
  "true",
  null,
  null,
];
const ANON_SEEN = [null, true, [], [], [], null, null, null, null, null];
const principal = (roles = [...SPEC.roles]): Principal => ({
  sub: "alice",
  roles,
  scopes: [...SPEC.scopes],
  groups: [...SPEC.groups],
  claims: new Map(Object.entries(SPEC.claims)),
});

// The verb's JSON answer, read from a core.invoke result.
const answer = (o: { ok: boolean; output?: Uint8Array }) => {
  assert.ok(o.ok, "core.invoke must succeed");
  return JSON.parse(new TextDecoder().decode(o.output));
};
const invoke = (r: Rig, route: string, p: Principal) =>
  r.core.invoke(route, new TextEncoder().encode("x"), { principal: p });

function identity(name: string, mk: () => Runner | Pool, composes: boolean) {
  describe(`identity import on ${name}`, () => {
    const mkRig = () => rig({ runner: mk() as never });

    it("an anonymous caller has no subject, is anonymous, and has empty lists and no claims", async () => {
      const r = mkRig();
      await put(r, "a:v", { src: PROBE });
      const res = await run(r, "a:v", null);
      assert.deepEqual([res.status, res.out], [200, ANON_SEEN]);
      assert.deepEqual(answer(await invoke(r, "a:v", ANON)), ANON_SEEN);
    });

    it("a bearer caller sees subject, roles, scopes, groups and string, number and boolean claims; absent and __proto__ are none", async () => {
      const r = mkRig();
      await put(r, "a:v", { src: PROBE });
      const res = await r.call("POST", "/a:v", { as: SPEC, body: "x" });
      assert.deepEqual([res.status, await res.json()], [200, SEEN]);
      assert.deepEqual(answer(await invoke(r, "a:v", principal())), SEEN);
    });

    it("a claim named __proto__ is found when the caller holds one", async () => {
      const r = mkRig();
      await put(r, "a:v", { src: verb("return String(caller.claim('__proto__'))") });
      const p = { ...principal(), claims: new Map([["__proto__", "x"]]) };
      assert.equal(
        new TextDecoder().decode(((await invoke(r, "a:v", p)) as { output: Uint8Array }).output),
        "x",
      );
    });

    it("guest code that mutates the returned roles array changes nothing a later call sees, nor the principal", async () => {
      const r = mkRig();
      await put(r, "a:m", {
        src: verb(
          "const x = caller.roles(); x.push('admin'); x[0] = 'z'; return JSON.stringify(caller.roles())",
        ),
      });
      await put(r, "b:v", { src: verb("return JSON.stringify(caller.roles())") });
      const p = principal();
      assert.deepEqual(answer(await invoke(r, "a:m", p)), ["r1", "r2"]);
      assert.deepEqual(answer(await invoke(r, "a:m", p)), ["r1", "r2"]);
      assert.deepEqual(answer(await invoke(r, "b:v", p)), ["r1", "r2"]);
      assert.deepEqual(p.roles, ["r1", "r2"], "the caller's principal is untouched");
    });

    for (const f of ["invoker", "actor"]) {
      it(`caller.${f}() is refused: 501 unsupported-feature, and the host answers the next call`, async () => {
        const r = mkRig();
        await put(r, "a:v", {
          src: verb(`try { caller.${f}() } catch (e) { return 'swallowed' } return 'ran'`),
        });
        await put(r, "ok:v", { src: verb("return 'up'") });
        await verbProblem(
          await r.call("POST", "/a:v", { as: "alice", body: "x" }),
          501,
          "unsupported-feature",
        );
        assert.equal((await run(r, "ok:v")).out, "up");
      });
    }

    it("discovery lists caller-identity and caller-groups", async () => {
      const doc = (await (await discovery(mkRig(), "alice")).json()) as {
        service: { features: string[] };
      };
      for (const t of ["caller-identity", "caller-groups"])
        assert.ok(doc.service.features.includes(t), t);
    });

    for (const t of ["caller-identity", "caller-groups"]) {
      it(`a verb with requires=${t} deploys and runs`, async () => {
        const r = mkRig();
        const res = await deploy(r, `q:${"v"}`, {
          as: "alice",
          kind: "action",
          src: verb("return caller.subject()"),
          query: `requires=${t}`,
        });
        assert.equal(res.status, 201, await res.clone().text());
        assert.equal((await run(r, "q:v")).out, "alice");
      });
    }

    it("a function verb that reads identity is private, varies on Authorization, and answers each caller its own", async () => {
      const r = mkRig();
      await putFn(r, "a:fn", { src: verb("return caller.subject()") });
      const a = await r.call("GET", "/a:fn", { as: "alice" });
      const b = await r.call("GET", "/a:fn", { as: "bob" });
      assert.deepEqual([a.status, await a.text(), await b.text()], [200, "alice", "bob"]);
      assert.ok(isPrivate(a), "Cache-Control: private");
      assert.ok(varyHas(a, "authorization"), "Vary: Authorization");
    });

    if (composes) {
      it("a composed child sees the same identity as its parent", async () => {
        const r = mkRig();
        await put(r, "c:v", { src: PROBE });
        await put(r, "p:v", { src: verb("return compose('c:v', '')"), query: calls("c:v") });
        const res = await r.call("POST", "/p:v", { as: SPEC, body: "x" });
        assert.deepEqual([res.status, await res.json()], [200, SEEN]);
        assert.deepEqual(answer(await invoke(r, "p:v", principal())), SEEN);
      });
    }
  });
}

describe("identity imports", () => {
  describe("the Node pool", () => {
    let pool: Pool;
    before(async () => {
      pool = await makePool();
    });
    after(() => pool.close());
    identity("the pool", () => pool, true);
  });
  describe("in process", () => {
    let runner: Runner;
    before(async () => {
      runner = await makeRunner();
    });
    after(() => runner.close());
    // The in-process runner does not advertise composition (ADR 0010).
    identity("in process", () => runner, false);
  });
});
