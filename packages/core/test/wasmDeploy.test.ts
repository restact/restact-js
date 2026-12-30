// Deploying a wasm component through the core (#27, ADR 0015 sections 3, 5 and 7). Most tests drive a fake driver
// that records its compile calls; a few run the real pool against the committed fixtures.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { wasmCompiler } from "../../runner/gen/integrity.js";
import { compileModules } from "../../runner/src/load.ts";
import { ensureGen } from "../../runner/test/helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { rig as plainRig } from "./dataPlane.helpers.ts";
import {
  deploy,
  discovery,
  entryFor,
  member,
  putCode,
  putPolicy,
  ROUTE,
  SRC,
  SRC2,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { grantWasmRig, noScan } from "./grants.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { asyncStore } from "./object.helpers.ts";
import { malformedThrough } from "./storedRecords.helpers.ts";
import {
  artifactKey,
  COMPONENT,
  COMPONENT2,
  type CompileOutcome,
  deployWasm,
  ENV_SHA,
  ENV_SHA2,
  envelope,
  FUNCTIONS,
  fakeWasm,
  HTTP_FUNCTIONS,
  HTTP_IMPORTS,
  IMPORTS,
  MiB,
  PIN,
  putWasm,
  refuse,
  STORED_HTTP_IMPORTS,
  STORED_IMPORTS,
  sha256,
  wasmRig,
} from "./wasm.helpers.ts";

type R = ReturnType<typeof wasmRig>;
const rec = async (r: R) => (await stored(r))[0];
const calls = (s: { calls: string[] } | undefined, m: string) =>
  (s?.calls ?? []).filter((c) => c === m).length;
const caps = async (r: R) => (await rec(r))?.declarations.capabilities as Record<string, number>;
const fixture = (n: string) =>
  new Uint8Array(
    readFileSync(new URL(`../../runner/test/fixtures/wasm/${n}.wasm`, import.meta.url)),
  );

// A refused component touches neither store and runs one compile at most.
async function touchedNothing(r: R) {
  assert.deepEqual(await stored(r), [], "nothing was recorded");
  assert.deepEqual(r.verbs.calls, [], "the VerbStore was not called");
  assert.deepEqual(r.artifacts?.calls, [], "the ArtifactStore was not called");
}

describe("component deploy: the order of refusals (ADR 0015 section 3)", () => {
  it("answers the anonymous 401 before any compile", async () => {
    const r = wasmRig();
    await assertProblem(await deployWasm(r, ROUTE, { as: null }), 401, "unauthorized");
    assert.equal(r.wasm.compiles.length, 0);
    await touchedNothing(r);
  });

  for (const [what, query] of [
    ["an unknown parameter", "bogus=1"],
    ["kind=widget", "kind=widget"],
    ["wall_ms=0", "wall_ms=0"],
    ["fuel=abc", "fuel=abc"],
    ["fuel=0", "fuel=0"],
    ["a lang that is not application/wasm", "lang=text/javascript"],
    ["lang=application/javascript", "lang=application/javascript"],
    // A client names neither the hash nor the pin; the record's come from the envelope and the driver alone.
    ["a client-supplied artifactSha256", `artifactSha256=${"0".repeat(64)}`],
    ["a client-supplied artifactHashes", `artifactHashes=${"0".repeat(64)}`],
    ["a client-supplied runnerPin", "runnerPin=pin-x"],
  ] as const) {
    it(`refuses ${what} 400 before reading the body or compiling`, async () => {
      const r = wasmRig();
      const res = await deployWasm(r, ROUTE, { query });
      assert.equal(res.status, 400);
      assert.equal(r.wasm.compiles.length, 0);
      await touchedNothing(r);
    });
  }

  it("answers an anonymous PUT .../code 401 with no compile", async () => {
    const r = wasmRig();
    await assertProblem(await putWasm(r, VERB, { as: null }), 401, "unauthorized");
    assert.equal(r.wasm.compiles.length, 0);
    await touchedNothing(r);
  });

  it("validates before resolving calls=: a refused component makes no VerbStore call", async () => {
    const r = wasmRig({ composes: true, wasm: fakeWasm(() => refuse("disallowed-import")) });
    await assertProblem(
      await deployWasm(r, ROUTE, { query: "calls=animals/cats:meow" }),
      403,
      "disallowed-import",
    );
    await touchedNothing(r);
  });

  it("answers a parameter 400 before the size 413", async () => {
    const r = wasmRig({ wasm: fakeWasm() });
    const big = new Uint8Array(r.wasm.maxComponentBytes + 1);
    await assertProblem(
      await deployWasm(r, ROUTE, { src: big, query: "kind=widget" }),
      400,
      "invalid-input",
    );
    assert.equal(r.wasm.compiles.length, 0);
  });

  it("http=true with a component compiles once and records", async () => {
    const r = wasmRig();
    const res = await deployWasm(r, ROUTE, { query: "http=true" });
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(r.wasm.compiles.length, 1);
  });

  it("refuses a component over the driver's cap 413 with no compile and no store call", async () => {
    const r = wasmRig();
    const res = await deployWasm(r, ROUTE, { src: new Uint8Array(r.wasm.maxComponentBytes + 1) });
    await assertProblem(res, 413, "payload-too-large");
    assert.equal(r.wasm.compiles.length, 0, "an oversized body is never compiled");
    await touchedNothing(r);
  });

  it("takes the cap as the smaller of maxObjectBytes and the driver's, inclusive", async () => {
    const at = COMPONENT.length;
    const a = wasmRig({ wasm: Object.assign(fakeWasm(), { maxComponentBytes: at }) });
    assert.equal((await deployWasm(a, ROUTE)).status, 201, "a body of exactly the driver cap");
    const b = wasmRig({ wasm: Object.assign(fakeWasm(), { maxComponentBytes: at - 1 }) });
    await assertProblem(await deployWasm(b, ROUTE), 413, "payload-too-large");
    const c = wasmRig({ maxObjectBytes: at - 1 });
    await assertProblem(await deployWasm(c, ROUTE), 413, "payload-too-large");
    assert.equal(b.wasm.compiles.length + c.wasm.compiles.length, 0);
  });

  it("validates before any store read, and the artifact is put only after the record is written", async () => {
    let atCompile: { verbs: string[]; artifacts: string[] } | undefined;
    let recordAtPut: unknown = "never put";
    let r: R;
    const wasm = fakeWasm(() => {
      atCompile = { verbs: [...r.verbs.calls], artifacts: [...(r.artifacts?.calls ?? [])] };
      return envelope();
    });
    r = wasmRig({
      wasm,
      artifacts: (inner) => ({
        ...inner,
        put: async (k, b) => {
          recordAtPut = await r.innerVerbs.get("animals/dogs/fido", "noise");
          return inner.put(k, b);
        },
      }),
    });
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    assert.deepEqual(atCompile, { verbs: [], artifacts: [] }, "no store call precedes VALIDATE");
    assert.ok(recordAtPut, "the record was already written when the artifact was put");
    assert.equal(calls(r.artifacts, "put"), 1, "the put fired");
  });
});

describe("component deploy: how compile outcomes answer", () => {
  const cases: [string, CompileOutcome, number, string][] = [
    [
      "disallowed-import",
      refuse("disallowed-import", "imports wasi:sockets/tcp"),
      403,
      "disallowed-import",
    ],
    ["invalid-component", refuse("invalid-component", "not a component"), 400, "invalid-component"],
    // H14: a compiler that ran out of memory is the caller's component; any other trap is the host's.
    [
      "the H14 memory trap",
      refuse(
        "invalid-component",
        "compiling the component needs more memory than this host allows",
      ),
      400,
      "invalid-component",
    ],
    [
      "the H14 other trap",
      refuse("internal", "the host could not compile the component"),
      500,
      "internal",
    ],
    ["the validate limit", refuse("timeout", "validate limit"), 503, "unavailable"],
    [
      "a driver that is unavailable",
      refuse("unavailable", "no compiler modules"),
      503,
      "unavailable",
    ],
    ["host-error", refuse("host-error", "boom"), 500, "internal"],
    ["internal", refuse("internal", "boom"), 500, "internal"],
    ["payload-too-large from the driver", refuse("payload-too-large", "big"), 500, "internal"],
  ];
  for (const [what, outcome, status, code] of cases) {
    it(`${what} is ${status} ${code}, and nothing is recorded or put`, async () => {
      const r = wasmRig({ wasm: fakeWasm(() => outcome) });
      const res = await deployWasm(r, ROUTE);
      const b = await assertProblem(res, status, code);
      assert.equal(r.wasm.compiles.length, 1, "the fake driver was asked once");
      // A 503 shows no driver text (ADR 0023 section 5); the 400 and 403 refusals are the caller's and name theirs.
      if (!outcome.ok && status !== 500 && status !== 503)
        assert.match(
          String(b.detail),
          new RegExp(outcome.error.message.split(" ").slice(0, 3).join(" ")),
        );
      await touchedNothing(r);
    });
  }

  it("does not leak the driver's message on a 500", async () => {
    const r = wasmRig({ wasm: fakeWasm(() => refuse("internal", "/secret/host/path leaked")) });
    const b = await assertProblem(await deployWasm(r, ROUTE), 500, "internal");
    assert.doesNotMatch(JSON.stringify(b), /secret/);
  });
});

describe("component deploy: the core's own import check (H8)", () => {
  for (const iface of ["identity", "event", "llm", "webhook", "bogus"]) {
    it(`refuses an import of rest-act:plugin/${iface} 403 disallowed-import naming it`, async () => {
      const imports = ["rest-act:plugin/types@0.1.0", `rest-act:plugin/${iface}@0.1.0`];
      const r = wasmRig({ wasm: fakeWasm(() => envelope({ imports })) });
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `import rest-act:plugin/${iface}@0.1.0 is not allowed`);
      assert.equal(r.wasm.compiles.length, 1, "compiled, then refused by the core");
      await touchedNothing(r);
    });
  }

  it("refuses a namespace that is neither rest-act:plugin/ nor wasi: even if the runner let it through", async () => {
    const r = wasmRig({
      wasm: fakeWasm(() =>
        envelope({ imports: ["rest-act:plugin/types@0.1.0", "evil:pkg/thing@1.0.0"] }),
      ),
    });
    const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
    assert.match(String(b.detail), /evil:pkg\/thing@1\.0\.0/);
    await touchedNothing(r);
  });

  it("names a refused import even when allowed ones come with it", async () => {
    const r = wasmRig({
      wasm: fakeWasm(() => envelope({ imports: [...IMPORTS, "rest-act:plugin/identity@0.1.0"] })),
    });
    await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
    await touchedNothing(r);
  });

  it("accepts compose and object although this core advertises neither token", async () => {
    const r = wasmRig({
      wasm: fakeWasm(() =>
        envelope({
          imports: [
            "rest-act:plugin/types@0.1.0",
            "rest-act:plugin/compose@0.1.0",
            "rest-act:plugin/object@0.1.0",
          ],
        }),
      ),
    });
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
  });
});

const REQ = "rest-act:plugin/request@0.1.0";
const RESP = "rest-act:plugin/response@0.1.0";
const withImports = (...extra: string[]) => envelope({ imports: [...IMPORTS, ...extra] });
// Both refusals compile once, then leave every store untouched.
async function refusedAfterOneCompile(r: R) {
  assert.equal(r.wasm.compiles.length, 1, "compiled, then refused by the core");
  await touchedNothing(r);
}

describe("component deploy: H16, request and response imports", () => {
  // The default rig advertises verb-http-handler; these rigs do not.
  for (const [what, iface] of [
    ["request", REQ],
    ["response", RESP],
  ] as const) {
    it(`without verb-http-handler, an import of ${what} is 403 naming it as declared`, async () => {
      const r = wasmRig({ httpVerbs: undefined, wasm: fakeWasm(() => withImports(iface)) });
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden interface '${iface}'`);
      await refusedAfterOneCompile(r);
    });
  }

  it("with verb-http-handler, an import of response@0.1.1 is 400 invalid-input naming http", async () => {
    const r = wasmRig({ wasm: fakeWasm(() => withImports("rest-act:plugin/response@0.1.1")) });
    const b = await assertProblem(await deployWasm(r, ROUTE), 400, "invalid-input");
    assert.equal(
      b.detail,
      "the component imports rest-act:plugin/response@0.1.1 but is deployed without the http parameter (http=true)",
    );
    assert.equal((b.errors as { source: { parameter: string } }[])[0]?.source.parameter, "http");
    await refusedAfterOneCompile(r);
  });

  it("the first request or response import is named, matched with build metadata stripped", async () => {
    const first = "rest-act:plugin/response@0.1.0+x";
    const r = wasmRig({ wasm: fakeWasm(() => withImports(first, REQ)) });
    const b = await assertProblem(await deployWasm(r, ROUTE), 400, "invalid-input");
    assert.match(String(b.detail), new RegExp(`imports ${first.replace(/[+.]/g, "\\$&")} but`));
    await refusedAfterOneCompile(r);
  });

  // The record the write would replace decides H16's 400 on a PUT; over an HTTP verb the write is accepted (below).
  it("PUT .../code of such a component over a non-HTTP component verb is the same 400", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    const before = await rec(r);
    const writesBefore = r.verbs.calls.filter((c) => c !== "get" && c !== "list").length;
    r.wasm.compiles.length = 0;
    r.wasm.next = () => withImports(REQ);
    const b = await assertProblem(
      await putWasm(r, VERB, { src: COMPONENT2 }),
      400,
      "invalid-input",
    );
    assert.match(String(b.detail), /http=true/);
    assert.equal(r.wasm.compiles.length, 1, "compiled once");
    assert.equal(calls(r.artifacts, "put"), 1, "no new put");
    assert.equal(
      r.verbs.calls.filter((c) => c !== "get" && c !== "list").length,
      writesBefore,
      "no VerbStore write",
    );
    const after = await rec(r);
    for (const k of ["code", "artifactHashes", "lang"] as const)
      assert.deepEqual(after?.[k], before?.[k], `${k} kept`);
    assert.deepEqual(after?.declarations.imports, before?.declarations.imports);
  });

  // A stored record whose declarations are null or undefined is not an HTTP verb, so the same 400 answers and nothing
  // is written (#293). `names` starts empty so the deploy writes a well-formed record, and is filled to arm the interception.
  for (const [what, made] of [
    ["null", () => null],
    ["undefined", () => undefined],
  ] as const) {
    for (const [ifaceName, iface] of [
      ["request", REQ],
      ["response", RESP],
    ] as const) {
      it(`PUT .../code importing ${ifaceName} over a record whose declarations are ${what} is 400 invalid-input and writes nothing`, async () => {
        const hits = { n: 0 };
        const names: string[] = [];
        const r = wasmRig({
          verbs: (v) => malformedThrough(names, made as never, hits)(v),
        });
        await deployWasm(r, ROUTE);
        names.push("noise");
        const writesBefore = r.verbs.calls.filter((c) => c !== "get" && c !== "list").length;
        r.wasm.next = () => withImports(iface);
        let res: Response | undefined;
        await assert.doesNotReject(async () => {
          res = await putWasm(r, VERB, { src: COMPONENT2 });
        });
        assert.ok(hits.n > 0, "the record was handed back through the interception");
        const b = await assertProblem(res as Response, 400, "invalid-input");
        assert.match(String(b.detail), /http=true/);
        assert.equal(
          r.verbs.calls.filter((c) => c !== "get" && c !== "list").length,
          writesBefore,
          "no VerbStore write",
        );
      });
    }
  }

  it("an unimplemented interface outranks H16: identity with request is 403 naming identity", async () => {
    const r = wasmRig({
      wasm: fakeWasm(() => withImports(REQ, "rest-act:plugin/identity@0.1.0")),
    });
    const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
    assert.equal(b.detail, "import rest-act:plugin/identity@0.1.0 is not allowed");
    await refusedAfterOneCompile(r);
  });
});

const HTTP_ENV = () => envelope({ imports: HTTP_IMPORTS, functions: HTTP_FUNCTIONS });
const NEITHER = () => envelope({ imports: ["rest-act:plugin/types@0.1.0"], functions: [] });
const ifacesOf = async (r: R, route = ROUTE) => {
  const entry = await entryFor(r, route, "alice");
  const meta = (await (await r.call("GET", `/${route}/meta`, { as: "alice" })).json()) as Record<
    string,
    unknown
  >;
  const of = (o: Record<string, unknown> | undefined) =>
    (member(o, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
  assert.deepEqual(of(meta), of(entry), "discovery and meta agree");
  return { entry, interfaces: of(entry) };
};

// #174: a component that imports request or response is an HTTP verb when the write declares it (H16, H§http-deploy).
describe("component deploy: http=true (#174)", () => {
  it("a component importing request and response is 201 and the record holds httpVerb and both imports", async () => {
    const r = wasmRig({ wasm: fakeWasm(HTTP_ENV) });
    const res = await deployWasm(r, ROUTE, { query: "http=true" });
    assert.equal(res.status, 201, await res.clone().text());
    const rc = await rec(r);
    assert.ok(rc?.declarations.httpVerb, "the declaration is stored");
    assert.deepEqual(rc?.declarations.imports, STORED_HTTP_IMPORTS);
    assert.equal(rc?.lang, "application/wasm");
    const { entry, interfaces } = await ifacesOf(r);
    assert.ok(member(entry, "httpVerb"), "discovery shows httpVerb");
    assert.deepEqual(
      interfaces,
      STORED_HTTP_IMPORTS,
      "interfaces lists each of request and response",
    );
  });

  it("a component importing neither is 201 as an HTTP verb and interfaces lists neither", async () => {
    const r = wasmRig({ wasm: fakeWasm(NEITHER) });
    assert.equal((await deployWasm(r, ROUTE, { query: "http=true" })).status, 201);
    const { entry, interfaces } = await ifacesOf(r);
    assert.ok(member(entry, "httpVerb"));
    assert.ok(!(interfaces ?? []).some((i) => /\/(request|response)$/.test(i)), String(interfaces));
  });

  it("without http, and with http=false, an importing component stays 400 naming http and stores nothing", async () => {
    for (const query of ["", "http=false"]) {
      const r = wasmRig({ wasm: fakeWasm(HTTP_ENV) });
      const b = await assertProblem(await deployWasm(r, ROUTE, { query }), 400, "invalid-input");
      assert.equal((b.errors as { source: { parameter: string } }[])[0]?.source.parameter, "http");
      await refusedAfterOneCompile(r);
    }
  });

  it("without verb-http-handler an importing component is 403 and http is an unrecognized parameter (400)", async () => {
    const r = wasmRig({ httpVerbs: undefined, wasm: fakeWasm(HTTP_ENV) });
    await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
    const r2 = wasmRig({ httpVerbs: undefined, wasm: fakeWasm(NEITHER) });
    await assertProblem(await deployWasm(r2, ROUTE, { query: "http=true" }), 400, "invalid-input");
  });
});

// The record a PUT would replace decides H16's 400, after authority and the size check (ADR 0015 section 3 step 4.2).
describe("PUT .../code of a component over an HTTP verb (#174, H§http-deploy)", () => {
  const importing = () => fakeWasm(HTTP_ENV);

  for (const over of ["script", "component"] as const) {
    it(`an importing component over an HTTP ${over} is 200, keeps httpVerb, and replaces imports, hash and pin`, async () => {
      const r = wasmRig({ wasm: importing() });
      if (over === "script")
        assert.equal((await deploy(r, ROUTE, { as: "alice", query: "http=true" })).status, 201);
      else assert.equal((await deployWasm(r, ROUTE, { query: "http=true" })).status, 201);
      const before = await rec(r);
      r.wasm.pin = "pin-2";
      r.wasm.next = () =>
        envelope({ artifactSha256: ENV_SHA2, imports: HTTP_IMPORTS, functions: HTTP_FUNCTIONS });
      const res = await putWasm(r, VERB, { src: COMPONENT2 });
      assert.equal(res.status, 200, await res.clone().text());
      const after = await rec(r);
      assert.deepEqual(
        after?.declarations.httpVerb,
        before?.declarations.httpVerb,
        "declaration kept",
      );
      assert.deepEqual(after?.declarations.imports, STORED_HTTP_IMPORTS);
      assert.equal(after?.lang, "application/wasm");
      assert.deepEqual(after?.artifactHashes, [{ pin: "pin-2", sha256: ENV_SHA2 }]);
      assert.deepEqual(after?.code, COMPONENT2);
    });
  }

  it("a component importing neither over an HTTP verb is 200 and the verb stays an HTTP verb", async () => {
    const r = wasmRig({ wasm: fakeWasm(NEITHER) });
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: "http=true" })).status, 201);
    const res = await putWasm(r, VERB, { src: COMPONENT2 });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok((await rec(r))?.declarations.httpVerb, "still an HTTP verb");
    assert.equal((await rec(r))?.lang, "application/wasm");
  });

  it("an importing component over a non-HTTP script verb, at its path or inherited, is 400 naming http and writes nothing", async () => {
    for (const setup of ["script", "inherited"]) {
      const r = wasmRig({ wasm: importing() });
      if (setup === "inherited") await putRaw(r, "animals:noise");
      if (setup === "script") assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
      const before = await rec(r);
      const writes = () =>
        r.verbs.calls.filter((c) => !["get", "list", "candidates"].includes(c)).length;
      const writesBefore = writes();
      const b = await assertProblem(await putWasm(r, VERB), 400, "invalid-input");
      assert.match(String(b.detail), /http=true/, setup);
      assert.equal(r.wasm.compiles.length, 1, `${setup}: compiled once`);
      assert.equal(calls(r.artifacts, "put"), 0, `${setup}: no artifact put`);
      assert.equal(writes(), writesBefore, `${setup}: no VerbStore write`);
      assert.deepEqual(await rec(r), before, `${setup}: the record is untouched`);
    }
  });

  // Negative: the 400 would tell a caller who may not write whether the verb is an HTTP verb.
  it("bob, who may not write alice's non-HTTP verb, gets 403 forbidden and not the 400", async () => {
    const r = wasmRig({ wasm: importing() });
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    await assertProblem(await putWasm(r, VERB, { as: "bob" }), 403, "forbidden");
    assert.equal(calls(r.artifacts, "put"), 0);
  });

  it("on a core without the token an importing component is 403 disallowed-import with no store read", async () => {
    const r = wasmRig({ httpVerbs: undefined, wasm: importing() });
    await assertProblem(await putWasm(r, VERB), 403, "disallowed-import");
    assert.deepEqual(r.verbs.calls, [], "the VerbStore was not read");
    assert.deepEqual(r.artifacts?.calls, []);
  });

  // H15 and H16 both refuse a write; H16's read of the record does not come first.
  it("an importing component that also declares object#get-bytes over a non-HTTP verb is 403 naming the method", async () => {
    const OBJ = "rest-act:plugin/object@0.1.0";
    const r = wasmRig({
      wasm: fakeWasm(() =>
        envelope({
          imports: [...HTTP_IMPORTS, OBJ],
          functions: [...HTTP_FUNCTIONS, `${OBJ}#get-bytes`],
        }),
      ),
    });
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    const b = await assertProblem(await putWasm(r, VERB), 403, "disallowed-import");
    assert.equal(b.detail, `module imports forbidden method '${OBJ}#get-bytes'`);
    assert.equal(calls(r.artifacts, "put"), 0);
  });
});

describe("component deploy: H15, methods restact-js does not implement", () => {
  const OBJ = "rest-act:plugin/object@0.1.0";
  const deployWith = (
    functions: string[] | null,
    imports = IMPORTS,
    r = wasmRig({
      wasm: fakeWasm(() => envelope({ imports, functions })),
    }),
  ) => deployWasm(r, ROUTE).then((res) => ({ res, r }));

  for (const fn of [
    "get-bytes",
    "get-bytes-at",
    "set-bytes",
    "set-bytes-at",
    "remove-bytes",
    "remove-bytes-at",
    "set-subject",
    "set-subject-at",
  ]) {
    it(`refuses ${OBJ}#${fn} 403 naming the entry`, async () => {
      const { res, r } = await deployWith([...FUNCTIONS, `${OBJ}#${fn}`]);
      const b = await assertProblem(res, 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden method '${OBJ}#${fn}'`);
      await refusedAfterOneCompile(r);
    });
  }

  const REQUEST = "rest-act:plugin/request@0.1.0";
  for (const fn of ["query", "query-all"]) {
    it(`accepts ${REQUEST}#${fn} where method and header are: 201 with http=true, 400 without`, async () => {
      const r = wasmRig({
        wasm: fakeWasm(() =>
          envelope({
            imports: [...IMPORTS, REQUEST],
            functions: [`${REQUEST}#method`, `${REQUEST}#${fn}`],
          }),
        ),
      });
      const b = await assertProblem(await deployWasm(r, ROUTE), 400, "invalid-input");
      assert.match(String(b.detail), /http=true/);
      const res = await deployWasm(r, ROUTE, { query: "http=true&request_query=tag" });
      assert.equal(res.status, 201, await res.clone().text());
      const httpVerb = (await rec(r))?.declarations.httpVerb as { requestQuery?: unknown };
      assert.deepEqual(httpVerb.requestQuery, ["tag"]);
    });
  }

  // #939: api-root is host's, beside log, and ambient: no http=true and no httpVerbs.
  const HOST = "rest-act:plugin/host@0.1.0";
  const OTHERS = IMPORTS.filter((i) => i !== HOST);
  const importing = (imports: string[], ...functions: string[]) =>
    fakeWasm(() => envelope({ imports, functions }));

  for (const [name, o, query] of [
    ["without http=true", {}, undefined],
    ["with http=true", {}, "http=true"],
    ["on a core without httpVerbs", { httpVerbs: undefined }, undefined],
  ] as const) {
    it(`accepts ${HOST}#api-root ${name}`, async () => {
      const wasm = importing([...OTHERS, HOST], `${HOST}#log`, `${HOST}#api-root`);
      const r = wasmRig({ wasm, ...o });
      const res = await deployWasm(r, ROUTE, query ? { query } : {});
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(r.wasm.compiles.length, 1, "the component was compiled and read");
    });
  }

  it(`refuses ${REQUEST}#api-root 403 naming the entry, with http=true on a core with verb-http-handler`, async () => {
    const r = wasmRig({ wasm: importing([...IMPORTS, REQUEST], `${REQUEST}#api-root`) });
    const res = await deployWasm(r, ROUTE, { query: "http=true" });
    const b = await assertProblem(res, 403, "disallowed-import");
    assert.equal(b.detail, `module imports forbidden method '${REQUEST}#api-root'`);
    await refusedAfterOneCompile(r);
  });

  it(`without http=true, ${REQUEST}#method is 400 invalid-input naming http`, async () => {
    const r = wasmRig({ wasm: importing([...IMPORTS, REQUEST], `${REQUEST}#method`) });
    const b = await assertProblem(await deployWasm(r, ROUTE), 400, "invalid-input");
    assert.equal(
      b.detail,
      `the component imports ${REQUEST} but is deployed without the http parameter (http=true)`,
    );
    await refusedAfterOneCompile(r);
  });

  // A function a later pair adds (ADR 0015 section 3 step 4.3).
  for (const entry of [
    `${REQUEST}#later`,
    "rest-act:plugin/response@0.1.0#later",
    `${HOST}#later`,
  ]) {
    it(`refuses ${entry} 403 naming the entry, with http=true`, async () => {
      const iface = entry.slice(0, entry.lastIndexOf("#"));
      const r = wasmRig({
        wasm: fakeWasm(() => envelope({ imports: [...IMPORTS, iface], functions: [entry] })),
      });
      const res = await deployWasm(r, ROUTE, { query: "http=true" });
      const b = await assertProblem(res, 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden method '${entry}'`);
      await refusedAfterOneCompile(r);
    });
  }

  it(`refuses ${REQUEST}#method 403 when the interface is not imported`, async () => {
    const r = wasmRig({ wasm: importing(IMPORTS, `${REQUEST}#method`) });
    const res = await deployWasm(r, ROUTE, { query: "http=true" });
    await assertProblem(res, 403, "disallowed-import");
    await refusedAfterOneCompile(r);
  });

  it("matches the interface with its version stripped, across every entry", async () => {
    const { res, r } = await deployWith(
      [`${OBJ}#get`, "rest-act:plugin/object@0.1.1#get-bytes"],
      [...IMPORTS, "rest-act:plugin/object@0.1.1"],
    );
    const b = await assertProblem(res, 403, "disallowed-import");
    assert.equal(
      b.detail,
      "module imports forbidden method 'rest-act:plugin/object@0.1.1#get-bytes'",
    );
    await refusedAfterOneCompile(r);
  });

  it("splits each entry at its last #", async () => {
    const entry = "rest-act:plugin/object@0.1.0+a#b#get-bytes";
    const { res, r } = await deployWith([entry]);
    const b = await assertProblem(res, 403, "disallowed-import");
    assert.equal(b.detail, `module imports forbidden method '${entry}'`);
    await refusedAfterOneCompile(r);
  });

  // ADR 0025: a host with no object token refuses the interface at upload (see "the host's grants at upload"), so
  // these are accepted where the object grant is full, which is where the object tokens are advertised.
  it("accepts path, set, set-at, get-at, set-at-if, remove, remove-at, delete, delete-at, shape and shape-at on a host that advertises the full object tokens", async () => {
    const r = wasmRig({
      wasm: fakeWasm(() =>
        envelope({
          functions: [
            "path",
            "set",
            "set-at",
            "get-at",
            "set-at-if",
            "remove",
            "remove-at",
            "delete",
            "delete-at",
            "shape",
            "shape-at",
          ].map((f) => `${OBJ}#${f}`),
        }),
      ),
    });
    const d = (await (await discovery(r, "alice")).json()) as { service: { features: string[] } };
    for (const t of [
      "object-cas",
      "object-remove",
      "object-delete",
      "object-self-path",
      "object-data-access",
    ])
      assert.ok(d.service.features.includes(t), `${t} is advertised`);
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    assert.deepEqual((await rec(r))?.declarations.imports, [
      "rest-act:plugin/host",
      "rest-act:plugin/object",
    ]);
  });

  it("a method of another accepted interface is checked too: host#query is 403, compose#invoke and host#log pass", async () => {
    const ok = await deployWith(
      ["rest-act:plugin/compose@0.1.0#invoke", "rest-act:plugin/host@0.1.0#log"],
      [...IMPORTS, "rest-act:plugin/compose@0.1.0"],
    );
    assert.equal(ok.res.status, 201);
    const { res, r } = await deployWith(["rest-act:plugin/host@0.1.0#query"]);
    const b = await assertProblem(res, 403, "disallowed-import");
    assert.equal(b.detail, "module imports forbidden method 'rest-act:plugin/host@0.1.0#query'");
    await refusedAfterOneCompile(r);
  });

  // H15 is an allow-list over every non-wasi interface, not only the ones the import check admits. The function list
  // names interfaces the import list does not, so H15 is what refuses (step 1 and H16 look at imports only).
  for (const entry of [
    "rest-act:plugin/types@0.1.0#x",
    "rest-act:plugin/identity@0.1.0#subject",
    "rest-act:plugin/request@0.1.0#method",
    "evil:pkg/iface@1.0.0#f",
  ]) {
    it(`refuses ${entry} 403 although no import names its interface`, async () => {
      const { res, r } = await deployWith([`${OBJ}#get`, entry]);
      const b = await assertProblem(res, 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden method '${entry}'`);
      await refusedAfterOneCompile(r);
    });
  }

  // Object.prototype names must not read as allow-list members, nor throw.
  for (const entry of ["constructor#x", "__proto__#get", "toString#log"]) {
    it(`answers ${entry} with a 403, never a thrown error`, async () => {
      const { res, r } = await deployWith([entry]);
      const b = await assertProblem(res, 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden method '${entry}'`);
      await refusedAfterOneCompile(r);
    });
  }

  it("a wasi function entry is not checked", async () => {
    const { res } = await deployWith(["wasi:random/random@0.2.12#anything"]);
    assert.equal(res.status, 201);
  });

  it("H16 outranks H15: request with object#get-bytes answers H16's 400", async () => {
    const { res, r } = await deployWith([`${OBJ}#get-bytes`], [...IMPORTS, REQ]);
    const b = await assertProblem(res, 400, "invalid-input");
    assert.match(String(b.detail), /http=true/);
    await refusedAfterOneCompile(r);
  });

  it("a driver answer with no function list is 500 internal and records nothing", async () => {
    const { res, r } = await deployWith(null);
    await assertProblem(res, 500, "internal");
    await refusedAfterOneCompile(r);
  });

  it("a function entry with no # is 500 internal and records nothing", async () => {
    const { res, r } = await deployWith([`${OBJ}#get`, "rest-act:plugin/object@0.1.0"]);
    await assertProblem(res, 500, "internal");
    await refusedAfterOneCompile(r);
  });
});

// ADR 0025 section 6: what the host grants decides what a component may import, at POST /act/modules and at PUT .../code.
// `grants` is passed through grantWasmRig; the other hosts need no option.
describe("component deploy: the host's grants at upload (ADR 0025 section 6)", () => {
  const COMPOSE = "rest-act:plugin/compose@0.1.0";
  const OBJ = "rest-act:plugin/object@0.1.0";
  const OBJECT_IFACE = "rest-act:plugin/object";
  const readOnly = (i: ObjectStore): ObjectStore => {
    const { putObject: _p, deleteObject: _d, ...rest } = i;
    return rest;
  };
  const objFns = (...names: string[]) => names.map((f) => `${OBJ}#${f}`);
  const listedOf = async (r: R) => {
    const entry = await entryFor(r, ROUTE, "alice");
    const meta = (await (await r.call("GET", `/${ROUTE}/meta`, { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    const ifaces = (o: Record<string, unknown> | undefined) =>
      (member(o, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
    assert.deepEqual(ifaces(meta), ifaces(entry), "discovery and meta list one thing");
    return ifaces(entry) ?? [];
  };

  // Each host refuses an import it cannot grant, named as the component declared it, before any store call.
  type Host = [name: string, mk: () => R, imported: string];
  const refused: Host[] = [
    [
      "a compose-denying ceiling refuses compose",
      () =>
        grantWasmRig({
          grants: { compose: "deny" },
          composes: true,
          wasm: fakeWasm(() => envelope({ imports: [...IMPORTS, COMPOSE] })),
        }) as unknown as R,
      COMPOSE,
    ],
    [
      "an object-denying ceiling refuses object",
      () => grantWasmRig({ grants: { object: "deny" }, composes: true }) as unknown as R,
      "rest-act:plugin/object@0.1.0",
    ],
    [
      "in process over an async ObjectStore, where reads cannot bind, refuses object",
      () => wasmRig({ objects: asyncStore }),
      "rest-act:plugin/object@0.1.0",
    ],
  ];
  for (const [name, mk, imported] of refused) {
    it(`POST /act/modules: ${name}: 403 disallowed-import naming the import, nothing stored`, async () => {
      const r = mk();
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `import ${imported} is not allowed`);
      await refusedAfterOneCompile(r);
    });
    it(`PUT .../code: ${name}: 403 disallowed-import naming the import, nothing stored`, async () => {
      const r = mk();
      const b = await assertProblem(await putWasm(r, VERB), 403, "disallowed-import");
      assert.equal(b.detail, `import ${imported} is not allowed`);
      await refusedAfterOneCompile(r);
    });
  }

  it("compose on a host that only does not advertise composition stays accepted (ADR 0015), and the ceiling is the only refusal", async () => {
    const r = wasmRig({ wasm: fakeWasm(() => envelope({ imports: [...IMPORTS, COMPOSE] })) });
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    // the same component under a ceiling that allows everything is the same
    const open = grantWasmRig({
      grants: { compose: "allow", object: "allow" },
      wasm: fakeWasm(() => envelope({ imports: [...IMPORTS, COMPOSE] })),
    });
    assert.equal((await deployWasm(open as never, ROUTE)).status, 201);
  });

  describe("on a read-tier host (a read-only store)", () => {
    // Without `scan`: with it the tier supplies query and an import of it is accepted (ADR 0031 section 7).
    const mk = (functions: string[] | null, imports = IMPORTS) =>
      wasmRig({
        objects: (i) => noScan(readOnly(i)),
        wasm: fakeWasm(() => envelope({ imports, functions })),
      });
    const TIER =
      "the server offers only the read tier of rest-act:plugin/object; the component also imports";

    it("refuses set, set-at-if, shape and query, naming each once in WIT order, whatever order the list gave them", async () => {
      const r = mk(objFns("query", "shape", "set-at-if", "set", "path", "get", "get-at", "set"));
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `${TIER} 'set', 'set-at-if', 'shape', 'query'`);
      await refusedAfterOneCompile(r);
    });

    // The twenty-one functions of the interface outside the tier, in the order of the Objects draft's WIT block, written out
    // here and not read from the code under test.
    const OUTSIDE_TIER = [
      "set",
      "set-at",
      "set-at-if",
      "update-at",
      "update-at-if",
      "set-subject",
      "set-subject-at",
      "remove",
      "remove-at",
      "delete",
      "delete-at",
      "shape",
      "shape-at",
      "get-bytes",
      "get-bytes-at",
      "set-bytes",
      "set-bytes-at",
      "remove-bytes",
      "remove-bytes-at",
      "query",
      "query-select",
    ];

    it("names all twenty-one functions outside the tier, once each and in WIT order, when the list gave them in reverse", async () => {
      const r = mk(objFns("path", "get", "get-at", ...[...OUTSIDE_TIER].reverse()));
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `${TIER} ${OUTSIDE_TIER.map((n) => `'${n}'`).join(", ")}`);
      await refusedAfterOneCompile(r);
    });

    for (const fn of OUTSIDE_TIER) {
      it(`names ${fn} alone when it is the only function outside the tier`, async () => {
        const r = mk(objFns("path", "get", "get-at", fn));
        const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
        assert.equal(b.detail, `${TIER} '${fn}'`);
        await refusedAfterOneCompile(r);
      });
    }

    it("names a function once when the component imports the interface under two versions", async () => {
      const r = mk(
        [
          ...objFns("path", "get", "set"),
          "rest-act:plugin/object@0.1.1#set",
          "rest-act:plugin/object@0.1.1#shape",
        ],
        [...IMPORTS, "rest-act:plugin/object@0.1.1"],
      );
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `${TIER} 'set', 'shape'`);
      await refusedAfterOneCompile(r);
    });

    it("refuses on PUT .../code too, and with object=deny", async () => {
      const put = mk(objFns("get", "set-at"));
      const b = await assertProblem(await putWasm(put, VERB), 403, "disallowed-import");
      assert.equal(b.detail, `${TIER} 'set-at'`);
      await refusedAfterOneCompile(put);
      const deny = mk(objFns("get", "set-at"));
      await assertProblem(
        await deployWasm(deny, ROUTE, { query: "object=deny" }),
        403,
        "disallowed-import",
      );
      await refusedAfterOneCompile(deny);
    });

    it("names a byte or subject function the tier lacks, ahead of H15's own refusal", async () => {
      const r = mk(objFns("get", "get-bytes"));
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `${TIER} 'get-bytes'`);
      await refusedAfterOneCompile(r);
    });

    it("accepts path, get and get-at alone, and lists object", async () => {
      const r = mk(objFns("path", "get", "get-at"));
      assert.equal((await deployWasm(r, ROUTE)).status, 201);
      assert.ok((await listedOf(r)).includes(OBJECT_IFACE));
      assert.deepEqual((await rec(r))?.declarations.imports, [
        "rest-act:plugin/host",
        "rest-act:plugin/object",
      ]);
    });

    it("accepts a component that imports the interface with no function, and lists object", async () => {
      const r = mk(["rest-act:plugin/host@0.1.0#log"]);
      assert.equal((await deployWasm(r, ROUTE)).status, 201);
      assert.ok((await listedOf(r)).includes(OBJECT_IFACE));
    });

    it("H16 still comes first, and a missing or malformed function list is 500", async () => {
      const h16 = mk(objFns("set"), [...IMPORTS, REQ]);
      const b = await assertProblem(await deployWasm(h16, ROUTE), 400, "invalid-input");
      assert.match(String(b.detail), /http=true/);
      await refusedAfterOneCompile(h16);
      const none = mk(null);
      await assertProblem(await deployWasm(none, ROUTE), 500, "internal");
      await refusedAfterOneCompile(none);
      const bad = mk([`${OBJ}#set`, OBJ]);
      await assertProblem(await deployWasm(bad, ROUTE), 500, "internal");
      await refusedAfterOneCompile(bad);
    });

    it("a function the WIT does not define falls to H15's refusal, as on a full host", async () => {
      const r = mk(objFns("get", "frobnicate"));
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden method '${OBJ}#frobnicate'`);
      await refusedAfterOneCompile(r);
    });
  });

  describe("on a full host the ten stay accepted and H15 keeps its answers", () => {
    it("accepts get, set, set-at, set-at-if, remove, shape and shape-at together", async () => {
      const r = wasmRig({
        wasm: fakeWasm(() =>
          envelope({
            functions: objFns("get", "set", "set-at", "set-at-if", "remove", "shape", "shape-at"),
          }),
        ),
      });
      assert.equal((await deployWasm(r, ROUTE)).status, 201);
    });
    it("refuses get-bytes with H15's wording, not the read tier's", async () => {
      const r = wasmRig({
        wasm: fakeWasm(() => envelope({ functions: objFns("get", "get-bytes") })),
      });
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden method '${OBJ}#get-bytes'`);
    });
  });

  // ADR 0031 section 7: `query` is accepted where verb-object-query is advertised and refused 403 elsewhere.
  describe("an import of query follows the verb-object-query token", () => {
    const TIER =
      "the server offers only the read tier of rest-act:plugin/object; the component also imports";
    const wasm = () => fakeWasm(() => envelope({ functions: objFns("get", "query") }));
    const hosts: [string, () => R, string | undefined][] = [
      ["a full host with scan", () => wasmRig({ wasm: wasm() }), undefined],
      ["a read-tier host with scan", () => wasmRig({ objects: readOnly, wasm: wasm() }), undefined],
      [
        "a full host without scan",
        () => wasmRig({ objects: noScan, wasm: wasm() }),
        `module imports forbidden method '${OBJ}#query'`,
      ],
      [
        "a read-tier host without scan",
        () => wasmRig({ objects: (i) => noScan(readOnly(i)), wasm: wasm() }),
        `${TIER} 'query'`,
      ],
    ];
    for (const [name, mk, detail] of hosts) {
      for (const [how, send] of [
        ["POST /act/modules", (r: R) => deployWasm(r, ROUTE)],
        ["PUT .../code", (r: R) => putWasm(r, VERB)],
      ] as const) {
        it(`${how}: ${name}: ${detail === undefined ? "accepted and lists object" : "403 disallowed-import, nothing stored"}`, async () => {
          const r = mk();
          // A code write needs a definition to replace.
          if (how === "PUT .../code" && detail === undefined) await putRaw(r, ROUTE);
          const res = await send(r);
          if (detail === undefined) {
            assert.equal(res.ok, true, await res.clone().text());
            assert.ok((await listedOf(r)).includes(OBJECT_IFACE));
          } else {
            const b = await assertProblem(res, 403, "disallowed-import");
            assert.equal(b.detail, detail);
            await refusedAfterOneCompile(r);
          }
          // After the store checks: discovery lists the verb store itself.
          const f = (
            (await (await discovery(r, "alice")).json()) as { service: { features: string[] } }
          ).service.features;
          assert.equal(f.includes("verb-object-query"), detail === undefined, "the token decides");
        });
      }
    }

    it("a host with no object grant refuses the interface, so a query import is refused there too", async () => {
      const r = grantWasmRig({ grants: { object: "deny" }, wasm: wasm() }) as unknown as R;
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `import ${OBJ} is not allowed`);
      await refusedAfterOneCompile(r);
    });

    it("on a read-tier host with scan, a function outside the tier is still named and query is not", async () => {
      const r = wasmRig({
        objects: readOnly,
        wasm: fakeWasm(() => envelope({ functions: objFns("get", "query", "set") })),
      });
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `${TIER} 'set'`);
    });
  });

  describe("interfaces follows the host and the deploy flags (D6, D7)", () => {
    const both = () => fakeWasm(() => envelope({ imports: [...IMPORTS, COMPOSE] }));
    it("compose=deny lists no compose, and object=deny no object, in the entry, meta and the deploy answer", async () => {
      for (const [flag, absent, present] of [
        ["compose=deny", "rest-act:plugin/compose", OBJECT_IFACE],
        ["object=deny", OBJECT_IFACE, "rest-act:plugin/compose"],
      ] as const) {
        const r = wasmRig({ composes: true, wasm: both() });
        const res = await deployWasm(r, ROUTE, { query: flag });
        assert.equal(res.status, 201, await res.clone().text());
        const body = (await res.json()) as Record<string, unknown>;
        const fromBody = (member(body, "capabilities") as { interfaces?: string[] } | undefined)
          ?.interfaces;
        const listed = await listedOf(r);
        assert.ok(!listed.includes(absent), `${flag}: ${absent} is withheld, got ${listed}`);
        assert.ok(listed.includes(present), `${flag}: ${present} stays, got ${listed}`);
        assert.ok(fromBody, "the deploy answer carries interfaces");
        assert.deepEqual(fromBody, listed, "the deploy answer lists the same");
      }
    });

    it("with no flag, both are listed on a host that grants both (the control)", async () => {
      const r = wasmRig({ composes: true, wasm: both() });
      assert.equal((await deployWasm(r, ROUTE)).status, 201);
      const listed = await listedOf(r);
      assert.ok(
        listed.includes("rest-act:plugin/compose") && listed.includes(OBJECT_IFACE),
        String(listed),
      );
    });

    it("D6: a component importing compose on a host without composition does not list it (its binding is not full)", async () => {
      const r = wasmRig({ wasm: both() });
      assert.equal((await deployWasm(r, ROUTE)).status, 201);
      assert.equal((await listedOf(r)).includes("rest-act:plugin/compose"), false);
    });
  });
});

// The PUT answer is the verb as discovery shows it: a widened or narrowed answer there would mislead a deployer.
describe("PUT .../code answers the same interfaces and httpVerb as the deploy answer and meta (ADR 0025 section 6)", () => {
  const ifaces = (o: Record<string, unknown> | undefined) =>
    (member(o, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
  const verbOf = async (res: Response) =>
    ((await res.json()) as { verb: Record<string, unknown> }).verb;
  // The component imports compose on a host without composition: the raw imports list it, the interfaces (D6) do not,
  // so a PUT answering the raw imports disagrees with the deploy answer.
  const two = () => fakeWasm(() => envelope({ imports: [...IMPORTS, "rest-act:plugin/compose"] }));
  const cases: [string, (r: ReturnType<typeof wasmRig>) => Promise<[Response, Response]>][] = [
    [
      "a script that is an HTTP verb",
      async (r) => [
        await deploy(r, ROUTE, { as: "alice", query: "http=true" }),
        await putCode(r, VERB, { as: "alice", src: SRC2 }),
      ],
    ],
    [
      "a component",
      async (r) => [await deployWasm(r, ROUTE), await putWasm(r, VERB, { src: COMPONENT2 })],
    ],
  ];
  for (const [name, go] of cases) {
    it(name + ": the three agree", async () => {
      const r = wasmRig(name === "a component" ? { wasm: two() } : {});
      const [dep, put] = await go(r);
      assert.equal(dep.status, 201);
      assert.equal(put.status, 200);
      const deployed = await verbOf(dep);
      const putAns = await verbOf(put);
      const meta = (await (
        await r.call("GET", `/${ROUTE}/meta`, { as: "alice" })
      ).json()) as Record<string, unknown>;
      assert.ok(
        ifaces(deployed)?.includes("rest-act:plugin/host"),
        "the premise: something listed",
      );
      if (name === "a component") {
        assert.equal(
          ifaces(deployed)?.includes("rest-act:plugin/compose"),
          false,
          "the premise: compose is imported, not listed",
        );
      }
      assert.deepEqual(ifaces(putAns), ifaces(deployed), "interfaces: PUT and deploy");
      assert.deepEqual(ifaces(putAns), ifaces(meta), "interfaces: PUT and meta");
      assert.deepEqual(putAns.httpVerb, deployed.httpVerb, "httpVerb: PUT and deploy");
      assert.deepEqual(putAns.httpVerb, member(meta, "httpVerb"), "httpVerb: PUT and meta");
    });
  }
});

describe("component deploy: the record", () => {
  it("stores the component, the envelope's hash, the driver's pin and sorted unversioned imports", async () => {
    const r = wasmRig();
    const res = await deployWasm(r, ROUTE);
    assert.equal(res.status, 201);
    const rc = await rec(r);
    assert.equal(rc?.lang, "application/wasm");
    assert.deepEqual(rc?.code, COMPONENT);
    assert.equal(rc?.owner, "alice");
    assert.deepEqual(
      rc?.artifactHashes,
      [{ pin: PIN, sha256: ENV_SHA }],
      "the driver's pin and the envelope's hash, not one computed from the component",
    );
    assert.notEqual(rc?.artifactHashes?.[0]?.sha256, sha256(COMPONENT));
    assert.equal("artifactSha256" in (rc ?? {}), false, "no single-hash field");
    assert.equal("runnerPin" in (rc ?? {}), false, "no single-pin field");
    assert.deepEqual(rc?.declarations.imports, STORED_IMPORTS);
    assert.deepEqual(
      r.wasm.compiles,
      [{ component: COMPONENT, recompile: false }],
      "a deploy compiles, never recompiles, and passes no other option",
    );
  });

  it("puts the artifact under <component sha256>-<pin> and the bytes are the envelope's", async () => {
    const r = wasmRig({ wasm: fakeWasm(() => envelope({ artifact: new Uint8Array([5, 4, 3]) })) });
    await deployWasm(r, ROUTE);
    assert.equal(calls(r.artifacts, "put"), 1);
    assert.deepEqual(
      await r.innerArtifacts.get(artifactKey(COMPONENT, PIN)),
      new Uint8Array([5, 4, 3]),
    );
  });

  it("answers 201 and keeps the record when the artifact put fails", async () => {
    const r = wasmRig({
      artifacts: (inner) => ({ ...inner, put: () => Promise.reject(new Error("kv down")) }),
    });
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    assert.deepEqual((await rec(r))?.artifactHashes, [{ pin: PIN, sha256: ENV_SHA }]);
  });

  it("does not put an artifact when the write itself fails", async () => {
    const r = wasmRig({
      // a strict create is written through putBound (ADR 0027), so both writers fail
      verbs: (inner) => ({
        ...inner,
        put: () => Promise.reject(new Error("db down")),
        putBound: () => Promise.reject(new Error("db down")),
      }),
    });
    assert.equal((await deployWasm(r, ROUTE)).status, 503);
    assert.equal(calls(r.artifacts, "put"), 0);
  });

  it("keeps the stored `imports` out of the 201 body and the discovery entry, and lists the interfaces from it", async () => {
    const r = wasmRig();
    const body = (await (await deployWasm(r, ROUTE)).json()) as Record<string, unknown>;
    assert.equal((body.verb as Record<string, unknown>).imports, undefined);
    // The body's own `imports` is the gated capabilities the verb was granted, not the stored list.
    assert.deepEqual(body.imports, ["rest-act:plugin/object"]);
    const e = await entryFor(r, ROUTE, "alice");
    assert.equal(member(e, "imports"), undefined);
    const c = member(e, "capabilities") as { interfaces: string[] };
    assert.deepEqual(
      c.interfaces,
      STORED_IMPORTS,
      "interfaces come from the imports, not the script grant",
    );
  });
});

describe("component deploy: fuel and mem_mb (ADR 0015 section 5)", () => {
  it("accepts fuel for a component and stores it as maxComputeUnits", async () => {
    const r = wasmRig();
    assert.equal((await deployWasm(r, ROUTE, { query: "fuel=1000" })).status, 201);
    assert.equal((await caps(r)).maxComputeUnits, 1000);
  });

  it("clamps fuel to 1e11", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE, { query: "fuel=999999999999999" });
    assert.equal((await caps(r)).maxComputeUnits, 100_000_000_000);
  });

  it("still refuses fuel for a script 501", async () => {
    const r = wasmRig();
    await assertProblem(
      await deploy(r, ROUTE, { as: "alice", query: "fuel=1000" }),
      501,
      "unsupported-feature",
    );
  });

  for (const [mb, want] of [
    [1024, 512 * MiB],
    [48, 48 * MiB],
    [1, MiB], // below the script heap: a component is not held to it
  ] as const) {
    it(`stores mem_mb=${mb} for a component as ${want / MiB} MiB, clamped to 512 MiB and not to the driver's`, async () => {
      const r = wasmRig();
      assert.equal((await deployWasm(r, ROUTE, { query: `mem_mb=${mb}` })).status, 201);
      assert.equal((await caps(r)).maxMemoryBytes, want);
    });
  }
});

describe("component deploy: an envelope whose hash is not a string", () => {
  for (const [what, value] of [
    ["absent", undefined],
    ["null", null],
    ["a number", 7],
    ["an object", {}],
  ] as const) {
    const bad = () => envelope({ artifactSha256: value as never });
    it(`a new verb is 500 internal and nothing is written when the hash is ${what}`, async () => {
      const r = wasmRig({ wasm: fakeWasm(bad) });
      await assertProblem(await deployWasm(r, ROUTE), 500, "internal");
      assert.deepEqual(await stored(r), []);
      assert.equal(calls(r.artifacts, "put"), 0);
    });

    it(`a code replacement is 500 internal and leaves the record and artifacts alone when the hash is ${what}`, async () => {
      const r = wasmRig();
      assert.equal((await deployWasm(r, ROUTE)).status, 201);
      const before = await rec(r);
      r.wasm.next = bad;
      await assertProblem(await putWasm(r, VERB, { src: COMPONENT2 }), 500, "internal");
      assert.deepEqual(await rec(r), before);
      assert.equal(calls(r.artifacts, "put"), 1, "only the first deploy put an artifact");
    });
  }
});

describe("replacing a component", () => {
  it("compiles a non-writer's replacement, then answers 403 and leaves the record and artifact alone", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    assert.equal(calls(r.artifacts, "put"), 1, "the first deploy put its artifact");
    const res = await deployWasm(r, ROUTE, { as: "bob", src: COMPONENT2 });
    await assertProblem(res, 403, "forbidden");
    assert.equal(r.wasm.compiles.length, 2, "VALIDATE ran before the authority decision");
    assert.deepEqual((await rec(r))?.code, COMPONENT);
    assert.deepEqual((await rec(r))?.artifactHashes, [{ pin: PIN, sha256: ENV_SHA }]);
    assert.equal(calls(r.artifacts, "put"), 1, "the refused replacement put nothing");
    assert.equal(await r.innerArtifacts.get(artifactKey(COMPONENT2, PIN)), undefined);
  });

  it("answers a non-writer's oversized replacement 413 before any compile or store read", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    r.verbs.calls.length = 0;
    const big = new Uint8Array(r.wasm.maxComponentBytes + 1);
    await assertProblem(
      await deployWasm(r, ROUTE, { as: "bob", src: big }),
      413,
      "payload-too-large",
    );
    assert.equal(r.wasm.compiles.length, 1, "only the first deploy compiled");
    assert.deepEqual(r.verbs.calls, [], "the cap comes before the store read");
  });

  it("PUT .../code over an inherited verb creates a component verb with its imports", async () => {
    const r = wasmRig();
    await putRaw(r, "animals:noise");
    assert.equal((await putWasm(r, VERB)).status, 201);
    const made = await r.innerVerbs.get("animals/dogs/fido", "noise");
    assert.deepEqual(made?.declarations.imports, STORED_IMPORTS);
  });

  it("PUT .../code replaces imports, hash and pin together with the code", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    r.wasm.pin = "pin-2";
    r.wasm.next = () =>
      envelope({ artifactSha256: ENV_SHA2, imports: ["rest-act:plugin/host@0.1.0"] });
    assert.equal((await putWasm(r, VERB, { src: COMPONENT2 })).status, 200);
    const rc = await rec(r);
    assert.deepEqual(rc?.code, COMPONENT2);
    assert.deepEqual(
      rc?.artifactHashes,
      [{ pin: "pin-2", sha256: ENV_SHA2 }],
      "the list is replaced",
    );
    assert.deepEqual(rc?.declarations.imports, ["rest-act:plugin/host"]);
    assert.ok(
      await r.innerArtifacts.get(artifactKey(COMPONENT2, "pin-2")),
      "the new artifact is keyed by the new pin",
    );
  });

  it("a refused PUT leaves the old component, hash, pin and imports", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    r.wasm.next = () => refuse("disallowed-import");
    await assertProblem(await putWasm(r, VERB, { src: COMPONENT2 }), 403, "disallowed-import");
    const rc = await rec(r);
    assert.deepEqual(rc?.code, COMPONENT);
    assert.deepEqual(rc?.artifactHashes, [{ pin: PIN, sha256: ENV_SHA }]);
    assert.deepEqual(rc?.declarations.imports, STORED_IMPORTS);
  });

  it("a script replacing a component drops imports, hash and pin", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    assert.equal((await putCode(r, VERB, { as: "alice", src: SRC })).status, 200);
    const rc = await rec(r);
    assert.equal(rc?.lang, "text/javascript");
    assert.equal(rc?.artifactHashes, undefined);
    assert.equal(rc?.declarations.imports, undefined);
  });

  const memLimit = (x: { declarations: { capabilities?: unknown } } | undefined) =>
    (x?.declarations.capabilities as { maxMemoryBytes?: number } | undefined)?.maxMemoryBytes;

  it("a component replacing a script drops the script's heap-sized memory limit, so it gets the default", async () => {
    const r = wasmRig();
    assert.equal((await deploy(r, ROUTE, { as: "alice", query: "mem_mb=24" })).status, 201);
    assert.equal((await putWasm(r, VERB)).status, 200);
    assert.equal(memLimit(await rec(r)), undefined);
    assert.equal((await r.call("POST", `/${ROUTE}`, { as: "alice", body: "hi" })).status, 200);
    assert.equal(r.wasm.invokes[0]?.opts.memoryBytes, 32 * MiB);
  });

  it("a component replacing a component keeps its memory limit", async () => {
    const r = wasmRig();
    assert.equal((await deployWasm(r, ROUTE, { query: "mem_mb=64" })).status, 201);
    assert.equal((await putWasm(r, VERB, { src: COMPONENT2 })).status, 200);
    assert.equal(memLimit(await rec(r)), 64 * MiB);
  });

  it("a script deployed over a component through POST drops them alike", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 200);
    const rc = await rec(r);
    assert.equal(rc?.artifactHashes, undefined);
    assert.equal(rc?.declarations.imports, undefined);
  });

  for (const [query, param] of [
    ["fuel=5", "fuel"],
    ["mem_mb=1", "mem_mb"],
  ] as const) {
    // Without heapCap a script cannot take a limit below the heap, so mem_mb=1 stays refused; fuel never carries over.
    it(`a script over a component with ${query} is 501 naming ${param} and writes nothing${param === "mem_mb" ? " on a runner without heapCap" : ""}`, async () => {
      const r = wasmRig({ heapCap: param !== "mem_mb" });
      await deployWasm(r, ROUTE, { query });
      const b = await assertProblem(
        await putCode(r, VERB, { as: "alice", src: SRC }),
        501,
        "unsupported-feature",
      );
      assert.match(String(b.detail), new RegExp(param));
      assert.equal((await rec(r))?.lang, "application/wasm");
      assert.deepEqual((await rec(r))?.code, COMPONENT);
    });
  }

  for (const mb of [1, 8]) {
    it(`a script over a component with mem_mb=${mb} inherits ${mb} MiB with heapCap`, async () => {
      const r = wasmRig();
      await deployWasm(r, ROUTE, { query: `mem_mb=${mb}` });
      assert.equal((await putCode(r, VERB, { as: "alice", src: SRC })).status, 200);
      assert.equal((await rec(r))?.lang, "text/javascript");
      assert.equal((await caps(r)).maxMemoryBytes, mb * MiB);
      assert.equal((await rec(r))?.artifactHashes, undefined);
    });
  }

  // A record another store wrote can hold a limit no deploy here makes; the runner takes neither value, so the script is
  // refused rather than stored with a limit every call would refuse.
  for (const [what, bytes] of [
    ["512 KiB", 512 * 1024],
    ["a fraction of a byte", 1.5 * MiB + 0.5],
  ] as const) {
    it(`a script over a component whose stored limit is ${what} is 501 naming mem_mb with heapCap`, async () => {
      const r = wasmRig();
      await deployWasm(r, ROUTE, { query: "mem_mb=8" });
      const cur = await rec(r);
      assert.ok(cur);
      const { version, ...rest } = cur;
      const capsNow = rest.declarations.capabilities as Record<string, unknown>;
      const v = await r.innerVerbs.put?.(
        {
          ...rest,
          declarations: {
            ...rest.declarations,
            capabilities: { ...capsNow, maxMemoryBytes: bytes },
          },
        },
        version,
      );
      assert.equal(typeof v, "string", "the rewrite must land");
      const b = await assertProblem(
        await putCode(r, VERB, { as: "alice", src: SRC }),
        501,
        "unsupported-feature",
      );
      assert.match(String(b.detail), /mem_mb/);
      assert.equal((await rec(r))?.lang, "application/wasm");
    });
  }

  it("a script over a component with mem_mb=48 stores the 24 MiB heap and drops the component's fields", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE, { query: "mem_mb=48" });
    assert.equal((await putCode(r, VERB, { as: "alice", src: SRC })).status, 200);
    assert.equal((await caps(r)).maxMemoryBytes, 24 * MiB);
    assert.equal((await rec(r))?.artifactHashes, undefined);
  });

  it("a non-writer's component over another owner's HTTP verb compiles once, then is 403", async () => {
    const r = wasmRig();
    await deploy(r, ROUTE, { as: "alice", query: "http=true" });
    await assertProblem(await putWasm(r, VERB, { as: "bob", src: COMPONENT2 }), 403, "forbidden");
    assert.equal(r.wasm.compiles.length, 1);
  });

  it("PUT .../policy keeps imports, hash and pin", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    assert.equal((await putPolicy(r, VERB, { read: "owner" })).status, 200);
    const rc = await rec(r);
    assert.deepEqual(rc?.artifactHashes, [{ pin: PIN, sha256: ENV_SHA }]);
    assert.deepEqual(rc?.declarations.imports, STORED_IMPORTS);
  });
});

describe("reading a component back and discovery", () => {
  it("GET .../code returns the component's bytes", async () => {
    const r = wasmRig();
    await deployWasm(r, ROUTE);
    const res = await r.call("GET", `${VERB}/code`, { as: "alice" });
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), COMPONENT);
  });

  it("lists application/wasm first in acceptedSourceLanguages", async () => {
    const r = wasmRig();
    const d = (await (await discovery(r, "alice")).json()) as {
      service: { acceptedSourceLanguages?: string[] };
    };
    assert.deepEqual(d.service.acceptedSourceLanguages, ["application/wasm", "text/javascript"]);
  });

  it("lists neither it nor accepts it without a wasm driver", async () => {
    const r = wasmRig({ wasm: null });
    const d = (await (await discovery(r, "alice")).json()) as {
      service: { acceptedSourceLanguages?: string[] };
    };
    assert.deepEqual(d.service.acceptedSourceLanguages, ["text/javascript"]);
    await assertProblem(await deployWasm(r, ROUTE), 501, "unsupported-feature");
    await assertProblem(await putWasm(r, VERB), 501, "unsupported-feature");
    assert.deepEqual(await stored(r), []);
  });

  it("lists neither it nor accepts it without an ArtifactStore", async () => {
    const r = wasmRig({ artifacts: null });
    const d = (await (await discovery(r, "alice")).json()) as {
      service: { acceptedSourceLanguages?: string[] };
    };
    assert.deepEqual(d.service.acceptedSourceLanguages, ["text/javascript"]);
    await assertProblem(await deployWasm(r, ROUTE), 501, "unsupported-feature");
    await assertProblem(await putWasm(r, VERB), 501, "unsupported-feature");
    assert.equal(r.wasm.compiles.length, 0, "refused before any compile");
    assert.deepEqual(await stored(r), []);
  });

  it("a plain runner keeps application/wasm 501 as before", async () => {
    const r = plainRig();
    await assertProblem(
      await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: COMPONENT }),
      501,
      "unsupported-feature",
    );
    assert.deepEqual(await stored(r), []);
  });
});

// The real pool and the committed fixtures: what the driver and the core agree on end to end.
describe("component deploy on the real Node pool", () => {
  type Pool = Awaited<ReturnType<typeof makePool>>;
  let pool: Pool;
  const wasmOf = () =>
    (pool as unknown as { wasmVerbs: { pin: string; maxComponentBytes: number } }).wasmVerbs;
  // wasmRig builds a fake runner, so the real pool goes through the plain rig.
  const poolRig = () => plainRig({ runner: pool as never, maxObjectBytes: 8 * MiB });
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  it("deploys the probe fixture: hash, pin, artifact and imports come from the pool", async () => {
    const r = poolRig();
    const res = await deploy(r, ROUTE, {
      as: "alice",
      ct: "application/wasm",
      src: fixture("probe"),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const [rc] = await stored(r);
    const expected = JSON.parse(
      readFileSync(
        new URL("../../runner/test/fixtures/wasm/artifacts.json", import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(rc?.artifactHashes, [{ pin: wasmOf().pin, sha256: expected.probe }]);
    assert.deepEqual(rc?.declarations.imports, ["rest-act:plugin/compose", "rest-act:plugin/host"]);
    const artifact = await r.innerArtifacts.get(artifactKey(fixture("probe"), wasmOf().pin));
    assert.ok(artifact, "the artifact is under <component sha256>-<pin>");
    assert.equal(
      sha256(artifact as Uint8Array),
      rc?.artifactHashes?.[0]?.sha256,
      "the recorded hash is the artifact's",
    );
  });

  it("refuses the identity, sockets and http fixtures 403 and the non-component 400, recording nothing", async () => {
    for (const [name, status, code] of [
      ["identity", 403, "disallowed-import"],
      ["sockets", 403, "disallowed-import"],
      ["http", 403, "disallowed-import"], // H16: the pool rig advertises no verb-http-handler
      ["bytes", 403, "disallowed-import"], // H15: object#get-bytes
      ["not-a-component", 400, "invalid-component"],
    ] as const) {
      const r = poolRig();
      const res = await deploy(r, ROUTE, {
        as: "alice",
        ct: "application/wasm",
        src: fixture(name),
      });
      await assertProblem(res, status, code);
      assert.deepEqual(await stored(r), [], name);
      assert.deepEqual(r.artifacts?.calls, [], `${name}: no artifact put`);
    }
  });

  it("names the forbidden interface or method for the http and bytes fixtures", async () => {
    for (const [name, detail] of [
      ["http", "module imports forbidden interface 'rest-act:plugin/request@0.1.0'"],
      ["bytes", "module imports forbidden method 'rest-act:plugin/object@0.1.0#get-bytes'"],
    ] as const) {
      const b = await assertProblem(
        await deploy(poolRig(), ROUTE, { as: "alice", ct: "application/wasm", src: fixture(name) }),
        403,
        "disallowed-import",
      );
      assert.equal(b.detail, detail, name);
    }
  });

  it("on a core with verb-http-handler the http fixture is 400 naming http", async () => {
    const r = plainRig({ runner: pool as never, maxObjectBytes: 8 * MiB, httpVerbs: {} });
    const b = await assertProblem(
      await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: fixture("http") }),
      400,
      "invalid-input",
    );
    assert.match(String(b.detail), /request@0\.1\.0 but is deployed without the http parameter/);
    assert.equal((b.errors as { source: { parameter: string } }[])[0]?.source.parameter, "http");
    assert.deepEqual(await stored(r), []);
  });

  it("names the identity interface in its refusal", async () => {
    const r = poolRig();
    const b = await assertProblem(
      await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: fixture("identity") }),
      403,
      "disallowed-import",
    );
    assert.equal(b.detail, "import rest-act:plugin/identity@0.1.0 is not allowed");
  });

  it("answers 413 over the pool's 2 MiB cap", async () => {
    const r = poolRig();
    const big = new Uint8Array(wasmOf().maxComponentBytes + 1);
    await assertProblem(
      await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: big }),
      413,
      "payload-too-large",
    );
  });

  it("answers 503 unavailable when VALIDATE hits the pool's limit, and records nothing", async () => {
    // Precompiled modules and a warm worker, so the limit lands inside the compile and not in a load.
    const gen = ensureGen();
    const bytes = async (n: string) => new Uint8Array(readFileSync(join(gen, n)));
    const modules = {
      ...(await compileModules({ bytes })),
      ...(await compileModules({ bytes }, wasmCompiler)),
    };
    const slow = await makePool({ size: 1, wasm: { modules }, __validateMs: 5 });
    try {
      assert.ok((await slow.validate("1")).ok, "the worker is up");
      const r = plainRig({ runner: slow as never });
      await assertProblem(
        await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src: fixture("probe") }),
        503,
        "unavailable",
      );
      assert.deepEqual(await stored(r), []);
    } finally {
      await slow.close();
    }
  });
});
