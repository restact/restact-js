// Scenarios for pool-ceilings.test.ts, each in its own process so a hang fails the parent's timeout.
//   refuse   the pool is at its byte ceiling with calls waiting on a closed cold load; the next call of each of the
//            four kinds is refused, and neither copies its bytes nor posts a job to a worker.
//   burst    a warm idle pool (size 1, maxQueue 1) takes three calls started in one turn; the third is refused
//            before its input is copied.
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
  // A warm pool with maxQueue 1: one call is parked on the worker and one is queued, so the next is over maxQueue.
  // Its 8 MiB input must not be copied before the refusal. Fixed count: one pool, three calls.
  const warm = await warmPool({ maxQueue: 1 });
  const hold = parked();
  const running = warm.invoke(PARK, view(0), { deadlineMs: 30_000, imports: hold.imports });
  await reach(hold.running);
  const queued = warm.invoke(srcOf(100), view(1000), { deadlineMs: 30_000 });
  await sleep(200); // the queued call has taken its place
  const before = arrayBuffers();
  const over = warm.invoke(srcOf(100), view(8 * MiB), {
    deadlineMs: 30_000,
  }) as Promise<{ ok: boolean; error?: Record<string, unknown> }>;
  const copied = arrayBuffers() - before; // read before any await, as above
  const w = (await within(over, 1500)) as { error?: Record<string, unknown> } | symbol;
  out.warmQueue =
    w === PENDING ? { settled: false, copied } : { settled: true, copied, ...refusal(w as never) };
  hold.release();
  await Promise.all([running, queued, over]);
  await warm.close();
  console.log(JSON.stringify(out));
} else if (scenario === "burst") {
  // Fixed count: one pool, three calls, each with an 8 MiB input, started with no await between them.
  const pool = await warmPool({ maxQueue: 1 });
  const calls: Promise<{ ok: boolean; error?: Record<string, unknown> }>[] = [];
  const copied: number[] = [];
  for (let i = 0; i < 3; i++) {
    const before = arrayBuffers();
    calls.push(
      pool.invoke(srcOf(100), view(8 * MiB), { deadlineMs: 30_000 }) as (typeof calls)[number],
    );
    copied.push(arrayBuffers() - before); // read before any await: the copy is made in the synchronous part
  }
  const settled = await Promise.all(calls.map((c) => within(c, 20_000)));
  const out = settled.map((r, i) =>
    r === PENDING
      ? { settled: false, copied: copied[i] }
      : {
          settled: true,
          copied: copied[i],
          ok: (r as { ok: boolean }).ok,
          ...refusal(r as { error?: Record<string, unknown> }),
        },
  );
  await pool.close();
  console.log(JSON.stringify(out));
} else if (scenario === "dropped") {
  const pool = await warmPool();
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error("run with --expose-gc");
  for (let i = 0; i < 3; i++) {
    gc();
    await sleep(20);
  }
  // The baseline is taken before the input exists, and this process keeps no reference to it after the call starts:
  // whatever is still reachable is the pool's.
  const base = arrayBuffers();
  const hold = parked();
  const start = () =>
    pool.invoke(PARK, new Uint8Array(8 * MiB).fill(7), {
      deadlineMs: 30_000,
      imports: hold.imports,
    });
  const call = start();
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
