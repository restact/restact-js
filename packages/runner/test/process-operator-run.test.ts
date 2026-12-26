// A pool under an operator's own launcher (ADR 0024 sections 1, 4 and 8, slice 6d, task 5). The names are the plan's
// 6d.R01 to 6d.R07 and 6d.L01; 6d.R08 to 6d.R12 are fixed on top of the plan (6d.R06 is in process-pool.test.ts).
//
// 6d.R05, R07 to R10 and R12 start no child. 6d.R01 to R04 and R11 are B2: real idle or looping children, one at a time,
// under session.sh, with a canned proof. 6d.L01 starts a real pool and is B3 (RESTACT_PROOF_LIVE=1): CI runs it.
// Every test ends what it started in a finally, by the ids of its own children and by groups it started itself.
//
// The plan does not fix these seams, which the tests need:
//  - operatorRuntime({ end?, env, floor, runEnd?, readFloorHost? }) answers the PresetRuntime.
//  - PoolDeps gains readFloorHost(): FloorHost | Refusal, used for each child's floorSkips and for its judgement.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import type { PendingEvent } from "../src/events.ts";
import type { FloorHost } from "../src/node/process/operator.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { encodeHello, PROTOCOL_VERSION } from "../src/process/frames.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { parseStat } from "../src/process/procfs.ts";
import type { ContainmentProof } from "../src/process/proof.ts";
import type { Executor, ExecutorFactory } from "../src/scheduler.ts";
import { bytes, verb } from "./invoke-helpers.ts";
import { fakeClock, fakeSpawned, micro, tick } from "./process-helpers.ts";
import {
  holders,
  hostFacts,
  killHolders,
  LINUX,
  launcherPath,
  show,
  sleep,
} from "./process-proof-helpers.ts";
import { fakeFactory, flush } from "./scheduler-helpers.ts";

const UNGATED = { skip: LINUX, timeout: 60_000 };
const LIVE =
  LINUX !== false
    ? LINUX
    : process.env.RESTACT_PROOF_LIVE === "1"
      ? false
      : "set RESTACT_PROOF_LIVE=1: this test starts a real pool, which runs the growing proof";
const MIN_MEMORY = 939_524_096; // 896 MiB
const SESSION = launcherPath("session.sh");
const END_BY_ID = launcherPath("end-by-id.sh");
const SECRET = "s3cr3t-launcher-env-value";

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-oprun-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let files = 0;
const fresh = (name: string): string => join(scratch, String(files++) + "-" + name);
function script(body: string): string {
  const path = fresh("script.sh");
  writeFileSync(path, "#!/bin/sh\n" + body);
  chmodSync(path, 0o755);
  return path;
}
const lines = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

async function until(f: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!f()) {
    assert.ok(Date.now() < deadline, what + " within " + String(ms) + " ms");
    await sleep(10);
  }
}

// ---- the modules under test, loaded inside each test ----------------------------------------------------------------

type Outcome = { ok: boolean; error?: { code: string } };
type Pool = {
  containment: Record<string, unknown> & { notContained: readonly string[] };
  executors: { lost: number };
  invoke(s: string, i: Uint8Array, o: Record<string, unknown>): Promise<Outcome>;
  close(): Promise<void>;
};
type Deps = Record<string, unknown>;
async function startPool(options: unknown, deps: Deps): Promise<Pool> {
  const m = (await import("../src/node/process/pool.ts")) as unknown as {
    startPool(o: unknown, i: object, d: Deps, mode: "plain"): Promise<Pool>;
  };
  return m.startPool(options, { extraReachTargets: [] }, deps, "plain");
}

type Runtime = Record<string, unknown>;
async function operatorRuntime(o: Record<string, unknown>): Promise<Runtime> {
  const m = (await import("../src/node/process/operator.ts")) as unknown as {
    operatorRuntime?: (o: Record<string, unknown>) => Runtime;
  };
  assert.equal(typeof m.operatorRuntime, "function", "operator.ts exports operatorRuntime");
  return (m.operatorRuntime as (o: Record<string, unknown>) => Runtime)(o);
}

const proofOf = (reach: "tested" | "floor"): ContainmentProof => ({
  reach,
  dataLimitBytes: 1_073_741_824,
  control: { reachedBytes: 1 },
  growers: [{ reachedBytes: 1 }, { reachedBytes: 1 }],
  ended: { count: 3, slowestMs: 5 },
  host: { pid: process.pid, pidNamespace: "pid:[4026531836]", oomGroup: false },
});

// ---- a pool over real children -------------------------------------------------------------------------------------

type Child = { sp: Spawned; writes: number; kills: number; atSpawn: number };

async function poolRig(o: {
  end?: readonly string[];
  env?: Record<string, string>;
  deps?: Deps;
  atSpawn?: () => number;
}) {
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  const children: Child[] = [];
  const events: PendingEvent[] = [];
  const spawn = (spec: SpawnSpec): Spawned => {
    const real = spawnChild(spec);
    const c: Child = { sp: real, writes: 0, kills: 0, atSpawn: o.atSpawn?.() ?? 0 };
    children.push(c);
    return {
      ...real,
      write: (b: Uint8Array) => {
        c.writes++;
        real.write(b);
      },
      killGroup: () => {
        c.kills++;
        return real.killGroup();
      },
    };
  };
  const deps: Deps = {
    prove: async () => proofOf("floor"),
    createProcessFactory: (i: Parameters<typeof createProcessFactory>[0]): ExecutorFactory =>
      createProcessFactory({ ...i, spawn }),
    ...o.deps,
  };
  const options = {
    trustedLauncher: true,
    uncontained: true,
    memoryLimitBytes: MIN_MEMORY,
    size: 1,
    maxProcesses: 1,
    launcher: {
      argv: [SESSION],
      end: o.end ?? [END_BY_ID, "{id}"],
      ...(o.env === undefined ? {} : { env: o.env }),
    },
    onEvent: (e: PendingEvent) => void events.push(e),
  };
  const stop = async (p: Pool | undefined): Promise<void> => {
    const closing = p?.close();
    for (const c of children) {
      c.sp.killGroup();
      await killHolders(c.sp.id);
    }
    await Promise.race([closing, sleep(5_000)]);
    // A spare spawned while the pool was closing is ended too.
    for (const c of children) await killHolders(c.sp.id);
  };
  return { options, deps, children, events, stop };
}

const goneIn1s = (c: Child, what: string): Promise<void> =>
  until(() => holders(c.sp.id).length === 0, 1_000, what + ": the child is gone");
const call = (p: Pool, source: string, deadlineMs = 20_000): Promise<Outcome> =>
  p.invoke(verb(source), bytes("x"), { deadlineMs });
const codeOf = (o: Outcome): string => (o.ok ? "ok" : String(o.error?.code));

test(
  "6d.R01 B2, 1 child at a time: under session.sh and end-by-id.sh a run is ok, a loop is timeout, each child is gone within 1 s and the slot is used again",
  UNGATED,
  async () => {
    const r = await poolRig({});
    let p: Pool | undefined;
    try {
      p = await startPool(r.options, r.deps);
      for (const [source, deadlineMs, want] of [
        ["return input", 20_000, "ok"],
        ["for (;;) {}", 1_500, "timeout"],
        ["return input", 20_000, "ok"],
      ] as const) {
        assert.equal(codeOf(await call(p, source, deadlineMs)), want, show(r.events));
        const served = r.children.filter((c) => c.writes > 0).at(-1);
        assert.ok(served, "the spawn seam fired and a job was written");
        await goneIn1s(served, want);
        // The command ended it: a group kill would not have reached a child that left the group.
        assert.equal(served.kills, 0, want + ": no group kill");
      }
      assert.equal(r.children.filter((c) => c.writes > 0).length, 3, "three children served");
      assert.equal(p.executors.lost, 0);
    } finally {
      await r.stop(p);
    }
  },
);

test(
  "6d.R02 B2, 1 child at a time: an end that fails twice is two end-rerun events end-failed, and the slot is held until the third",
  UNGATED,
  async () => {
    const count = fresh("count");
    const end = script(
      'echo x >>"$1"\nn=$(/usr/bin/wc -l <"$1")\n[ "$n" -le 2 ] && exit 1\nexec "' +
        END_BY_ID +
        '" "$2"\n',
    );
    const r = await poolRig({ end: [end, count, "{id}"], atSpawn: () => lines(count).length });
    let p: Pool | undefined;
    try {
      p = await startPool(r.options, r.deps);
      assert.equal(codeOf(await call(p, "for (;;) {}", 1_500)), "timeout", show(r.events));
      await until(() => r.children.length >= 2, 10_000, "the slot is used again");
      assert.ok((r.children[1] as Child).atSpawn >= 3, "the slot was held until the third end");
      await goneIn1s(r.children[0] as Child, "after the third end");
      const failed = r.events.filter(
        (e) => e.kind === "end-rerun" && e.classification === "end-failed",
      );
      assert.equal(failed.length, 2, show(r.events));
      assert.equal(p.executors.lost, 0);
    } finally {
      await r.stop(p);
    }
  },
);

test(
  "6d.R02 B2, 1 child: an end that exits 0 and does nothing is child-left, then the slot is lost, and no env value is in an event",
  UNGATED,
  async () => {
    const r = await poolRig({ end: ["/usr/bin/true", "{id}"], env: { TOKEN: SECRET } });
    let p: Pool | undefined;
    try {
      p = await startPool(r.options, r.deps);
      // The call is aborted, not timed out: the child's own deadline starts when it gets the job, so after a host
      // timeout the loop can end by itself before the slot is judged lost.
      const stop = new AbortController();
      const pending = p.invoke(verb("for (;;) {}"), bytes("x"), {
        deadlineMs: 30_000,
        signal: stop.signal,
      });
      await until(() => (r.children[0]?.writes ?? 0) > 0, 20_000, "the child has its job");
      stop.abort();
      assert.equal(codeOf(await pending), "timeout", show(r.events));
      await until(() => p?.executors.lost === 1, 10_000, "the slot is lost");
      const first = r.events.find((e) => e.kind === "end-rerun");
      assert.equal(first?.classification, "child-left", show(r.events));
      assert.ok(holders((r.children[0] as Child).sp.id).length > 0, "the child still runs");
      assert.equal(r.children.length, 1, "a lost slot spawns nothing");
      assert.doesNotMatch(show(r.events), new RegExp(SECRET));
      assert.doesNotMatch(show(p.containment), new RegExp(SECRET));
    } finally {
      await r.stop(p);
    }
  },
);

test(
  "6d.R03 B2, 1 child: after close() the end runs on, and the host process exits though end hangs",
  UNGATED,
  async () => {
    const log = fresh("hung");
    const hang = script('echo $$ >>"$1"\nexec /bin/sleep 30\n');
    const url = (p: string): string => JSON.stringify(new URL(p, import.meta.url).href);
    const host = fresh("host.mjs");
    writeFileSync(
      host,
      [
        "import { existsSync } from 'node:fs';",
        "import { startPool } from " + url("../src/node/process/pool.ts") + ";",
        "import { createProcessFactory } from " + url("../src/node/process/executor.ts") + ";",
        "import { spawnChild } from " + url("../src/node/process/spawn.ts") + ";",
        "import { bytes, verb } from " + url("./invoke-helpers.ts") + ";",
        "const spawn = (s) => { const sp = spawnChild(s); console.log('child ' + sp.id); return sp; };",
        "const p = await startPool(" +
          JSON.stringify({
            trustedLauncher: true,
            uncontained: true,
            memoryLimitBytes: MIN_MEMORY,
            size: 1,
            maxProcesses: 1,
            launcher: { argv: [SESSION], end: [hang, log, "{id}"] },
          }) +
          ", { extraReachTargets: [] }, { prove: async () => (" +
          JSON.stringify(proofOf("floor")) +
          "), createProcessFactory: (i) => createProcessFactory({ ...i, spawn }) }, 'plain');",
        "const o = await p.invoke(verb('return input'), bytes('x'), { deadlineMs: 20000 });",
        "console.log('call ' + o.ok);",
        "while (!existsSync(" +
          JSON.stringify(log) +
          ")) await new Promise((r) => setTimeout(r, 10));",
        "void p.close();",
        "console.log('closing');",
      ].join("\n"),
    );
    let out = "";
    try {
      const began = Date.now();
      const x = spawnSync(process.execPath, [host], { encoding: "utf8", timeout: 20_000 });
      const ms = Date.now() - began;
      out = x.stdout;
      assert.equal(x.status, 0, "the host: " + x.stderr + out);
      assert.match(out, /^call true$/m);
      assert.match(out, /^closing$/m);
      assert.ok(ms < 9_000, "the host waited for the end's bound: " + String(ms) + " ms");
      const pid = Number(lines(log)[0]);
      assert.ok(pid > 1, "the end was started");
      assert.doesNotThrow(() => process.kill(-pid, 0), "the end runs on");
    } finally {
      for (const l of lines(log)) {
        const pid = Number(l);
        if (!Number.isInteger(pid) || pid <= 1) continue;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Gone already.
        }
      }
      for (const m of out.matchAll(/^child ([0-9a-f]+)$/gm)) await killHolders(m[1] as string);
    }
  },
);

// One call on a pool whose floor refuses its child: no job is written, and the one event says so.
async function refusedByFloor(deps: Deps): Promise<void> {
  const r = await poolRig({ env: { TOKEN: SECRET }, deps });
  let p: Pool | undefined;
  try {
    p = await startPool(r.options, r.deps);
    const o = await call(p, "return input");
    assert.equal(codeOf(o), "unavailable", show(r.events));
    const failures = r.events.filter((e) => /^(reach|start)-failed$/.test(e.kind));
    assert.deepEqual(
      failures.map((e) => [e.kind, e.classification, e.security, e.slot]),
      [["reach-failed", "launcher-floor", true, 0]],
      show(r.events),
    );
    assert.ok(r.children.length >= 1, "the spawn seam fired");
    assert.equal(
      r.children.reduce((n, c) => n + c.writes, 0),
      0,
      "a job was written to a refused child",
    );
    assert.doesNotMatch(show([r.events, o]), new RegExp(SECRET));
  } finally {
    await r.stop(p);
  }
}

test(
  "6d.R04 B2, 1 child: a child the floor refuses at run time is reach-failed, security true, and gets no job",
  UNGATED,
  async () => {
    assert.match(readFileSync("/proc/self/status", "utf8"), /^NoNewPrivs:\s+0$/m, "precondition");
    let reads = 0;
    // The host is stricter than any child it can start, so the real child breaks the floor.
    await refusedByFloor({
      readFloorHost: (): FloorHost => {
        reads++;
        return {
          own: {
            uids: [1000, 1000, 1000, 1000],
            capPrm: 0n,
            noNewPrivs: 1,
            uidMap: [{ inside: 0, outside: 0, count: 4294967295 }],
          },
          skips: [],
        };
      },
    });
    assert.ok(reads >= 1, "the host was read through the seam");
  },
);

test(
  "6d.R11 B2, 1 child: the judgement reads the child's ns/mnt, and a refused read is launcher-floor",
  UNGATED,
  async () => {
    const real = fs.readlinkSync;
    let refused = 0;
    const mocked = mock.method(fs, "readlinkSync", ((path: unknown, ...rest: unknown[]) => {
      if (/^\/proc\/[0-9]+\/ns\/mnt$/.test(String(path))) {
        refused++;
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return (real as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readlinkSync);
    syncBuiltinESMExports();
    try {
      await refusedByFloor({});
      assert.ok(refused >= 1, "the ns/mnt link was not read");
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

// ---- 6d.R10: the floor's skips are read for each child --------------------------------------------------------------

test("6d.R10 pure: each child's spawn spec holds floorSkips from a fresh read of the host, under the floor alone", async () => {
  for (const uncontained of [true, false]) {
    let skips: string[] = ["core-pattern"];
    let reads = 0;
    let input: { spec(slot: number): SpawnSpec } | undefined;
    const fake = fakeFactory({});
    const p = await startPool(
      {
        trustedLauncher: true,
        uncontained,
        memoryLimitBytes: MIN_MEMORY,
        launcher: { argv: ["/usr/bin/env"] },
      },
      {
        prove: async () => proofOf(uncontained ? "floor" : "tested"),
        readFloorHost: () => {
          reads++;
          return { own: {}, skips };
        },
        createProcessFactory: (i: { spec(slot: number): SpawnSpec }) => {
          input = i;
          return fake;
        },
      },
    );
    try {
      assert.ok(input, "the factory was built");
      const first = input.spec(0);
      skips = ["dev-null-owner"];
      const second = input.spec(0);
      assert.equal(first.mode, uncontained ? "floor" : "test");
      if (uncontained) {
        assert.deepEqual(first.floorSkips, ["core-pattern"]);
        assert.deepEqual(second.floorSkips, ["dev-null-owner"], "kept from an earlier read");
      } else {
        assert.equal(second.floorSkips, undefined);
        assert.equal(reads, 0, "the host's floor is not read under the reach test");
      }
    } finally {
      for (const e of fake.execs) if (e.busy) e.done();
      await flush();
      await p.close();
    }
  }
});

// ---- 6d.R05: the report --------------------------------------------------------------------------------------------

const OPERATOR_LINES = [
  "The network is not tested: an escaped verb has what the launcher leaves open.",
  "Other children, processes that outlive the call, and the host's other files and processes are not tested.",
  "An escaped verb can exhaust the host's memory: each process has its own data limit, no task limit applies, and shared memory is not counted.",
  "An escaped verb may read the launcher's env, in /proc/1/environ for one: put no secret in it.",
  "Cgroup files that the child can write are not tested.",
  "The launcher's programs, and the /bin/sh, env, cat, readlink and libraries inside it, are trusted; startup does not check who can write them.",
  "Where end exits 0 while a process of the child runs, that process keeps running after the call.",
  "No filter on system calls is tested: a kernel bug is open to an escaped verb.",
];

test("6d.R05 pure: the report of an operator's launcher says operator, none, test or floor, and what is not contained", async () => {
  const { NOT_CONTAINED } = (await import("../src/process/report.ts")) as unknown as {
    NOT_CONTAINED: Record<string, readonly string[]>;
  };
  assert.deepEqual(NOT_CONTAINED["operator"], OPERATOR_LINES);
  for (const l of OPERATOR_LINES) {
    assert.ok(/^[\x20-\x7e]*$/.test(l) && Buffer.byteLength(l) <= 256, l);
  }
  for (const uncontained of [false, true]) {
    const fake = fakeFactory({});
    const p = await startPool(
      {
        trustedLauncher: true,
        uncontained,
        memoryLimitBytes: MIN_MEMORY,
        launcher: { argv: ["/usr/bin/env"], env: { TOKEN: SECRET } },
      },
      {
        prove: async () => proofOf(uncontained ? "floor" : "tested"),
        createProcessFactory: () => fake,
      },
    );
    try {
      const c = p.containment;
      assert.equal(c["preset"], "operator");
      assert.equal(c["presetVersion"], "none");
      assert.equal(c["reach"], uncontained ? "floor" : "test");
      assert.equal(c["uncontained"], uncontained);
      assert.equal(Object.hasOwn(c, "uidRange"), false);
      assert.deepEqual(c["limits"], { memoryLimitBytes: MIN_MEMORY, stackBytes: 8_388_608 });
      const added = c.notContained.filter((l) => !OPERATOR_LINES.includes(l));
      assert.equal(c.notContained.length, OPERATOR_LINES.length + (uncontained ? 1 : 0));
      if (uncontained) assert.match(added.join(), /reach test did not run/i);
      assert.doesNotMatch(show(c), new RegExp(SECRET));
    } finally {
      for (const e of fake.execs) if (e.busy) e.done();
      await flush();
      await p.close();
    }
  }
});

// ---- the runtime over a fake child, a fake clock and a fake runEnd --------------------------------------------------

// Above the kernel's highest pid_max, so no process of the machine is the one that was found.
const FOUND = { pid: 4_194_305, startTime: 424_242n };
const HELLO_PID = 7;

type RunEndCall = { left: Set<number>; signal: AbortSignal; afterExit: boolean };
type Answer = "ok" | "fail" | "hang" | "not-started";

async function runtimeRig(o: { found?: typeof FOUND; answers?: (n: number) => Answer } = {}) {
  const calls: RunEndCall[] = [];
  let exitedNow = (): boolean => false;
  let hung = 111;
  // As the real runEnd does: two left commands make it full, and a hung one is left at the abort.
  const runEnd = (r: { left: Set<number>; id: string }, signal: AbortSignal): Promise<unknown> => {
    const n = calls.length;
    calls.push({ left: r.left, signal, afterExit: exitedNow() });
    if (r.left.size >= 2) return Promise.resolve({ k: "full" });
    const a = o.answers?.(n) ?? "ok";
    if (a === "not-started") return Promise.resolve({ k: "not-started", errno: "ENOENT" });
    if (a === "hang") {
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          const pid = hung;
          hung += 111;
          r.left.add(pid);
          resolve({ k: "left", pid });
        });
      });
    }
    return Promise.resolve({
      k: "exited",
      code: a === "ok" ? 0 : 1,
      signal: null,
      startedAtMs: 0,
      atMs: 0,
      stderrHead: "",
    });
  };
  const runtime = await operatorRuntime({
    end: ["/usr/bin/true", "{id}"],
    env: {},
    floor: false,
    runEnd,
  });
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const clk = fakeClock();
  const events: PendingEvent[] = [];
  let next: ReturnType<typeof fakeSpawned> | undefined;
  const factory = createProcessFactory({
    spec: () =>
      ({
        launcher: { prefix: [], node: host.node, root: host.root },
        host,
        mode: "skip",
        dataBytes: MIN_MEMORY,
        extraDescriptor: false,
      }) as SpawnSpec,
    pin: host.pin,
    integrity: host.integrity,
    preset: runtime as never,
    precompile: "none",
    memoryCeiling: 67_108_864,
    emit: (e) => void events.push(e),
    clock: clk.clock,
    spawn: () => (next as ReturnType<typeof fakeSpawned>).sp as unknown as Spawned,
    identify: async () => o.found ?? FOUND,
  });
  const start = (slot: number) => {
    const fake = fakeSpawned({ now: clk.now, pid: 5000 });
    next = fake;
    exitedNow = () => fake.hasExited();
    const exec: Executor = factory.start(slot);
    const w = { ended: false, lost: false };
    void exec.ended.then(() => {
      w.ended = true;
    });
    void (exec.lost as Promise<unknown>).then(() => {
      w.lost = true;
    });
    const hello = async (pin = host.pin): Promise<void> => {
      fake.stdout(
        encodeHello({
          version: PROTOCOL_VERSION,
          pid: HELLO_PID,
          pin,
          integrity: host.integrity,
        }),
      );
      await micro();
    };
    return { exec, fake, w, hello };
  };
  const pass = async (ms: number): Promise<void> => {
    await clk.advance(ms);
    await tick();
    await tick();
  };
  // The child-left look reads /proc in real time.
  const settle = async (): Promise<void> => {
    await sleep(400);
    await pass(0);
  };
  const words = (): string[] =>
    events.filter((e) => e.kind === "end-rerun").map((e) => e.classification);
  return { calls, runtime, events, start, pass, settle, words };
}

test("6d.R07 pure: the runtime has endSpawned only with an end, and afterHello only under the floor", async () => {
  for (const end of [undefined, ["/usr/bin/true", "{id}"]]) {
    for (const floor of [false, true]) {
      const r = await operatorRuntime({ ...(end === undefined ? {} : { end }), env: {}, floor });
      assert.equal(Object.hasOwn(r, "endSpawned"), end !== undefined, show([end, floor]));
      assert.equal(Object.hasOwn(r, "afterHello"), floor, show([end, floor]));
      assert.equal(Object.hasOwn(r, "end"), false);
    }
  }
});

test("6d.R07 pure: two ends that are never seen to exit make the slot end-running, held and lost, until one exits; another slot is not affected", async () => {
  // Child 1: a hung end, then one that works. Child 2: a hung end, then whatever the set allows. The rest work.
  const t = await runtimeRig({ answers: (n) => (n === 0 || n === 2 ? "hang" : "ok") });
  const a = t.start(0);
  await a.hello();
  a.exec.end();
  a.fake.exit(null, "SIGKILL");
  await micro();
  await t.pass(10_000);
  await t.settle();
  assert.deepEqual(t.words(), ["end-timeout"]);
  assert.equal(t.calls.length, 2, "the next attempt starts at once");
  assert.equal(a.w.ended, true);

  const b = t.start(0);
  await b.hello();
  b.exec.end();
  b.fake.exit(null, "SIGKILL");
  await micro();
  await t.pass(10_000);
  await t.settle();
  assert.deepEqual(t.words(), ["end-timeout", "end-timeout", "end-running"]);
  const set = t.calls[0]?.left;
  assert.equal(t.calls[3]?.left, set, "one set for each slot, kept across its children");
  assert.deepEqual([...(set ?? [])], [111, 222]);
  assert.equal(b.w.ended, false, "the slot is held");
  assert.equal(b.w.lost, true);

  const other = t.start(1);
  await other.hello();
  other.exec.end();
  other.fake.exit(null, "SIGKILL");
  await micro();
  await t.settle();
  assert.equal(other.w.ended, true, "another slot is not affected");
  assert.notEqual(t.calls.at(-1)?.left, set);

  set?.delete(111);
  await t.pass(1_000);
  await t.settle();
  assert.equal(b.w.ended, true, "one command exited, so an attempt starts and counts");
});

test("6d.R08 pure: an end for a child never identified counts only when it began after the spawned process was reaped", async () => {
  const t = await runtimeRig();
  const a = t.start(0);
  await a.hello("0".repeat((await hostFacts()).pin.length)); // a refused start: found stays absent
  await t.settle();
  assert.equal(t.calls.length, 1, "one attempt, which does its work at once");
  assert.equal(a.w.ended, false, "the client lives on and may still be creating its child");
  assert.equal(a.fake.kills.length, 0);
  // The client exits by itself, before the 1 s fallback.
  a.fake.exit(0);
  await micro();
  await t.settle();
  assert.deepEqual(t.words(), ["child-left"]);
  assert.equal(t.calls.length, 2, "the next begins at once at the exit");
  assert.equal(t.calls[1]?.afterExit, true);
  assert.equal(a.w.ended, true);
  assert.equal(a.fake.kills.length, 0);

  // Control: an identified child keeps the plan's rule, so the one end counts once the client exits.
  const c = await runtimeRig();
  const b = c.start(0);
  await b.hello();
  b.exec.end();
  await c.settle();
  b.fake.exit(0);
  await micro();
  await c.settle();
  assert.equal(c.calls.length, 1);
  assert.deepEqual(c.words(), []);
  assert.equal(b.w.ended, true);
});

test("6d.R09 pure: with a client that never exits and cannot be killed, the attempt still settles at its bound and the slot is not freed", async () => {
  const t = await runtimeRig();
  const a = t.start(0);
  let tried = 0;
  a.fake.sp.killGroup = () => {
    tried++;
    return false;
  };
  await a.hello("0".repeat((await hostFacts()).pin.length));
  await t.pass(2_000);
  await t.settle();
  assert.equal(tried, 1, "the fallback was tried");
  assert.equal(a.w.lost, true);
  await t.pass(10_000);
  await t.settle();
  assert.equal(t.words()[0], "end-timeout");
  assert.ok(t.calls.length >= 2, "a further attempt starts");
  assert.equal(a.w.ended, false, "no verdict without a reaped client");
});

test("6d.R12 pure: the word of an attempt that did not count: end-failed, end-not-started, child-left", async () => {
  // This process stands for a child's Node process that is still there.
  const self = parseStat(readFileSync("/proc/self/stat", "utf8"));
  assert.ok(self);
  const alive = { pid: process.pid, startTime: self.startTime };
  for (const [answer, found, word] of [
    ["fail", FOUND, "end-failed"],
    ["not-started", FOUND, "end-not-started"],
    ["ok", alive, "child-left"],
  ] as const) {
    const t = await runtimeRig({ found, answers: (n) => (n === 0 ? answer : "hang") });
    const a = t.start(0);
    await a.hello();
    a.exec.end();
    a.fake.exit(null, "SIGKILL");
    await micro();
    await t.settle();
    assert.equal(t.words()[0], word, show(t.events));
    assert.equal(a.w.ended, false, word);
  }
});

// ---- 6d.L01: the parts together ------------------------------------------------------------------------------------

test("6d.L01 B3: a real pool under session.sh and end-by-id.sh reports operator and floor, serves a run and a timeout, and leaves no process", {
  skip: LIVE,
  timeout: 120_000,
}, async () => {
  // Writes each spawned child's id before the launcher runs, so every child can be looked for, the proof's too.
  const ids = fresh("ids");
  const record = script('echo "$2" >>"$1"\nshift 2\nexec "$@"\n');
  const { createProcessPool } = (await import("../src/node/process/pool.ts")) as unknown as {
    createProcessPool(o: unknown): Promise<Pool>;
  };
  let p: Pool | undefined;
  try {
    p = await createProcessPool({
      trustedLauncher: true,
      uncontained: true,
      memoryLimitBytes: MIN_MEMORY,
      size: 2,
      maxProcesses: 3,
      launcher: { argv: [record, ids, "{id}", SESSION], end: [END_BY_ID, "{id}"] },
    });
    assert.equal(p.containment["preset"], "operator");
    // Exactly "floor": the first proof to finish under the floor, so neither "test" nor "skip".
    assert.equal(p.containment["reach"], "floor");
    assert.equal(codeOf(await call(p, "return input")), "ok");
    assert.equal(codeOf(await call(p, "for (;;) {}", 1_500)), "timeout");
    await p.close();
    assert.ok(lines(ids).length >= 3, "the launcher ran for the proof and the pool");
    await until(
      () => lines(ids).every((id) => holders(id).length === 0),
      1_000,
      "no process with any of the ids is left",
    );
  } finally {
    for (const id of lines(ids)) await killHolders(id);
    await p?.close();
  }
});
