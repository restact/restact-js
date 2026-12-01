// One hostile-transport scenario for the real thread pool, run in a child process: a worker thread whose log lines
// reach the main thread seventy times each, as a compromised worker would send them. A regression (a worker that is
// not destroyed, a handle left open) must fail the parent's timeout, not hang the test runner.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { bytes, verb } from "../invoke-helpers.ts";

const scenario = process.argv[2];
// Seventy copies, a fixed small count: past the 64-line budget, nowhere near a flood of the machine.
const COPIES = 70;
const stats = { amplified: 0 };
const warned: string[] = [];
console.warn = (...a: unknown[]) => void warned.push(a.map(String).join(" "));

const wt = createRequire(import.meta.url)(
  "node:worker_threads",
) as typeof import("node:worker_threads");
const Real = wt.Worker;
class Patched extends Real {
  // The pool listens to the worker's messages through on(); each log line is delivered COPIES times.
  override on(ev: string, cb: (...a: never[]) => void): this {
    if (ev !== "message") return super.on(ev as never, cb as never);
    const deliver = cb as unknown as (m: unknown) => void;
    return super.on("message", ((m: unknown) => {
      if ((m as { t?: unknown } | null)?.t !== "log") return deliver(m);
      stats.amplified++;
      for (let i = 0; i < COPIES; i++) deliver(m);
    }) as never);
  }
}
(wt as { Worker: unknown }).Worker = Patched;
syncBuiltinESMExports();

const { makePool } = await import("../pool-helpers.ts");
const events: Record<string, unknown>[] = [];
let sunk = 0;

if (scenario === "logFlood") {
  const pool = await makePool({
    size: 1,
    maxWorkers: 1,
    onLog: () => void sunk++,
    onEvent: (e) => void events.push({ ...e }),
  });
  try {
    const flood = await pool.invoke(verb("console.log('x'); return 'x'"), bytes(""), {
      deadlineMs: 30_000,
      correlationId: "flood-1",
    });
    const next = await pool.invoke(verb("return 'up'"), bytes(""), {
      deadlineMs: 30_000,
      correlationId: "flood-2",
    });
    console.log(
      JSON.stringify({
        flood: flood.ok ? { ok: true } : { code: flood.error.code, minted: flood.error.minted },
        next: next.ok ? { ok: true } : { code: next.error.code },
        events,
        sunk,
        amplified: stats.amplified,
        warned,
      }),
    );
  } finally {
    await pool.close();
  }
} else {
  throw new Error("unknown scenario " + scenario);
}
