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
// Each driver names its own overflow: the host's stack trips first in process, the runner's limit on the pool.
const drivers: { name: string; make: () => Promise<V>; message: string }[] = [
  {
    name: "in process",
    make: () => makeRunner() as unknown as Promise<V>,
    message: "call stack exhausted",
  },
  { name: "pool", make: () => makePool(), message: "script stack limit exceeded" },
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
        assert.equal(e.message, d.message);
      });
    }

    // The parser overflows from about 800 levels in process and about 2500 on the pool: 5000 is past both, 300 is
    // under both with margin.
    it("5000 closed levels answer memory-limit, minted", async () => {
      const e = fail(await v.validate(closed(5000)));
      assert.deepEqual([e.code, e.minted], ["memory-limit", true], e.message);
    });

    for (const n of [100, 300]) {
      it(`${n} closed levels validate ok`, async () => {
        const o = await v.validate(closed(n));
        assert.equal(o.ok, true);
      });
    }

    it("an ordinary syntax error is still syntax-error with a line and column", async () => {
      const e = fail(await v.validate("function invoke(i){\n  return +;\n}"));
      assert.equal(e.code, "syntax-error");
      assert.match(e.message, /\b2:\d+|line 2\b/i);
    });
  });
}
