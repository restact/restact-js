// A component's limits (#27, ADR 0015 section 5): the header the core builds, what discovery shows, and the real
// drivers ending a loop, refusing memory growth past the cap, and answering a trap and a forged code. Each is checked
// for the structured outcome and for the host answering afterwards, on the pool and in process.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { rig as plainRig, type Rig } from "./dataPlane.helpers.ts";
import { deploy, entryFor, member, ROUTE } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { ENV_SHA, fakeWasm, fixture, MiB, until, wasmRig } from "./wasm.helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const send = (r: Rig, body: string | Uint8Array = "hi", headers: Record<string, string> = {}) =>
  r.call("POST", `/${ROUTE}`, { as: "alice", body, headers });
async function deployed(r: Rig, query: string, src: Uint8Array) {
  const res = await deploy(r, ROUTE, { as: "alice", ct: "application/wasm", src, query });
  assert.equal(res.status, 201, await res.clone().text());
}

// The two drivers' shapes: the pool preempts, composes and has the 512 MiB header ceiling; in process none holds.
const DRIVERS = {
  pool: { preempts: true, ceiling: 512 * MiB },
  "in process": { preempts: false, ceiling: 16 * MiB },
} as const;
type Driver = keyof typeof DRIVERS;
const FUEL_MAX = 1e11;

// driver, deploy query, then the memory and fuel the frame gets.
const cases: [Driver, string, number, number][] = [
  ["pool", "", 32 * MiB, FUEL_MAX],
  ["pool", "mem_mb=64", 64 * MiB, FUEL_MAX],
  ["pool", "mem_mb=1000", 512 * MiB, FUEL_MAX], // stored clamped to the header's 512 MiB
  ["pool", "fuel=12345", 32 * MiB, 12345],
  ["pool", "fuel=999999999999", 32 * MiB, FUEL_MAX], // stored clamped to the header's maximum
  ["pool", "wall_ms=500", 32 * MiB, FUEL_MAX], // a preempting driver's deadline ends a long run, not the fuel
  ["in process", "", 16 * MiB, 2e8],
  ["in process", "mem_mb=64", 16 * MiB, 2e8], // the driver's ceiling, so one record means one thing everywhere
  ["in process", "mem_mb=8", 8 * MiB, 2e8],
  ["in process", "fuel=1000", 16 * MiB, 1000],
  ["in process", "fuel=1000000000", 16 * MiB, 2e8],
  ["in process", "wall_ms=5000", 16 * MiB, 5e8],
  ["in process", "wall_ms=500", 16 * MiB, 5e7],
  ["in process", "wall_ms=5000&fuel=100000000000", 16 * MiB, 5e8],
  ["in process", "wall_ms=60000", 16 * MiB, 3e9], // the wall limit is clamped to 30 s first
];

function limitRig(d: Driver) {
  const w = fakeWasm();
  w.maxMemoryBytes = DRIVERS[d].ceiling;
  return wasmRig({ wasm: w, preempts: DRIVERS[d].preempts, composes: DRIVERS[d].preempts });
}

describe("a component's header (ADR 0015 sections 4 step 5 and 5)", () => {
  for (const [d, query, mem, fuel] of cases) {
    it(`${d} ${query || "with no limits"}: memory ${mem / MiB} MiB, fuel ${fuel}`, async () => {
      const r = limitRig(d);
      await deployed(r, query, new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 2, 3, 4]));
      assert.equal((await send(r)).status, 200);
      assert.equal(r.wasm.invokes.length, 1, "the driver ran it");
      const o = r.wasm.invokes[0]?.opts;
      assert.equal(o?.expectedSha256, ENV_SHA, "the record's hash, not the component's own");
      assert.equal(o?.memoryBytes, mem);
      assert.equal(o?.fuel, fuel);
      assert.ok((o?.deadlineMs ?? 0) > 0 && (o?.deadlineMs ?? 0) <= 30_000);
    });

    // Composition rule 3: a core that composes gives every frame its own fuel, so it advertises no maxComputeUnits.
    const shown = d === "pool" ? "no fuel" : "the same fuel";
    it(`${d} ${query || "with no limits"}: discovery shows the same memory and ${shown}`, async () => {
      const r = limitRig(d);
      await deployed(r, query, new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 2, 3, 4]));
      const c = member(await entryFor(r, ROUTE, "alice"), "capabilities") as Record<
        string,
        unknown
      >;
      assert.equal(c.maxMemoryBytes, mem);
      if (d === "pool") assert.equal("maxComputeUnits" in c, false);
      else assert.equal(c.maxComputeUnits, fuel);
    });
  }

  it("a preempting core that does not compose still shows the fuel its frames get", async () => {
    const r = wasmRig({ wasm: fakeWasm(), preempts: true });
    await deployed(r, "fuel=12345", new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 2, 3, 4]));
    const c = member(await entryFor(r, ROUTE, "alice"), "capabilities") as Record<string, unknown>;
    assert.equal(c.maxComputeUnits, 12345);
  });

  it("nothing in the request reaches the header", async () => {
    const r = limitRig("in process");
    await deployed(r, "fuel=1000&mem_mb=8", new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 2, 3, 4]));
    const init = {
      as: "alice",
      body: "hi",
      headers: {
        "x-restact-fuel": "99999",
        "x-restact-memory": "999999999",
        "x-sha256": "00".repeat(32),
      },
    };
    const query = await r.call("POST", `/${ROUTE}?fuel=99999&mem_mb=999&wall_ms=1`, init);
    assert.equal(query.status, 400, await query.clone().text());
    assert.equal(r.wasm.invokes.length, 0);
    const res = await r.call("POST", `/${ROUTE}`, init);
    assert.equal(res.status, 200, await res.clone().text());
    const o = r.wasm.invokes[0]?.opts;
    assert.equal(r.wasm.invokes.length, 1);
    assert.equal(o?.fuel, 1000);
    assert.equal(o?.memoryBytes, 8 * MiB);
    assert.equal(o?.expectedSha256, ENV_SHA);
  });
});

// An out-of-band record can hold any number; the frame's header takes an integer from 64 KiB, so both the frame and
// discovery get the clamped one.
describe("a stored memory limit outside the header's range", () => {
  const stored: [number, number][] = [
    [1000, 64 * 1024],
    [1.5, 64 * 1024],
    [70000.7, 70000],
    [1e15, 512 * MiB],
  ];
  for (const [raw, mem] of stored) {
    it(`${raw} is ${mem} in the frame and in discovery`, async () => {
      const r = limitRig("pool");
      await deployed(r, "", new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 2, 3, 4]));
      const cur = (await r.innerVerbs.list()).items.at(0);
      if (!cur) throw new Error("no record");
      const { version, ...bare } = (await r.innerVerbs.get(cur.pattern, cur.name)) as {
        version: string;
        declarations: { capabilities?: Record<string, unknown> };
      };
      bare.declarations.capabilities = { ...bare.declarations.capabilities, maxMemoryBytes: raw };
      await r.innerVerbs.put?.(bare as never, version);
      assert.equal((await send(r)).status, 200);
      assert.equal(r.wasm.invokes[0]?.opts.memoryBytes, mem);
      const c = member(await entryFor(r, ROUTE, "alice"), "capabilities") as Record<
        string,
        unknown
      >;
      assert.equal(c.maxMemoryBytes, mem);
    });
  }
});

// One probe deploy per driver, sized so each case ends quickly: an 8 MiB memory cap, and the limit that ends a loop.
// The pool's deadline does, so it takes a 1 s wall. In process only the fuel can, and a fuel exhaustion after the
// deadline reads as timeout, so the wall is the allowed maximum and the fuel is small enough to run out long before
// it, however slow the machine.
const LIMITS = { pool: "wall_ms=1000", "in process": "wall_ms=30000&fuel=20000000" } as const;
const probe = (...n: number[]) => Uint8Array.from(n);
function runaway(name: Driver, make: () => Promise<unknown>) {
  describe(`runaway components on the real ${name} driver`, { timeout: 90_000 }, () => {
    let r: Rig;
    let runner: { close?: () => unknown; executors?: { spare: number } };
    before(async () => {
      runner = (await make()) as typeof runner;
      r = plainRig({ runner: runner as never });
      await deployed(r, `${LIMITS[name]}&mem_mb=8`, fixture("probe"));
    });
    after(() => runner.close?.());
    // A call that finds no started executor spends the deploy's 1 s limit on a cold start, so wait for the replacement first.
    const alive = async () => {
      if (runner.executors)
        await until(() => (runner.executors?.spare ?? 0) >= 1, "a ready executor", 30_000);
      const ok = await send(r, probe(0, ...enc("up")));
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.equal(
        dec(new Uint8Array(await ok.arrayBuffer())),
        "up",
        "the host answers afterwards",
      );
    };

    // Preemption ends the loop at the deadline on the pool; in process only the fuel can.
    const [status, code] = name === "pool" ? [504, "timeout"] : [429, "cpu-budget"];
    it(`a loop is ${status} ${code} and the host stays responsive`, async () => {
      const t0 = performance.now();
      await assertProblem(await send(r, probe(1)), status, code);
      // The pool's 1 s wall ends the loop; in process the 429 itself shows the fuel did, since a run past the wall reads as timeout.
      if (name === "pool") assert.ok(performance.now() - t0 < 10_000, "ended near its limit");
      await alive();
    });

    // The cap is the driver's to hold: growth is refused, the verb sees that and returns, and nothing else changes.
    it("growing memory past the cap is refused to the verb, which returns an empty 200", async () => {
      const res = await send(r, probe(2));
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await res.arrayBuffer()).byteLength, 0);
      await alive();
    });

    it("a trap is 500 trap", async () => {
      await assertProblem(await send(r, probe(3)), 500, "trap");
      await alive();
    });

    it("a verb returning the runner's own code cpu-budget is its own 422 invalid-input", async () => {
      await assertProblem(await send(r, probe(4)), 422, "invalid-input");
    });
  });
}
runaway("pool", () => makePool());
runaway("in process", () => makeRunner());
