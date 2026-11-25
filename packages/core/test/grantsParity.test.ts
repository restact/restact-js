// ADR 0025 section 8, Parity. Part one: for every combination of runner, stores, ceiling, record flags and HTTP setup,
// discovery, meta and the deploy answer carry the same interfaces and httpVerb, and the core hands the runner exactly
// the functions the row names. Part two: the shipped runners, probed one function at a time, so what discovery lists
// is what a verb can use.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { calls } from "./compose.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import { deploy, entryFor, listing, member } from "./deploy.helpers.ts";
import {
  BINDING_FUNCTIONS,
  expectComposition,
  expectObject,
  grantsRig,
  hostRig,
  RUNNERS,
  type RunnerKind,
  SECTION2,
  STORE_KINDS,
  STORES,
  type StoreKind,
  TEN,
  type Tier,
  VERBS,
  VERBS_KINDS,
  type VerbsKind,
} from "./grants.helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { keepEvidence, run, tracedPool, tracedRunner } from "./object.helpers.ts";

keepEvidence();

const HOST = "rest-act:plugin/host";
const COMPOSE = "rest-act:plugin/compose";
const OBJECT = "rest-act:plugin/object";
const REQUEST = "rest-act:plugin/request";
const RESPONSE = "rest-act:plugin/response";

const interfacesOf = (o: Record<string, unknown> | undefined) =>
  (member(o, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
const verbOf = (b: unknown) => (b as { verb: Record<string, unknown> }).verb;

describe("the oracle of this file agrees with ADR 0025 section 2's table (harness check)", () => {
  for (const row of SECTION2) {
    it(
      row.runner +
        ", " +
        row.store +
        ", verbs " +
        row.verbs +
        (row.deny ? ", deny" : "") +
        " is " +
        row.tier,
      () => {
        assert.equal(expectObject(row.runner, row.store, row.verbs, row.deny === true), row.tier);
      },
    );
  }
});

// Part one. A capturing runner flagged P or I, over every store variant.
type HttpMode = "absent" | "http verb" | "other verb";
const MODES: HttpMode[] = ["absent", "http verb", "other verb"];

describe("every combination: discovery, meta, the deploy answer and the imports agree (ADR 0025 parity, part one)", () => {
  for (const runner of RUNNERS) {
    for (const store of STORE_KINDS) {
      for (const verbs of VERBS_KINDS) {
        for (const mode of MODES) {
          it(runner + ", " + store + ", verbs " + verbs + ", httpVerbs " + mode, async () => {
            let runs = 0;
            for (const cc of ["allow", "deny"]) {
              for (const co of ["allow", "deny"]) {
                const r = hostRig(runner, store, verbs, {
                  grants: { compose: cc, object: co },
                  ...(mode === "absent" ? {} : { http: true }),
                });
                const tier: Tier = expectObject(runner, store, verbs, co === "deny");
                const composeFull = expectComposition(runner, cc === "deny");
                await seed(r.inner, "/a/b", { members: { k: "v" } });
                for (const rc of ["allow", "deny"]) {
                  for (const ro of ["allow", "deny"]) {
                    const label = [
                      runner,
                      store,
                      verbs,
                      mode,
                      "ceiling",
                      cc,
                      co,
                      "record",
                      rc,
                      ro,
                    ].join(" ");
                    const name = "v" + rc[0] + ro[0];
                    const route = "a/b:" + name;
                    const query =
                      "compose=" +
                      rc +
                      "&object=" +
                      ro +
                      (mode === "http verb" ? "&http=true" : "");
                    const dep = await deploy(r, route, { as: "alice", query, src: "return 1" });
                    assert.equal(dep.status, 201, label + ": " + (await dep.clone().text()));
                    const deployed = verbOf(await dep.json());

                    const want = [HOST];
                    if (composeFull && rc === "allow") want.push(COMPOSE);
                    const objectListed = tier !== "none" && ro === "allow";
                    if (objectListed) want.push(OBJECT);
                    if (mode === "http verb") want.push(REQUEST, RESPONSE);
                    want.sort();

                    const entry = await entryFor(r, route, "alice");
                    const meta = (await (
                      await r.call("GET", "/" + route + "/meta", { as: "alice" })
                    ).json()) as Record<string, unknown>;
                    assert.deepEqual(interfacesOf(entry), want, label + ": discovery");
                    assert.deepEqual(interfacesOf(meta), want, label + ": meta");
                    assert.deepEqual(interfacesOf(deployed), want, label + ": the deploy answer");
                    const http = member(entry, "httpVerb");
                    assert.deepEqual(member(meta, "httpVerb"), http, label + ": httpVerb in meta");
                    assert.deepEqual(
                      deployed.httpVerb,
                      http,
                      label + ": httpVerb in the deploy answer",
                    );
                    assert.equal(http !== undefined, mode === "http verb", label + ": httpVerb");

                    const before = r.cap.seen.length;
                    await r.call("POST", "/" + route, { as: "alice", body: "x" });
                    runs++;
                    assert.equal(
                      r.cap.seen.length,
                      before + 1,
                      label + ": the runner was called once",
                    );
                    const given = r.cap.seen[before] ?? {};
                    const expected: Record<string, string[]> = {};
                    if (composeFull) expected.compose = ["invoke"];
                    if (tier !== "none") expected.object = [...BINDING_FUNCTIONS[tier]].sort();
                    // A verb that is not an HTTP verb is given the trapping pair where the host has httpVerbs.
                    if (mode !== "absent") {
                      expected.request = ["header", "method"];
                      expected.response = ["setContentType", "setHeader", "setStatus"];
                    }
                    assert.deepEqual(
                      given,
                      expected,
                      label + ": the functions the runner was given",
                    );
                    // A listed object is never withheld; a bound one the record withholds answers none.
                    const path = r.cap.paths[before];
                    if (objectListed)
                      assert.equal(path, "a/b", label + ": a listed object is not withheld");
                    else if (tier !== "none") assert.equal(path, undefined, label + ": withheld");
                    else assert.equal(path, "absent", label + ": no object import");
                  }
                }
              }
            }
            assert.equal(runs, 16, "every combination ran");
          });
        }
      }
    }
  }
});

// Part two. The shipped runners.
type Pool = Awaited<ReturnType<typeof tracedPool>>;
type InProcess = Awaited<ReturnType<typeof tracedRunner>>;
let pool: Pool;
let inProcess: InProcess;
before(async () => {
  pool = await tracedPool();
  inProcess = await tracedRunner();
});
after(() => Promise.all([pool.close(), inProcess.close()]));

// "other: ..." keeps a refusal the table does not name in the failure, in place of hiding it.
type Class = "working" | "denied" | "unsupported" | "trap" | `other: ${string}`;
type Out = { status: number; out: unknown };

// The verb catches what a function throws and answers it; a function with no result type ends the invocation instead.
const probe = (call: string) =>
  verb(
    "try { var v = " +
      call +
      "; return JSON.stringify({ok: v === undefined ? '<none>' : v}); } catch (e) { return JSON.stringify({err: String(e && e.message)}); }",
  );

function classify(res: Out, working: (v: unknown) => boolean): Class {
  const { status, out } = res;
  if (status === 501) return "unsupported";
  if (status === 500) return "trap";
  if (status === 403) return "denied";
  assert.equal(status, 200, "a probe answers 200, 403, 500 or 501: " + JSON.stringify(out));
  const o = out as { ok?: unknown; err?: string };
  if (o.err !== undefined) {
    if (/unsupported-feature/.test(o.err)) return "unsupported";
    if (/forbidden/.test(o.err)) return "denied";
    return ("other: " + o.err) as Class;
  }
  return working(o.ok) ? "working" : "denied";
}

const OBJECT_FNS: { fn: string; call: string; working: (v: unknown) => boolean }[] = [
  { fn: "path", call: "obj.path()", working: (v) => v === "p" },
  { fn: "get", call: "obj.get('k')", working: (v) => v === "v" },
  { fn: "getAt", call: "obj.getAt('/p', 'k')", working: (v) => v === "v" },
  { fn: "set", call: "obj.set('w1', 'x')", working: () => true },
  { fn: "setAt", call: "obj.setAt('/p', 'w2', 'x')", working: () => true },
  { fn: "setAtIf", call: "obj.setAtIf('/p', 'w3', 'x', null)", working: () => true },
  { fn: "remove", call: "obj.remove('k2')", working: () => true },
  { fn: "removeAt", call: "obj.removeAt('/p', 'k3')", working: () => true },
  {
    fn: "shape",
    call: "obj.shape()",
    working: (v) => ((v as { properties?: string[] })?.properties ?? []).includes("k"),
  },
  {
    fn: "shapeAt",
    call: "obj.shapeAt('/p')",
    working: (v) => ((v as { properties?: string[] })?.properties ?? []).includes("k"),
  },
  { fn: "getBytes", call: "obj.getBytes('k')", working: () => false },
  { fn: "getBytesAt", call: "obj.getBytesAt('/p', 'k')", working: () => false },
  { fn: "query", call: "obj.query({})", working: () => false },
];
const READ_FNS = ["path", "get", "getAt"];

// Section 3: what each binding gives a function, and what a record that withholds the kind changes.
function expectClass(tier: Tier, withheld: boolean, fn: string): Class {
  if (tier === "none") return "unsupported";
  if (tier === "full" && !TEN.includes(fn)) return "unsupported";
  if (withheld) return "denied";
  if (tier === "full") return "working";
  return READ_FNS.includes(fn) ? "working" : "denied";
}

const runnerOf = (k: RunnerKind) => (k === "P" ? pool : inProcess);

type ObjRow = {
  id: string;
  runner: RunnerKind;
  store: StoreKind;
  verbs?: VerbsKind;
  ceiling?: "deny";
  record?: "deny";
  tier: Tier;
};
// Rows B1 to B12, each store variant of a row on its own line.
const B: ObjRow[] = [
  { id: "B1", runner: "P", store: "W,c,s", tier: "full" },
  { id: "B1", runner: "P", store: "W,c,a", tier: "full" },
  { id: "B2", runner: "P", store: "W,c,s", record: "deny", tier: "full" },
  { id: "B2", runner: "P", store: "W,c,a", record: "deny", tier: "full" },
  { id: "B3", runner: "I", store: "W,c,s", verbs: "s", tier: "full" },
  { id: "B4", runner: "I", store: "W,c,s", verbs: "s", record: "deny", tier: "full" },
  { id: "B5", runner: "P", store: "W,s", tier: "read" },
  { id: "B5", runner: "P", store: "W,a", tier: "read" },
  { id: "B6", runner: "P", store: "R,s", tier: "read" },
  { id: "B6", runner: "P", store: "R,a", tier: "read" },
  { id: "B7", runner: "I", store: "W,c,s", verbs: "a", tier: "read" },
  { id: "B8", runner: "I", store: "W,s", tier: "read" },
  { id: "B9", runner: "I", store: "R,s", tier: "read" },
  { id: "B10", runner: "P", store: "W,s", record: "deny", tier: "read" },
  { id: "B10", runner: "P", store: "R,s", record: "deny", tier: "read" },
  { id: "B10", runner: "I", store: "W,c,s", verbs: "a", record: "deny", tier: "read" },
  { id: "B10", runner: "I", store: "W,s", record: "deny", tier: "read" },
  { id: "B10", runner: "I", store: "R,s", record: "deny", tier: "read" },
  { id: "B11", runner: "I", store: "W,c,a", tier: "none" },
  { id: "B11", runner: "I", store: "W,a", tier: "none" },
  { id: "B11", runner: "I", store: "R,a", tier: "none" },
  { id: "B11", runner: "I", store: "W,c,a", record: "deny", tier: "none" },
  { id: "B12", runner: "P", store: "W,c,s", ceiling: "deny", tier: "none" },
  { id: "B12", runner: "I", store: "W,c,s", verbs: "s", ceiling: "deny", tier: "none" },
  { id: "B12", runner: "P", store: "R,s", ceiling: "deny", tier: "none" },
];

describe("shipped runners: object, row by row (ADR 0025 B1 to B12)", () => {
  for (const row of B) {
    const name =
      row.id +
      ": " +
      row.runner +
      ", " +
      row.store +
      (row.verbs ? ", verbs " + row.verbs : "") +
      (row.ceiling ? ", ceiling deny" : "") +
      (row.record ? ", record deny" : "") +
      " -> " +
      row.tier;
    it(name, async () => {
      assert.equal(
        expectObject(row.runner, row.store, row.verbs ?? "s", row.ceiling === "deny"),
        row.tier,
        "the row and the oracle agree",
      );
      const r = grantsRig({
        runner: runnerOf(row.runner) as never,
        objects: STORES[row.store],
        verbs: VERBS[row.verbs ?? "s"],
        ...(row.ceiling ? { grants: { object: "deny" } } : {}),
      });
      await seed(r.inner, "/p", {
        owner: "alice",
        policy: { read: ["public"], write: ["owner"] },
        members: { k: "v", k2: "x", k3: "y" },
      });
      for (const f of OBJECT_FNS) {
        await put(r, "p:x" + f.fn, {
          src: probe(f.call),
          ...(row.record ? { query: "object=deny" } : {}),
        });
      }
      const got: Record<string, Class> = {};
      for (const f of OBJECT_FNS) got[f.fn] = classify(await run(r, "p:x" + f.fn), f.working);
      const want: Record<string, Class> = {};
      for (const f of OBJECT_FNS) want[f.fn] = expectClass(row.tier, row.record === "deny", f.fn);
      assert.deepEqual(got, want, "what each function does");
      // Listed exactly when get and getAt work: the record's own answer, never the table's.
      const listed = interfacesOf(await entryFor(r, "p:xpath", "alice"))?.includes(OBJECT) === true;
      assert.equal(
        listed,
        got.get === "working" && got.getAt === "working",
        "object is listed exactly when get and getAt work",
      );
      assert.equal(listed, row.tier !== "none" && row.record !== "deny");
      // Under the full tier every one of the ten works, under read exactly path, get and getAt.
      const working = Object.keys(got).filter((k) => got[k] === "working");
      if (!row.record) {
        assert.deepEqual(
          working.sort(),
          (row.tier === "full" ? TEN : row.tier === "read" ? READ_FNS : []).slice().sort(),
        );
      }
    });
  }
});

// Compose, rows A1 to A6.
describe("shipped runners: compose, row by row (ADR 0025 A1 to A6)", () => {
  const rows: { id: string; runner: RunnerKind; ceiling?: "deny"; record?: "deny"; want: Class }[] =
    [
      { id: "A1", runner: "P", want: "working" },
      { id: "A2", runner: "P", record: "deny", want: "denied" },
      { id: "A3", runner: "P", ceiling: "deny", want: "unsupported" },
      { id: "A3", runner: "P", ceiling: "deny", record: "deny", want: "unsupported" },
      { id: "A4", runner: "I", want: "unsupported" },
      { id: "A5", runner: "I", record: "deny", want: "unsupported" },
      { id: "A6", runner: "I", ceiling: "deny", want: "unsupported" },
      { id: "A6", runner: "I", ceiling: "deny", record: "deny", want: "unsupported" },
    ];
  for (const row of rows) {
    it(
      row.id +
        ": " +
        row.runner +
        (row.ceiling ? ", ceiling deny" : "") +
        (row.record ? ", record deny" : "") +
        " -> " +
        row.want,
      async () => {
        const r = grantsRig({
          runner: runnerOf(row.runner) as never,
          ...(row.ceiling ? { grants: { compose: "deny" } } : {}),
        });
        await put(r, "p:child", { src: verb("return 'child'") });
        // calls is accepted only where composition is advertised, which is the pool without the ceiling.
        const edges = row.runner === "P" && !row.ceiling ? calls("p:child") : "";
        await put(r, "p:cp", {
          src: probe("compose('p:child', '')"),
          query: [edges, row.record ? "compose=deny" : ""].filter(Boolean).join("&"),
        });
        const got = classify(await run(r, "p:cp"), (v) => v === "child");
        assert.equal(got, row.want);
        const listed = interfacesOf(await entryFor(r, "p:cp", "alice"))?.includes(COMPOSE) === true;
        assert.equal(
          listed,
          got === "working",
          "compose is listed exactly when a compose call works",
        );
      },
    );
  }
});

// Request and response, rows C1 to C6.
describe("shipped runners: request and response, row by row (ADR 0025 C1 to C6)", () => {
  const HTTP_FNS: { fn: string; call: string }[] = [
    { fn: "method", call: "request.method()" },
    { fn: "header", call: "request.header('accept')" },
    { fn: "setStatus", call: "response.setStatus(200)" },
    { fn: "setHeader", call: "response.setHeader('Content-Language', 'en')" },
    { fn: "setContentType", call: "response.setContentType('application/octet-stream')" },
  ];
  const rows: {
    id: string;
    runner: RunnerKind;
    http: boolean;
    asHttp: boolean;
    want: Class;
    listed: boolean;
  }[] = [];
  for (const runner of RUNNERS) {
    rows.push({ id: "C1", runner, http: true, asHttp: true, want: "working", listed: true });
    rows.push({ id: "C2", runner, http: true, asHttp: false, want: "trap", listed: false });
    rows.push({ id: "C3", runner, http: false, asHttp: false, want: "unsupported", listed: false });
  }
  for (const row of rows) {
    it(
      row.id +
        ": " +
        row.runner +
        ", httpVerbs " +
        (row.http ? "set" : "absent") +
        ", " +
        (row.asHttp ? "an HTTP verb" : "not an HTTP verb") +
        " -> " +
        row.want,
      async () => {
        const r = grantsRig({
          runner: runnerOf(row.runner) as never,
          ...(row.http ? { httpVerbs: {} } : {}),
        });
        for (const f of HTTP_FNS) {
          await put(r, "p:x" + f.fn, {
            src: probe(f.call),
            ...(row.asHttp ? { query: "http=true&request_headers=accept" } : {}),
          });
        }
        const got: Record<string, Class> = {};
        for (const f of HTTP_FNS) got[f.fn] = classify(await run(r, "p:x" + f.fn), () => true);
        assert.deepEqual(
          got,
          Object.fromEntries(HTTP_FNS.map((f) => [f.fn, row.want])),
          "what each function does",
        );
        const ifaces = interfacesOf(await entryFor(r, "p:xmethod", "alice")) ?? [];
        assert.equal(ifaces.includes(REQUEST) && ifaces.includes(RESPONSE), row.listed);
        assert.equal(ifaces.includes(REQUEST), row.listed);
        assert.equal(ifaces.includes(RESPONSE), row.listed);
      },
    );
  }

  // C4 to C6: a record this host did not write.
  const stored = (extra: Record<string, unknown>) => ({
    declarations: {
      kind: "action",
      httpVerb: {
        requestHeaders: [],
        produces: ["application/octet-stream"],
        redirects: "none",
        ...extra,
      },
    },
    src: probe("request.method()"),
  });
  for (const runner of RUNNERS) {
    it(
      "C4: " +
        runner +
        ", httpVerbs absent, an HTTP verb from another host is not listed and never runs: 501 naming verb-http-handler",
      async () => {
        const r = grantsRig({ runner: runnerOf(runner) as never });
        await putRaw(r, "p:h", stored({}));
        assert.equal(await entryFor(r, "p:h", "alice"), undefined, "not listed");
        const res = await r.call("POST", "/p:h", { as: "alice", body: "x" });
        assert.equal(res.status, 501);
        const b = (await res.json()) as { restact_code: string; detail?: string };
        assert.equal(b.restact_code, "unsupported-feature");
        assert.match(JSON.stringify(b), /verb-http-handler/);
      },
    );

    it(
      "C5: " +
        runner +
        ", an HTTP verb with verify is not listed and never runs: 501 naming webhook-verification",
      async () => {
        const r = grantsRig({ runner: runnerOf(runner) as never, httpVerbs: {} });
        await putRaw(r, "p:ok", stored({}));
        assert.ok(
          await entryFor(r, "p:ok", "alice"),
          "control: the same record without verify is listed",
        );
        await putRaw(r, "p:h", stored({ verify: { scheme: "hmac-sha256" } }));
        assert.equal(await entryFor(r, "p:h", "alice"), undefined, "not listed");
        assert.ok(
          !(await listing(r, "alice")).some((e) => JSON.stringify(e).includes('"p:h"')),
          "named nowhere in discovery",
        );
        const res = await r.call("POST", "/p:h", { as: "alice", body: "x" });
        assert.equal(res.status, 501);
        const b = (await res.json()) as { restact_code: string };
        assert.equal(b.restact_code, "unsupported-feature");
        assert.match(JSON.stringify(b), /webhook-verification/);
      },
    );

    it(
      "C6: " +
        runner +
        ", an HTTP verb with an unknown redirects is listed, and httpVerb.redirects is none",
      async () => {
        const r = grantsRig({ runner: runnerOf(runner) as never, httpVerbs: {} });
        await putRaw(r, "p:h", stored({ redirects: "anywhere" }));
        const e = await entryFor(r, "p:h", "alice");
        assert.ok(e, "listed");
        assert.deepEqual(member(e, "httpVerb"), {
          requestHeaders: [],
          produces: ["application/octet-stream"],
          redirects: "none",
        });
      },
    );
  }
});
