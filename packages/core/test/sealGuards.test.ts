// Guards of the seal action that the request table does not reach: a failing store or body, a write that moves the
// object between two reads, the headers of a refused read, and a mount over a path the data plane never serves.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { isPrivate, rig, seed } from "./dataPlane.helpers.ts";
import { clock, MS, settle, streamRequest, trickleBody, until } from "./deadline.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { rewrite } from "./object.helpers.ts";
import {
  backendOf,
  captureLogs,
  type MRig,
  members,
  mounted,
  OWNER_ONLY,
  REF,
  SEAL,
  sealed,
  VALUE,
} from "./secrets.helpers.ts";

const SHAPE = "the body must be one JSON object with no member name repeated";
const TARGET = `${BASE}/act${REF}:seal`;
const HEADERS = { "content-type": "application/json", "x-as": "alice" };

// Runs `f` inside the first read of the reference's members after arm(): the read `ifVersion` is compared with.
function onMembersRead(f: (inner: ObjectStore) => Promise<void>) {
  let armed = false;
  let fired = false;
  const r = mounted({
    objects: (i): ObjectStore => ({
      ...i,
      getObject: async (p, o) => {
        if (armed && p === REF) {
          armed = false;
          fired = true;
          await f(i);
        }
        return i.getObject(p, o);
      },
    }),
  });
  return {
    r,
    arm: () => {
      armed = true;
      r.b.ops.length = 0;
      r.writes.length = 0;
    },
    fired: () => fired,
  };
}

describe("the ifVersion comparison", () => {
  it("a store failure is 503: nothing is forwarded or written", async () => {
    const { r, arm, fired } = onMembersRead(() => Promise.reject(new Error("store down")));
    const v = await sealed(r);
    arm();
    // "0" is what a failed read would be mistaken for.
    const res = await SEAL(r, "alice", { value: "new", ifVersion: "0" });
    await assertProblem(res, 503, "unavailable");
    assert.ok(fired(), "the read failed");
    assert.deepEqual(r.b.ops, []);
    assert.deepEqual(r.writes, []);
    assert.deepEqual(await members(r), { version: v });
  });

  it("a $policy write between the two reads is retried, never a false 412", async () => {
    const read = { ...OWNER_ONLY, read: ["owner", "sub:bob"] };
    const { r, arm, fired } = onMembersRead((i) => rewrite(i, REF, { policy: read }));
    const v = await sealed(r);
    arm();
    const next = await sealed(r, "alice", "rotated", REF, { ifVersion: v });
    assert.ok(fired(), "the policy moved between the reads");
    assert.notEqual(next, v);
    assert.deepEqual((await r.inner.getObject(REF))?.policy, read, "the other write stands");
    assert.equal(r.b.ops.filter((o) => o.op === "put").length, 1);
  });
});

describe("a body that does not arrive", () => {
  async function stalled(t: TestContext, method: string, url: string) {
    const c = clock(t);
    const r = mounted({ requestTimeoutMs: MS });
    const body = trickleBody();
    const res = r.core.fetch(streamRequest(method, url, body.body, HEADERS), {}, url);
    await until(() => body.waiting, "the body read");
    await c.advance(MS);
    const out = await settle(res);
    assert.ok(out instanceof Response, "answered at the deadline");
    assert.deepEqual(r.b.ops, []);
    return { status: out.status, body: await out.json() };
  }

  describe("stalls past the read limit", () => {
    let put: unknown;
    it("control: a PUT is 408 timeout", async (t) => {
      const got = await stalled(t, "PUT", `${BASE}/act${REF}`);
      assert.equal(got.status, 408);
      put = got;
    });
    it("seal gives the same answer", async (t) => {
      assert.ok(put, "the control ran");
      const { status, body } = await stalled(t, "POST", TARGET);
      // A verb route's problems name the verb; the rest is the PUT's.
      const { restact_verb, ...rest } = body as Record<string, unknown>;
      assert.equal(restact_verb, ":seal");
      assert.deepEqual({ status, body: rest }, put);
    });
  });

  it("one that fails part-way is 400, and the failure's text is nowhere", async (t) => {
    const logs = captureLogs(t);
    const r = mounted();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (pulls++ === 0) c.enqueue(new TextEncoder().encode('{"value":"'));
          else c.error(new Error(`stream broke near ${VALUE}`));
        },
      },
      { highWaterMark: 0 },
    );
    const res = await r.core.fetch(streamRequest("POST", TARGET, body, HEADERS), {}, TARGET);
    const problem = await assertProblem(res, 400, "invalid-input");
    assert.equal(problem.detail, SHAPE);
    assert.equal(pulls, 2, "the stream failed");
    const shown = JSON.stringify([problem, [...res.headers], logs]);
    assert.ok(!shown.includes(VALUE) && !shown.includes("stream broke"), shown);
    assert.deepEqual(r.b.ops, []);
    assert.equal(await r.inner.getObject(REF), undefined);
  });
});

describe("GET and HEAD of seal are private and vary on the caller", () => {
  for (const method of ["GET", "HEAD"]) {
    for (const [path, status] of [
      [REF, 405],
      ["/pets/fido", 404],
    ] as const) {
      for (const as of ["alice", null]) {
        it(`${method} ${path}:seal as ${as ?? "anonymous"}: ${status}`, async () => {
          const r = mounted();
          // Another verb name's answer to a GET gives the vary the core uses.
          const other = await r.call("GET", "/pets/fido:nothing", { as: "alice" });
          const vary = other.headers.get("vary");
          assert.ok(vary && isPrivate(other), "control: that answer is private and varies");
          const res = await r.call(method, `${path}:seal`, { as });
          assert.equal(res.status, status);
          assert.ok(isPrivate(res), res.headers.get("cache-control") ?? "no cache-control");
          assert.equal(res.headers.get("vary"), vary);
        });
      }
    }
  }
});

// Paths at the edges of the object grammar. A seal admits exactly the members a PUT admits.
describe("seal reaches what a PUT reaches", () => {
  const a = (n: number) => "a".repeat(n);
  // [name, path as sent, mounts, maxPathBytes]
  type Edge = [string, string, string[]?, number?];
  const request = ([, path, mounts = ["vault/{id}"], maxPathBytes]: Edge) => {
    const b = backendOf();
    const r = rig({
      secrets: { mounts, backend: b },
      ...(maxPathBytes === undefined ? {} : { maxPathBytes }),
    });
    const put = () => r.call("PUT", path, { as: "alice", body: { label: "db" } });
    const seal = () => r.call("POST", `${path}:seal`, { as: "alice", body: { value: VALUE } });
    return { r, b, put, seal };
  };

  const served: Edge[] = [
    ["a segment with percent-encoded braces", "/vault/a%7Bb%7D"],
    ["a segment with one percent-encoded brace", "/vault/a%7Bb"],
    ["the literal {id} as a segment", "/vault/%7Bid%7D"],
    ["a non-ASCII segment under a wildcard", "/vault/%C3%A9t%C3%A9"],
    ["a non-ASCII literal in the mount", "/v%C3%A9ault/db", ["v\u{e9}ault/{id}"]],
    ["a percent-encoded space", "/vault/a%20b"],
    ["a percent-encoded percent sign", "/vault/a%25b"],
    ["a path at maxPathBytes", `/vault/${a(58)}`, undefined, 64],
    ["a path where :seal ends at maxPathBytes", `/vault/${a(53)}`, undefined, 64],
    ["a path where :seal passes maxPathBytes by one", `/vault/${a(54)}`, undefined, 64],
    ["a non-ASCII path at maxPathBytes", `/vault/${"%C3%A9".repeat(29)}`, undefined, 64],
    ["a path at the default cap", `/vault/${a(1018)}`],
  ];
  for (const edge of served) {
    it(`${edge[0]}: both write the same object`, async () => {
      const { r, b, put, seal } = request(edge);
      assert.equal((await put()).status, 201);
      const res = await seal();
      assert.equal(res.status, 200, await res.clone().text());
      const path = b.ops[0]?.path as string;
      const { version } = (await res.json()) as { version: string };
      assert.deepEqual((await r.inner.getObject(path))?.members, { label: "db", version });
    });
  }

  const refused: [...Edge, number][] = [
    ["an encoded colon", "/vault/a%3Ab", undefined, undefined, 404],
    ["an encoded NUL", "/vault/a%00b", undefined, undefined, 400],
    ["a segment starting with @", "/vault/%40a", undefined, undefined, 400],
    ["an encoded dot segment", "/vault/%2E%2E", undefined, undefined, 400],
    ["surrogate bytes", "/vault/%ED%A0%80", undefined, undefined, 400],
    ["a bad escape", "/vault/a%zz", undefined, undefined, 400],
    ["a path over maxPathBytes", `/vault/${a(59)}`, undefined, 64, 400],
    ["a non-ASCII path over maxPathBytes", `/vault/${"%C3%A9".repeat(29)}a`, undefined, 64, 400],
    ["a path over the default cap", `/vault/${a(1019)}`, undefined, undefined, 400],
  ];
  for (const [name, path, mounts, maxPathBytes, status] of refused) {
    it(`${name}: both are ${status}`, async () => {
      const { b, put, seal } = request([name, path, mounts, maxPathBytes]);
      assert.equal((await put()).status, status);
      assert.equal((await seal()).status, status);
      assert.deepEqual(b.ops, []);
    });
  }
});

// The data plane never serves /modules, so a value sealed there could not be read, shared or deleted.
describe("a one-segment mount", () => {
  const oneSegment = () => mounted({ mounts: ["{id}"] });

  async function nothing(r: MRig) {
    assert.deepEqual(r.b.ops, []);
    assert.deepEqual(r.writes, []);
    assert.equal(await r.inner.getObject("/modules"), undefined);
  }

  it("has no seal at /modules", async () => {
    const r = oneSegment();
    await seed(r.inner, "/seeded", {});
    await assertProblem(await SEAL(r, "alice", { value: VALUE }, "/modules"), 404, "not-found");
    await nothing(r);
  });

  it("control: it seals another name", async () => {
    const r = oneSegment();
    await sealed(r, "alice", VALUE, "/other");
    assert.equal(r.b.ops.filter((o) => o.op === "put").length, 1);
  });
});
