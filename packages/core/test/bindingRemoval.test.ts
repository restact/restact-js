// ADR 0027 rulings of 2026-11-29: a direct code delete goes to the verb's own removal check plus the anchor's write
// rule (not anchor ownership), a {id}-first pattern does not stop a delete with a 409, and the 403 on a refused binding
// names what the caller lacks.
import assert from "node:assert/strict";
import { before, describe, it, mock } from "node:test";
import {
  anchor,
  ENTRIES,
  implicitRig,
  MODES,
  problem,
  putRaw,
  stored,
  strictRig,
} from "./binding.helpers.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { putPolicy } from "./deploy.helpers.ts";

before(() => {
  mock.method(console, "warn", () => {}); // the explicit implicit mode warns at construction
});

describe("ruling 1: a code delete at a {id}-first pattern is not stopped by the binding", () => {
  for (const [pattern, path] of [
    ["{id}", "/%7Bid%7D:v"],
    ["{id}/x", "/%7Bid%7D/x:v"],
  ]) {
    it(`strict: bob deletes his own verb at "${pattern}" with 204`, async () => {
      const r = strictRig();
      await putRaw(r, `${pattern}:v`, { owner: "bob" });
      const res = await r.call("DELETE", `${path}/code`, { as: "bob" });
      assert.equal(res.status, 204, await res.clone().text());
      assert.deepEqual(await stored(r), []);
    });
    it(`strict: carol, neither owner nor operator, is 403 forbidden at "${pattern}", not 409`, async () => {
      const r = strictRig();
      await putRaw(r, `${pattern}:v`, { owner: "bob" });
      await problem(await r.call("DELETE", `${path}/code`, { as: "carol" }), 403, "forbidden");
      assert.equal((await stored(r)).length, 1);
    });
  }

  it("strict: a define, replace and policy write at a {id}-first pattern keep the 409", async () => {
    const r = strictRig();
    await putRaw(r, "{id}:v", { owner: "bob" });
    const acts: [string, Promise<Response>][] = [
      // The operator passes the root-scope 403, which comes first, and reaches the {id}-first 409.
      ...ENTRIES.map(([name, f]) => [name, f(r, "{id}:v", "alice")] as [string, Promise<Response>]),
      ["PUT policy", putPolicy(r, "/%7Bid%7D:v", { execute: ["public"] }, "bob")],
    ];
    for (const [name, res] of acts) {
      const b = await problem(await res, 409, "object-binding");
      assert.ok(b, name);
    }
  });
});

describe("ruling 2: a direct code delete needs the verb's owner and the anchor's write rule, not anchor ownership", () => {
  const VERB = "/pets:feed";
  const del = (r: ReturnType<typeof strictRig>, who: string) =>
    r.call("DELETE", `${VERB}/code`, { as: who });

  it("carol owns the verb, alice owns /pets and her write rule admits carol: 204", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await anchor(r, "/pets", "alice", { read: ["public"], write: ["sub:carol"] });
    const res = await del(r, "carol");
    assert.equal(res.status, 204, await res.clone().text());
    assert.deepEqual(await stored(r), []);
  });

  it("carol owns the verb and may read /pets but not write it: 403 naming the missing write access", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await anchor(r, "/pets", "alice", { read: ["public"] });
    const b = await problem(await del(r, "carol"), 403, "forbidden");
    assert.equal(b.detail, "removing a verb on /pets needs write access to it");
    assert.equal((await stored(r)).length, 1);
  });

  it("carol owns the verb and may not read /pets: the answer is the one for an absent anchor", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await anchor(r, "/pets", "alice", { read: ["owner"], write: ["owner"] });
    const absent = strictRig();
    await putRaw(absent, "pets:feed", { owner: "carol" });
    const got = await snapshot(await del(r, "carol"));
    assert.equal(got.status, 409);
    assert.deepEqual(got, await snapshot(await del(absent, "carol")));
    assert.equal((await stored(r)).length, 1);
  });

  // Existence of an object the caller may not read is not revealed: a write-only grant gets the absent-anchor answer.
  it("bob, admitted by the write rule but not the reader and not the verb's owner, gets the absent-anchor answer", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await anchor(r, "/pets", "alice", { read: ["owner"], write: ["sub:bob"] });
    const absent = strictRig();
    await putRaw(absent, "pets:feed", { owner: "carol" });
    const got = await snapshot(await del(r, "bob"));
    assert.equal(got.status, 409);
    assert.deepEqual(got, await snapshot(await del(absent, "bob")));
    assert.equal((await stored(r)).length, 1);
  });

  it("bob, write-only on /pets and the verb's owner, still deletes it with 204", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "bob" });
    await anchor(r, "/pets", "alice", { read: ["owner"], write: ["sub:bob"] });
    const res = await del(r, "bob");
    assert.equal(res.status, 204, await res.clone().text());
    assert.deepEqual(await stored(r), []);
  });

  it("bob, who reads and writes /pets but does not own the verb, is 403 forbidden", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await anchor(r, "/pets", "alice", { read: ["public"], write: ["sub:bob"] });
    await problem(await del(r, "bob"), 403, "forbidden");
    assert.equal((await stored(r)).length, 1);
  });

  // Negative: owning the anchor, or being admitted by its write rule, gives no authority over another's verb.
  it("alice owns /pets but not the verb: 403, and the verb stays", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await anchor(r, "/pets", "alice", { read: ["public"], write: ["owner"] });
    await problem(await del(r, "alice"), 403, "forbidden");
    assert.equal((await stored(r)).length, 1);
  });

  it("bob, admitted by the write rule but not the verb's owner, is 403 and the verb stays", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await anchor(r, "/pets", "alice", { read: ["public"], write: ["sub:bob"] });
    await problem(await del(r, "bob"), 403, "forbidden");
    assert.equal((await stored(r)).length, 1);
  });

  it("an absent anchor is still 409 object-binding for the verb's owner", async () => {
    const r = strictRig();
    await putRaw(r, "pets:feed", { owner: "carol" });
    await problem(await del(r, "carol"), 409, "object-binding");
    assert.equal((await stored(r)).length, 1);
  });
});

describe("the 403 on a refused binding names what the caller lacks", () => {
  const WORDS = "only the owner of /pets, with write access to it, may bind or change a verb there";
  const acts: [string, (r: ReturnType<typeof strictRig>, who: string) => Promise<Response>][] = [
    ...ENTRIES.map(
      ([name, f]) =>
        [name, (r: ReturnType<typeof strictRig>, who: string) => f(r, "pets:feed", who)] as [
          string,
          (r: ReturnType<typeof strictRig>, who: string) => Promise<Response>,
        ],
    ),
    ["PUT policy", (r, who) => putPolicy(r, "/pets:feed", { execute: ["public"] }, who)],
  ];
  for (const [name, act] of acts) {
    it(`${name}: a caller who does not own a readable /pets gets the new wording`, async () => {
      const r = strictRig();
      await putRaw(r, "pets:feed", { owner: "bob" });
      await anchor(r, "/pets", "alice", { read: ["public"] });
      const b = await problem(await act(r, "bob"), 403, "forbidden");
      assert.equal(b.detail, WORDS);
    });
    it(`${name}: the owner of /pets whom its write rule excludes gets the same wording`, async () => {
      const r = strictRig();
      await putRaw(r, "pets:feed", { owner: "bob" });
      await anchor(r, "/pets", "bob", { read: ["owner"], write: ["sub:carol"] });
      const b = await problem(await act(r, "bob"), 403, "forbidden");
      assert.equal(b.detail, WORDS);
    });
  }
});

// Draft "Operator Subjects": a delegated request (act claim) is never an operator, so root-scope removal gives it the
// ordinary owner-check answer.
describe("a delegated principal cannot use operator removal at root scope", () => {
  const DELEGATED = { sub: "alice", claims: { act: '{"sub":"svc"}' } };
  for (const [mode, make] of MODES) {
    it(`${mode}: alice with an act claim is 403 at the unbound root and the verb stays`, async () => {
      const r = make();
      await putRaw(r, ":v", { owner: "bob" });
      await problem(
        await r.call("DELETE", "/:v/code", { as: DELEGATED as never }),
        403,
        "forbidden",
      );
      assert.equal((await stored(r)).length, 1);
    });
    it(`${mode}: the same subject without act deletes it`, async () => {
      const r = make();
      await putRaw(r, ":v", { owner: "bob" });
      assert.equal((await r.call("DELETE", "/:v/code", { as: "alice" })).status, 204);
    });
  }
  it("implicit: alice with an act claim is 403 at a {id}-first pattern", async () => {
    const r = implicitRig();
    await putRaw(r, "{id}:v", { owner: "bob" });
    await problem(
      await r.call("DELETE", "/%7Bid%7D:v/code", { as: DELEGATED as never }),
      403,
      "forbidden",
    );
    assert.equal((await stored(r)).length, 1);
  });
  it("strict: alice with an act claim is 403 at a {id}-first pattern (ruling 1)", async () => {
    const r = strictRig();
    await putRaw(r, "{id}:v", { owner: "bob" });
    await problem(
      await r.call("DELETE", "/%7Bid%7D:v/code", { as: DELEGATED as never }),
      403,
      "forbidden",
    );
    assert.equal((await stored(r)).length, 1);
  });
});
