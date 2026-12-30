// Slice 7, task 11 (7m1): the measurements of one process child (ADR 0024 section 5's share, slice 7 item 7, Consequences). A
// probe, not a gate: it lives under test/bench, which the package's test entry (scripts/run-tests.ts reads only the top level
// of test/) never runs. One test() per measurement (M3 per part), named "M<n> ...", so a line can select one:
//   pnpm build   (once: the child runs the dist entry production spawns, never the src one)
//   node --test --test-name-pattern '^M3 wasm 64' test/bench/process-measure.test.ts
// The leg comes from RESTACT_MEASURE_PRESET (none, bubblewrap or uid; none when unset). bubblewrap needs RESTACT_BWRAP=1 and
// uid needs RESTACT_UID=1 in the line, and uid runs only in the container line (the host is root there and kills the slot's
// group). RESTACT_MEASURE_NODE is the absolute path of the child's Node (default: the test's own), so one build runs on every
// Node; the Node's version and V8 are in every line. RESTACT_MEASURE_SMOKE=1 cuts M1 to one child and one mode.
// Each test prints JSON lines through t.diagnostic: { id, node, v8, code, arch, preset, ... }.
//
// Bounds, by construction:
//  - One child alive at a time. Every child is group-killed in finally (and on SIGTERM, SIGINT and exit) and its exit awaited
//    for at most REAP_MS; a test's own timeout aborts its waits, so the finally runs before the scope line's 300 s.
//  - Every data limit is at most MAX_LIMIT_BYTES (1,280 MiB), except the one sampling run at SAMPLE_LIMIT_BYTES.
//  - No fork or spawn loop outside the named counts below; every loop has a fixed bound; every blocking call has a timeout.
//  - Nothing is written: the component is built in memory.
// RESTACT_MEASURE_PRECOMPILE (js or compile; unset is none) is the --restact-precompile of the children of M3's wasm tests
// and of their idle reading.
//  M6 of the plan (Node 24) is the same probe with RESTACT_MEASURE_NODE set to Node 24's path; there is no M6 test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type TestContext, test } from "node:test";
import type * as BubblewrapHost from "../../src/node/process/bubblewrap.ts";
import type * as Host from "../../src/node/process/host.ts";
import type * as Launchers from "../../src/node/process/launchers.ts";
import type * as NodeProof from "../../src/node/process/proof.ts";
import type * as Spawn from "../../src/node/process/spawn.ts";
import type * as UidHost from "../../src/node/process/uid.ts";
import type { BwrapStatus } from "../../src/process/bubblewrap.ts";
import type * as Channel from "../../src/process/channel.ts";
import type { ChildMessage, WireJob } from "../../src/process/frames.ts";
import type * as Options from "../../src/process/options.ts";
import { CHILD_BASE_BYTES } from "../../src/process/options.ts";
import type * as Proof from "../../src/process/proof.ts";
import type { Precompile } from "../../src/process/shell.ts";
import { buildBigComponent } from "./big-component.ts";
import { clampHoldsUpToBytes, modelledBuffersBytes, runsAtLimit } from "./m3-clamp.ts";

const MiB = 1024 * 1024;

// ---- the knobs: every limit, count and timeout --------------------------------------------------------------------------

const SMOKE = process.env.RESTACT_MEASURE_SMOKE === "1"; // M1: one child, one mode
const M1_CHILDREN = SMOKE ? 1 : 20; // children per precompile value in M1
const M1_MODES: readonly Precompile[] = SMOKE ? ["none"] : ["none", "js", "wasm-run", "compile"]; // the child's --restact-precompile values
const M2_CHILDREN = 20; // children per kind and mode in M2
const M3_RUNS = 5; // runs that must all pass at a limit for the limit to pass
const M3_BISECT_RUNS = 6; // single-run steps of the bisection at most: 16 MiB resolution over the floor-to-start range
const M4_COMPILES = 20; // compiles at each limit in M4
const M4_LIMITS_BYTES = [896 * MiB, 1024 * MiB]; // M4's data limits
const DEFAULT_LIMIT_BYTES = 1024 * MiB; // memoryLimitBytes' default, the limit of M1 and M2
const MAX_LIMIT_BYTES = 1280 * MiB; // the highest limit any search or control tries
const FLOOR_LIMIT_BYTES = 128 * MiB; // the lowest limit a downward scout tries
const STEP_BYTES = 16 * MiB; // M3's search step
const SAMPLE_LIMIT_BYTES = 2688 * MiB; // M3's one sampling run: the top of memoryLimitBytes, where the clamp is 480 MiB
const SAMPLE_WASM_BYTES = 512 * MiB; // memoryBytes of the sampling run
const SAMPLE_EVERY_MS = 10; // how often VmData is read in a sampling run
const WASM_SIZES_BYTES = [64 * MiB, 96 * MiB, 128 * MiB]; // M3 (a): M, the guest memory the grow function reaches
const BASE_BYTES = CHILD_BASE_BYTES; // what the clamp leaves a child, which this measures
const BELOW_START_BYTES = 128 * MiB; // M3 (a) starts this far below BASE_BYTES + 4M
const SEARCH_START_BYTES = 576 * MiB; // M3 (b) and (c) start here: the x64 code range and 64 MiB
const JS_HEAP_BYTES = 24 * MiB; // M3 (b)'s heapBytes
const JS_FILL_BYTES = 20 * MiB; // what M3 (b)'s verb allocates, under JS_HEAP_BYTES
const INPUT_BYTES = 12 * MiB; // M3 (a)'s input, the input cap
const WASM_CAP_BYTES = 2 * MiB; // wasmVerbs.maxComponentBytes
const WASM_MEMORY_BYTES = 32 * MiB; // the ceiling a small wasm job runs under
const FUEL = 100_000_000; // wasm fuel; the grow function needs a few thousand
const JOB_MS = 20_000; // a job's deadline
const HELLO_MS = 10_000; // the wait for a child's hello
const DONE_MS = 30_000; // the wait for a job's done frame, past the job's own deadline
const REAP_MS = 5_000; // the wait for a killed child's exit (and, under bubblewrap, its init's)
const REAP_POLL_MS = 10; // how often the init's /proc entry is looked at
const EXEC_MS = 10_000; // the timeout of every program the probe runs itself (getconf, the child's Node for its version)
const TEST_MS = 270_000; // one measurement's timeout; with REAP_MS it stays under the scope line's 300 s
const CPU_CHECK_MS = 200; // how long the host burns CPU to check the /proc parse against process.cpuUsage()
const CPU_CHECK_SLACK = 0.25; // the parse may differ from cpuUsage() by this fraction, or CPU_CHECK_FLOOR_MS
const CPU_CHECK_FLOOR_MS = 30;
const UID_BASE = Number(process.env.RESTACT_UID_BASE ?? "100000"); // the uid preset's range start
const CODE_RANGE_BYTES: Readonly<Record<string, number>> = { x64: 512 * MiB, arm64: 256 * MiB };
const ECHO = "function invoke(input) { return input; }";
// A verb that fills about JS_FILL_BYTES of its heap with distinct strings and returns their count.
const FILL =
  "function invoke(input) {\n  const a = [];\n  for (let i = 0; i < " +
  String(JS_FILL_BYTES / 1024) +
  "; i++) a.push('x'.repeat(1000) + i);\n  return String(a.length);\n}";

// ---- the leg: the build, the Node, the preset ------------------------------------------------------------------------------

// The code under test is the built one (dist), the entry production spawns; src is imported for types only. A dist older than
// the source or the generated integrity file would measure code nobody ships, so it is refused.
function assertDistFresh(): void {
  const pkg = new URL("../../", import.meta.url);
  const entry = new URL("dist/node/process/child.js", pkg);
  assert.ok(existsSync(entry), "dist/node/process/child.js is missing: run pnpm build");
  let newest = statSync(new URL("gen/integrity.js", pkg)).mtimeMs;
  for (const name of readdirSync(new URL("src/", pkg), { recursive: true })) {
    const st = statSync(new URL("src/" + name, pkg));
    if (st.isFile()) newest = Math.max(newest, st.mtimeMs);
  }
  assert.ok(
    statSync(entry).mtimeMs >= newest,
    "dist is older than src or gen/integrity.js: run pnpm build",
  );
}
assertDistFresh();
async function dist<T>(rel: string): Promise<T> {
  return (await import(new URL("../../dist/" + rel, import.meta.url).href)) as T;
}
const hostMod = await dist<typeof Host>("node/process/host.js");
const launchers = await dist<typeof Launchers>("node/process/launchers.js");
const nodeProof = await dist<typeof NodeProof>("node/process/proof.js");
const spawnMod = await dist<typeof Spawn>("node/process/spawn.js");
const bwrapHost = await dist<typeof BubblewrapHost>("node/process/bubblewrap.js");
const uidHost = await dist<typeof UidHost>("node/process/uid.js");
const channelMod = await dist<typeof Channel>("process/channel.js");
const optionsMod = await dist<typeof Options>("process/options.js");
const proofMod = await dist<typeof Proof>("process/proof.js");

type PresetName = "none" | "bubblewrap" | "uid";
const PRESET: PresetName = ((): PresetName => {
  const v = process.env.RESTACT_MEASURE_PRESET ?? "none";
  assert.ok(
    v === "none" || v === "bubblewrap" || v === "uid",
    "RESTACT_MEASURE_PRESET is none, bubblewrap or uid",
  );
  // The legs that start a sandbox or another uid are opted into by the line, as the package's own tests are.
  if (v === "bubblewrap")
    assert.equal(process.env.RESTACT_BWRAP, "1", "the bubblewrap leg needs RESTACT_BWRAP=1");
  if (v === "uid") assert.equal(process.env.RESTACT_UID, "1", "the uid leg needs RESTACT_UID=1");
  return v;
})();

// The precompile of the children of M3's wasm tests and of their idle reading.
const M3_PRECOMPILE: Precompile = ((): Precompile => {
  const v = process.env.RESTACT_MEASURE_PRECOMPILE;
  if (v === undefined) return "none";
  assert.ok(v === "js" || v === "compile", "RESTACT_MEASURE_PRECOMPILE is js or compile");
  return v;
})();

const NODE = ((): string => {
  const p = process.env.RESTACT_MEASURE_NODE ?? process.execPath;
  assert.ok(isAbsolute(p), "RESTACT_MEASURE_NODE is an absolute path");
  return realpathSync(p);
})();
const [NODE_VERSION, NODE_V8] = JSON.parse(
  execFileSync(NODE, ["-p", "JSON.stringify([process.version, process.versions.v8])"], {
    encoding: "utf8",
    env: {},
    timeout: EXEC_MS,
    killSignal: "SIGKILL",
  }),
) as [string, string];

// The child's Node is the chosen one; the rest of the facts are the host's own.
const host: Host.HostFacts = { ...hostMod.readHostFacts(), node: NODE };
assert.equal(host.code, "dist", "the child runs the dist entry: run pnpm build first");

type Leg = { launcher: Launchers.Launcher; taskLimit?: number; slot?: number };

function legFor(): Leg {
  if (PRESET === "none") return { launcher: { prefix: [], node: host.node, root: host.root } };
  const taskLimit = (c: Options.CheckedProcessOptions): { taskLimit?: number } =>
    c.taskLimit === undefined ? {} : { taskLimit: c.taskLimit };
  if (PRESET === "bubblewrap") {
    const checked = optionsMod.checkProcessOptions({});
    return {
      launcher: launchers.launcherFor(checked, host, bwrapHost.readSystemLayout()),
      ...taskLimit(checked),
    };
  }
  const checked = optionsMod.checkProcessOptions({ launcher: "uid", uidBase: UID_BASE });
  // A usr-merged host's layout is not read under uid; an empty one keeps launcherFor's argument list.
  // The uid preset's least range is 2; the bench starts one child, in slot 0.
  return { launcher: launchers.launcherFor(checked, host, [], 2), slot: 0, ...taskLimit(checked) };
}

// ---- reading /proc and the numbers ----------------------------------------------------------------------------------------

const TICKS = Number(
  execFileSync("getconf", ["CLK_TCK"], {
    encoding: "utf8",
    timeout: EXEC_MS,
    killSignal: "SIGKILL",
  }).trim(),
);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Proc = { cpuMs: number; vmDataKiB: number; vmRssKiB: number };
function readProc(pid: number): Proc | undefined {
  try {
    const stat = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    // After the last ")" the fields start at the state (field 3), so utime (field 14) is index 11.
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const cpuMs = ((Number(f[11]) + Number(f[12])) * 1000) / TICKS;
    const status = readFileSync("/proc/" + String(pid) + "/status", "utf8");
    const kib = (key: string): number =>
      Number(new RegExp("^" + key + ":\\s+(\\d+) kB", "m").exec(status)?.[1] ?? Number.NaN);
    return { cpuMs, vmDataKiB: kib("VmData"), vmRssKiB: kib("VmRSS") };
  } catch {
    return undefined; // the process is gone
  }
}

// The parse and the tick rate checked against the host's own process.cpuUsage(), once, before anything is measured.
const CPU_CHECK = ((): { procMs: number; apiMs: number } => {
  const before = readProc(process.pid)?.cpuMs ?? Number.NaN;
  const usage = process.cpuUsage();
  const until = performance.now() + CPU_CHECK_MS;
  while (performance.now() < until) {
    // burn CPU
  }
  const used = process.cpuUsage(usage);
  const procMs = (readProc(process.pid)?.cpuMs ?? Number.NaN) - before;
  const apiMs = (used.user + used.system) / 1000;
  assert.ok(
    Math.abs(procMs - apiMs) <= Math.max(CPU_CHECK_FLOOR_MS, CPU_CHECK_SLACK * apiMs),
    "the /proc CPU parse (" +
      String(procMs) +
      " ms) matches process.cpuUsage() (" +
      String(apiMs) +
      " ms)",
  );
  return { procMs: round(procMs), apiMs: round(apiMs) };
})();

type Stats = { n: number; median: number; p95: number; max: number };
function stats(xs: readonly number[]): Stats | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median =
    s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
  return {
    n: s.length,
    median: round(median),
    p95: round(s[Math.ceil(0.95 * s.length) - 1] as number),
    max: round(s[s.length - 1] as number),
  };
}
function round(x: number): number {
  return Math.round(x * 100) / 100;
}

let unreaped = 0; // children whose exit was not seen within REAP_MS; in every line
function emit(t: TestContext, id: string, observed: unknown): void {
  t.diagnostic(
    JSON.stringify({
      id,
      node: NODE_VERSION,
      v8: NODE_V8,
      code: host.code,
      arch: process.arch,
      preset: PRESET,
      cpuCheck: CPU_CHECK,
      unreaped,
      observed,
    }),
  );
}

// ---- one child ------------------------------------------------------------------------------------------------------------

type Child = {
  spawned: Spawn.Spawned;
  channel: Channel.HostChannel;
  messages: ChildMessage[];
  taken: number;
  helloPid: number | undefined;
  helloAt: number | undefined;
  doneAt: number | undefined; // stamped when the done frame arrives, not when the test polls it
  startedAt: number;
  notStarted: string | undefined;
  breach: string | undefined;
  exit: { code: number | null; signal: string | null } | undefined;
};

// The one child alive, so a signal or the process's end can kill its group.
let live: Child | undefined;
const killLive = (): void => {
  live?.spawned.killGroup();
};
process.on("exit", killLive);
// The exit status of a process ended by the signal, as a shell reports it.
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    killLive();
    process.exit(SIGNAL_EXIT[sig]);
  });
}

// The uid preset's slot must have no holder before a start, as uidRuntime.beforeStart checks.
function checkSlotFree(leg: Leg): void {
  const p = leg.launcher.preset;
  if (p?.k !== "uid") return;
  const uid = p.range.uidBase + (leg.slot ?? 0);
  const holders = uidHost.holdersNow(() => uidHost.holdersOfIds(uid, uid));
  assert.equal(
    holders.length,
    0,
    "uid " + String(uid) + " has holders before a start: " + holders.join(","),
  );
}

function begin(leg: Leg, precompile: Precompile, dataBytes: number, sampling = false): Child {
  assert.ok(
    dataBytes <= (sampling ? SAMPLE_LIMIT_BYTES : MAX_LIMIT_BYTES),
    "a data limit above " + (sampling ? "the sampling run's" : "MAX_LIMIT_BYTES"),
  );
  assert.equal(live, undefined, "one child at a time");
  checkSlotFree(leg);
  const spec: Spawn.SpawnSpec = {
    launcher: leg.launcher,
    host,
    mode: "skip",
    dataBytes,
    ...(leg.taskLimit === undefined ? {} : { taskLimit: leg.taskLimit }),
    ...(leg.slot === undefined ? {} : { slot: leg.slot }),
    extraDescriptor: false,
    precompile,
  };
  // The channel exists before the child does, so no byte of its first write is left without a reader.
  const channel = channelMod.createHostChannel({ pin: host.pin, integrity: host.integrity });
  const startedAt = performance.now();
  const spawned = spawnMod.spawnChild(spec);
  const c: Child = {
    spawned,
    channel,
    messages: [],
    taken: 0,
    helloPid: undefined,
    helloAt: undefined,
    doneAt: undefined,
    startedAt,
    notStarted: undefined,
    breach: undefined,
    exit: undefined,
  };
  live = c;
  spawned.onStdout((chunk: Uint8Array) => {
    c.channel.push(chunk);
    for (;;) {
      const r = c.channel.next();
      if (r.k === "more") return;
      if (r.k === "ready") {
        c.helloPid = r.pid;
        c.helloAt = performance.now();
      } else if (r.k === "message") {
        if (r.m.t === "done") c.doneAt = performance.now();
        c.messages.push(r.m);
      } else if (r.k === "not-started") {
        c.notStarted = r.why;
        return;
      } else {
        c.breach = r.why;
        return;
      }
    }
  });
  void spawned.exited.then((x: { code: number | null; signal: string | null }) => {
    c.exit = x;
  });
  return c;
}

// The group kill and a bounded wait for the exit; called in finally for every child. It never throws: a child whose exit is
// not seen is counted in "unreaped" and the measurement goes on.
async function reap(c: Child | undefined): Promise<void> {
  if (!c) return;
  c.spawned.killGroup();
  const deadline = Date.now() + REAP_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seen = await Promise.race([
    c.spawned.exited.then(() => true).catch(() => true),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), REAP_MS);
    }),
  ]);
  clearTimeout(timer);
  // Under bubblewrap the outer's exit is not the sandbox's end: wait for the init too, as the proof's reap does.
  if (seen && PRESET === "bubblewrap") {
    const s = c.spawned.statusNow();
    const init = s.k === "ok" ? s.childPid : undefined;
    while (init !== undefined && existsSync("/proc/" + String(init))) {
      if (Date.now() >= deadline) {
        seen = false;
        break;
      }
      await sleep(REAP_POLL_MS);
    }
  }
  // A child not seen to end stays "live": begin then refuses every later start, and a signal still kills its group.
  if (!seen) unreaped++;
  else if (live === c) live = undefined;
}

const gone = (c: Child): string =>
  "exit " +
  JSON.stringify(c.exit) +
  ", stderr " +
  JSON.stringify(c.spawned.stderrHead().slice(0, 300));

// Waits for the hello; returns a reason when the child never says it. An abort throws, so the caller's finally reaps.
async function hello(c: Child, signal: AbortSignal): Promise<string | undefined> {
  const deadline = Date.now() + HELLO_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (c.helloPid !== undefined) return undefined;
    if (c.notStarted !== undefined) return "not-started " + c.notStarted;
    if (c.breach !== undefined) return "breach " + c.breach;
    if (c.exit !== undefined) return "exited before hello: " + gone(c);
    await sleep(1);
  }
  return "no hello within " + String(HELLO_MS) + " ms";
}

// The child's pid as the host's /proc names it (under bubblewrap the hello's pid is the sandbox's), or the reason it is not
// found. One scan per child.
function locate(c: Child): number | string {
  if (c.helloPid === undefined) return "locate before the hello";
  const found = proofMod.findChild(
    nodeProof.readProcEntries([c.helloPid]),
    c.spawned.argv,
    c.helloPid,
  );
  return found.k === "one" ? found.pid : "the child is not found in /proc once: " + found.k;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: { code?: string } };
type Ran = { done: Outcome; ms: number } | { failure: string };

// Sends the job and takes messages until done. A call is answered with a subject, which only identity.wasm makes.
async function runJob(c: Child, job: WireJob, signal: AbortSignal): Promise<Ran> {
  const e = c.channel.job(job);
  if (!e.ok) return { failure: "the job does not encode: " + e.why };
  const sentAt = performance.now();
  c.spawned.write(e.bytes);
  const deadline = Date.now() + job.ms + DONE_MS;
  for (;;) {
    signal.throwIfAborted();
    while (c.taken < c.messages.length) {
      const m = c.messages[c.taken++] as ChildMessage;
      if (m.t === "done")
        return { done: m.outcome as Outcome, ms: (c.doneAt ?? performance.now()) - sentAt };
      if (m.t === "bridge") c.spawned.write(c.channel.reply(m.id, { k: "ok", v: "bob" }).bytes);
    }
    if (c.breach !== undefined) return { failure: "breach " + c.breach };
    if (c.exit !== undefined) return { failure: "no done before " + gone(c) };
    if (Date.now() > deadline)
      return { failure: "no done within " + String(job.ms + DONE_MS) + " ms" };
    await sleep(1);
  }
}

const failureOf = (r: Ran): string | undefined =>
  "failure" in r
    ? r.failure
    : r.done.ok
      ? undefined
      : "outcome " + (r.done.error.code ?? "unknown");

// ---- the jobs -------------------------------------------------------------------------------------------------------------

const jsJob = (source: string, input = new Uint8Array(), heapBytes?: number): WireJob => ({
  kind: "run",
  source,
  input,
  http: false,
  log: false,
  ms: JOB_MS,
  ...(heapBytes === undefined ? {} : { heapBytes }),
});
const compileJob = (component: Uint8Array): WireJob => ({
  kind: "validate",
  source: "",
  http: false,
  log: false,
  ms: JOB_MS,
  wasm: {
    op: "compile",
    cap: WASM_CAP_BYTES,
    memoryCeiling: WASM_MEMORY_BYTES,
    bytes: component,
    recompile: false,
  },
});
const wasmRunJob = (
  artifact: Uint8Array,
  sha: string,
  input: Uint8Array,
  memoryBytes: number,
): WireJob => ({
  kind: "run",
  source: "",
  input,
  http: false,
  log: false,
  ms: JOB_MS,
  wasm: {
    op: "run",
    cap: WASM_CAP_BYTES,
    memoryCeiling: memoryBytes,
    bytes: artifact,
    recompile: false,
    call: { expectedSha256: sha, fuel: FUEL, memoryBytes },
  },
});

const fixtureBytes = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL("../fixtures/wasm/" + name + ".wasm", import.meta.url)));

type Envelope = { artifactSha256: string; artifact: Uint8Array };
// The compile of a fixture, once per leg: its artifact is what a wasm run job carries. Not a measurement.
const compiled = new Map<string, Promise<Envelope>>();
function compileOnce(
  leg: Leg,
  name: string,
  signal: AbortSignal,
  precompile: Precompile = "none",
): Promise<Envelope> {
  let p = compiled.get(name);
  if (p === undefined) {
    p = (async () => {
      let c: Child | undefined;
      try {
        c = begin(leg, precompile, DEFAULT_LIMIT_BYTES);
        const bad = await hello(c, signal);
        assert.equal(bad, undefined, "the setup child starts: " + String(bad));
        const r = await runJob(c, compileJob(fixtureBytes(name)), signal);
        assert.ok(
          "done" in r && r.done.ok,
          "the setup compile of " + name + " is ok: " + JSON.stringify(r),
        );
        return r.done.value as Envelope;
      } finally {
        await reap(c);
      }
    })();
    compiled.set(name, p);
  }
  return p;
}

// The 2 MiB component, built in memory once.
let big: ReturnType<typeof buildBigComponent> | undefined;
const bigComponent = (): ReturnType<typeof buildBigComponent> => {
  big ??= buildBigComponent();
  return big;
};

const OPTS = { skip: process.platform === "linux" ? false : "Linux only", timeout: TEST_MS };

// ---- M1: time to ready, per precompile -----------------------------------------------------------------------------------

test(
  "M1 time to ready per precompile: 20 children each, spawn to hello, CPU, VmData and VmRSS at the hello",
  OPTS,
  async (t) => {
    const leg = legFor();
    const out: Record<string, unknown> = {};
    for (const mode of M1_MODES) {
      const ready: number[] = [];
      const cpu: number[] = [];
      const vmData: number[] = [];
      const vmRss: number[] = [];
      const failures: string[] = [];
      for (let i = 0; i < M1_CHILDREN; i++) {
        let c: Child | undefined;
        try {
          c = begin(leg, mode, DEFAULT_LIMIT_BYTES);
          const bad = await hello(c, t.signal);
          if (bad !== undefined) {
            failures.push(bad);
            continue;
          }
          // The child is idle after its hello, so the host's /proc scan before the read costs the child nothing.
          const pid = locate(c);
          if (typeof pid === "string") {
            failures.push(pid);
            continue;
          }
          const p = readProc(pid);
          ready.push((c.helloAt as number) - c.startedAt);
          if (p) {
            cpu.push(p.cpuMs);
            vmData.push(p.vmDataKiB);
            vmRss.push(p.vmRssKiB);
          }
        } finally {
          await reap(c);
        }
      }
      out[mode] = {
        children: M1_CHILDREN,
        failures,
        readyMs: stats(ready),
        cpuMsAtHello: stats(cpu),
        vmDataKiBAtHello: stats(vmData),
        vmRssKiBAtHello: stats(vmRss),
      };
    }
    emit(t, "M1", out);
  },
);

// ---- M2: one job, lazy against precompiled --------------------------------------------------------------------------------

type Kind = "js" | "wasm-run" | "compile";
const KINDS: readonly Kind[] = ["js", "wasm-run", "compile"];

// The CPU of a bubblewrap child's launcher: the outer bwrap and the sandbox's init, which the Node's own CPU leaves out.
function launcherCpuMs(c: Child): number | null {
  if (PRESET !== "bubblewrap") return null;
  const s: BwrapStatus = c.spawned.statusNow();
  const init = s.k === "ok" && s.childPid !== undefined ? readProc(s.childPid)?.cpuMs : undefined;
  const outer = readProc(c.spawned.pid)?.cpuMs;
  return outer === undefined && init === undefined ? null : (outer ?? 0) + (init ?? 0);
}

test(
  "M2 one job, lazy against precompiled for its kind: 20 each of a JS run, a wasm run and a compile",
  OPTS,
  async (t) => {
    const leg = legFor();
    const identity = await compileOnce(leg, "identity", t.signal);
    const jobOf = (k: Kind): WireJob =>
      k === "js"
        ? jsJob(ECHO, new Uint8Array([1, 2, 3]))
        : k === "wasm-run"
          ? wasmRunJob(
              identity.artifact,
              identity.artifactSha256,
              new Uint8Array(),
              WASM_MEMORY_BYTES,
            )
          : compileJob(fixtureBytes("identity"));
    const out: Record<string, unknown> = {
      cpuNote:
        "wholeLifeCpuMs is the Node's CPU from its start to the done frame (read on arrival, 10 ms ticks)" +
        (PRESET === "bubblewrap"
          ? "; launcherCpuMs is the outer bwrap's plus the init's at the same moment"
          : "; there is no launcher process of its own under this preset"),
    };
    for (const kind of KINDS) {
      const modes: [string, Precompile][] = [
        ["lazy", "none"],
        ["precompiled", kind],
      ];
      for (const [label, precompile] of modes) {
        const jobMs: number[] = [];
        const cpu: number[] = [];
        const launcherCpu: number[] = [];
        const failures: string[] = [];
        for (let i = 0; i < M2_CHILDREN; i++) {
          let c: Child | undefined;
          try {
            c = begin(leg, precompile, DEFAULT_LIMIT_BYTES);
            const bad = await hello(c, t.signal);
            if (bad !== undefined) {
              failures.push(bad);
              continue;
            }
            const pid = locate(c);
            if (typeof pid === "string") {
              failures.push(pid);
              continue;
            }
            const r = await runJob(c, jobOf(kind), t.signal);
            const p = readProc(pid);
            const lc = launcherCpuMs(c);
            const f = failureOf(r);
            if (f !== undefined || "failure" in r) failures.push(f ?? "failure");
            else {
              jobMs.push(r.ms);
              if (p) cpu.push(p.cpuMs);
              if (lc !== null) launcherCpu.push(lc);
            }
          } finally {
            await reap(c);
          }
        }
        const cpuStats = stats(cpu);
        out[kind + " " + label] = {
          precompile,
          children: M2_CHILDREN,
          failures,
          jobMs: stats(jobMs),
          wholeLifeCpuMs: cpuStats,
          launcherCpuMs: stats(launcherCpu),
          framesPerSecondPerCore: cpuStats === null ? null : round(1000 / cpuStats.median),
        };
      }
    }
    emit(t, "M2", out);
  },
);

// ---- M3: the share --------------------------------------------------------------------------------------------------------

// What an idle child's VmData says about the code range: V8 counts it on some Nodes and not on others, and the share is
// the limit less the range only where it is counted.
async function idleReading(
  leg: Leg,
  signal: AbortSignal,
  precompile: Precompile = "none",
): Promise<Record<string, unknown>> {
  let c: Child | undefined;
  try {
    c = begin(leg, precompile, DEFAULT_LIMIT_BYTES);
    const bad = await hello(c, signal);
    if (bad !== undefined) return { failure: bad, codeRangeCounted: "unknown", codeRangeMiB: null };
    const pid = locate(c);
    if (typeof pid === "string")
      return { failure: pid, codeRangeCounted: "unknown", codeRangeMiB: null };
    const vmDataKiB = readProc(pid)?.vmDataKiB;
    const range = CODE_RANGE_BYTES[process.arch];
    // Unknown when there is no reading or no known range for this arch: the share is then not reported.
    const counted =
      range === undefined || vmDataKiB === undefined
        ? "unknown"
        : vmDataKiB * 1024 >= range
          ? "yes"
          : "no";
    return {
      idleVmDataMiB: vmDataKiB === undefined ? null : round(vmDataKiB / 1024),
      codeRangeCounted: counted,
      codeRangeMiB: counted === "yes" ? (range as number) / MiB : counted === "no" ? 0 : null,
    };
  } finally {
    await reap(c);
  }
}

// What a run that ended ok must also satisfy, and the precompile of its child.
type RunRule = {
  precompile?: Precompile;
  judge?: (value: unknown) => string | undefined;
  start?: () => void; // before the runs of one limit
};

// Runs at one limit, stopping at the first failure; each run is its own child. Returns the failure or undefined.
async function passesAt(
  leg: Leg,
  limit: number,
  job: () => WireJob,
  runs: number,
  signal: AbortSignal,
  rule: RunRule,
): Promise<string | undefined> {
  rule.start?.();
  for (let i = 0; i < runs; i++) {
    let c: Child | undefined;
    try {
      c = begin(leg, rule.precompile ?? "none", limit);
      const bad = await hello(c, signal);
      if (bad !== undefined) return "start: " + bad;
      const ran = await runJob(c, job(), signal);
      const f =
        failureOf(ran) ?? ("done" in ran && ran.done.ok ? rule.judge?.(ran.done.value) : undefined);
      if (f !== undefined) return f;
    } finally {
      await reap(c);
    }
  }
  return undefined;
}

type Search = {
  limitMiB: number | null;
  minimum: boolean; // true only when a lower step was seen to fail
  failingBelowMiB: number | null;
  notes: string[];
};

// The smallest limit, on STEP_BYTES steps, at which M3_RUNS runs all pass; only a limit that passed M3_RUNS is reported. One
// control at MAX_LIMIT_BYTES first, so a job that can never pass costs one child. A start that fails is stepped upward until it
// passes. A start that passes is bisected down to the floor with single runs (at most M3_BISECT_RUNS), and the limit above the
// lowest failure is then confirmed upward with M3_RUNS runs per step. "minimum" is true only when a lower step was seen to fail.
async function smallestPassing(
  leg: Leg,
  start: number,
  job: () => WireJob,
  signal: AbortSignal,
  rule: RunRule = {},
): Promise<Search> {
  const notes: string[] = [];
  const control = await passesAt(leg, MAX_LIMIT_BYTES, job, 1, signal, rule);
  if (control !== undefined) {
    return {
      limitMiB: null,
      minimum: false,
      failingBelowMiB: null,
      notes: ["the control at 1280 MiB fails: " + control],
    };
  }
  const startWhy = await passesAt(leg, start, job, M3_RUNS, signal, rule);
  if (startWhy !== undefined) {
    notes.push(String(start / MiB) + " MiB: " + startWhy);
    for (let limit = start + STEP_BYTES; limit <= MAX_LIMIT_BYTES; limit += STEP_BYTES) {
      const why = await passesAt(leg, limit, job, M3_RUNS, signal, rule);
      if (why === undefined) {
        return {
          limitMiB: limit / MiB,
          minimum: true,
          failingBelowMiB: (limit - STEP_BYTES) / MiB,
          notes,
        };
      }
      notes.push(String(limit / MiB) + " MiB: " + why);
    }
    return {
      limitMiB: null,
      minimum: false,
      failingBelowMiB: null,
      notes: [
        ...notes,
        "no step up to 1280 MiB passed " + String(M3_RUNS) + " of " + String(M3_RUNS),
      ],
    };
  }
  // Bisect between the floor (not run) and the start (passed M3_RUNS): lo is the highest failing step seen, hi the lowest
  // passing one.
  let lo = FLOOR_LIMIT_BYTES;
  let hi = start;
  let failing: number | null = null;
  for (let n = 0; n < M3_BISECT_RUNS && hi - lo > STEP_BYTES; n++) {
    const mid = lo + Math.floor((hi - lo) / STEP_BYTES / 2) * STEP_BYTES;
    const why = await passesAt(leg, mid, job, 1, signal, rule);
    if (why === undefined) hi = mid;
    else {
      lo = mid;
      failing = mid;
      notes.push(String(mid / MiB) + " MiB: " + why);
    }
  }
  // Confirm upward from just above the lowest failure (or from the lowest single-run pass when none failed).
  for (let at = failing === null ? hi : failing + STEP_BYTES; at <= start; at += STEP_BYTES) {
    const why = await passesAt(leg, at, job, M3_RUNS, signal, rule);
    if (why === undefined) {
      if (failing === null)
        notes.push("no step down to " + String(at / MiB) + " MiB failed: not a minimum");
      return {
        limitMiB: at / MiB,
        minimum: failing !== null,
        failingBelowMiB: failing === null ? null : (at - STEP_BYTES) / MiB,
        notes,
      };
    }
    notes.push(String(at / MiB) + " MiB: " + why);
  }
  // The start passed M3_RUNS above, so the loop ends at it at the latest; this is not reached unless a run is flaky.
  return {
    limitMiB: null,
    minimum: false,
    failingBelowMiB: null,
    notes: [...notes, "no step confirmed"],
  };
}

// The share: the limit less the code range where V8 counts it, less the modelled buffers for a wasm job.
function shareMiB(r: Search, idle: Record<string, unknown>, buffersBytes: number): number | null {
  const range = idle.codeRangeMiB;
  if (r.limitMiB === null || typeof range !== "number") return null;
  return r.limitMiB - range - buffersBytes / MiB;
}

const growInput = (): Uint8Array => {
  const input = new Uint8Array(INPUT_BYTES);
  input[0] = 2; // the probe's byte 2: grow until the host refuses
  return input;
};

// The probe's byte 9 grows until refused and returns memory.size, so a run that stopped early is told apart.
const reachInput = (): Uint8Array => {
  const input = growInput();
  input[0] = 9;
  return input;
};
const WASM_PAGE_BYTES = 65_536;
// The bytes of guest memory byte 9 reports (u32 LE pages), or undefined when the value is not that.
const reachedBytes = (value: unknown): number | undefined =>
  value instanceof Uint8Array && value.byteLength === 4
    ? new DataView(value.buffer, value.byteOffset, 4).getUint32(0, true) * WASM_PAGE_BYTES
    : undefined;

for (const m of WASM_SIZES_BYTES) {
  test(
    "M3 wasm " +
      String(m / MiB) +
      " MiB: the smallest data limit at which a wasm grow to M runs 5 of 5",
    OPTS,
    async (t) => {
      const leg = legFor();
      const probe = await compileOnce(leg, "probe", t.signal, M3_PRECOMPILE);
      const idle = await idleReading(leg, t.signal, M3_PRECOMPILE);
      let atLimit: number[] = []; // what each run of the last limit reached; the search ends on the limit it reports
      const judge = (value: unknown): string | undefined => {
        const bytes = reachedBytes(value);
        if (bytes === undefined) return "the probe did not return the memory it reached";
        atLimit.push(bytes);
        return bytes === m
          ? undefined
          : "reached " + String(bytes / MiB) + " MiB of " + String(m / MiB);
      };
      const r = await smallestPassing(
        leg,
        BASE_BYTES + 4 * m - BELOW_START_BYTES,
        () => wasmRunJob(probe.artifact, probe.artifactSha256, reachInput(), m),
        t.signal,
        { precompile: M3_PRECOMPILE, judge, start: () => (atLimit = []) },
      );
      const runs = runsAtLimit(r.limitMiB === null ? [] : atLimit, m);
      const holdsUpToMiB = clampHoldsUpToBytes(m, INPUT_BYTES, BASE_BYTES, STEP_BYTES) / MiB;
      emit(t, "M3 wasm " + String(m / MiB), {
        ...r,
        precompile: M3_PRECOMPILE,
        guestMiB: m / MiB,
        reached: r.limitMiB, // the smallest limit, MiB, at which M was reached 5 of 5
        clampHolds: r.limitMiB !== null && r.limitMiB <= holdsUpToMiB,
        clampHoldsUpToMiB: holdsUpToMiB,
        runsPassed: runs.passed, // at limitMiB
        reachedMiB: runs.leastBytes === null ? null : runs.leastBytes / MiB,
        idle,
        shareMiB: shareMiB(r, idle, modelledBuffersBytes(m, INPUT_BYTES)),
      });
    },
  );
}

test(
  "M3 js heap fill: the smallest data limit at which a verb filling its 24 MiB heap runs 5 of 5",
  OPTS,
  async (t) => {
    const leg = legFor();
    const idle = await idleReading(leg, t.signal);
    const r = await smallestPassing(
      leg,
      SEARCH_START_BYTES,
      () => jsJob(FILL, new Uint8Array(), JS_HEAP_BYTES),
      t.signal,
    );
    emit(t, "M3 js heap fill", {
      ...r,
      idle,
      shareMiB: shareMiB(r, idle, 0),
      shareIncludes: "the " + String(JS_HEAP_BYTES / MiB) + " MiB JS heap the verb fills",
    });
  },
);

test(
  "M3 compile 2 MiB: the smallest data limit at which the 2 MiB component compiles 5 of 5",
  OPTS,
  async (t) => {
    const leg = legFor();
    const idle = await idleReading(leg, t.signal);
    const component = await bigComponent();
    const r = await smallestPassing(
      leg,
      SEARCH_START_BYTES,
      () => compileJob(component.bytes),
      t.signal,
    );
    emit(t, "M3 compile 2 MiB", {
      ...r,
      idle,
      shareMiB: shareMiB(r, idle, 0),
      component: { size: component.size, sha256: component.sha256, functions: component.functions },
    });
  },
);

test(
  "M3 sample: VmData sampled every 10 ms at a 2688 MiB limit while a wasm grow reaches 512 MiB",
  OPTS,
  async (t) => {
    const leg = legFor();
    const probe = await compileOnce(leg, "probe", t.signal);
    let c: Child | undefined;
    try {
      c = begin(leg, "none", SAMPLE_LIMIT_BYTES, true);
      const bad = await hello(c, t.signal);
      assert.equal(bad, undefined, "the sampling child starts: " + String(bad));
      const pid = locate(c);
      assert.equal(typeof pid, "number", "the sampling child is found: " + String(pid));
      let peak = 0;
      const timer = setInterval(() => {
        peak = Math.max(peak, readProc(pid as number)?.vmDataKiB ?? 0);
      }, SAMPLE_EVERY_MS);
      let r: Ran;
      try {
        r = await runJob(
          c,
          wasmRunJob(probe.artifact, probe.artifactSha256, growInput(), SAMPLE_WASM_BYTES),
          t.signal,
        );
      } finally {
        clearInterval(timer);
      }
      emit(t, "M3 sample", {
        memoryMiB: SAMPLE_WASM_BYTES / MiB,
        limitMiB: SAMPLE_LIMIT_BYTES / MiB,
        peakVmDataMiB: round(peak / 1024),
        failure: failureOf(r) ?? null,
      });
    } finally {
      await reap(c);
    }
  },
);

// ---- M4: the 2 MiB compile ------------------------------------------------------------------------------------------------

// One test per limit: 20 compiles of the 2 MiB component do not leave room for 40 in one test's timeout.
for (const limit of M4_LIMITS_BYTES) {
  const mib = String(limit / MiB);
  test(
    "M4 " + mib + " MiB the 2 MiB compile: 20 compiles, passes, failures and peak VmData",
    OPTS,
    async (t) => {
      const leg = legFor();
      const component = await bigComponent();
      let passes = 0;
      const failures: string[] = [];
      const peaks: number[] = [];
      for (let i = 0; i < M4_COMPILES; i++) {
        let c: Child | undefined;
        try {
          c = begin(leg, "none", limit);
          const bad = await hello(c, t.signal);
          if (bad !== undefined) {
            failures.push("start: " + bad);
            continue;
          }
          const pid = locate(c);
          if (typeof pid === "string") {
            failures.push(pid);
            continue;
          }
          let peak = 0;
          const timer = setInterval(() => {
            peak = Math.max(peak, readProc(pid)?.vmDataKiB ?? 0);
          }, SAMPLE_EVERY_MS);
          let r: Ran;
          try {
            r = await runJob(c, compileJob(component.bytes), t.signal);
          } finally {
            clearInterval(timer);
          }
          peaks.push(peak / 1024);
          const f = failureOf(r);
          if (f === undefined) passes++;
          else failures.push(f);
        } finally {
          await reap(c);
        }
      }
      emit(t, "M4 " + mib, {
        component: {
          size: component.size,
          sha256: component.sha256,
          functions: component.functions,
        },
        limitMiB: limit / MiB,
        compiles: M4_COMPILES,
        passes,
        failures,
        peakVmDataMiB: stats(peaks),
        idle: await idleReading(leg, t.signal),
      });
    },
  );
}

// ---- M5: hand-off ---------------------------------------------------------------------------------------------------------

test(
  "M5 hand-off: whether v8.serialize of a compiled WebAssembly.Module throws on the child's Node",
  OPTS,
  (t) => {
    // Run in the chosen Node, not the test's: one call, no child of the pool. The smallest module: magic number and version.
    const script = [
      "const v8 = require('node:v8');",
      "const m = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));",
      "let o;",
      "try {",
      "  const b = v8.serialize(m);",
      "  let roundTrip = false, back;",
      "  try { roundTrip = v8.deserialize(b) instanceof WebAssembly.Module; back = roundTrip ? 'a WebAssembly.Module' : 'something else'; }",
      "  catch (e) { back = 'deserialize threw ' + e.message; }",
      "  o = { throws: false, serializedBytes: b.length, roundTrip, deserialized: back };",
      "} catch (e) { o = { throws: true, roundTrip: false, error: e.name + ': ' + e.message }; }",
      "console.log(JSON.stringify(o));",
    ].join("\n");
    const out = execFileSync(NODE, ["-e", script], {
      encoding: "utf8",
      env: {},
      timeout: EXEC_MS,
      killSignal: "SIGKILL",
    });
    emit(t, "M5", JSON.parse(out) as unknown);
  },
);
