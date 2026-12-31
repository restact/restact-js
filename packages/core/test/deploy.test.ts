import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aliceOperator, ok, seed, snapshot } from "./dataPlane.helpers.ts";
import {
  deploy,
  entryFor,
  JS,
  member,
  policyOf,
  putCode,
  ROUTE,
  rig,
  SRC,
  SRC2,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { assertProblem, BASE, keepStrict, stubRunner } from "./helpers.ts";

const dec = (b: Uint8Array) => new TextDecoder().decode(b);

// A refused deploy: the problem, the parameter it names, and an empty registry afterwards.
async function refused(
  r: ReturnType<typeof rig>,
  res: Response,
  status: number,
  code: string,
  param?: string,
) {
  const b = await assertProblem(res, status, code);
  if (param) {
    assert.match(String(b.detail), new RegExp(param), "the detail names the parameter");
    const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
    // draft l.969: the refusal SHOULD carry errors[].source.parameter
    assert.ok(
      Array.isArray(errs) && errs.some((e) => e.source?.parameter === param),
      `errors[].source.parameter names ${param}`,
    );
  }
  assert.deepEqual(await stored(r), [], "nothing was deployed");
}

describe("POST /act/modules: creating a verb (draft Verb declaration)", () => {
  it("creates the verb with 201, the deployer its owner, and the source retained", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, { as: "alice" });
    assert.equal(res.status, 201);
    const [rec, ...rest] = await stored(r);
    assert.equal(rest.length, 0);
    assert.equal(rec?.owner, "alice");
    assert.equal(dec(rec?.code as Uint8Array), SRC);
    assert.equal((await policyOf(r, VERB)).owner, "alice");
  });

  it("accepts the unbound root verb, a {id} wildcard pattern and a name that merely starts with 'on'", async () => {
    // root scope is an operator's (ADR 0027 section 2); alice is the operator here
    const r = rig({ operator: aliceOperator });
    for (const route of [
      ":rootping",
      "pets/{id}:feed",
      "pets/fido:onboardUser",
      "pets/fido:once",
    ]) {
      const res = await deploy(r, route, { as: "alice" });
      assert.equal(res.status, 201, route);
    }
    assert.equal((await stored(r)).length, 4);
  });

  it("two creates racing for one route give one owner and one 403 (verb seizure)", async () => {
    const r = rig();
    const [a, b] = await Promise.all([
      deploy(r, ROUTE, { as: "alice", src: SRC }),
      deploy(r, ROUTE, { as: "bob", src: SRC2 }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 403]);
    const winner = a.status === 201 ? "alice" : "bob";
    const [rec] = await stored(r);
    assert.equal(rec?.owner, winner);
    assert.equal(dec(rec?.code as Uint8Array), winner === "alice" ? SRC : SRC2);
  });

  it("answers 409 conflict, and stores nothing, when every compare-and-swap is lost", async () => {
    // a strict create is written through putBound, so both writers lose
    const r = rig({ verbs: (v) => ({ ...v, put: () => false, putBound: () => false }) });
    await assertProblem(await deploy(r, ROUTE, { as: "alice" }), 409, "conflict");
    assert.deepEqual(await stored(r), []);
  });

  it("fails closed with 503 when the registry fails, on the read and on the write", async () => {
    const boom = () => {
      throw new Error("backend down");
    };
    const onGet = rig({ verbs: (v) => ({ ...v, get: boom }) });
    await assertProblem(await deploy(onGet, ROUTE, { as: "alice" }), 503, "unavailable");
    assert.deepEqual(await stored(onGet), []);
    const onPut = rig({ verbs: (v) => ({ ...v, put: boom, putBound: boom }) });
    await assertProblem(await deploy(onPut, ROUTE, { as: "alice" }), 503, "unavailable");
  });
});

describe("POST /act/modules: who may deploy", () => {
  it("refuses the anonymous principal 401 on a configured server, before any registry call", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE);
    await assertProblem(res, 401, "unauthorized");
    assert.ok(res.headers.get("www-authenticate"), "a 401 carries a challenge");
    assert.equal(r.verbs.calls.length, 0, "draft l.1380: refused before the registry is touched");
    assert.deepEqual(await stored(r), []);
    // the spy works: an authorized deploy reaches the registry
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    assert.ok(
      r.verbs.calls.includes("put") || r.verbs.calls.includes("putBound"),
      "a strict create is written through putBound",
    );
  });

  it("lets the anonymous principal deploy, and replace, on a server with no authentication (draft l.1375)", async () => {
    const r = rig({ configured: false });
    assert.equal((await deploy(r, ROUTE)).status, 201);
    assert.ok(ok(await deploy(r, ROUTE, { src: SRC2 })));
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC2);
  });

  it("refuses another caller's replacement 403, when that caller may read the verb's object, and leaves code and owner alone", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    const res = await deploy(r, ROUTE, { as: "bob", src: "evil" });
    await assertProblem(res, 403, "forbidden");
    const [rec] = await stored(r);
    assert.equal(rec?.owner, "alice");
    assert.equal(dec(rec?.code as Uint8Array), SRC);
  });

  it("refuses an anonymous replacement 401 on a configured server", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    await assertProblem(await deploy(r, ROUTE, { src: "evil" }), 401, "unauthorized");
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });
});

describe("POST /act/modules: born policy (draft Born policy, simple profile)", () => {
  it("is read, execute and write owner, the owner the deployer", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    assert.equal((await r.call("GET", `${VERB}/policy`, { as: "bob" })).status, 403);
    const p = await policyOf(r, VERB);
    assert.equal(p.status, 200, "the owner reads the policy");
    assert.equal(p.owner, "alice");
    assert.deepEqual(p.read, ["owner"]);
    assert.deepEqual(p.execute, ["owner"]);
    assert.deepEqual(p.write, ["owner"]);
  });

  for (const exec of ["owner", "public"]) {
    it(`exec=${exec} sets the execute action alone`, async () => {
      const r = rig();
      await deploy(r, ROUTE, { as: "alice", query: `exec=${exec}` });
      const p = await policyOf(r, VERB);
      assert.deepEqual(p.execute, [exec]);
      assert.deepEqual(p.read, ["owner"]);
      assert.deepEqual(p.write, ["owner"]);
    });
  }
});

describe("POST /act/modules: replacement (draft Replacement, Ownership is fixed)", () => {
  it("by the owner replaces the code and keeps the owner and the policy", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    await r.call("PUT", `${VERB}/policy`, {
      as: "alice",
      body: { read: ["sub:bob"], execute: ["sub:bob"], write: ["owner"] },
    });
    const before = await policyOf(r, VERB);
    assert.deepEqual(before.read, ["sub:bob"], "the policy write took");
    const res = await deploy(r, ROUTE, { as: "alice", kind: "function", src: SRC2 });
    assert.ok(ok(res));
    const after = await policyOf(r, VERB);
    assert.deepEqual(after, before, "a redeploy never re-opens the verb to the default policy");
    assert.equal(after.owner, "alice");
    const [rec] = await stored(r);
    assert.equal(dec(rec?.code as Uint8Array), SRC2);
    assert.equal(member(await entryFor(r, ROUTE, "alice"), "kind"), "function", "re-declared");
  });

  it("by a write-grantee asking exec is 400 on exec, and the code and policy are unchanged (draft l.979, l.1067-1068)", async () => {
    // a grantee who does not own the anchor is refused by strict binding (ADR 0027 choice 6); this test is about the
    // verb's own replacement authority, which implicit binding leaves to the policy alone
    const r = rig({ objectBinding: "implicit" });
    await deploy(r, ROUTE, { as: "alice" });
    await r.call("PUT", `${VERB}/policy`, {
      as: "alice",
      body: { write: ["sub:bob"], execute: ["owner"] },
    });
    const before = await policyOf(r, VERB);
    const res = await deploy(r, ROUTE, { as: "bob", src: SRC2, query: "exec=owner" });
    const body = await assertProblem(res, 400, "invalid-input");
    const errs = body.errors as { source?: { parameter?: string } }[];
    assert.ok(
      errs?.some((e) => e.source?.parameter === "exec"),
      "names the exec parameter",
    );
    assert.deepEqual(await policyOf(r, VERB), before);
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC, "the code stands");
  });

  it("by a write-grantee without exec replaces the code and keeps the owner and policy", async () => {
    // a grantee who does not own the anchor is refused by strict binding (ADR 0027 choice 6); this test is about the
    // verb's own replacement authority, which implicit binding leaves to the policy alone
    const r = rig({ objectBinding: "implicit" });
    await deploy(r, ROUTE, { as: "alice" });
    await r.call("PUT", `${VERB}/policy`, { as: "alice", body: { write: ["sub:bob"] } });
    const before = await policyOf(r, VERB);
    assert.ok(ok(await deploy(r, ROUTE, { as: "bob", src: SRC2 })));
    assert.deepEqual(await policyOf(r, VERB), before);
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC2);
  });

  it("is authorized against the existing verb's write action, as PUT .../code is (caller may read the object: 403)", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    const viaPut = await putCode(r, VERB, { as: "bob", src: "evil" });
    const viaPost = await deploy(r, ROUTE, { as: "bob", src: "evil" });
    assert.equal(viaPut.status, 403);
    assert.equal(viaPost.status, 403);
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });
});

describe("POST /act/modules: unrecognized parameters (draft l.968-982)", () => {
  for (const [name, query] of [
    ["an unknown name", "frobnicate=1"],
    ["a wrongly cased known name", "Kind=function"],
    ["a misspelt known name", "wallms=1000"],
    ["a name the percent-decoder reveals", "frob%6Eicate=1"],
    // a name no registry row holds, so the row does not move when a feature lands
    ["no_such_param, a name no registry row holds", "no_such_param=1"],
  ] as const) {
    it(`refuses ${name} 400 invalid-input, names it, and deploys nothing`, async () => {
      const r = rig();
      const param = decodeURIComponent(query.split("=")[0] as string);
      await refused(r, await deploy(r, ROUTE, { as: "alice", query }), 400, "invalid-input", param);
    });
  }

  it("a recognized control deploys, so the refusals above are about the parameter", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query:
        "wall_ms=5000&mem_mb=64&exec=public&produces=application%2Fjson&lang=text%2Fjavascript",
    });
    assert.equal(res.status, 201);
  });

  it("refuses a description over 4096 characters 400, names it, and deploys nothing", async () => {
    const r = rig();
    const query = `description=${"a".repeat(4097)}`;
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query }),
      400,
      "invalid-input",
      "description",
    );
  });

  it("accepts a description of exactly 4096 characters", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, { as: "alice", query: `description=${"a".repeat(4096)}` });
    assert.equal(res.status, 201);
  });

  it("refuses fuel 501 unsupported-feature naming it, deploys nothing, and does not 400 it (restact#97)", async () => {
    const r = rig();
    // the core sets no per-verb compute limit; draft l.980
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: "fuel=1000" }),
      501,
      "unsupported-feature",
      "fuel",
    );
  });

  it("a refused fuel on a replacement leaves the existing verb as it was", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    const res = await deploy(r, ROUTE, { as: "alice", src: SRC2, query: "fuel=1000" });
    await assertProblem(res, 501, "unsupported-feature");
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });

  it("refuses a missing or invalid verb and kind 400, naming the parameter", async () => {
    const r = rig();
    const noVerb = await r.call("POST", "/modules?kind=action", {
      as: "alice",
      body: SRC,
      headers: { "content-type": JS },
    });
    await refused(r, noVerb, 400, "invalid-input", "verb");
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", kind: "widget" }),
      400,
      "invalid-input",
      "kind",
    );
  });

  for (const [param, bad] of [
    ["wall_ms", "abc"],
    ["wall_ms", "-1"],
    ["wall_ms", "0"],
    ["mem_mb", "abc"],
    ["mem_mb", "0"],
  ] as const) {
    it(`refuses ${param}=${bad} 400 naming the parameter`, async () => {
      const r = rig();
      await refused(
        r,
        await deploy(r, ROUTE, { as: "alice", query: `${param}=${bad}` }),
        400,
        "invalid-input",
        param,
      );
    });
  }

  it("reflects declared limits in the discovery entry, and advertises no compute limit", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice", query: "wall_ms=5000&mem_mb=64" });
    const caps = member(await entryFor(r, ROUTE, "alice"), "capabilities") as Record<
      string,
      unknown
    >;
    assert.equal(caps.maxDurationSeconds, 5);
    // ADR 0009 section 4: a script's limit is clamped to the runner's 24 MiB heap
    assert.equal(caps.maxMemoryBytes, 24 * 1024 * 1024);
    // draft l.1137: absent when the server enforces no per-verb compute limit
    assert.equal("maxComputeUnits" in caps, false);
  });

  // ADR 0009 section 4: any positive integer is clamped, so a huge one deploys and stores a safe integer.
  it("clamps a huge wall_ms and mem_mb instead of refusing them", async () => {
    const r = rig();
    const big = "9007199254740993";
    assert.equal(
      (await deploy(r, ROUTE, { as: "alice", query: `wall_ms=${big}&mem_mb=${big}` })).status,
      201,
    );
    const caps = member(await entryFor(r, ROUTE, "alice"), "capabilities") as Record<
      string,
      unknown
    >;
    assert.equal(caps.maxDurationSeconds, 30);
    assert.equal(caps.maxMemoryBytes, 24 * 1024 * 1024);
  });

  // draft l.980-984: a 501 for a limit the server cannot enforce comes after every 400 and 415.
  it("answers a malformed parameter 400 before mem_mb below 24 is 501", async () => {
    // Only a runner without heapCap refuses mem_mb=8.
    const r = rig({ runner: Object.assign(stubRunner(), { preempts: true }) });
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: "mem_mb=8&exec=bogus" }),
      400,
      "invalid-input",
      "exec",
    );
  });
});

describe("POST /act/modules: requires (draft Required features)", () => {
  it("reflects an advertised token in the discovery entry and meta, and omits the member when none", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice", query: "requires=code-management" });
    assert.deepEqual(member(await entryFor(r, ROUTE, "alice"), "requiresFeatures"), [
      "code-management",
    ]);
    const meta = (await (await r.call("GET", `${VERB}/meta`, { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(member(meta, "requiresFeatures"), ["code-management"]);
    await deploy(r, "pets/fido:plain", { as: "alice", query: "requires=" });
    assert.equal(
      member(await entryFor(r, "pets/fido:plain", "alice"), "requiresFeatures"),
      undefined,
      "an empty value declares none and the member is absent, never []",
    );
  });

  for (const bad of ["a,,b", ",a", "a,", ",", "data%20plane", "a%3Bb", "%22a%22"]) {
    it(`refuses the malformed list ${JSON.stringify(decodeURIComponent(bad))} 400 and deploys nothing`, async () => {
      const r = rig();
      // checked before the advertised-token test, so an unknown token inside is still 400
      await refused(
        r,
        await deploy(r, ROUTE, { as: "alice", query: `requires=${bad}` }),
        400,
        "invalid-input",
      );
    });
  }

  it("refuses a token the core does not advertise 501 unsupported-feature, naming it", async () => {
    const r = rig();
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: "requires=code-management,x-no-such-feature" }),
      501,
      "unsupported-feature",
    );
    const b = await (
      await deploy(r, ROUTE, { as: "alice", query: "requires=x-no-such-feature" })
    ).json();
    assert.match(String((b as { detail?: string }).detail), /x-no-such-feature/);
  });

  it("refuses composition 501 where it is unadvertised: the default stub runner has no asyncImports (ADR 0010 section 7)", async () => {
    const r = rig();
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: "requires=composition" }),
      501,
      "unsupported-feature",
    );
  });

  // ADR 0009 section 6 (#47): split on `,`, merged and sorted, so a token is stored once.
  it("stores a repeated token once and the list sorted, whatever the order sent", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query: "requires=data-plane,code-management,data-plane,code-management",
    });
    assert.equal(res.status, 201, await res.clone().text());
    const want = ["code-management", "data-plane"];
    assert.deepEqual(member(await entryFor(r, ROUTE, "alice"), "requiresFeatures"), want);
    const meta = (await (await r.call("GET", `${VERB}/meta`, { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(member(meta, "requiresFeatures"), want);
    assert.deepEqual((await stored(r))[0]?.declarations.requiresFeatures, want);
  });

  it("a value of more than 256 entries deploys here and stores each token once (restactd caps the count, ADR 0009 section 6)", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query: `requires=${Array(300).fill("code-management").join(",")}`,
    });
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual((await stored(r))[0]?.declarations.requiresFeatures, ["code-management"]);
  });

  it("names the first unadvertised token in sorted order, a repeat included, 501", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query: "requires=x-b-none,code-management,x-a-none,x-b-none",
    });
    const b = await assertProblem(res, 501, "unsupported-feature");
    assert.match(String(b.detail), /x-a-none/);
    assert.doesNotMatch(String(b.detail), /x-b-none/);
    assert.deepEqual(await stored(r), []);
  });

  // The draft's `400` for a value that is not a list of token names; the feature-token form is lower kebab case
  // (registries/feature-tokens.md), so upper case, `.` and `_` are `400`, not `501`.
  for (const bad of [
    "Data-Plane",
    "data_plane",
    "data.plane",
    "-data",
    "data-",
    "data--plane",
    "code-management,Data-Plane",
  ]) {
    it(`${JSON.stringify(bad)} is not a feature-token name: 400 naming requires, never 501, nothing stored`, async () => {
      const r = rig();
      await refused(
        r,
        await deploy(r, ROUTE, { as: "alice", query: `requires=${bad}` }),
        400,
        "invalid-input",
        "requires",
      );
    });
  }

  it("an empty entry is 400 naming requires, so a repeat is accepted and a hole is not", async () => {
    const r = rig();
    await refused(
      r,
      await deploy(r, ROUTE, { as: "alice", query: "requires=code-management,,code-management" }),
      400,
      "invalid-input",
      "requires",
    );
  });

  it("a repeated requires key stays 400, as for every parameter (pin)", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      query: "requires=code-management&requires=code-management",
    });
    await assertProblem(res, 400, "invalid-input");
    assert.deepEqual(await stored(r), []);
  });

  it("PUT .../code preserves the list and the description, a profile deploy re-declares them", async () => {
    const r = rig();
    await deploy(r, ROUTE, {
      as: "alice",
      query: "requires=code-management&description=Says%20woof",
    });
    assert.ok(ok(await putCode(r, VERB, { as: "alice", src: SRC2 })));
    const kept = await entryFor(r, ROUTE, "alice");
    assert.deepEqual(member(kept, "requiresFeatures"), ["code-management"]);
    assert.equal(member(kept, "description"), "Says woof", "verbatim");
    assert.ok(ok(await deploy(r, ROUTE, { as: "alice" })));
    const redeclared = await entryFor(r, ROUTE, "alice");
    assert.equal(member(redeclared, "requiresFeatures"), undefined);
    assert.equal(member(redeclared, "description"), undefined);
  });
});

describe("POST /act/modules: the call graph where composition is unadvertised (ADR 0010 section 1; the advertised case is composeDeploy.test.ts)", () => {
  // `calls` is a declaration this server does not implement: an unrecognized parameter, draft l.970-979
  // and ADR 0010 section 1, so 400 invalid-input. Only an unadvertised `requires` token is 501.
  for (const [name, query] of [
    ["a non-empty value", "calls=pets%2Ffido:speak"],
    ["an empty value", "calls="],
  ] as const) {
    it(`refuses \`calls\` with ${name} 400 invalid-input, naming it, and deploys nothing`, async () => {
      const r = rig();
      await refused(
        r,
        await deploy(r, ROUTE, { as: "alice", query }),
        400,
        "invalid-input",
        "calls",
      );
    });
  }
});

describe("POST /act/modules: the route grammar and reserved names (draft l.512-617)", () => {
  for (const route of [
    "animals/dogs", // no verb
    "animals/dogs:", // empty verb
    "pets/fido:Noise", // not lalpha *(ALPHA/DIGIT)
    "pets/fido:no-ise",
    "pets/fido:no_ise",
    "pets/fido:9lives",
    "pets/fido:",
    "@internal/x:noise", // `@` is reserved
    "pets/@x:noise",
    "pets/./x:noise",
    "pets/../x:noise",
    "pets//x:noise", // an empty segment
    "pets/{x}:noise", // only the literal {id} is a wildcard
    "",
  ]) {
    it(`refuses the route ${JSON.stringify(route)} 400 invalid-input and deploys nothing`, async () => {
      const r = rig();
      await refused(r, await deploy(r, route, { as: "alice" }), 400, "invalid-input");
    });
  }

  // "get"/"list" are functions, the other accessor names actions (l.597-604): the wrong kind is refused
  // whether or not the core implements accessors, so these pin no Objects-draft behaviour.
  for (const [name, kind] of [
    ["get", "action"],
    ["list", "action"],
    ["set", "function"],
    ["create", "function"],
    ["update", "function"],
    ["delete", "function"],
    ["onCreate", "function"],
    ["onChange", "function"],
    ["onDelete", "function"],
    ["onEnter", "function"], // any on + uppercase is a lifecycle hook name
  ]) {
    it(`refuses the reserved name '${name}' as a ${kind} with 400 invalid-input`, async () => {
      const r = rig();
      await refused(
        r,
        await deploy(r, `pets/fido:${name}`, { as: "alice", kind }),
        400,
        "invalid-input",
      );
    });
  }
});

describe("source languages and application/wasm (draft Verb code)", () => {
  it("refuses a language it does not support 415 unsupported-language and deploys nothing", async () => {
    const r = rig();
    const res = await deploy(r, ROUTE, { as: "alice", ct: "text/x-python", src: "print(1)" });
    await assertProblem(res, 415, "unsupported-language");
    assert.deepEqual(await stored(r), []);
  });

  it("PUT .../code refuses an unsupported language alike, and the existing code stands", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    const res = await putCode(r, VERB, { as: "alice", ct: "text/x-python", src: "print(1)" });
    await assertProblem(res, 415, "unsupported-language");
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });

  // application/wasm is covered by wasmDeploy.test.ts, including the 501 on a core without a wasm driver.
});

describe("a read-only VerbStore (ADR 0005)", () => {
  const readOnly = (v: import("../src/index.ts").VerbStore) =>
    keepStrict(
      {
        atomicConditional: true,
        list: v.list.bind(v),
        candidates: (...a: Parameters<typeof v.candidates>) => v.candidates(...a),
        get: v.get.bind(v),
      },
      v,
    );

  it("answers deploy and property writes 405 with Allow, without calling the registry", async () => {
    const r = rig({ verbs: readOnly });
    for (const res of [
      await deploy(r, ROUTE, { as: "alice" }),
      await putCode(r, VERB, { as: "alice" }),
      await r.call("PUT", `${VERB}/policy`, { as: "alice", body: { read: "public" } }),
      await r.call("DELETE", `${VERB}/code`, { as: "alice" }),
    ]) {
      await assertProblem(res, 405, "method-not-allowed");
      assert.ok(res.headers.get("allow"), "405 carries Allow");
    }
    assert.equal(r.verbs.calls.length, 0);
  });
});

describe("the stored source", () => {
  it("the replaced code is what the registry holds, byte for byte (non-ASCII included)", async () => {
    const r = rig();
    const src = "export default () => 'wüf \u{1F415}'";
    await deploy(r, ROUTE, { as: "alice", src });
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), src);
  });
});

describe("POST /act/modules: reserved names of the right kind (draft l.597-604)", () => {
  // The kind each accessor name belongs to; the earlier loop pins the wrong kind.
  for (const [name, kind] of [
    ["get", "function"],
    ["list", "function"],
    ["set", "action"],
    ["create", "action"],
    ["update", "action"],
    ["delete", "action"],
    ["onCreate", "action"],
    ["onEnter", "action"],
  ]) {
    it(`refuses '${name}' as a ${kind} with 400 invalid-input and deploys nothing`, async () => {
      const r = rig();
      await refused(
        r,
        await deploy(r, `pets/fido:${name}`, { as: "alice", kind }),
        400,
        "invalid-input",
      );
      assert.deepEqual(await stored(r), []);
    });
    it(`PUT .../code refuses '${name}' too`, async () => {
      const r = rig();
      await assertProblem(
        await putCode(r, `/pets/fido:${name}`, { as: "alice" }),
        400,
        "invalid-input",
      );
      assert.deepEqual(await stored(r), []);
    });
  }
});

describe("code uploads in another charset are refused as the data plane refuses them (draft l.296-300)", () => {
  const ct = "text/javascript; charset=latin1";
  it("POST /modules: 415 invalid-input and nothing deployed", async () => {
    const r = rig();
    await assertProblem(await deploy(r, ROUTE, { as: "alice", ct }), 415, "invalid-input");
    assert.deepEqual(await stored(r), []);
  });
  it("PUT .../code: 415 invalid-input and the code stands", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    await assertProblem(
      await putCode(r, VERB, { as: "alice", ct, src: SRC2 }),
      415,
      "invalid-input",
    );
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });
  it("utf-8 is accepted", async () => {
    const r = rig();
    assert.equal(
      (await deploy(r, ROUTE, { as: "alice", ct: "text/javascript; charset=utf-8" })).status,
      201,
    );
  });
});

describe("POST /act/modules: an oversize code upload is 413 after authority", () => {
  const big = "x".repeat(200);
  it("the deployer gets 413 and nothing is stored", async () => {
    const r = rig({ maxObjectBytes: 64 });
    await assertProblem(
      await deploy(r, ROUTE, { as: "alice", src: big }),
      413,
      "payload-too-large",
    );
    assert.deepEqual(await stored(r), []);
  });
  it("a stranger's oversize replacement is answered alike with or without an object at the path (draft l.322-327, l.1944)", async () => {
    const mk = async (withObject: boolean) => {
      // The point is a path with no object, which a strict deploy would have created.
      const r = rig({ maxObjectBytes: 64, objectBinding: "implicit", noAnchors: true });
      await deploy(r, ROUTE, { as: "alice" }); // the verb exists first
      if (withObject)
        await seed(r.inner, "/animals/dogs/fido", { owner: "bob", policy: { read: ["owner"] } });
      return r;
    };
    const want = await snapshot(await deploy(await mk(false), ROUTE, { as: "carol", src: big }));
    assert.notEqual(want.status, 413, "a stranger is refused before size is weighed");
    assert.deepEqual(
      await snapshot(await deploy(await mk(true), ROUTE, { as: "carol", src: big })),
      want,
    );
  });
  it("a reader without write gets 403, not 413", async () => {
    const r = rig({ maxObjectBytes: 64 });
    await deploy(r, ROUTE, { as: "alice" });
    await assertProblem(await deploy(r, ROUTE, { as: "bob", src: big }), 403, "forbidden");
  });
});

// Draft l.969: produces is one media type, so a list or a path of three parts is invalid-input.
describe("POST /act/modules: produces is a single type/subtype (draft l.969)", () => {
  for (const bad of ["a%2Fb%2Fc", "a%2Fb%2C%20c%2Fd"]) {
    it(`refuses ${decodeURIComponent(bad)} 400 naming produces`, async () => {
      const r = rig();
      await refused(
        r,
        await deploy(r, ROUTE, { as: "alice", query: `produces=${bad}` }),
        400,
        "invalid-input",
        "produces",
      );
    });
  }
});

// The data plane refuses a body that is not UTF-8 as 400 invalid-input; code is text, so the same.
describe("code that is not valid UTF-8 is refused 400 under text/javascript", () => {
  const raw = (r: ReturnType<typeof rig>, method: string, path: string, as = "alice") =>
    r.core.fetch(
      new Request(`http://localhost${BASE}/act${path}`, {
        method,
        headers: { "x-as": as, "content-type": JS },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
      {},
      `${BASE}/act${path}`,
    );
  it("POST /modules: 400 and nothing deployed", async () => {
    const r = rig();
    const q = `/modules?verb=${encodeURIComponent(ROUTE)}&kind=action`;
    await assertProblem(await raw(r, "POST", q), 400, "invalid-input");
    assert.deepEqual(await stored(r), []);
  });
  it("PUT .../code: 400 and the code stands", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    await assertProblem(await raw(r, "PUT", `${VERB}/code`), 400, "invalid-input");
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });
  // ADR 0005 step 1: malformed code is refused before any store call, as the data plane refuses its body.
  it("a stranger's non-UTF-8 replacement is 400 before authority, on both routes", async () => {
    const r = rig();
    await deploy(r, ROUTE, { as: "alice" });
    const q = `/modules?verb=${encodeURIComponent(ROUTE)}&kind=action`;
    await assertProblem(await raw(r, "POST", q, "bob"), 400, "invalid-input");
    await assertProblem(await raw(r, "PUT", `${VERB}/code`, "bob"), 400, "invalid-input");
    assert.equal(dec((await stored(r))[0]?.code as Uint8Array), SRC);
  });
});

// ADR 0013 section 1: the `object` grant flag, accepted as `compose` is (ADR 0010 section 7).
describe("object=deny and object=allow (ADR 0013)", () => {
  const dep = (r: ReturnType<typeof rig>, query: string) =>
    deploy(r, "r:v", { as: "alice", kind: "action", query });

  // Discovery and meta never show the stored `grants`; the object interface is listed once its tokens are (#129).
  it("object=deny deploys 201, stores grants.object, and discovery shows no grants, meta lists none", async () => {
    const r = rig();
    const res = await dep(r, "object=deny");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(member(await entryFor(r, "r:v", "alice"), "grants"), undefined);
    const meta = (await (await r.call("GET", "/r:v/meta", { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(member(meta, "grants"), []);
    assert.deepEqual((await stored(r))[0]?.declarations.grants, { object: "deny" });
  });

  it("object=deny beside compose=deny stores both", async () => {
    const r = rig();
    // compose=deny is accepted wherever composition is, whether or not it is advertised
    const res = await dep(r, "object=deny&compose=deny");
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual((await stored(r))[0]?.declarations.grants, {
      compose: "deny",
      object: "deny",
    });
  });

  it("object=allow deploys 201 and stores no grants", async () => {
    const r = rig();
    const res = await dep(r, "object=allow");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal((await stored(r))[0]?.declarations.grants, undefined);
    assert.equal(member(await entryFor(r, "r:v", "alice"), "grants"), undefined);
  });

  it("redeploying an object=deny verb with object=allow lifts the withholding", async () => {
    const r = rig();
    assert.equal((await dep(r, "object=deny")).status, 201);
    const again = await dep(r, "object=allow");
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal((await stored(r))[0]?.declarations.grants, undefined);
  });

  // Negative: only the exact values pass, and a refusal names the parameter and deploys nothing.
  for (const v of ["Deny", "DENY", "Allow", "true", "deny,allow", "yes", ""]) {
    it(`object=${JSON.stringify(v)} is 400 naming object and deploys nothing`, async () => {
      const r = rig();
      await refused(r, await dep(r, `object=${v}`), 400, "invalid-input", "object");
    });
  }
});
