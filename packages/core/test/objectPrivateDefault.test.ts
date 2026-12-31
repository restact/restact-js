// The policy of an object that stores none (§simple-profile, "An object without a policy"): its recorded owner's alone,
// and read by everyone when no owner is recorded. Each surface is compared with an object that spells that policy out,
// so the default cannot answer one way here and another there.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectPolicy } from "../src/index.ts";
import { composeRig, fn } from "./compose.helpers.ts";
import { isPrivate, PATH, type Rig, rig, seed, snapshot, varyHas } from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { putPublic } from "./invoke.helpers.ts";
import { NONE, type Obj, objectRig, refusal, rewrite, run, text } from "./object.helpers.ts";
import { ask, type PV, paths } from "./objectQuery.helpers.ts";
import { KEY } from "./secrets.helpers.ts";
import { at, PLAN, refusedResult, type SitePrepareCall } from "./siteChecks.helpers.ts";
import { dep, listing, putRef, ROUTE, refused, whRig } from "./webhook.helpers.ts";
import { bindRef, deliver, dRig, isRefusal } from "./webhookDelivery.helpers.ts";

const OWNER = { read: ["owner"], write: ["owner"], delete: ["owner"] };
const SHARED = { ...OWNER, read: ["public"] };
const CALLERS = ["alice", "bob", null] as const;
type Caller = (typeof CALLERS)[number];
const name = (who: Caller) => who ?? "anonymous";

// [what, the recorded owner, the policy the default must equal, who reads]
const OWNERS: [string, string | null, ObjectPolicy, readonly Caller[]][] = [
  ["an owner is recorded", "alice", OWNER, ["alice"]],
  ["no owner is recorded", null, SHARED, CALLERS],
];

// What a caller sees of a response. The entity tag covers the stored policy, so two spellings of one policy differ in it.
const answer = async (res: Response) => {
  const { headers, ...rest } = await snapshot(res);
  return {
    ...rest,
    headers: headers.filter(([k]) => k !== "etag"),
    tagged: res.headers.has("etag"),
  };
};
// Everything stored but the policy.
const kept = async (r: Pick<Rig, "inner">, path = PATH) => {
  const o = await r.inner.getObject(path);
  return o && { owner: o.owner, members: o.members };
};

describe("the data plane: an object without a policy", () => {
  // [the request, its method, its init, its status for alice, bob and the anonymous: owned by alice, then by nobody]
  type Statuses = [number, number, number];
  const cases: [string, string, Record<string, unknown>, Statuses, Statuses][] = [
    ["GET", "GET", {}, [200, 404, 404], [200, 200, 200]],
    ["HEAD", "HEAD", {}, [200, 404, 404], [200, 200, 200]],
    ["PUT", "PUT", { body: { n: 2 } }, [200, 404, 401], [403, 403, 401]],
    [
      "PUT of $policy",
      "PUT",
      { body: { $policy: { read: ["public"], write: ["public"], delete: ["public"] } } },
      [204, 404, 401],
      [403, 403, 401],
    ],
    [
      "PUT with If-Match: *",
      "PUT",
      { body: { n: 2 }, headers: { "if-match": "*" } },
      [200, 412, 401],
      [403, 403, 401],
    ],
    ["DELETE", "DELETE", {}, [204, 404, 401], [403, 403, 401]],
  ];
  for (const [what, owner, same, reads] of OWNERS) {
    for (const [request, method, init, owned, unowned] of cases) {
      for (const [i, who] of CALLERS.entries()) {
        it(`${what}: ${request} by ${name(who)}`, async () => {
          const send = async (policy: ObjectPolicy | undefined) => {
            const r = rig();
            await seed(r.inner, PATH, { owner, policy });
            const res = await r.call(method, PATH, { as: who, ...init });
            return { res: await answer(res), stored: await kept(r) };
          };
          const got = await send(undefined);
          assert.equal(got.res.status, (owner === null ? unowned : owned)[i]);
          assert.deepEqual(got, await send(same), "as with the policy written out");
          if (who === null || reads.includes(who)) return;
          // The owner's name and members stay unknown to a caller who may not read: a free path answers the same.
          const free = await answer(await rig().call(method, PATH, { as: who, ...init }));
          const absent = await answer(await rig().call("GET", PATH, { as: who }));
          assert.deepEqual(got.res, free.status < 300 ? absent : free, "as for an absent object");
        });
      }
    }

    it(`${what}: every answer to a reader carries the matching cache headers`, async () => {
      const r = rig();
      await seed(r.inner, PATH, { owner, policy: undefined });
      for (const who of reads) {
        const etag = (await r.call("GET", PATH, { as: who })).headers.get("etag") ?? "";
        const sent: [number, string, Record<string, string>][] = [
          [200, "GET", {}],
          [200, "HEAD", {}],
          [304, "GET", { "if-none-match": etag }],
          [412, "GET", { "if-match": '"other"' }],
        ];
        for (const [status, method, headers] of sent) {
          const res = await r.call(method, PATH, { as: who, headers });
          const at = `${name(who)}: ${method} ${status}`;
          assert.equal(res.status, status, at);
          assert.equal(isPrivate(res), owner !== null, `${at}: cache-control`);
          if (owner !== null) assert.ok(varyHas(res, "authorization"), `${at}: vary`);
        }
      }
    });
  }

  it("a PUT that creates one leaves it private, with no policy stored", async () => {
    const r = rig();
    const made = await r.call("PUT", PATH, { as: "alice", body: { n: 1 } });
    assert.equal(made.status, 201);
    assert.ok(made.headers.has("etag"), "its creator reads it");
    assert.equal((await r.inner.getObject(PATH))?.policy, undefined);
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 200);
    for (const who of ["bob", null]) {
      await assertProblem(await r.call("GET", PATH, { as: who }), 404, "not-found");
    }
  });

  it("a host that decides creates refuses at it as at a free path", async () => {
    for (const admits of [false, true]) {
      const put = async (seeded: boolean) => {
        const r = rig({ mayCreate: () => admits });
        if (seeded) await seed(r.inner, PATH, { policy: undefined });
        return answer(await r.call("PUT", PATH, { as: "bob", body: { n: 2 } }));
      };
      const [free, hidden] = [await put(false), await put(true)];
      assert.deepEqual([free.status, hidden.status], admits ? [201, 404] : [403, 403]);
      if (!admits) assert.deepEqual(hidden, free);
    }
  });

  it("a merge PUT by the owner leaves it without a policy", async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: undefined });
    assert.equal((await r.call("PUT", PATH, { as: "alice", body: { m: 2 } })).status, 200);
    const o = await r.inner.getObject(PATH);
    assert.deepEqual([o?.policy, o?.members], [undefined, { n: 1, m: 2 }]);
  });

  it('"$policy": null takes a public object back to private', async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: { read: ["public"], write: ["public"] } });
    const before = await r.call("GET", PATH, { as: "bob" });
    assert.deepEqual([before.status, isPrivate(before)], [200, false]);
    const put = await r.call("PUT", PATH, { as: "alice", body: { $policy: null } });
    assert.equal(put.status, 204);
    for (const who of ["bob", null]) {
      await assertProblem(await r.call("GET", PATH, { as: who }), 404, "not-found");
    }
    await assertProblem(await r.call("PUT", PATH, { as: "bob", body: { n: 2 } }), 404, "not-found");
    const own = await r.call("GET", PATH, { as: "alice" });
    assert.deepEqual([own.status, isPrivate(own)], [200, true]);
  });

  it("an owner opens it with a $policy", async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: undefined });
    const body = { $policy: { read: ["public"] } };
    assert.equal((await r.call("PUT", PATH, { as: "alice", body })).status, 204);
    const res = await r.call("GET", PATH, { as: "bob" });
    assert.deepEqual([res.status, isPrivate(res)], [200, false]);
  });

  it("a role does not reach it: only the owner's subject does", async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: undefined });
    const as = { sub: "bob", roles: ["owner", "admin", "alice"], groups: ["alice"] };
    assert.equal((await r.call("GET", PATH, { as })).status, 404);
  });

  it("a stored policy without read is the owner's alone, also when no owner is recorded", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: null, policy: { write: ["public"] } });
    for (const who of ["alice", "bob"]) {
      assert.equal((await r.call("GET", PATH, { as: who })).status, 404, who);
    }
    // The anonymous identity owns what no owner is recorded for (§ownership).
    const res = await r.call("GET", PATH, { as: null });
    assert.deepEqual([res.status, isPrivate(res)], [200, true]);
  });
});

describe("the MCP facet's get_object: an object without a policy", () => {
  const read = async (owner: string | null, policy: ObjectPolicy | undefined, who: Caller) => {
    const r = rig({ mcp: true });
    await seed(r.inner, PATH, { owner, policy });
    const url = `${BASE}/mcp`;
    const res = await r.core.fetch(
      new Request(`http://localhost${url}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(who === null ? {} : { "x-as": who }) },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_object", arguments: { path: PATH } },
        }),
      }),
      {},
      url,
    );
    const { result } = (await res.json()) as {
      result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
    };
    assert.ok(result, "the tool answered");
    return result;
  };
  for (const [what, owner, same, reads] of OWNERS) {
    for (const who of CALLERS) {
      it(`${what}: ${name(who)}`, async () => {
        const got = await read(owner, undefined, who);
        if (reads.includes(who)) assert.deepEqual(got.structuredContent, { n: 1 });
        else {
          assert.equal(got.isError, true);
          assert.equal(got.structuredContent?.restact_code, "not-found");
        }
        assert.deepEqual(got, await read(owner, same, who));
      });
    }
  }
});

describe("the object import: an object without a policy", () => {
  // The bound calls run at /pets/fido, the others name it from the verb of another path.
  const BOUND = "pets/fido:v";
  const FAR = "z:v";
  const at = PATH.slice(1);
  const shape = async (v: unknown) => (await v) as { properties: string[]; children: string[] };
  type Case = [what: string, route: string, call: (o: Obj) => unknown];
  const READS: [...Case, readable: unknown, hidden: unknown][] = [
    ["get", BOUND, (o) => o.get?.("n"), { tag: "json", val: "1" }, NONE],
    ["getAt", FAR, (o) => o.getAt?.(at, "n"), { tag: "json", val: "1" }, NONE],
    ["shape", BOUND, async (o) => (await shape(o.shape?.())).properties, ["n"], []],
    ["shapeAt", FAR, async (o) => (await shape(o.shapeAt?.(at))).properties, ["n"], []],
    [
      "shapeAt of its parent",
      FAR,
      async (o) => (await shape(o.shapeAt?.("pets"))).children,
      [at],
      [],
    ],
    ["query", FAR, async (o) => paths(await ask(o, { prefix: "pets/" })), [at], []],
    [
      "query on a value",
      FAR,
      async (o) => paths(await ask(o, { predicate: ["n", "1"], orderBy: "n" })),
      [at],
      [],
    ],
  ];
  const two = text("2") as PV;
  // Each returns what the verb could catch; a held write is refused when the verb returns, so the response counts too.
  const WRITES: Case[] = [
    ["set", BOUND, (o) => refusal(() => o.set?.("n", two))],
    ["setAt", FAR, (o) => refusal(() => o.setAt?.(at, "n", two))],
    ["setAtIf", FAR, (o) => refusal(() => o.setAtIf?.(at, "n", two, { tag: "json", val: "1" }))],
    ["setAtIf with no expected value", FAR, (o) => refusal(() => o.setAtIf?.(at, "m", two))],
    ["remove", BOUND, (o) => refusal(() => o.remove?.("n"))],
    ["removeAt", FAR, (o) => refusal(() => o.removeAt?.(at, "n"))],
    ["delete", BOUND, (o) => refusal(() => o.delete?.())],
    ["deleteAt", FAR, (o) => refusal(() => o.deleteAt?.(at))],
  ];

  // Runs the call for `who` against the object under `policy`; `stored: false` leaves the path free.
  const invoke = async (
    [, route, call]: Case,
    who: Caller,
    o: { owner: string | null; policy: ObjectPolicy | undefined; stored?: boolean },
  ) => {
    const r = objectRig();
    if (o.stored !== false) await seed(r.inner, PATH, { owner: o.owner, policy: o.policy });
    await putPublic(r, route);
    r.use((obj) => call(obj));
    const { status, out } = await run(r, route, who);
    assert.equal(r.imports().length, 1, "the verb ran");
    return { status, out, stored: await kept(r) };
  };

  for (const [what, owner, same, reads] of OWNERS) {
    for (const who of CALLERS) {
      for (const [op, route, call, readable, hidden] of READS) {
        it(`${what}: ${op} for ${name(who)}`, async () => {
          const c: Case = [op, route, call];
          const got = await invoke(c, who, { owner, policy: undefined });
          assert.equal(got.status, 200, JSON.stringify(got.out));
          assert.deepEqual(got.out, reads.includes(who) ? readable : hidden);
          assert.deepEqual(got, await invoke(c, who, { owner, policy: same }));
        });
      }
      for (const c of WRITES) {
        it(`${what}: ${c[0]} for ${name(who)}`, async () => {
          const got = await invoke(c, who, { owner, policy: undefined });
          assert.deepEqual(got, await invoke(c, who, { owner, policy: same }));
          const before = { owner, members: { n: 1 } };
          if (who === owner) return;
          assert.deepEqual(got.stored, before, "nothing is written");
          if (who === null || reads.includes(who)) return;
          const free = await invoke(c, who, { owner, policy: undefined, stored: false });
          const code = (v: unknown) => (v as { code?: string; restact_code?: string }) ?? {};
          const said = code(got.out).restact_code ?? code(got.out).code;
          // A write that a free path would take has no such answer to give, so it is not-found.
          const wrote = free.stored !== undefined;
          assert.equal(
            said,
            wrote ? "not-found" : (code(free.out).restact_code ?? code(free.out).code),
          );
        });
      }
    }
  }

  it("its owner writes it: the refusals above are for the caller", async () => {
    for (const c of WRITES) {
      const got = await invoke(c, "alice", { owner: "alice", policy: undefined });
      assert.equal(got.status, 200, `${c[0]}: ${JSON.stringify(got.out)}`);
      if (c[0] !== "delete" && c[0] !== "deleteAt") assert.ok(got.stored, c[0]);
      assert.notDeepEqual(got.stored, { owner: "alice", members: { n: 1 } }, c[0]);
    }
  });

  it("an object a verb creates is its caller's alone", async () => {
    const r = objectRig();
    await putPublic(r, FAR);
    r.use((o) => o.setAt?.(at, "n", two));
    assert.equal((await run(r, FAR, "bob")).status, 200);
    assert.deepEqual(await kept(r), { owner: "bob", members: { n: "2" } });
    assert.equal((await r.call("GET", PATH, { as: "bob" })).status, 200);
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 404);
  });
});

describe("property inheritance from an ancestor without a policy", () => {
  const COLOR = [{ pattern: "pets", name: "color", inherit: true }];
  for (const [what, owner, , reads] of OWNERS) {
    for (const who of CALLERS) {
      it(`${what}: GET and getAt of the child by ${name(who)}`, async () => {
        const r = objectRig({ dataProperties: COLOR });
        await seed(r.inner, "/pets", { owner, policy: undefined, members: { color: "red" } });
        await seed(r.inner, PATH, { owner: "bob", policy: { read: ["public"] } });
        const inherits = reads.includes(who);
        const res = await r.call("GET", PATH, { as: who });
        assert.deepEqual(await res.json(), { n: 1, ...(inherits ? { color: "red" } : {}) });
        await putPublic(r, "z:v");
        r.use((o) => o.getAt?.(PATH.slice(1), "color"));
        const { status, out } = await run(r, "z:v", who);
        assert.equal(status, 200);
        assert.deepEqual(out, inherits ? text("red") : NONE);
      });
    }
  }

  it("an ancestor hidden from the caller lets the walk go on to one that is not", async () => {
    const r = rig({ dataProperties: COLOR });
    const far = "/pets/dogs/fido";
    await seed(r.inner, "/pets", { policy: { read: ["public"] }, members: { color: "red" } });
    await seed(r.inner, "/pets/dogs", { policy: undefined, members: { color: "blue" } });
    await seed(r.inner, far, { policy: { read: ["public"] }, members: {} });
    const seen = async (as: string) => (await r.call("GET", far, { as })).json();
    assert.deepEqual(await seen("alice"), { color: "blue" });
    assert.deepEqual(await seen("bob"), { color: "red" });
  });
});

describe("a declared property's acl on an object without a policy", () => {
  // [the acl, whether bob sees the property once the object's policy admits him]
  const acls: [string, object, boolean][] = [
    ["no acl", {}, true],
    ["read: public", { acl: { read: ["public"] } }, true],
    ["a write rule alone", { acl: { write: ["owner"] } }, true],
    ["read: owner", { acl: { read: ["owner"] } }, false],
  ];
  for (const [what, acl, shown] of acls) {
    it(`${what}: the object's rule is asked first, and the acl keeps its own default`, async () => {
      const r = rig({ dataProperties: [{ pattern: "pets", name: "color", ...acl }] });
      await seed(r.inner, PATH, { policy: undefined, members: { n: 1, color: "red" } });
      assert.equal((await r.call("GET", PATH, { as: "bob" })).status, 404, "it opens no object");
      const all = { n: 1, color: "red" };
      assert.deepEqual(await (await r.call("GET", PATH, { as: "alice" })).json(), all);
      await rewrite(r.inner, PATH, { policy: { read: ["public"] } });
      const res = await r.call("GET", PATH, { as: "bob" });
      assert.deepEqual(await res.json(), shown ? all : { n: 1 });
    });
  }
});

describe("a core without a principal provider", () => {
  it("everyone reads, writes and deletes what was stored without a policy, with no private headers", async () => {
    const r = rig({ configured: false });
    const made = await r.call("PUT", PATH, { body: { n: 1 } });
    assert.equal(made.status, 201);
    assert.deepEqual(await kept(r), { owner: null, members: { n: 1 } });
    for (const method of ["GET", "HEAD"]) {
      const res = await r.call(method, PATH);
      assert.equal(res.status, 200, method);
      assert.equal(res.headers.get("cache-control"), null, method);
    }
    assert.equal((await r.call("PUT", PATH, { body: { n: 2 } })).status, 200);
    assert.equal((await r.call("DELETE", PATH)).status, 204);
  });

  it("a verb reads and writes it", async () => {
    const r = objectRig({ configured: false });
    await seed(r.inner, PATH, { owner: null, policy: undefined });
    assert.equal(
      (
        await r.call("POST", "/modules?verb=z:v&kind=action", {
          body: "export default () => 1",
          headers: { "content-type": "text/javascript" },
        })
      ).status,
      201,
    );
    r.use(async (o) => {
      const read = await o.getAt?.(PATH.slice(1), "n");
      await o.setAt?.(PATH.slice(1), "n", text("2"));
      return read;
    });
    const { status, out } = await run(r, "z:v", null);
    assert.deepEqual([status, out], [200, { tag: "json", val: "1" }]);
    assert.deepEqual((await kept(r))?.members, { n: "2" });
  });
});

// A host store at fault: with no policy to decide by, the owner is all there is, so it answers 503 and never a default.
describe("a stored owner that is not a string, on an object without a policy", () => {
  for (const [what, owner] of [
    ["missing", undefined],
    ["a number", 7],
  ] as const) {
    for (const [method, init] of [
      ["GET", {}],
      ["PUT", { body: { n: 2 } }],
      ["DELETE", {}],
    ] as const) {
      it(`${what}: ${method} is 503`, async () => {
        const r = rig();
        await seed(r.inner, PATH, { owner: owner as unknown as string, policy: undefined });
        const res = await r.call(method, PATH, { as: "alice", ...init });
        await assertProblem(res, 503, "unavailable");
        assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
      });
    }

    it(`${what}: obj.getAt is 503`, async () => {
      const r = objectRig();
      await seed(r.inner, PATH, { owner: owner as unknown as string, policy: undefined });
      await putPublic(r, "z:v");
      r.use((o) => o.getAt?.(PATH.slice(1), "n"));
      assert.equal((await run(r, "z:v", "alice")).status, 503);
    });

    it(`${what}: beside a stored policy the policy decides`, async () => {
      const seeded = async (policy: ObjectPolicy) => {
        const r = rig();
        await seed(r.inner, PATH, { owner: owner as unknown as string, policy });
        return r;
      };
      const open = await seeded({ read: ["public"] });
      assert.equal((await open.call("GET", PATH, { as: "alice" })).status, 200);
      const write = await open.call("PUT", PATH, { as: "alice", body: { n: 2 } });
      await assertProblem(write, 403, "forbidden");
      assert.deepEqual((await open.inner.getObject(PATH))?.members, { n: 1 });
      const closed = await seeded(OWNER);
      await assertProblem(await closed.call("GET", PATH, { as: "alice" }), 404, "not-found");
    });
  }
});

describe("a site check's read of an object without a policy", () => {
  // The read is decided for the request's caller, here alice or bob, against an object of alice's.
  for (const [who, reads] of [
    ["alice", true],
    ["bob", false],
  ] as const) {
    it(`by ${who}: ${reads ? "read" : "refused"}`, async () => {
      const got: unknown[] = [];
      const prepare = async (call: SitePrepareCall) => {
        got.push(await call.read({ path: "lineup", member: "games", owner: "alice" }));
        return { accept: () => true };
      };
      const r = composeRig({ siteChecks: [at(PLAN, prepare)] });
      await seed(r.inner, "/lineup", { policy: undefined, members: { games: ["ada"] } });
      await fn(r, PLAN, [["out", '["bel"]']], [], "exec=public");
      const res = await r.call("GET", `/${PLAN}`, { as: who });
      if (reads) assert.equal(res.status, 200, await res.clone().text());
      else await refusedResult(res, ":plan", "ada");
      assert.deepEqual(got, reads ? [["ada"]] : []);
    });
  }
});

describe("a webhook deploy whose secret record stores no policy", () => {
  // [the secret's owner, whether alice may deploy with it]
  for (const [owner, deploys] of [
    ["alice", true],
    ["bob", false],
  ] as const) {
    it(`owned by ${owner}: ${deploys ? "deployed" : "secret-denied"}`, async () => {
      const r = whRig();
      await putRef(r, { as: owner, verifiers: listing({ route: ROUTE, owner: "alice" }) });
      await rewrite(r.inner, KEY, { policy: undefined });
      assert.equal((await r.inner.getObject(KEY))?.policy, undefined, "the premise");
      const res = await dep(r);
      if (deploys) assert.equal(res.status, 201, await res.clone().text());
      else await refused(r, res, 403, "secret-denied");
    });
  }

  // [what, the stored owner, the route the secret lists, the answer]
  for (const [what, owner, route, status, code] of [
    ["unowned, listing the verb", null, ROUTE, 201, ""],
    ["unowned, listing another", null, "other:v", 403, "secret-not-bound"],
    ["with an owner that is not a string", 7, ROUTE, 503, "unavailable"],
  ] as const) {
    it(`${what}: ${status}`, async () => {
      const r = whRig();
      await putRef(r, { verifiers: listing({ route, owner: "alice" }) });
      await rewrite(r.inner, KEY, { owner: owner as unknown as string, policy: undefined });
      const res = await dep(r);
      if (status === 201) assert.equal(res.status, 201, await res.clone().text());
      else await refused(r, res, status, code);
    });
  }
});

describe("a webhook delivery whose secret record stores no policy", () => {
  // [the secret's owner, whether alice's verb verifies with it]
  for (const [owner, verifies] of [
    ["alice", true],
    ["carol", false],
    [null, true],
  ] as const) {
    it(`owned by ${owner ?? "nobody"}: ${verifies ? "verified" : "refused"}`, async () => {
      const r = await dRig();
      await bindRef(r, { owner });
      await rewrite(r.store, KEY, { policy: undefined });
      assert.equal((await r.store.getObject(KEY))?.policy, undefined, "the premise");
      const { out } = await deliver(r);
      assert.equal(isRefusal(out), !verifies);
      assert.deepEqual(
        r.audits.map((a) => a.reason),
        verifies ? [] : ["secret-denied"],
      );
      assert.equal(r.resolves.length, verifies ? 1 : 0, "a refused read resolves no key");
    });
  }

  it("with an owner that is not a string: 503", async () => {
    const r = await dRig();
    await bindRef(r);
    await rewrite(r.store, KEY, { owner: 7 as unknown as string, policy: undefined });
    const { out } = await deliver(r);
    assert.ok(isRefusal(out));
    await assertProblem(out, 503, "unavailable");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["secret-unavailable"],
    );
    assert.equal(r.resolves.length, 0);
  });
});
