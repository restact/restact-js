// The wasmMaxMemoryBytes option (#193): validated at construction, and the ceiling a run's memory clamps to. Shared by
// the in-process runner's and the pool's test files. The probe's byte table is in fixtures/wasm/README.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

const MiB = 1024 * 1024;
const PAGE = 65536;

export type Make = (o: Record<string, unknown>) => WasmRunner;

export function defineMemoryOption(label: string, make: Make, dflt: number) {
  test(`${label}: the ceiling defaults to ${dflt / MiB} MiB`, async () => {
    const r = make({});
    assert.equal(wasmVerbsOf(r).maxMemoryBytes, dflt);
    await r.close();
  });

  test(`${label}: the ends of the range and any integer between are accepted unrounded`, async () => {
    for (const n of [65_536, 65_537, 3 * MiB + 1, 536_870_912]) {
      const r = make({ wasmMaxMemoryBytes: n });
      assert.equal(wasmVerbsOf(r).maxMemoryBytes, n);
      await r.close();
    }
  });

  test(`${label}: a value out of range or not an integer number is RangeError at construction`, () => {
    for (const n of [
      65_535,
      536_870_913,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "16",
      -1,
      0,
      null,
      2n,
    ]) {
      assert.throws(() => make({ wasmMaxMemoryBytes: n }), RangeError, String(n));
    }
  });

  test(`${label}: the option is read once`, async () => {
    let reads = 0;
    const r = make({
      get wasmMaxMemoryBytes() {
        reads++;
        return reads === 1 ? 2 * MiB : 1;
      },
    });
    assert.equal(reads, 1);
    assert.equal(wasmVerbsOf(r).maxMemoryBytes, 2 * MiB);
    await r.close();
  });

  // Runs the probe's growth mode 9 (to the ceiling, returns memory.size) asking for `ask` bytes.
  const pagesAt = async (r: WasmRunner, ask: number) => {
    const v = wasmVerbsOf(r);
    const c = await v.compile(fixture("probe"), { recompile: false });
    assert.ok(c.ok);
    return v.invoke(c.value.artifact, Uint8Array.of(9), {
      expectedSha256: c.value.artifactSha256,
      fuel: 10_000_000_000,
      memoryBytes: ask,
      deadlineMs: 60_000,
    });
  };
  const pages = (o: Awaited<ReturnType<typeof pagesAt>>) => {
    assert.ok(o.ok, JSON.stringify(o));
    return new DataView(o.value.buffer, o.value.byteOffset, 4).getUint32(0, true);
  };

  test(`${label}: a lowered ceiling clamps a larger ask and the run cannot grow past it`, async () => {
    const r = make({ wasmMaxMemoryBytes: 2 * MiB });
    try {
      assert.equal(pages(await pagesAt(r, 32 * MiB)), (2 * MiB) / PAGE);
      assert.equal(pages(await pagesAt(r, 1 * MiB)), MiB / PAGE); // a smaller ask is kept
    } finally {
      await r.close();
    }
  });

  test(`${label}: a ceiling below the verb's initial memory is memory-limit`, async () => {
    const r = make({ wasmMaxMemoryBytes: PAGE });
    try {
      const o = await pagesAt(r, 32 * MiB);
      assert.ok(!o.ok);
      assert.equal(o.error.code, "memory-limit");
    } finally {
      await r.close();
    }
  });

  test(`${label}: a raised ceiling lets a 32 MiB ask through`, async () => {
    const r = make({ wasmMaxMemoryBytes: 32 * MiB });
    try {
      assert.equal(pages(await pagesAt(r, 32 * MiB)), (32 * MiB) / PAGE);
    } finally {
      await r.close();
    }
  });

  // Mode 0 echoes its input, so the 3 MiB result needs a buffer the 2 MiB ceiling refuses; the allocator traps on a
  // refused grow and the runner mints memory-limit.
  test(`${label}: a run that grows past the ceiling is memory-limit, minted`, async () => {
    const input = new Uint8Array(3 * MiB + 1); // first byte 0 is the echo mode
    const run = async (ceiling: number) => {
      const r = make({ wasmMaxMemoryBytes: ceiling });
      try {
        const v = wasmVerbsOf(r);
        const c = await v.compile(fixture("probe"), { recompile: false });
        assert.ok(c.ok);
        return await v.invoke(c.value.artifact, input, {
          expectedSha256: c.value.artifactSha256,
          fuel: 10_000_000_000,
          memoryBytes: 32 * MiB,
          deadlineMs: 60_000,
        });
      } finally {
        await r.close();
      }
    };
    const over = await run(2 * MiB);
    assert.ok(!over.ok, "a 3 MiB input must not fit a 2 MiB ceiling");
    assert.equal(over.error.code, "memory-limit");
    assert.equal(over.error.minted, true);
    const ok = await run(8 * MiB);
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.equal(ok.value.byteLength, input.byteLength - 1);
  });
}
