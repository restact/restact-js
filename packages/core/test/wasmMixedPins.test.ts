// Replicas on different runner pins sharing one verb store and one artifact store (#242, ADR 0015). Each core has its
// own fake driver with its own pin, envelope hash and artifact bytes, so a run that used another pin's artifact or hash
// shows in the recorded invoke.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { artifactOf, type WasmCtx } from "../src/artifact.ts";
import { createExecutors } from "../src/executors.ts";
import type { VerbRecord } from "../src/index.ts";
import { NO_DEADLINE, until as reaches } from "./deadline.helpers.ts";
import { deploy, ROUTE, VERB } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import {
  artifactKey,
  COMPONENT,
  COMPONENT2,
  envelope,
  fakeWasm,
  gate,
  hashOf,
  type MixedCore,
  mixedRig,
  putWasm,
  putWasmRaw,
  refuse,
  runErr,
  settle,
  until,
  WASM,
  wasmRig,
} from "./wasm.helpers.ts";

const A = "pin-a";
const B = "pin-b";
const [PATTERN, NAME] = ["animals/dogs/fido", "noise"];
const art = (n: number) => new Uint8Array([n, n, n]);
const send = (r: MixedCore, route = ROUTE) =>
  r.call("POST", `/${route}`, { as: "alice", body: "hi" });
const ok = async (res: Response) => assert.equal(res.status, 200, await res.clone().text());

async function deployed(r: MixedCore, route = ROUTE, src = COMPONENT) {
  const res = await deploy(r, route, { as: "alice", ct: WASM, src });
  assert.equal(res.status, 201, await res.clone().text());
}
// Pin A deploys, then the counters are cleared so a test counts only what comes after.
async function pair() {
  const x = mixedRig();
  const a = x.core(A, 1);
  const b = x.core(B, 2);
  await deployed(a);
  a.wasm.compiles.length = 0;
  x.sp.puts.length = 0;
  x.sp.results.length = 0;
  x.store.puts.length = 0;
  x.store.gets.length = 0;
  const hashes = async () => (await x.record(PATTERN, NAME))?.artifactHashes;
  const version = async () => (await x.record(PATTERN, NAME))?.version;
  return { ...x, a, b, hashes, version };
}
// Lets work queued by callers already awaiting run, without a timer (a test may have mocked them).
async function flush(n = 20) {
  for (let i = 0; i < n; i++) await new Promise((f) => setImmediate(f));
}
const listing = [
  { pin: A, sha256: hashOf(1) },
  { pin: B, sha256: hashOf(2) },
];

describe("two replicas on different pins, one store", () => {
  it("alternating A, B, A, B: B compiles once and writes the record once, then nothing more, from each pin's own artifact", async () => {
    const x = await pair();
    const seen: number[] = [];
    for (const c of [x.a, x.b, x.a, x.b]) {
      await ok(await send(c));
      seen.push(x.sp.puts.length);
    }
    assert.deepEqual(x.b.wasm.compiles, [{ component: COMPONENT, recompile: true }]);
    assert.equal(x.a.wasm.compiles.length, 0, "A compiled nothing after its deploy");
    assert.deepEqual(seen, [0, 1, 1, 1], "one record write, by B's first call");
    assert.deepEqual(await x.hashes(), listing, "oldest first");
    assert.deepEqual(
      x.a.wasm.invokes.map((i) => [i.opts.expectedSha256, [...i.artifact]]),
      [
        [hashOf(1), [1, 1, 1]],
        [hashOf(1), [1, 1, 1]],
      ],
    );
    assert.deepEqual(
      x.b.wasm.invokes.map((i) => [i.opts.expectedSha256, [...i.artifact]]),
      [
        [hashOf(2), [2, 2, 2]],
        [hashOf(2), [2, 2, 2]],
      ],
    );
    assert.deepEqual(
      x.store.puts.map((p) => p.key),
      [artifactKey(COMPONENT, B)],
    );
    assert.deepEqual(x.store.gets, [
      artifactKey(COMPONENT, A),
      artifactKey(COMPONENT, A),
      artifactKey(COMPONENT, B),
    ]);
  });

  it("the record version is stable once both pins are listed", async () => {
    const x = await pair();
    await ok(await send(x.b));
    const v = await x.version();
    for (const c of [x.a, x.b, x.a, x.b]) await ok(await send(c));
    assert.equal(await x.version(), v);
    assert.equal(x.sp.puts.length, 1);
  });

  it("a deploy by one pin replaces the whole list, and the other pin lists itself again on its next call", async () => {
    const x = await pair();
    await ok(await send(x.b));
    const res = await putWasm(x.b, VERB, { src: COMPONENT2 });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await x.hashes(), [{ pin: B, sha256: hashOf(2) }]);
    await ok(await send(x.a));
    assert.deepEqual(await x.hashes(), [
      { pin: B, sha256: hashOf(2) },
      { pin: A, sha256: hashOf(1) },
    ]);
  });

  it("a fifth pin drops the oldest and keeps the order", async () => {
    const x = mixedRig();
    const c = x.core("pin-1", 1);
    await deployed(c);
    const hashes = async () => (await x.record(PATTERN, NAME))?.artifactHashes;
    for (let n = 2; n <= 5; n++) {
      c.wasm.pin = `pin-${n}`;
      c.wasm.next = () => envelope({ artifactSha256: hashOf(n), artifact: art(n) });
      await ok(await send(c));
      if (n === 4)
        assert.deepEqual(
          (await hashes())?.map((h) => h.pin),
          ["pin-1", "pin-2", "pin-3", "pin-4"],
        );
    }
    assert.deepEqual(
      await hashes(),
      [2, 3, 4, 5].map((n) => ({ pin: `pin-${n}`, sha256: hashOf(n) })),
    );
  });
});

describe("what a pin may trust (H2, H3)", () => {
  it("an artifact planted under an unlisted pin's key never runs and is never read", async () => {
    const x = await pair();
    await x.m.artifacts.put(artifactKey(COMPONENT, B), new Uint8Array([9, 9, 9]));
    await ok(await send(x.b));
    assert.deepEqual([...(x.b.wasm.invokes[0]?.artifact ?? [])], [2, 2, 2], "the built artifact");
    assert.equal(
      x.store.gets.includes(artifactKey(COMPONENT, B)),
      false,
      "no read of the planted key",
    );
    assert.equal(x.b.wasm.compiles.length, 1);
  });

  it("an artifact planted under a listed pin's key reaches the driver with the listed hash, whose refusal is 500", async () => {
    const x = await pair();
    const planted = new Uint8Array([9, 9, 9]);
    await x.m.artifacts.put(artifactKey(COMPONENT, A), planted);
    // What the real driver answers when the artifact does not hash to the header's expectedSha256.
    x.a.wasm.run = () => runErr("internal", "hash mismatch");
    await assertProblem(await send(x.a), 500, "internal");
    assert.deepEqual(x.a.wasm.invokes[0]?.artifact, planted);
    assert.equal(x.a.wasm.invokes[0]?.opts.expectedSha256, hashOf(1), "the listed hash");
    assert.equal(x.a.wasm.compiles.length, 0, "no rebuild on a refusal");
    assert.equal(x.store.puts.length, 0);
  });

  it("a record's entry for another pin is never used to run this pin's artifact", async () => {
    const x = await pair();
    await ok(await send(x.b));
    // B's artifact is under B's key; A must not run it even though the record lists B's hash.
    await x.m.artifacts.put(artifactKey(COMPONENT, A), art(1));
    await ok(await send(x.a));
    assert.equal(x.a.wasm.invokes[0]?.opts.expectedSha256, hashOf(1));
  });
});

describe("a read-only replica", () => {
  it("runs from the artifact when the record lists its pin, with no compile and no write", async () => {
    const x = await pair();
    await ok(await send(x.b)); // a writable replica of B lists B
    const ro = x.core(B, 2, { readOnly: true });
    x.sp.puts.length = 0;
    await ok(await send(ro));
    assert.equal(ro.wasm.compiles.length, 0);
    assert.deepEqual([...(ro.wasm.invokes[0]?.artifact ?? [])], [2, 2, 2]);
    assert.equal(ro.wasm.invokes[0]?.opts.expectedSha256, hashOf(2));
    assert.equal(x.sp.puts.length, 0);
  });

  it("rebuilds on an artifact miss and writes no record", async () => {
    const x = await pair();
    await ok(await send(x.b));
    const ro = x.core(B, 2, { readOnly: true });
    x.store.mode = "miss";
    const v = await x.version();
    x.sp.puts.length = 0;
    await ok(await send(ro));
    assert.equal(ro.wasm.compiles.length, 1);
    assert.equal(x.sp.puts.length, 0);
    assert.equal(await x.version(), v);
  });

  it("an unlisted pin is 500 naming the other runner, and nothing is compiled or fetched", async () => {
    const x = await pair();
    const ro = x.core("pin-c", 3, { readOnly: true });
    const body = await assertProblem(await send(ro), 500, "internal");
    assert.match(
      String(body.detail),
      /compiled for another runner and the verb store is read-only/,
    );
    assert.equal(ro.wasm.compiles.length, 0);
    assert.equal(ro.wasm.invokes.length, 0);
    assert.deepEqual(x.store.gets, []);
  });
});

describe("builds coalesce per core (single flight)", () => {
  const eight = (c: MixedCore, route = ROUTE) => Array.from({ length: 8 }, () => send(c, route));

  it("8 concurrent cold misses of a listed pin compile once, put once, and all answer 200", async () => {
    const x = await pair();
    await ok(await send(x.b));
    x.store.mode = "miss";
    x.store.puts.length = 0;
    x.sp.puts.length = 0;
    x.b.wasm.compiles.length = 0;
    const g = gate();
    x.b.wasm.next = async () => {
      await g.p;
      return envelope({ artifactSha256: hashOf(2), artifact: art(2) });
    };
    const g0 = x.store.gets.length;
    const calls = eight(x.b);
    await until(() => x.store.gets.length === g0 + 8, "every caller's store read");
    g.open();
    for (const res of await Promise.all(calls)) await ok(res);
    assert.equal(x.b.wasm.compiles.length, 1);
    assert.equal(x.store.puts.length, 1);
    assert.equal(x.sp.puts.length, 0, "a listed pin writes no record");
    // The map holds only flights in progress: with the artifact lost again, the next call builds.
    await ok(await send(x.b));
    assert.equal(x.b.wasm.compiles.length, 2);
  });

  it("8 concurrent first calls of an unlisted pin compile once, all answer 200, and the record lists the pin once", async () => {
    const x = await pair();
    const g = gate();
    x.b.wasm.next = async () => {
      await g.p;
      return envelope({ artifactSha256: hashOf(2), artifact: art(2) });
    };
    const calls = eight(x.b);
    await until(() => x.b.wasm.compiles.length === 1, "the first build"); // unlisted callers read no store
    await settle();
    g.open();
    for (const res of await Promise.all(calls)) await ok(res);
    assert.equal(x.b.wasm.compiles.length, 1);
    assert.equal(x.store.puts.length, 1, "the artifact is put once");
    assert.deepEqual(await x.hashes(), listing);
    assert.equal(x.sp.results.filter((r) => r !== false).length, 1, "one write lands");
  });

  it("a build whose hash differs from the listed one is 500 for every waiter, with no put and no record write", async () => {
    const x = await pair();
    await ok(await send(x.b));
    x.store.mode = "miss";
    x.store.puts.length = 0;
    x.sp.puts.length = 0;
    x.b.wasm.compiles.length = 0;
    x.b.wasm.invokes.length = 0;
    const g = gate();
    x.b.wasm.next = async () => {
      await g.p;
      return envelope({ artifactSha256: hashOf(99), artifact: art(99) });
    };
    const g0 = x.store.gets.length;
    const calls = eight(x.b);
    await until(() => x.store.gets.length === g0 + 8, "every caller's store read");
    g.open();
    for (const res of await Promise.all(calls)) await assertProblem(res, 500, "internal");
    assert.equal(x.b.wasm.compiles.length, 1);
    assert.equal(x.store.puts.length, 0, "an artifact of the wrong build is never stored");
    assert.equal(x.sp.puts.length, 0);
    assert.equal(x.b.wasm.invokes.length, 0);
  });

  it("two routes holding one component compile once, and each record lists the pin with the build's hash", async () => {
    const x = mixedRig();
    const a = x.core(A, 1);
    const b = x.core(B, 2);
    await deployed(a, "animals/dogs/fido:noise");
    await deployed(a, "animals/cats/tom:noise");
    b.wasm.compiles.length = 0;
    x.sp.results.length = 0;
    const g = gate();
    b.wasm.next = async () => {
      await g.p;
      return envelope({ artifactSha256: hashOf(2), artifact: art(2) });
    };
    const calls = [send(b, "animals/dogs/fido:noise"), send(b, "animals/cats/tom:noise")];
    await until(() => b.wasm.compiles.length === 1, "the first build"); // unlisted callers read no store
    await settle();
    g.open();
    for (const res of await Promise.all(calls)) await ok(res);
    assert.equal(b.wasm.compiles.length, 1, "one compile for both routes");
    for (const p of ["animals/dogs/fido", "animals/cats/tom"])
      assert.deepEqual((await x.record(p, "noise"))?.artifactHashes, listing);
    assert.equal(x.sp.results.filter((r) => r !== false).length, 2, "one landed write per record");
  });

  // Behaviour 5: the entry leaves the map whatever the outcome, so a failure is never cached.
  const failures = [
    ["a trap", () => refuse("trap"), 500, "internal"],
    ["a disallowed import", () => refuse("disallowed-import"), 500, "internal"],
    ["a timeout", () => refuse("timeout"), 503, "unavailable"],
    ["unavailable", () => refuse("unavailable"), 503, "unavailable"],
    [
      "a throw",
      () => {
        throw new Error("driver crashed");
      },
      500,
      "internal",
    ],
  ] as const;
  for (const [what, outcome, status, code] of failures) {
    it(`a shared build that fails with ${what} fails every waiter, and the next call builds again`, async () => {
      const x = await pair();
      await ok(await send(x.b));
      x.store.mode = "miss";
      x.b.wasm.compiles.length = 0;
      const g = gate();
      x.b.wasm.next = async () => {
        await g.p;
        return outcome();
      };
      const g0 = x.store.gets.length;
      const calls = eight(x.b);
      await until(() => x.store.gets.length === g0 + 8, "every caller's store read");
      g.open();
      for (const res of await Promise.all(calls)) await assertProblem(res, status, code);
      assert.equal(x.b.wasm.compiles.length, 1, "one failing build served all eight");
      x.b.wasm.next = () => envelope({ artifactSha256: hashOf(2), artifact: art(2) });
      await ok(await send(x.b));
      assert.equal(x.b.wasm.compiles.length, 2, "the failure was not cached");
    });
  }
});

describe("deadlines of a shared build (Behaviour 6)", () => {
  const imps = ["rest-act:plugin/compose@0.1.0", "rest-act:plugin/types@0.1.0"];
  // A parent that composes a child whose component has no artifact in the store, so the child's build is cold.
  async function tree() {
    const w = fakeWasm();
    w.next = () => envelope({ imports: imps });
    const r = wasmRig({ wasm: w, composes: true });
    await putWasmRaw(r, "c:v", {}, { code: COMPONENT2 });
    const res = await deploy(r, "p:v", {
      as: "alice",
      ct: WASM,
      src: COMPONENT,
      query: "calls=c%3Av",
    });
    assert.equal(res.status, 201, await res.clone().text());
    w.compiles.length = 0;
    return { r, w };
  }
  // The parent's run composes the child once and keeps what the child's call raised.
  function parentRuns(w: ReturnType<typeof wasmRig>["wasm"], remainingMs: number) {
    const out = { caught: undefined as undefined | { code: string }, ms: 0 };
    let n = 0;
    w.run = async (_i, o) => {
      if (n++ > 0) return { ok: true, value: new Uint8Array() };
      const t = performance.now();
      try {
        await o.imports?.compose?.invoke?.("c:v", new Uint8Array(), { remainingMs });
      } catch (e) {
        out.caught = e as { code: string };
      }
      out.ms = performance.now() - t;
      return { ok: true, value: new Uint8Array() };
    };
    return out;
  }
  const rootCall = (r: ReturnType<typeof wasmRig>, route: string) =>
    r.call("POST", `/${route}`, { as: "alice", body: "hi" });

  it("a never-settling build gives a composed child 503 at its own until, with the compile given only recompile", {
    timeout: 5000,
  }, async () => {
    const { r, w } = await tree();
    w.next = () => new Promise(() => {});
    // The child's budget leaves room for the code hash, which can take hundreds of ms on a loaded machine, so the build
    // starts before the child gives up (#272).
    const out = parentRuns(w, 1000);
    await ok(await rootCall(r, "p:v"));
    assert.equal(w.compiles.length, 1);
    assert.deepEqual(
      Object.keys(w.compiles[0] ?? {}).sort(),
      ["component", "recompile"],
      "the build is given only recompile",
    );
    assert.equal(out.caught?.code, "unavailable");
    assert.ok(out.ms >= 900 && out.ms < 2200, `the child waited ${out.ms} ms for a 1000 ms budget`);
  });

  it("a child that stops waiting leaves the build to a root that joined it: the root answers 200 from one compile", {
    timeout: 5000,
  }, async () => {
    const { r, w } = await tree();
    const g = gate();
    w.next = async () => {
      await g.p;
      return envelope({ imports: imps });
    };
    const out = parentRuns(w, 1000); // room for the code hash before the build starts (#272)
    const parent = rootCall(r, "p:v");
    await until(() => w.compiles.length === 1, "the child's build to start");
    const gets = () => (r.artifacts?.calls ?? []).filter((c) => c === "get").length;
    const g0 = gets();
    const early = rootCall(r, "c:v");
    await ok(await parent);
    assert.equal(out.caught?.code, "unavailable", "the child gave up at its own until");
    // The child's timeout did not drop the flight, so a later call joins it too.
    const late = rootCall(r, "c:v");
    await until(() => gets() >= g0 + 2, "both roots' artifact reads");
    g.open();
    await ok(await early);
    await ok(await late);
    assert.equal(w.compiles.length, 1, "one compile served the child and both roots");
  });

  // t.mock restores the timers when the test ends, a timeout included.
  it("a caller with no until stops waiting after 30 s with 503, drops the flight, and the next call builds again", {
    timeout: 60_000,
  }, async (t) => {
    const { r, w } = await tree();
    w.next = () => new Promise(() => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const first = rootCall(r, "c:v");
      // Real time, not a count of turns: the build starts behind crypto.subtle work on libuv's thread pool. This
      // until polls on setImmediate, so the mocked setTimeout cannot stall it as it would wasm.helpers' until.
      await reaches(() => w.compiles.length >= 1, "the build to start");
      assert.equal(w.compiles.length, 1, "the build started");
      for (let i = 0; i < 20; i++) await new Promise((f) => setImmediate(f)); // the wait timer is set
      let done = false;
      const result = first.then((res) => {
        done = true;
        return res;
      });
      t.mock.timers.tick(29_999);
      await flush();
      assert.equal(done, false, "still waiting one millisecond short of the bound");
      t.mock.timers.tick(1);
      await assertProblem(await result, 503, "unavailable");
    } finally {
      t.mock.timers.reset();
    }
    w.next = () => envelope({ imports: imps });
    await ok(await rootCall(r, "c:v"));
    assert.equal(w.compiles.length, 2, "the stranded flight was removed");
  });
});

describe("artifactOf", () => {
  it("answers 503 for a caller whose until has passed and starts nothing", async () => {
    let compiled = 0;
    let fetched = 0;
    // Only the members artifactOf reads; the cast stands in for a whole core.
    const ctx = {
      verbsWritable: true,
      verbs: {},
      wasm: {
        driver: {
          pin: A,
          compile: async () => {
            compiled++;
            return refuse("trap");
          },
        },
        artifacts: {
          get: async () => {
            fetched++;
            return undefined;
          },
          put: async () => {},
        },
        builds: new Map(),
      },
      executors: createExecutors(),
    } as unknown as WasmCtx;
    const rec = {
      pattern: PATTERN,
      name: NAME,
      declarations: {},
      owner: null,
      lang: WASM,
      code: COMPONENT,
      version: "1",
      artifactHashes: [{ pin: A, sha256: hashOf(1) }],
    } as VerbRecord;
    const out = await artifactOf(ctx, rec, performance.now() - 1, true);
    assert.ok(out instanceof Response);
    await assertProblem(out, 503, "unavailable");
    assert.equal(compiled, 0);
    assert.equal(fetched, 0);
    assert.equal(ctx.wasm.builds.size, 0);
  });
});

const CAT = "animals/cats/tom:noise";
const COW = "animals/cows/bess:noise";
// Rewrites a record's list as a store shared with another host could hold it, a wrong hash included.
async function relist(x: ReturnType<typeof mixedRig>, route: string, artifactHashes: unknown) {
  const i = route.lastIndexOf(":");
  const rec = await x.record(route.slice(0, i), route.slice(i + 1));
  if (!rec) throw new Error("no record");
  const { version, ...rest } = rec;
  assert.ok(await x.m.verbs.put?.({ ...rest, artifactHashes } as VerbRecord, version));
}

describe("one flight, many records: each is held to its own list", () => {
  for (const leader of ["wrong", "right", "unlisted"] as const)
    it(`a record listing another hash for the pin fails alone, with the ${leader} record leading`, async () => {
      const x = mixedRig();
      const a = x.core(A, 1);
      const b = x.core(B, 2);
      for (const route of [ROUTE, CAT, COW]) await deployed(a, route);
      await relist(x, ROUTE, [{ pin: B, sha256: hashOf(99) }]);
      await relist(x, CAT, [{ pin: B, sha256: hashOf(2) }]);
      x.store.puts.length = 0;
      x.sp.puts.length = 0;
      const g = gate();
      b.wasm.next = async () => {
        await g.p;
        return envelope({ artifactSha256: hashOf(2), artifact: art(2) });
      };
      const lead = { wrong: ROUTE, right: CAT, unlisted: COW }[leader];
      const calls = new Map<string, Promise<Response>>();
      const answer = (route: string) =>
        calls.get(route) ?? Promise.reject(new Error(`no call for ${route}`));
      calls.set(lead, send(b, lead));
      await until(() => b.wasm.compiles.length === 1, "the leader's build");
      for (const route of [ROUTE, CAT, COW]) if (route !== lead) calls.set(route, send(b, route));
      // Both listed records read the store; the unlisted one reads nothing, so it gets a short settle.
      await until(() => x.store.gets.length === 2, "the listed callers' store reads");
      await settle();
      g.open();
      await assertProblem(await answer(ROUTE), 500, "internal");
      await ok(await answer(CAT));
      await ok(await answer(COW));
      assert.equal(b.wasm.compiles.length, 1);
      assert.deepEqual(
        b.wasm.invokes.map((i) => i.opts.expectedSha256),
        [hashOf(2), hashOf(2)],
      );
      assert.equal(
        x.store.puts.length,
        leader === "wrong" ? 0 : 1,
        "the artifact is put only when a record that agrees with the build leads",
      );
      assert.deepEqual((await x.record(PATTERN, NAME))?.artifactHashes, [
        { pin: B, sha256: hashOf(99) },
      ]);
      assert.deepEqual((await x.record("animals/cats/tom", NAME))?.artifactHashes, [
        { pin: B, sha256: hashOf(2) },
      ]);
      assert.deepEqual((await x.record("animals/cows/bess", NAME))?.artifactHashes, listing);
      assert.equal(x.sp.puts.length, 1, "only the unlisted record is written");
    });
});

// A ctx with only the members artifactOf reads, the cast standing in for a whole core. The hooks can be reassigned
// mid-test; the artifact store is a map by default.
function fake(pin = B) {
  const s = { compiles: 0, artifactPuts: 0, written: [] as VerbRecord[] };
  const held = new Map<string, Uint8Array>();
  const h = {
    compile: (): unknown => envelope({ artifactSha256: hashOf(2), artifact: art(2) }),
    get: (key: string): unknown => held.get(key),
    put: (key: string, bytes: Uint8Array): unknown => void held.set(key, bytes),
  };
  const ctx = {
    dl: NO_DEADLINE,
    verbsWritable: true,
    verbs: {
      put: async (rec: VerbRecord) => {
        s.written.push(rec);
        return "v2";
      },
    },
    wasm: {
      driver: {
        pin,
        compile: async () => {
          s.compiles++;
          return h.compile();
        },
      },
      artifacts: {
        get: async (k: string) => h.get(k),
        put: async (k: string, b: Uint8Array) => {
          s.artifactPuts++;
          return h.put(k, b);
        },
      },
      builds: new Map(),
    },
    executors: createExecutors(),
  } as unknown as WasmCtx;
  return { s, h, ctx };
}
const recordOf = (artifactHashes?: unknown) =>
  ({
    pattern: PATTERN,
    name: NAME,
    declarations: {},
    owner: null,
    lang: WASM,
    code: COMPONENT,
    version: "1",
    ...(artifactHashes === undefined ? {} : { artifactHashes }),
  }) as VerbRecord;
const listedB = () => recordOf([{ pin: B, sha256: hashOf(2) }]);
const never = () => new Promise<never>(() => {});

describe("artifactOf: the deadline covers the artifact read", () => {
  it("an artifact read that outlasts until starts no build and answers 503", async () => {
    const f = fake();
    f.h.get = () => settle(150);
    const out = await artifactOf(f.ctx, listedB(), performance.now() + 50, true);
    assert.ok(out instanceof Response);
    await assertProblem(out, 503, "unavailable");
    assert.equal(f.s.compiles, 0);
  });

  it("a read counts against the wait: the caller stops at its own until, not read time plus until", {
    timeout: 5000,
  }, async () => {
    const f = fake();
    let readEnd = 0;
    f.h.get = async () => {
      await settle(200);
      readEnd = performance.now();
      return undefined;
    };
    f.h.compile = never;
    const t = performance.now();
    const out = await artifactOf(f.ctx, listedB(), t + 300, true);
    const end = performance.now();
    assert.ok(out instanceof Response);
    assert.equal(out.status, 503);
    assert.ok(readEnd > 0, "the artifact was read");
    // The caller stops at its until, or at the read's end when a slow code hash pushed the read past it; a wait that
    // restarted after the read would end 300 ms after it (#272).
    const bound = Math.max(t + 300, readEnd);
    assert.ok(end - bound < 120, `stopped ${end - bound} ms past max(until, read end)`);
  });
});

describe("artifactOf: the flight's lifecycle", () => {
  it("a build no caller outlasts still puts the artifact and lists the pin, so the next call compiles nothing", async () => {
    const f = fake();
    // The build ends only after the caller has given up, however slow the machine: the caller's deadline is ample for
    // the build to start and the gate, not a timer, keeps it running past that deadline.
    const hold = gate();
    f.h.compile = async () => {
      await hold.p;
      return envelope({ artifactSha256: hashOf(2), artifact: art(2) });
    };
    const out = await artifactOf(
      f.ctx,
      recordOf([{ pin: A, sha256: hashOf(1) }]),
      performance.now() + 1000,
      true,
    );
    assert.ok(out instanceof Response);
    await assertProblem(out, 503, "unavailable");
    assert.equal(f.s.compiles, 1, "the build had started when the caller left");
    hold.open();
    await until(() => f.s.written.length === 1, "the abandoned build's record write");
    assert.equal(f.s.artifactPuts, 1);
    assert.deepEqual(f.s.written[0]?.artifactHashes, [
      { pin: A, sha256: hashOf(1) },
      { pin: B, sha256: hashOf(2) },
    ]);
    const again = await artifactOf(
      f.ctx,
      f.s.written[0] as VerbRecord,
      performance.now() + 30_000,
      true,
    );
    assert.ok(!(again instanceof Response));
    assert.equal(f.s.compiles, 1, "the second call read the artifact");
  });

  it("a flight 30 s old is not joined by a composed caller", async (t) => {
    const f = fake();
    f.h.put = never; // the first flight never ends
    let skew = 0;
    const real = performance.now.bind(performance);
    const fired = t.mock.method(performance, "now", () => real() + skew);
    t.mock.timers.enable({ apis: ["Date"] });
    // Room for the code hash, so the first flight starts before its caller leaves (#272).
    const first = await artifactOf(f.ctx, listedB(), performance.now() + 1000, true);
    assert.ok(first instanceof Response);
    assert.equal(f.s.compiles, 1, "the first flight had started");
    assert.ok(fired.mock.callCount() > 0, "the clock this test moves is the one artifactOf reads");
    skew = 30_000;
    t.mock.timers.tick(30_000);
    f.h.put = () => undefined;
    const second = await artifactOf(f.ctx, listedB(), performance.now() + 1000, true);
    assert.ok(!(second instanceof Response), "a new build served it");
    assert.equal(f.s.compiles, 2);
  });

  it("the end of a replaced flight leaves the newer entry in the map", async () => {
    const g1 = gate();
    const g2 = gate();
    const f = fake();
    let n = 0;
    f.h.get = () => undefined; // the first flight's artifact must not answer the third call
    f.h.compile = async () => {
      await (n++ === 0 ? g1.p : g2.p);
      return envelope({ artifactSha256: hashOf(2), artifact: art(2) });
    };
    const c1 = artifactOf(f.ctx, listedB(), undefined, true);
    await until(() => f.s.compiles === 1, "the first build");
    f.ctx.wasm.builds.clear(); // what a waiter that hit the 30 s bound does
    const c2 = artifactOf(f.ctx, listedB(), undefined, true);
    await until(() => f.s.compiles === 2, "the second build");
    g1.open();
    await c1;
    const c3 = artifactOf(f.ctx, listedB(), undefined, true);
    await flush();
    assert.equal(f.s.compiles, 2, "the third call joined the second flight");
    g2.open();
    await c2;
    await c3;
  });

  it("the leader's answer waits for the artifact put", async () => {
    const g = gate();
    const f = fake();
    f.h.put = () => g.p;
    let done = false;
    const call = artifactOf(f.ctx, recordOf(), undefined, true).then((r) => {
      done = true;
      return r;
    });
    await until(() => f.s.artifactPuts === 1, "the put to start");
    await flush();
    assert.equal(done, false);
    g.open();
    assert.ok(!((await call) instanceof Response));
  });

  it("a put that never settles holds its leader alone: a composed follower runs the built artifact", {
    timeout: 5000,
  }, async () => {
    const f = fake();
    f.h.put = never;
    // Both deadlines leave room for the code hash, so the leader starts the build and the follower joins it (#272).
    const lead = artifactOf(f.ctx, listedB(), performance.now() + 1000, true);
    await until(() => f.s.compiles === 1, "the build");
    const out = await artifactOf(f.ctx, listedB(), performance.now() + 1000, true);
    assert.ok(!(out instanceof Response));
    assert.equal(out.sha, hashOf(2));
    assert.equal(f.s.compiles, 1);
    const led = await lead;
    assert.ok(led instanceof Response, "the leader is still held by its put");
    assert.equal(led.status, 503);
  });

  it("a record write that never settles holds a composed follower no longer than its until", {
    timeout: 5000,
  }, async () => {
    const f = fake();
    let writes = 0;
    (f.ctx.verbs as { put: unknown }).put = () => {
      writes++;
      return new Promise(() => {});
    };
    // Both deadlines leave room for the code hash, so the leader starts the build and the follower joins it (#272).
    const lead = artifactOf(f.ctx, recordOf(), performance.now() + 1000, true);
    await until(() => f.s.compiles === 1, "the build");
    const follow = await artifactOf(f.ctx, recordOf(), performance.now() + 1000, true);
    assert.equal(writes, 2, "the follower joined the flight and began its own record write");
    assert.ok(follow instanceof Response, "the follower stopped at its own until");
    assert.equal(follow.status, 503);
    assert.ok((await lead) instanceof Response);
    assert.equal(f.s.compiles, 1);
  });

  it("the wait's timer is cleared once the build answers", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const before = timers();
    const out = await artifactOf(fake().ctx, recordOf(), undefined, true);
    assert.ok(!(out instanceof Response));
    assert.equal(timers(), before);
  });

  it("a synchronous throw from compile is 500 internal and leaves nothing in the map", async () => {
    const f = fake();
    (f.ctx.wasm.driver as { compile: unknown }).compile = () => {
      throw new Error("sync");
    };
    const out = await artifactOf(f.ctx, recordOf(), undefined, true);
    assert.ok(out instanceof Response);
    await assertProblem(out, 500, "internal");
    assert.equal(f.ctx.wasm.builds.size, 0);
  });
});

describe("builds on one pin stay apart per component", () => {
  it("two components built at once keep their own artifact and hash", async () => {
    const x = mixedRig();
    const a = x.core(A, 1);
    const b = x.core(B, 2);
    await deployed(a, ROUTE, COMPONENT);
    await deployed(a, CAT, COMPONENT2);
    const g = gate();
    b.wasm.next = async (c) => {
      await g.p;
      const n = c[8] === 9 ? 5 : 4;
      return envelope({ artifactSha256: hashOf(n), artifact: art(n) });
    };
    const calls = [send(b, ROUTE), send(b, CAT)];
    await until(() => b.wasm.compiles.length === 2, "both builds");
    g.open();
    for (const res of await Promise.all(calls)) await ok(res);
    assert.deepEqual((await x.record(PATTERN, NAME))?.artifactHashes?.at(-1), {
      pin: B,
      sha256: hashOf(4),
    });
    assert.deepEqual((await x.record("animals/cats/tom", NAME))?.artifactHashes?.at(-1), {
      pin: B,
      sha256: hashOf(5),
    });
    const stored = new Map(x.store.puts.map((p) => [p.key, [...p.bytes]]));
    assert.deepEqual(stored.get(artifactKey(COMPONENT, B)), [4, 4, 4]);
    assert.deepEqual(stored.get(artifactKey(COMPONENT2, B)), [5, 5, 5]);
  });
});

describe("code deployed while a build runs", () => {
  it("is not overwritten by the build's record entry: the new code and only the deploy's hash remain", async () => {
    const x = mixedRig();
    const a = x.core(A, 1);
    const b = x.core(B, 2);
    await deployed(a);
    const g = gate();
    b.wasm.next = async () => {
      await g.p;
      return envelope({ artifactSha256: hashOf(2), artifact: art(2) });
    };
    const call = send(b);
    await until(() => b.wasm.compiles.length === 1, "the build");
    a.wasm.next = () => envelope({ artifactSha256: hashOf(7), artifact: art(7) });
    const put = await putWasm(a, VERB, { src: COMPONENT2 });
    assert.equal(put.status, 200, await put.clone().text());
    g.open();
    await ok(await call);
    const rec = await x.record(PATTERN, NAME);
    assert.deepEqual(rec?.code, COMPONENT2);
    assert.deepEqual(rec?.artifactHashes, [{ pin: A, sha256: hashOf(7) }]);
  });
});
