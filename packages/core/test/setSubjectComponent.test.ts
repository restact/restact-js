// ADR 0028 slice 3: a component may import object set-subject and set-subject-at only while object-set-subject is
// advertised (identity configured and the full object grant), and the real drivers run it. Deploy cases use the fake
// driver; the end-to-end cases run the committed subject-writer fixture on the Node pool and in process.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { deploy, putPolicy, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { KEY } from "./identity.helpers.ts";
import {
  deployWasm,
  envelope,
  FUNCTIONS,
  fakeWasm,
  fixture,
  IMPORTS,
  type RunCall,
  WASM,
  wasmRig,
} from "./wasm.helpers.ts";

const ROUTE = "a/b:v";
const OBJ = "rest-act:plugin/object@0.1.0";
const PAIR = { pairwiseKey: KEY };
const DISCLOSE = { discloseRealIdentity: true };
const OPEN = { read: ["public"], write: ["public"] };
const ASKED = [`${OBJ}#set-subject`, `${OBJ}#set-subject-at`];
const TIER =
  "the server offers only the read tier of rest-act:plugin/object; the component also imports";
// A store with no write methods: the read tier of ADR 0025.
const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};
const mk = (identity: unknown, fns: string[], o: Parameters<typeof wasmRig>[0] = {}) =>
  wasmRig({
    ...(identity === undefined ? {} : { identity }),
    ...o,
    wasm: fakeWasm(() => envelope({ imports: IMPORTS, functions: [...FUNCTIONS, ...fns] })),
  });

describe("deploy of a component importing set-subject or set-subject-at", () => {
  for (const [what, id] of [
    ["pairwise", PAIR],
    ["disclosure", DISCLOSE],
  ] as const) {
    for (const fns of [[ASKED[0]], [ASKED[1]], ASKED] as string[][]) {
      it(`${what}: accepted with ${fns.length} of the two, and the record keeps the object import`, async () => {
        const r = mk(id, fns);
        const res = await deployWasm(r, ROUTE);
        assert.equal(res.status, 201, await res.clone().text());
        const rec = (await stored(r))[0];
        assert.ok(
          (rec?.declarations as { imports?: string[] } | undefined)?.imports?.includes(
            "rest-act:plugin/object",
          ),
          JSON.stringify(rec?.declarations),
        );
      });
    }
  }

  // The tokens are separate: accepting set-subject does not accept the invoker.
  it("while accepted, a component that also imports identity.invoker is still 403 naming the method", async () => {
    const IDENT = "rest-act:plugin/identity@0.1.0";
    const r = wasmRig({
      identity: PAIR,
      wasm: fakeWasm(() =>
        envelope({
          imports: [...IMPORTS, IDENT],
          functions: [...FUNCTIONS, ASKED[0] as string, `${IDENT}#invoker`],
        }),
      ),
    });
    const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
    assert.match(String(b.detail), /invoker/);
    assert.equal((await stored(r)).length, 0);
  });

  for (const fn of ["set-subject", "set-subject-at"]) {
    it(`without identity: ${fn} is 403 disallowed-import naming the entry, nothing stored`, async () => {
      const r = mk(undefined, [`${OBJ}#${fn}`]);
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `module imports forbidden method '${OBJ}#${fn}'`);
      assert.equal((await stored(r)).length, 0);
    });

    it(`with identity under the read tier: ${fn} is 403 naming the tier, nothing stored`, async () => {
      const r = mk(PAIR, [`${OBJ}#${fn}`], { objects: readOnly });
      const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
      assert.equal(b.detail, `${TIER} '${fn}'`);
      assert.equal((await stored(r)).length, 0);
    });
  }

  it("with identity under the read tier: both are named once, in WIT order", async () => {
    const r = mk(PAIR, [...ASKED].reverse(), { objects: readOnly });
    const b = await assertProblem(await deployWasm(r, ROUTE), 403, "disallowed-import");
    assert.equal(b.detail, `${TIER} 'set-subject', 'set-subject-at'`);
  });
});

describe("a component run with set-subject accepted", () => {
  it("the driver is handed object.setSubject and object.setSubjectAt", async () => {
    const wasm = fakeWasm(() =>
      envelope({ imports: IMPORTS, functions: [...FUNCTIONS, ...ASKED] }),
    );
    wasm.run = (_i, o: RunCall) => {
      const obj = o.imports?.object as Record<string, unknown> | undefined;
      const seen = [typeof obj?.setSubject, typeof obj?.setSubjectAt];
      return { ok: true, value: new TextEncoder().encode(seen.join(",")) };
    };
    const r = wasmRig({ identity: PAIR, wasm });
    assert.equal((await deployWasm(r, ROUTE)).status, 201);
    assert.ok((await putPolicy(r, `/${ROUTE}`, { execute: ["public"] })).status < 300);
    const res = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), "function,function");
    assert.ok(r.wasm.invokes.length > 0, "the driver ran");
  });
});

type Closable = { close(): Promise<void> };
type Runner = NonNullable<Parameters<typeof rig>[0]>["runner"] & Closable;
type Rig = ReturnType<typeof rig>;
const enc = (mode: number, name: string) =>
  Uint8Array.from([mode, ...new TextEncoder().encode(name)]);
const members = async (r: Rig, p = "/a/b") =>
  (await r.inner.getObject(p))?.members as Record<string, unknown> | undefined;

async function world(runner: Runner, identity: unknown, o: Parameters<typeof rig>[0] = {}) {
  const r = rig({
    runner,
    httpVerbs: {},
    objectBinding: "implicit",
    noAnchors: true,
    ...(identity === undefined ? {} : { identity }),
    ...o,
  });
  await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
  await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
  return r;
}
const deployWriter = (r: Rig) =>
  deploy(r, ROUTE, { as: "alice", ct: WASM, src: fixture("subject-writer") });
async function ready(r: Rig) {
  const res = await deployWriter(r);
  assert.equal(res.status, 201, `deploy: ${await res.clone().text()}`);
  const p = await putPolicy(r, `/${ROUTE}`, { execute: ["public"] });
  assert.ok(p.status < 300, `policy: ${p.status}`);
  return r;
}
const call = (r: Rig, mode: number, as?: string) =>
  r.call("POST", `/${ROUTE}`, { ...(as === undefined ? {} : { as }), body: enc(mode, "for") });

describe("a component that writes the caller's subject, on the real drivers", {
  timeout: 120_000,
}, () => {
  let pool: Runner;
  let inProcess: Runner;
  before(async () => {
    pool = (await makePool()) as never;
    inProcess = (await makeRunner()) as never;
  });
  after(async () => {
    await pool.close();
    await inProcess.close();
  });

  for (const kind of ["pool", "in-process"] as const) {
    const runner = () => (kind === "pool" ? pool : inProcess);

    it(`on the ${kind}: the owner's call stores their real sub, by set-subject and by set-subject-at`, async () => {
      const r = await ready(await world(runner(), PAIR));
      const a = await call(r, 0, "alice");
      assert.equal(a.status, 200, await a.clone().text());
      assert.equal(await a.text(), "ok");
      assert.equal((await members(r))?.for, "alice");
      const b = await call(r, 1, "alice");
      assert.equal(b.status, 200, await b.clone().text());
      assert.equal((await members(r, "/x/y"))?.for, "alice");
    });

    // Consent (section 8 step 3): nothing but the owner's own call may write the real sub under pairwise.
    for (const mode of [0, 1]) {
      it(`on the ${kind}: another caller of the owner's component is refused (mode ${mode}) and nothing is written`, async () => {
        const r = await ready(await world(runner(), PAIR));
        const res = await call(r, mode, "bob");
        assert.ok(res.status >= 400, `status ${res.status}: ${await res.clone().text()}`);
        assert.ok(!("for" in ((await members(r)) ?? {})));
        assert.ok(!("for" in ((await members(r, "/x/y")) ?? {})));
      });
    }

    it(`on the ${kind}: an anonymous caller writes nothing`, async () => {
      const r = await ready(await world(runner(), PAIR));
      const res = await call(r, 0);
      assert.ok(res.status >= 400, `status ${res.status}: ${await res.clone().text()}`);
      assert.deepEqual(await members(r), {});
    });

    it(`on the ${kind}: disclosure needs no consent, and another caller's real sub is stored`, async () => {
      const r = await ready(await world(runner(), DISCLOSE));
      const res = await call(r, 0, "bob");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await members(r))?.for, "bob");
    });

    it(`on the ${kind}: the read tier refuses the component at deploy`, async () => {
      const r = await world(runner(), PAIR, { objects: readOnly });
      const b = await assertProblem(await deployWriter(r), 403, "disallowed-import");
      assert.match(String(b.detail), /read tier/);
      assert.match(String(b.detail), /'set-subject'/);
    });

    it(`on the ${kind}: without identity the component is refused at deploy`, async () => {
      const r = await world(runner(), undefined);
      const b = await assertProblem(await deployWriter(r), 403, "disallowed-import");
      assert.match(String(b.detail), /set-subject/);
    });

    // The stored import list outlives the option: the call reaches the runner's stand-in and nothing is stored.
    it(`on the ${kind}: stored with identity and run after it is removed, the call is a 501 and nothing is written`, async () => {
      const r1 = await ready(await world(runner(), PAIR));
      const r2 = rig({
        runner: runner(),
        httpVerbs: {},
        objectBinding: "implicit",
        noAnchors: true,
        objects: () => r1.inner,
        verbs: () => r1.innerVerbs,
        artifacts: () => r1.innerArtifacts,
      });
      const res = await call(r2, 0, "alice");
      await assertProblem(res, 501, "unsupported-feature");
      assert.deepEqual(await members(r1), {});
    });
  }
});
