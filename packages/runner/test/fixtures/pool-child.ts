// Runs one pool scenario in a child process and prints a JSON result. A regression (an unkilled loop, a
// worker that keeps the process alive) must fail the parent's timeout, not hang the test runner.
import { bytes, verb } from "../invoke-helpers.ts";
import { makePool } from "../pool-helpers.ts";

const scenario = process.argv[2];
const pool = await makePool();
const quick = () => pool.invoke(verb("return 'up'"), bytes(""), { deadlineMs: 20_000 });
await quick(); // warm: a cold first call spends its deadline on the build
await new Promise((r) => setTimeout(r, 1000));

if (scenario === "loop") {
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
} else {
  throw new Error(`unknown scenario ${scenario}`);
}
