// CallOptions.heapBytes (restactd ADR-0171): a per-call cap that lowers the runner's 24 MiB heap, through the frame,
// in the in-process runner and in the pool's workers. The name is provisional until the maintainer confirms it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const MiB = 1024 * 1024;
// Retains 8 MiB in 1 MiB typed arrays: under the 24 MiB heap it fits, under a 2 MiB cap it does not.
const EIGHT = verb(
  "var a = []; for (var i = 0; i < 8; i++) a.push(new Uint8Array(1 << 20)); return String(a.length)",
);
const UP = verb("return 'up'");

type Driver = {
  invoke(s: string, i: Uint8Array, o: { deadlineMs: number; heapBytes?: number }): Promise<never>;
};
const drivers: [string, () => Promise<{ d: Driver; close(): Promise<void> }>][] = [
  [
    "in process",
    async () => ({ d: (await makeRunner()) as unknown as Driver, close: async () => {} }),
  ],
  [
    "pool",
    async () => {
      const p = await makePool();
      return { d: p as unknown as Driver, close: () => p.close() };
    },
  ],
];

for (const [name, make] of drivers) {
  // The core accepts a script mem_mb below 24 only on a runner that reports this.
  test(`${name}: the driver reports heapCap`, async () => {
    const { d, close } = await make();
    try {
      assert.equal((d as unknown as { heapCap?: boolean }).heapCap, true);
    } finally {
      await close();
    }
  });

  test(`${name}: a 2 MiB heapBytes makes an 8 MiB allocation memory-limit, minted; none succeeds`, async () => {
    const { d, close } = await make();
    try {
      assert.equal(text(ok(await d.invoke(EIGHT, bytes(""), { deadlineMs: D }))), "8");
      const e = fail(await d.invoke(EIGHT, bytes(""), { deadlineMs: D, heapBytes: 2 * MiB }));
      assert.deepEqual([e.code, e.minted], ["memory-limit", true]);
      // The cap is per call: the next call, uncapped, has the full heap.
      assert.equal(text(ok(await d.invoke(EIGHT, bytes(""), { deadlineMs: D }))), "8");
      assert.equal(
        text(ok(await d.invoke(UP, bytes(""), { deadlineMs: D, heapBytes: 2 * MiB }))),
        "up",
      );
    } finally {
      await close();
    }
  });

  test(`${name}: heapBytes at or above 24 MiB is the built-in heap`, async () => {
    const { d, close } = await make();
    try {
      for (const heapBytes of [24 * MiB, 512 * MiB, 2 ** 32])
        assert.equal(text(ok(await d.invoke(EIGHT, bytes(""), { deadlineMs: D, heapBytes }))), "8");
    } finally {
      await close();
    }
  });

  test(`${name}: an invalid heapBytes is host-error before the call runs`, async () => {
    const { d, close } = await make();
    try {
      for (const heapBytes of [
        0,
        -1,
        MiB - 1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "2097152",
      ]) {
        const e = fail(
          await d.invoke(UP, bytes(""), { deadlineMs: D, heapBytes: heapBytes as never }),
        );
        assert.deepEqual([e.code, e.minted], ["host-error", true], String(heapBytes));
      }
      assert.equal(text(ok(await d.invoke(UP, bytes(""), { deadlineMs: D }))), "up");
    } finally {
      await close();
    }
  });
}
