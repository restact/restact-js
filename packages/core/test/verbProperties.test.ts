import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { isPrivate, ok, type Rig, seed, snapshot, varyHas } from "./dataPlane.helpers.ts";
import {
  allowOf,
  deploy,
  discovery,
  entryFor,
  member,
  policyOf,
  putCode,
  putPolicy,
  rig,
  SRC,
  SRC2,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

const dec = (b: Uint8Array) => new TextDecoder().decode(b);

async function deployed(over: Parameters<typeof rig>[0] = {}) {
  const r = rig(over);
  assert.equal((await deploy(r, "animals/dogs/fido:noise", { as: "alice" })).status, 201);
  return r;
}

describe("a 404 at a verb path is private and varies on identity (draft l.866-875)", () => {
  // Each of these is a 404 on an empty registry. The answer can depend on the caller once verbs are
  // routed, so a shared cache must not replay one caller's to another.
  const probes: [string, string, unknown?][] = [
    ["GET", "/pets/fido:noise"],
    ["GET", "/pets/fido:noise/code"],
    ["GET", "/pets/fido:noise/meta"],
    ["GET", "/pets/fido:noise/policy"],
    ["GET", "/pets/fido:noise/history"], // a property the core does not support
    ["PUT", "/pets/fido:noise/policy", { execute: "owner" }],
    ["DELETE", "/pets/fido:noise/code"],
    ["GET", "/:nothing"],
  ];
  for (const [method, path, body] of probes) {
    for (const who of ["alice", null] as const) {
      if (who === null && method !== "GET") continue; // an anonymous write is 401 first, not 404
      it(`${method} ${path} as ${who ?? "anonymous"}`, async () => {
        const r = rig({ identityFields: ["cookie"] });
        const res = await r.call(method, path, {
          ...(who ? { as: who } : {}),
          ...(body === undefined ? {} : { body }),
        });
        await assertProblem(res, 404, "not-found");
        assert.ok(isPrivate(res), "Cache-Control: private");
        assert.ok(
          varyHas(res, "authorization") && varyHas(res, "cookie"),
          "Vary on identity fields",
        );
      });
    }
  }

  it("a further /name after a verb property is 404, never 405, with the same fields (draft l.571-575)", async () => {
    const r = await deployed({ identityFields: ["cookie"] });
    for (const method of ["GET", "PUT", "POST", "DELETE"]) {
      const res = await r.call(method, `${VERB}/code/extra`, {
        as: "alice",
        ...(method === "GET" ? {} : { body: "x" }),
      });
      await assertProblem(res, 404, "not-found");
      assert.ok(isPrivate(res) && varyHas(res, "cookie"), method);
    }
  });

  it("the same GETs on a deployed verb are 200, so the 404s above are not an unrouted path", async () => {
    const r = await deployed();
    for (const p of ["/code", "/meta", "/policy"]) {
      assert.equal((await r.call("GET", `${VERB}${p}`, { as: "alice" })).status, 200, p);
    }
  });
});

describe("a second :verb segment is 501 whatever the method (draft l.566-570)", () => {
  for (const method of ["GET", "PUT", "POST", "DELETE", "OPTIONS"]) {
    it(`${method} /a:b/c:d`, async () => {
      const r = await deployed();
      const res = await r.call(method, `${VERB}/pets:other`, {
        as: "alice",
        ...(method === "GET" ? {} : { body: "x" }),
      });
      await assertProblem(res, 501, "unsupported-feature");
    });
  }

  it("is refused before authentication's 401 for the anonymous (order step 2 before 3)", async () => {
    const r = rig();
    await assertProblem(
      await r.call("PUT", "/animals/dogs/fido:noise/pets:other", { body: "x" }),
      501,
      "unsupported-feature",
    );
  });

  it("an @ or dot segment is refused 400 first (order step 1 before 2)", async () => {
    const r = rig();
    await assertProblem(await r.call("GET", "/@x/a:b/c:d"), 400, "invalid-input");
  });
});

describe("GET /v1/<verb>/code", () => {
  it("returns the source as uploaded, labelled with its language, to a caller the policy admits", async () => {
    const r = await deployed();
    const res = await r.call("GET", `${VERB}/code`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.equal(await res.text(), SRC);
  });

  it("is 403 forbidden to a caller the read action excludes, and discloses no source", async () => {
    const r = await deployed();
    assert.ok(ok(await putPolicy(r, VERB, { read: ["owner"] })));
    for (const who of ["bob", null] as const) {
      const res = await r.call("GET", `${VERB}/code`, who ? { as: who } : {});
      const b = await assertProblem(res, 403, "forbidden");
      assert.doesNotMatch(JSON.stringify(b), /woof/);
    }
    assert.equal(await (await r.call("GET", `${VERB}/code`, { as: "alice" })).text(), SRC);
  });
});

describe("GET /v1/<verb>/meta", () => {
  it("describes the verb as the discovery entry does, to a caller who may read it", async () => {
    const r = await deployed();
    const res = await r.call("GET", `${VERB}/meta`, { as: "bob" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /json/);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(member(body, "name"), "noise");
    assert.equal(member(body, "kind"), "action");
  });

  it("is 403 to a caller the read action excludes", async () => {
    const r = await deployed();
    await putPolicy(r, VERB, { read: ["owner"] });
    await assertProblem(await r.call("GET", `${VERB}/meta`, { as: "bob" }), 403, "forbidden");
  });
});

describe("PUT /v1/<verb>/code", () => {
  it("creates a verb that is not yet defined, the writer its owner (ADR 0005 step 3)", async () => {
    const r = rig();
    const res = await putCode(r, VERB, { as: "alice" });
    assert.equal(res.status, 201);
    assert.equal((await stored(r))[0]?.owner, "alice");
    assert.equal((await policyOf(r, VERB)).owner, "alice");
  });

  it("replaces the code and keeps owner, policy and declarations", async () => {
    const r = rig();
    await deploy(r, "animals/dogs/fido:noise", {
      as: "alice",
      kind: "function",
      query: "exec=owner&description=hi",
    });
    const before = await policyOf(r, VERB);
    assert.ok(ok(await putCode(r, VERB, { as: "alice", src: SRC2 })));
    assert.deepEqual(await policyOf(r, VERB), before);
    const e = await entryFor(r, "animals/dogs/fido:noise", "alice");
    assert.equal(member(e, "kind"), "function");
    assert.equal(member(e, "description"), "hi");
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC2);
  });

  it("is refused 403 to a caller without write who may read the object, 401 to the anonymous, and writes nothing", async () => {
    const r = await deployed();
    await assertProblem(await putCode(r, VERB, { as: "bob", src: "evil" }), 403, "forbidden");
    await assertProblem(await putCode(r, VERB, { src: "evil" }), 401, "unauthorized");
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });

  it("is allowed to a write-grantee, who does not become the owner", async () => {
    const r = await deployed();
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    assert.ok(ok(await putCode(r, VERB, { as: "bob", src: SRC2 })));
    assert.equal((await policyOf(r, VERB)).owner, "alice");
    assert.equal((await stored(r))[0]?.owner, "alice");
  });

  it("a creator racing another gets one winner, as POST /v1/modules does", async () => {
    const r = rig();
    const [a, b] = await Promise.all([
      putCode(r, VERB, { as: "alice" }),
      putCode(r, VERB, { as: "bob", src: SRC2 }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 403]);
  });
});

describe("DELETE /v1/<verb>/code", () => {
  it("removes the verb for its owner, and the next create is a new resource with a new owner and default policy", async () => {
    const r = await deployed();
    await putPolicy(r, VERB, { read: ["sub:bob"], execute: ["owner"] });
    assert.ok(ok(await r.call("DELETE", `${VERB}/code`, { as: "alice" })));
    assert.deepEqual(await stored(r), []);
    assert.equal((await r.call("GET", `${VERB}/meta`, { as: "alice" })).status, 404);
    // draft l.1466-1468: the new resource inherits nothing of the old one's ownership or policy
    assert.equal(
      (await deploy(r, "animals/dogs/fido:noise", { as: "bob", src: SRC2 })).status,
      201,
    );
    const p = await policyOf(r, VERB, "bob");
    assert.equal(p.owner, "bob");
    assert.deepEqual(p.read, ["public"]);
    assert.deepEqual(p.execute, ["public"]);
  });

  it("is refused 403 to a non-owner who may read the object, including one the policy lets write, and removes nothing", async () => {
    // A write-grantee that could delete could then re-create the route as its owner: the seizure of
    // draft l.1937-1943. Owner-only is restactd's ADR-0060 reading; the draft is silent on the action.
    const r = await deployed();
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    for (const who of ["bob", "carol"]) {
      await assertProblem(await r.call("DELETE", `${VERB}/code`, { as: who }), 403, "forbidden");
    }
    await assertProblem(await r.call("DELETE", `${VERB}/code`), 401, "unauthorized");
    assert.equal((await stored(r)).length, 1);
  });

  it("404 on a verb that is not deployed", async () => {
    const r = rig();
    await assertProblem(await r.call("DELETE", `${VERB}/code`, { as: "alice" }), 404, "not-found");
  });
});

describe("PUT /v1/<verb>/policy (draft Simple profile)", () => {
  it("a partial body keeps every action it omits (draft l.1421-1426)", async () => {
    const r = await deployed();
    const res = await putPolicy(r, VERB, { execute: "owner" });
    assert.ok(ok(res));
    const p = await policyOf(r, VERB);
    assert.deepEqual(p.execute, ["owner"]);
    assert.deepEqual(p.read, ["public"]);
    assert.deepEqual(p.write, ["owner"]);
    assert.equal(p.owner, "alice");
  });

  it("accepts an owner equal to the current one, so a client can write back what it read", async () => {
    const r = await deployed();
    await putPolicy(r, VERB, { read: ["sub:bob"] });
    const read = (await (await r.call("GET", `${VERB}/policy`, { as: "alice" })).json()) as object;
    assert.ok(ok(await putPolicy(r, VERB, read)));
    assert.deepEqual((await policyOf(r, VERB)).read, ["sub:bob"]);
  });

  it("refuses an owner naming anyone else 403 (a caller who may read the object) and applies nothing else of the body", async () => {
    const r = await deployed();
    const before = await policyOf(r, VERB);
    await assertProblem(
      await putPolicy(r, VERB, { owner: "bob", execute: "owner" }),
      403,
      "forbidden",
    );
    assert.deepEqual(await policyOf(r, VERB), before);
  });

  it("refuses a present owner that is not a string 400 and applies nothing", async () => {
    const r = await deployed();
    const before = await policyOf(r, VERB);
    for (const owner of [123, null, ["alice"]]) {
      await assertProblem(
        await putPolicy(r, VERB, { owner, execute: "owner" }),
        400,
        "invalid-input",
      );
    }
    assert.deepEqual(await policyOf(r, VERB), before);
  });

  for (const [name, body] of [
    ["an unknown matcher", { execute: ["frob:x"] }],
    ["an empty matcher value", { execute: ["role:"] }],
    [
      "a deny rule, which the core does not enforce (draft l.1432-1437)",
      { deny: { read: ["sub:bob"] } },
    ],
    ["a member outside the profile", { frobnicate: "public" }],
    ["prop:, refused in verb policy (draft l.1346)", { read: ["prop:owner"] }],
    ["a non-object body", ["public"]],
  ] as const) {
    it(`refuses ${name} 400 and stores nothing`, async () => {
      const r = await deployed();
      const before = await policyOf(r, VERB);
      await assertProblem(await putPolicy(r, VERB, body), 400, "invalid-input");
      assert.deepEqual(await policyOf(r, VERB), before);
    });
  }

  it("refuses a body that is not JSON 400 and one labelled otherwise 415", async () => {
    const r = await deployed();
    const bad = await r.call("PUT", `${VERB}/policy`, { as: "alice", body: "{" });
    await assertProblem(bad, 400, "invalid-input");
    const labelled = await r.call("PUT", `${VERB}/policy`, {
      as: "alice",
      body: "{}",
      headers: { "content-type": "text/plain" },
    });
    await assertProblem(labelled, 415, "invalid-input");
  });

  it("is manage, which is the owner alone: a write-grantee and a stranger who may read the object are 403, the anonymous 401", async () => {
    const r = await deployed();
    await putPolicy(r, VERB, { write: ["sub:bob"] });
    const before = await policyOf(r, VERB);
    for (const who of ["bob", "carol"]) {
      await assertProblem(await putPolicy(r, VERB, { read: "public" }, who), 403, "forbidden");
    }
    await assertProblem(await r.call("PUT", `${VERB}/policy`, { body: {} }), 401, "unauthorized");
    assert.deepEqual(await policyOf(r, VERB), before);
  });

  it("is 404 on a verb that is not deployed, never a create", async () => {
    const r = rig();
    await assertProblem(await putPolicy(r, VERB, { read: "public" }), 404, "not-found");
    assert.deepEqual(await stored(r), []);
  });
});

describe("GET /v1/<verb>/policy", () => {
  it("is withheld, 403, from a caller the read action excludes", async () => {
    const r = await deployed();
    await putPolicy(r, VERB, { read: ["sub:bob"] });
    assert.equal((await r.call("GET", `${VERB}/policy`, { as: "bob" })).status, 200);
    await assertProblem(await r.call("GET", `${VERB}/policy`, { as: "carol" }), 403, "forbidden");
  });
});

describe("OPTIONS on verb-property paths (draft Discovery)", () => {
  it("lists the methods each supported property accepts in Allow", async () => {
    const r = await deployed();
    const code = allowOf(await r.call("OPTIONS", `${VERB}/code`));
    for (const m of ["GET", "PUT", "DELETE", "OPTIONS"]) assert.ok(code.has(m), `code: ${m}`);
    const policy = allowOf(await r.call("OPTIONS", `${VERB}/policy`));
    for (const m of ["GET", "PUT"]) assert.ok(policy.has(m), `policy: ${m}`);
    assert.ok(!policy.has("DELETE") && !policy.has("POST"));
    const meta = allowOf(await r.call("OPTIONS", `${VERB}/meta`));
    assert.ok(meta.has("GET"));
    assert.ok(!meta.has("PUT") && !meta.has("DELETE") && !meta.has("POST"));
  });

  it("answers without a credential, as the draft's security section says it may", async () => {
    const r = await deployed();
    const res = await r.call("OPTIONS", `${VERB}/code`);
    assert.ok(ok(res));
    assert.ok(allowOf(res).has("GET"));
  });

  it("is 404 on a property the core does not support", async () => {
    const r = await deployed();
    const res = await r.call("OPTIONS", `${VERB}/history`, { as: "alice" });
    await assertProblem(res, 404, "not-found");
    assert.ok(isPrivate(res));
  });

  it("leaves the write methods out of Allow on a read-only registry", async () => {
    const seed = rig();
    assert.equal((await deploy(seed, "animals/dogs/fido:noise", { as: "alice" })).status, 201);
    const ro = rig({
      verbs: (v) => ({ atomicConditional: true, list: v.list.bind(v), get: v.get.bind(v) }),
    });
    // The read-only core shares nothing with `seed`; out-of-band content is put in its own store.
    const [rec] = await stored(seed);
    const { version: _v, ...fresh } = rec as NonNullable<typeof rec>;
    await ro.innerVerbs.put?.(fresh, null);
    assert.equal(
      (await ro.call("GET", `${VERB}/code`)).status,
      200,
      "out-of-band verbs are served",
    );
    const a = allowOf(await ro.call("OPTIONS", `${VERB}/code`));
    assert.ok(a.has("GET"));
    assert.ok(!a.has("PUT") && !a.has("DELETE"));
  });
});

describe("methods a property does not take", () => {
  for (const [method, prop] of [
    ["PUT", "meta"],
    ["DELETE", "meta"],
    ["POST", "code"],
    ["DELETE", "policy"],
    ["POST", "policy"],
  ] as const) {
    it(`${method} .../${prop} is 405 with Allow`, async () => {
      const r = await deployed();
      const res = await r.call(method, `${VERB}/${prop}`, { as: "alice", body: "{}" });
      await assertProblem(res, 405, "method-not-allowed");
      assert.ok(allowOf(res).has("GET"));
    });
  }
});

describe("verb-property authority is read from the current policy, not a cache", () => {
  it("a narrowed read action takes effect on the next request", async () => {
    const r = await deployed();
    assert.equal((await r.call("GET", `${VERB}/code`, { as: "bob" })).status, 200);
    await putPolicy(r, VERB, { read: ["owner"] });
    assert.equal((await r.call("GET", `${VERB}/code`, { as: "bob" })).status, 403);
    await putPolicy(r, VERB, { read: ["sub:bob"] });
    assert.equal((await r.call("GET", `${VERB}/code`, { as: "bob" })).status, 200);
  });
});

// Draft §Refusing a caller who may not read (l.860-880): the object's read decision, not the verb's,
// decides whether a refusal is 403 or the answer for a path that holds no object.
describe("a verb act refused to a caller who may not read the object is answered as for no object (draft l.860-880)", () => {
  const OBJ = "/animals/dogs/fido";
  const opts = { identityFields: ["cookie"] };

  // What a client can see of an answer: status, problem identity, and the headers a cache or client keys on.
  async function shape(res: Response) {
    const b = (await res.json()) as Record<string, unknown>;
    return {
      status: res.status,
      type: b.type,
      title: b.title,
      code: b.restact_code ?? b.code,
      cc: res.headers.get("cache-control"),
      vary: res.headers.get("vary"),
      ct: res.headers.get("content-type"),
      www: res.headers.get("www-authenticate"),
    };
  }

  // A verb alice owns, on an object only alice may read.
  async function guarded() {
    const r = rig(opts);
    await seed(r.inner, OBJ, { owner: "alice", policy: { read: ["owner"] } });
    assert.equal((await deploy(r, "animals/dogs/fido:noise", { as: "alice" })).status, 201);
    return r;
  }

  type Act = [string, (r: Rig, who: string) => Promise<Response>];
  const acts: Act[] = [
    [
      "POST /modules replacing the verb",
      (r, who) => deploy(r, "animals/dogs/fido:noise", { as: who, src: "evil" }),
    ],
    ["PUT code", (r, who) => putCode(r, VERB, { as: who, src: "evil" })],
    ["PUT policy", (r, who) => putPolicy(r, VERB, { read: "public" }, who)],
    ["PUT policy restating $owner", (r, who) => putPolicy(r, VERB, { owner: who }, who)],
    ["DELETE code", (r, who) => r.call("DELETE", `${VERB}/code`, { as: who })],
  ];
  // The path of the same act with nothing stored. A create that would succeed there is not-found here
  // (l.873-880), which is what a DELETE at a free path answers.
  const freeCreates = new Set(["POST /modules replacing the verb", "PUT code"]);

  for (const [name, act] of acts) {
    it(`${name}: a stranger gets the free-path answer, and nothing is written`, async () => {
      const r = await guarded();
      const before = JSON.stringify(await stored(r));
      const objBefore = JSON.stringify(await r.inner.getObject(OBJ));
      const got = await act(r, "bob");
      const fresh = rig(opts);
      const want = freeCreates.has(name)
        ? await fresh.call("DELETE", `${VERB}/code`, { as: "bob" })
        : await act(fresh, "bob");
      assert.equal(want.status, 404, "the free-path answer is not-found");
      assert.deepEqual(await shape(got), await shape(want));
      assert.equal(JSON.stringify(await stored(r)), before, "the verb is unchanged");
      assert.equal(
        JSON.stringify(await r.inner.getObject(OBJ)),
        objBefore,
        "the object is unchanged",
      );
    });

    it(`${name}: a caller who may read the object still gets 403`, async () => {
      const r = rig(opts);
      await seed(r.inner, OBJ, { owner: "alice", policy: { read: ["public"] } });
      await deploy(r, "animals/dogs/fido:noise", { as: "alice" });
      await assertProblem(await act(r, "bob"), 403, "forbidden");
    });
  }

  it("the key is the object's read decision, not the verb's: a verb readable only by its owner still 403s a reader of the object", async () => {
    const r = rig(opts);
    await seed(r.inner, OBJ, { owner: "alice", policy: { read: ["public"] } });
    await deploy(r, "animals/dogs/fido:noise", { as: "alice" });
    await putPolicy(r, VERB, { read: ["owner"] });
    await assertProblem(await putCode(r, VERB, { as: "bob", src: "evil" }), 403, "forbidden");
  });
});

// Draft l.866-875: the non-reader rule changes the answer to a refusal; a request the caller is authorized to
// make proceeds whether or not the caller may read the object at the verb's path.
describe("an authorized verb act proceeds though the caller may not read the object (draft l.866-875)", () => {
  const hidden = { owner: "bob", policy: { read: ["owner"] } };
  const acts: [string, (r: Rig, who: string) => Promise<Response>][] = [
    ["PUT code", (r, who) => putCode(r, "/notes:sum", { as: who, src: SRC2 })],
    ["PUT policy", (r, who) => putPolicy(r, "/notes:sum", { execute: "owner" }, who)],
    ["DELETE code", (r, who) => r.call("DELETE", "/notes:sum/code", { as: who })],
    ["POST /modules replacing", (r, who) => deploy(r, "notes:sum", { as: who, src: SRC2 })],
  ];
  for (const [name, act] of acts) {
    it(`the verb's owner can ${name} after another caller creates a hidden /notes`, async () => {
      const r = rig();
      assert.equal((await deploy(r, "notes:sum", { as: "alice" })).status, 201);
      await seed(r.inner, "/notes", hidden);
      const res = await act(r, "alice");
      assert.ok(ok(res), `${name}: ${res.status}`);
      if (name === "DELETE code") assert.deepEqual(await stored(r), [], "deleted");
      else if (name !== "PUT policy") {
        assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC2, "took effect");
      } else assert.deepEqual((await policyOf(r, "/notes:sum")).execute, ["owner"]);
    });
  }

  for (const name of ["PUT code", "POST /modules replacing"]) {
    it(`a write-grantee who may not read the object can ${name}`, async () => {
      const r = rig();
      await deploy(r, "notes:sum", { as: "alice" });
      await putPolicy(r, "/notes:sum", { write: ["sub:carol"] });
      await seed(r.inner, "/notes", hidden);
      const act = acts.find((a) => a[0] === name)?.[1] as (r: Rig, w: string) => Promise<Response>;
      assert.ok(ok(await act(r, "carol")));
      assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC2);
    });
  }

  it("a wildcard pattern's verb is not frozen by a literal object named {id}", async () => {
    const r = rig();
    assert.equal((await deploy(r, "pets/{id}:feed", { as: "alice" })).status, 201);
    const made = await r.call("PUT", "/pets/%7Bid%7D", {
      as: "bob",
      body: { x: "1", $policy: { read: ["owner"] } },
    });
    assert.ok(ok(made), "bob created the literal {id} object");
    assert.ok(ok(await putPolicy(r, "/pets/%7Bid%7D:feed", { execute: "owner" }, "alice")));
    assert.ok(ok(await putCode(r, "/pets/%7Bid%7D:feed", { as: "alice", src: SRC2 })));
    assert.ok(ok(await r.call("DELETE", "/pets/%7Bid%7D:feed/code", { as: "alice" })));
  });

  it("a root-pattern verb has no object to gate it", async () => {
    const r = rig();
    assert.equal((await deploy(r, ":x", { as: "alice" })).status, 201);
    assert.ok(ok(await putCode(r, "/:x", { as: "alice", src: SRC2 })));
  });
});

// Draft l.893-897: size is decided after authority, so a non-reader learns nothing from a 413.
describe("an oversize verb body is 413 only after authority (draft l.893-897)", () => {
  const big = "x".repeat(200);
  const setup = async () => {
    const r = rig({ maxObjectBytes: 64, identityFields: ["cookie"] });
    await seed(r.inner, "/animals/dogs/fido", { owner: "alice", policy: { read: ["owner"] } });
    await deploy(r, "animals/dogs/fido:noise", { as: "alice" });
    return r;
  };
  const acts: [string, (r: Rig, who: string) => Promise<Response>][] = [
    ["PUT code", (r, who) => putCode(r, VERB, { as: who, src: big })],
    ["PUT policy", (r, who) => putPolicy(r, VERB, { read: big }, who)],
  ];
  for (const [name, act] of acts) {
    it(`${name}: the owner gets 413`, async () => {
      const r = await setup();
      await assertProblem(await act(r, "alice"), 413, "payload-too-large");
      assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
    });
    it(`${name}: a non-reader of the object gets the absent answer`, async () => {
      const r = await setup();
      if (name === "PUT policy") {
        // the policy row's absent answer is not-found (draft l.866-875); settled, kept as is
        await assertProblem(await act(r, "bob"), 404, "not-found");
        return;
      }
      // The twin has the verb but no object: draft l.890-892 compares the request with itself, not with DELETE.
      const fresh = rig({ maxObjectBytes: 64, identityFields: ["cookie"] });
      await deploy(fresh, "animals/dogs/fido:noise", { as: "alice" });
      const want = await snapshot(await act(fresh, "bob"));
      assert.notEqual(want.status, 413, "a stranger is refused before size is weighed");
      assert.deepEqual(await snapshot(await act(r, "bob")), want);
    });
    it(`${name}: a reader without write gets 403`, async () => {
      const r = rig({ maxObjectBytes: 64 });
      await seed(r.inner, "/animals/dogs/fido", { owner: "alice", policy: { read: ["public"] } });
      await deploy(r, "animals/dogs/fido:noise", { as: "alice" });
      await assertProblem(await act(r, "bob"), 403, "forbidden");
    });
  }
});

// A store that fails, or a stored policy that cannot be parsed, is 503 and never an allow or a deny.
describe("verb routes fail closed on a failing store or an unparseable policy", () => {
  const boom = () => {
    throw new Error("store down");
  };
  const verbsWith =
    (over: Partial<VerbStore>) =>
    (v: VerbStore): VerbStore => ({
      atomicConditional: v.atomicConditional,
      list: v.list.bind(v),
      get: v.get.bind(v),
      put: v.put?.bind(v) as VerbStore["put"],
      delete: v.delete?.bind(v) as VerbStore["delete"],
      ...over,
    });

  async function corrupt() {
    const r = rig();
    await deploy(r, "a:b", { as: "alice" });
    const rec = (await stored(r))[0];
    assert.ok(rec);
    const { version, ...rest } = rec;
    // read is not a rule list: no reading of it is safe
    assert.ok(await r.innerVerbs.put?.({ ...rest, policy: { read: 5 } }, version));
    return r;
  }
  const calls: [string, string, (r: Rig) => Promise<Response>][] = [
    ["GET code", "GET", (r) => r.call("GET", "/a:b/code", { as: "alice" })],
    ["GET meta", "GET", (r) => r.call("GET", "/a:b/meta", { as: "alice" })],
    ["GET policy", "GET", (r) => r.call("GET", "/a:b/policy", { as: "alice" })],
    ["PUT code", "PUT", (r) => putCode(r, "/a:b", { as: "alice", src: SRC2 })],
    ["PUT policy", "PUT", (r) => putPolicy(r, "/a:b", { execute: "owner" }, "alice")],
    ["DELETE code", "DELETE", (r) => r.call("DELETE", "/a:b/code", { as: "alice" })],
  ];
  for (const [name, , act] of calls) {
    it(`${name}: 503 when the stored verb policy cannot be parsed, and nothing is written`, async () => {
      const r = await corrupt();
      const before = JSON.stringify(await stored(r));
      await assertProblem(await act(r), 503, "unavailable");
      assert.equal(JSON.stringify(await stored(r)), before);
    });
  }

  it("a verb with an unparseable policy is omitted from the discovery listing", async () => {
    const r = await corrupt();
    await deploy(r, "a:c", { as: "alice" });
    assert.equal(await entryFor(r, "a:b", "alice"), undefined);
    assert.ok(await entryFor(r, "a:c", "alice"), "a healthy verb is still listed");
  });

  it("discovery is 503 when the verb store's list throws", async () => {
    const r = rig({ verbs: verbsWith({ list: boom }) });
    const res = await discovery(r, "alice");
    await assertProblem(res, 503, "unavailable");
  });

  for (const [name, , act] of calls.slice(3)) {
    it(`${name}: 503 when the object store throws during the object read, and nothing is written`, async () => {
      let down = false;
      const r = rig({
        objects: (o: ObjectStore) => ({
          ...o,
          getObject: (p: string) => (down ? boom() : o.getObject(p)),
          getAccess: (p: string) => (down ? boom() : (o.getAccess ?? o.getObject).call(o, p)),
        }),
      });
      await deploy(r, "a:b", { as: "alice" });
      const before = JSON.stringify(await stored(r));
      down = true;
      await assertProblem(await act(r), 503, "unavailable");
      assert.equal(JSON.stringify(await stored(r)), before);
    });
  }

  it("POST /modules: 503 when the object store throws during the object read, and nothing is written", async () => {
    let down = false;
    const r = rig({
      objects: (o: ObjectStore) => ({
        ...o,
        getObject: (p: string) => (down ? boom() : o.getObject(p)),
        getAccess: (p: string) => (down ? boom() : (o.getAccess ?? o.getObject).call(o, p)),
      }),
    });
    await deploy(r, "a:b", { as: "alice" });
    const before = JSON.stringify(await stored(r));
    down = true;
    for (const route of ["a:b", "pets/fido:new"]) {
      await assertProblem(await deploy(r, route, { as: "alice", src: SRC2 }), 503, "unavailable");
    }
    assert.equal(JSON.stringify(await stored(r)), before);
  });
});

// Draft l.890-892 and l.1945-1946: a refused non-reader gets the answer the same request gets with no object
// stored, and creating a verb needs no object authority under implicit binding, so a NEW verb on a hidden
// object's path is created as on a free path.
describe("a stranger's create of a new verb on a hidden object's path is answered as on a free path (draft l.890-892, l.1945-1946)", () => {
  const hiddenObj = { owner: "bob", policy: { read: ["owner"] } };
  const opts = { identityFields: ["cookie"] };
  const creates: [string, (r: Rig, who: string, src?: string) => Promise<Response>][] = [
    [
      "POST /modules",
      (r, who, src) => deploy(r, "notes:fresh", { as: who, ...(src ? { src } : {}) }),
    ],
    ["PUT code", (r, who, src) => putCode(r, "/notes:fresh", { as: who, ...(src ? { src } : {}) })],
  ];
  for (const [name, act] of creates) {
    it(`${name}: 201 and the verb exists, exactly as with no object`, async () => {
      const r = rig(opts);
      await seed(r.inner, "/notes", hiddenObj);
      const fresh = rig(opts);
      const got = await snapshot(await act(r, "carol"));
      assert.equal(got.status, 201);
      assert.deepEqual(got, await snapshot(await act(fresh, "carol")));
      assert.equal((await stored(r))[0]?.owner, "carol");
    });
    it(`${name}: an oversize body is 413 in both rigs, alike`, async () => {
      const r = rig({ ...opts, maxObjectBytes: 64 });
      await seed(r.inner, "/notes", hiddenObj);
      const fresh = rig({ ...opts, maxObjectBytes: 64 });
      const got = await snapshot(await act(r, "carol", "x".repeat(200)));
      assert.equal(got.status, 413);
      assert.deepEqual(got, await snapshot(await act(fresh, "carol", "x".repeat(200))));
      assert.deepEqual(await stored(r), []);
    });
  }

  for (const [name] of creates) {
    it(`${name}: the former owner re-creates a deleted verb while the object is hidden`, async () => {
      const r = rig(opts);
      assert.equal((await deploy(r, "notes:sum", { as: "alice" })).status, 201);
      await seed(r.inner, "/notes", hiddenObj);
      assert.ok(ok(await r.call("DELETE", "/notes:sum/code", { as: "alice" })));
      const res =
        name === "PUT code"
          ? await putCode(r, "/notes:sum", { as: "alice" })
          : await deploy(r, "notes:sum", { as: "alice" });
      assert.equal(res.status, 201);
      assert.equal((await stored(r))[0]?.owner, "alice");
    });
  }

  it("a write-grantee who may not read the object, sending exec on a replacement, gets the free answer, not 400", async () => {
    const r = rig(opts);
    await deploy(r, "notes:sum", { as: "alice" });
    await putPolicy(r, "/notes:sum", { write: ["owner", "sub:carol"] }, "alice");
    await seed(r.inner, "/notes", hiddenObj);
    const fresh = rig(opts);
    await deploy(fresh, "notes:sum", { as: "alice" });
    await putPolicy(fresh, "/notes:sum", { write: ["owner", "sub:carol"] }, "alice");
    const want = await snapshot(
      await deploy(fresh, "notes:sum", { as: "carol", query: "exec=owner" }),
    );
    const got = await snapshot(await deploy(r, "notes:sum", { as: "carol", query: "exec=owner" }));
    assert.notEqual(got.status, 400);
    assert.deepEqual(got, want);
  });
});
