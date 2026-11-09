// Runs one pool scenario in a child process and prints a JSON result. A regression (an unkilled loop, a
// worker that keeps the process alive) must fail the parent's timeout, not hang the test runner.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { bytes, verb } from "../invoke-helpers.ts";

const scenario = process.argv[2];

// Scenarios that replace worker_threads.Worker. This must happen before src/node is imported, so the pool
// sees the patched class; syncBuiltinESMExports makes the ESM named export follow the CJS object.
const PATCHED = ["tooLarge", "startFail", "ctorThrow"];
const stats = { spawned: 0, posted: 0 };
if (PATCHED.includes(scenario ?? "")) {
  const wt = createRequire(import.meta.url)(
    "node:worker_threads",
  ) as typeof import("node:worker_threads");
  const Real = wt.Worker;
  class Patched extends Real {
    constructor(
      file: ConstructorParameters<typeof Real>[0],
      o?: ConstructorParameters<typeof Real>[1],
    ) {
      stats.spawned++;
      if (scenario === "ctorThrow") throw new Error("Worker constructor failed");
      // A worker whose boot code throws: it dies before it can serve a call.
      if (scenario === "startFail") super("throw new Error('boot failed')", { eval: true });
      else super(file, o);
    }
    override postMessage(...a: Parameters<InstanceType<typeof Real>["postMessage"]>) {
      stats.posted++;
      super.postMessage(...a);
    }
  }
  (wt as { Worker: unknown }).Worker = Patched;
  syncBuiltinESMExports();
}
const { makePool } = await import("../pool-helpers.ts");
// An async onLog that rejects: an embedder's sink bug that must not take the process down.
// Patched scenarios build their own pools below.
const pool = PATCHED.includes(scenario ?? "")
  ? (undefined as never)
  : await makePool(
      scenario === "asyncOnLog"
        ? {
            onLog: async () => {
              throw new Error("sink rejected");
            },
          }
        : {},
    );
const quick = () => pool.invoke(verb("return 'up'"), bytes(""), { deadlineMs: 20_000 });
if (!PATCHED.includes(scenario ?? "")) {
  await quick(); // warm: a cold first call spends its deadline on the build
  await new Promise((r) => setTimeout(r, 1000));
}

if (scenario === "tooLarge") {
  // Each refusal on a fresh pool: nothing may be spawned or posted to a worker for an oversized payload.
  const big = new Uint8Array(12 * 1024 * 1024 + 1);
  const src = `${"a".repeat(256 * 1024 + 1)}`;
  const calls: [string, (p: typeof pool) => Promise<{ ok: boolean; error?: unknown }>][] = [
    ["input", (p) => p.invoke(verb("return 1"), big, { deadlineMs: 20_000 })],
    ["invokeSource", (p) => p.invoke(src, bytes(""), { deadlineMs: 20_000 })],
    ["validateSource", (p) => p.validate(src)],
  ];
  const out: Record<string, unknown> = {};
  for (const [name, call] of calls) {
    const p = await makePool();
    const before = { ...stats };
    const o = await call(p);
    const e = o.ok ? undefined : (o.error as { code: string; minted: boolean });
    out[name] = {
      code: e?.code ?? "ok",
      minted: e?.minted,
      spawned: stats.spawned - before.spawned,
      posted: stats.posted - before.posted,
    };
    await p.close();
  }
  console.log(JSON.stringify(out));
} else if (scenario === "startFail") {
  // Workers that die at boot: the call fails once and nothing keeps respawning them afterwards.
  const p = await makePool();
  const o = await p.invoke(verb("return 1"), bytes(""), { deadlineMs: 20_000 });
  const first = stats.spawned;
  await new Promise((r) => setTimeout(r, 2000));
  console.log(JSON.stringify({ code: o.ok ? "ok" : o.error.code, first, after: stats.spawned }));
  await p.close();
} else if (scenario === "ctorThrow") {
  // new Worker throws synchronously (resource limits, bad options): a failed call, not a dead process.
  const p = await makePool();
  const o = await p.invoke(verb("return 1"), bytes(""), { deadlineMs: 5000 });
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      minted: !o.ok && o.error.minted,
      spawned: stats.spawned,
    }),
  );
  await p.close();
} else if (scenario === "loop") {
  const gaps: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
  }, 10);
  const t0 = performance.now();
  const o = await pool.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 300 });
  const ms = performance.now() - t0;
  clearInterval(timer);
  const next = await quick();
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      minted: !o.ok && o.error.minted,
      ms,
      ticks: gaps.length,
      maxGap: Math.max(0, ...gaps),
      nextOk: next.ok,
    }),
  );
  await pool.close();
} else if (scenario === "close") {
  // An in-flight loop, then close(): the loop must still end at its deadline and the process must exit by itself.
  const inflight = pool.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 300 });
  await new Promise((r) => setTimeout(r, 50));
  const closing = pool.close();
  const after = await pool.invoke(verb("return 1"), bytes(""), { deadlineMs: 5000 });
  const [o] = await Promise.all([inflight, closing]);
  console.log(
    JSON.stringify({
      inflight: o.ok ? "ok" : o.error.code,
      after: after.ok ? "ok" : after.error.code,
    }),
  );
  // No process.exit: live workers or handles would keep the event loop, and the parent's timeout fails.
} else if (scenario === "asyncOnLog") {
  const o = await pool.invoke(verb("console.log('hi'); return 'x'"), bytes(""), {
    deadlineMs: 20_000,
  });
  await new Promise((r) => setTimeout(r, 300)); // a rejection surfaces on a later tick
  console.log(JSON.stringify({ code: o.ok ? "ok" : o.error.code }));
  await pool.close();
} else if (scenario === "getter" || scenario === "proxy" || scenario === "proxyTarget") {
  // Embedder objects whose property access throws: a host-error, never a crash of this process.
  const boom = () => {
    throw new Error("embedder bug");
  };
  const imports =
    scenario === "getter"
      ? {
          get object(): Record<string, unknown> {
            return boom();
          },
        }
      : scenario === "proxy"
        ? (new Proxy({}, { get: boom, has: boom, ownKeys: boom }) as never)
        : { object: new Proxy({}, { get: boom, has: boom, ownKeys: boom }) };
  const o = await pool.invoke(verb("obj.get('k'); return 'x'"), bytes(""), {
    deadlineMs: 20_000,
    imports,
  });
  const next = await quick();
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      minted: !o.ok && o.error.minted,
      nextOk: next.ok,
    }),
  );
  await pool.close();
} else {
  throw new Error(`unknown scenario ${scenario}`);
}
