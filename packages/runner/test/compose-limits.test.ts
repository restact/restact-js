// compose.invokeLimited on each Node driver: the limits the verb gave reach the embedder's function in their own place,
// before the tree's time left, and a driver with no such function answers a refusal the verb can catch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { jspiAvailable } from "../src/suspend.ts";
import { bytes, makeRunner, ok, text, verb } from "./invoke-helpers.ts";
import { makePool, type PoolImports, type PoolOpts } from "./pool-helpers.ts";
import { cannedDeps, NONE, newRec, startWith } from "./process-contract-helpers.ts";

type Driver = {
  invoke(
    source: string,
    input: Uint8Array,
    opts: { deadlineMs: number; imports?: PoolImports },
  ): Promise<unknown>;
  close(): Promise<void>;
};
const LINUX = process.platform === "linux" ? false : "the process executor runs on Linux only";
const DRIVERS: [string, () => Promise<Driver>, string | false][] = [
  ["in process", async () => (await makeRunner()) as unknown as Driver, false],
  ["worker threads", () => makePool({ size: 1 }), false],
  [
    "child-process slots",
    () => makePool({ size: 1, __childSlots: true } as unknown as PoolOpts),
    jspiAvailable() ? false : "child slots need JSPI",
  ],
  [
    "the process pool",
    async () =>
      (await startWith(
        { ...NONE, size: 1, maxProcesses: 1 },
        cannedDeps(newRec()),
      )) as unknown as Driver,
    LINUX,
  ],
];

for (const [name, make, skip] of DRIVERS) {
  test(`${name}: composeLimited hands the embedder the limits, then the time left`, {
    skip,
  }, async () => {
    const d = await make();
    try {
      const calls: unknown[][] = [];
      const o = await d.invoke(
        verb(
          "return compose('v', 'in') + composeLimited('v', 'in', {fuel: 5, wallMs: 100}) + composeLimited('v', 'in', {wallMs: 9})",
        ),
        bytes(""),
        {
          deadlineMs: 30_000,
          imports: {
            compose: {
              invoke: (...a: unknown[]) => {
                calls.push(["invoke", ...a]);
                return bytes("a");
              },
              invokeLimited: (...a: unknown[]) => {
                calls.push(["invokeLimited", ...a]);
                return bytes("b");
              },
            },
          },
        },
      );
      assert.equal(text(ok(o as never)), "abb");
      const seen = calls.map((c) => {
        const { remainingMs, signal } = c.at(-1) as { remainingMs?: unknown; signal?: unknown };
        assert.equal(typeof remainingMs, "number", String(c[0]));
        // Both compose functions get the frame's signal, where the driver gives one.
        assert.equal(signal instanceof AbortSignal, name !== "in process", String(c[0]));
        assert.equal(text(c[2] as Uint8Array), "in");
        // An absent limit may arrive as an absent key or as undefined.
        const limits = c.slice(3, -1).map((l) => {
          const { fuel, wallMs } = l as { fuel?: bigint; wallMs?: number };
          return { fuel, wallMs };
        });
        return [c[0], c[1], ...limits];
      });
      assert.deepEqual(seen, [
        ["invoke", "v"],
        ["invokeLimited", "v", { fuel: 5n, wallMs: 100 }],
        ["invokeLimited", "v", { fuel: undefined, wallMs: 9 }],
      ]);
    } finally {
      await d.close();
    }
  });

  test(`${name}: an unsupplied composeLimited is refused, runs no verb, and leaves the driver usable`, {
    skip,
  }, async () => {
    const d = await make();
    try {
      let ran = 0;
      const imports = { compose: { invoke: () => bytes(String(++ran)) } };
      const o = await d.invoke(
        verb(
          "try { composeLimited('v', '', {fuel: 5}); return 'ran' } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message }",
        ),
        bytes(""),
        { deadlineMs: 30_000, imports },
      );
      assert.equal(text(ok(o as never)), "refused");
      assert.equal(ran, 0);
      const next = await d.invoke(verb("return compose('v', '')"), bytes(""), {
        deadlineMs: 30_000,
        imports,
      });
      assert.equal(text(ok(next as never)), "1");
    } finally {
      await d.close();
    }
  });
}
