// The core caps an object key and a verb pattern at maxPathBytes UTF-8 bytes (default 1024, restactd's cap) and a
// verb name at 256, answering 400 invalid-input before any store call, so a database store never sees a key its
// index cannot hold and the caller never gets a 503 for it (#163).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CoreOptions, ObjectStore } from "../src/index.ts";
import { calls, composeRig, post, prog } from "./compose.helpers.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putCode, putPolicy } from "./deploy.helpers.ts";
import { assertProblem, makeCore } from "./helpers.ts";
import { put, putRaw, verbProblem, who } from "./invoke.helpers.ts";
import { objectRig, refusal, run } from "./object.helpers.ts";

const bytes = (s: string) => new TextEncoder().encode(s).length;
// An object path as the store sees it (`/a/b`) whose slash-less form `a/b` is exactly n bytes: the capped quantity.
const key = (n: number) => `/${"a".repeat(n)}`;
// The same, from 2-byte characters first: n bytes, far fewer code units.
const wide = (n: number) => `/${"é".repeat(n >> 1)}${"a".repeat(n & 1)}`;
// A verb pattern (no leading slash) of exactly n bytes.
const pat = (n: number) => "p".repeat(n);
const name = (n: number) => `v${"n".repeat(n - 1)}`;
const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

// Both store spies must be silent: the refusal depends on nothing stored.
const untouched = (r: Rig) => {
  assert.deepEqual(r.spy.calls, [], "no object store call");
  assert.deepEqual(r.verbs.calls, [], "no verb store call");
};
async function tooLong(res: Response, n = 1024) {
  const body = await assertProblem(res, 400, "invalid-input");
  assert.equal(body.detail, `path is longer than ${n} bytes`);
  assert.ok(!JSON.stringify(body).includes("aaaa"), "the problem never names the path");
}

describe("object paths (GET, PUT, DELETE)", () => {
  it("measures the key bytes: 1024 is served, 1025 is 400 with no store call", async () => {
    const r = rig();
    await seed(r.inner, key(1024), { policy: { read: ["public"], write: ["public"] } });
    r.spy.calls.length = 0;
    assert.equal((await r.call("GET", key(1024), { as: "alice" })).status, 200);
    assert.ok(r.spy.calls.length > 0, "the spy sees a served read");
    r.spy.calls.length = 0;
    for (const m of ["GET", "PUT", "DELETE"]) {
      const res = await r.call(m, key(1025), { as: "alice", ...(m === "PUT" ? { body: {} } : {}) });
      await tooLong(res);
    }
    untouched(r);
  });

  it("PUT and DELETE at 1024 bytes are served", async () => {
    const r = rig();
    assert.equal((await r.call("PUT", key(1024), { as: "alice", body: { n: 1 } })).status, 201);
    assert.equal((await r.call("DELETE", key(1024), { as: "alice" })).status, 204);
  });

  it("counts bytes, not code units: a key of 2-byte characters", async () => {
    const r = rig();
    assert.ok(wide(1025).length < 1024 && bytes(wide(1025)) === 1026);
    await seed(r.inner, wide(1024), { policy: { read: ["public"] } });
    r.spy.calls.length = 0;
    // The URL is three times longer than the key once percent-encoded, and is still within the cap.
    assert.ok(`/restact/act${enc(wide(1024))}`.length > 1024);
    assert.equal((await r.call("GET", enc(wide(1024)), { as: "alice" })).status, 200);
    assert.ok(r.spy.calls.length > 0);
    r.spy.calls.length = 0;
    // 512 code units is over the cap in bytes.
    await tooLong(await r.call("GET", enc(wide(1025)), { as: "alice" }));
    untouched(r);
  });

  it("measures the decoded key, not the URL: %61 spells one byte", async () => {
    const r = rig();
    await seed(r.inner, key(1024), { policy: { read: ["public"] } });
    r.spy.calls.length = 0;
    assert.equal((await r.call("GET", `/${"%61".repeat(1024)}`, { as: "alice" })).status, 200);
    r.spy.calls.length = 0;
    await tooLong(await r.call("GET", `/${"%61".repeat(1025)}`, { as: "alice" }));
    untouched(r);
  });

  it("an anonymous caller on an authenticated core gets the grammar's 400, not 401", async () => {
    const r = rig({ configured: true });
    // Control: a grammar-refused path is 400 for an anonymous caller, and a good path is 401 (PUT).
    await assertProblem(await r.call("PUT", "/a/@x", { body: {} }), 400, "invalid-input");
    await assertProblem(await r.call("PUT", key(10), { body: {} }), 401, "unauthorized");
    r.spy.calls.length = 0;
    for (const m of ["GET", "PUT", "DELETE"]) {
      await tooLong(await r.call(m, key(1025), m === "PUT" ? { body: {} } : {}));
    }
    untouched(r);
  });
});

describe("POST /act/modules, calls edges and compose", () => {
  const long = `${pat(1025)}:v`;

  it("this route authenticates first: anonymous is 401, a signed-in caller gets the 400", async () => {
    const r = rig({ configured: true });
    await assertProblem(
      await r.call("POST", `/modules?verb=${long}&kind=action`, { body: "x" }),
      401,
      "unauthorized",
    );
    await tooLong(await deploy(r, long, { as: "alice" }));
    untouched(r);
  });

  it("a calls edge over the cap is refused, and at the cap it deploys", async () => {
    // `calls` is a known parameter only where composition is advertised.
    const r = composeRig();
    const q = (e: string) => calls(e);
    const bad = await deploy(r, "a:v", { as: "alice", query: q(long) });
    const body = await assertProblem(bad, 400, "invalid-input");
    assert.notEqual(
      body.detail,
      "unrecognized parameter calls",
      "refused for the edge, not the parameter",
    );
    assert.equal((await deploy(r, "a:v", { as: "alice", query: q(`${pat(1024)}:v`) })).status, 201);
  });

  it("a verb that composes a target over the cap is 403 not-declared with no read for it", async () => {
    const r = composeRig();
    await put(r, "c:v", { src: JSON.stringify([["out", "child"]]) });
    // Written to the store, as deploy would refuse the edge: the target is declared, so only the cap can refuse it.
    await putRaw(r, "q:v", {
      declarations: { kind: "action", callGraph: [{ verb: long, kind: "action" }] },
      src: prog(["call", long]),
    });
    r.verbs.calls.length = 0;
    r.spy.calls.length = 0;
    await verbProblem(await post(r, "q:v"), 403, "not-declared");
    assert.deepEqual(r.verbs.calls, ["candidates", "get"], "only the root's own resolution");
    assert.equal(r.spy.calls.length, 0);
    assert.equal(r.stub.calls.length, 1, "no child ran");
  });
});

describe("the cap on a verb route: second verb and the part after the verb", () => {
  it("an over-long pattern with a second verb is the cap's 400, not 501", async () => {
    const r = rig({ configured: true });
    await tooLong(await r.call("GET", `/${pat(2000)}/x:a/y:b`));
    untouched(r);
  });

  it("control: a second verb within the caps is still 501", async () => {
    const r = rig({ configured: true });
    await assertProblem(await r.call("GET", "/a/x:a/y:b"), 501, "unsupported-feature");
  });

  it("a part after the verb of 1025 bytes is 400, even for an anonymous caller", async () => {
    const r = rig({ configured: true });
    for (const m of ["GET", "PUT", "POST"]) {
      await tooLong(await r.call(m, `/a:v/${"s".repeat(1025)}`, m === "GET" ? {} : { body: "x" }));
    }
    untouched(r);
  });

  it("a part after the verb of 1024 bytes is not the cap's 400", async () => {
    const r = rig();
    const res = await r.call("GET", `/a:v/${"s".repeat(1024)}`, { as: "alice" });
    // An unknown property on a verb that is not deployed.
    assert.equal(res.status, 404);
  });

  const NAME_DETAIL = "verb name is longer than 256 bytes";
  const segs = (...n: number[]) => n.map((k) => "s".repeat(k)).join("/");

  it("an over-long verb name is 400 with the name detail, with or without a second verb", async () => {
    const r = rig({ configured: true });
    for (const path of [`/a:${name(257)}`, `/a:${name(257)}/y:b`]) {
      const body = await assertProblem(await r.call("GET", path), 400, "invalid-input");
      assert.equal(body.detail, NAME_DETAIL, path.slice(0, 6));
    }
    untouched(r);
  });

  it("the part after the verb is measured joined, not by its first segment", async () => {
    const r = rig({ configured: true });
    // 341 + 341 + 341 plus two slashes is 1025 bytes, though no segment is near the cap.
    await tooLong(await r.call("GET", `/a:v/${segs(341, 341, 341)}`));
    await tooLong(await r.call("GET", `/a:v/${segs(300, 300, 300, 300)}/y:b`));
    untouched(r);
    // The same shape at 1024 bytes joined is not the cap's 400 (an undeployed verb's property is 404).
    const ok = rig();
    assert.equal(
      (await ok.call("GET", `/a:v/${segs(341, 341, 340)}`, { as: "alice" })).status,
      404,
    );
  });

  it("a second verb inside an over-long part after the verb is 400, not 501", async () => {
    const r = rig({ configured: true });
    await tooLong(await r.call("GET", `/a:v/${"s".repeat(1100)}/y:b`));
    untouched(r);
  });
});

describe("a 3-byte character", () => {
  it("is measured at three bytes each: 1024 served, 1026 refused", async () => {
    const r = rig();
    const ok = `/${"€".repeat(341)}a`;
    assert.equal(bytes(ok), 1025);
    await seed(r.inner, ok, { policy: { read: ["public"] } });
    r.spy.calls.length = 0;
    assert.equal((await r.call("GET", enc(ok), { as: "alice" })).status, 200);
    assert.ok(r.spy.calls.length > 0);
    r.spy.calls.length = 0;
    // 342 code units, under the cap if units were counted
    await tooLong(await r.call("GET", enc(`/${"€".repeat(342)}`), { as: "alice" }));
    untouched(r);
  });
});

describe("object and verb at one path", () => {
  it("a path of 1024 bytes is both a verb pattern and an object, though the object key is 1025 bytes", async () => {
    // The object is created after the verb, so the deploy must not make its anchor (ADR 0027 implicit binding).
    const r = rig({ objectBinding: "implicit", noAnchors: true });
    await put(r, `${pat(1024)}:v`);
    assert.equal((await r.call("POST", `/${pat(1024)}:v`, { as: "alice", body: "x" })).status, 200);
    assert.equal(
      (await r.call("PUT", `/${pat(1024)}`, { as: "alice", body: { n: 1 } })).status,
      201,
    );
    const got = await r.call("GET", `/${pat(1024)}`, { as: "alice" });
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as { n: number }).n, 1);
    assert.equal(bytes(`/${pat(1024)}`), 1025);
  });
});

describe("deploys, verb properties and invocation", () => {
  const code = (p: string, n = "v") => `/${p}:${n}`;

  it("POST /act/modules: a 1024-byte pattern is created, 1025 is 400 with no store call", async () => {
    const r = rig();
    assert.equal((await deploy(r, `${pat(1024)}:v`, { as: "alice" })).status, 201);
    const bad = rig();
    await tooLong(await deploy(bad, `${pat(1025)}:v`, { as: "alice" }));
    untouched(bad);
  });

  it("PUT <verb>/code: the same boundary", async () => {
    const r = rig();
    await put(r, `${pat(1024)}:v`);
    assert.equal((await putCode(r, code(pat(1024)), { as: "alice" })).status, 200);
    const bad = rig();
    await tooLong(await putCode(bad, code(pat(1025)), { as: "alice" }));
    untouched(bad);
  });

  it("PUT <verb>/policy (a verb-property write): the same boundary", async () => {
    const r = rig();
    await put(r, `${pat(1024)}:v`);
    const ok = await putPolicy(r, code(pat(1024)), { read: ["owner"] });
    assert.equal(ok.status, 200);
    const bad = rig();
    await tooLong(await putPolicy(bad, code(pat(1025)), { read: ["owner"] }));
    untouched(bad);
  });

  it("an invocation: 1024 runs the verb, 1025 is 400 with no store call", async () => {
    const r = rig();
    await put(r, `${pat(1024)}:v`);
    const ok = await r.call("POST", code(pat(1024)), { as: "alice", body: "x" });
    assert.equal(ok.status, 200);
    assert.equal(r.stub.calls.length, 1);
    const bad = rig();
    await tooLong(await bad.call("POST", code(pat(1025)), { as: "alice", body: "x" }));
    untouched(bad);
    assert.equal(bad.stub.calls.length, 0);
  });

  it("a multi-byte pattern is measured in bytes", async () => {
    const wideP = (n: number) => wide(n).slice(1);
    const r = rig();
    await put(r, `${wideP(1024)}:v`);
    const bad = rig();
    assert.ok(wideP(1025).length < 1024);
    await tooLong(await deploy(bad, `${wideP(1025)}:v`, { as: "alice" }));
    untouched(bad);
  });

  it("an anonymous caller on an authenticated core gets the 400, not 401", async () => {
    const r = rig({ configured: true });
    await tooLong(await r.call("POST", code(pat(1025)), { body: "x" }));
    await tooLong(await r.call("PUT", `${code(pat(1025))}/code`, { body: "x" }));
    untouched(r);
  });

  it("a verb name of 256 bytes is accepted, 257 is the same 400 with no store call", async () => {
    const r = rig();
    assert.equal((await deploy(r, `a:${name(256)}`, { as: "alice" })).status, 201);
    const bad = rig();
    await assertProblem(await deploy(bad, `a:${name(257)}`, { as: "alice" }), 400, "invalid-input");
    await assertProblem(
      await bad.call("POST", `/a:${name(257)}`, { as: "alice", body: "x" }),
      400,
      "invalid-input",
    );
    untouched(bad);
  });
});

describe("core.invoke", () => {
  it("an over-long route is { ok: false, status: 400, code: invalid-input }", async () => {
    const r = rig();
    for (const route of [`${pat(1025)}:v`, `/${pat(1025)}:v`, `a:${name(257)}`]) {
      const out = await r.core.invoke(route, new Uint8Array(), { principal: who("alice") });
      assert.deepEqual(
        [out.ok, !out.ok && out.status, !out.ok && out.code],
        [false, 400, "invalid-input"],
        route.slice(0, 20),
      );
    }
    untouched(r);
    assert.equal(r.stub.calls.length, 0);
  });

  it("a route at the cap runs", async () => {
    const r = rig();
    await put(r, `${pat(1024)}:v`);
    for (const route of [`${pat(1024)}:v`, `/${pat(1024)}:v`]) {
      const out = await r.core.invoke(route, new Uint8Array(), { principal: who("alice") });
      assert.equal(out.ok, true, route.slice(0, 8));
    }
  });
});

describe("the object import", () => {
  // The import joins the path to `/`, so its cap is on that key: `at` of 1024 bytes is a 1025-byte key, the longest the core sends.
  const PUB = { read: ["public"], write: ["public"] };

  it("getAt and shapeAt of an over-long path answer as a refused path, with no store call", async () => {
    const r = objectRig();
    await seed(r.inner, key(1024), { policy: PUB, members: { n: 1 } });
    const at = (n: number) => "a".repeat(n);
    r.use(async (o) => [
      await o.getAt?.(at(1024), "n"),
      await o.getAt?.(at(1025), "n"),
      await o.shapeAt?.(at(1024)),
      await o.shapeAt?.(at(1025)),
    ]);
    await put(r, "k:go");
    r.spy.calls.length = 0;
    const out = (await run(r, "k:go")).out as unknown[];
    assert.deepEqual(out[0], { tag: "json", val: "1" }, "a 1024-byte key is read");
    assert.equal(out[1], "<none>", "1025 bytes reads as an absent value");
    assert.deepEqual(out[2], { properties: ["n"], children: [], verbs: [] });
    assert.deepEqual(
      out[3],
      { properties: [], children: [], verbs: [] },
      "1025 bytes is the empty shape",
    );
    assert.ok(r.spy.calls.length > 0, "the spy sees the in-cap calls");
    // The over-long calls alone reach no store.
    r.spy.calls.length = 0;
    r.use(async (o) => [await o.getAt?.(at(1025), "n"), await o.shapeAt?.(at(1025))]);
    await run(r, "k:go");
    assert.deepEqual(r.spy.calls, []);
  });

  it("setAt, setAtIf and removeAt of an over-long path are forbidden, as a malformed path is", async () => {
    const r = objectRig();
    const at = "a".repeat(1025);
    r.use(async (o) => [
      await refusal(() => o.setAt?.(at, "v", { tag: "text", val: "x" })),
      await refusal(() => o.setAtIf?.(at, "v", { tag: "text", val: "x" }, undefined)),
      await refusal(() => o.removeAt?.(at, "v")),
      await refusal(() => o.setAt?.("a//b", "v", { tag: "text", val: "x" })),
    ]);
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const out = (await run(r, "z:v")).out as { code: string }[];
    assert.deepEqual(
      out.map((x) => x.code),
      ["forbidden", "forbidden", "forbidden", "forbidden"],
    );
    assert.deepEqual(r.spy.calls, []);
  });
});

describe("the import's child filter", () => {
  it("does not list a child whose own path is over the cap, and never reads it", async () => {
    const seen: string[] = [];
    const watch = (inner: ObjectStore): ObjectStore => ({
      ...inner,
      getAccess: (k: string) => {
        seen.push(k);
        return (inner.getAccess as NonNullable<ObjectStore["getAccess"]>)(k);
      },
      getObject: (k: string) => {
        seen.push(k);
        return inner.getObject(k);
      },
    });
    const r = objectRig({ objects: watch });
    const parent = `/${"a".repeat(1000)}`;
    const child = `${parent}/${"b".repeat(100)}`;
    assert.equal(bytes(child), 1102);
    await seed(r.inner, parent, { policy: { read: ["public"] } });
    await seed(r.inner, child, { policy: { read: ["public"] } });
    r.use(async (o) => o.shapeAt?.(parent.slice(1)));
    await put(r, "k:go");
    seen.length = 0;
    const out = (await run(r, "k:go")).out as { children: string[] };
    assert.ok(seen.includes(parent), "the wrapper fired for the parent");
    assert.deepEqual(out.children, [], "the child is not addressable, so it is not listed");
    assert.ok(!seen.includes(child), "no store read of the 1102-byte key");
  });
});

describe("maxPathBytes", () => {
  it("2048 moves the boundary and the detail names it", async () => {
    const r = rig({ maxPathBytes: 2048 });
    assert.equal((await r.call("PUT", key(2048), { as: "alice", body: { n: 1 } })).status, 201);
    r.spy.calls.length = 0;
    await tooLong(await r.call("GET", key(2049), { as: "alice" }), 2048);
    await tooLong(await deploy(r, `${pat(2049)}:v`, { as: "alice" }), 2048);
    untouched(r);
  });

  it("a smaller cap lowers it", async () => {
    const r = rig({ maxPathBytes: 16 });
    await tooLong(await r.call("GET", key(17), { as: "alice" }), 16);
    untouched(r);
    assert.equal((await r.call("GET", key(16), { as: "alice" })).status, 404);
  });

  it("the verb name cap is fixed at 256 whatever the path cap", async () => {
    const r = rig({ maxPathBytes: 2048 });
    assert.equal((await deploy(r, `a:${name(256)}`, { as: "alice" })).status, 201);
    await assertProblem(await deploy(r, `a:${name(257)}`, { as: "alice" }), 400, "invalid-input");
  });

  for (const bad of [0, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, "1024", null]) {
    it(`${String(bad)} throws a TypeError`, () => {
      assert.throws(
        () => makeCore({ maxPathBytes: bad } as Partial<CoreOptions>),
        (e: unknown) =>
          e instanceof TypeError &&
          e.message === "createCore: maxPathBytes must be a positive integer",
      );
    });
  }
});
