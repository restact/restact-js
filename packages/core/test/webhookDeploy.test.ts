// ADR 0032 section 4: the deploy checks of a verify-gated verb, in their order, with the codes of H§http-webhooks and
// the Connectors draft's "Codes of the mediated call". Every case deploys valid source, so only the checks decide.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { prog } from "./compose.helpers.ts";
import { deploy, entryFor, member, putCode, putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { backendOf } from "./secrets.helpers.ts";
import { deployWasm, envelope, fakeWasm, IMPORTS, putWasm, wasmRig } from "./wasm.helpers.ts";
import {
  dep,
  durableLedger,
  GATED,
  KEY,
  listing,
  metaOf,
  PATH,
  plain,
  putKey,
  putRef,
  query,
  REF,
  ROUTE,
  refused,
  SCHEMES,
  snapshotOf,
  verbRecord,
  whRig,
} from "./webhook.helpers.ts";
import { pipeRig, send } from "./webhookPipeline.helpers.ts";

const ready = async (o: Parameters<typeof whRig>[0] = {}) => {
  const r = whRig(o);
  await putRef(r);
  return r;
};
const errParam = (b: Record<string, unknown>) =>
  (b.errors as { source?: { parameter?: string } }[] | undefined)?.map((e) => e.source?.parameter);
const storedVerify = (rec: Awaited<ReturnType<typeof verbRecord>>) =>
  ((rec?.declarations ?? {}) as { httpVerb?: { verify?: Record<string, unknown> } }).httpVerb
    ?.verify;
const NEW = prog(["out", "new"]);
const bobMayWrite = async (r: ReturnType<typeof whRig>) => {
  assert.equal((await putPolicy(r, PATH, { write: ["owner", "sub:bob"] })).status, 200);
};

describe("a deployment that passes every check", () => {
  for (const scheme of SCHEMES) {
    it(
      scheme + " deploys 201 and the record keeps the scheme, the reference and the deployer",
      async () => {
        const r = await ready();
        const res = await dep(r, { over: { verify: scheme } });
        assert.equal(res.status, 201, await res.clone().text());
        const rec = await verbRecord(r);
        const verify = storedVerify(rec);
        assert.deepEqual(verify, { scheme, secret: REF, acceptedBy: "alice" });
        assert.ok(
          r.b.ops.some((o) => o.op === "resolve" && o.path === REF),
          "the key was resolved at deploy",
        );
      },
    );
  }

  it("meta shows the scheme alone, never the reference or the accepting subject", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const meta = await metaOf(r);
    const hv = meta.httpVerb as Record<string, unknown>;
    assert.deepEqual(hv.verify, { scheme: "github" });
    const text = JSON.stringify(meta);
    assert.ok(!text.includes(REF) && !text.includes("acceptedBy") && !text.includes(KEY));
  });
});

describe("item 1: the deployment's own invariants are 400 invalid-input naming the rule", () => {
  const EXEC_PUBLIC =
    /a webhook sender calls anonymously; deploy with exec=public \(the signature check is its authentication\)/;
  const cases: [string, Parameters<typeof dep>[1], RegExp][] = [
    ["verify_secret missing", { over: { verify_secret: undefined } }, /verify_secret/],
    ["verify_secret without verify", { over: { verify: undefined } }, /verify/],
    ["http missing", { over: { http: undefined } }, /http/],
    ["http=false", { over: { http: "false" } }, /http/],
    ["a function", { kind: "function" }, /action/],
    ["a route with a pattern segment", { route: "a/{id}:v" }, /route|concrete|pattern/i],
    ["a redirect grant", { over: { redirects: "same-origin" } }, /redirect/],
    ["an execute policy that is not public", { over: { exec: "owner" } }, EXEC_PUBLIC],
    [
      "exec left out, which leaves execute to the owner",
      { over: { exec: undefined } },
      EXEC_PUBLIC,
    ],
  ];
  for (const [name, o, detail] of cases) {
    it(name, async () => {
      const r = await ready();
      const b = await refused(r, await dep(r, o), 400, "invalid-input");
      assert.match(String(b.detail), detail);
    });
  }

  it("an unknown scheme is 400 naming verify", async () => {
    const r = await ready();
    const b = await refused(
      r,
      await dep(r, { over: { verify: "hmac-md5" } }),
      400,
      "invalid-input",
    );
    assert.ok(errParam(b)?.includes("verify"), JSON.stringify(b));
  });

  it("an anonymous deployer is 400: a webhook sender's verb has an owner", async () => {
    const r = await ready({ configured: false });
    const b = await refused(r, await dep(r, { as: null }), 400, "invalid-input");
    assert.match(String(b.detail), /owner|anonymous/i);
  });

  it("item 1 comes before the secret checks: an invariant refusal is not a secret-* code", async () => {
    const r = whRig(); // no reference exists at all
    await refused(r, await dep(r, { over: { exec: "owner" } }), 400, "invalid-input");
  });

  it("a PUT of the policy re-checks the execute rule and keeps the policy", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const before = await verbRecord(r);
    await assertProblem(await putPolicy(r, PATH, { execute: ["owner"] }), 400, "invalid-input");
    assert.deepEqual(await verbRecord(r), before, "the policy is unchanged");
    assert.equal(
      (await putPolicy(r, PATH, { execute: ["public"] })).status,
      200,
      "the control passes",
    );
  });
});

describe("item 4: the secret refusals, each 403 with its code and nothing deployed", () => {
  it("an object at the reference's path is no secret, whatever it holds: secret-denied", async () => {
    const r = whRig();
    const object = {
      value: KEY,
      version: "1",
      verifiers: listing({ route: ROUTE, owner: "alice" }),
    };
    assert.equal((await r.call("PUT", REF, { as: "alice", body: object })).status, 201);
    await refused(r, await dep(r), 403, "secret-denied");
  });

  it("a reference the deployer may not read is secret-denied", async () => {
    const r = whRig();
    await putRef(r, { as: "bob", verifiers: listing({ route: ROUTE, owner: "alice" }) });
    await refused(r, await dep(r), 403, "secret-denied");
  });

  it("a reference that does not exist is secret-denied", async () => {
    const r = whRig();
    await refused(r, await dep(r), 403, "secret-denied");
  });

  it("an unreadable reference and an absent one are answered alike, byte for byte", async () => {
    const hidden = whRig();
    await putRef(hidden, { as: "bob", verifiers: listing({ route: ROUTE, owner: "alice" }) });
    const absent = whRig();
    const a = await snapshotOf(await dep(hidden));
    const b = await snapshotOf(await dep(absent));
    assert.equal(a.status, 403);
    assert.deepEqual(a, b);
  });

  it("read is checked before the binding: an unreadable reference answers alike whether or not it lists the route", async () => {
    const listed = whRig();
    await putRef(listed, { as: "bob", verifiers: listing({ route: ROUTE, owner: "alice" }) });
    const unlisted = whRig();
    await putRef(unlisted, { as: "bob", verifiers: [] });
    const a = await snapshotOf(await dep(listed));
    assert.equal(a.status, 403);
    assert.deepEqual(a, await snapshotOf(await dep(unlisted)));
  });

  const unbound: [string, unknown][] = [
    ["no verifiers member at all", undefined],
    ["an empty list", []],
    ["another route", listing({ route: "a/b:w", owner: "alice" })],
    ["another owner", listing({ route: ROUTE, owner: "bob" })],
    ["the route differing in case", listing({ route: "a/b:V", owner: "alice" })],
    ["the route with a trailing space", listing({ route: "a/b:v ", owner: "alice" })],
  ];
  for (const [name, verifiers] of unbound) {
    it("secret-not-bound for " + name, async () => {
      const r = whRig();
      if (verifiers === undefined) {
        await putKey(r, KEY);
      } else {
        await putRef(r, { verifiers });
      }
      await refused(r, await dep(r), 403, "secret-not-bound");
    });
  }

  // Only the list stored on the secret binds it: not a declared default, nor a value on an object or a secret above it or
  // on an object of its own name.
  it("a declared default or an inherited verifiers or connectors binds and shows nothing", async () => {
    const bound = listing({ route: ROUTE, owner: "alice" });
    const decl = (name: string, value: unknown) => ({
      pattern: "vault/{id}",
      name,
      inherit: true,
      default: value,
    });
    const r = whRig({ dataProperties: [decl("verifiers", bound), decl("connectors", ["c"])] });
    for (const at of ["/vault", REF]) {
      const body = { verifiers: bound, connectors: ["c"] };
      assert.equal((await r.call("PUT", at, { as: "alice", body })).status, 201, at);
    }
    // The control: the declaration is in effect on the object of the same name.
    const free = await r.call("PUT", "/vault/other", { as: "alice", body: { n: 1 } });
    assert.equal(free.status, 201);
    const other = await (await r.call("GET", "/vault/other", { as: "alice" })).json();
    assert.deepEqual((other as { verifiers?: unknown }).verifiers, bound);
    await putKey(r, KEY, { path: "/vault", verifiers: bound });
    await putKey(r, KEY);
    const shown = await r.call("GET", `/secrets${REF}`, { as: "alice", root: true });
    const { version: _, ...lists } = (await shown.json()) as Record<string, unknown>;
    assert.deepEqual(lists, { connectors: [], verifiers: [] });
    await refused(r, await dep(r), 403, "secret-not-bound");
    assert.ok(!r.b.ops.some((o) => o.op === "resolve"));
  });

  it("a reference that lists the route among others is bound", async () => {
    const r = whRig();
    await putRef(r, {
      verifiers: listing({ route: "x/y:z", owner: "alice" }, { route: ROUTE, owner: "alice" }),
    });
    assert.equal((await dep(r)).status, 201);
  });

  it("a key of 15 bytes is secret-too-short and 16 bytes deploys", async () => {
    const short = whRig();
    await putRef(short, { value: "a".repeat(15) });
    await refused(short, await dep(short), 403, "secret-too-short");
    const exact = whRig();
    await putRef(exact, { value: "a".repeat(16) });
    assert.equal((await dep(exact)).status, 201);
  });

  it("a standard-webhooks key counts its decoded bytes, and a value that does not decode is too short", async () => {
    const sw = { over: { verify: "standard-webhooks" } };
    const decoded15 = whRig();
    await putRef(decoded15, { value: "whsec_" + Buffer.alloc(15, 1).toString("base64") });
    await refused(decoded15, await dep(decoded15, sw), 403, "secret-too-short");
    const bad = whRig();
    await putRef(bad, { value: "whsec_!!!not-base64!!!" });
    await refused(bad, await dep(bad, sw), 403, "secret-too-short");
    // the same text is 22 bytes of UTF-8 for github, so it is the scheme that decides
    assert.equal((await dep(bad, { over: { verify: "github" } })).status, 201);
    const decoded16 = whRig();
    await putRef(decoded16, { value: "whsec_" + Buffer.alloc(16, 1).toString("base64") });
    assert.equal((await dep(decoded16, sw)).status, 201);
  });

  it("the order is read, binding, length: a short key on an unbound reference is secret-not-bound", async () => {
    const r = whRig();
    await putRef(r, { value: "a".repeat(15), verifiers: [] });
    await refused(r, await dep(r), 403, "secret-not-bound");
  });

  it("a store failure while reading the reference is 503 unavailable, not a secret refusal", async () => {
    const down = { on: false };
    const r = whRig({
      objects: (inner) => ({
        ...inner,
        getObject: (p, o) => {
          if (down.on && p === `/@secrets${REF}`) throw new Error("store down");
          return inner.getObject(p, o);
        },
      }),
    });
    await putRef(r);
    down.on = true;
    await refused(r, await dep(r), 503, "unavailable");
  });

  it("a backend that cannot resolve the key is 503 unavailable, nothing deploys and its text is dropped", async () => {
    const r = await ready();
    r.flags.failResolve = true;
    await refused(r, await dep(r), 503, "unavailable");
  });
});

describe("item 3: only the verb's owner sets, keeps or clears verify", () => {
  const setup = async () => {
    const r = whRig({ objectBinding: "implicit" });
    await putRef(r);
    await putRef(r, {
      path: "/vault/bobs",
      as: "bob",
      verifiers: listing({ route: ROUTE, owner: "bob" }),
    });
    return r;
  };
  const bobs = { verify_secret: "/vault/bobs" };

  it("a writer who is not the owner cannot set verify on an existing verb", async () => {
    const r = await setup();
    assert.equal((await plain(r)).status, 201);
    await bobMayWrite(r);
    // the control: the same writer may replace the plain verb
    assert.equal((await putCode(r, PATH, { as: "bob", src: NEW })).status, 200);
    const before = await verbRecord(r);
    await refused(r, await dep(r, { as: "bob", over: bobs }), 403, "forbidden", 1);
    assert.deepEqual(await verbRecord(r), before);
    assert.equal((await dep(r, { as: "alice" })).status, 200, "the owner may");
  });

  it("a writer who is not the owner cannot replace a gated verb, by redeploy, by PUT code or with verify=none", async () => {
    const r = await setup();
    assert.equal((await dep(r)).status, 201);
    await bobMayWrite(r);
    const before = await verbRecord(r);
    const attempts: [string, Response][] = [
      ["redeploy keeping verify", await dep(r, { as: "bob" })],
      [
        "redeploy without verify",
        await deploy(r, ROUTE, { as: "bob", query: "http=true&exec=public", src: NEW }),
      ],
      ["PUT code", await putCode(r, PATH, { as: "bob", src: NEW })],
      [
        "verify=none",
        await dep(r, { as: "bob", over: { verify: "none", verify_secret: undefined } }),
      ],
    ];
    for (const [what, res] of attempts) {
      await assertProblem(res, 403, "forbidden");
      assert.deepEqual(await verbRecord(r), before, what + " changed nothing");
    }
  });

  it("a writer who is not the owner cannot send verify=none, gated verb or not", async () => {
    const r = await setup();
    assert.equal((await plain(r)).status, 201);
    await bobMayWrite(r);
    const before = await verbRecord(r);
    const res = await dep(r, {
      as: "bob",
      over: { verify: "none", verify_secret: undefined, exec: undefined },
    });
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual(await verbRecord(r), before, "the record is unchanged");
  });

  it("item 1 comes before item 3: a non-owner's invalid deployment is 400", async () => {
    const r = await setup();
    assert.equal((await plain(r)).status, 201);
    await bobMayWrite(r);
    await refused(
      r,
      await dep(r, { as: "bob", over: { ...bobs, http: undefined } }),
      400,
      "invalid-input",
      1,
    );
  });

  it("item 3 comes before item 4: a non-owner whose reference is unbound is forbidden, not secret-not-bound", async () => {
    const r = await setup();
    assert.equal((await plain(r)).status, 201);
    await bobMayWrite(r);
    await putRef(r, { path: "/vault/bobs", as: "bob", verifiers: [] });
    await refused(r, await dep(r, { as: "bob", over: bobs }), 403, "forbidden", 1);
  });
});

describe("a replacement that keeps verify re-checks the reference", () => {
  it("PUT code by the owner keeps the gate and the HTTP declaration", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const res = await putCode(r, PATH, { as: "alice", src: NEW });
    assert.equal(res.status, 200, await res.clone().text());
    const hv = (await metaOf(r)).httpVerb as Record<string, unknown>;
    assert.deepEqual(hv.verify, { scheme: "github" });
  });

  it("a redeploy without verify keeps the scheme and the reference", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const res = await deploy(r, ROUTE, { as: "alice", query: "exec=public", src: NEW });
    assert.ok(res.status < 300, await res.clone().text());
    const hv = (await metaOf(r)).httpVerb as Record<string, unknown>;
    assert.deepEqual(hv.verify, { scheme: "github" });
    const rec = await verbRecord(r);
    assert.equal(storedVerify(rec)?.secret, REF);
  });

  it("a verifiers entry the owner removed refuses the replacement with secret-not-bound and keeps the record", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    await putRef(r, { verifiers: [] });
    const before = await verbRecord(r);
    for (const res of [
      await putCode(r, PATH, { as: "alice", src: NEW }),
      await deploy(r, ROUTE, { as: "alice", query: "exec=public", src: NEW }),
    ]) {
      await assertProblem(res, 403, "secret-not-bound");
    }
    assert.deepEqual(await verbRecord(r), before);
  });

  // A record another host wrote can hold a gate this host's own deploy would have refused (H§http-webhooks item 1).
  for (const [name, change] of [
    ["a kind that is not action", { kind: "function" }],
    ["a redirect grant", { httpVerb: { redirects: "same-origin" } }],
  ] as [string, Record<string, unknown>][]) {
    it("PUT code over a gated record with " + name + " is 400 and keeps the record", async () => {
      const r = await ready();
      assert.equal((await dep(r)).status, 201);
      const rec = (await verbRecord(r)) as NonNullable<Awaited<ReturnType<typeof verbRecord>>>;
      const decl = rec.declarations as Record<string, unknown>;
      const hv = { ...(decl.httpVerb as object), ...((change.httpVerb as object) ?? {}) };
      const { version: v, ...bare } = rec;
      await r.innerVerbs.put?.({ ...bare, declarations: { ...decl, ...change, httpVerb: hv } }, v);
      const before = await verbRecord(r);
      await assertProblem(await putCode(r, PATH, { as: "alice", src: NEW }), 400, "invalid-input");
      assert.deepEqual(await verbRecord(r), before);
    });
  }

  // A policy write checks the same invariants (H§http-webhooks), so the owner redeploys such a record first.
  for (const [name, change, over, param] of [
    ["a kind that is not action", { kind: "function" }, {}, "kind"],
    ["a redirect grant", { httpVerb: { redirects: "same-origin" } }, {}, "redirects"],
    ["a declared query parameter", { httpVerb: { requestQuery: ["tag"] } }, {}, "request_query"],
    ["a pattern route", {}, { pattern: "a/{id}" }, "verb"],
    ["an accessor name", {}, { name: "get" }, "verb"],
    ["a lifecycle hook name", {}, { name: "onChange" }, "verb"],
  ] as [string, Record<string, unknown>, object, string][]) {
    it("PUT policy over a gated record with " + name + " is 400 and keeps the record", async () => {
      const r = await ready();
      assert.equal((await dep(r)).status, 201);
      const rec = (await verbRecord(r)) as NonNullable<Awaited<ReturnType<typeof verbRecord>>>;
      const decl = rec.declarations as Record<string, unknown>;
      const hv = { ...(decl.httpVerb as object), ...((change.httpVerb as object) ?? {}) };
      const { version: v, ...bare } = rec;
      const seeded = { ...bare, ...over, declarations: { ...decl, ...change, httpVerb: hv } };
      if ("pattern" in over) {
        // The object the pattern is anchored at, so the binding decision admits the owner.
        assert.equal((await r.call("PUT", "/a", { as: "alice", body: {} })).status, 201);
      }
      await r.innerVerbs.put?.(seeded, Object.keys(over).length ? null : v);
      const read = async () => r.innerVerbs.get?.(seeded.pattern, seeded.name);
      const before = await read();
      assert.ok(before, "seeded");
      const path = "/" + encodeURI(seeded.pattern) + ":" + seeded.name;
      const res = await putPolicy(r, path, { read: "public" });
      const problem = await assertProblem(res, 400, "invalid-input");
      assert.deepEqual(errParam(problem), [param]);
      assert.deepEqual(await read(), before);
    });
  }

  for (const member of ["kind", "redirects", "requestQuery"]) {
    it("a stored " + member + " that throws on read is 503 and keeps the record", async () => {
      const r = await ready();
      assert.equal((await dep(r)).status, 201);
      const before = await verbRecord(r);
      const trap = (o: object) =>
        Object.defineProperty({ ...o }, member, {
          enumerable: true,
          get: () => {
            throw new Error("trap " + member);
          },
        });
      const get = r.innerVerbs.get.bind(r.innerVerbs);
      r.innerVerbs.get = async (...a: Parameters<typeof get>) => {
        const rec = await get(...a);
        if (!rec) return rec;
        const d = rec.declarations as Record<string, unknown>;
        const declarations =
          member === "kind" ? trap(d) : { ...d, httpVerb: trap(d.httpVerb as object) };
        return { ...rec, declarations } as typeof rec;
      };
      for (const res of [
        await putPolicy(r, PATH, { read: "public" }),
        await putCode(r, PATH, { as: "alice", src: NEW }),
      ]) {
        await assertProblem(res, 503, "unavailable");
      }
      r.innerVerbs.get = get;
      assert.deepEqual(await verbRecord(r), before);
    });
  }

  it("PUT policy over a gated record that keeps every invariant is 200", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    assert.equal((await putPolicy(r, PATH, { read: "public" })).status, 200);
  });

  it("PUT policy by a caller who is not the owner is 403 before the record's invariants", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const rec = (await verbRecord(r)) as NonNullable<Awaited<ReturnType<typeof verbRecord>>>;
    const { version: v, ...bare } = rec;
    const decl = { ...(rec.declarations as Record<string, unknown>), kind: "function" };
    await r.innerVerbs.put?.({ ...bare, declarations: decl } as typeof bare, v);
    const before = await verbRecord(r);
    const res = await putPolicy(r, PATH, { read: "public" }, "bob");
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual(await verbRecord(r), before);
  });

  it("PUT code over a gated record at a pattern route is 400 and keeps the record", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const rec = (await verbRecord(r)) as NonNullable<Awaited<ReturnType<typeof verbRecord>>>;
    const { version: _v, ...bare } = rec;
    await r.innerVerbs.put?.({ ...bare, pattern: "a/{id}" }, null);
    const before = await r.innerVerbs.get?.("a/{id}", "v");
    assert.ok(before, "seeded");
    await assertProblem(
      await putCode(r, "/a/%7Bid%7D:v", { as: "alice", src: NEW }),
      400,
      "invalid-input",
    );
    assert.deepEqual(await r.innerVerbs.get?.("a/{id}", "v"), before);
  });

  it("PUT code over a gated record with no owner is 400 and keeps the record", async () => {
    const r = await ready({ configured: false });
    assert.equal((await dep(r)).status, 201);
    const rec = (await verbRecord(r)) as NonNullable<Awaited<ReturnType<typeof verbRecord>>>;
    const { version: v, ...bare } = rec;
    await r.innerVerbs.put?.({ ...bare, owner: null }, v);
    const before = await verbRecord(r);
    await assertProblem(await putCode(r, PATH, { as: null, src: NEW }), 400, "invalid-input");
    assert.deepEqual(await verbRecord(r), before);
  });

  it("a reference the owner deleted refuses the replacement with secret-denied", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const gone = await r.call("DELETE", `/secrets${REF}`, { as: "alice", root: true });
    assert.equal(gone.status, 204);
    await assertProblem(await putCode(r, PATH, { as: "alice", src: NEW }), 403, "secret-denied");
  });
});

describe("warnings for a shared secret (H§http-webhooks)", () => {
  const warningsOf = async (res: Response) =>
    ((await res.json()) as { warnings?: unknown }).warnings;

  it("a reference that lists two routes carries a warning in a warnings array of strings", async () => {
    const r = whRig();
    await putRef(r, {
      verifiers: listing({ route: ROUTE, owner: "alice" }, { route: "c/d:w", owner: "alice" }),
    });
    const res = await dep(r);
    assert.equal(res.status, 201);
    const w = await warningsOf(res);
    assert.ok(
      Array.isArray(w) && w.length > 0 && w.every((x) => typeof x === "string"),
      JSON.stringify(w),
    );
    assert.ok(
      (w as string[]).some(
        (x) => /once at each listed route/.test(x) && /one secret per route/.test(x),
      ),
      JSON.stringify(w),
    );
  });

  it("a reference that lists one route twice carries none: routes are counted, not entries", async () => {
    const r = whRig();
    await putRef(r, {
      verifiers: listing({ route: ROUTE, owner: "alice" }, { route: ROUTE, owner: "bob" }),
    });
    const res = await dep(r);
    assert.equal(res.status, 201, await res.clone().text());
    const w = await warningsOf(res);
    assert.ok(w === undefined || (Array.isArray(w) && w.length === 0), JSON.stringify(w));
  });

  it("a reference that lists one route carries none", async () => {
    const r = await ready();
    const res = await dep(r);
    assert.equal(res.status, 201, await res.clone().text());
    const w = await warningsOf(res);
    assert.ok(w === undefined || (Array.isArray(w) && w.length === 0), JSON.stringify(w));
  });
});

describe("the secret-* codes are the server's alone while webhooks is set", () => {
  for (const code of ["secret-denied", "secret-not-bound", "secret-too-short"]) {
    it("a verb that returns " + code + " gets 422 invalid-input naming it", async () => {
      const r = whRig();
      const put = await deploy(r, "a:v", {
        as: "alice",
        query: "exec=public",
        src: prog(["err", code, "forged", false]),
      });
      assert.equal(put.status, 201, await put.clone().text());
      const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
      const b = await assertProblem(res, 422, "invalid-input");
      assert.match(String(b.detail), new RegExp(code));
    });
  }
});

// A runner whose validate refuses the source "bad" and records every source it is asked about, so a test can tell a
// refusal that came from VALIDATE from one that never reached it.
function validating(r: ReturnType<typeof whRig>) {
  const seen: string[] = [];
  const BAD = "bad";
  Object.assign(r.runner, {
    validate(src: string) {
      seen.push(src);
      return Promise.resolve(
        src === BAD
          ? { ok: false, error: { code: "syntax-error", message: "nope", minted: true } }
          : { ok: true },
      );
    },
  });
  return { seen, BAD };
}

describe("order: item 1's request checks, then validate, then the secret checks (items 2 to 4)", () => {
  const secretFaults: [string, (r: ReturnType<typeof whRig>) => Promise<unknown>, object][] = [
    ["an unbound reference", (r) => putRef(r, { verifiers: [] }), {}],
    ["an absent reference", async () => undefined, {}],
    [
      "an absent reference under another prefix",
      async () => undefined,
      { over: { verify_secret: "/other/db" } },
    ],
    ["a key under the floor", (r) => putRef(r, { value: "a".repeat(15) }), {}],
  ];
  for (const [name, setup, over] of secretFaults) {
    it("bad source plus " + name + " is 422 invalid-source, and no key was resolved", async () => {
      const r = whRig();
      const v = validating(r);
      await setup(r);
      const b = await refused(r, await dep(r, { ...over, src: v.BAD }), 422, "invalid-source");
      assert.match(String(b.detail), /nope/);
      assert.deepEqual(v.seen, [v.BAD], "validate was asked, so the refusal is its own");
      assert.ok(!r.b.ops.some((o) => o.op === "resolve"), "the key was never read");
    });
  }

  it("valid source plus an unbound reference is 403 secret-not-bound, after validate ran", async () => {
    const r = whRig();
    const v = validating(r);
    await putRef(r, { verifiers: [] });
    await refused(r, await dep(r), 403, "secret-not-bound");
    assert.equal(v.seen.length, 1, "validate was asked before the secret refusal");
  });

  it("a request-only violation plus bad source is item 1's 400, and validate is not asked", async () => {
    const r = whRig();
    const v = validating(r);
    await putRef(r, { verifiers: [] });
    const b = await refused(
      r,
      await dep(r, { over: { exec: "owner" }, src: v.BAD }),
      400,
      "invalid-input",
    );
    assert.match(String(b.detail), /exec=public/);
    assert.deepEqual(v.seen, [], "item 1 refused before validate");
  });

  it("a replacement with bad source and a removed verifiers entry is 422, by PUT code and by redeploy", async () => {
    const r = whRig();
    const v = validating(r);
    await putRef(r);
    assert.equal((await dep(r)).status, 201);
    await putRef(r, { verifiers: [] });
    const before = await verbRecord(r);
    const seenBefore = v.seen.length;
    for (const res of [
      await putCode(r, PATH, { as: "alice", src: v.BAD }),
      await deploy(r, ROUTE, { as: "alice", query: "exec=public", src: v.BAD }),
    ]) {
      await assertProblem(res, 422, "invalid-source");
    }
    assert.equal(v.seen.length, seenBefore + 2, "validate was asked for each");
    assert.deepEqual(await verbRecord(r), before, "the record is unchanged");
  });
});

describe("verify=none (item 3 and the clearing rule)", () => {
  const none = { verify: "none", verify_secret: undefined };

  it("on a verb with no gate it is a no-op: 200, and the record is what a plain redeploy writes", async () => {
    const a = whRig();
    assert.equal((await plain(a)).status, 201);
    const base = await deploy(a, ROUTE, {
      as: "alice",
      kind: "action",
      query: "http=true&exec=public",
      src: NEW,
    });
    assert.equal(base.status, 200, await base.clone().text());
    const b = whRig();
    assert.equal((await plain(b)).status, 201);
    const res = await dep(b, { over: { ...none }, src: NEW });
    assert.equal(res.status, 200, await res.clone().text());
    const [ra, rb] = [await verbRecord(a), await verbRecord(b)];
    assert.equal(storedVerify(rb), undefined, "no gate was written");
    assert.deepEqual(rb?.declarations, ra?.declarations);
    assert.deepEqual(rb?.policy, ra?.policy);
    assert.equal(rb?.owner, ra?.owner);
  });

  it("on a first deployment it is a no-op too: 201 with no gate", async () => {
    const r = whRig();
    const res = await dep(r, { over: { ...none } });
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(storedVerify(await verbRecord(r)), undefined);
  });

  for (const [name, gated] of [
    ["a verb with no gate", false],
    ["a gated verb", true],
  ] as const) {
    it("with verify_secret as well it is 400 naming verify_secret, on " + name, async () => {
      const r = await ready();
      assert.equal((gated ? await dep(r) : await plain(r)).status, 201);
      const before = await verbRecord(r);
      const res = await dep(r, { over: { verify: "none" } });
      const b = await assertProblem(res, 400, "invalid-input");
      assert.ok(errParam(b)?.includes("verify_secret"), JSON.stringify(b));
      assert.deepEqual(await verbRecord(r), before, "nothing was written");
    });
  }

  it("on a gated verb it clears the scheme, the reference and the HTTP declaration together", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    assert.ok(storedVerify(await verbRecord(r)), "the control: the gate is there");
    const res = await deploy(r, ROUTE, { as: "alice", query: "verify=none&exec=public", src: NEW });
    assert.equal(res.status, 200, await res.clone().text());
    const rec = await verbRecord(r);
    const decl = (rec?.declarations ?? {}) as { httpVerb?: unknown };
    assert.equal(storedVerify(rec), undefined, "the scheme and the reference are gone");
    assert.equal(decl.httpVerb, undefined, "http=true went with them");
    const meta = await metaOf(r);
    assert.equal(meta.httpVerb, undefined);
    assert.ok(!JSON.stringify(meta).includes("github"));
  });
});

describe("a stored reference policy that does not parse", () => {
  const rig = () => {
    const bad = { on: false };
    const r = whRig({
      objects: (inner) => ({
        ...inner,
        getObject: async (p, o) => {
          const got = await inner.getObject(p, o);
          return bad.on && p === `/@secrets${REF}` && got
            ? { ...got, policy: { read: [42] } }
            : got;
        },
      }),
    });
    return { r, bad };
  };

  it("a deploy is 503 unavailable, a server fault and not a secret refusal, and nothing deploys", async () => {
    const { r, bad } = rig();
    await putRef(r);
    bad.on = true;
    await refused(r, await dep(r), 503, "unavailable");
  });

  it("a replacement that keeps the gate is 503 unavailable and keeps the record", async () => {
    const { r, bad } = rig();
    await putRef(r);
    assert.equal((await dep(r)).status, 201);
    bad.on = true;
    const before = await verbRecord(r);
    await assertProblem(await putCode(r, PATH, { as: "alice", src: NEW }), 503, "unavailable");
    assert.deepEqual(await verbRecord(r), before);
  });
});

describe("a replacement that keeps the gate names what it kept", () => {
  const keptOf = async (res: Response) => ((await res.json()) as { kept?: unknown }).kept;

  it("a redeploy that omits verify, verify_secret and http answers kept: [http, verify, verify_secret]", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const res = await deploy(r, ROUTE, { as: "alice", query: "exec=public", src: NEW });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await keptOf(res), ["http", "verify", "verify_secret"]);
  });

  it("a redeploy that re-supplies http names only verify and verify_secret", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const res = await deploy(r, ROUTE, { as: "alice", query: "http=true&exec=public", src: NEW });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await keptOf(res), ["verify", "verify_secret"]);
  });

  it("a PUT of the code answers it too", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const res = await putCode(r, PATH, { as: "alice", src: NEW });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await keptOf(res), ["http", "verify", "verify_secret"]);
  });

  it("a deployment that sets verify itself, and a plain one, carry no kept member", async () => {
    const r = await ready();
    const first = await dep(r);
    assert.equal(first.status, 201);
    assert.equal(await keptOf(first), undefined);
    const again = await dep(r, { src: NEW });
    assert.equal(again.status, 200);
    assert.equal(await keptOf(again), undefined);
    const p = whRig();
    assert.equal(await keptOf(await plain(p)), undefined);
  });

  it("the answer names the members and never the reference or the key", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const text = await (
      await deploy(r, ROUTE, { as: "alice", query: "exec=public", src: NEW })
    ).text();
    assert.ok(!text.includes(REF) && !text.includes(KEY) && !text.includes("acceptedBy"));
  });
});

// A redeploy that keeps the gate keeps the HTTP declaration, whose produces list must still lead with the verb's own
// produces type (H§http-content-type).
describe("a replacement that keeps the gate rebuilds the produces list", () => {
  const redeploy = (r: ReturnType<typeof whRig>, q: Record<string, string> = {}, as = "alice") =>
    deploy(r, ROUTE, { as, query: query({ exec: "public", ...q }), src: NEW });
  const httpVerbOf = async (r: ReturnType<typeof whRig>) =>
    (await metaOf(r)).httpVerb as Record<string, unknown>;
  const storedHttp = async (r: ReturnType<typeof whRig>) =>
    (await verbRecord(r))?.declarations.httpVerb as Record<string, unknown>;
  // A record another host wrote, made by overwriting members of the stored httpVerb.
  const foreign = async (r: ReturnType<typeof whRig>, change: Record<string, unknown>) => {
    const rec = (await verbRecord(r)) as NonNullable<Awaited<ReturnType<typeof verbRecord>>>;
    const { version: v, ...bare } = rec;
    const decl = rec.declarations as Record<string, unknown>;
    const hv = { ...(decl.httpVerb as object), ...change };
    await r.innerVerbs.put?.({ ...bare, declarations: { ...decl, httpVerb: hv } }, v);
    for (const [k, want] of Object.entries(change)) {
      assert.deepEqual((await storedHttp(r))[k], want, "the foreign member was written");
    }
  };

  // [name, first deployment's parameters, redeploy's parameters, kept list after]
  const lists: [string, Record<string, string>, Record<string, string>, string[]][] = [
    [
      "a stated type replaces the old one",
      { produces: "text/plain" },
      { produces: "application/json" },
      ["application/json"],
    ],
    [
      "a script that states none leads with application/json",
      { produces: "text/plain" },
      {},
      ["application/json"],
    ],
    [
      "the http_produces types stay behind the new type",
      { produces: "text/plain", http_produces: "text/html,application/xml" },
      { produces: "application/json" },
      ["application/json", "text/html", "application/xml"],
    ],
    [
      "a new type already among them moves to the front once, compared by essence",
      { produces: "text/plain", http_produces: "application/xml,TEXT/HTML;level=1" },
      { produces: "Text/Html; charset=utf-8" },
      ["Text/Html; charset=utf-8", "application/xml"],
    ],
  ];
  for (const [name, first, second, want] of lists) {
    it(name, async () => {
      const r = await ready();
      assert.equal((await dep(r, { over: first })).status, 201);
      const res = await redeploy(r, second);
      assert.equal(res.status, 200, await res.clone().text());
      const meta = await metaOf(r);
      assert.equal(meta.produces, second.produces ?? "application/json");
      assert.deepEqual((meta.httpVerb as Record<string, unknown>).produces, want);
    });
  }

  // [name, first deployment's parameters, [bare redeploy's produces (null: none), list after]...]
  const series: [string, Record<string, string>, [string | null, string[]][]][] = [
    [
      "a type that one redeploy leads with is still declared after the next",
      { produces: "text/plain", http_produces: "application/json" },
      [
        [null, ["application/json"]],
        ["text/plain", ["text/plain", "application/json"]],
      ],
    ],
    [
      "a type named in both produces and http_produces outlasts another produces",
      { produces: "text/plain", http_produces: "text/plain" },
      [
        ["application/json", ["application/json", "text/plain"]],
        ["text/html", ["text/html", "text/plain"]],
        [null, ["application/json", "text/plain"]],
      ],
    ],
  ];
  for (const [name, first, steps] of series) {
    it(name, async () => {
      const r = await ready();
      assert.equal((await dep(r, { over: first })).status, 201);
      for (const [i, [produces, want]] of steps.entries()) {
        const res = await redeploy(r, produces === null ? {} : { produces });
        assert.equal(res.status, 200, await res.clone().text());
        const hv = (await metaOf(r)).httpVerb as Record<string, unknown>;
        assert.deepEqual(hv.produces, want, `redeploy ${i + 1}`);
      }
      // After the lists, so a lost type is what a failure reports.
      assert.deepEqual((await storedHttp(r)).httpProduces, first.http_produces?.split(","));
    });
  }

  it("httpProduces is stored as sent and no answer, discovery or meta shows it", async () => {
    const r = await ready();
    const sent = "TEXT/Plain;charset=utf-8,image/png,text/plain";
    const made = await dep(r, { over: { produces: "text/plain", http_produces: sent } });
    assert.equal(made.status, 201, await made.clone().text());
    const hv = await storedHttp(r);
    assert.deepEqual(hv.httpProduces, sent.split(","));
    assert.deepEqual(hv.produces, ["text/plain", "image/png"]);

    const answers: [string, string][] = [["the deploy answer", await made.text()]];
    for (const [what, res] of [
      ["the bare redeploy answer", await redeploy(r, { produces: "text/plain" })],
      ["the PUT code answer", await putCode(r, PATH, { as: "alice", src: NEW })],
    ] as [string, Response][]) {
      assert.equal(res.status, 200, await res.clone().text());
      answers.push([what, await res.text()]);
    }
    assert.deepEqual((await storedHttp(r)).httpProduces, sent.split(","), "still stored");
    const shown = {
      discovery: member(await entryFor(r, ROUTE, "alice"), "httpVerb"),
      meta: await httpVerbOf(r),
    };
    for (const [what, v] of Object.entries(shown)) {
      assert.deepEqual(
        (v as { produces?: unknown } | undefined)?.produces,
        ["text/plain", "image/png"],
        `${what} shows the declaration`,
      );
      answers.push([what, JSON.stringify(v)]);
    }
    answers.push(["the whole meta document", JSON.stringify(await metaOf(r))]);
    for (const [what, text] of answers) assert.ok(!text.includes("httpProduces"), what);
  });

  it("a deployment without http_produces stores no httpProduces, over one that had it", async () => {
    const r = await ready();
    const first = { produces: "text/plain", http_produces: "text/html" };
    assert.equal((await dep(r, { over: first })).status, 201);
    assert.equal((await redeploy(r, { http: "true", produces: "text/plain" })).status, 200);
    assert.ok(!("httpProduces" in (await storedHttp(r))));
    assert.equal((await redeploy(r, { produces: "application/json" })).status, 200);
    const hv = await storedHttp(r);
    assert.ok(!("httpProduces" in hv));
    assert.deepEqual(hv.produces, ["application/json"]);
  });

  // The stored list names text/csv in every row, so reading extras out of it shows.
  const merged = ["application/json", "text/csv"];
  const records: [string, Record<string, unknown>, string[], string[] | undefined][] = [
    [
      "a non-string and a server-only type are left out",
      { produces: merged, httpProduces: [7, "TEXT/Event-Stream; x=1", "text/html"] },
      ["text/plain", "text/html"],
      ["text/html"],
    ],
    [
      "an httpProduces that is not an array counts as none",
      { produces: merged, httpProduces: "text/html" },
      ["text/plain"],
      undefined,
    ],
    [
      "a record without httpProduces has no extras",
      { produces: merged },
      ["text/plain"],
      undefined,
    ],
  ];
  for (const [name, change, list, carried] of records) {
    it(`a foreign record: ${name}`, async () => {
      const r = await ready();
      assert.equal((await dep(r)).status, 201);
      await foreign(r, change);
      const res = await redeploy(r, { produces: "text/plain" });
      assert.equal(res.status, 200, await res.clone().text());
      const hv = await storedHttp(r);
      assert.deepEqual(hv.produces, list);
      assert.deepEqual(hv.httpProduces, carried);
    });
  }

  it("the rest of the declaration and the kept answer survive the rebuild", async () => {
    const r = await ready();
    const first = { produces: "text/plain", request_headers: "accept" };
    assert.equal((await dep(r, { over: first })).status, 201);
    const res = await redeploy(r, { produces: "application/json" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(((await res.json()) as { kept?: unknown }).kept, [
      "http",
      "verify",
      "verify_secret",
    ]);
    assert.deepEqual((await verbRecord(r))?.declarations.httpVerb, {
      requestHeaders: ["accept"],
      requestQuery: [],
      produces: ["application/json"],
      redirects: "none",
      verify: { scheme: "github", secret: REF, acceptedBy: "alice" },
    });
  });

  it("PUT code after a redeploy keeps the declaration, httpProduces included", async () => {
    const r = await ready();
    const first = { produces: "text/plain", http_produces: "text/html" };
    assert.equal((await dep(r, { over: first })).status, 201);
    assert.equal((await redeploy(r, { produces: "application/json" })).status, 200);
    const before = (await verbRecord(r))?.declarations;
    assert.equal((await putCode(r, PATH, { as: "alice", src: NEW })).status, 200);
    assert.deepEqual((await verbRecord(r))?.declarations, before);
    assert.deepEqual((await storedHttp(r)).httpProduces, ["text/html"]);
  });

  it("a redeploy with http=true takes the list from its own parameters alone", async () => {
    const r = await ready();
    const first = { produces: "text/plain", http_produces: "text/html" };
    assert.equal((await dep(r, { over: first })).status, 201);
    assert.equal((await redeploy(r, { http: "true", produces: "application/json" })).status, 200);
    assert.deepEqual((await httpVerbOf(r)).produces, ["application/json"]);
  });

  it("a component that states none leads with application/octet-stream", async () => {
    const r = wasmRig({
      secrets: { backend: backendOf() },
      webhooks: { ledger: durableLedger() },
    });
    await putRef(r);
    const first = { ...GATED, produces: "text/plain" };
    const made = await deployWasm(r, ROUTE, { query: query(first) });
    assert.equal(made.status, 201, await made.clone().text());
    const res = await deployWasm(r, ROUTE, { query: "exec=public" });
    assert.equal(res.status, 200, await res.clone().text());
    const hv = (await metaOf(r)).httpVerb as { produces?: unknown } | undefined;
    assert.deepEqual(hv?.produces, ["application/octet-stream"]);
  });

  it("a delivery whose verb sets the new type is answered, not refused", async () => {
    const r = pipeRig();
    await putRef(r as unknown as Parameters<typeof putRef>[0]);
    assert.equal((await dep(r, { over: { produces: "text/plain" } })).status, 201);
    const bare = await deploy(r, ROUTE, {
      as: "alice",
      query: "exec=public&produces=application/json",
      src: NEW,
    });
    assert.equal(bare.status, 200, await bare.clone().text());
    let set = 0;
    r.run((_o, c) => {
      const res = (c.opts.imports as { response: { setContentType(t: string): void } }).response;
      set++;
      res.setContentType("application/json");
      return "ok";
    });
    const out = await send(r);
    assert.equal(set, 1, "the verb set its content type");
    assert.equal(out.status, 200, await out.clone().text());
    assert.equal(out.headers.get("content-type"), "application/json");
  });

  // Only the server sends these types (H§http-content-type), and a bare redeploy's produces is the verb's own.
  const serverOnly = [
    "application/problem+json",
    "application/problem+xml",
    "text/event-stream",
    "Application/Problem+JSON; charset=utf-8",
    "TEXT/Event-Stream",
  ];
  for (const type of serverOnly) {
    it("produces=" + type + " is 400 naming produces and keeps the record", async () => {
      const r = await ready();
      assert.equal((await dep(r)).status, 201);
      const before = await verbRecord(r);
      const b = await assertProblem(await redeploy(r, { produces: type }), 400, "invalid-input");
      assert.ok(errParam(b)?.includes("produces"), JSON.stringify(b));
      assert.deepEqual(await verbRecord(r), before, "nothing was written");
    });
  }

  // No exec here: only the owner may send it, and the refusal asked about is the one about authority.
  it("a write-grantee is refused 403 for a server-only type and learns nothing of the record", async () => {
    // Strict binding refuses a non-owner on its own, which would hide the order of the owner rule and this check.
    const r = await ready({ objectBinding: "implicit" });
    assert.equal((await dep(r)).status, 201);
    await bobMayWrite(r);
    const before = await verbRecord(r);
    const res = await deploy(r, ROUTE, {
      as: "bob",
      query: query({ produces: "application/problem+json" }),
      src: NEW,
    });
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual(await verbRecord(r), before);
  });
});

// restactd writes paths without a leading slash and this core's object paths have one, so both spellings name one secret;
// the stored declaration keeps the slash form.
describe("a verify_secret without a leading slash names the same reference", () => {
  const bare = REF.slice(1);
  const both: [string, (p: string) => string][] = [
    ["slash form", (p) => p],
    ["slashless form", (p) => p.replace(/^\//, "")],
  ];

  for (const scheme of SCHEMES) {
    it(scheme + " deploys 201 as the slash form does and stores the slash form", async () => {
      const r = await ready();
      const res = await dep(r, { over: { verify: scheme, verify_secret: bare } });
      assert.equal(res.status, 201, await res.clone().text());
      assert.deepEqual(storedVerify(await verbRecord(r)), {
        scheme,
        secret: REF,
        acceptedBy: "alice",
      });
      assert.ok(
        r.b.ops.some((o) => o.op === "resolve" && o.path === REF),
        "the key was resolved at the slash-form path",
      );
    });
  }

  it("a redeploy of the slashless form over the slash form is 200 and keeps one reference", async () => {
    const r = await ready();
    assert.equal((await dep(r)).status, 201);
    const res = await dep(r, { over: { verify_secret: bare } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(storedVerify(await verbRecord(r))?.secret, REF);
  });

  it("a signed delivery verifies against a verb deployed with the slashless form", async () => {
    const r = pipeRig();
    await putRef(r as unknown as Parameters<typeof putRef>[0]);
    const res = await dep(r, { over: { verify_secret: bare } });
    assert.equal(res.status, 201, await res.clone().text());
    const out = await send(r);
    assert.equal(out.status, 200, await out.clone().text());
    assert.equal(r.runs.length, 1, "the verb ran once");
  });

  const refusals: [string, string, (r: ReturnType<typeof whRig>) => Promise<void>, string][] = [
    ["absent", REF, async () => {}, "secret-denied"],
    [
      "unreadable",
      REF,
      (r) => putRef(r, { as: "bob", verifiers: listing({ route: ROUTE, owner: "alice" }) }),
      "secret-denied",
    ],
    ["not bound", REF, (r) => putRef(r, { verifiers: [] }), "secret-not-bound"],
    ["a short key", REF, (r) => putRef(r, { value: "a".repeat(15) }), "secret-too-short"],
  ];
  for (const [name, path, setup, code] of refusals) {
    for (const [form, spell] of both) {
      it(name + " is " + code + " in the " + form, async () => {
        const r = whRig();
        await setup(r);
        await refused(r, await dep(r, { over: { verify_secret: spell(path) } }), 403, code);
      });
    }
  }

  for (const secret of [
    "//vault/db",
    "vault//db",
    "vault/db/",
    "/",
    "@secrets/vault/db",
    "vault/db:v",
    "vault/{id}",
    "vault/d b",
  ]) {
    it(`${JSON.stringify(secret)} is no secret's name: 400 naming the parameter`, async () => {
      const r = await ready();
      const res = await dep(r, { over: { verify_secret: secret } });
      const b = await refused(r, res, 400, "invalid-input");
      assert.deepEqual(errParam(b), ["verify_secret"]);
    });
  }

  it("a redeploy that keeps the gate is unchanged", async () => {
    const r = await ready();
    assert.equal((await dep(r, { over: { verify_secret: bare } })).status, 201);
    const before = await verbRecord(r);
    const res = await deploy(r, ROUTE, { as: "alice", query: "exec=public", src: NEW });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(storedVerify(await verbRecord(r))?.secret, REF);
    assert.equal(storedVerify(await verbRecord(r))?.scheme, storedVerify(before)?.scheme);
  });
});

// Such a redeploy is of an HTTP verb, whatever it states, so the HTTP verb's checks judge it (#783).
describe("a replacement that keeps the gate is checked as an HTTP verb", () => {
  const calls = (route: string) => `calls=${encodeURIComponent(route)}`;
  const graphOf = async (r: ReturnType<typeof whRig>) =>
    (await verbRecord(r))?.declarations.callGraph;
  const target = async (r: ReturnType<typeof whRig>, kind: "action" | "function") => {
    assert.equal((await deploy(r, "t:go", { as: "alice", kind, src: NEW })).status, 201);
  };

  it("calls naming a deployed action is 400 invalid-call-graph with and without http=true, and keeps the record", async () => {
    const r = await ready();
    await target(r, "action");
    assert.equal((await dep(r)).status, 201);
    const before = await verbRecord(r);
    for (const q of ["exec=public", "http=true&exec=public"]) {
      const res = await deploy(r, ROUTE, { as: "alice", query: `${q}&${calls("t:go")}`, src: NEW });
      const b = await assertProblem(res, 400, "invalid-call-graph");
      assert.deepEqual(errParam(b), ["calls"], q);
      assert.deepEqual(await verbRecord(r), before, q);
    }
  });

  it("calls naming a function, or nothing yet, records a function edge", async () => {
    const r = await ready();
    await target(r, "function");
    assert.equal((await dep(r)).status, 201);
    for (const route of ["t:go", "none:yet"]) {
      const res = await deploy(r, ROUTE, {
        as: "alice",
        query: `exec=public&${calls(route)}`,
        src: NEW,
      });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(await graphOf(r), [{ verb: route, kind: "function" }]);
    }
  });

  it("a plain action's redeploy, and one that clears the gate, still record an action edge", async () => {
    const r = await ready();
    await target(r, "action");
    const q = calls("t:go");
    for (const status of [201, 200]) {
      const res = await deploy(r, ROUTE, { as: "alice", query: q, src: NEW });
      assert.equal(res.status, status, await res.clone().text());
      assert.deepEqual(await graphOf(r), [{ verb: "t:go", kind: "action" }]);
    }
    assert.equal((await dep(r)).status, 200);
    const cleared = await deploy(r, ROUTE, { as: "alice", query: `verify=none&${q}`, src: NEW });
    assert.equal(cleared.status, 200, await cleared.clone().text());
    assert.deepEqual(await graphOf(r), [{ verb: "t:go", kind: "action" }]);
  });

  const HTTP = ["rest-act:plugin/request@0.1.0", "rest-act:plugin/response@0.1.0"];
  const component = async () => {
    const r = wasmRig({
      secrets: { backend: backendOf() },
      webhooks: { ledger: durableLedger() },
      wasm: fakeWasm(() => envelope({ imports: [...IMPORTS, ...HTTP] })),
    });
    await putRef(r);
    return r;
  };
  const undeclared = async (res: Response) => {
    const b = await assertProblem(res, 400, "invalid-input");
    assert.match(String(b.detail), /request@0\.1\.0 but is deployed without the http parameter/);
    assert.deepEqual(errParam(b), ["http"]);
  };

  it("a component importing request and response is redeployed, by POST as by PUT code", async () => {
    const r = await component();
    const made = await deployWasm(r, ROUTE, { query: query(GATED) });
    assert.equal(made.status, 201, await made.clone().text());
    const res = await deployWasm(r, ROUTE, { query: "exec=public" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(((await res.json()) as { kept?: unknown }).kept, [
      "http",
      "verify",
      "verify_secret",
    ]);
    const rec = await verbRecord(r);
    assert.equal(storedVerify(rec)?.secret, REF);
    for (const i of HTTP)
      assert.ok(((rec?.declarations.imports ?? []) as string[]).includes(i.replace(/@.*/, "")), i);
    assert.equal((await putWasm(r, PATH)).status, 200);
  });

  it("the component is 400 naming http where no HTTP declaration is kept, and nothing is written", async () => {
    const r = await component();
    await undeclared(await deployWasm(r, ROUTE));
    assert.equal(await verbRecord(r), undefined, "a new route");
    // An HTTP verb with no gate keeps nothing on a POST.
    assert.equal((await plain(r)).status, 201);
    let before = await verbRecord(r);
    await undeclared(await deployWasm(r, ROUTE));
    assert.deepEqual(await verbRecord(r), before, "over an ungated HTTP verb");
    assert.equal((await dep(r)).status, 200);
    before = await verbRecord(r);
    await undeclared(await deployWasm(r, ROUTE, { query: "verify=none" }));
    await undeclared(await deployWasm(r, ROUTE, { query: "http=false" }));
    assert.deepEqual(await verbRecord(r), before, "over a gated verb");
    assert.deepEqual(r.artifacts?.calls ?? [], [], "no artifact put");
  });

  it("a caller who may not write is 403 before the component's http answer", async () => {
    const r = await component();
    assert.equal((await deployWasm(r, ROUTE, { query: query(GATED) })).status, 201);
    await assertProblem(await deployWasm(r, ROUTE, { as: "bob" }), 403, "forbidden");
  });
});
