// #376: a call the failed-start backoff refuses is refused before the pool copies its input or its artifact, in the real
// thread pool. The worker class is patched for this file only (each test file is its own process): a new worker's first
// message is a breach, which is a failed start.
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { bytes, verb } from "./invoke-helpers.ts";

const wt = createRequire(import.meta.url)(
  "node:worker_threads",
) as typeof import("node:worker_threads");
const Real = wt.Worker;
let breaks = false;
class Patched extends Real {
  override on(ev: string, cb: (...a: never[]) => void): this {
    if (ev !== "message" || !breaks) return super.on(ev as never, cb as never);
    const deliver = cb as unknown as (m: unknown) => void;
    return super.on("message", (() =>
      deliver({ t: "bridge", id: 99, iface: "object", fn: "get", args: ["a"] })) as never);
  }
}
(wt as { Worker: unknown }).Worker = Patched;
syncBuiltinESMExports();
const { makePool } = await import("./pool-helpers.ts");

test("pool: a call the backoff refuses is refused before its input is copied", async () => {
  // Two places, so the one the failed worker still holds does not make the call wait.
  const pool = await makePool({ size: 1, maxWorkers: 2 });
  const RealU8 = globalThis.Uint8Array;
  // Counts copies of `input` made in the call's synchronous part, where the pool copies.
  const attempt = async (input: Uint8Array) => {
    let copies = 0;
    globalThis.Uint8Array = new Proxy(RealU8, {
      construct(t, args, nt) {
        if (args[0] === input) copies++;
        return Reflect.construct(t, args, nt);
      },
    });
    let p: ReturnType<typeof pool.invoke>;
    try {
      p = pool.invoke(verb("return 'x'"), input, { deadlineMs: 20_000 });
    } finally {
      globalThis.Uint8Array = RealU8;
    }
    const o = (await p) as { ok: boolean; error?: { code: string; retryAfterMs?: number } };
    return { copies, error: o.error };
  };
  try {
    breaks = true;
    const first = await attempt(bytes("a"));
    assert.equal(first.error?.code, "unavailable");
    assert.equal(first.copies, 1, "control: the spy must see the copy of a call that is admitted");
    const during = await attempt(bytes("b"));
    assert.equal(during.error?.code, "unavailable");
    assert.equal(typeof during.error?.retryAfterMs, "number", "not a backoff refusal");
    assert.equal(during.copies, 0, "the refused call's input was copied");
  } finally {
    await pool.close();
  }
});
