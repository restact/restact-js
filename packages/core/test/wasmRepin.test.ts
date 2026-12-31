// A record that does not list the driver's pin gains an entry for it on the first call, and keeps the other pins' entries
// (#27, #242, ADR 0015). The fake driver's pin is the one a test moves; the record lists the pin it was deployed under.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore, type VerbStore } from "../src/index.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { deploy, putPolicy, ROUTE, stored, VERB } from "./deploy.helpers.ts";
import { assertProblem, BASE, fakeProvider, stubRunner } from "./helpers.ts";
import {
  artifactKey,
  COMPONENT,
  ENV_SHA,
  ENV_SHA2,
  envelope,
  fakeWasm,
  PIN,
  putWasmRaw,
  refuse,
  runErr,
  spyPuts,
  steerStore,
  wasmRig,
} from "./wasm.helpers.ts";

const NEW = "pin-fake-2";
const bytes = (...n: number[]) => new Uint8Array(n);
const send = (r: Rig, route = ROUTE, as = "alice") =>
  r.call("POST", `/${route}`, { as, body: "hi" });

const deployOne = async (r: Rig, route: string, query = "") => {
  const res = await deploy(r, route, {
    as: "alice",
    ct: "application/wasm",
    src: COMPONENT,
    query,
  });
  assert.equal(res.status, 201, await res.clone().text());
};
// A deployed component, then the driver moves to NEW: the record does not list NEW and its key is empty.
async function stale(lose = false) {
  const sp = spyPuts();
  const store = steerStore();
  const r = Object.assign(wasmRig({ artifacts: store.wrap, verbs: sp.wrap }), { sp, store });
  await deployOne(r, ROUTE);
  r.wasm.pin = NEW;
  r.wasm.compiles.length = 0;
  sp.puts.length = 0;
  sp.results.length = 0;
  store.puts.length = 0;
  store.gets.length = 0;
  sp.lose = lose;
  return r;
}

describe("an unlisted pin (ADR 0015, #242)", () => {
  it("builds without reading the store, adds its entry through put at the resolved version, keeps the rest, then settles", async () => {
    const r = await stale();
    r.store.mode = "plant"; // a stale record must not read the store: a planted artifact would show
    const [before] = await stored(r);
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2, artifact: bytes(8, 8, 8) });
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.store.gets, [], "no artifact read for a stale record");
    assert.deepEqual(
      r.wasm.invokes[0]?.artifact,
      bytes(8, 8, 8),
      "the envelope's artifact, not a planted one",
    );
    assert.deepEqual(
      r.wasm.compiles,
      [{ component: COMPONENT, recompile: true }],
      "given only recompile: the shared build runs under the driver's own limit",
    );
    assert.equal(r.sp.puts.length, 1, "one record write");
    assert.equal(r.store.gets.length, 0, "the unlisted pin never read the store");
    assert.equal(
      r.sp.puts[0]?.ifVersion,
      before?.version,
      "conditional on the version it resolved",
    );
    const [after] = await stored(r);
    assert.deepEqual(
      after?.artifactHashes,
      [
        { pin: PIN, sha256: ENV_SHA },
        { pin: NEW, sha256: ENV_SHA2 },
      ],
      "the old entry stays, the new one is last",
    );
    const { artifactHashes: _a, version: _v, ...rest } = after ?? {};
    const { artifactHashes: _a0, version: _v0, ...rest0 } = before ?? {};
    assert.deepEqual(rest, rest0, "owner, policy, code and declarations stay");
    assert.deepEqual(r.store.puts, [{ key: artifactKey(COMPONENT, NEW), bytes: bytes(8, 8, 8) }]);
    assert.equal(
      r.wasm.invokes[0]?.opts.expectedSha256,
      ENV_SHA2,
      "the envelope's hash, not the old one",
    );
    // The next call compiles nothing and writes nothing.
    assert.equal((await send(r)).status, 200);
    assert.equal(r.wasm.compiles.length, 1);
    assert.equal(r.sp.puts.length, 1);
    assert.equal(r.store.puts.length, 1);
  });

  it("two concurrent first calls share one build, both answer 200, and the pin is listed once", async () => {
    const r = await stale();
    r.wasm.next = async () => {
      await new Promise((f) => setTimeout(f, 30)); // both are past their read before the build ends
      return envelope({ artifactSha256: ENV_SHA2 });
    };
    const [a, b] = await Promise.all([send(r), send(r)]);
    assert.equal(a.status, 200, await a.clone().text());
    assert.equal(b.status, 200, await b.clone().text());
    assert.equal(r.wasm.compiles.length, 1, "one compile for both");
    assert.ok(r.sp.puts.length <= 2, "a loser of the write is not retried");
    assert.equal(r.sp.results.filter((x) => x !== false).length, 1, "exactly one write lands");
    const hashes = (await stored(r))[0]?.artifactHashes;
    assert.deepEqual(hashes?.filter((h) => h.pin === NEW).length, 1);
  });

  it("a lost write still runs, with the envelope's hash in the frame", async () => {
    const r = await stale(true);
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2 });
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.sp.puts.length, 1, "the write was tried");
    assert.equal(r.wasm.invokes[0]?.opts.expectedSha256, ENV_SHA2);
  });

  it("a read-only VerbStore is 500 internal naming the other runner, and nothing runs", async () => {
    const r = wasmRig({ verbs: spyPuts(true).wrap });
    await putWasmRaw(r, ROUTE, {}, { artifactHashes: [{ pin: "pin-old", sha256: ENV_SHA }] });
    const body = await assertProblem(await send(r), 500, "internal");
    assert.match(String(body.detail), /compiled for another runner/);
    assert.equal(r.wasm.invokes.length, 0);
    assert.equal(r.wasm.compiles.length, 0);
  });

  it("a store with put but no atomic conditional writes is read-only: 500, no compile, no put", async () => {
    const sp = spyPuts();
    const r = wasmRig({ verbs: (i) => ({ ...sp.wrap(i), atomicConditional: false }) });
    await putWasmRaw(r, ROUTE, {}, { artifactHashes: [{ pin: "pin-old", sha256: ENV_SHA }] });
    const body = await assertProblem(await send(r), 500, "internal");
    assert.match(String(body.detail), /compiled for another runner/);
    assert.equal(r.wasm.compiles.length, 0);
    assert.equal(sp.puts.length, 0);
    assert.equal(r.wasm.invokes.length, 0);
  });

  it("a throwing put is ignored: 200 with the envelope's hash, the record unchanged", async () => {
    const r = await stale();
    const [before] = await stored(r);
    r.sp.throws = true;
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2 });
    const res = await send(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.sp.puts.length, 1);
    assert.equal(r.wasm.invokes[0]?.opts.expectedSha256, ENV_SHA2);
    assert.deepEqual((await stored(r))[0], before);
  });

  it("lists the pin on a call by another caller: the owner stays, and a caller refused by policy compiles and writes nothing", async () => {
    const r = await stale();
    assert.equal((await putPolicy(r, VERB, { execute: ["sub:bob"] })).status, 200);
    r.sp.puts.length = 0;
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2 });
    assert.equal((await send(r, ROUTE, "bob")).status, 200);
    const [after] = await stored(r);
    assert.equal(after?.owner, "alice");
    assert.ok(after?.artifactHashes?.some((h) => h.pin === NEW));
    const r2 = await stale();
    await putPolicy(r2, VERB, { execute: ["owner"] });
    r2.sp.puts.length = 0;
    const res = await send(r2, ROUTE, "bob");
    assert.equal(res.status, 403, await res.clone().text());
    assert.equal(r2.wasm.compiles.length, 0);
    assert.equal(r2.sp.puts.length, 0);
  });

  for (const code of ["disallowed-import", "trap"]) {
    it(`a ${code} from the build is 500 internal and the record is not written`, async () => {
      const r = await stale();
      r.wasm.next = () => refuse(code);
      await assertProblem(await send(r), 500, "internal");
      assert.equal(r.wasm.compiles.length, 1, "the recompile was tried");
      assert.equal(r.sp.puts.length, 0);
      assert.equal(r.store.puts.length, 0, "no artifact is stored");
      assert.equal(r.wasm.invokes.length, 0);
    });
  }

  it("the artifact is read under the new key after the rewrite, and hits", async () => {
    const r = await stale();
    r.wasm.next = () => envelope({ artifactSha256: ENV_SHA2, artifact: bytes(5, 5, 5) });
    assert.equal((await send(r)).status, 200);
    r.store.gets.length = 0;
    assert.equal((await send(r)).status, 200);
    assert.deepEqual(r.store.gets, [artifactKey(COMPONENT, NEW)]);
    assert.deepEqual(r.wasm.invokes[1]?.artifact, bytes(5, 5, 5));
    assert.equal(r.wasm.compiles.length, 1, "no second compile");
  });
});

describe("an unlisted pin: a composed child (ADR 0015)", () => {
  it("a child's build time counts against the tree: its run gets what is left", async () => {
    const sp = spyPuts();
    const w = fakeWasm();
    const imps = ["rest-act:plugin/compose@0.1.0", "rest-act:plugin/types@0.1.0"];
    w.next = () => envelope({ imports: imps });
    const r = Object.assign(wasmRig({ wasm: w, composes: true, verbs: sp.wrap }), { sp });
    await deployOne(r, "c:v");
    await deployOne(r, "p:v", "calls=c%3Av");
    // Only the child lacks the driver's pin; the parent lists it and hits.
    const child = (await stored(r)).find((x) => x?.pattern === "c");
    if (!child) throw new Error("no child");
    const { version, ...bare } = child;
    assert.equal(
      typeof (await r.innerVerbs.put?.(
        { ...bare, artifactHashes: [{ pin: "pin-old", sha256: ENV_SHA }] },
        version,
      )),
      "string",
    );
    sp.puts.length = 0;
    w.compiles.length = 0;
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
    await send(r, "p:v");
    assert.equal(w.compiles.length, 1, "the child built, the parent did not");
    assert.deepEqual(
      Object.keys(w.compiles[0] ?? {}).sort(),
      ["component", "recompile"],
      "the shared build is given only recompile",
    );
    assert.equal(sp.puts.length, 1, "and was rewritten");
    assert.equal(seen.length, 2, "the parent and the child both ran");
    assert.ok(
      (seen[1] ?? 0) <= 450,
      `child deadline ${seen[1]} ms: 1000 left minus a 600 ms build`,
    );
  });
});

describe("the build's options (ADR 0015, #242)", () => {
  it("a composed child's build is given only recompile, as a root's is", async () => {
    const sp = spyPuts();
    const w = fakeWasm();
    const imps = ["rest-act:plugin/compose@0.1.0", "rest-act:plugin/types@0.1.0"];
    w.next = () => envelope({ imports: imps });
    const r = Object.assign(wasmRig({ wasm: w, composes: true, verbs: sp.wrap }), { sp });
    await deployOne(r, "c:v");
    await deployOne(r, "p:v", "calls=c%3Av");
    const child = (await stored(r)).find((x) => x?.pattern === "c");
    if (!child) throw new Error("no child");
    const { version, ...bare } = child;
    await r.innerVerbs.put?.(
      { ...bare, artifactHashes: [{ pin: "pin-old", sha256: ENV_SHA }] },
      version,
    );
    w.compiles.length = 0;
    let n = 0;
    w.run = async (_i, o) => {
      if (n++ === 0)
        await o.imports?.compose?.invoke?.("c:v", new Uint8Array(), { remainingMs: 300 });
      return { ok: true, value: new Uint8Array() };
    };
    await send(r, "p:v");
    assert.equal(w.compiles.length, 1);
    assert.deepEqual(
      Object.keys(w.compiles[0] ?? {}).sort(),
      ["component", "recompile"],
      "a child with 300 ms left starts a build given only recompile",
    );
  });
});

describe("a class-based VerbStore (methods keep their receiver)", () => {
  class ClassStore {
    atomicConditional = true;
    puts = 0;
    inner: VerbStore;
    readonly anchors: VerbStore["anchors"];
    readonly putBound: VerbStore["putBound"];
    readonly anchored: VerbStore["anchored"];
    constructor(inner: VerbStore) {
      this.inner = inner;
      this.anchors = inner.anchors;
      this.putBound = inner.putBound?.bind(inner);
      this.anchored = inner.anchored?.bind(inner);
    }
    list(v?: string) {
      return this.inner.list(v);
    }
    candidates(p: string, n?: string) {
      return this.inner.candidates(p, n);
    }
    get(p: string, n: string) {
      return this.inner.get(p, n);
    }
    // the strict-binding members (ADR 0027), so the class store passes createCore's pair check
    put(rec: Parameters<NonNullable<VerbStore["put"]>>[0], ifV: string | null) {
      this.puts++;
      return (this.inner.put as NonNullable<VerbStore["put"]>)(rec, ifV);
    }
    delete(p: string, n: string, ifV: string) {
      return (this.inner.delete as NonNullable<VerbStore["delete"]>)(p, n, ifV);
    }
  }
  it("the record is written once and the next call compiles nothing", async () => {
    const m = memoryStore();
    const store = new ClassStore(m.verbs);
    const w = fakeWasm(() => envelope({ artifactSha256: ENV_SHA2 }));
    const runner = Object.assign(stubRunner(), { preempts: true, wasmVerbs: w });
    const principal = fakeProvider(() => ({
      principal: { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() },
    }));
    const core = createCore({
      basePath: BASE,
      runner,
      objects: m.objects,
      verbs: store as unknown as VerbStore,
      artifacts: m.artifacts,
      principal,
      etagKey: "k".repeat(32),
    });
    await m.verbs.put?.(
      {
        pattern: "a",
        name: "v",
        declarations: { kind: "action", imports: [] },
        owner: "alice",
        lang: "application/wasm",
        code: COMPONENT,
        artifactHashes: [{ pin: "pin-old", sha256: "ab".repeat(32) }],
      },
      null,
    );
    for (let i = 0; i < 2; i++) {
      const t = `${BASE}/act/a:v`;
      const res = await core.fetch(
        new Request(`http://localhost${t}`, { method: "POST", body: "hi" }),
        {},
        t,
      );
      assert.equal(res.status, 200);
    }
    assert.equal(store.puts, 1);
    assert.equal(w.compiles.length, 1);
    assert.deepEqual((await m.verbs.get("a", "v"))?.artifactHashes, [
      { pin: "pin-old", sha256: "ab".repeat(32) },
      { pin: w.pin, sha256: ENV_SHA2 },
    ]);
  });
});

// ADR 0043: a repin writes the record again at the version it read, so it keeps what the record holds about its edges.
describe("a repin keeps callOwners", () => {
  it("the pins recorded at deploy are on the record after the driver's new pin is added", async () => {
    const r = await stale();
    const PINS = { "a/b:v": "carol" };
    const [rec] = await stored(r);
    const planted = await r.innerVerbs.put?.(
      { ...(rec as object), callOwners: PINS } as never,
      rec?.version ?? null,
    );
    assert.equal(typeof planted, "string", "the fixture write wins");
    r.sp.puts.length = 0;
    assert.equal((await send(r)).status, 200);
    assert.equal(r.sp.puts.length, 1, "the repin wrote the record");
    const [after] = await stored(r);
    assert.equal(after?.artifactHashes?.length, 2, "the new pin was added");
    assert.deepEqual((after as { callOwners?: unknown } | undefined)?.callOwners, PINS);
  });
});
