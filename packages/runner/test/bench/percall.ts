// Cost per call: latency, throughput and RSS growth for each way of running a verb. Run by hand:
//   node --expose-gc test/bench/percall.ts [package root]
// A root measures that checkout with this same script, so a base and a change can be compared.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Index from "../../src/index.ts";
import type * as Node from "../../src/node/index.ts";

const root = resolve(process.argv[2] ?? join(import.meta.dirname, "..", ".."));
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with --expose-gc");
const gen = spawnSync(process.execPath, [join(root, "scripts", "ensure-gen.ts")], {
  stdio: "inherit",
});
if (gen.status !== 0) throw new Error(`cannot build gen/ in ${root}`);
const load = (...p: string[]) => import(pathToFileURL(join(root, ...p)).href);
const { createRunner } = (await load("src", "index.ts")) as typeof Index;
const { createPool } = (await load("src", "node", "index.ts")) as typeof Node;

const wasm = { bytes: async (n: string) => new Uint8Array(readFileSync(join(root, "gen", n))) };
const source = "function invoke(i){return i}";
const input = new TextEncoder().encode("hi");
const POOL = 2;
const WARMUP = 20;
const SEQUENTIAL_MS = 4_000;
const THROUGHPUT_MS = 3_000;

type Call = () => Promise<{ ok: boolean; error?: unknown }>;
async function measure(label: string, call: Call, concurrency: number) {
  const one = async () => {
    const r = await call();
    if (!r.ok) throw new Error(`${label}: ${JSON.stringify(r.error)}`);
  };
  for (let i = 0; i < WARMUP; i++) await one();
  gc?.();
  const rss = process.memoryUsage().rss;
  const times: number[] = [];
  for (const end = performance.now() + SEQUENTIAL_MS; performance.now() < end; ) {
    const t = performance.now();
    await one();
    times.push(performance.now() - t);
  }
  let calls = 0;
  const t0 = performance.now();
  const lane = async () => {
    while (performance.now() - t0 < THROUGHPUT_MS) {
      await one();
      calls++;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, lane));
  const rate = (calls * 1000) / (performance.now() - t0);
  gc?.();
  const growth = (process.memoryUsage().rss - rss) / 2 ** 20;
  times.sort((a, b) => a - b);
  const at = (q: number) => (times[Math.ceil(q * times.length) - 1] ?? Number.NaN).toFixed(3);
  console.log(
    `${label}: median ${at(0.5)} ms, p99 ${at(0.99)} ms, ${rate.toFixed(0)} calls/s at ${concurrency}, ` +
      `rss growth ${growth.toFixed(1)} MiB over ${times.length + calls} calls`,
  );
}

const D = { deadlineMs: 30_000 };
const jspi = typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function";
for (const asyncImports of jspi ? [false, true] : [false]) {
  const r = createRunner({ wasm, asyncImports });
  const label = `in-process ${asyncImports ? "JSPI" : "sync"} JS verb`;
  await measure(label, () => r.invoke(source, input, D), 1);
  await r.close();
}

const pool = createPool({ wasm, size: POOL });
try {
  await measure("pool JS verb", () => pool.invoke(source, input, D), POOL);
  const component = readFileSync(join(root, "test", "fixtures", "wasm", "identity.wasm"));
  const c = await pool.wasmVerbs.compile(new Uint8Array(component), { recompile: false });
  if (!c.ok) throw new Error(`cannot compile the fixture: ${JSON.stringify(c.error)}`);
  const call = {
    ...D,
    expectedSha256: c.value.artifactSha256,
    fuel: 100_000_000,
    memoryBytes: 32 * 1024 * 1024,
    imports: { identity: { subject: () => "bench" } },
  };
  await measure("pool wasm verb", () => pool.wasmVerbs.invoke(c.value.artifact, input, call), POOL);
} finally {
  await pool.close();
}
