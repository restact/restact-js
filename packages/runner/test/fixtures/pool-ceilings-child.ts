// Scenarios for pool-ceilings.test.ts, each in its own process so a hang fails the parent's timeout.
//   refuse   the pool is at its byte ceiling with calls waiting on a closed cold load; the next call of each of the
//            four kinds is refused, and neither copies its bytes nor posts a job to a worker.
//   dropped  a call is running on its worker; the pool holds no copy of its input. Needs --expose-gc.
// The Worker class is replaced by a counting subclass before src/node loads, as in fixtures/pool-child.ts.
import { createRequire, syncBuiltinESMExports } from "node:module";

const scenario = process.argv[2];
const stats = { spawned: 0, jobsPosted: 0 };
const wt = createRequire(import.meta.url)(
  "node:worker_threads",
) as typeof import("node:worker_threads");
const Real = wt.Worker;
class Counting extends Real {
  constructor(...a: ConstructorParameters<typeof Real>) {
    stats.spawned++;
    super(...a);
  }
  override postMessage(...a: Parameters<InstanceType<typeof Real>["postMessage"]>) {
    const m = a[0] as { kind?: string } | undefined;
    if (m?.kind === "run" || m?.kind === "validate") stats.jobsPosted++;
    super.postMessage(...a);
  }
}
(wt as { Worker: unknown }).Worker = Counting;
syncBuiltinESMExports();

const h = await import("../pool-ceilings-helpers.ts");
const {
  CEIL,
  MiB,
  PENDING,
  WASM_CALL,
  fill,
  gatedPool,
  parked,
  PARK,
  reach,
  srcOf,
  view,
  warmPool,
  within,
  sleep,
} = h;
const refusal = (r: { error?: Record<string, unknown> }) => ({
  code: r.error?.code,
  message: r.error?.message,
  minted: r.error?.minted,
  retry: r.error ? "retryAfterMs" in r.error : false,
});
const arrayBuffers = () => process.memoryUsage().arrayBuffers;

if (scenario === "refuse") {
  const g = await gatedPool({ maxQueuedBytes: CEIL });
  const { pool } = g;
  // A compile and a wasm run of 10 and 2 bytes load the compiler and the runtime builds now, so the measurements below
  // see the copies of the refused calls and not the builds' own module bytes. Then two calls (a fixed count) fill the
  // rest: 10 + 2 + 16 MiB - 12 = the ceiling exactly. All four wait in the closed cold load.
  const warmBuilds = [
    pool.wasmVerbs.compile(view(10), { recompile: false }),
    pool.wasmVerbs.invoke(view(1), view(1), { ...WASM_CALL, deadlineMs: 30_000 }),
  ];
  const filled = fill(12).map((j) => pool.invoke(j.source, j.input, { deadlineMs: 30_000 }));
  await sleep(500);
  const calls: [string, () => Promise<unknown>][] = [
    ["invoke", () => pool.invoke(srcOf(100), view(2 * MiB), { deadlineMs: 30_000 })],
    ["validate", () => pool.validate(srcOf(1000))],
    ["compile", () => pool.wasmVerbs.compile(view(1.5 * MiB), { recompile: false })],
    [
      "wasmInvoke",
      () => pool.wasmVerbs.invoke(view(MiB), view(MiB), { ...WASM_CALL, deadlineMs: 30_000 }),
    ],
  ];
  const out: Record<string, unknown> = {};
  const rest: Promise<unknown>[] = [];
  for (const [name, call] of calls) {
    const before = arrayBuffers();
    const t0 = performance.now();
    const p = call() as Promise<{ ok: boolean; error?: Record<string, unknown> }>;
    // Read before any await: a copy is made in the synchronous part of the call, and no collection can run yet.
    const copied = arrayBuffers() - before;
    const r = (await within(p, 1500)) as { error?: Record<string, unknown> } | symbol;
    const ms = performance.now() - t0;
    rest.push(p);
    out[name] =
      r === PENDING
        ? { settled: false, copied }
        : {
            settled: true,
            copied,
            ms,
            ...refusal(r as { error?: Record<string, unknown> }),
          };
  }
  g.open();
  await Promise.all([...warmBuilds, ...filled, ...rest]); // every call ends: nothing here waits on a deadline
  out.jobsPosted = stats.jobsPosted; // the four calls above that were admitted
  await pool.close();
  console.log(JSON.stringify(out));
} else if (scenario === "dropped") {
  const pool = await warmPool();
  const input = new Uint8Array(8 * MiB).fill(7); // held by this process throughout: the baseline counts it
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error("run with --expose-gc");
  for (let i = 0; i < 3; i++) {
    gc();
    await sleep(20);
  }
  const base = arrayBuffers();
  const hold = parked();
  const call = pool.invoke(PARK, input, { deadlineMs: 30_000, imports: hold.imports });
  await reach(hold.running); // the call is on its worker: the job has been handed over
  // At most 20 attempts, 50 ms apart: the pool's own copy of the input is garbage once the job is handed over.
  let attempts = 0;
  let extra = Number.MAX_SAFE_INTEGER;
  for (; attempts < 20; attempts++) {
    gc();
    extra = arrayBuffers() - base;
    if (extra < MiB) break;
    await sleep(50);
  }
  hold.release();
  const done = await call;
  await pool.close();
  console.log(JSON.stringify({ extra, attempts, ok: done.ok }));
} else {
  throw new Error(`unknown scenario ${scenario}`);
}
