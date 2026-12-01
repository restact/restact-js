// maxTicks (ADR 0003): the runner's per-call tick cap, restactd#899. The runner reads RESTACT_JS_MAX_TICKS from its
// WASI environment, so the one variable this package ever puts there is that one, never the host's process.env.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createRunner } from "../src/index.ts";
import { createPool } from "../src/node/index.ts";
import { createWasiStubs } from "../src/stubs.ts";
import { withoutEnv } from "../src/wasm.ts";
import { cpuMsOf, deadlineFor, ensureGen, iface } from "./helpers.ts";
import { bytes, fail, makeRunner, ok, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

// The deadline is a hang guard, far past what the cap needs at the present CPU share.
const D = () => deadlineFor(30_000);
const source = () => {
  const gen = ensureGen();
  return { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
};
// About 30 us per tick on the reference box, so 20,000 ticks is well under a second and the default
// 4,000,000 is minutes. Wall time follows the CPU share, so a capped call is bounded by its CPU time: about 1.2 s for
// LOW against about 121 s for the default, whatever the load.
const LOW = 20_000;
const CPU_BOUND_MS = 20_000;

test("the guest environment is empty without maxTicks and holds only the cap with it", () => {
  assert.deepEqual(iface(createWasiStubs(), "wasi:cli/environment").getEnvironment(), []);
  const s = createWasiStubs({ env: [["RESTACT_JS_MAX_TICKS", "123"]] });
  assert.deepEqual(iface(s, "wasi:cli/environment").getEnvironment(), [
    ["RESTACT_JS_MAX_TICKS", "123"],
  ]);
});

test("a process.env that sets RESTACT_JS_MAX_TICKS never reaches the guest", async () => {
  process.env.RESTACT_JS_MAX_TICKS = "1";
  process.env.RESTACT_TEST_SECRET = "s3cret";
  try {
    // If the variable leaked, one tick would end this loop in cpu-budget; the deadline ends it instead.
    for (const r of [await makeRunner(), createRunner({ wasm: source() })]) {
      const e = fail(await r.invoke(verb("while (true) {}"), bytes(""), { deadlineMs: 300 }));
      assert.equal(e.code, "timeout");
    }
    assert.deepEqual(iface(createWasiStubs({}), "wasi:cli/environment").getEnvironment(), []);
  } finally {
    delete process.env.RESTACT_JS_MAX_TICKS;
    delete process.env.RESTACT_TEST_SECRET;
  }
});

test("a low maxTicks ends while(true){} in cpu-budget, minted", async () => {
  const r = createRunner({ wasm: source(), maxTicks: LOW });
  await r.invoke(verb("return ''"), bytes(""), { deadlineMs: D() }); // warm
  const [out, cpu] = await cpuMsOf(() =>
    r.invoke(verb("while (true) {}"), bytes(""), { deadlineMs: D() }),
  );
  const e = fail(out);
  assert.equal(e.code, "cpu-budget");
  assert.equal(e.minted, true);
  assert.ok(cpu < CPU_BOUND_MS, `LOW ended it, not the default cap: ${cpu} ms of CPU`);
});

test("a cap that a call does not spend leaves the call alone, and the cap is per call", async () => {
  const r = createRunner({ wasm: source(), maxTicks: LOW });
  for (let i = 0; i < 2; i++)
    assert.equal(
      new TextDecoder().decode(
        ok(await r.invoke(verb("return 'fine'"), bytes(""), { deadlineMs: D() })),
      ),
      "fine",
    );
});

test("pool: maxTicks reaches the workers", async () => {
  const p = await makePool({ maxTicks: LOW } as never);
  try {
    const [out, cpu] = await cpuMsOf(() =>
      p.invoke(verb("while (true) {}"), bytes(""), { deadlineMs: D() }),
    );
    const e = fail(out);
    assert.equal(e.code, "cpu-budget");
    assert.equal(e.minted, true);
    // The workers are threads of this process, so their CPU counts here.
    assert.ok(cpu < CPU_BOUND_MS, `LOW ended it, not the default cap: ${cpu} ms of CPU`);
  } finally {
    await p.close();
  }
});

test("a wasm verb's guest gets no environment even when maxTicks is set", () => {
  // src/wasm.ts builds a verb's stubs from withoutEnv(wired): the js runner's variable never reaches them.
  const wired = { env: [["RESTACT_JS_MAX_TICKS", "5"]] as const, deadline: () => {} };
  const stripped = withoutEnv(wired);
  assert.equal("env" in stripped, false);
  assert.deepEqual(iface(createWasiStubs(stripped), "wasi:cli/environment").getEnvironment(), []);
});

for (const [name, make] of [
  ["runner", (o: object) => createRunner(o as never)],
  ["pool", (o: object) => createPool(o as never)],
] as const) {
  test(`${name}: maxTicks is read once, so a getter cannot pass the check and then change`, async () => {
    let reads = 0;
    const opts = {
      wasm: source(),
      get maxTicks() {
        return reads++ === 0 ? LOW : 0;
      },
    };
    const r = make(opts);
    try {
      const e = fail(
        await (r as ReturnType<typeof createRunner>).invoke(verb("while (true) {}"), bytes(""), {
          deadlineMs: D(),
        }),
      );
      assert.equal(e.code, "cpu-budget"); // the checked LOW, not the later 0 (which would be internal)
      assert.equal(reads, 1);
    } finally {
      await r.close();
    }
  });
}

// An integer >= 1; above the runner's 4,000,000 is accepted because the runner clamps (lower-only).
for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10", null, 2 ** 53]) {
  test(`maxTicks ${String(bad)} is a RangeError at construction, in the runner and the pool`, () => {
    assert.throws(() => createRunner({ maxTicks: bad as never }), RangeError);
    assert.throws(() => createPool({ maxTicks: bad as never }), RangeError);
  });
}

test("maxTicks 1, and a value above the runner's ceiling, are accepted", async () => {
  for (const n of [1, 4_000_000, 4_000_001, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
    const r = createRunner({ wasm: source(), maxTicks: n });
    await r.close();
    await createPool({ wasm: source(), maxTicks: n }).close();
  }
  // Undefined is "unset", not invalid.
  await createRunner({ wasm: source(), maxTicks: undefined }).close();
});
