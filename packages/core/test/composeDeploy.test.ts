// ADR 0010 sections 1 and 7: the `calls` declaration, edge kinds, the feature condition and `compose=deny`.
// Line numbers are draft-byrd-restact-protocol-00.md. Run on a stub runner that advertises composition unless a test
// says otherwise.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  act,
  type CRig,
  calls,
  composeRig,
  type Flags,
  IN_PROCESS,
  post,
  prog,
  put,
  putFn,
  refusedDeploy,
  stored,
  verbProblem,
} from "./compose.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { deploy, discovery, entryFor, listing, member, putCode } from "./deploy.helpers.ts";
import {
  captureRunner,
  dep as depOn,
  flagsOf,
  grantsRig,
  hostRig,
  TWENTY_FOUR,
} from "./grants.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

const graphOf = async (r: CRig, route: string) =>
  member(await entryFor(r, route, "alice"), "callGraph");
const dep = (r: CRig, route: string, query: string, kind = "action") =>
  deploy(r, route, { as: "alice", kind, query, src: prog(["out", "x"]) });

// capabilities.interfaces as discovery and meta show it (ADR 0010 section 7, #52); the two must agree.
const HOST = "rest-act:plugin/host";
const COMPOSE = "rest-act:plugin/compose";
const OBJECT = "rest-act:plugin/object";
const interfacesOf = (o: Record<string, unknown> | undefined) =>
  (member(o, "capabilities") as { interfaces?: unknown } | undefined)?.interfaces;
async function shown(r: CRig, route: string) {
  const meta = (await (await r.call("GET", `/${route}/meta`, { as: "alice" })).json()) as Record<
    string,
    unknown
  >;
  const entry = await entryFor(r, route, "alice");
  assert.deepEqual(interfacesOf(meta), interfacesOf(entry), "discovery and meta list one thing");
  return interfacesOf(entry);
}

describe("calls: declared edges are recorded at deploy", () => {
  it("stores callGraph sorted by verb and merged, each edge with its kind; discovery and meta show it (l.946, l.951, l.1803)", async () => {
    const r = composeRig();
    const res = await dep(r, "r:v", calls("b:v", "/a/:w", "b:v"));
    assert.equal(res.status, 201, await res.clone().text());
    const want = [
      { verb: "a:w", kind: "action" },
      { verb: "b:v", kind: "action" },
    ];
    assert.deepEqual(await graphOf(r, "r:v"), want);
    const meta = await (await r.call("GET", "/r:v/meta", { as: "alice" })).json();
    assert.deepEqual(member(meta as Record<string, unknown>, "callGraph"), want);
    assert.deepEqual((await stored(r))[0]?.declarations.callGraph, want);
  });

  it("has no callGraph without calls, or with an empty value", async () => {
    const r = composeRig();
    assert.equal((await dep(r, "a:v", calls("x:v"))).status, 201);
    assert.equal((await dep(r, "b:v", "")).status, 201);
    assert.equal((await dep(r, "c:v", "calls=")).status, 201, "an empty value declares no edge");
    assert.notEqual(await graphOf(r, "a:v"), undefined);
    assert.equal(await graphOf(r, "b:v"), undefined);
    assert.equal(await graphOf(r, "c:v"), undefined);
  });

  // Entries are decoded once, by the form; the wire form of a brace is %7B.
  for (const bad of [
    "a", // no verb
    "a:B",
    "a:get", // reserved
    "a/{id}:v", // a concrete name never holds an unescaped brace (l.542-543)
    "a/{:v",
    "a/./b:v",
    "@x:v",
    "a//b:v",
    "*:v", // compose-patterns is not advertised (l.1184-1191)
    "a/*:v",
    "a:v,,b:w",
    "a:v,",
  ]) {
    it(`refuses the entry list ${JSON.stringify(bad)} 400, naming calls, and stores nothing (l.973-976)`, async () => {
      const r = composeRig();
      await refusedDeploy(
        r,
        await dep(r, "r:v", calls(...bad.split(","))),
        400,
        "invalid-input",
        "calls",
      );
    });
  }

  it("never decodes an entry again: a%2Fb:v is the object named a%2Fb (l.539-540)", async () => {
    const r = composeRig();
    assert.equal((await dep(r, "r:v", "calls=a%252Fb%3Av")).status, 201);
    assert.deepEqual(await graphOf(r, "r:v"), [{ verb: "a%2Fb:v", kind: "action" }]);
  });

  it("splits the list before it decodes an entry, so %2C stays inside a route (§deployment)", async () => {
    const r = composeRig();
    assert.equal((await dep(r, "r:v", "calls=a%2Cb%3Av,c%3Av")).status, 201);
    assert.deepEqual(await graphOf(r, "r:v"), [
      { verb: "a,b:v", kind: "action" },
      { verb: "c:v", kind: "action" },
    ]);
  });

  it("accepts 256 entries and refuses 257 (restact/restact#87)", async () => {
    const mk = (n: number) => calls(...Array.from({ length: n }, (_, i) => `p${i}:v`));
    const ok = composeRig();
    assert.equal((await dep(ok, "r:v", mk(256))).status, 201);
    assert.equal(((await graphOf(ok, "r:v")) as unknown[]).length, 256);
    const over = composeRig();
    await refusedDeploy(over, await dep(over, "r:v", mk(257)), 400, "invalid-input", "calls");
  });
});

describe("calls: the kind of each edge (l.946, l.1219-1221, ruling N3)", () => {
  it("an action's edge takes the kind of what its route resolves to at deploy, and action when nothing does", async () => {
    const r = composeRig();
    await putFn(r, "f:fn", { src: prog(["out", "x"]) });
    await put(r, "g:act", { src: prog(["out", "x"]) });
    await dep(r, "m:v", calls("f:fn", "g:act", "zz:no"));
    assert.deepEqual(await graphOf(r, "m:v"), [
      { verb: "f:fn", kind: "function" },
      { verb: "g:act", kind: "action" },
      { verb: "zz:no", kind: "action" },
    ]);
  });

  it("a function's edges are all function", async () => {
    const r = composeRig();
    await putFn(r, "f:fn", { src: prog(["out", "x"]) });
    await dep(r, "n:fv", calls("f:fn", "zz:no"), "function");
    assert.deepEqual(await graphOf(r, "n:fv"), [
      { verb: "f:fn", kind: "function" },
      { verb: "zz:no", kind: "function" },
    ]);
  });

  it("a function with an edge to a deployed action is 400 invalid-call-graph naming calls, and stores nothing (l.1223-1225)", async () => {
    const r = composeRig();
    await put(r, "g:act", { src: prog(["out", "x"]) });
    const before = (await stored(r)).length;
    const res = await dep(r, "n:fv", calls("g:act"), "function");
    const b = await assertProblem(res, 400, "invalid-call-graph");
    assert.match(String(b.detail), /calls/);
    assert.equal((await stored(r)).length, before);
  });

  it("runs after every other 400, 415 and 501 of the deploy (ruling N3)", async () => {
    const r = composeRig();
    await put(r, "g:act", { src: prog(["out", "x"]) });
    const q = `${calls("g:act")}&`;
    await assertProblem(
      await dep(r, "n:fv", `${q}requires=x-no-such-feature`, "function"),
      501,
      "unsupported-feature",
    );
    await assertProblem(await dep(r, "n:fv", `${q}wall_ms=0`, "function"), 400, "invalid-input");
    const res = await deploy(r, "n:fv", {
      as: "alice",
      kind: "function",
      query: calls("g:act"),
      ct: "text/plain",
    });
    await assertProblem(res, 415, "unsupported-language");
    assert.equal((await stored(r)).length, 1, "only g:act");
  });

  for (const kind of ["function", "action"]) {
    it(`a failing verb store while resolving the edges is 503, and a ${kind} is stored nowhere`, async () => {
      const r = composeRig({
        verbs: (v) => ({ ...v, list: () => Promise.reject(new Error("store down")) }),
      });
      const res = await dep(r, "n:fv", calls("g:act"), kind);
      await assertProblem(res, 503, "unavailable");
      assert.deepEqual(await stored(r), []);
    });
  }
});

describe("calls: replacing code and redeploying (l.993-994)", () => {
  it("reads the replaced header's route once in order on redeploy and code replacement", async () => {
    const reads: string[] = [];
    const r = composeRig({
      verbs: (v) => ({
        ...v,
        list(...args) {
          const page = v.list(...args);
          assert.ok("items" in page);
          return {
            ...page,
            items: page.items.map((h) => ({
              ...h,
              get pattern() {
                reads.push("pattern");
                return h.pattern;
              },
              get name() {
                reads.push("name");
                return h.name;
              },
            })),
          };
        },
      }),
    });
    await put(r, "r:v");
    assert.equal((await dep(r, "r:v", calls("r:v"))).status, 200);
    assert.deepEqual(reads, ["pattern", "name"]);
    reads.length = 0;
    assert.equal((await putCode(r, "/r:v", { as: "alice" })).status, 200);
    assert.deepEqual(reads, ["pattern", "name"]);
  });

  // An edge that resolves to the definition being deployed takes the new kind, not the stored one.
  it("a function redeployed as an action with an edge to its own definition records the edge as action", async () => {
    const r = composeRig();
    assert.equal((await dep(r, "a/{id}:walk", "", "function")).status, 201);
    const res = await dep(r, "a/{id}:walk", calls("a/2:walk"));
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await graphOf(r, "a/{id}:walk"), [{ verb: "a/2:walk", kind: "action" }]);
  });

  it("an action redeployed as a function with an edge to its own definition deploys", async () => {
    const r = composeRig();
    assert.equal((await dep(r, "a/{id}:walk", "")).status, 201);
    const res = await dep(r, "a/{id}:walk", calls("a/2:walk"), "function");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await graphOf(r, "a/{id}:walk"), [{ verb: "a/2:walk", kind: "function" }]);
  });

  it("a new verb with an edge to its own definition records that edge with its own kind", async () => {
    const r = composeRig();
    assert.equal((await dep(r, "a/{id}:walk", calls("a/2:walk"), "function")).status, 201);
    assert.deepEqual(await graphOf(r, "a/{id}:walk"), [{ verb: "a/2:walk", kind: "function" }]);
  });

  it("PUT .../code keeps callGraph; a redeploy without calls removes it", async () => {
    const r = composeRig();
    await dep(r, "r:v", calls("b:v"));
    const want = [{ verb: "b:v", kind: "action" }];
    assert.equal((await putCode(r, "/r:v", { as: "alice", src: prog(["out", "y"]) })).status, 200);
    assert.deepEqual(await graphOf(r, "r:v"), want);
    assert.equal((await dep(r, "r:v", "")).status, 200);
    assert.equal(await graphOf(r, "r:v"), undefined);
  });
});

describe("the feature condition (ADR 0010 section 7)", () => {
  const services = async (r: CRig) => {
    const doc = (await (await discovery(r)).json()) as { service: Record<string, unknown> };
    return doc.service;
  };

  it("with asyncImports and preempts, composition is listed and the rest of what it declines is not; requires=composition deploys", async () => {
    const r = composeRig();
    const f = (await services(r)).features as string[];
    assert.ok(f.includes("composition"));
    for (const t of ["compose-patterns", "verb-not-deployed", "runs-as-owner"]) {
      assert.ok(!f.includes(t), t);
    }
    assert.equal((await dep(r, "r:v", "requires=composition")).status, 201);
  });

  it("states no depth, fan-out or compute limit, and adds nothing to defaultCapabilities (l.1822-1830)", async () => {
    const r = composeRig();
    await act(r, "r:v", [["out", "x"]], ["b:v"]);
    const s = await services(r);
    const caps = s.defaultCapabilities as Record<string, unknown>;
    assert.deepEqual(Object.keys(caps).sort(), [
      "maxDurationSeconds",
      "maxInputBytes",
      "maxMemoryBytes",
      "networkAccess",
    ]);
    assert.doesNotMatch(JSON.stringify(s), /depth|fan|maxComputeUnits/i);
    const entry = (await listing(r, "alice"))[0] as Record<string, unknown>;
    // A verb's capabilities carry `interfaces` (ADR 0010 section 7) and no depth, fan-out or compute member.
    assert.deepEqual(
      Object.keys((member(entry, "capabilities") as object | undefined) ?? {}),
      ["interfaces"],
      "a verb's capabilities gain no composition limit",
    );
  });

  const none: [string, Flags][] = [
    ["asyncImports alone", { asyncImports: true }],
    ["asyncImports true and preempts false", { asyncImports: true, preempts: false }],
    ["preempts true and asyncImports false", { asyncImports: false, preempts: true }],
    ["neither (the in-process runner)", IN_PROCESS],
    ["a runner without either field", {}],
  ];
  for (const [name, flags] of none) {
    it(`${name} gets no composition: calls (empty included) is 400 naming calls, requires=composition is 501 naming requires, nothing is stored (#32)`, async () => {
      const r = composeRig({ flags });
      assert.ok(!((await services(r)).features as string[]).includes("composition"));
      await refusedDeploy(r, await dep(r, "r:v", calls("b:v")), 400, "invalid-input", "calls");
      await refusedDeploy(r, await dep(r, "r:v", "calls="), 400, "invalid-input", "calls");
      await refusedDeploy(
        r,
        await dep(r, "r:v", "requires=composition"),
        501,
        "unsupported-feature",
        "requires",
      );
    });
  }
});

// #72: each grant flag takes allow or deny (the "Capability grants" paragraph). Where the host grants compose, "allow"
// is accepted and stores nothing. Where it grants none, the host does not implement the capability and "allow" is
// refused (ADR 0025 section 5).
describe("compose=allow (#72)", () => {
  it("deploys 201 on the pool and stores no grants: discovery shows none, meta lists both", async () => {
    const r = composeRig();
    const res = await dep(r, "r:v", "compose=allow");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(member(await entryFor(r, "r:v", "alice"), "grants"), undefined);
    const meta = await (await r.call("GET", "/r:v/meta", { as: "alice" })).json();
    assert.deepEqual(member(meta as Record<string, unknown>, "grants"), ["compose", "object"]);
    // a verb with every grant has no grants member (ADR 0010 section 7), so nothing is stored either
    assert.equal((await stored(r))[0]?.declarations.grants, undefined);
    assert.deepEqual(await shown(r, "r:v"), [COMPOSE, HOST, OBJECT]);
  });

  for (const [name, flags] of [
    ["in process", IN_PROCESS],
    ["a runner with asyncImports alone", { asyncImports: true }],
    ["a runner with preempts alone", { asyncImports: false, preempts: true }],
    [
      "a runner that reports composes: false",
      { asyncImports: true, preempts: true, composes: false },
    ],
  ] as const) {
    it(`is 400 naming compose on ${name}, where composition is not advertised, and deploys nothing`, async () => {
      const r = composeRig({ flags });
      await refusedDeploy(r, await dep(r, "r:v", "compose=allow"), 400, "invalid-input", "compose");
    });

    // The grant shows as an interface only where a compose call can run a child.
    it(`a verb deployed with no flag on ${name} lists no compose`, async () => {
      const r = composeRig({ flags });
      assert.equal((await dep(r, "r:v", "")).status, 201);
      assert.deepEqual(await shown(r, "r:v"), [HOST, OBJECT]);
    });
  }

  it("a verb deployed with compose=allow and a declared edge composes as one without the flag", async () => {
    const r = composeRig();
    await put(r, "b:v", { src: prog(["out", "child"]) });
    await act(r, "plain:v", [["call", "b:v"]], ["b:v"]);
    await act(r, "allowed:v", [["call", "b:v"]], ["b:v"], "compose=allow");
    const plain = await post(r, "plain:v");
    assert.equal(plain.status, 200, "control: the edge composes without the flag");
    const allowed = await post(r, "allowed:v");
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.equal(await allowed.text(), await plain.text());
  });

  it("redeploying a compose=deny verb with compose=allow lifts the withholding", async () => {
    const r = composeRig();
    await put(r, "b:v", { src: prog(["out", "child"]) });
    await act(r, "a:v", [["call", "b:v"]], ["b:v"], "compose=deny");
    await verbProblem(await post(r, "a:v"), 403, "forbidden");
    assert.deepEqual(await shown(r, "a:v"), [HOST, OBJECT], "control: withheld, so not listed");
    // A redeploy replaces the verb, so it answers 200, not the 201 the act helper insists on.
    const again = await deploy(r, "a:v", {
      as: "alice",
      kind: "action",
      query: `${calls("b:v")}&compose=allow`,
      src: prog(["call", "b:v"]),
    });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(member(await entryFor(r, "a:v", "alice"), "grants"), undefined);
    assert.deepEqual(await shown(r, "a:v"), [COMPOSE, HOST, OBJECT], "lifted, so listed again");
    assert.equal((await post(r, "a:v")).status, 200);
  });

  // Negative: only the exact values pass; anything else is still refused naming compose.
  for (const v of ["Allow", "ALLOW", "true", "allow,deny", "allow%20", "yes"]) {
    it(`compose=${JSON.stringify(v)} is 400 naming compose and deploys nothing`, async () => {
      const r = composeRig();
      await refusedDeploy(r, await dep(r, "r:v", `compose=${v}`), 400, "invalid-input", "compose");
    });
  }
});

describe("compose=deny (ruling N4, l.954)", () => {
  for (const [name, flags] of [
    ["the pool", undefined],
    ["in process", IN_PROCESS],
  ] as const) {
    it(`deploys on ${name}`, async () => {
      const r = composeRig(flags ? { flags } : {});
      const res = await dep(r, "r:v", "compose=deny");
      assert.equal(res.status, 201, await res.clone().text());
      // The withheld grant is stored as `grants`; discovery and meta show it as the absence of compose from
      // capabilities.interfaces, never as that stored member (ADR 0010 section 7).
      assert.deepEqual((await stored(r))[0]?.declarations.grants, { compose: "deny" });
      assert.equal(member(await entryFor(r, "r:v", "alice"), "grants"), undefined);
      const meta = await (await r.call("GET", "/r:v/meta", { as: "alice" })).json();
      assert.deepEqual(member(meta as Record<string, unknown>, "grants"), ["object"]);
      assert.deepEqual(await shown(r, "r:v"), [HOST, OBJECT]);
    });
  }

  for (const v of ["Deny", "false", ""]) {
    it(`compose=${JSON.stringify(v)} is 400 naming compose and deploys nothing`, async () => {
      const r = composeRig();
      await refusedDeploy(r, await dep(r, "r:v", `compose=${v}`), 400, "invalid-input", "compose");
    });
  }

  it("a verb with compose=deny and a declared edge calling it is 403 forbidden, and the child never runs", async () => {
    const r = composeRig();
    await put(r, "b:v", { src: prog(["out", "child"]) });
    await act(r, "a:v", [["call", "b:v"]], ["b:v"], "compose=deny");
    await verbProblem(await post(r, "a:v"), 403, "forbidden");
    assert.equal(r.stub.calls.length, 1);
  });

  it("is checked before the declared edge: an undeclared call is forbidden, not not-declared", async () => {
    const r = composeRig();
    await act(r, "a:v", [["call", "zz:v"]], [], "compose=deny");
    await verbProblem(await post(r, "a:v"), 403, "forbidden");
  });

  // ADR 0025 row A5: in process the host grants no compose, so a record that withholds it changes nothing there: the
  // verb is given no compose import.
  it("in process the verb is given no compose import whatever its record says (ADR 0025 A5)", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    await act(r, "a:v", [["call", "zz:v"]], [], "compose=deny");
    await post(r, "a:v");
    assert.equal(r.stub.calls.length, 1, "the verb ran, so the assertion below is not vacuous");
    assert.ok(
      !("compose" in ((r.stub.calls[0]?.opts.imports as object) ?? {})),
      "no compose import",
    );
    assert.deepEqual(r.stub.promised, [], "no compose call reached the core");
  });
});

describe("a record written where composition was advertised, read where it is not (section 6)", () => {
  // Without both flags composition is not advertised and the import never runs a child: a runner with async imports
  // that cannot end a running child (a host's own, or JSPI #15) composes nothing.
  for (const [name, flags] of [
    ["asyncImports true, no preempts", { asyncImports: true }],
    ["asyncImports true, preempts false", { asyncImports: true, preempts: false }],
    ["preempts true, asyncImports false", { asyncImports: false, preempts: true }],
  ] as const) {
    // ADR 0025 section 3: a script gets a compose import only where the host's compose is full, so here none is
    // given and the runner's stand-in answers 501 (composeReal.test.ts runs that on the shipped in-process runner). A
    // stub runner has no stand-in, so what the core owns is asserted: no import, no child, no call into the core.
    it(`an edge in a record is given no compose import and no child runs with ${name}`, async () => {
      const control = composeRig();
      await putRaw(control, "a:v", {
        declarations: { kind: "action", callGraph: [{ verb: "b:v", kind: "action" }] },
        src: prog(["call", "b:v"]),
      });
      await put(control, "b:v", { src: prog(["out", "child"]) });
      assert.equal((await post(control, "a:v")).status, 200, "control: both flags compose");
      assert.ok("compose" in ((control.stub.calls[0]?.opts.imports as object) ?? {}), "control");
      assert.equal(control.stub.calls.length, 2, "control: the child ran");

      const r = composeRig({ flags });
      await putRaw(r, "a:v", {
        declarations: { kind: "action", callGraph: [{ verb: "b:v", kind: "action" }] },
        src: prog(["call", "b:v"]),
      });
      await put(r, "b:v", { src: prog(["out", "child"]) });
      await post(r, "a:v");
      assert.equal(r.stub.calls.length, 1, "the verb ran and the child did not");
      assert.ok(
        !("compose" in ((r.stub.calls[0]?.opts.imports as object) ?? {})),
        "no compose import",
      );
      assert.deepEqual(r.stub.promised, [], "no compose call reached the core");
    });
  }

  // ADR 0025 row A4: in process the host grants no compose, so the verb is given no compose import and the runner's
  // stand-in answers 501 unsupported-feature (grantsParity.test.ts runs that on the shipped runner).
  it("an edge in a record gets no compose import in process: no child runs and no call reaches the core", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    await putRaw(r, "a:v", {
      declarations: { kind: "action", callGraph: [{ verb: "b:v", kind: "action" }] },
      src: prog(["call", "b:v"]),
    });
    await put(r, "b:v", { src: prog(["out", "child"]) });
    await post(r, "a:v");
    assert.equal(r.stub.calls.length, 1, "the verb ran and the child did not");
    assert.ok(
      !("compose" in ((r.stub.calls[0]?.opts.imports as object) ?? {})),
      "no compose import",
    );
    assert.deepEqual(r.stub.promised, []);
  });

  it("a verb with no edges composing noexist:verb gets no compose import in process (OPT/JS-COMPOSE-DENY, ADR 0025 A4)", async () => {
    const r = composeRig({ flags: IN_PROCESS });
    await put(r, "a:v", { src: prog(["call", "noexist:verb"]) });
    await post(r, "a:v");
    assert.equal(r.stub.calls.length, 1);
    assert.ok(
      !("compose" in ((r.stub.calls[0]?.opts.imports as object) ?? {})),
      "no compose import",
    );
    assert.deepEqual(r.stub.promised, []);
  });
});

// The 201 body is the verb's entry; its descriptor holds the capabilities.
const verbOf = (b: unknown) => (b as { verb: { capabilities: { interfaces: unknown } } }).verb;

// ADR 0010 section 7 (#52): discovery and meta show the grants through capabilities.interfaces.
describe("capabilities.interfaces (ADR 0010 section 7, #52)", () => {
  it("lists host and compose, sorted and unversioned, for an action and a function alike on the pool", async () => {
    const r = composeRig();
    await dep(r, "a:v", "");
    await dep(r, "f:fn", "", "function");
    for (const route of ["a:v", "f:fn"]) {
      const list = await shown(r, route);
      assert.deepEqual(list, [COMPOSE, HOST, OBJECT], route);
      for (const id of list as string[]) assert.doesNotMatch(id, /@/, "no version in the id");
    }
  });

  it("emits no grants and no world member, and defaultCapabilities gains no interfaces", async () => {
    const r = composeRig();
    await dep(r, "r:v", "compose=deny");
    const e = (await entryFor(r, "r:v", "alice")) as Record<string, unknown>;
    assert.equal(member(e, "grants"), undefined);
    assert.equal(member(e, "world"), undefined);
    const doc = (await (await discovery(r)).json()) as { service: Record<string, unknown> };
    assert.equal(
      (doc.service.defaultCapabilities as Record<string, unknown>).interfaces,
      undefined,
    );
  });

  it("replaces a stored interfaces and keeps the stored limits beside it", async () => {
    const r = composeRig();
    await putRaw(r, "r:v", {
      declarations: {
        kind: "action",
        capabilities: { maxDurationSeconds: 5, interfaces: ["rest-act:plugin/identity", "x"] },
      },
      src: prog(["out", "x"]),
    });
    assert.deepEqual(await shown(r, "r:v"), [COMPOSE, HOST, OBJECT]);
    const caps = member(await entryFor(r, "r:v", "alice"), "capabilities") as Record<
      string,
      unknown
    >;
    assert.equal(caps.maxDurationSeconds, 5);
  });

  // Negative: whatever a record written around the deploy says, the list never shows a grant the core does not
  // honour (the predicate that lists compose is the one that refuses it).
  for (const v of ["deny", "DENY", "allow", true, null]) {
    it(`a stored grants.compose of ${JSON.stringify(v)} withholds compose from the list and from the call`, async () => {
      const r = composeRig();
      await put(r, "c:v", { src: prog(["out", "child"]) });
      await putRaw(r, "p:v", {
        declarations: {
          kind: "action",
          callGraph: [{ verb: "c:v", kind: "action" }],
          grants: { compose: v },
        },
        src: prog(["call", "c:v"]),
      });
      assert.deepEqual(await shown(r, "p:v"), [HOST, OBJECT]);
      assert.equal(member(await entryFor(r, "p:v", "alice"), "grants"), undefined);
      await verbProblem(await post(r, "p:v"), 403, "forbidden");
    });
  }

  // A `grants` that is no object came around the deploy, so it withholds compose: fail closed.
  for (const g of [null, "deny", ["compose"], 0, true]) {
    it(`a stored grants of ${JSON.stringify(g)} is 403 on a compose call and lists no compose`, async () => {
      const r = composeRig();
      await put(r, "c:v", { src: prog(["out", "child"]) });
      await putRaw(r, "p:v", {
        declarations: { kind: "action", callGraph: [{ verb: "c:v", kind: "action" }], grants: g },
        src: prog(["call", "c:v"]),
      });
      assert.deepEqual(await shown(r, "p:v"), [HOST]);
      await verbProblem(await post(r, "p:v"), 403, "forbidden");
    });
  }

  for (const g of [{}, { x: 1 }]) {
    it(`a stored grants of ${JSON.stringify(g)} has no compose member, so compose is granted`, async () => {
      const r = composeRig();
      await put(r, "c:v", { src: prog(["out", "child"]) });
      await putRaw(r, "p:v", {
        declarations: { kind: "action", callGraph: [{ verb: "c:v", kind: "action" }], grants: g },
        src: prog(["call", "c:v"]),
      });
      assert.deepEqual(await shown(r, "p:v"), [COMPOSE, HOST, OBJECT]);
      assert.equal((await post(r, "p:v")).status, 200);
    });
  }

  it("carries only the stored limits beside interfaces: no world, networkAccess or other member", async () => {
    const r = composeRig();
    await putRaw(r, "p:v", {
      declarations: {
        kind: "action",
        world: "plugin",
        capabilities: {
          maxDurationSeconds: 5,
          maxInputBytes: 7,
          maxMemoryBytes: 9,
          world: "plugin",
          networkAccess: "full",
          extra: 1,
        },
      },
      src: prog(["out", "x"]),
    });
    const entry = await entryFor(r, "p:v", "alice");
    assert.deepEqual(member(entry, "capabilities"), {
      maxDurationSeconds: 5,
      maxInputBytes: 7,
      maxMemoryBytes: 9,
      interfaces: [COMPOSE, HOST, OBJECT],
    });
    assert.equal(member(entry, "world"), undefined);
  });

  it("shows a stored limit only when it is a number", async () => {
    const r = composeRig();
    await putRaw(r, "p:v", {
      declarations: {
        kind: "action",
        capabilities: { maxDurationSeconds: "x", maxInputBytes: null, maxMemoryBytes: 9 },
      },
      src: prog(["out", "x"]),
    });
    const entry = await entryFor(r, "p:v", "alice");
    assert.deepEqual(member(entry, "capabilities"), {
      maxMemoryBytes: 9,
      interfaces: [COMPOSE, HOST, OBJECT],
    });
  });

  it("shows a stored requiresFeatures once each and sorted", async () => {
    const r = composeRig();
    await putRaw(r, "p:v", {
      declarations: {
        kind: "action",
        requiresFeatures: ["data-plane", "code-management", "data-plane", 7],
      },
      src: prog(["out", "x"]),
    });
    const entry = await entryFor(r, "p:v", "alice");
    assert.deepEqual(member(entry, "requiresFeatures"), ["code-management", "data-plane"]);
  });

  for (const c of [null, "x", ["a"], 3]) {
    it(`a stored capabilities of ${JSON.stringify(c)} lists interfaces alone`, async () => {
      const r = composeRig();
      await putRaw(r, "p:v", {
        declarations: { kind: "action", capabilities: c },
        src: prog(["out", "x"]),
      });
      assert.deepEqual(member(await entryFor(r, "p:v", "alice"), "capabilities"), {
        interfaces: [COMPOSE, HOST, OBJECT],
      });
    });
  }

  it("a deploy 201 body and a pool PUT .../code create body state the interfaces", async () => {
    const r = composeRig();
    const res = await dep(r, "r:v", "compose=deny");
    assert.deepEqual(verbOf(await res.json()).capabilities.interfaces, [HOST, OBJECT]);
    const allowed = await dep(r, "s:v", "compose=allow");
    assert.deepEqual(verbOf(await allowed.json()).capabilities.interfaces, [COMPOSE, HOST, OBJECT]);
    await putRaw(r, ":v");
    const created = await putCode(r, "/n:v", { as: "alice", src: prog(["out", "x"]) });
    assert.equal(created.status, 201);
    assert.deepEqual(verbOf(await created.json()).capabilities.interfaces, [COMPOSE, HOST, OBJECT]);
  });

  it("no deploy parameter adds an interface or a world: both are unrecognized, 400, nothing stored", async () => {
    const r = composeRig();
    for (const q of ["interfaces=rest-act:plugin/request", "world=plugin", "grants=compose"]) {
      await refusedDeploy(r, await dep(r, "r:v", q), 400, "invalid-input", q.split("=")[0] ?? q);
    }
  });

  // The pool wrote this record (it has an edge); a core that cannot run a child must not list the grant, and the
  // same record on a pool core does.
  it("the record of a verb with an edge lists compose on a pool core and not where composition is unadvertised", async () => {
    const record = {
      declarations: { kind: "action", callGraph: [{ verb: "b:v", kind: "action" }] },
      src: prog(["call", "b:v"]),
    };
    const pool = composeRig();
    await putRaw(pool, "a:v", record);
    assert.deepEqual(await shown(pool, "a:v"), [COMPOSE, HOST, OBJECT]);
    for (const flags of [IN_PROCESS, { asyncImports: true }, { preempts: true }]) {
      const r = composeRig({ flags });
      await putRaw(r, "a:v", record);
      assert.deepEqual(await shown(r, "a:v"), [HOST, OBJECT], JSON.stringify(flags));
    }
  });

  // The object interface is real (ADR 0014); the others are still the runner's stand-ins.
  it("lists nothing the runner only stands in for: no identity, event, llm or types", async () => {
    const r = composeRig();
    await dep(r, "r:v", "");
    const list = await shown(r, "r:v");
    assert.ok(Array.isArray(list), "the list exists");
    assert.doesNotMatch(list.join(), /identity|event|llm|types/);
  });
});

// ADR 0025 section 5: a host that grants none of a kind does not implement it, so `allow` for it is refused and nothing
// is deployed. `deny` and an omitted flag deploy, and the ceiling is read from the host for every decision and never
// written into a record.
describe("a deploy on a host that grants none of a kind (ADR 0025 section 5)", () => {
  const route = "a/b";
  const runBody = (r: Rig, v: string) =>
    r.call("POST", "/" + route + ":" + v, { as: "alice", body: "x" });
  const interfaces = async (r: Rig, v: string) =>
    interfacesOf(await entryFor(r, route + ":" + v, "alice"));
  const records = async (r: Rig) => (await r.innerVerbs.list()).items;

  for (const kind of ["compose", "object"] as const) {
    const IFACE = kind === "compose" ? COMPOSE : OBJECT;
    const other = kind === "compose" ? "object" : "compose";
    // The ceiling's host: the pool over memoryStore, so without the ceiling both kinds are full.
    const ceilinged = () => hostRig("P", "W,c,s", "s", { grants: { [kind]: "deny" } });
    // Each host that grants none of the kind: by its ceiling, or by a runner or stores that cannot serve it.
    const hosts: [string, () => ReturnType<typeof hostRig>][] = [
      ["a ceiling that denies it", ceilinged],
      kind === "compose"
        ? ["a runner that cannot compose", () => hostRig("I", "W,c,s", "s")]
        : ["stores that cannot serve object", () => hostRig("I", "W,c,a", "s")],
    ];

    for (const [name, host] of hosts) {
      it(`${kind}: allow is 400 invalid-input naming ${kind} under ${name}, and nothing is deployed`, async () => {
        const r = host();
        const res = await depOn(r, route + ":one", kind + "=allow");
        const b = await assertProblem(res.clone(), 400, "invalid-input");
        assert.match(String(b.detail), new RegExp(`\\b${kind}\\b.*not implement`));
        const errs = b.errors as { source?: { parameter?: string } }[];
        assert.deepEqual(
          errs.map((e) => e.source?.parameter),
          [kind],
        );
        assert.deepEqual(await records(r), [], "nothing was deployed");
        assert.equal(
          (await interfaces(r, "one")) === undefined,
          true,
          "discovery lists no such verb",
        );
      });

      it(`${kind}: allow beside a deny for the other kind is 400 under ${name}`, async () => {
        const r = host();
        const res = await depOn(r, route + ":one", `${other}=deny&${kind}=allow`);
        await assertProblem(res, 400, "invalid-input");
        assert.deepEqual(await records(r), []);
      });

      it(`${kind}: allow on a replacement is 400 under ${name} and leaves the stored verb as it was`, async () => {
        const r = host();
        assert.equal((await depOn(r, route + ":one", kind + "=deny")).status, 201);
        const before = await records(r);
        await assertProblem(await depOn(r, route + ":one", kind + "=allow"), 400, "invalid-input");
        assert.deepEqual(await records(r), before);
      });

      it(`${kind}: deny and an omitted flag deploy 201 under ${name}, and neither verb lists ${kind}`, async () => {
        const r = host();
        assert.equal((await depOn(r, route + ":plain", "")).status, 201);
        assert.equal((await depOn(r, route + ":denied", kind + "=deny")).status, 201);
        assert.ok(!((await interfaces(r, "plain")) as string[]).includes(IFACE));
        assert.ok(!((await interfaces(r, "denied")) as string[]).includes(IFACE));
      });
    }

    it(`${kind}: allow for the other kind, which the host grants, still deploys under the ceiling`, async () => {
      const r = ceilinged();
      const res = await depOn(r, route + ":one", other + "=allow");
      assert.equal(res.status, 201, await res.clone().text());
    });

    it(
      kind + ": a verb deployed with no flag is given no " + kind + " import under the ceiling",
      async () => {
        const r = ceilinged();
        await depOn(r, route + ":one", "");
        assert.equal((await runBody(r, "one")).status, 200);
        assert.equal(r.cap.seen.length, 1, "the verb ran, so the absence below is not vacuous");
        assert.deepEqual(r.cap.seen[0]?.[kind], undefined, "the runner was handed no " + kind);
      },
    );

    it(
      kind +
        ": deny is stored as it is anywhere, and a host without the ceiling over the same store still withholds it",
      async () => {
        const r = ceilinged();
        assert.equal((await depOn(r, route + ":plain", "")).status, 201);
        assert.equal((await depOn(r, route + ":denied", kind + "=deny")).status, 201);
        const grants = Object.fromEntries(
          (await stored(r)).map((h) => [h?.name, h?.declarations.grants]),
        );
        assert.deepEqual(grants, { plain: undefined, denied: { [kind]: "deny" } });
        // The control: a core over the same store with no ceiling grants the kind to the first verb only.
        const open = grantsRig({ runner: captureRunner(flagsOf("P")), over: r });
        assert.ok(
          ((await interfaces(open, "plain")) as string[]).includes(IFACE),
          "listed without the ceiling",
        );
        assert.ok(
          !((await interfaces(open, "denied")) as string[]).includes(IFACE),
          "still withheld by its record",
        );
        // And there allow is accepted and lifts the stored deny.
        const lifted = await depOn(open, route + ":denied", kind + "=allow");
        assert.equal(lifted.status, 200, await lifted.clone().text());
        assert.ok(((await interfaces(open, "denied")) as string[]).includes(IFACE));
        // And back: the ceilinged core lists neither.
        assert.ok(!((await interfaces(r, "plain")) as string[]).includes(IFACE));
        assert.ok(!((await interfaces(r, "denied")) as string[]).includes(IFACE));
      },
    );

    it(kind + ": nothing the ceiling decides is written into a record", async () => {
      const r = ceilinged();
      await depOn(r, route + ":one", "");
      const rec = (await stored(r))[0];
      assert.deepEqual(Object.keys(rec?.declarations ?? {}), ["kind"]);
    });
  }

  it("object: on a read-tier host allow leaves the verb the read tier, and deny withholds it", async () => {
    const r = hostRig("P", "R,s", "s");
    assert.equal((await depOn(r, route + ":allowed", "object=allow")).status, 201);
    assert.equal((await depOn(r, route + ":denied", "object=deny")).status, 201);
    assert.ok(((await interfaces(r, "allowed")) as string[]).includes(OBJECT));
    assert.ok(!((await interfaces(r, "denied")) as string[]).includes(OBJECT));
    await runBody(r, "allowed");
    assert.deepEqual(
      r.cap.seen[0]?.object,
      TWENTY_FOUR.slice().sort(),
      "the read tier's twenty-four functions",
    );
    assert.deepEqual((await stored(r)).map((h) => h?.declarations.grants).filter(Boolean), [
      { object: "deny" },
    ]);
  });
});
