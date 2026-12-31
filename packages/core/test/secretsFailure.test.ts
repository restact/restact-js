// ADR 0030 sections 4 and 6: the order of the backend and the record, what each failure leaves, and the version that ties
// a value to the record that names it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { assertProblem } from "./helpers.ts";
import { assertNoQuote } from "./leak.helpers.ts";
import {
  KEY,
  kept,
  LEAK,
  NAME,
  OWNER_ONLY,
  REF,
  record,
  type SRig,
  secret,
  secretRig,
  VALUE,
} from "./secrets.helpers.ts";
import { dep, GATED, KEY as HOOK_KEY, REF as HOOK_REF, putRef, whRig } from "./webhook.helpers.ts";

// A store whose next call of one operation on a secret's key fails, before or after it takes effect.
function failing() {
  type Op = "get" | "put" | "del";
  // `next` is the operation that fails next, once `op` has. With `hold` the failed call has not run yet, and `land` runs
  // it: a write that commits after its connection was lost.
  const at: { op?: Op; after?: boolean; next?: Op; hold?: boolean; land?: () => unknown } = {};
  const objects = (i: ObjectStore): ObjectStore => {
    const wrap = async (op: Op, path: string, f: () => unknown) => {
      if (at.op !== op || path !== KEY) return f();
      const late = at.after;
      delete at.op;
      if (at.next) at.op = at.next;
      delete at.next;
      if (late) await f();
      if (at.hold) at.land = f;
      delete at.hold;
      throw new Error(`${LEAK} store down`);
    };
    return {
      ...i,
      getAccess: (p, ...a) => wrap("get", p, () => (i.getAccess ?? i.getObject)(p, ...a)) as never,
      getObject: (p, ...a) => wrap("get", p, () => i.getObject(p, ...a)) as never,
      putObject: (p, n, v, ...a) => wrap("put", p, () => i.putObject?.(p, n, v, ...a)) as never,
      deleteObject: (p, v, ...a) => wrap("del", p, () => i.deleteObject?.(p, v, ...a)) as never,
    };
  };
  return { at, objects };
}
const down = async (res: Response) => {
  assert.ok(!(await res.clone().text()).includes(LEAK));
  await assertProblem(res, 503, "unavailable");
};
const values = (r: SRig) => [...r.b.kept.values()];

describe("a PUT with a value", () => {
  // Nothing shows that the failed create can no longer land, so its value stays.
  it("sends the backend the value first, and a create whose record write fails leaves it there, unused", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    f.at.op = "put";
    await down(await secret(r, "PUT", "alice", { value: VALUE }));
    assert.deepEqual(
      r.b.ops.map((o) => o.op),
      ["put"],
    );
    assert.equal(await record(r), undefined);
    assert.equal((await secret(r, "GET", "alice")).status, 404);
  });

  it("a create that lands after its error names a value the backend holds", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    Object.assign(f.at, { op: "put", hold: true });
    await down(await secret(r, "PUT", "alice", { value: VALUE }));
    assert.equal(typeof (await f.at.land?.()), "string", "the late write landed");
    await whole(r);
  });

  it("a rotation cannot land after its error once its value has gone", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    const v = await kept(r);
    const seen = async () => (await secret(r, "GET", "alice")).headers.get("etag");
    const tag = await seen();
    Object.assign(f.at, { op: "put", hold: true });
    await down(await secret(r, "PUT", "alice", { value: "next" }));
    assert.deepEqual([...r.b.kept], [[`${REF}|${v}`, VALUE]], "the new value has gone");
    assert.equal(await f.at.land?.(), false, "the late write lost its compare-and-set");
    assert.deepEqual((await record(r))?.members, { version: v });
    assert.equal(await seen(), tag);
    await whole(r);
  });

  it("a rotation that landed although it failed keeps its value, and the earlier one goes later", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    const v = await kept(r);
    Object.assign(f.at, { op: "put", after: true });
    await down(await secret(r, "PUT", "alice", { value: "next" }));
    const { version, retired: old } = (await record(r))?.members ?? {};
    assert.notEqual(version, v);
    assert.deepEqual(old, [v]);
    assert.equal(r.b.kept.get(`${REF}|${version}`), "next");
    await kept(r, "alice", { value: "third" });
    assert.equal(r.b.kept.has(`${REF}|${v}`), false);
    await whole(r);
  });

  it("where the earlier record cannot be written again the value stays, and a late landing finds it", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    await kept(r);
    Object.assign(f.at, { op: "put", hold: true, next: "put" });
    await down(await secret(r, "PUT", "alice", { value: "next" }));
    assert.deepEqual(values(r), [VALUE, "next"]);
    assert.equal(typeof (await f.at.land?.()), "string", "the late write landed");
    const { version } = (await record(r))?.members ?? {};
    assert.equal(r.b.kept.get(`${REF}|${version}`), "next");
  });

  it("a removal that fails after the earlier record is written again stays listed, and DELETE does it", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    const v = await kept(r);
    f.at.op = "put";
    failOnce(r);
    await down(await secret(r, "PUT", "alice", { value: "next" }));
    const { version, retired: left } = (await record(r))?.members ?? {};
    assert.equal(version, v);
    assert.equal((left as string[]).length, 1);
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("a record write that landed although it failed keeps its value", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    Object.assign(f.at, { op: "put", after: true });
    await down(await secret(r, "PUT", "alice", { value: VALUE }));
    const { version } = (await record(r))?.members ?? {};
    assert.equal(r.b.kept.get(`${REF}|${version}`), VALUE);
  });

  it("a failed rotation keeps the old value under the old version", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    const v = await kept(r);
    f.at.op = "put";
    await down(await secret(r, "PUT", "alice", { value: "next" }));
    assert.equal((await record(r))?.members.version, v);
    assert.deepEqual([...r.b.kept], [[`${REF}|${v}`, VALUE]]);
  });

  it("a backend that fails is 503, the record is as it was and holds no value", async () => {
    const r = secretRig();
    r.b.opts.failPut = true;
    await down(await secret(r, "PUT", "alice", { value: VALUE }));
    assert.equal(await record(r), undefined);
    r.b.opts.failPut = false;
    await kept(r);
    const before = await record(r);
    r.b.opts.failPut = true;
    await down(await secret(r, "PUT", "alice", { value: "next", connectors: ["c"] }));
    assert.deepEqual(await record(r), before);
    assert.equal((await secret(r, "PUT", "alice", { connectors: ["c"] })).status, 200);
  });

  it("a failed read of the record is 503 and reaches no backend", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    f.at.op = "get";
    await down(await secret(r, "PUT", "alice", { value: VALUE }));
    assert.deepEqual(r.b.ops, []);
  });
});

describe("a DELETE", () => {
  it("removes the value, then the record", async () => {
    const r = secretRig();
    await kept(r);
    r.order.length = 0;
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual(r.order, ["backend.delete", "store.delete"]);
    assert.deepEqual(values(r), []);
    await assertProblem(await secret(r, "DELETE", "alice"), 404, "not-found");
  });

  it("a backend that fails is 503, the record stays, and a retry completes", async () => {
    const r = secretRig();
    await kept(r);
    const before = await record(r);
    r.b.opts.failDelete = true;
    await down(await secret(r, "DELETE", "alice"));
    const { deleting, ...members } = (await record(r))?.members ?? {};
    assert.deepEqual([deleting, members], [true, before?.members]);
    r.b.opts.failDelete = false;
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("the record a failed one leaves reads as before, tag included, so a conditional retry completes", async () => {
    const r = secretRig();
    await kept(r);
    const seen = async () => {
      const res = await secret(r, "GET", "alice");
      return [res.status, res.headers.get("etag"), await res.json()];
    };
    const before = await seen();
    const h = { "if-match": before[1] as string };
    r.b.opts.failDelete = true;
    await down(await secret(r, "DELETE", "alice", undefined, NAME, h));
    assert.deepEqual(await seen(), before);
    r.b.opts.failDelete = false;
    assert.equal((await secret(r, "DELETE", "alice", undefined, NAME, h)).status, 204);
  });

  it("a write without a value after a failed one is 409 and changes nothing, and the retry completes", async () => {
    const r = secretRig();
    await kept(r);
    r.b.opts.failDelete = true;
    await down(await secret(r, "DELETE", "alice"));
    r.b.opts.failDelete = false;
    const before = await record(r);
    const body = { connectors: ["c"] };
    for (const b of [body, { $policy: { read: ["owner", "sub:bob"] } }, {}]) {
      await assertProblem(await secret(r, "PUT", "alice", b), 409, "conflict");
    }
    // Authority and the precondition come first, so the answer says nothing to anyone who may not write.
    const absent = await secret(r, "PUT", "bob", body, "vault/none");
    assert.equal(absent.status, 201);
    await assertProblem(await secret(r, "PUT", "bob", body), 404, "not-found");
    await assertProblem(await secret(r, "PUT", null, body), 401, "unauthorized");
    const stale = await secret(r, "PUT", "alice", body, NAME, { "if-match": '"x"' });
    await assertProblem(stale, 412, "precondition-failed");
    assert.deepEqual(await record(r), before);
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("a new value after a failed one clears the mark and works as any rotation", async () => {
    const r = secretRig();
    await kept(r);
    r.b.opts.failDelete = true;
    await down(await secret(r, "DELETE", "alice"));
    r.b.opts.failDelete = false;
    await kept(r, "alice", { value: "second" });
    assert.deepEqual([await retired(r), values(r)], [undefined, ["second"]]);
  });

  // restact-js#973: without the record there is no version, so nothing says which value to remove.
  it("a failed read of the record is 503, removes nothing, and a retry completes", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    await kept(r);
    const ops = r.b.ops.length;
    f.at.op = "get";
    await down(await secret(r, "DELETE", "alice"));
    assert.equal(r.b.ops.length, ops, "the backend was not called");
    assert.ok(await record(r));
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  // A store with getAccess: the authority read holds no members, so the versions come from a second read.
  it("a failed read of the members is 503, writes nothing, and a retry completes", async () => {
    let fails = 0;
    const r = secretRig({
      objects: (i) => ({
        ...i,
        getObject: (p, ...a) => {
          if (p !== KEY || fails === 0) return i.getObject(p, ...a);
          fails--;
          throw new Error(`${LEAK} store down`);
        },
      }),
    });
    await kept(r);
    const before = await record(r);
    const ops = r.b.ops.length;
    const writes = r.writes.length;
    r.order.length = 0;
    fails = 1;
    await down(await secret(r, "DELETE", "alice"));
    assert.equal(fails, 0, "the read of the members failed");
    assert.equal(r.b.ops.length, ops, "the backend was not called");
    assert.deepEqual([r.writes.length, r.order], [writes, []], "the store was not written");
    assert.deepEqual(await record(r), before);
    assert.deepEqual(values(r), [VALUE]);
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("a failed delete of the record is 503, and a retry completes with the value already gone", async () => {
    const f = failing();
    const r = secretRig({ objects: f.objects });
    await kept(r);
    f.at.op = "del";
    await down(await secret(r, "DELETE", "alice"));
    assert.ok(await record(r));
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.equal(await record(r), undefined);
  });

  it("an empty secret is removed without a call to the backend", async () => {
    const r = secretRig();
    assert.equal((await secret(r, "PUT", "alice", {})).status, 201);
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual(r.b.ops, []);
  });
});

describe("the request deadline and a body that stops", () => {
  const LIMIT = { requestTimeoutMs: 150 };
  const never = () => new Promise<void>(() => {});

  it("a backend write that never answers is 504 and leaves no record", async () => {
    const r = secretRig({ ...LIMIT, backend: { holdPut: true } });
    const res = await secret(r, "PUT", "alice", { value: VALUE });
    assert.equal(res.status, 504, await res.clone().text());
    assert.equal(await record(r), undefined);
  });

  it("a removal that never answers leaves the rotation at 200 and its version listed", async () => {
    const r = secretRig(LIMIT);
    const v1 = await kept(r);
    r.b.delete = never;
    const res = await secret(r, "PUT", "alice", { value: "second" });
    assert.equal(res.status, 200);
    assert.deepEqual(await retired(r), [v1]);
    assert.ok(values(r).includes("second"));
  });

  it("a DELETE whose backend never answers is 504 and keeps the record", async () => {
    const r = secretRig(LIMIT);
    await kept(r);
    r.b.delete = never;
    assert.equal((await secret(r, "DELETE", "alice")).status, 504);
    assert.ok(await record(r));
  });

  it("a record write that lands after the deadline is 504 and keeps the value it names", async () => {
    let hold = false;
    const r = secretRig({
      ...LIMIT,
      objects: (i) => ({
        ...i,
        putObject: async (p, n, v) => {
          const done = await i.putObject?.(p, n, v);
          if (hold) await never();
          return done ?? false;
        },
      }),
    });
    hold = true;
    assert.equal((await secret(r, "PUT", "alice", { value: VALUE })).status, 504);
    const { version } = (await record(r))?.members ?? {};
    assert.equal(r.b.kept.get(`${REF}|${version}`), VALUE);
  });

  it("three lost races are 409 and leave no new value", async () => {
    let lose = false;
    const r = secretRig({
      objects: (i) => ({
        ...i,
        putObject: (p, n, v) => (lose ? false : (i.putObject?.(p, n, v) ?? false)),
      }),
    });
    await kept(r);
    lose = true;
    await assertProblem(await secret(r, "PUT", "alice", { value: "second" }), 409, "conflict");
    assert.equal(r.b.ops.filter((o) => o.op === "put").length, 4);
    assert.deepEqual(values(r), [VALUE]);
  });

  it("a body that fails part-way is 400 without its text, and stores nothing", async () => {
    const r = secretRig();
    let sent = false;
    const body = new ReadableStream({
      pull(c) {
        if (sent) throw new Error(`${LEAK} ${VALUE}`);
        sent = true;
        c.enqueue(new TextEncoder().encode(`{"value":"${VALUE}`));
      },
    });
    const q = new Request(`http://localhost/restact/secrets/${NAME}`, {
      method: "PUT",
      headers: { "x-as": "alice", "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    const res = await r.core.fetch(q, {}, null);
    const text = await res.clone().text();
    assertNoQuote([text], VALUE);
    assert.ok(!text.includes(LEAK), text);
    await assertProblem(res, 400, "invalid-input");
    assert.deepEqual([await record(r), r.b.ops], [undefined, []]);
  });

  it("a backend that stores the value and then fails is 503, and the value is removed", async () => {
    const r = secretRig();
    const real = r.b.put.bind(r.b);
    r.b.put = async (...a) => {
      await real(...a);
      throw new Error(`${LEAK} after the write`);
    };
    await down(await secret(r, "PUT", "alice", { value: VALUE }));
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });
});

// A backend whose next delete fails once.
const failOnce = (r: SRig) => {
  const real = r.b.delete.bind(r.b);
  r.b.delete = async () => {
    r.b.delete = real;
    throw new Error(`${LEAK} delete failed`);
  };
};
const retired = async (r: SRig) => (await record(r))?.members.retired;

describe("earlier values", () => {
  it("a rotation whose removal fails is 200, remembers the version out of sight, and DELETE removes both", async () => {
    const r = secretRig();
    const v1 = await kept(r);
    failOnce(r);
    const res = await secret(r, "PUT", "alice", { value: "second" });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(!body.includes(v1) && !body.includes("retired"));
    assert.deepEqual(await retired(r), [v1]);
    assert.deepEqual(values(r), [VALUE, "second"]);
    const got = await secret(r, "GET", "alice");
    assert.equal(got.headers.get("etag"), res.headers.get("etag"));
    assert.equal(await got.text(), body);
    const list = await r.call("GET", "/secrets", { as: "alice", root: true });
    assert.ok(!(await list.text()).includes(v1));
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual(values(r), []);
  });

  it("a later rotation removes them too, and drops each entry once its removal is confirmed", async () => {
    const r = secretRig();
    const v1 = await kept(r);
    failOnce(r);
    const v2 = await kept(r, "alice", { value: "second" });
    assert.deepEqual(await retired(r), [v1]);
    failOnce(r);
    await kept(r, "alice", { value: "third" });
    // One of the two removals failed, and it alone is still listed.
    const left = (await retired(r)) as string[];
    assert.equal(left.length, 1);
    assert.ok([v1, v2].includes(left[0] as string));
    assert.equal(values(r).length, 2);
    await kept(r, "alice", { value: "fourth" });
    assert.equal(await retired(r), undefined);
    assert.deepEqual(values(r), ["fourth"]);
  });

  it("a stop between the record write and the removal loses nothing: DELETE removes both values", async () => {
    const r = secretRig();
    const v1 = await kept(r);
    // The process is gone once the record is written: its removal never reaches the backend.
    const real = r.b.delete.bind(r.b);
    let stopped = (): void => {};
    const at = new Promise<void>((res) => (stopped = res));
    r.b.delete = () => {
      stopped();
      return new Promise<void>(() => {});
    };
    void secret(r, "PUT", "alice", { value: "second" });
    await at;
    assert.deepEqual(
      await retired(r),
      [v1],
      "the write that names the new version lists the old one",
    );
    r.b.delete = real;
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("a DELETE that cannot remove an earlier value is 503 and keeps the record", async () => {
    const r = secretRig();
    await kept(r);
    failOnce(r);
    await kept(r, "alice", { value: "second" });
    failOnce(r);
    await down(await secret(r, "DELETE", "alice"));
    assert.ok(await record(r));
    assert.equal((await secret(r, "DELETE", "alice")).status, 204);
    assert.deepEqual(values(r), []);
  });
});

// What must hold after any writes: the record names a version the backend holds, and nothing else is kept.
const whole = async (r: SRig) => {
  const { version } = (await record(r))?.members ?? {};
  assert.deepEqual([...r.b.kept.keys()], [`${REF}|${version}`]);
};

describe("writes of one secret at once", () => {
  it("two unconditional rotations both succeed, and the backend holds the version the record names", async () => {
    const r = secretRig();
    await kept(r);
    const both = await Promise.all(["a", "b"].map((value) => secret(r, "PUT", "alice", { value })));
    assert.deepEqual(
      both.map((x) => x.status),
      [200, 200],
    );
    await whole(r);
  });

  // The other write runs when the backend is first asked for the operation named.
  const during = (r: SRig, op: "put" | "delete", f: () => Promise<unknown>) => {
    const real = r.b[op].bind(r.b) as (...a: unknown[]) => Promise<void>;
    r.b[op] = (async (...a: unknown[]) => {
      r.b[op] = real as never;
      await f();
      return real(...a);
    }) as never;
  };

  it("a rotation inside another's backend write", async () => {
    const r = secretRig();
    await kept(r);
    during(r, "put", () => kept(r, "alice", { value: "inner" }));
    await kept(r, "alice", { value: "outer" });
    assert.deepEqual(values(r), ["outer"]);
    await whole(r);
  });

  it("a rotation inside a DELETE: a conditional one is 412 and the new value stays", async () => {
    const r = secretRig();
    await kept(r);
    const tag = (await secret(r, "GET", "alice")).headers.get("etag") as string;
    during(r, "delete", () => kept(r, "alice", { value: "inner" }));
    const res = await secret(r, "DELETE", "alice", undefined, NAME, { "if-match": tag });
    await assertProblem(res, 412, "precondition-failed");
    assert.deepEqual(values(r), ["inner"]);
    await whole(r);
  });

  // No write is answered 2xx and then removed by a DELETE that was decided before it.
  it("a write without a value inside a conditional DELETE is 409, and the DELETE completes", async () => {
    const r = secretRig();
    await kept(r);
    const tag = (await secret(r, "GET", "alice")).headers.get("etag") as string;
    during(r, "delete", async () => {
      await assertProblem(await secret(r, "PUT", "alice", { connectors: ["c"] }), 409, "conflict");
    });
    const res = await secret(r, "DELETE", "alice", undefined, NAME, { "if-match": tag });
    assert.equal(res.status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("the right to delete cannot be taken away inside the DELETE it admitted", async () => {
    const r = secretRig();
    await kept(r);
    const shared = { ...OWNER_ONLY, read: ["owner", "sub:bob"], delete: ["owner", "sub:bob"] };
    assert.equal((await secret(r, "PUT", "alice", { $policy: shared })).status, 200);
    during(r, "delete", async () => {
      const res = await secret(r, "PUT", "alice", { $policy: OWNER_ONLY });
      await assertProblem(res, 409, "conflict");
    });
    assert.equal((await secret(r, "DELETE", "bob")).status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("a record with only an earlier version left is marked too", async () => {
    const r = secretRig();
    const v1 = await kept(r);
    const now = (await record(r)) as NonNullable<Awaited<ReturnType<typeof record>>>;
    const { version, ...rest } = now;
    await r.inner.putObject?.(KEY, { ...rest, members: { retired: [v1] } }, version);
    const tag = (await secret(r, "GET", "alice")).headers.get("etag") as string;
    during(r, "delete", async () => {
      await assertProblem(await secret(r, "PUT", "alice", { connectors: ["c"] }), 409, "conflict");
    });
    const res = await secret(r, "DELETE", "alice", undefined, NAME, { "if-match": tag });
    assert.equal(res.status, 204);
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });

  it("a DELETE that loses to a write has removed nothing", async () => {
    let race: (() => Promise<unknown>) | undefined;
    const r = secretRig({
      objects: (i) => ({
        ...i,
        putObject: async (p, n, v) => {
          const go = race;
          race = undefined;
          await go?.();
          return i.putObject?.(p, n, v) ?? false;
        },
      }),
    });
    await kept(r);
    const tag = (await secret(r, "GET", "alice")).headers.get("etag") as string;
    const ops = r.b.ops.length;
    race = () => secret(r, "PUT", "alice", { connectors: ["c"] });
    const res = await secret(r, "DELETE", "alice", undefined, NAME, { "if-match": tag });
    await assertProblem(res, 412, "precondition-failed");
    assert.equal(r.b.ops.length, ops);
    await whole(r);
  });

  it("two DELETEs at once both answer, and nothing is left", async () => {
    const r = secretRig();
    await kept(r);
    const both = await Promise.all([1, 2].map(() => secret(r, "DELETE", "alice")));
    for (const x of both) assert.ok(x.status === 204 || x.status === 404, String(x.status));
    assert.deepEqual([await record(r), values(r)], [undefined, []]);
  });
});

describe("a value left behind serves no later secret of the name", () => {
  it("a deployment on a record without a version asks the backend for nothing", async () => {
    const r = whRig();
    await putRef(r);
    // The record alone is lost, as a reset loses it, and the name is taken again with no value.
    const key = `/@secrets${HOOK_REF}`;
    const old = await r.inner.getObject(key);
    assert.ok(old);
    assert.notEqual(await r.inner.deleteObject?.(key, old.version), false);
    const again = await r.call("PUT", `/secrets${HOOK_REF}`, {
      as: "alice",
      root: true,
      body: { verifiers: old.members.verifiers },
    });
    assert.equal(again.status, 201);
    assert.deepEqual([...r.b.kept.values()], [HOOK_KEY], "the old value is still in the backend");
    const res = await dep(r, { over: GATED });
    assert.ok(res.status >= 400, "nothing is deployed on a secret with no value");
    assert.ok(!r.b.ops.some((o) => o.op === "resolve"), "the backend is not asked");
  });

  it("the name holds after a new value only that value", async () => {
    const r = secretRig();
    const v1 = await kept(r);
    const old = await record(r);
    await r.inner.deleteObject?.(KEY, old?.version as string);
    const v2 = await kept(r, "bob", { value: "bobs" }, NAME);
    assert.notEqual(v1, v2);
    assert.equal(await r.b.resolve({ path: REF, version: v2 }), "bobs");
  });
});
