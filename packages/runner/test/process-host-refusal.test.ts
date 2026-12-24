// Hosts that must refuse, and what a slot uid may do (ADR 0024 slice 8, task 4). Each test has its own gate and runs on a
// GitHub-hosted runner, by the approved lines of .github/workflows/ci.yml: 8.H01 on a host made to refuse, 8.H02 on a
// root host, 8.K04 under the uid preset's capabilities.
//
// Bounds: one pool start of one child that must be refused, or two short setpriv commands under a 10 s limit each.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createProcessPool } from "../src/node/process/pool.ts";
import {
  ProcessPoolRefusedError,
  REFUSAL_CODES,
  type RefusalCode,
} from "../src/process/refusals.ts";
import { slotArgv } from "../src/process/uid.ts";
import { MIN_MEMORY } from "./process-contract-helpers.ts";
import { holdersOfRange, needUid, noneOf, SLOTS, until } from "./process-uid-helpers.ts";

const EXPECTED = process.env.RESTACT_EXPECT_REFUSAL;
const EXPECT_SKIP =
  process.platform !== "linux" || EXPECTED === undefined
    ? "set RESTACT_EXPECT_REFUSAL to a refusal code, on a Linux host that must refuse with it"
    : false;
const ROOT_SKIP =
  process.getuid?.() === 0 && process.env.RESTACT_UID === "1" && process.env.RESTACT_BWRAP === "1"
    ? false
    : "needs uid 0, RESTACT_UID=1 and RESTACT_BWRAP=1: a root host on a runner";
const UID_SKIP =
  process.platform === "linux" && process.env.RESTACT_UID === "1"
    ? false
    : "set RESTACT_UID=1: this test starts setpriv as a slot uid, in a container or a CI job only";

function children(): number[] {
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "latin1");
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === process.pid)
        out.push(Number(name));
    } catch {
      // gone between the listing and the read
    }
  }
  return out;
}

// The default preset must reject. A pool that starts is closed, so a failure leaves nothing running.
async function refusedPool(): Promise<ProcessPoolRefusedError> {
  const before = children();
  let error: unknown;
  try {
    const pool = await createProcessPool({
      memoryLimitBytes: MIN_MEMORY,
      size: 1,
      maxProcesses: 1,
    });
    await pool.close();
    assert.fail("the pool started on a host that must refuse it");
  } catch (e) {
    error = e;
  }
  assert.ok(error instanceof ProcessPoolRefusedError, String(error));
  const extra = () => children().filter((p) => !before.includes(p));
  await until(() => (extra().length === 0 ? true : undefined), 1_000, "no child of the pool");
  return error;
}

test("8.H01 a host that must refuse gives that code first and leaves no process", {
  skip: EXPECT_SKIP,
  timeout: 45_000,
}, async () => {
  assert.ok(
    REFUSAL_CODES.includes(EXPECTED as RefusalCode),
    `RESTACT_EXPECT_REFUSAL is not a refusal code: ${EXPECTED}`,
  );
  const error = await refusedPool();
  assert.equal(error.code, EXPECTED, error.message);
  assert.equal(error.refusals[0]?.code, EXPECTED, error.message);
  // A Raw line, the host's own words, may follow the Docs line.
  const lines = error.message.split("\n").filter((l) => !l.startsWith("Raw: "));
  assert.match(lines.at(-1) ?? "", /^Docs: docs\/process-executor\.md#[a-z-]+$/, error.message);
});

// The control is the ci job, where the same options start for a host that is not root.
test("8.H02 a root host is refused the bubblewrap preset by the privilege attempts alone", {
  skip: ROOT_SKIP,
  timeout: 45_000,
}, async (t) => {
  needUid();
  const error = await refusedPool();
  const codes = error.refusals.map((r) => r.code);
  assert.ok(codes.length > 0, error.message);
  assert.deepEqual(
    codes.filter((c) => c !== "reach-core-pattern" && c !== "reach-dev-null-owner"),
    [],
    error.message,
  );
  // Which attempt fired is recorded: a read-only /proc/sys may keep the first one quiet.
  t.diagnostic(`refused by ${codes.join(", ")}`);
});

// ADR 0024 wants the exit recorded, whichever it is: AppArmor may allow the namespace and deny its capabilities.
test("8.K04 unshare -U as a slot uid ends, and its exit is recorded", {
  skip: UID_SKIP,
  timeout: 30_000,
}, async (t) => {
  const base = needUid();
  assert.deepEqual(holdersOfRange(base, SLOTS + 1), [], "the range is empty before");
  const asSlot = (...command: string[]) => {
    const argv = [...slotArgv(base), ...command];
    return spawnSync(argv[0] as string, argv.slice(1), {
      env: {},
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
  };
  // The control: the same start runs a program, so an exit below is unshare's and not setpriv's refusal.
  const control = asSlot("/usr/bin/true");
  assert.equal(control.error, undefined);
  assert.equal(control.status, 0, control.stderr);
  const r = asSlot("/usr/bin/unshare", "-U", "/usr/bin/true");
  assert.equal(r.error, undefined);
  assert.equal(r.signal, null, `unshare did not end by itself: ${r.stderr}`);
  assert.equal(typeof r.status, "number");
  t.diagnostic(`unshare -U as uid ${base}: exit ${r.status} ${r.stderr.trim()}`);
  await until(noneOf(base, SLOTS + 1), 1_000, "the range to clear");
});
