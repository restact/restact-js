// Restact-Write-Scope on an object's own PUT and DELETE (P l.1805-1811, l.1825-1830): the scope decides before the
// body is read or the store is touched, with the same 403 whether or not the object exists. Inside the scope a request
// is served as if unscoped, and the scope is echoed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PATH, rig, seed } from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { readOnly } from "./object.helpers.ts";
import { mounted, PUT as putSecret, REF, VALUE } from "./secrets.helpers.ts";
import {
  assertScopeRefused,
  HDR,
  SCOPE403,
  STATE_CALLS,
  scopeOf,
  watching,
} from "./writeScope.helpers.ts";

const OUT = scopeOf("other/x");
const IN = scopeOf("pets/fido");
const OPEN = { read: ["public"], write: ["public"], delete: ["public"] };

type R = ReturnType<typeof rig>;
const send = (
  r: R,
  method: string,
  scope: string | null,
  as: string | null = "alice",
  body?: unknown,
  path = PATH,
) =>
  r.call(method, path, {
    ...(as === null ? {} : { as }),
    ...(body === undefined ? {} : { body }),
    headers: scope === null ? {} : { [HDR]: scope },
  });
const stored = async (r: R, path = PATH) => (await r.inner.getObject(path))?.members;

describe("PUT outside the scope (P l.1805, l.1825-1830)", () => {
  it("is 403 forbidden with the fixed detail and the echo, at a free path and over an existing object", async () => {
    for (const exists of [false, true]) {
      const r = rig();
      if (exists) await seed(r.inner, PATH, { owner: "alice", members: { n: 1 } });
      await assertScopeRefused(await send(r, "PUT", OUT, "alice", { n: 2 }), OUT);
      assert.deepEqual(await stored(r), exists ? { n: 1 } : undefined, `exists=${exists}`);
    }
  });

  it("is refused before any stored state is read or written", async () => {
    const w = watching();
    const r = rig({ objects: w.wrap });
    await seed(r.inner, PATH, { owner: "alice", members: { n: 1 } });
    w.log.length = 0;
    await assertScopeRefused(await send(r, "PUT", OUT, "alice", { n: 2 }), OUT);
    assert.deepEqual(
      w.log.filter((c) => STATE_CALLS.test(c)),
      [],
    );
  });

  it("never reads the request body", async () => {
    const r = rig();
    let pulled = false;
    // highWaterMark 0: the stream is pulled only when something reads it.
    const body = new ReadableStream(
      {
        pull() {
          pulled = true;
          throw new Error("the body was read");
        },
      },
      { highWaterMark: 0 },
    );
    const target = `${BASE}/act${PATH}`;
    const req = new Request(`http://localhost${target}`, {
      method: "PUT",
      headers: { "x-as": "alice", "content-type": "application/json", [HDR]: OUT },
      body,
      duplex: "half",
    } as RequestInit);
    await assertScopeRefused(await r.core.fetch(req, {}, target), OUT);
    assert.equal(pulled, false);
  });

  it("answers the same for an object the caller cannot read and for a path never stored", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      owner: "alice",
      policy: { read: ["owner"], write: ["owner"] },
      members: { n: 1 },
    });
    const seen = await send(r, "PUT", OUT, "bob", { n: 2 });
    const free = await send(r, "PUT", OUT, "bob", { n: 2 }, "/pets/rex");
    assert.equal(seen.status, 403);
    assert.equal(free.status, 403);
    assert.deepEqual(await seen.json(), await free.json());
    assert.deepEqual(await stored(r), { n: 1 });
  });

  it("a secrets-mount PUT is refused before the backend's put", async () => {
    const r = mounted();
    await assertScopeRefused(
      await putSecret(r, "alice", { value: VALUE }, REF, { [HDR]: OUT }),
      OUT,
    );
    assert.deepEqual(
      r.b.ops.filter((o) => o.op === "put"),
      [],
    );
    assert.equal(await r.inner.getObject(REF), undefined);
  });

  it("a PUT naming a shared name gets the scope's refusal, not the shared-name refusal", async () => {
    const r = rig({ dataProperties: [{ pattern: "pets", name: "count", scope: "shared" }] });
    await assertScopeRefused(await send(r, "PUT", OUT, "alice", { count: 1 }), OUT);
  });
});

describe("PUT inside the scope behaves as with no field (P l.1830-1833)", () => {
  it("creates, replaces and writes a policy alone as unscoped, and echoes the scope", async () => {
    const bodies: unknown[] = [
      { n: 1 },
      { n: 2 },
      { $policy: { read: ["public"], write: ["owner"] } },
    ];
    const plain = rig();
    const scoped = rig();
    for (const body of bodies) {
      const a = await send(plain, "PUT", null, "alice", body);
      const b = await send(scoped, "PUT", IN, "alice", body);
      assert.equal(b.status, a.status, JSON.stringify(body));
      assert.equal(b.headers.get(HDR), IN);
    }
    assert.deepEqual(await stored(scoped), await stored(plain));
    assert.deepEqual(await stored(scoped), { n: 2 });
  });

  it("a shared name keeps today's refusal, with the scope still echoed", async () => {
    const r = rig({ dataProperties: [{ pattern: "pets", name: "count", scope: "shared" }] });
    const res = await send(r, "PUT", IN, "alice", { count: 1 });
    const body = await assertProblem(res, 403, "forbidden");
    assert.notEqual(body.detail, SCOPE403);
    assert.equal(res.headers.get(HDR), IN);
  });

  it("the member must hold the path: pets/fido2 is outside pets/fido", async () => {
    const r = rig();
    await assertScopeRefused(await send(r, "PUT", IN, "alice", { n: 1 }, "/pets/fido2"), IN);
  });
});

describe("a percent-encoded path and the token none (ADR 0035 sections 1 and 4)", () => {
  // A member names the object <base>/act/<member> names, so it is decoded once and so is the request path.
  const ENC = "/a%20b";

  it('PUT /act/a%20b is admitted under the member "a%20b"', async () => {
    const r = rig();
    const res = await send(r, "PUT", scopeOf("a%20b"), "alice", { n: 1 }, ENC);
    assert.ok(res.status === 200 || res.status === 201, `status ${res.status}`);
    assert.equal(res.headers.get(HDR), scopeOf("a%20b"));
    assert.deepEqual((await r.inner.getObject("/a b"))?.members, { n: 1 });
  });

  it('PUT /act/a%20b is refused under the member "a%2520b", which names a literal "a%20b"', async () => {
    const r = rig();
    const scope = scopeOf("a%2520b");
    await assertScopeRefused(await send(r, "PUT", scope, "alice", { n: 1 }, ENC), scope);
    assert.equal(await r.inner.getObject("/a b"), undefined);
  });

  it("PUT and DELETE under none get the scope's 403 and change nothing", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: OPEN, members: { n: 1 } });
    await assertScopeRefused(await send(r, "PUT", "none", "alice", { n: 2 }), "none");
    await assertScopeRefused(await send(r, "DELETE", "none"), "none");
    assert.deepEqual(await stored(r), { n: 1 });
  });
});

describe("DELETE (P l.1805, l.1825-1830)", () => {
  it("outside the scope is 403 and the object stays", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: { n: 1 } });
    await assertScopeRefused(await send(r, "DELETE", OUT), OUT);
    assert.deepEqual(await stored(r), { n: 1 });
  });

  it("outside the scope on an absent path is 403, not 404", async () => {
    const r = rig();
    await assertScopeRefused(await send(r, "DELETE", OUT), OUT);
  });

  it("outside the scope reads no stored state", async () => {
    const w = watching();
    const r = rig({ objects: w.wrap });
    await seed(r.inner, PATH, { owner: "alice", members: { n: 1 } });
    w.log.length = 0;
    await assertScopeRefused(await send(r, "DELETE", OUT), OUT);
    assert.deepEqual(
      w.log.filter((c) => STATE_CALLS.test(c)),
      [],
    );
  });

  it("inside the scope removes the object, and an absent path is still 404", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: { n: 1 } });
    const gone = await send(r, "DELETE", IN);
    assert.equal(gone.status, 204);
    assert.equal(gone.headers.get(HDR), IN);
    assert.equal(await stored(r), undefined);
    assert.equal((await send(r, "DELETE", IN)).status, 404);
  });

  it("under strict binding, an outside DELETE is refused before the verbs anchored at the object are listed", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: OPEN, members: { n: 1 } });
    await put(r, "pets/fido:mine");
    (r.verbs as unknown as { calls: string[] }).calls.length = 0;
    await assertScopeRefused(await send(r, "DELETE", OUT), OUT);
    assert.equal((r.verbs as unknown as { calls: string[] }).calls.includes("anchored"), false);
    assert.deepEqual(await stored(r), { n: 1 });
    const verbs = await r.innerVerbs.list(undefined, undefined);
    assert.ok(JSON.stringify(verbs).includes("mine"), "the anchored verb is still deployed");
  });
});

describe("the other rules stay as they are (ADR 0035 section 4)", () => {
  it("the anonymous principal on an authenticated host is 401, outside the scope too (pin)", async () => {
    const r = rig();
    for (const method of ["PUT", "DELETE"]) {
      await assertProblem(
        await send(r, method, OUT, null, method === "PUT" ? { n: 1 } : undefined),
        401,
        "unauthorized",
      );
    }
  });

  it("PATCH and POST are 405 and carry the scope; a read-only store's PUT is 405 too", async () => {
    const r = rig();
    for (const method of ["PATCH", "POST"]) {
      const res = await send(r, method, OUT, "alice", { n: 1 });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get(HDR), OUT, method);
    }
    const ro = rig({ objects: readOnly });
    const res = await send(ro, "PUT", OUT, "alice", { n: 1 });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get(HDR), OUT);
  });
});
