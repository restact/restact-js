// A source nested past the parser's stack answers memory-limit (minted) from validate on every driver, never
// syntax-error: the in-process host and the pool's runner overflow at different depths, and the answer is the same.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fail, makeRunner } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

type V = {
  validate(s: string): Promise<import("./contract.ts").Outcome<void>>;
  close(): Promise<void>;
};
const drivers: { name: string; make: () => Promise<V> }[] = [
  { name: "in process", make: () => makeRunner() as unknown as Promise<V> },
  { name: "pool", make: () => makePool() },
];
const nested = (n: number) => `export default ${"[".repeat(n)}`;
const closed = (n: number) => `export default ${"[".repeat(n)}${"]".repeat(n)}`;

for (const d of drivers) {
  describe(`validate of deeply nested sources, ${d.name}`, () => {
    let v: V;
    before(async () => {
      v = await d.make();
    });
    after(() => v.close());

    for (const n of [200_000, 5000]) {
      it(`${n} unclosed levels answer memory-limit, minted`, async () => {
        const e = fail(await v.validate(nested(n)));
        assert.deepEqual([e.code, e.minted], ["memory-limit", true], e.message);
      });
    }

    // Between the drivers' thresholds (about 1000 in process, 2500 on the pool): a well-formed source this deep is
    // memory-limit or ok on every driver, never syntax-error.
    for (const n of [1500, 5000]) {
      it(`${n} closed levels are never syntax-error`, async () => {
        const o = await v.validate(closed(n));
        if (!o.ok)
          assert.deepEqual([o.error.code, o.error.minted], ["memory-limit", true], o.error.message);
      });
    }

    it("100 levels validate ok", async () => {
      const o = await v.validate(closed(100));
      assert.equal(o.ok, true);
    });

    it("an ordinary syntax error is still syntax-error with a line and column", async () => {
      const e = fail(await v.validate("function invoke(i){\n  return +;\n}"));
      assert.equal(e.code, "syntax-error");
      assert.match(e.message, /\b2:\d+|line 2\b/i);
    });
  });
}
