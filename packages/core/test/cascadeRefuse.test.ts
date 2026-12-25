// `_cascade` on the DELETE of an object (Objects draft, "Object Binding", feature delete-refuse-cascade): what each answer
// is, what is decided before it, and where the parameter is not taken.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { inspect } from "node:util";
import type { VerbStore } from "../src/index.ts";
import { memoryStore } from "../src/index.ts";
import { acc, accRig, ask, OBJ, routes, world } from "./accessor.helpers.ts";
import {
  lateDeploy,
  objectExists,
  over,
  policyBlind,
  policyOpen,
  verbIds,
} from "./cascade.helpers.ts";
import { assertRefused, cascadeRefuseCases, REFUSE, refuse } from "./cascadeRefuse.cases.ts";
import { PATH, type Rig, rig, seed, snapshot, tagNow } from "./dataPlane.helpers.ts";
import { discovery } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { enc, fn } from "./native.helpers.ts";
import { mounted, REF, sealed, send } from "./secrets.helpers.ts";

const TOKEN = "delete-refuse-cascade";
const OWNER_RUN = { declarations: { kind: "action", runsAs: "owner", runsAsBy: "alice" } };
const features = async (r: Rig) =>
  ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
    .features;
const count = (r: Rig, method: string) => r.verbs.calls.filter((c) => c === method).length;

async function assertNamed(res: Response, detail: RegExp) {
  const body = await assertProblem(res, 400, "invalid-input");
  assert.match(String(body.detail), /_cascade/);
  assert.match(String(body.detail), detail);
  assert.deepEqual(
    (body.errors as { source: unknown }[]).map((e) => e.source),
    [{ parameter: "_cascade" }],
  );
}

cascadeRefuseCases("memoryStore", () => memoryStore());

describe("the 409 of _cascade=refuse", () => {
  it("lists a verb that runs as its owner and an ordinary one alike", async () => {
    const r = rig();
    await put(r, "pets/fido:plain");
    await putRaw(r, "pets/fido:guard", OWNER_RUN);
    const res = await refuse(r);
    assert.equal(res.headers.get("cache-control"), "private");
    await assertRefused(res, ["pets/fido:guard", "pets/fido:plain"]);
    assert.deepEqual(await verbIds(r), ["pets/fido:guard", "pets/fido:plain"]);
  });

  it("the list stops at 16", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    for (let n = 0; n < 17; n++) await putRaw(r, `pets/fido:v${n}`);
    const body = await assertProblem(await refuse(r), 409, "object-binding");
    assert.equal(new Set(body.restact_blocking_verbs as string[]).size, 16);
    assert.equal((await verbIds(r)).length, 17);
  });

  it("on a store without deleteBound nothing is removed either, a verb deployed meanwhile included", async () => {
    let listed = 0;
    const ref: { r?: Rig } = {};
    const r = rig({
      verbs: (i) =>
        over(i, {
          deleteBound: undefined,
          anchored: async (real: VerbStore, ...a: never[]) => {
            const page = await (real.anchored as (...x: unknown[]) => unknown)(...a);
            if (listed++ === 0) await lateDeploy(ref.r as Rig, PATH, "late");
            return page;
          },
        }),
    });
    ref.r = r;
    await seed(r.inner, PATH);
    await assertRefused(await refuse(r), ["pets/fido:late"]);
    assert.equal(listed, 2);
    assert.equal(count(r, "delete"), 0);
    assert.ok(await objectExists(r, PATH));
  });

  it("asks the store for no call that could remove a verb", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    assert.equal((await refuse(r)).status, 204);
    assert.equal(count(r, "deleteBound") + count(r, "delete"), 0);
  });

  it("three lost races are 409 conflict, and the object stays", async () => {
    const r = rig({ objects: (i) => over(i, { deleteObject: () => false }) });
    await seed(r.inner, PATH);
    await assertProblem(await refuse(r), 409, "conflict");
    assert.equal(r.spy.calls.filter((c) => c === "deleteObject").length, 3);
    assert.ok(await objectExists(r, PATH));
  });

  it("the same DELETE without the parameter still takes the ordinary verb with the object", async () => {
    const r = rig();
    await put(r, "pets/fido:plain");
    assert.equal((await r.call("DELETE", PATH, { as: "alice" })).status, 204);
    assert.deepEqual(await verbIds(r), []);
  });

  it("under implicit binding the data goes and the verb stays", async () => {
    const r = rig({ objectBinding: "implicit" });
    await seed(r.inner, PATH);
    await putRaw(r, "pets/fido:plain");
    assert.equal((await refuse(r)).status, 204);
    assert.equal(await objectExists(r, PATH), false);
    assert.deepEqual(await verbIds(r), ["pets/fido:plain"]);
  });
});

describe("every earlier refusal is the one the DELETE gets without the parameter", () => {
  const cases: [string, string | null, number, (r: Rig) => Promise<unknown>][] = [
    ["an anonymous caller", null, 401, (r) => seed(r.inner, PATH)],
    ["a reader who may not delete", "bob", 403, (r) => seed(r.inner, PATH)],
    [
      "a caller who may neither read nor delete",
      "bob",
      404,
      (r) => seed(r.inner, PATH, { policy: { read: ["owner"] } }),
    ],
    [
      "a caller who may delete the object and does not own its verb",
      "bob",
      403,
      (r) => seed(r.inner, PATH, { policy: policyOpen }),
    ],
    [
      "the same caller, who may not read the object",
      "bob",
      404,
      (r) => seed(r.inner, PATH, { policy: policyBlind }),
    ],
  ];
  for (const [what, as, status, prepare] of cases) {
    it(`${what}: ${status}, and no verb is named`, async () => {
      const r = rig();
      await prepare(r);
      await putRaw(r, "pets/fido:hidden");
      const plain = await snapshot(await r.call("DELETE", PATH, { as }));
      const asked = await snapshot(await refuse(r, PATH, as));
      assert.equal(plain.status, status);
      assert.deepEqual(asked, plain);
      assert.ok(!asked.body.includes("hidden"));
      assert.deepEqual(await verbIds(r), ["pets/fido:hidden"]);
      assert.ok(await objectExists(r, PATH));
    });
  }

  it("the object's owner with another principal's verb on it: 403, not a list that leaves that verb out", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    await putRaw(r, "pets/fido:mine");
    await putRaw(r, "pets/fido:theirs", { owner: "bob" });
    const plain = await snapshot(await r.call("DELETE", PATH, { as: "alice" }));
    assert.equal(plain.status, 403);
    assert.deepEqual(await snapshot(await refuse(r)), plain);
  });

  it("an absent object: 404", async () => {
    const r = rig();
    const plain = await snapshot(await r.call("DELETE", PATH, { as: "alice" }));
    assert.equal(plain.status, 404);
    assert.deepEqual(await snapshot(await refuse(r)), plain);
  });

  it("a native verb anchored at the object: 403, unnamed", async () => {
    const r = rig({ nativeVerbs: [fn("pets/fido:builtin", () => enc("n"))] });
    await seed(r.inner, PATH);
    const plain = await snapshot(await r.call("DELETE", PATH, { as: "alice" }));
    assert.equal(plain.status, 403);
    assert.deepEqual(await snapshot(await refuse(r)), plain);
    assert.ok(await objectExists(r, PATH));
  });

  it("an object outside the write scope: 403", async () => {
    const r = rig();
    await put(r, "pets/fido:plain");
    const headers = { "restact-write-scope": '"other"' };
    const plain = await snapshot(await r.call("DELETE", PATH, { as: "alice", headers }));
    assert.equal(plain.status, 403);
    assert.deepEqual(await snapshot(await refuse(r, PATH, "alice", headers)), plain);
  });

  it("If-Match: a stale tag is 412, the current one meets the 409, and the object goes once it holds no verb", async () => {
    const r = rig();
    await put(r, "pets/fido:plain");
    const stale = await refuse(r, PATH, "alice", { "if-match": '"stale"' });
    assert.ok(!(await stale.clone().text()).includes("plain"));
    await assertProblem(stale, 412, "precondition-failed");
    const current = { "if-match": await tagNow(r) };
    await assertRefused(await refuse(r, PATH, "alice", current), ["pets/fido:plain"]);
    assert.equal((await r.call("DELETE", "/pets/fido:plain/code", { as: "alice" })).status, 204);
    assert.equal((await refuse(r, PATH, "alice", current)).status, 204);
    assert.equal(await objectExists(r, PATH), false);
  });

  it("a stored verb that cannot be read: 503, and nothing is removed", async () => {
    const r = rig({
      verbs: (i) =>
        over(i, {
          anchored: () => ({ items: [{ pattern: "pets/fido", name: "odd", owner: 7 }] }),
        }),
    });
    await seed(r.inner, PATH);
    await assertProblem(await refuse(r), 503, "unavailable");
    assert.ok(await objectExists(r, PATH));
  });
});

describe("the value of _cascade", () => {
  for (const q of [
    "_cascade",
    "_cascade=",
    "_cascade=true",
    "_cascade=REFUSE",
    "_cascade=refuse%20",
    "_cascade=refuse&_cascade=allow",
    "_cascade=allow&_cascade=refuse",
  ]) {
    it(`?${q} is 400 whatever is at the path, before any store call`, async () => {
      const r = rig();
      await seed(r.inner, PATH);
      await seed(r.inner, "/pets/rex", { policy: { read: ["owner"] } });
      const seen = [];
      for (const path of [PATH, "/pets/rex", "/pets/none"])
        for (const as of ["alice", "bob", null]) {
          const res = await r.call("DELETE", `${path}?${q}`, { as });
          await assertNamed(res.clone(), /only the value refuse/);
          seen.push(await snapshot(res));
        }
      for (const s of seen) assert.deepEqual(s, seen[0]);
      assert.deepEqual([...r.spy.calls, ...r.verbs.calls], []);
      assert.ok(await objectExists(r, PATH));
    });
  }

  for (const q of ["%5Fcascade=refuse", "_cascade=%72efuse", "_cascade=refuse&_cascade=refuse"]) {
    it(`?${q} is _cascade=refuse`, async () => {
      const r = rig();
      await put(r, "pets/fido:plain");
      await assertRefused(await r.call("DELETE", `${PATH}?${q}`, { as: "alice" }), [
        "pets/fido:plain",
      ]);
      assert.equal((await r.call("DELETE", "/pets/fido:plain/code", { as: "alice" })).status, 204);
      assert.equal((await r.call("DELETE", `${PATH}?${q}`, { as: "alice" })).status, 204);
    });
  }
});

describe("_cascade anywhere but the DELETE of an object is 400, and nothing is done", () => {
  const V = "/pets/fido:plain";
  for (const [method, path] of [
    ["GET", PATH],
    ["PUT", PATH],
    ["PATCH", PATH],
    ["POST", PATH],
    ["GET", V],
    ["POST", V],
    ["DELETE", V],
    ["DELETE", `${V}/code`],
    ["GET", `${V}/code`],
    ["PUT", `${V}/code`],
    ["PUT", `${V}/policy`],
    ["GET", `${V}/meta`],
  ] as const) {
    it(`${method} ${path}`, async () => {
      const r = rig();
      await put(r, "pets/fido:plain");
      const before = await r.inner.getObject(PATH);
      const verb = await r.innerVerbs.get("pets/fido", "plain");
      const res = await r.call(method, path + REFUSE, {
        as: "alice",
        ...(method === "PUT" || method === "POST" || method === "PATCH" ? { body: {} } : {}),
      });
      await assertNamed(res, /only to the DELETE of an object/);
      assert.deepEqual(await r.inner.getObject(PATH), before);
      assert.deepEqual(await r.innerVerbs.get("pets/fido", "plain"), verb);
      assert.equal(r.stub.calls.length, 0, "no verb ran");
    });
  }

  it("HEAD is 400 with no body, and OPTIONS reads no query", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    const head = await r.call("HEAD", PATH + REFUSE, { as: "alice" });
    assert.equal(head.status, 400);
    assert.equal(await head.text(), "");
    assert.equal((await r.call("OPTIONS", PATH + REFUSE, { as: "alice" })).status, 204);
  });

  it("an upload refuses it as any name it does not know", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    const res = await r.call("POST", "/modules?verb=pets%2Ffido:v&kind=action&_cascade=refuse", {
      as: "alice",
      body: "x",
      headers: { "content-type": "text/javascript" },
    });
    await assertNamed(res, /unrecognized/);
    assert.deepEqual(await verbIds(r), []);
  });
});

describe("a delete accessor", () => {
  it("serves the DELETE as without the parameter, never sees it, and no verb goes", async () => {
    const r = await world();
    await acc(r, "pets/fido:delete");
    const shown: string[] = [];
    r.behave["pets/fido:delete"] = (_obj, c) => {
      shown.push(inspect({ input: new TextDecoder().decode(c.input), opts: c.opts }, { depth: 9 }));
      return "done";
    };
    const plain = await snapshot(await ask(r, "DELETE", OBJ));
    assert.equal(plain.status, 200);
    assert.deepEqual(await snapshot(await ask(r, "DELETE", OBJ + REFUSE)), plain);
    assert.deepEqual(routes(r), ["pets/fido:delete", "pets/fido:delete"]);
    assert.equal(shown.length, 2);
    for (const s of shown) assert.ok(!s.includes("_cascade"), s);
    assert.deepEqual(await verbIds(r), ["pets/fido:delete"]);
  });

  it("a value other than refuse is 400 and the accessor does not run", async () => {
    const r = await world();
    await acc(r, "pets/fido:delete");
    await assertNamed(await ask(r, "DELETE", `${OBJ}?_cascade=x`), /only the value refuse/);
    assert.deepEqual(routes(r), []);
  });
});

describe("a secrets mount", () => {
  it("refuses before the backend is called", async () => {
    const r = mounted();
    await sealed(r);
    await lateDeploy(r, REF, "plain");
    r.b.ops.length = 0;
    await assertRefused(await send(r, "DELETE", REF + REFUSE, "alice"), ["vault/db:plain"]);
    assert.deepEqual(r.b.ops, []);
    assert.equal(r.b.kept.size, 1);
  });

  // The backend is outside the store's transaction and goes first (ADR 0030 section 6).
  it("a verb deployed during the backend delete is refused and stays, with the value already gone", async () => {
    const r = mounted();
    await sealed(r);
    const real = r.b.delete.bind(r.b);
    r.b.delete = async (...a) => {
      await real(...a);
      await lateDeploy(r, REF, "late");
    };
    await assertRefused(await send(r, "DELETE", REF + REFUSE, "alice"), ["vault/db:late"]);
    assert.deepEqual(await verbIds(r), ["vault/db:late"]);
    assert.ok(await objectExists(r, REF));
    assert.equal(r.b.kept.size, 0);
  });
});

describe("discovery advertises delete-refuse-cascade where the server takes the parameter", () => {
  it("with a writable object store, under both bindings and with accessors", async () => {
    mock.method(console, "warn", () => {});
    for (const r of [
      rig(),
      rig({ objectBinding: "implicit" }),
      rig({ configured: false }),
      accRig(),
    ])
      assert.ok((await features(r)).includes(TOKEN));
  });

  it("not with a read-only one, where every request that carries the name is 400", async () => {
    mock.method(console, "warn", () => {});
    const r = rig({ objects: ({ putObject: _p, deleteObject: _d, ...rest }) => rest });
    await seed(r.inner, PATH);
    assert.ok(!(await features(r)).includes(TOKEN));
    assert.equal((await r.call("DELETE", PATH, { as: "alice" })).status, 405);
    for (const method of ["DELETE", "GET"])
      await assertNamed(await r.call(method, PATH + REFUSE, { as: "alice" }), /unrecognized/);
  });
});
