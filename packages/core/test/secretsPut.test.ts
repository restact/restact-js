// ADR 0030 sections 4 and 5: what a PUT at a mount path refuses and keeps, and what the seal verb writes through the
// same steps, with the backend and the store both observed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { PATH, seed } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, MS, until } from "./deadline.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { losing } from "./object.helpers.ts";
import {
  assertClean,
  captureLogs,
  LEAK,
  type MRig,
  members,
  mounted,
  OWNER_ONLY,
  PUT,
  PUT_VALUE_DETAIL,
  REF,
  SEAL,
  sealed,
  send,
  VALUE,
  VERSION,
} from "./secrets.helpers.ts";

const puts = (r: MRig) => r.b.ops.filter((o) => o.op === "put");
const dels = (r: MRig) => r.b.ops.filter((o) => o.op === "delete");
const stored = (r: MRig, path = REF) => r.inner.getObject(path);
const versionOf = async (r: MRig) => (await members(r))?.version as string;
// An object at the mount path that the owner created with a value, then cleared from the recorders.
async function withValue(r: MRig, value = VALUE) {
  const v = await sealed(r, "alice", value);
  r.b.ops.length = 0;
  r.writes.length = 0;
  r.order.length = 0;
  r.spy.calls.length = 0;
  return v;
}

describe("a PUT naming value at a mount path is refused and names seal", () => {
  const cases: [string, unknown][] = [
    ["a string", { value: VALUE }],
    ["null", { value: null }],
    ["a number", { value: 5 }],
    ["a boolean", { value: true }],
    ["an array", { value: ["a"] }],
    ["an object", { value: { k: 1 } }],
    ["beside another member", { value: VALUE, label: "db" }],
    ["beside a null member", { value: VALUE, a: null }],
    ["beside version", { value: VALUE, version: "mine" }],
    ["beside a null $policy", { value: VALUE, $policy: null }],
    ["beside a $policy", { value: VALUE, $policy: OWNER_ONLY }],
    ["beside a $policy the birth rule refuses", { value: VALUE, $policy: { read: ["public"] } }],
  ];
  for (const [name, body] of cases) {
    for (const existing of [false, true]) {
      it(`value as ${name}: 400 at a ${existing ? "present" : "free"} path, with no store or backend call`, async () => {
        const r = mounted();
        if (existing) await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
        r.spy.calls.length = 0;
        const p = await assertProblem(await PUT(r, "alice", body), 400, "invalid-input");
        assert.equal(p.detail, PUT_VALUE_DETAIL);
        assert.deepEqual(r.spy.calls, [], "no store call");
        assert.deepEqual(r.b.ops, [], "no backend call");
        assert.deepEqual((await stored(r))?.members, existing ? { label: "keep" } : undefined);
      });
    }
  }
});

describe("refusals that depend on nothing stored (section 4 step 1)", () => {
  const cases: [string, unknown, number][] = [
    ["a client version", { version: "mine" }, 400],
    ["a null version", { version: null }, 400],
    ["a null $policy alone (put-null-removes would remove it)", { $policy: null }, 422],
  ];
  for (const [name, body, status] of cases) {
    for (const existing of [false, true]) {
      it(`${name}: ${status} invalid-input at a ${existing ? "present" : "free"} path, with no store or backend call`, async () => {
        const r = mounted();
        if (existing) await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
        r.spy.calls.length = 0;
        await assertProblem(await PUT(r, "alice", body), status, "invalid-input");
        assert.deepEqual(r.spy.calls, [], "no store call");
        assert.deepEqual(r.b.ops, [], "no backend call");
        assert.deepEqual((await stored(r))?.members, existing ? { label: "keep" } : undefined);
      });
    }
  }

  it("a non-JSON body is 415 invalid-input and the value in it is not echoed", async () => {
    const r = mounted();
    const res = await PUT(r, "alice", VALUE, REF, { "content-type": "text/plain" });
    const body = await assertProblem(res, 415, "invalid-input");
    assert.ok(!JSON.stringify(body).includes(VALUE));
    assert.deepEqual(r.b.ops, []);
    assert.equal(await stored(r), undefined);
  });

  it("outside a mount the same bodies are ordinary writes", async () => {
    const r = mounted();
    assert.equal((await PUT(r, "alice", { value: null }, PATH)).status, 201);
    assert.ok((await PUT(r, "alice", { version: "mine", value: "x" }, PATH)).status < 300);
    assert.deepEqual((await stored(r, PATH))?.members, { version: "mine", value: "x" });
    assert.ok((await PUT(r, "alice", { $policy: null }, PATH)).status < 300);
    assert.deepEqual(r.b.ops, []);
  });
});

describe("a seal writes (section 4)", () => {
  it("creates the metadata, keeps the value out of the store and the answer, and mints a version", async () => {
    const r = mounted();
    const res = await SEAL(r, "alice", { value: VALUE });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("etag"), null, "seal answers with no entity tag");
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ["version"]);
    assert.match(String(body.version), VERSION);
    const s = await stored(r);
    assert.deepEqual(s?.members, { version: body.version });
    assert.equal(s?.owner, "alice");
    assert.equal(puts(r).length, 1);
    assert.deepEqual(
      { path: puts(r)[0]?.path, version: puts(r)[0]?.version, value: puts(r)[0]?.value },
      { path: REF, version: body.version, value: VALUE },
    );
  });

  it("hands the backend the request's AbortSignal", async () => {
    const r = mounted();
    await sealed(r);
    assert.ok(puts(r)[0]?.signal instanceof AbortSignal);
  });

  it("keeps the other members the object already has", async () => {
    const r = mounted();
    assert.equal((await PUT(r, "alice", { label: "db" })).status, 201);
    const v = await sealed(r);
    assert.deepEqual((await stored(r))?.members, { label: "db", version: v });
  });

  it("a rotation mints a new version, moves the tag and deletes the old ref after the metadata lands", async () => {
    const r = mounted();
    const first = await withValue(r);
    const tag = (await send(r, "GET", REF, "alice")).headers.get("etag");
    const next = await sealed(r, "alice", `${VALUE}-2`);
    assert.notEqual(next, first);
    assert.equal(await versionOf(r), next);
    assert.notEqual(
      (await send(r, "GET", REF, "alice")).headers.get("etag"),
      tag,
      "a rotation shows in the tag",
    );
    assert.deepEqual(
      dels(r).map((o) => o.version),
      [first],
    );
    assert.deepEqual([...r.b.kept.keys()], [r.b.key({ path: REF, version: next })]);
  });

  it("a delete of the old version that fails does not change the answer", async () => {
    const r = mounted();
    const first = await withValue(r);
    r.b.opts.failDelete = true;
    const next = await sealed(r, "alice", `${VALUE}-2`);
    assert.notEqual(next, first);
    assert.deepEqual(
      dels(r).map((o) => o.version),
      [first],
      "the delete was tried",
    );
  });

  it("a PUT without value writes the other members and leaves version and backend unchanged", async () => {
    const r = mounted();
    const v = await withValue(r);
    const res = await PUT(r, "alice", { label: "renamed" });
    assert.equal(res.status, 200);
    assert.deepEqual((await stored(r))?.members, { label: "renamed", version: v });
    assert.deepEqual(r.b.ops, []);
  });

  it("a value stored before the mount existed is dropped by the next PUT there", async () => {
    const r = mounted();
    await seed(r.inner, REF, {
      policy: OWNER_ONLY,
      members: { value: "legacy-planted-9", label: "a" },
    });
    assert.equal((await PUT(r, "alice", { label: "b" })).status, 200);
    assert.deepEqual((await stored(r))?.members, { label: "b" });
  });

  it("a value stored before the mount existed is dropped by a seal", async () => {
    const r = mounted();
    await seed(r.inner, REF, { policy: OWNER_ONLY, members: { value: "legacy-planted-9" } });
    const v = await sealed(r);
    assert.deepEqual((await stored(r))?.members, { version: v });
  });

  it("a stale member named version in the store is replaced, never trusted, by a seal", async () => {
    const r = mounted();
    await seed(r.inner, REF, { policy: OWNER_ONLY, members: { version: "planted" } });
    await sealed(r);
    assert.match(await versionOf(r), VERSION);
  });
});

describe("a backend or store that fails (section 4 steps 4 to 7)", () => {
  it("a backend that throws is 503 unavailable with nothing written, and its text is dropped", async (t) => {
    const logs = captureLogs(t);
    const r = mounted({ backend: { failPut: true } });
    const res = await SEAL(r, "alice", { value: VALUE });
    const body = await assertProblem(res, 503, "unavailable");
    assert.ok(!JSON.stringify(body).includes(LEAK));
    assert.equal(puts(r).length, 1, "the backend was asked");
    assert.deepEqual(r.writes, [], "no store write");
    assert.equal(await stored(r), undefined);
    assert.equal(r.b.kept.size, 0);
    await assertClean(r, logs);
  });

  it("a backend that throws leaves an existing object, its version and its old ref alone", async () => {
    const r = mounted();
    const v = await withValue(r);
    r.b.opts.failPut = true;
    await assertProblem(await SEAL(r, "alice", { value: `${VALUE}-2` }), 503, "unavailable");
    assert.equal(await versionOf(r), v);
    assert.deepEqual(r.writes, []);
    assert.deepEqual(dels(r), [], "the live value is not deleted");
  });

  it("a backend that hangs past the request deadline is 504 and writes nothing", async (t) => {
    const c = clock(t);
    const r = mounted({ backend: { holdPut: true }, requestTimeoutMs: MS });
    const p = SEAL(r, "alice", { value: VALUE });
    await until(() => puts(r).length === 1, "the backend put was called");
    await c.advance(MS);
    const body = await assertProblem(await answeredAfter(p), 504, "timeout");
    assert.equal(body.detail, DETAIL);
    assert.deepEqual(r.writes, []);
    assert.equal(await stored(r), undefined);
    assert.equal(puts(r)[0]?.signal?.aborted, true, "the signal it was given has aborted");
  });

  // A throw from the store is an unknown outcome, so the minted ref is kept.
  // Only a lost compare-and-set (a definite no-write) deletes it.
  it("a store write that throws before the row lands is 503, keeps the previous version and deletes nothing", async () => {
    let fail = false;
    const r = mounted({
      objects: (i): ObjectStore => ({
        ...i,
        putObject: (...a) => {
          if (fail) throw new Error(`db down ${LEAK}`);
          return i.putObject?.(...a) as never;
        },
      }),
    });
    const v1 = await withValue(r);
    fail = true;
    const body = await assertProblem(
      await SEAL(r, "alice", { value: `${VALUE}-2` }),
      503,
      "unavailable",
    );
    assert.ok(!JSON.stringify(body).includes(LEAK));
    assert.equal(puts(r).length, 1, "the new value was minted");
    assert.deepEqual(dels(r), [], "an unknown outcome deletes no ref");
    assert.equal(await versionOf(r), v1, "the row still names the previous version");
    assert.equal(await r.b.resolve({ path: REF, version: v1 }), VALUE);
  });

  it("a store write that commits and then throws is 503 and the stored version still resolves", async () => {
    let fail = false;
    const r = mounted({
      objects: (i): ObjectStore => ({
        ...i,
        putObject: async (...a) => {
          const x = await i.putObject?.(...a);
          if (fail) throw new Error(`socket closed ${LEAK}`);
          return x as never;
        },
      }),
    });
    await withValue(r);
    fail = true;
    const body = await assertProblem(
      await SEAL(r, "alice", { value: `${VALUE}-2` }),
      503,
      "unavailable",
    );
    assert.ok(!JSON.stringify(body).includes(LEAK));
    const named = await versionOf(r);
    assert.equal(
      await r.b.resolve({ path: REF, version: named }),
      `${VALUE}-2`,
      "the version the row names was not deleted",
    );
  });

  it("a store write that outlives the deadline is 504, deletes nothing and leaves both versions resolvable", async (t) => {
    let hold = false;
    let release: () => void = () => {};
    const r = mounted({
      requestTimeoutMs: MS,
      objects: (i): ObjectStore => ({
        ...i,
        putObject: (...a) => {
          if (!hold) return i.putObject?.(...a) as never;
          return new Promise((res) => {
            release = () => res(i.putObject?.(...a) as never);
          }) as never;
        },
      }),
    });
    const v1 = await withValue(r);
    const c = clock(t);
    hold = true;
    const p = SEAL(r, "alice", { value: `${VALUE}-2` });
    await until(() => puts(r).length === 1, "the backend put was called");
    await c.advance(MS);
    await assertProblem(await answeredAfter(p), 504, "timeout");
    const minted = puts(r)[0]?.version as string;
    hold = false;
    release();
    await new Promise((s) => setImmediate(s));
    assert.deepEqual(dels(r), [], "an unknown outcome deletes no ref");
    assert.equal(await versionOf(r), minted, "the late write names the minted version");
    assert.equal(await r.b.resolve({ path: REF, version: v1 }), VALUE);
    assert.equal(await r.b.resolve({ path: REF, version: minted }), `${VALUE}-2`);
  });

  it("a lost compare-and-set retries with a fresh version and deletes the loser's ref", async () => {
    const r = mounted({ objects: losing(1) });
    await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "x" } });
    const res = await SEAL(r, "alice", { value: VALUE });
    assert.equal(res.status, 200);
    const [a, b] = puts(r);
    assert.ok(a && b, "two backend puts");
    assert.notEqual(a.version, b.version, "each attempt mints its own version");
    assert.equal(await versionOf(r), b.version);
    assert.deepEqual(
      dels(r).map((o) => o.version),
      [a.version],
    );
    assert.deepEqual([...r.b.kept.keys()], [r.b.key({ path: REF, version: b.version })]);
  });
});

describe("the size cap on a seal (section 4)", () => {
  it("a cap equal to the stored size accepts and one byte less is 413 with no backend call", async () => {
    const big = mounted();
    await sealed(big, "alice", "v");
    const size = new TextEncoder().encode(JSON.stringify(await members(big))).length;
    const fits = mounted({ maxObjectBytes: size });
    await sealed(fits, "alice", "v");
    const over = mounted({ maxObjectBytes: size - 1 });
    await assertProblem(await SEAL(over, "alice", { value: "v" }), 413, "object-too-large");
    assert.deepEqual(over.b.ops, [], "no backend call");
    assert.deepEqual(over.writes, []);
    assert.equal(await stored(over), undefined);
  });
});

describe("owner-only birth (section 5)", () => {
  const creations: [string, (r: MRig) => Promise<Response>, number][] = [
    ["a seal", (r) => SEAL(r, "alice", { value: VALUE }), 200],
    ["a PUT with no value and no $policy", (r) => PUT(r, "alice", { label: "x" }), 201],
  ];
  for (const [name, create, status] of creations) {
    it(`${name} stamps owner-only in the same write`, async () => {
      const r = mounted();
      assert.equal((await create(r)).status, status);
      assert.deepEqual((await stored(r))?.policy, OWNER_ONLY);
      assert.equal(
        r.writes.length,
        1,
        "one store write, so there is no instant of wider readability",
      );
      assert.deepEqual(JSON.parse(r.writes[0] ?? "{}").policy, OWNER_ONLY);
    });

    it(`the object born by ${name} is not readable by another caller`, async () => {
      const r = mounted();
      assert.equal((await create(r)).status, status);
      assert.equal((await send(r, "GET", REF, "bob")).status, 404);
    });
  }

  it("an explicit owner-only $policy is accepted and stored as written", async () => {
    const r = mounted();
    assert.equal((await PUT(r, "alice", { label: "x", $policy: OWNER_ONLY })).status, 201);
    assert.deepEqual((await stored(r))?.policy, OWNER_ONLY);
  });

  it("a creating policy that names read alone stands: the lists it omits are the owner's", async () => {
    const r = mounted();
    const narrow = { read: ["owner"] };
    assert.equal((await PUT(r, "alice", { label: "x", $policy: narrow })).status, 201);
    assert.deepEqual((await stored(r))?.policy, narrow);
  });

  const broader: [string, unknown][] = [
    ["public read", { read: ["public"], write: ["owner"], delete: ["owner"] }],
    ["another principal's write", { read: ["owner"], write: ["sub:bob"], delete: ["owner"] }],
    ["public delete", { read: ["owner"], write: ["owner"], delete: ["public"] }],
  ];
  for (const [name, policy] of broader) {
    it(`a creating $policy with ${name} is 400 invalid-input, nothing stored`, async () => {
      const r = mounted();
      await assertProblem(
        await PUT(r, "alice", { label: "x", $policy: policy }),
        400,
        "invalid-input",
      );
      assert.equal(await stored(r), undefined);
      assert.deepEqual(r.b.ops, []);
    });
  }

  it("a seal by the owner onto an object with no policy of its own stamps owner-only in the same write", async () => {
    const r = mounted();
    await seed(r.inner, REF, { members: { label: "planted" }, policy: undefined }); // predates the mount
    r.writes.length = 0;
    await sealed(r);
    assert.deepEqual((await stored(r))?.policy, OWNER_ONLY);
    assert.equal(r.writes.length, 1);
  });

  it("a stored empty write list is the owner's alone, so the owner's seal is stored", async () => {
    const r = mounted();
    await seed(r.inner, REF, { policy: { read: ["owner"], write: [] } });
    await sealed(r);
    await assertProblem(await SEAL(r, "bob", { value: VALUE }), 404, "not-found");
  });

  it("a stored write list without the owner refuses the owner's seal before the backend", async () => {
    const r = mounted();
    await seed(r.inner, REF, { policy: { read: ["owner"], write: ["sub:bob"] } });
    const before = await stored(r);
    await assertProblem(await SEAL(r, "alice", { value: VALUE }), 403, "forbidden");
    assert.deepEqual(r.b.ops, []);
    assert.deepEqual(await stored(r), before);
  });

  it("the same write by another caller is refused and nothing reaches the backend", async () => {
    const r = mounted();
    await seed(r.inner, REF, { members: { label: "planted" } });
    const before = await stored(r);
    await assertProblem(await SEAL(r, "bob", { value: VALUE }), 403, "forbidden");
    assert.deepEqual(r.b.ops, []);
    assert.deepEqual(await stored(r), before);
  });

  it("a caller who may not write another's reference cannot substitute its value", async () => {
    const r = mounted();
    await withValue(r);
    const res = await SEAL(r, "bob", { value: "bob's own" });
    // bob may not read alice's owner-only reference. A seal succeeds at a free path, so bob gets 404, never 403.
    await assertProblem(res, 404, "not-found");
    assert.deepEqual(r.b.ops, []);
    assert.deepEqual(r.writes, []);
  });

  it("the owner widens the policy afterwards; a reader then sees metadata and never the value", async () => {
    const r = mounted();
    await withValue(r);
    const widen = { read: ["public"], write: ["owner"], delete: ["owner"] };
    assert.ok((await PUT(r, "alice", { $policy: widen })).status < 300);
    const got = (await (await send(r, "GET", REF, "bob")).json()) as Record<string, unknown>;
    assert.match(String(got.version), VERSION);
    assert.equal(got.value, undefined);
    assert.deepEqual(r.b.ops, [], "a policy write leaves the backend alone");
  });
});

describe("a seal goes through the object's write gate (section 4 step 2)", () => {
  // The owner may read and delete but not write: each policy refuses every rotation.
  const noWrite: [string, unknown][] = [
    ["another principal's write", { read: ["owner"], write: ["sub:rotator"], delete: ["owner"] }],
  ];
  for (const [name, freeze] of noWrite) {
    it(`the owner whose policy has ${name} is 403 and nothing changes`, async () => {
      const r = mounted();
      await withValue(r);
      assert.ok((await PUT(r, "alice", { $policy: freeze })).status < 300, "the policy lands");
      const v = await versionOf(r);
      const policy = (await stored(r))?.policy;
      r.b.ops.length = 0;
      r.writes.length = 0;
      await assertProblem(await SEAL(r, "alice", { value: "rotated" }), 403, "forbidden");
      assert.deepEqual(r.b.ops, [], "the refusal comes before any backend call");
      assert.deepEqual(r.writes, [], "nothing is written to the store");
      assert.equal(await versionOf(r), v);
      assert.deepEqual((await stored(r))?.policy, policy);
    });
  }
});

describe("a creating $policy without read is refused", () => {
  const bodies: [string, Record<string, unknown>][] = [
    ["read omitted", { write: ["owner"], delete: ["owner"] }],
    ["an empty object", {}],
  ];
  for (const [name, policy] of bodies) {
    it(`${name} is 400 invalid-input with nothing stored`, async () => {
      const r = mounted();
      await assertProblem(
        await PUT(r, "alice", { label: "x", $policy: policy }),
        400,
        "invalid-input",
      );
      assert.equal(await stored(r), undefined);
      assert.deepEqual(r.b.ops, []);
    });
  }
});
