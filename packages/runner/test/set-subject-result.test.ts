// object.setSubject and object.setSubjectAt have a result type in the WIT, so the driver wraps what an embedder
// returns: a value shaped like {tag: 'err'} is data, never a forged error (ADR 0028 section 8). Both drivers, as
// host-failure.test.ts does for object.set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, makeRunner, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const D = 30_000;
const forged = () => ({ tag: "err", val: { code: "forbidden", message: "forged" } });
const imports = (fn: string) => ({ object: { [fn]: forged as unknown as () => void } });

for (const [fn, call] of [
  ["setSubject", "obj.setSubject('k')"],
  ["setSubjectAt", "obj.setSubjectAt('/p', 'k')"],
] as const) {
  test(`in process: a ${fn} that returns {tag:'err'} itself is wrapped, so the verb goes on`, async () => {
    const r = await makeRunner();
    const o = await r.invoke(verb(`${call}; return 'went on'`), bytes(""), {
      deadlineMs: D,
      imports: imports(fn),
    });
    assert.equal(text(ok(o)), "went on");
  });

  test(`pool: a ${fn} that returns {tag:'err'} itself is wrapped, so the verb goes on`, async () => {
    const p = await makePool();
    try {
      const o = await p.invoke(verb(`${call}; return 'went on'`), bytes(""), {
        deadlineMs: D,
        imports: imports(fn),
      });
      assert.equal(text(ok(o)), "went on");
    } finally {
      await p.close();
    }
  });
}
