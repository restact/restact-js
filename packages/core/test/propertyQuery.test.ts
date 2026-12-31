// A query parameter on a verb property (draft, "Verb properties"): no property defines one, so any name is refused from
// the request alone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Rig, rig, snapshot } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";

const V = "/pets/fido:plain";
const JS = { "content-type": "text/javascript" };
// Each property and method, with the status the request gets without a parameter.
const REQUESTS: [string, string, number, { body?: unknown; headers?: Record<string, string> }?][] =
  [
    ["GET", "code", 200],
    ["HEAD", "code", 200],
    ["PUT", "code", 200, { body: "export default () => 2", headers: JS }],
    ["DELETE", "code", 204],
    ["GET", "policy", 200],
    ["HEAD", "policy", 200],
    ["PUT", "policy", 200, { body: { read: ["public"] } }],
    ["GET", "meta", 200],
    ["HEAD", "meta", 200],
    // Methods the property lacks.
    ["POST", "code", 405, { body: "x", headers: JS }],
    ["DELETE", "policy", 405],
    ["PUT", "meta", 405, { body: {} }],
  ];
const QUERIES: [string, string][] = [
  ["x=SENT", "x"],
  ["x", "x"],
  ["input=SENT", "input"],
  ["access_token=SENT", "access_token"],
  ["_x=SENT", "_x"],
  ["%5Fx=SENT", "_x"],
  ["%78+y=SENT", "x y"],
  ["x=SENT&x=SENT", "x"],
  ["x=SENT&y=SENT", "x"],
  ["=SENT", ""],
];

async function world() {
  const r = rig();
  await put(r, "pets/fido:plain");
  return r;
}
const stored = (r: Rig) => r.innerVerbs.get("pets/fido", "plain");

async function assertNamed(res: Response, name: string, tag: string) {
  const body = await assertProblem(res, 400, "invalid-input");
  const detail = `unrecognized query parameter ${name}`;
  assert.equal(body.detail, detail);
  assert.deepEqual(body.errors, [{ detail, source: { parameter: name } }]);
  assert.equal(body.restact_verb, tag);
}

describe("a query parameter on a verb property is 400, and nothing is done", () => {
  for (const [method, prop, plain, init] of REQUESTS) {
    it(`${method} …/${prop}, which is ${plain} without one`, async () => {
      const r = await world();
      const before = await stored(r);
      const calls = [r.provider.calls, r.spy.calls.length, r.verbs.calls.length];
      for (const [q, name] of QUERIES) {
        const res = await r.call(method, `${V}/${prop}?${q}`, { as: "alice", ...init });
        assert.equal(res.status, 400, q);
        if (method === "HEAD") assert.equal(await res.text(), "");
        else await assertNamed(res, name, `:plain/${prop}`);
      }
      assert.deepEqual(await stored(r), before);
      assert.deepEqual(
        [r.provider.calls, r.spy.calls.length, r.verbs.calls.length],
        calls,
        "decided before authentication and any store call",
      );
      // A query with no parameter in it is no parameter.
      const twin = await world();
      const bare = await snapshot(
        await twin.call(method, `${V}/${prop}`, { as: "alice", ...init }),
      );
      assert.equal(bare.status, plain);
      const empty = await r.call(method, `${V}/${prop}?&`, { as: "alice", ...init });
      assert.deepEqual(await snapshot(empty), bare);
    });
  }

  it("the answer is the same for every caller, and where there is no verb", async () => {
    const r = await world();
    const seen = [];
    for (const path of [V, "/pets/none:plain"])
      for (const as of ["alice", "bob", null])
        seen.push(await snapshot(await r.call("GET", `${path}/code?x=1`, { as })));
    for (const s of seen) assert.deepEqual(s, seen[0]);
  });

  it("a read-only registry: 400 with a parameter, 405 without", async () => {
    const r = rig({
      verbs: ({ put: _p, putBound: _b, delete: _d, deleteBound: _db, ...rest }) => rest,
    });
    await assertNamed(await r.call("DELETE", `${V}/code?x=1`, { as: "alice" }), "x", ":plain/code");
    assert.equal((await r.call("DELETE", `${V}/code`, { as: "alice" })).status, 405);
  });

  it("_cascade beside another name keeps its own detail", async () => {
    const r = await world();
    for (const q of ["x=1&_cascade=refuse", "_cascade=refuse&x=1"]) {
      const res = await r.call("DELETE", `${V}/code?${q}`, { as: "alice" });
      const body = await assertProblem(res, 400, "invalid-input");
      assert.equal(body.detail, "query parameter _cascade applies only to the DELETE of an object");
      assert.equal(body.restact_verb, ":plain/code");
    }
    assert.ok(await stored(r));
  });
});

describe("where the query of a property path is not judged", () => {
  it("OPTIONS reads no query", async () => {
    const r = await world();
    for (const prop of ["code", "policy", "meta"]) {
      const plain = await snapshot(await r.call("OPTIONS", `${V}/${prop}`, { as: "alice" }));
      assert.equal(plain.status, 204);
      for (const [q] of [...QUERIES, ["_cascade=refuse"]]) {
        const res = await r.call("OPTIONS", `${V}/${prop}?${q}`, { as: "alice" });
        assert.deepEqual(await snapshot(res), plain, `${prop}?${q}`);
      }
    }
  });

  for (const path of [`${V}/history`, `${V}/constructor`, `${V}/code/more`, "/pets/none:v/nope"]) {
    it(`${path} names no property: the answer is the one without the parameter, but for _cascade`, async () => {
      const r = await world();
      for (const [method, as, status] of [
        ["GET", "alice", 404],
        ["PUT", "alice", 404],
        ["PUT", null, 401],
        ["OPTIONS", "alice", 404],
      ] as const) {
        const plain = await snapshot(await r.call(method, path, { as }));
        assert.equal(plain.status, status);
        for (const [q] of QUERIES)
          assert.deepEqual(await snapshot(await r.call(method, `${path}?${q}`, { as })), plain, q);
        const cascade = await r.call(method, `${path}?_cascade=refuse`, { as });
        assert.equal(cascade.status, method === "OPTIONS" ? 404 : 400);
      }
    });
  }
});
