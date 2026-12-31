// ADR 0040 section 8: a native verb's descriptor, listing and properties are the ones an uploaded verb has, built by the
// same code, so a client cannot tell a server-provided verb from a deployed one except by what it withholds.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import {
  deploy,
  discovery,
  entryFor,
  listing,
  member,
  policyOf,
  putPolicy,
  routeOf,
} from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { enc, fixed, fn, nrig } from "./native.helpers.ts";
import { crig } from "./nativeCompose.helpers.ts";

const meta = async (r: Rig, route: string, as: string | null) => {
  const res = await r.call("GET", `/${route}/meta`, as === null ? {} : { as });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as Record<string, unknown>;
};
// The first value under `key` at any depth, so a test does not pin where the entry puts a member.
function deepFind(o: unknown, key: string): unknown {
  if (o === null || typeof o !== "object") return undefined;
  if (key in (o as object)) return (o as Record<string, unknown>)[key];
  for (const v of Object.values(o)) {
    const f = deepFind(v, key);
    if (f !== undefined) return f;
  }
  return undefined;
}
// ownedByCaller is the one member that may differ: a native record names no writer of code (ADR 0034).
function withoutOwned(o: unknown): unknown {
  return JSON.parse(JSON.stringify(o), (k, v) => (k === "ownedByCaller" ? undefined : v));
}
const quiet = () => enc("x");

describe("a native verb is discovered as a script with the same declarations is", () => {
  const declared = {
    produces: "text/plain",
    description: "ranks things",
    wallMs: 5000,
    calls: [{ route: "d/t:f", kind: "function" }],
  };
  const both = async () => {
    // Both cores advertise composition, so `calls` deploys and the interfaces listed are the same.
    const native = crig([
      fn("d/n:v", quiet, { owner: "alice", policy: { execute: "public" }, ...declared }),
      fn("d/t:f", quiet, { owner: "alice" }),
    ]);
    const script = crig([]);
    for (const [route, q] of [
      ["d/t:f", ""],
      ["d/n:v", "produces=text%2Fplain&description=ranks%20things&wall_ms=5000&calls=d%2Ft%3Af"],
    ] as const) {
      const res = await deploy(script, route, { as: "alice", kind: "function", query: q });
      assert.equal(res.status, 201, await res.clone().text());
    }
    const pol = await putPolicy(script, "/d/n:v", { execute: ["public"], read: ["public"] });
    assert.equal(pol.status, 200, await pol.clone().text());
    return { native, script };
  };

  it("equal discovery entries for a caller who does not own it, and equal meta", async () => {
    const { native, script } = await both();
    const n = await entryFor(native, "d/n:v", "bob");
    assert.ok(n, "the native verb is listed");
    assert.deepEqual(n, await entryFor(script, "d/n:v", "bob"));
    assert.deepEqual(await meta(native, "d/n:v", "bob"), await meta(script, "d/n:v", "bob"));
  });

  it("equal for the owner too, apart from ownedByCaller", async () => {
    const { native, script } = await both();
    const n = await entryFor(native, "d/n:v", "alice");
    assert.ok(n, "the native verb is listed to its owner");
    assert.deepEqual(withoutOwned(n), withoutOwned(await entryFor(script, "d/n:v", "alice")));
    assert.deepEqual(
      withoutOwned(await meta(native, "d/n:v", "alice")),
      withoutOwned(await meta(script, "d/n:v", "alice")),
    );
    assert.notEqual(deepFind(n, "ownedByCaller"), true, "a native record names no writer of code");
  });
});

describe("what a native verb states", () => {
  it("wallMs: 60000 shows capabilities.maxDurationSeconds: 30 in the entry and in meta", async () => {
    const r = nrig([fn("d/n:v", quiet, { wallMs: 60000 })]);
    const e = await entryFor(r, "d/n:v", "alice");
    assert.ok(e, "listed");
    assert.equal(deepFind(e, "maxDurationSeconds"), 30);
    assert.equal(deepFind(await meta(r, "d/n:v", "alice"), "maxDurationSeconds"), 30);
  });

  it("a function that produces the UI media type is listed with role: view", async () => {
    const r = nrig([fn("d/n:v", quiet, { produces: "application/vnd.restact.ui+json" })]);
    const e = await entryFor(r, "d/n:v", "alice");
    assert.ok(e, "listed");
    assert.equal(member(e, "role"), "view");
  });

  it("no memory limit and no required features: the core sets none on host code", async () => {
    const r = nrig([fn("d/n:v", quiet)]);
    const e = await entryFor(r, "d/n:v", "alice");
    assert.ok(e, "listed");
    assert.equal(deepFind(e, "maxMemoryBytes"), undefined);
    assert.equal(deepFind(e, "requiresFeatures"), undefined);
  });
});

describe("the listing and the properties", () => {
  it("a stored header at a native key is not listed: one entry, the native verb's", async () => {
    const r = nrig([fn("d/n:v", quiet, { description: "native one" })]);
    await putRaw(r, "d/n:v", { owner: "alice", policy: { execute: ["public"] } });
    const hits = (await listing(r, "alice")).filter((e) => routeOf(e) === "d/n:v");
    assert.equal(hits.length, 1);
    assert.equal(member(hits[0], "description"), "native one");
  });

  it("execute: owner with no read is listed to its owner and to no one else, and its policy shows read equal to execute", async () => {
    const r = nrig([fn("d/n:v", quiet, { owner: "alice", policy: { execute: "owner" } })]);
    assert.ok(await entryFor(r, "d/n:v", "alice"), "listed to the owner");
    assert.equal(await entryFor(r, "d/n:v", "bob"), undefined);
    assert.equal(await entryFor(r, "d/n:v", null), undefined);
    const p = await policyOf(r, "/d/n:v");
    assert.equal(p.status, 200);
    assert.deepEqual(p.read, p.execute);
    assert.deepEqual(p.execute, ["owner"]);
  });

  it("GET policy shows write: []", async () => {
    const r = nrig([fn("d/n:v", quiet, { owner: "alice", policy: { execute: "public" } })]);
    const p = await policyOf(r, "/d/n:v", "bob");
    assert.equal(p.status, 200);
    assert.deepEqual(p.write, []);
  });

  it("GET code is 404 with NATIVE_NO_CODE to a caller who may read the verb, and 403 to one who may not", async () => {
    const r = nrig([fn("d/n:v", quiet, { owner: "alice", policy: { execute: "owner" } })]);
    const reader = await assertProblem(
      await r.call("GET", "/d/n:v/code", { as: "alice" }),
      404,
      "not-found",
    );
    assert.equal(reader.detail, fixed("NATIVE_NO_CODE"));
    await assertProblem(await r.call("GET", "/d/n:v/code", { as: "bob" }), 403, "forbidden");
  });
});

describe("a core with nativeVerbs: []", () => {
  it("serves the discovery document byte for byte as a core without the option does", async () => {
    // The two cores differ only in the option; both hold the same stored verb (regression guard).
    const [a, b] = [rig(), rig({ nativeVerbs: [] })];
    for (const r of [a, b]) {
      assert.equal((await deploy(r, "d/s:v", { as: "alice" })).status, 201);
    }
    const [x, y] = await Promise.all([a, b].map(async (r) => (await discovery(r, "alice")).text()));
    assert.equal(x, y);
  });
});
