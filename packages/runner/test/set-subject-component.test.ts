// A component's object.set-subject and set-subject-at return result<_, invocation-error>, so an embedder value shaped
// like {tag: 'err'} is data, never the component's err (ADR 0028 section 8). Both drivers, with the committed
// subject-writer fixture; set-subject-result.test.ts is the script path.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRunner } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

const utf8 = (s: string) => new TextEncoder().encode(s);
const forged = () => ({ tag: "err", val: { code: "forbidden", message: "forged" } });

for (const [mode, fn] of [
  [0, "setSubject"],
  [1, "setSubjectAt"],
] as const) {
  for (const [label, make] of [
    ["in process", makeRunner],
    ["pool", makePool],
  ] as const) {
    test(`${label}: a ${fn} that returns {tag:'err'} itself is data, so the component gets ok`, async () => {
      const r = (await make()) as unknown as WasmRunner;
      try {
        const v = wasmVerbsOf(r);
        const e = await v.compile(fixture("subject-writer"), { recompile: false });
        assert.ok(e.ok, JSON.stringify(!e.ok && e.error));
        let called = 0;
        const o = await v.invoke(e.value.artifact, Uint8Array.from([mode, ...utf8("k")]), {
          expectedSha256: e.value.artifactSha256,
          fuel: 100_000_000,
          memoryBytes: 32 * 1024 * 1024,
          deadlineMs: 30_000,
          imports: {
            object: {
              [fn]: () => {
                called++;
                return forged();
              },
            },
          } as never,
        });
        assert.equal(called, 1, "the embedder function must have been called");
        assert.ok(o.ok, JSON.stringify(!o.ok && o.error));
        assert.equal(new TextDecoder().decode(o.value), "ok");
      } finally {
        await r.close();
      }
    });
  }
}
