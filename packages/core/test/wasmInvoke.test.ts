// Invoking a deployed component through the core (#27, ADR 0015 section 4). A fake driver records each run's header and
// imports; the real pool and the real in-process runner run the committed fixtures for the black-box cases.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { rig as plainRig, type Rig, seed } from "./dataPlane.helpers.ts";
import { deploy, entryFor, member, ROUTE, stored } from "./deploy.helpers.ts";
import { bindingFunctions, FULL_FNS, grantWasmRig, noScan, TWENTY_FOUR } from "./grants.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, who } from "./invoke.helpers.ts";
import { asyncStore } from "./object.helpers.ts";
import {
  artifactKey,
  COMPONENT,
  ENV_SHA,
  ENV_SHA2,
  envelope,
  fakeWasm,
  fixture,
  PIN,
  putWasmRaw,
  refuse,
  runErr,
  sha256,
  steerStore,
  wasmRig,
} from "./wasm.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const bytes = (...n: number[]) => new Uint8Array(n);
const send = (
  r: Rig,
  body: string | Uint8Array = "hi",
  route = ROUTE,
  as: string | null = "alice",
) => r.call("POST", `/${route}`, { ...(as === null ? {} : { as }), body });
// A deploy that must land, so no test runs against nothing.
async function deployed(
  r: Rig,
  route: string,
  query = "",
  src: Uint8Array = COMPONENT,
  kind = "action",
) {
  const res = await deploy(r, route, { as: "alice", ct: "application/wasm", src, kind, query });
  assert.equal(res.status, 201, await res.clone().text());
}
const rigWith = (s = steerStore(), o: Parameters<typeof wasmRig>[0] = {}) =>
  Object.assign(wasmRig({ artifacts: s.wrap, ...o }), { store: s });
async function ready(o: Parameters<typeof wasmRig>[0] = {}, query = "") {
  const r = rigWith(undefined, o);
  await deployed(r, ROUTE, query);
  return r;
}

describe("invoking a component: the artifact (ADR 0015 section 4 steps 3 and 4)", () => {
  it("a hit runs the stored artifact without compiling, under the key of the component's own hash and the pin", async () => {
    const r = await ready();
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "hi");
    assert.equal(r.wasm.compiles.length, 1, "only the deploy compiled");
    assert.equal(r.wasm.invokes.length, 1, "the driver's invoke ran, not the script runner");
    assert.deepEqual(r.wasm.invokes[0]?.artifact, bytes(7, 7, 7));
    assert.deepEqual(r.store.gets, [artifactKey(COMPONENT, PIN)]);
    assert.equal(dec(r.wasm.invokes[0]?.input ?? bytes()), "hi");
  });

  it("a miss compiles with recompile: true, puts what it built and runs it", async () => {
    const r = await ready();
    r.store.mode = "miss";
    r.wasm.next = () => envelope({ artifact: bytes(8, 8, 8) });
    const puts = r.store.puts.length;
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.wasm.compiles.at(-1), { component: COMPONENT, recompile: true });
    assert.equal(r.store.puts.length, puts + 1);
    assert.deepEqual(r.store.puts.at(-1), {
      key: artifactKey(COMPONENT, PIN),
      bytes: bytes(8, 8, 8),
    });
    assert.deepEqual(r.wasm.invokes[0]?.artifact, bytes(8, 8, 8));
    assert.equal(r.wasm.invokes[0]?.opts.expectedSha256, ENV_SHA);
  });

  it("a failed put still runs the verb", async () => {
    const r = await ready();
    r.store.mode = "miss";
    r.store.failPut = true;
    const puts = r.store.puts.length;
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.store.puts.length, puts + 1, "the put was tried");
    assert.equal(r.wasm.invokes.length, 1);
  });

  it("a get that throws is 503 unavailable: nothing is compiled and nothing runs", async () => {
    const r = await ready();
    r.store.mode = "throw";
    await assertProblem(await send(r), 503, "unavailable");
    assert.equal(r.wasm.compiles.length, 1);
    assert.equal(r.wasm.invokes.length, 0);
  });

  it("a recompile whose hash differs from the record's is 500 internal and runs nothing (ADR 0005)", async () => {
    const r = await ready();
    r.store.mode = "miss";
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2 });
    const puts = r.store.puts.length;
    await assertProblem(await send(r), 500, "internal");
    assert.equal(r.wasm.invokes.length, 0);
    assert.equal(r.store.puts.length, puts, "an artifact of the wrong build is not stored");
    assert.deepEqual(
      (await stored(r))[0]?.artifactHashes,
      [{ pin: PIN, sha256: ENV_SHA }],
      "the record is untouched",
    );
  });

  it("a recompile the compiler refuses is 500 (H14), never the deploy's 403, and runs nothing", async () => {
    const r = await ready();
    r.store.mode = "miss";
    r.wasm.next = () => refuse("disallowed-import");
    const puts = r.store.puts.length;
    await assertProblem(await send(r), 500, "internal");
    assert.equal(r.wasm.invokes.length, 0);
    assert.equal(r.store.puts.length, puts, "nothing is stored");
  });

  it("a planted artifact runs against the record's hash and its refusal is 500 internal, with no recompile", async () => {
    const r = await ready();
    r.store.mode = "plant";
    // What the real driver answers when the artifact's hash is not the one the header expects.
    r.wasm.run = () => runErr("internal", "hash mismatch");
    const puts = r.store.puts.length;
    await assertProblem(await send(r), 500, "internal");
    assert.deepEqual(r.wasm.invokes[0]?.artifact, r.store.planted);
    assert.equal(
      r.wasm.invokes[0]?.opts.expectedSha256,
      ENV_SHA,
      "the record's, never the artifact's own",
    );
    assert.notEqual(r.wasm.invokes[0]?.opts.expectedSha256, sha256(r.store.planted));
    assert.equal(r.wasm.compiles.length, 1, "no recompile on a hash refusal");
    assert.equal(r.store.puts.length, puts, "the planted bytes are never stored back");
  });

  // Behaviour 2: a list that cannot be trusted is never partly used. An unlisted pin is not malformed (next case).
  const good = { pin: PIN, sha256: ENV_SHA };
  for (const [what, value] of [
    ["not an array", "ab".repeat(32)],
    ["an object", good],
    ["an entry with no sha256", [{ pin: PIN }]],
    ["an entry whose sha256 is not a string", [{ pin: PIN, sha256: 7 }]],
    ["an entry whose pin is not a string", [{ pin: 7, sha256: ENV_SHA }]],
    ["a null entry", [null]],
    ["two entries for this pin", [good, { pin: PIN, sha256: ENV_SHA2 }]],
    // The check covers the whole list, not only the entry for this pin.
    ["a malformed entry for another pin beside a good one", [good, { pin: "pin-x", sha256: null }]],
  ] as const) {
    it(`artifactHashes that is ${what} is 500 internal: nothing is compiled, fetched, put or run`, async () => {
      const r = rigWith();
      await putWasmRaw(r, ROUTE, {}, { artifactHashes: value });
      const before = await stored(r);
      const writes = () =>
        r.verbs.calls.filter((c) => !["get", "list", "candidates"].includes(c)).length;
      const writesBefore = writes();
      await assertProblem(await send(r), 500, "internal");
      assert.equal(r.wasm.compiles.length, 0);
      assert.equal(r.wasm.invokes.length, 0);
      assert.deepEqual(r.store.gets, []);
      assert.deepEqual(r.store.puts, []);
      assert.deepEqual(await stored(r), before, "the record is not rewritten");
      assert.equal(writes(), writesBefore, "no verb-store write");
    });
  }

  // H2: only a string hash from the compiler is a hash to record or run against.
  for (const [what, value] of [
    ["absent", undefined],
    ["null", null],
    ["a number", 7],
    ["an object", {}],
  ] as const)
    it(`an unlisted build whose envelope hash is ${what} is 500 internal: nothing is stored, listed or run`, async () => {
      const r = rigWith();
      await putWasmRaw(r, ROUTE, {}, { artifactHashes: null });
      const before = await stored(r);
      r.wasm.next = () => envelope({ artifactSha256: value as never });
      await assertProblem(await send(r), 500, "internal");
      assert.equal(r.wasm.compiles.length, 1);
      assert.equal(r.wasm.invokes.length, 0);
      assert.deepEqual(r.store.puts, []);
      assert.deepEqual(await stored(r), before, "the record is not rewritten");
    });

  it("a record with no artifactHashes is unlisted: it builds, stores the artifact and lists the pin", async () => {
    const r = rigWith();
    await putWasmRaw(r, ROUTE, {}, { artifactHashes: null });
    r.store.mode = "plant"; // an unlisted pin never reads the store, so a planted artifact cannot run
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.store.gets, []);
    assert.deepEqual(r.wasm.compiles, [{ component: COMPONENT, recompile: true }]);
    assert.deepEqual(r.wasm.invokes[0]?.artifact, bytes(7, 7, 7));
    assert.equal(r.wasm.invokes[0]?.opts.expectedSha256, ENV_SHA);
    assert.deepEqual((await stored(r))[0]?.artifactHashes, [{ pin: PIN, sha256: ENV_SHA }]);
  });

  for (const code of ["timeout", "unavailable"]) {
    it(`a recompile that answers ${code} is 503 unavailable, not 500, and runs nothing`, async () => {
      const r = await ready();
      r.store.mode = "miss";
      r.wasm.next = () => refuse(code);
      await assertProblem(await send(r), 503, "unavailable");
      assert.equal(r.wasm.invokes.length, 0);
    });
  }
});

describe("invoking a component: outcomes settle as a script's do", () => {
  const cases = [
    ["cpu-budget", true, 429, "cpu-budget"],
    ["memory-limit", true, 507, "memory-limit"],
    ["trap", true, 500, "trap"],
    ["timeout", true, 504, "timeout"],
    ["unavailable", true, 503, "unavailable"],
    ["internal", true, 500, "internal"],
    // A code only the runner mints, returned by the verb itself, is the verb's own 422.
    ["cpu-budget", false, 422, "invalid-input"],
  ] as const;
  for (const [code, minted, status, restact] of cases) {
    it(`${minted ? "minted" : "forged"} ${code} is ${status} ${restact}`, async () => {
      const r = await ready();
      r.wasm.run = () => runErr(code, "m", minted);
      await assertProblem(await send(r), status, restact);
      assert.equal(r.wasm.invokes.length, 1);
    });
  }

  it("a driver that throws is a host fault, not a crash", async () => {
    const r = await ready();
    r.wasm.run = () => {
      throw new Error("boom");
    };
    const res = await send(r);
    assert.equal(res.status, 500);
    assert.equal(r.wasm.invokes.length, 1);
  });
});

describe("invoking a component: only the granted imports are supplied (H5, H8)", () => {
  // host is ambient, not a grant: the test after the table asserts it.
  const supplied = (r: { wasm: ReturnType<typeof fakeWasm> }) =>
    Object.keys(r.wasm.invokes[0]?.opts.imports ?? {})
      .filter((k) => k !== "host")
      .sort();
  const withImports = (...names: string[]) => {
    const w = fakeWasm();
    w.next = () => envelope({ imports: names.map((n) => `rest-act:plugin/${n}@0.1.0`) });
    return w;
  };

  const table = [
    ["probe (host, compose)", ["host", "compose", "types"], ["compose"]],
    ["objects (object)", ["object", "types"], ["object"]],
    ["host only", ["host", "types"], []],
    ["compose and object", ["compose", "object", "types"], ["compose", "object"]],
  ] as const;
  for (const [name, list, expected] of table) {
    it(`${name} gets ${expected.length ? expected.join(" and ") : "no import"} and nothing else`, async () => {
      const r = rigWith(undefined, { wasm: withImports(...list), composes: true });
      await deployed(r, ROUTE);
      assert.equal((await send(r)).status, 200);
      assert.equal(r.wasm.invokes.length, 1);
      assert.deepEqual(supplied(r), [...expected].sort());
    });
  }

  for (const [name, o] of [
    ["with httpVerbs", {}],
    ["without httpVerbs", { httpVerbs: undefined }],
  ] as const) {
    it(`${name} a component importing host is handed apiRoot, and no log of the core's`, async () => {
      const r = rigWith(undefined, {
        wasm: withImports("host", "types"),
        publicBasePath: "/pub",
        ...o,
      });
      await deployed(r, ROUTE);
      assert.equal((await send(r)).status, 200);
      const host = r.wasm.invokes[0]?.opts.imports?.host as { apiRoot?(): unknown } | undefined;
      assert.deepEqual(Object.keys(host ?? {}), ["apiRoot"]);
      assert.equal(host?.apiRoot?.(), "/pub/act");
    });
  }

  it("compose=deny refuses the call as it does for a script: 403 forbidden, and the child never runs", async () => {
    const r = rigWith(undefined, { wasm: withImports("compose", "types"), composes: true });
    await put(r, "c:v", { src: "x" });
    await deployed(r, ROUTE, "compose=deny&calls=c%3Av");
    r.wasm.run = async (_i, o) => {
      try {
        await o.imports?.compose?.invoke?.("c:v", new Uint8Array(), { remainingMs: 1000 });
        return { ok: true, value: new Uint8Array() };
      } catch (e) {
        const x = e as { code: string; message: string };
        return runErr(x.code, x.message);
      }
    };
    const b = await assertProblem(await send(r), 403, "forbidden");
    assert.equal(b.detail, "the verb is not granted compose");
    assert.deepEqual(supplied(r), ["compose"]);
    assert.equal(r.stub.calls.length, 0, "the child script never ran");
  });

  it("a verb whose record does not list compose cannot call it, whatever its code tries", async () => {
    const r = rigWith(undefined, { wasm: withImports("host", "types"), composes: true });
    await deployed(r, ROUTE);
    let reached = false;
    r.wasm.run = (_i, o) => {
      reached = o.imports?.compose !== undefined;
      return { ok: true, value: new Uint8Array() };
    };
    await send(r);
    assert.equal(reached, false);
    assert.equal(r.wasm.invokes.length, 1);
  });
});

// ADR 0025 sections 3, 6 and 7: the frame's object and compose come from this host's grants, not from the record's
// imports alone. A record written around the deploy (putWasmRaw) can import what this host cannot give.
describe("invoking a stored component: the host's grants decide what it is handed (ADR 0025)", () => {
  const readOnly = (i: ObjectStore): ObjectStore => {
    const { putObject: _p, deleteObject: _d, ...rest } = i;
    return rest;
  };
  const ifacesOf = async (r: Rig, route = ROUTE) =>
    (
      member(await entryFor(r, route, "alice"), "capabilities") as {
        interfaces?: string[];
      }
    ).interfaces ?? [];
  const handed = (r: { wasm: ReturnType<typeof fakeWasm> }) =>
    r.wasm.invokes[0]?.opts.imports as Record<string, Record<string, unknown> | undefined>;

  it("D4: on a read-tier host a stored component importing object gets the twenty-four functions a script gets", async () => {
    const r = wasmRig({ objects: readOnly });
    await putWasmRaw(r, ROUTE);
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(Object.keys(handed(r).object ?? {}).sort(), TWENTY_FOUR);
    assert.ok((await ifacesOf(r)).includes("rest-act:plugin/object"), "and lists object");
  });

  it("D4: its writes are forbidden and its reads are the data plane's, as a script's are", async () => {
    const r = wasmRig({ objects: readOnly });
    await seed(r.inner, "/animals/dogs/fido", { owner: "alice", members: { s: "secret" } });
    await putWasmRaw(r, ROUTE);
    let read: unknown;
    r.wasm.run = async (_i, o) => {
      const obj = o.imports?.object as Record<string, (...a: unknown[]) => unknown>;
      read = await obj.getAt?.("animals/dogs/fido", "s");
      try {
        await obj.set?.("n", { tag: "json", val: "1" });
        return { ok: true, value: new Uint8Array() };
      } catch (e) {
        const x = e as { code: string; message: string };
        return runErr(x.code, x.message);
      }
    };
    await assertProblem(await send(r), 403, "forbidden");
    assert.deepEqual(read, { tag: "text", val: "secret" });
    assert.ok(!r.spy.calls.includes("putObject"), "nothing was written");
  });

  it("D5: in process over an async ObjectStore a stored component importing object is handed no object, and lists none", async () => {
    const r = wasmRig({ objects: asyncStore });
    await putWasmRaw(r, ROUTE);
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1, "the driver ran (the intercept fired)");
    assert.equal(handed(r).object, undefined, "no object import is supplied");
    assert.deepEqual(await ifacesOf(r), ["rest-act:plugin/host"]);
  });

  it("D5: a stored component importing compose under a compose-denying ceiling is handed no compose, and lists none", async () => {
    const r = grantWasmRig({
      grants: { compose: "deny" },
      composes: true,
    }) as unknown as ReturnType<typeof wasmRig>;
    await putWasmRaw(r, ROUTE, { imports: ["rest-act:plugin/host", "rest-act:plugin/compose"] });
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1, "the driver ran (the intercept fired)");
    assert.deepEqual(Object.keys(handed(r)), ["host"], "no compose import is supplied");
    assert.deepEqual(await ifacesOf(r), ["rest-act:plugin/host"]);
  });

  it("a record that imports object, on an object-denying ceiling, is handed none; and a ceiling is never read from the record", async () => {
    const r = grantWasmRig({ grants: { object: "deny" }, composes: true }) as unknown as ReturnType<
      typeof wasmRig
    >;
    // the record carries no grants member at all, so nothing in it withholds object: the host's ceiling does
    await putWasmRaw(r, ROUTE);
    assert.equal((await send(r)).status, 200);
    assert.equal(handed(r).object, undefined);
    assert.deepEqual(await ifacesOf(r), ["rest-act:plugin/host"]);
  });

  // A withheld kind is still supplied: the builder refuses (reads none, writes forbidden), as for a script.
  it("a record's own grants member withholds the kind, whatever its value: reads none, writes forbidden, and it is not listed", async () => {
    for (const grants of [{ object: "deny" }, { object: "allow" }, "x"]) {
      const r = wasmRig({ composes: true });
      await seed(r.inner, "/animals/dogs/fido", { owner: "alice", members: { s: "secret" } });
      await putWasmRaw(r, ROUTE, { grants });
      let read: unknown = "unset";
      r.wasm.run = async (_i, o) => {
        const obj = o.imports?.object as Record<string, (...a: unknown[]) => unknown> | undefined;
        read = await obj?.get?.("s");
        try {
          await obj?.set?.("n", { tag: "json", val: "1" });
          return { ok: true, value: new Uint8Array() };
        } catch (e) {
          const x = e as { code: string; message: string };
          return runErr(x.code, x.message);
        }
      };
      await assertProblem(await send(r), 403, "forbidden");
      assert.equal(read, undefined, `${JSON.stringify(grants)}: the read is none`);
      assert.ok(!(await ifacesOf(r)).includes("rest-act:plugin/object"), JSON.stringify(grants));
    }
  });

  it("the control: on a full host the same record is handed the full tier and query", async () => {
    const r = wasmRig({ composes: true });
    await putWasmRaw(r, ROUTE);
    assert.equal((await send(r)).status, 200);
    assert.deepEqual(Object.keys(handed(r).object ?? {}).sort(), bindingFunctions("full", true));
  });

  it("on a full host whose store has no scan the same record is handed the full tier, and no query", async () => {
    const r = wasmRig({ composes: true, objects: noScan });
    await putWasmRaw(r, ROUTE);
    assert.equal((await send(r)).status, 200);
    assert.deepEqual(Object.keys(handed(r).object ?? {}).sort(), FULL_FNS);
  });
});

// ADR 0025 row D6: a component that imports compose on a host that composes nothing is handed ADR 0010 section 6's
// synchronous import. It checks the edge as the full import does and then refuses, running no child.
describe("a component's compose import in process (ADR 0025 D6)", () => {
  const IMPORTS_COMPOSE = ["rest-act:plugin/host", "rest-act:plugin/compose"];
  type Seen = { thrown?: { code: string; message: string }; returned: unknown };

  // Calls the import once and records how it answered: a throw on the call itself, or what it returned. A returned
  // promise is kept quiet so a stub that became async fails the assertions, not the process.
  async function attempt(target: string, declarations: Record<string, unknown>) {
    const r = wasmRig();
    await put(r, "c:v", { src: "child" });
    await putWasmRaw(r, ROUTE, {
      imports: IMPORTS_COMPOSE,
      callGraph: [{ verb: "c:v", kind: "action" }],
      ...declarations,
    });
    const seen: Seen = { returned: "not called" };
    r.wasm.run = (_i, o) => {
      const invoke = o.imports?.compose?.invoke;
      assert.equal(typeof invoke, "function", "the component was handed a compose import");
      try {
        seen.returned = invoke?.(target, new Uint8Array(), { remainingMs: 1000 });
      } catch (e) {
        seen.thrown = e as Seen["thrown"];
      }
      const then = (seen.returned as { then?: (a: () => void, b: () => void) => void } | null)
        ?.then;
      if (typeof then === "function")
        then.call(
          seen.returned,
          () => {},
          () => {},
        );
      return seen.thrown
        ? runErr(seen.thrown.code, seen.thrown.message)
        : { ok: true, value: new Uint8Array() };
    };
    const res = await send(r);
    assert.equal(r.wasm.invokes.length, 1, "the driver ran (the intercept fired)");
    assert.deepEqual(Object.keys(r.wasm.invokes[0]?.opts.imports ?? {}), ["compose", "host"]);
    assert.equal(r.stub.calls.length, 0, "no child ran");
    return { res, seen };
  }

  it("D6: it is not listed, in discovery or in meta, since its binding is not full; on a host that composes it is", async () => {
    const listed = async (composes: boolean) => {
      const r = wasmRig({ composes });
      await putWasmRaw(r, ROUTE, { imports: IMPORTS_COMPOSE });
      const entry = await entryFor(r, ROUTE, "alice");
      const meta = (await (
        await r.call("GET", `/${ROUTE}/meta`, { as: "alice" })
      ).json()) as Record<string, unknown>;
      const of = (o: Record<string, unknown> | undefined) =>
        (member(o, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
      assert.deepEqual(of(meta), of(entry), "discovery and meta list one thing");
      return of(entry);
    };
    assert.deepEqual(await listed(true), ["rest-act:plugin/compose", "rest-act:plugin/host"]);
    assert.deepEqual(await listed(false), ["rest-act:plugin/host"]);
  });

  const rows: [string, string, Record<string, unknown>, number, string][] = [
    ["an undeclared target is not-declared", "zz:v", {}, 403, "not-declared"],
    ["a declared target is unsupported-feature", "c:v", {}, 501, "unsupported-feature"],
    [
      "a declared target under compose=deny is forbidden",
      "c:v",
      { grants: { compose: "deny" } },
      403,
      "forbidden",
    ],
    [
      "an undeclared target under compose=deny is forbidden, before the edge is read",
      "zz:v",
      { grants: { compose: "deny" } },
      403,
      "forbidden",
    ],
  ];
  for (const [name, target, declarations, status, code] of rows) {
    it(
      name + ": thrown on the call itself, answered " + status + ", and no child runs",
      async () => {
        const { res, seen } = await attempt(target, declarations);
        assert.equal(seen.thrown?.code, code, "the import threw synchronously");
        assert.equal(seen.returned, "not called", "it did not return a promise");
        await assertProblem(res, status, code);
      },
    );
  }
});

describe("invoking a component without a driver (ADR 0015 section 4 step 1)", () => {
  it("a component record on a core whose runner has no wasmVerbs is 501 unsupported-feature", async () => {
    const r = wasmRig({ wasm: null });
    await putWasmRaw(r, ROUTE);
    await assertProblem(await send(r), 501, "unsupported-feature");
    assert.equal(r.stub.calls.length, 0, "the component's bytes never reached the script runner");
  });

  it("so is one on a core with a driver but no ArtifactStore, and core.invoke answers the same", async () => {
    const r = wasmRig({ artifacts: null });
    await putWasmRaw(r, ROUTE);
    await assertProblem(await send(r), 501, "unsupported-feature");
    const out = await r.core.invoke(ROUTE, enc("hi"), { principal: who("alice") });
    assert.deepEqual(
      { ok: out.ok, status: !out.ok && out.status, code: !out.ok && out.code },
      { ok: false, status: 501, code: "unsupported-feature" },
    );
    assert.equal(r.wasm.invokes.length, 0);
    assert.equal(r.stub.calls.length, 0);
  });

  // An HTTP component runs in an HTTP frame (more in wasmHttp.test.ts).
  it("a component HTTP verb written to the store runs on the driver in an HTTP frame, never the script runner", async () => {
    const r = wasmRig();
    await putWasmRaw(r, ROUTE, {
      imports: ["rest-act:plugin/request", "rest-act:plugin/response"],
      httpVerb: { requestHeaders: [], produces: ["text/plain"], redirects: "none" },
    });
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1);
    assert.equal(r.wasm.invokes[0]?.opts.http, true);
    assert.equal(r.stub.calls.length, 0);
  });
});

// The real in-process runner and the real pool, one probe deploy each: echo through HTTP and through core.invoke.
describe("invoking a component on the real drivers", { timeout: 60_000 }, () => {
  let pool: Awaited<ReturnType<typeof makePool>>;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());
  const echo = (s: string) => Uint8Array.from([0, ...enc(s)]);

  for (const kind of ["pool", "in-process"] as const) {
    it(`echoes through HTTP and through core.invoke on the ${kind}`, async () => {
      const r = plainRig({ runner: (kind === "pool" ? pool : await makeRunner()) as never });
      await deployed(r, ROUTE, "", fixture("probe"));
      const res = await send(r, echo("hello"));
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "hello");
      const out = await r.core.invoke(ROUTE, echo("again"), { principal: who("alice") });
      assert.ok(out.ok, JSON.stringify(out));
      assert.equal(dec(out.output), "again");
      assert.equal(out.contentType, "application/octet-stream");
    });
  }
});

// The real drivers decide each object read by the caller's policy and honor object=deny.
describe("a component's objects import on the real drivers", { timeout: 60_000 }, () => {
  let pool: Awaited<ReturnType<typeof makePool>>;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  for (const kind of ["pool", "in-process"] as const) {
    it(`on the ${kind}: the owner reads, another caller is refused, object=deny refuses`, async () => {
      const r = plainRig({ runner: (kind === "pool" ? pool : await makeRunner()) as never });
      await seed(r.inner, "/a/b", {
        owner: "alice",
        policy: { read: ["owner"] },
        members: { s: "secret" },
      });
      await deployed(r, "a/b:v", "exec=public", fixture("objects"));
      await deployed(r, "a/b:d", "object=deny", fixture("objects"));
      const body = async (route: string, as: string) => {
        const res = await send(r, "s", route, as);
        assert.equal(res.status, 200, await res.clone().text());
        return res.text();
      };
      assert.equal(await body("a/b:v", "alice"), "secret");
      assert.equal(await body("a/b:v", "bob"), "", "the policy refused bob's read inside the verb");
      assert.equal(await body("a/b:d", "alice"), "", "object=deny refuses even the owner");
    });
  }
});

// Composition on the pool: a script calls a component and a component calls a script, under one tree deadline.
describe("composing a component on the real pool", { timeout: 60_000 }, () => {
  let pool: Awaited<ReturnType<typeof makePool>>;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());
  const edge = (...r: string[]) => `calls=${encodeURIComponent(r.join(","))}`;

  it("a script calling a component gets its output", async () => {
    const r = plainRig({ runner: pool as never });
    await deployed(r, "w:v", "", fixture("probe"), "function");
    await put(r, "p:v", {
      src: "function invoke(input) { return compose('w:v', '\\u0000hi') }",
      query: edge("w:v"),
    });
    const res = await send(r, "", "p:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "hi");
  });

  it("a component calling a script gets its output", async () => {
    const r = plainRig({ runner: pool as never });
    await put(r, "s:v", { kind: "function", src: "function invoke(input) { return 'up' }" });
    await deployed(r, "w:v", edge("s:v"), fixture("probe"));
    // probe byte 5: the verb length, the verb, then the input it composes with.
    const res = await send(r, Uint8Array.from([5, 3, ...enc("s:v"), ...enc("x")]), "w:v");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "up");
  });

  it("the tree's deadline ends a looping component child: 504 near the parent's wall limit, and the pool serves on", async () => {
    const r = plainRig({ runner: pool as never });
    await deployed(r, "w:v", "", fixture("probe"), "function");
    await put(r, "p:v", {
      src: "function invoke(input) { return compose('w:v', '\\u0001') }",
      query: `${edge("w:v")}&wall_ms=1000`,
    });
    const t0 = performance.now();
    await assertProblem(await send(r, "", "p:v"), 504, "timeout");
    assert.ok(performance.now() - t0 < 8_000, "ended in seconds, not left looping");
    // w:v is a function, which is GET-only, so liveness goes through an action.
    await deployed(r, "a:v", "", fixture("probe"));
    const after = await send(r, Uint8Array.from([0, ...enc("ok")]), "a:v");
    assert.equal(await after.text(), "ok", "the host is responsive afterwards");
  });
});

// A composed child's recompile counts against the tree: the child's frame gets what is left after it.
describe("composing a component: the recompile counts against the tree's deadline", () => {
  it("a child's run is measured after its slow recompile", async () => {
    const s = steerStore();
    const w = fakeWasm();
    const imps = ["rest-act:plugin/compose@0.1.0", "rest-act:plugin/types@0.1.0"];
    w.next = () => envelope({ imports: imps });
    const r = Object.assign(wasmRig({ wasm: w, composes: true, artifacts: s.wrap }), { store: s });
    await deployed(r, "c:v");
    await deployed(r, "p:v", "calls=c%3Av");
    s.mode = "miss";
    w.next = async () => {
      await new Promise((f) => setTimeout(f, 600));
      return envelope({ imports: imps });
    };
    const seen: number[] = [];
    let n = 0;
    w.run = async (_i, o) => {
      seen.push(o.deadlineMs);
      if (n++ === 0) {
        try {
          await o.imports?.compose?.invoke?.("c:v", new Uint8Array(), { remainingMs: 1000 });
        } catch (e) {
          const x = e as { code: string; message: string };
          return runErr(x.code, x.message);
        }
      }
      return { ok: true, value: new Uint8Array() };
    };
    await send(r, "x", "p:v");
    assert.equal(seen.length, 2, "the parent and the child both ran");
    assert.ok(
      (seen[1] ?? 0) <= 450,
      `child deadline ${seen[1]} ms: 1000 left minus a 600 ms recompile`,
    );
  });
});

// ADR 0045: a component trap is the runtime's failure; a component's own `script-error` is its own text.
describe("invoking a component: failure detail", () => {
  const TRAP = "UnreachableCodeReached SECRET-7f3a";
  it("a trap gives the owner the message with no position, and another caller nothing of it", async () => {
    const r = await ready({}, "exec=public");
    r.wasm.run = () => runErr("trap", TRAP, true);
    const mine = await assertProblem(await send(r), 500, "trap");
    assert.equal(mine.detail, "the verb's code faulted while it ran");
    assert.deepEqual(mine.restact_failure, { message: TRAP });
    const theirs = await assertProblem(await send(r, "hi", ROUTE, "bob"), 500, "trap");
    assert.equal(theirs.detail, "the verb's code faulted while it ran");
    assert.equal(theirs.restact_failure, undefined);
    assert.doesNotMatch(JSON.stringify(theirs), /SECRET|Unreachable/);
    assert.equal(r.wasm.invokes.length, 2, "the component ran both times");
  });

  it("a script-error the component returns itself stays in detail, for every caller", async () => {
    const r = await ready({}, "exec=public");
    r.wasm.run = () => runErr("script-error", "the component's own words", false);
    for (const who of ["alice", "bob"]) {
      const body = await assertProblem(await send(r, "hi", ROUTE, who), 422, "script-error");
      assert.equal(body.detail, "the component's own words", who);
      assert.equal(body.restact_failure, undefined, who);
    }
  });
});
