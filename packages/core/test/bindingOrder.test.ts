// ADR 0027 section 5 and choices 4A and 12: where the binding answer sits among the other refusals of a deploy, and
// what happens when the anchor changes between the decision and the write.
import assert from "node:assert/strict";
import { before, describe, it, mock } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import {
  anchor,
  ENTRIES,
  inherited,
  problem,
  putRaw,
  stored,
  strictRig,
  verbState,
} from "./binding.helpers.ts";
import { calls, composeRig } from "./compose.helpers.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { deploy, putCode } from "./deploy.helpers.ts";
import { stubRunner } from "./helpers.ts";
import { deployWasm, fakeWasm, putWasm, refuse, wasmRig } from "./wasm.helpers.ts";

before(() => {
  mock.method(console, "warn", () => {});
});

const BAD = "export default (";
const validating = () =>
  Object.assign(stubRunner(), {
    preempts: true,
    asyncImports: true,
    validate: (s: string) =>
      Promise.resolve(
        s === BAD
          ? {
              ok: false as const,
              error: { code: "syntax-error", message: "unexpected end", minted: true },
            }
          : { ok: true as const },
      ),
  });

// What bob, who may not deploy under the object, is told in each situation of the anchor: none, his own, another's
// readable one, another's hidden one. A stateless refusal must be the same in all of them.
const SITUATIONS: [string, (r: ReturnType<typeof strictRig>) => Promise<unknown>][] = [
  ["no anchor", async () => {}],
  ["bob's own anchor", (r) => anchor(r, "/pets", "bob")],
  ["alice's readable anchor", (r) => anchor(r, "/pets", "alice", { read: ["public"] })],
  ["alice's hidden anchor", (r) => anchor(r, "/pets", "alice", { read: ["owner"] })],
];

describe("refusals that depend on nothing stored come before the binding answer (choice 4A)", () => {
  const stateless: [
    string,
    () => {
      make: () => ReturnType<typeof strictRig>;
      act: (r: ReturnType<typeof strictRig>) => Promise<Response>;
      status: number;
    },
  ][] = [
    [
      "source that does not parse is 422",
      () => ({
        make: () => strictRig({ runner: validating() }),
        act: (r) => deploy(r, "pets:feed", { as: "bob", src: BAD }),
        status: 422,
      }),
    ],
    [
      "PUT code with source that does not parse is 422",
      () => ({
        make: () => strictRig({ runner: validating() }),
        act: (r) => putCode(r, "/pets:feed", { as: "bob", src: BAD }),
        status: 422,
      }),
    ],
    [
      "a component that does not compile is 400",
      () => ({
        make: () =>
          wasmRig({ noAnchors: true, wasm: fakeWasm(() => refuse("invalid-component")) }) as never,
        act: (r) => deployWasm(r, "pets:feed", { as: "bob" }),
        status: 400,
      }),
    ],
    [
      "PUT code of a component that does not compile is 400",
      () => ({
        make: () =>
          wasmRig({ noAnchors: true, wasm: fakeWasm(() => refuse("invalid-component")) }) as never,
        act: (r) => putWasm(r, "/pets:feed", { as: "bob" }),
        status: 400,
      }),
    ],
    [
      "a component over the cap is 413",
      () => ({
        make: () => wasmRig({ noAnchors: true }) as never,
        act: (r) => deployWasm(r, "pets:feed", { as: "bob", src: new Uint8Array(65) }),
        status: 413,
      }),
    ],
    [
      "PUT code of a component over the cap is 413",
      () => ({
        make: () => wasmRig({ noAnchors: true }) as never,
        act: (r) => putWasm(r, "/pets:feed", { as: "bob", src: new Uint8Array(65) }),
        status: 413,
      }),
    ],
  ];
  for (const [name, build] of stateless) {
    it(`${name}, whether the anchor is absent, bob's, readable or hidden`, async () => {
      let want: Awaited<ReturnType<typeof snapshot>> | undefined;
      for (const [situation, setup] of SITUATIONS) {
        const { make, act, status } = build();
        const r = make();
        await setup(r);
        const got = await snapshot(await act(r));
        assert.equal(got.status, status, `${situation}: ${got.body}`);
        want ??= got;
        assert.deepEqual(got, want, situation);
        assert.deepEqual(await stored(r), [], situation);
      }
    });
  }

  it("a component that compiles is then refused by the binding, so the compile ran for the refused caller", async () => {
    const wasm = fakeWasm();
    const r = wasmRig({ noAnchors: true, wasm });
    await problem(await deployWasm(r, "pets:feed", { as: "bob" }), 409, "object-binding");
    assert.equal(
      wasm.compiles.length,
      1,
      "the compile is not skipped for a caller the binding refuses",
    );
  });
});

describe("the binding decision comes before the existing verb's write check (section 5 step 9)", () => {
  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: bob, who has no write on alice's verb, is told 409 when the anchor is missing`, async () => {
      const r = strictRig();
      await putRaw(r, "pets:feed", { owner: "alice" });
      const before = await verbState(r);
      await problem(await enter(r, "pets:feed", "bob"), 409, "object-binding");
      assert.equal(await verbState(r), before);
    });
    it(`${kind}: alice, who owns the verb but not the anchor, is refused on the anchor, not the verb`, async () => {
      const r = strictRig();
      await putRaw(r, "pets:feed", { owner: "alice" });
      await anchor(r, "/pets", "bob", { read: ["public"] });
      const res = await enter(r, "pets:feed", "alice");
      const b = await problem(res, 403, "forbidden");
      assert.ok(b.detail !== undefined);
    });
  }
});

describe("the call-graph 400 follows every authority decision, in both modes (choice 12)", () => {
  const fnWithBadGraph = (r: ReturnType<typeof composeRig>, who: string) =>
    deploy(r, "n:fv", { as: who, kind: "function", query: calls("g:act") });
  const setup = async (r: ReturnType<typeof composeRig>) => {
    await putRaw(r, "g:act", { owner: "alice" });
    await putRaw(r, "n:fv", { owner: "alice", declarations: { kind: "function" } });
  };

  it("implicit: bob, who may not replace n:fv, gets 403 although the graph is invalid", async () => {
    const r = composeRig({ noAnchors: true, objectBinding: "implicit" });
    await setup(r);
    await problem(await fnWithBadGraph(r, "bob"), 403, "forbidden");
  });
  it("implicit: alice, who may, gets the 400", async () => {
    const r = composeRig({ noAnchors: true, objectBinding: "implicit" });
    await setup(r);
    await problem(await fnWithBadGraph(r, "alice"), 400, "invalid-call-graph");
  });
  it("strict: bob gets the binding answer, 409 for a missing anchor and 403 for a readable foreign one", async () => {
    const r = composeRig({ noAnchors: true });
    await setup(r);
    await problem(await fnWithBadGraph(r, "bob"), 409, "object-binding");
    await anchor(r, "/n", "alice", { read: ["public"] });
    await problem(await fnWithBadGraph(r, "bob"), 403, "forbidden");
  });
  it("strict: alice, who owns the anchor and the verb, gets the 400", async () => {
    const r = composeRig({ noAnchors: true });
    await setup(r);
    await anchor(r, "/n", "alice");
    await problem(await fnWithBadGraph(r, "alice"), 400, "invalid-call-graph");
  });
  it("strict: a new function with a bad graph on an anchor the caller lacks is 409, not 400", async () => {
    const r = composeRig({ noAnchors: true });
    await putRaw(r, "g:act", { owner: "alice" });
    await problem(await fnWithBadGraph(r, "alice"), 409, "object-binding");
  });
});

// The anchor is deleted and re-created by another principal after the decision read it and before the write. The
// hook fires on the first read of the anchor's access, once.
describe("the anchor changes between the decision and the write", () => {
  function racing() {
    const state = { armed: true, fired: 0 };
    const r = strictRig({
      objects: (inner: ObjectStore): ObjectStore =>
        new Proxy(inner, {
          get(t, k) {
            const v = Reflect.get(t, k) as unknown;
            if (typeof v !== "function") return v;
            if (k !== "getAccess") return v.bind(t);
            return async (path: string, ...rest: unknown[]) => {
              const got = await (v as (...a: unknown[]) => unknown).call(t, path, ...rest);
              if (state.armed && path === "/pets" && got !== undefined) {
                state.armed = false;
                state.fired++;
                const cur = (await t.getObject("/pets")) as { version: string };
                assert.equal(await t.deleteObject?.("/pets", cur.version), true);
                await t.putObject?.("/pets", { owner: "bob", members: {} } as never, null);
              }
              return got;
            };
          },
        }),
    });
    return { r, state };
  }

  for (const [kind, enter] of ENTRIES) {
    it(`${kind}: alice's deploy does not land on bob's new object`, async () => {
      const { r, state } = racing();
      await anchor(r, "/pets", "alice");
      const above = await inherited(kind, r, "pets:feed");
      const res = await enter(r, "pets:feed", "alice");
      assert.equal(state.fired, 1, "the interleaving ran");
      assert.ok(res.status === 403 || res.status === 409, `status ${res.status}`);
      assert.equal((await stored(r)).length, above, "nothing is bound to the new object");
      assert.equal((await r.inner.getAccess?.("/pets"))?.owner, "bob");
    });
  }
});
