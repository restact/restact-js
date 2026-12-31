// ADR 0027 section 2: a verb at root scope (the unbound root or a pattern that starts with {id}) reaches every
// object, so only an operator may define or replace one, in both binding modes, through both entry points.
import assert from "node:assert/strict";
import { before, describe, it, mock } from "node:test";
import type { Principal } from "../src/index.ts";
import {
  ENTRIES,
  implicitRig,
  inherited,
  MODES,
  problem,
  putRaw,
  stored,
  strictRig,
  verbState,
} from "./binding.helpers.ts";
import { post } from "./compose.helpers.ts";
import { deploy, putCode, putPolicy } from "./deploy.helpers.ts";

before(() => {
  mock.method(console, "warn", () => {}); // the explicit implicit mode warns at construction
});

// Spellings of one route as each entry point receives them, with the pattern each one means.
const POST_SPELLINGS: [string, string][] = [
  [":v", ""],
  ["/:v", ""],
  ["{id}:v", "{id}"],
  ["/{id}:v", "{id}"],
  ["{id}/:v", "{id}"],
  ["{id}/x:v", "{id}/x"],
  ["{id}/x/y:v", "{id}/x/y"],
];
const PUT_PATHS: [string, string][] = [
  ["/:v", ""],
  ["/%7Bid%7D:v", "{id}"],
  ["/%7Bid%7D/:v", "{id}"],
  ["/%7Bid%7D/x:v", "{id}/x"],
  ["/%7Bid%7D/x/y:v", "{id}/x/y"],
  ["/%7bid%7d:v", "{id}"],
];
const enter = (
  kind: string,
  r: ReturnType<typeof strictRig>,
  spelling: string,
  who: string | null,
) =>
  kind === "POST /modules" ? deploy(r, spelling, { as: who }) : putCode(r, spelling, { as: who });

describe("root scope: a caller who is not the operator is refused 403 (section 2)", () => {
  for (const [mode, make] of MODES) {
    for (const [kind] of ENTRIES) {
      const spellings = kind === "POST /modules" ? POST_SPELLINGS : PUT_PATHS;
      for (const [spelling, pattern] of spellings) {
        it(`${mode} ${kind} ${spelling}: bob is 403 forbidden whether or not a verb exists, and nothing is written`, async () => {
          const r = make();
          const empty = await enter(kind, r, spelling, "bob");
          const b = await problem(empty, 403, "forbidden");
          assert.match(String(b.detail), /root scope/i);
          assert.match(
            String(b.detail),
            /under an object path/,
            "names the way out for a deployer",
          );
          assert.match(
            String(b.detail),
            /operator option of createCore/,
            "names the host's switch",
          );
          assert.ok(!JSON.stringify(b).includes("alice"), "the operator's subject is never named");
          assert.deepEqual(await stored(r), []);

          // Bob owns the verb already; owning it does not admit a replacement.
          await putRaw(r, `${pattern}:v`, { owner: "bob", policy: { write: ["public"] } });
          const before = await verbState(r);
          await problem(await enter(kind, r, spelling, "bob"), 403, "forbidden");
          assert.equal(await verbState(r), before);
        });
      }
    }
  }

  it("every spelling of a route gets the same status and body", async () => {
    const answers = new Set<string>();
    for (const [spelling] of POST_SPELLINGS.filter(([, p]) => p === "{id}")) {
      const res = await deploy(strictRig(), spelling, { as: "bob" });
      answers.add(`${res.status} ${await res.text()}`);
    }
    assert.equal(answers.size, 1);
  });
});

describe("root scope: anonymous is 401 before the 403 (section 2)", () => {
  for (const [mode, make] of MODES) {
    for (const [kind] of ENTRIES) {
      for (const spelling of [
        kind === "POST /modules" ? ":v" : "/:v",
        kind === "POST /modules" ? "{id}:v" : "/%7Bid%7D:v",
      ]) {
        it(`${mode} ${kind} ${spelling}`, async () => {
          const r = make();
          await problem(await enter(kind, r, spelling, null), 401, "unauthorized");
        });
      }
    }
  }
});

describe("root scope: the operator is admitted (section 2)", () => {
  for (const [mode, make] of MODES) {
    for (const [kind] of ENTRIES) {
      const only = (p: string) =>
        kind === "POST /modules" ? p : `/${p.replace(/\{id\}/g, "%7Bid%7D")}`;
      it(`${mode} ${kind}: alice defines an unbound root verb with no object`, async () => {
        const r = make();
        // Nothing is above the root, so a code PUT there only edits: past the operator check it is 404.
        const post = kind === "POST /modules";
        assert.equal((await enter(kind, r, post ? ":v" : "/:v", "alice")).status, post ? 201 : 404);
        assert.equal((await stored(r)).length, post ? 1 : 0);
      });
      if (mode === "implicit") {
        it(`implicit ${kind}: alice defines {id}:v and {id}/x:v`, async () => {
          const r = make();
          await inherited(kind, r, ":v");
          assert.equal((await enter(kind, r, only("{id}:v"), "alice")).status, 201);
          assert.equal((await enter(kind, r, only("{id}/x:v"), "alice")).status, 201);
        });
      } else {
        it(`strict ${kind}: the operator's {id}-first pattern is 409 object-binding, after the 403 check`, async () => {
          const r = make();
          await problem(await enter(kind, r, only("{id}:v"), "alice"), 409, "object-binding");
          await problem(await enter(kind, r, only("{id}/x:v"), "alice"), 409, "object-binding");
          assert.deepEqual(await stored(r), []);
          // bob gets the 403, not the 409: the root-scope answer comes first
          await problem(await enter(kind, r, only("{id}:v"), "bob"), 403, "forbidden");
        });
      }
    }
  }
});

describe("root scope: what the operator predicate sees (section 2)", () => {
  const full = {
    sub: "alice",
    roles: ["admin"],
    groups: ["staff"],
    scopes: ["deploy"],
    claims: { team: "x" },
  };

  for (const [mode, make] of MODES) {
    it(`${mode}: a frozen copy with the subject alone, called once`, async () => {
      const seen: Principal[] = [];
      const r = make({
        operator: (p: Principal) => {
          seen.push(p);
          return true;
        },
      });
      const res = await deploy(r, ":v", { as: full });
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(seen.length, 1, "the predicate ran, once");
      const p = seen[0] as Principal;
      assert.ok(Object.isFrozen(p));
      assert.equal(p.sub, "alice");
      assert.deepEqual([...p.roles, ...p.groups, ...p.scopes], []);
      assert.equal(p.claims.size, 0);
    });

    it(`${mode}: a throw or any return but true refuses 403`, async () => {
      for (const ret of [false, 1, "true", undefined, {}, null, Promise.resolve(true)]) {
        let calls = 0;
        const r = make({
          operator: () => {
            calls++;
            return ret as never;
          },
        });
        await problem(await deploy(r, ":v", { as: "alice" }), 403, "forbidden");
        assert.equal(calls, 1, `${String(ret)}: the predicate ran`);
        assert.deepEqual(await stored(r), []);
      }
      const r = make({
        operator: () => {
          throw new Error("boom");
        },
      });
      await problem(await deploy(r, ":v", { as: "alice" }), 403, "forbidden");
      await problem(await putCode(r, "/:v", { as: "alice" }), 403, "forbidden");
    });

    it(`${mode}: with no operator option nobody may define at root scope`, async () => {
      const r = make({ operator: undefined });
      for (const who of ["alice", "bob"]) {
        await problem(await deploy(r, ":v", { as: who }), 403, "forbidden");
      }
    });

    it(`${mode}: the anonymous caller never reaches the predicate`, async () => {
      let calls = 0;
      const r = make({
        operator: () => {
          calls++;
          return true;
        },
      });
      await problem(await deploy(r, ":v", { as: null }), 401, "unauthorized");
      assert.equal(calls, 0);
    });
  }

  it("a server with no authentication has no root-scope gate", async () => {
    const r = implicitRig({ configured: false, operator: undefined });
    assert.equal((await deploy(r, ":v")).status, 201);
    assert.equal((await deploy(r, "{id}:w")).status, 201);
  });
});

describe("root scope: what the rule does not gate (section 2)", () => {
  for (const [mode, make] of MODES) {
    it(`${mode}: invocation of a root verb by anyone it admits`, async () => {
      const r = make();
      await putRaw(r, "{id}:v", { owner: "bob", policy: { execute: ["public"] } });
      assert.equal((await post(r as never, "x:v", "carol")).status, 200);
    });

    it(`${mode}: the owner writes the policy of an unbound root verb, and deletes its code`, async () => {
      const r = make();
      await putRaw(r, ":v", { owner: "bob" });
      assert.equal((await putPolicy(r, "/:v", { execute: ["public"] }, "bob")).status, 200);
      assert.equal((await r.call("DELETE", "/:v/code", { as: "bob" })).status, 204);
      assert.deepEqual(await stored(r), []);
    });
  }

  it("implicit: the owner writes the policy of a {id}-first verb", async () => {
    const r = implicitRig();
    await putRaw(r, "{id}:v", { owner: "bob" });
    assert.equal((await putPolicy(r, "/%7Bid%7D:v", { execute: ["public"] }, "bob")).status, 200);
  });

  it("strict: a policy write on a {id}-first verb is 409 object-binding", async () => {
    const r = strictRig();
    await putRaw(r, "{id}:v", { owner: "bob" });
    await problem(
      await putPolicy(r, "/%7Bid%7D:v", { execute: ["public"] }, "bob"),
      409,
      "object-binding",
    );
  });
});

describe("root scope: an operator removes any root-scope verb (choice 3)", () => {
  for (const [mode, make] of MODES) {
    for (const [pattern, path] of [
      ["", "/:v"],
      ["{id}", "/%7Bid%7D:v"],
      ["{id}/x", "/%7Bid%7D/x:v"],
    ]) {
      it(`${mode}: alice deletes bob's verb at pattern "${pattern}" with no object`, async () => {
        const r = make();
        await putRaw(r, `${pattern}:v`, { owner: "bob", policy: { read: ["public"] } });
        assert.equal((await r.call("DELETE", `${path}/code`, { as: "alice" })).status, 204);
        assert.deepEqual(await stored(r), []);
      });
      it(`${mode}: carol, who is not the operator, cannot delete bob's verb at "${pattern}"`, async () => {
        const r = make();
        await putRaw(r, `${pattern}:v`, { owner: "bob", policy: { read: ["public"] } });
        await problem(await r.call("DELETE", `${path}/code`, { as: "carol" }), 403, "forbidden");
        assert.equal((await stored(r)).length, 1);
      });
    }

    it(`${mode}: the operator's delete is 404 where no verb sits on the exact pattern`, async () => {
      const r = make();
      await putRaw(r, "{id}:v", { owner: "bob" });
      await problem(await r.call("DELETE", "/:v/code", { as: "alice" }), 404, "not-found");
      assert.equal((await stored(r)).length, 1);
    });
  }
});

// Draft "Operator Subjects": a delegated request (its credential carries `act`) never carries the full authority an
// operator needs, whatever its subject is. The rig's header provider builds the claims map from the x-as spec.
describe("root scope: a delegated request is never an operator (I1)", () => {
  const DELEGATED = { sub: "alice", claims: { act: '{"sub":"svc"}' } };
  for (const [mode, make] of MODES) {
    for (const [kind] of ENTRIES) {
      it(`${mode} ${kind}: alice with an act claim is 403 and the predicate is not called`, async () => {
        const operator = mock.fn((p: Principal) => p.sub === "alice");
        const r = make({ operator });
        const res = await enter(
          kind,
          r,
          kind === "POST /modules" ? ":v" : "/:v",
          DELEGATED as never,
        );
        await problem(res, 403, "forbidden");
        assert.equal(
          operator.mock.callCount(),
          0,
          "a delegated principal never reaches the predicate",
        );
        assert.deepEqual(await stored(r), []);
      });
      it(`${mode} ${kind}: the same subject without act is admitted`, async () => {
        const operator = mock.fn((p: Principal) => p.sub === "alice");
        const r = make({ operator });
        const res = await enter(kind, r, kind === "POST /modules" ? ":v" : "/:v", "alice");
        // Nothing is above the root for a code PUT to override.
        assert.equal(res.status, kind === "POST /modules" ? 201 : 404, await res.clone().text());
        assert.ok(operator.mock.callCount() >= 1, "the predicate decided (the guard is live)");
      });
    }
  }
});

describe("root scope: the rule needs an authenticating host (M2)", () => {
  it("a host with no configured provider is not refused by the root-scope rule", async () => {
    const r = implicitRig({ configured: false });
    const res = await deploy(r, ":v");
    assert.notEqual(res.status, 403, await res.clone().text());
    assert.equal(res.status, 201);
  });
  it("a configured provider with no operator option refuses every caller at root scope", async () => {
    const r = strictRig({ operator: undefined });
    await problem(await deploy(r, ":v", { as: "alice" }), 403, "forbidden");
  });
});
