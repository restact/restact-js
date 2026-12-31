// A worker that breaks the protocol before it says ready is a failed start in the real thread pool: the pool's ready
// resolves only on a first message that is a ready, so a message of any other kind does not reset the backoff ladder.
// The worker class is patched for this file only (each test file is its own process): the first message of a new worker
// is replaced by a breach, or by a log line and then a breach.
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { bytes, verb } from "./invoke-helpers.ts";
import type { PoolEvent } from "./pool-helpers.ts";

const START_FAILED = "the pool could not start a worker";
const wt = createRequire(import.meta.url)(
  "node:worker_threads",
) as typeof import("node:worker_threads");
const Real = wt.Worker;
const breach = { t: "bridge", id: 99, iface: "object", fn: "get", args: ["a"] };
let mode: "breach" | "log-then-breach" = "breach";
let made = 0;

class Patched extends Real {
  #first = true;
  constructor(...a: ConstructorParameters<typeof Real>) {
    super(...a);
    made++;
  }
  override on(ev: string, cb: (...a: never[]) => void): this {
    if (ev !== "message") return super.on(ev as never, cb as never);
    const deliver = cb as unknown as (m: unknown) => void;
    return super.on("message", ((m: unknown) => {
      if (!this.#first) return deliver(m);
      this.#first = false;
      if (mode === "breach") return deliver(breach);
      deliver({ t: "log", e: { stream: "log", level: "info", line: "hi" } });
      setImmediate(() => deliver(breach));
    }) as never);
  }
}
(wt as { Worker: unknown }).Worker = Patched;
syncBuiltinESMExports();
const { makePool } = await import("./pool-helpers.ts");

for (const m of ["breach", "log-then-breach"] as const) {
  test(`pool: a worker whose first message is a ${m === "breach" ? "breach" : "log line, then a breach"} is a failed start and the backoff ladder climbs`, async () => {
    mode = m;
    made = 0;
    const events: PoolEvent[] = [];
    let left!: () => void;
    const over = new Promise<void>((r) => {
      left = r;
    });
    const pool = await makePool({
      size: 1,
      maxWorkers: 1,
      onEvent: (e) => {
        events.push(e);
        if (e.kind === "backoff-left") left();
      },
    });
    try {
      const call = async (id: string) => {
        const r = await pool.invoke(verb("return 'x'"), bytes(""), {
          deadlineMs: 20_000,
          correlationId: id,
        });
        assert.equal(r.ok, false);
        return (r as { error: { code: string; message: string; retryAfterMs?: number } }).error;
      };
      const wait = (lo: number, hi: number, ms?: number) => {
        assert.ok(
          ms !== undefined && ms > lo && ms <= hi,
          `retryAfterMs ${ms} not in (${lo}, ${hi}]`,
        );
      };
      const first = await call("c1");
      assert.equal(first.code, "unavailable");
      assert.equal(first.message, START_FAILED);
      wait(500, 1000, first.retryAfterMs);
      assert.deepEqual(
        events.map((e) => e.kind),
        ["protocol-breach", "start-failed", "backoff-entered"],
      );
      assert.equal(events[0]?.security, true);
      assert.equal(events[1]?.classification, "protocol-breach");
      const during = await call("c2");
      assert.equal(during.code, "unavailable");
      assert.equal(made, 1, "a call in the backoff started a worker");
      await over;
      const second = await call("c3");
      assert.equal(second.code, "unavailable");
      wait(1000, 2000, second.retryAfterMs);
      assert.equal(made, 2);
    } finally {
      await pool.close();
    }
  });
}
