// 8.X06's host: one real pool, size 2 and maxProcesses 2, with two verbs that loop, for the test to SIGKILL.
// Usage: host.ts <bubblewrap|uid> <deadline ns on the monotonic clock, at most 60 s away>. It starts real children,
// so only process-destructive.test.ts runs it, on a GitHub-hosted runner.

const MAX_LIFE_NS = 60_000_000_000n;
const MIB = 1_048_576;

const say = (line: string): void => void process.stdout.write(`${line}\n`);
function refuse(why: string): never {
  say(`refuse ${why}`);
  process.exit(2);
}

if (process.env.RESTACT_DESTRUCTIVE !== "1") refuse("not-destructive");
const [preset, text = ""] = process.argv.slice(2);
if (preset !== "uid" && preset !== "bubblewrap") refuse("preset");
if (!/^[0-9]{1,20}$/.test(text)) refuse("deadline-absent");
const left = BigInt(text) - process.hrtime.bigint();
if (left <= 0n) refuse("deadline-passed");
if (left > MAX_LIFE_NS) refuse("deadline-too-far");
const end = performance.now() + Number(left / 1_000_000n);
const remaining = (): number => Math.max(0, end - performance.now());

// Set before anything starts, so a start that hangs ends too. The verbs run in children and cannot hold this timer up.
setTimeout(() => process.exit(3), remaining());

const { createProcessPool } = await import("../../../../src/node/process/pool.ts");
const pool = await createProcessPool({
  ...(preset === "uid" ? { launcher: "uid", uidBase: 300000 } : {}),
  size: 2,
  maxProcesses: 2,
  memoryLimitBytes: 896 * MIB,
});
// Ahead of the hard end, so a host nobody killed leaves through the pool's own close.
setTimeout(() => void pool.close().finally(() => process.exit(0)), remaining() - 3_000);
// Each verb logs once and then loops, so its log line says it is running: the test waits for both before the kill.
for (let i = 0; i < 2; i++)
  void pool
    .invoke("function invoke(input) { console.log('a'); for (;;) {} }", new Uint8Array(), {
      deadlineMs: Math.max(0, remaining() - 5_000),
      onLog: () => say(`log ${i}`),
    })
    .then((o) => say(`settled ${o.ok ? "ok" : o.error.code}`));
say("up");
