// W6b: `fuelClamp` (ADR 0015 section 5, ADR 0026 section 6). A runner whose `preempts` is true but whose deadline cannot
// end a wasm loop (the workerd front) says so, and the core then holds a frame's fuel to the verb's own wall, the
// way it does for a runner that cannot preempt. Checked on the header a frame gets and on what discovery shows.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { entryFor, member, ROUTE } from "./deploy.helpers.ts";
import { fakeProvider, stubRunner } from "./helpers.ts";
import { deployWasm, type FakeWasm, fakeWasm } from "./wasm.helpers.ts";

const FUEL_MAX = 1e11;
const MAX_WALL_MS = 30_000;
const send = (r: Rig) => r.call("POST", `/${ROUTE}`, { as: "alice", body: "hi" });

type Flags = { preempts?: boolean; fuelClamp?: unknown; asyncImports?: boolean };
// A recording runner with the flags the test names and nothing else, so only they decide the clamp.
function runnerWith(flags: Flags, w: FakeWasm = fakeWasm()) {
  return Object.assign(stubRunner(), {
    httpFrames: true,
    heapCap: true,
    wasmVerbs: w,
    ...flags,
  });
}
function clampRig(flags: Flags) {
  const w = fakeWasm();
  w.maxMemoryBytes = 512 * 1024 * 1024;
  return { ...rig({ runner: runnerWith(flags, w) as never }), wasm: w };
}

// Deploys a component with the given query and returns the fuel the frame was given.
async function fuelFor(flags: Flags, query: string): Promise<number> {
  const r = clampRig(flags);
  const dep = await deployWasm(r, ROUTE, { query });
  assert.equal(dep.status, 201, await dep.clone().text());
  assert.equal((await send(r)).status, 200);
  assert.equal(r.wasm.invokes.length, 1, "the driver ran the component");
  return r.wasm.invokes[0]?.opts.fuel as number;
}

describe("fuelClamp: true holds a preempting runner's frame fuel to the verb's wall", () => {
  const on = { preempts: true, fuelClamp: true };
  // query, the fuel the frame gets; one second of wall buys 1e8.
  const cases: [string, number][] = [
    ["wall_ms=2000&fuel=100000000000", 2e8],
    ["wall_ms=500&fuel=100000000000", 5e7],
    ["fuel=10000000", 1e7], // a stored value under the wall's worth stays
    ["wall_ms=60000&fuel=100000000000", (MAX_WALL_MS / 1000) * 1e8], // the wall is clamped first
    ["", 2e8], // the default wall, 2 s
  ];
  for (const [query, fuel] of cases) {
    it(`${query || "no limits"} gives ${fuel}`, async () => {
      assert.equal(await fuelFor(on, query), fuel);
    });
  }
});

describe("without the flag a preempting runner keeps the full fuel", () => {
  for (const [name, flags] of [
    ["fuelClamp absent", { preempts: true }],
    ["fuelClamp false", { preempts: true, fuelClamp: false }],
  ] as [string, Flags][]) {
    it(`${name}: 1e11 at a 2 s wall`, async () => {
      assert.equal(await fuelFor(flags, "wall_ms=2000&fuel=100000000000"), FUEL_MAX);
    });
  }
  it("a runner that cannot preempt stays clamped, whatever the flag says", async () => {
    assert.equal(await fuelFor({ preempts: false }, "wall_ms=2000&fuel=100000000000"), 2e8);
    assert.equal(
      await fuelFor({ preempts: false, fuelClamp: false }, "wall_ms=2000&fuel=100000000000"),
      2e8,
    );
  });
});

describe("a present fuelClamp that is not a boolean is refused at construction", () => {
  for (const [name, v] of [
    ['"true"', "true"],
    ["1", 1],
    ["null", null],
    ["0", 0],
    ["an object", {}],
  ] as [string, unknown][]) {
    it(name, () => {
      const m = memoryStore();
      assert.throws(
        () =>
          createCore({
            basePath: "/restact",
            runner: runnerWith({ preempts: true, fuelClamp: v }) as never,
            objects: m.objects,
            verbs: m.verbs,
            artifacts: m.artifacts,
            principal: fakeProvider(),
            etagKey: "k".repeat(32),
          }),
        (e: unknown) => e instanceof TypeError && /fuelClamp/.test((e as Error).message),
      );
    });
  }
});

// A getter that flips after construction must not lift the clamp: the core reads the flag once.
describe("the clamp is a snapshot taken at construction", () => {
  it("a flag that reads true while the core is built and false afterwards still clamps", async () => {
    let built = false;
    const w = fakeWasm();
    const runner = runnerWith({ preempts: true }, w);
    Object.defineProperty(runner, "fuelClamp", { get: () => !built, enumerable: true });
    const r = rig({ runner: runner as never });
    built = true;
    assert.equal(
      (runner as { fuelClamp?: unknown }).fuelClamp,
      false,
      "control: it now reads false",
    );
    const dep = await deployWasm(r, ROUTE, { query: "wall_ms=2000&fuel=100000000000" });
    assert.equal(dep.status, 201, await dep.clone().text());
    assert.equal((await send(r)).status, 200);
    assert.equal(w.invokes.length, 1);
    assert.equal(w.invokes[0]?.opts.fuel, 2e8);
  });
});

describe("discovery shows what the frame gets", () => {
  const caps = async (r: Rig) =>
    member(await entryFor(r, ROUTE, "alice"), "capabilities") as Record<string, unknown>;

  it("a composing, clamped core advertises no maxComputeUnits (rule 3)", async () => {
    const r = clampRig({ preempts: true, fuelClamp: true, asyncImports: true });
    assert.equal((await deployWasm(r, ROUTE, { query: "wall_ms=2000" })).status, 201);
    assert.equal("maxComputeUnits" in (await caps(r)), false);
  });

  it("a clamped core that does not compose shows 2e8, equal to the frame's fuel", async () => {
    const r = clampRig({ preempts: true, fuelClamp: true, asyncImports: false });
    assert.equal(
      (await deployWasm(r, ROUTE, { query: "wall_ms=2000&fuel=100000000000" })).status,
      201,
    );
    const shown = (await caps(r)).maxComputeUnits;
    assert.equal(shown, 2e8);
    assert.equal((await send(r)).status, 200);
    assert.equal(r.wasm.invokes[0]?.opts.fuel, shown, "discovery and the frame agree");
  });

  it("without the flag the same core shows the full fuel", async () => {
    const r = clampRig({ preempts: true, asyncImports: false });
    assert.equal(
      (await deployWasm(r, ROUTE, { query: "wall_ms=2000&fuel=100000000000" })).status,
      201,
    );
    assert.equal((await caps(r)).maxComputeUnits, FUEL_MAX);
  });
});
