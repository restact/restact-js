// A query parameter on an object path (draft, "Object data (the noun)", "Query parameters"): the server's own handling
// takes none but a DELETE's _cascade, and an accessor takes what its verb route takes.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { type ARig, acc, ask, members, none, routes, STORED, world } from "./accessor.helpers.ts";
import { type CallInit, type Rig, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { backendOf, MOUNTS, OWNER_ONLY, REF } from "./secrets.helpers.ts";
import { PLAIN, RESERVED, refused, same } from "./unknownQuery.helpers.ts";
import { scopeOf } from "./writeScope.helpers.ts";

afterEach(() => mock.restoreAll());

const OBJ = "/pets/fido";
const HIDDEN = "/pets/rex";
const FREE = "/pets/none";
const INPUT: [string, string] = ["input=SENT", "input"];
const ANY = [...PLAIN, INPUT, ...RESERVED];
const DEPENDS = [...PLAIN, INPUT];
const BODY = { m: 2 };

async function world2(over: Parameters<typeof rig>[0] = {}) {
  const r = rig(over);
  await seed(r.inner, OBJ, { policy: { read: ["public"] } });
  await seed(r.inner, HIDDEN, { policy: OWNER_ONLY });
  return r;
}
const init = (method: string, as: string | null = "alice", headers = {}): CallInit => ({
  as,
  headers,
  ...(method === "PUT" || method === "PATCH" || method === "POST" ? { body: BODY } : {}),
});
const stored = async (r: Rig) => Promise.all([OBJ, HIDDEN, FREE].map((p) => r.inner.getObject(p)));

describe("a parameter on an object the caller may read or write is 400, and nothing changes", () => {
  for (const [method, path, plain] of [
    ["GET", OBJ, 200],
    ["HEAD", OBJ, 200],
    ["PUT", OBJ, 200],
    ["PUT", FREE, 201],
    ["DELETE", OBJ, 204],
  ] as const) {
    it(`${method} ${path}, which is ${plain} without one`, async () => {
      const r = await world2();
      const before = await stored(r);
      for (const [q, name] of ANY) {
        const res = await r.call(method, `${path}?${q}`, init(method));
        assert.equal(res.status, 400, q);
        if (method === "HEAD") assert.equal(await res.text(), "");
        else await refused(res, name);
        if (path === OBJ && method === "GET" && !RESERVED.some(([p]) => p === q))
          assert.equal(res.headers.get("cache-control"), "private", q);
      }
      assert.deepEqual(await stored(r), before);
      assert.equal((await r.call(method, `${path}?&`, init(method))).status, plain);
    });
  }

  it("the names of features this server does not advertise are unknown names", async () => {
    const r = await world2();
    const names = ["meta", "raw", "scope", "after", "prefix", "pageSize", "pageToken", "filter"];
    for (const n of [...names, "readMask", "read_mask"])
      await refused(
        await r.call("GET", `${OBJ}?${n}=1`, { as: "alice", headers: { accept: "*/*" } }),
        n,
      );
  });

  it("before a precondition is answered", async () => {
    const r = await world2();
    const etag = (await r.call("GET", OBJ, { as: "alice" })).headers.get("etag") as string;
    for (const [method, headers, plain] of [
      ["GET", { "if-none-match": etag }, 304],
      ["GET", { "if-match": '"stale"' }, 412],
      ["PUT", { "if-match": '"stale"' }, 412],
      ["DELETE", { "if-match": '"stale"' }, 412],
    ] as const) {
      await refused(await r.call(method, `${OBJ}?x=1`, init(method, "alice", headers)), "x");
      assert.equal((await r.call(method, OBJ, init(method, "alice", headers))).status, plain);
    }
  });

  it("_cascade=refuse is still taken by a DELETE, and a name beside it is the one named", async () => {
    const r = await world2();
    for (const [q, name] of [
      ["_cascade=refuse&x=1", "x"],
      ["x=1&_cascade=refuse", "x"],
      ["_cascade=refuse&_x=1", "_x"],
    ] as const)
      await refused(await r.call("DELETE", `${OBJ}?${q}`, { as: "alice" }), name);
    assert.ok(await r.inner.getObject(OBJ));
    assert.equal((await r.call("DELETE", `${OBJ}?_cascade=refuse`, { as: "alice" })).status, 204);
  });

  it("a secrets mount: the backend is not asked", async () => {
    const b = backendOf();
    const r = await world2({ secrets: { mounts: MOUNTS, backend: b } });
    await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
    const before = await r.inner.getObject(REF);
    for (const method of ["GET", "PUT", "DELETE"]) {
      await refused(await r.call(method, `${REF}?x=SENT`, init(method)), "x");
      const plain = await r.call(method, REF, init(method, "bob"));
      const got = await r.call(method, `${REF}?x=SENT`, init(method, "bob"));
      if (method !== "PUT") await same(got, plain, 404, method);
    }
    assert.deepEqual(await r.inner.getObject(REF), before);
    assert.deepEqual(b.ops, []);
  });
});

describe("a caller who may not make the request gets the answer it gets without the parameter", () => {
  for (const [what, method, path, as, status] of [
    ["GET of an object bob may not read", "GET", HIDDEN, "bob", 404],
    ["GET of no object", "GET", FREE, "alice", 404],
    ["DELETE of an object bob may not read", "DELETE", HIDDEN, "bob", 404],
    ["DELETE of no object", "DELETE", FREE, "alice", 404],
    ["DELETE of an object bob may only read", "DELETE", OBJ, "bob", 403],
    ["PUT to an object bob may only read", "PUT", OBJ, "bob", 403],
    ["an anonymous PUT", "PUT", OBJ, null, 401],
    ["an anonymous DELETE", "DELETE", OBJ, null, 401],
    ["POST, which no object takes", "POST", OBJ, "alice", 405],
    ["PATCH, which no object takes", "PATCH", OBJ, "alice", 405],
  ] as const) {
    it(`${what}: ${status}`, async () => {
      const r = await world2();
      const before = await stored(r);
      for (const [q] of DEPENDS)
        await same(
          await r.call(method, `${path}?${q}`, init(method, as)),
          await r.call(method, path, init(method, as)),
          status,
          q,
        );
      assert.deepEqual(await stored(r), before);
    });
  }

  it("a PUT to an object bob may not read answers as at a free path, so it says nothing of the object", async () => {
    const r = await world2();
    const before = await stored(r);
    const at = async (path: string, q: string) =>
      snapshot(await r.call("PUT", path + q, init("PUT", "bob")));
    assert.deepEqual(await at(HIDDEN, "?x=1"), await at(FREE, "?x=1"));
    await refused(await r.call("PUT", `${HIDDEN}?x=1`, init("PUT", "bob")), "x");
    assert.deepEqual(await stored(r), before);
    assert.equal((await at(HIDDEN, "")).status, 404, "control");
  });

  it("OPTIONS reads no query", async () => {
    const r = await world2();
    for (const [q] of ANY)
      await same(
        await r.call("OPTIONS", `${OBJ}?${q}`, { as: "alice" }),
        await r.call("OPTIONS", OBJ, { as: "alice" }),
        204,
        q,
      );
  });

  it("GET /act names no object here: 404 with or without a parameter", async () => {
    const r = await world2();
    for (const path of ["", "/"])
      for (const [q] of ANY)
        await same(
          await r.call("GET", `${path}?${q}`, { as: "alice" }),
          await r.call("GET", path, { as: "alice" }),
          404,
          q,
        );
  });
});

describe("access_token and an undefined _ name are refused from the request alone", () => {
  it("one answer whatever is at the path, on every method but OPTIONS, and no store call", async () => {
    const r = await world2();
    const calls = r.spy.calls.length;
    for (const method of ["GET", "PUT", "DELETE", "POST", "PATCH"])
      for (const [q, name] of RESERVED) {
        const seen = [];
        for (const path of [OBJ, HIDDEN, FREE])
          for (const as of ["alice", "bob"])
            seen.push(await snapshot(await r.call(method, `${path}?${q}`, init(method, as))));
        for (const s of seen) assert.deepEqual(s, seen[0], `${method} ${q}`);
        await refused(await r.call(method, `${OBJ}?${q}`, init(method)), name);
      }
    assert.equal(r.spy.calls.length, calls);
  });

  it("the refusals of the caller come first: an anonymous write, and a path outside the write scope", async () => {
    const r = await world2();
    const scope = { "restact-write-scope": scopeOf("/elsewhere") };
    for (const method of ["PUT", "DELETE"])
      for (const [q] of RESERVED) {
        await same(
          await r.call(method, `${OBJ}?${q}`, init(method, null)),
          await r.call(method, OBJ, init(method, null)),
          401,
        );
        await same(
          await r.call(method, `${OBJ}?${q}`, init(method, "alice", scope)),
          await r.call(method, OBJ, init(method, "alice", scope)),
          403,
        );
      }
  });
});

describe("a path an accessor serves", () => {
  const ROWS = [
    ["GET", "get"],
    ["PUT", "update"],
    ["PATCH", "set"],
    ["POST", "create"],
    ["DELETE", "delete"],
  ] as const;
  const at = (r: ARig, method: string, q: string, as: string | null = "alice", headers = {}) =>
    ask(r, method, OBJ + q, {
      as,
      headers,
      ...(method === "GET" || method === "DELETE" ? {} : { body: BODY }),
    });

  for (const [method, name] of ROWS) {
    it(`${method} on ${name}: a name it does not take is 400 and it does not run`, async () => {
      const r = await world();
      await acc(r, `pets/fido:${name}`);
      const names = method === "GET" ? [...PLAIN, ...RESERVED] : ANY;
      for (const [q, param] of names) {
        await refused(await at(r, method, `?${q}`), param);
        none(r);
      }
      assert.deepEqual(await members(r), STORED);
      assert.equal((await at(r, method, "")).status, 200);
      assert.deepEqual(routes(r), [`pets/fido:${name}`]);
    });

    it(`${method} on ${name}: a caller without execute learns nothing`, async () => {
      const r = await world();
      await acc(r, `pets/fido:${name}`, { exec: "owner" });
      for (const [as, status] of [
        ["bob", 403],
        [null, 401],
      ] as const)
        for (const [q] of DEPENDS)
          await same(await at(r, method, `?${q}`, as), await at(r, method, "", as), status, q);
      none(r);
    });
  }

  it("access_token and a _ name are refused before an accessor is looked for", async () => {
    const r = await world();
    await acc(r, "pets/fido:get", { exec: "owner" });
    const before = r.verbs.calls.length;
    for (const [method] of ROWS)
      for (const as of ["alice", "bob", null])
        await refused(await at(r, method, "?_x=SENT", as), "_x");
    assert.equal(r.verbs.calls.length, before);
    const scope = { "restact-write-scope": scopeOf("/elsewhere") };
    for (const method of ["PUT", "PATCH", "DELETE"])
      assert.equal((await at(r, method, "?_x=1", "alice", scope)).status, 403, method);
  });

  it("where none is deployed the server's own rule holds", async () => {
    const r = await world();
    for (const q of ["x=SENT", "input=SENT"]) {
      const name = q.split("=")[0] as string;
      for (const method of ["GET", "PUT", "DELETE"])
        await refused(await at(r, method, `?${q}`), name);
      for (const method of ["PATCH", "POST"])
        await same(await at(r, method, `?${q}`), await at(r, method, ""), 405, method);
    }
    assert.deepEqual(await members(r), STORED);
  });

  it("a delete accessor runs with _cascade=refuse, and OPTIONS reads no query", async () => {
    const r = await world();
    await acc(r, "pets/fido:delete");
    await refused(await at(r, "DELETE", "?_cascade=refuse&x=1"), "x");
    none(r);
    assert.equal((await at(r, "DELETE", "?_cascade=refuse")).status, 200);
    assert.deepEqual(routes(r), ["pets/fido:delete"]);
    for (const [q] of ANY)
      await same(await ask(r, "OPTIONS", `${OBJ}?${q}`), await ask(r, "OPTIONS", OBJ), 204, q);
  });
});
