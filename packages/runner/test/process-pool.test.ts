// createProcessPool and the forwarding pool (ADR 0024 slice 7, task 8; tests 7h.01 to 7h.16, 7h.L01, 7h.L02, 7h.K01).
//
// The pool is src/node/process/pool.ts. Its core is startPool(options, internal, deps, mode), which both public entries
// call with the real dependencies. These tests pass deps, a partial object whose members stand in for the real ones:
//   readHostFacts, readSystemLayout   the host's own reads (default: the real ones)
//   prove(input: ProofInput)          the containment proof (here a canned ContainmentProof)
//   startRuntimeHelper(options)       the uid preset's run-time helper (options as helperRuntime.ts takes them)
//   createProcessFactory(input)       the executor factory (here a fake from scheduler-helpers.ts, or the real one)
// The member names are fixed by PoolDeps in pool.ts; the deps helper below is the one place the tests name them.
//
// 7h.01 to 7h.10, 7h.13 to 7h.16 are pure: no process starts. 7h.11 is B2: one real child through the real limit shell
// in skip mode, ended in finally by group SIGKILL. 7h.L01, 7h.L02, 7h.L03, 7h.K01 and 7h.K02 start real pools (B3,
// bubblewrap, uid) one at a time, each closed in a finally, and are skipped unless their gate is set; 7h.L03 and 7h.K02
// (X5d.05 and X5d.09) run in CI only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { integrityDigest, pin } from "../gen/integrity.js";
import { readSystemLayout } from "../src/node/process/bubblewrap.ts";
import { bwrapRuntime } from "../src/node/process/bwrapRun.ts";
import type { RuntimeHelper } from "../src/node/process/helperRuntime.ts";
import { readHostFacts } from "../src/node/process/host.ts";
import type { ProofInput } from "../src/node/process/proof.ts";
import { type Spawned, type SpawnSpec, shellInputOf } from "../src/node/process/spawn.ts";
import type { Helper } from "../src/node/process/uid.ts";
import type { HostUserns } from "../src/process/bubblewrap.ts";
import { type ContainmentProof, END_WAIT_MS } from "../src/process/proof.ts";
import { ProcessPoolRefusedError, type Refusal, refuse } from "../src/process/refusals.ts";
import { classifyStart } from "../src/process/start.ts";
import type { ExecutorFactory } from "../src/scheduler.ts";
import { escapeAndCut } from "../src/stubs.ts";
import { bytes, verb } from "./invoke-helpers.ts";
import { polluted, pollutedAsync } from "./pollute.ts";
import { fakeSpawned, micro, tick } from "./process-helpers.ts";
import { hostFacts, LINUX, reapAll, sleep } from "./process-proof-helpers.ts";
import { needUid } from "./process-uid-helpers.ts";
import { type FakeExec, fakeFactory, flush } from "./scheduler-helpers.ts";
import { fixture } from "./wasm-contract.ts";

// startPool checks the platform before using even injected dependencies. Options and
// reach targets are validated first, so their rejection tests still run on every host.

const PKG = join(fileURLToPath(import.meta.url), "../..");
const POOL_PATH = "../src/node/process/pool.ts";
const REPORT_PATH = "../src/process/report.ts";
const MIB = 1_048_576;
const MIN_MEMORY = 939_524_096; // 896 MiB, the smallest memoryLimitBytes
const TREE_A = "a".repeat(16);
const TREE_B = "b".repeat(16);

// ---- the module under test, loaded inside each test ----------------------------------------------------------------

type Outcome = { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> };
type Pool = {
  containment: Record<string, unknown>;
  memoryLimitBytes: number;
  maxOutputBytes: number;
  wasmVerbs: Record<string, unknown> & {
    maxComponentBytes: number;
    maxMemoryBytes: number;
    compile(c: Uint8Array, o: Record<string, unknown>): Promise<Outcome>;
    invoke(a: Uint8Array, i: Uint8Array, o: Record<string, unknown>): Promise<Outcome>;
  };
  executors: { live: number; spare: number; lost: number; backingOff: number };
  invoke(s: string, i: Uint8Array, o: Record<string, unknown>): Promise<Outcome>;
  validate(s: string, o?: Record<string, unknown>): Promise<Outcome>;
  close(): Promise<void>;
} & Record<string, unknown>;
type Deps = {
  readHostFacts?: () => unknown;
  readSystemLayout?: () => unknown;
  prove?: (i: ProofInput) => Promise<ContainmentProof>;
  startRuntimeHelper?: (o: Record<string, unknown>) => Promise<RuntimeHelper>;
  createProcessFactory?: (i: FactoryInput) => ExecutorFactory;
  // The file's text; an absent or unreadable file throws as node:fs does.
  readPtraceScope?: () => string;
};
type FactoryInput = {
  preset: Record<string, unknown>;
  precompile: string;
  pin: string;
  integrity: string;
  memoryCeiling: number;
  maxTicks?: number;
  spawn?: (spec: unknown) => Spawned;
  spec(slot: number): { precompile?: string };
} & Record<string, unknown>;
type PoolModule = {
  createProcessPool(o?: unknown): Promise<Pool>;
  startPool(
    o: unknown,
    internal: { extraReachTargets: readonly string[] },
    deps: Deps,
    mode: "preflight",
  ): Promise<Pool["containment"]>;
  startForwardingPool(
    o: unknown,
    internal: { extraReachTargets: readonly string[]; onEvent?: (e: never) => unknown },
  ): Promise<Pool>;
  startPool(
    o: unknown,
    internal: { extraReachTargets: readonly string[]; onEvent?: (e: never) => unknown },
    deps: Deps,
    mode: "plain" | "forwarding",
  ): Promise<Pool>;
};
async function load(): Promise<PoolModule> {
  let ns: Record<string, unknown>;
  try {
    // A variable specifier keeps typecheck from resolving the path.
    ns = (await import(POOL_PATH)) as Record<string, unknown>;
  } catch (e) {
    assert.fail("src/node/process/pool.ts must exist and load: " + (e as Error).message);
  }
  for (const n of ["createProcessPool", "startForwardingPool", "startPool"]) {
    assert.equal(typeof ns[n], "function", "pool.ts must export " + n);
  }
  return ns as unknown as PoolModule;
}

// ---- canned proofs, fakes and the rig --------------------------------------------------------------------------------

const baseProof = {
  dataLimitBytes: 1_073_741_824,
  control: { reachedBytes: 1 },
  growers: [{ reachedBytes: 1 }, { reachedBytes: 1 }],
  ended: { count: 3, slowestMs: 5 },
  host: { pid: process.pid, pidNamespace: "pid:[4026531836]", oomGroup: false },
} as const;
const proofNone = (): ContainmentProof => ({ ...baseProof, reach: "skipped" });
const proofBwrap = (version = "bubblewrap 0.9.0"): ContainmentProof => ({
  ...baseProof,
  reach: "tested",
  taskLimit: 32,
  preset: { name: "bubblewrap", version },
});
const proofUid = (
  uidBase = 300_000,
  slots = 9,
  version = "setpriv from util-linux 2.40.2",
): ContainmentProof => ({
  ...baseProof,
  reach: "tested",
  taskLimit: 32,
  preset: { name: "uid", version, uidBase, slots },
});

function fakeRuntimeHelper() {
  const t = { closes: 0 };
  const helper: RuntimeHelper = {
    current: () => undefined,
    blocked: () => undefined,
    kill: async () => ({ ok: true }),
    close: async () => {
      t.closes += 1;
    },
  };
  return { helper, t };
}

// A rig records what the pool asked of each dependency. The factory is a fake whose executors the test drives.
function rig(
  o: {
    proof?: ContainmentProof;
    proveError?: unknown;
    helper?: () => Promise<RuntimeHelper>;
    real?: boolean; // keep the real factory (7h.11 and 7h.13 give it a spawn seam)
    wrapReal?: (i: FactoryInput) => FactoryInput;
    reusable?: boolean; // false: an executor ends after one job, as a process executor does
  } = {},
) {
  const t = {
    proves: [] as ProofInput[],
    helperStarts: [] as Record<string, unknown>[],
    factoryInputs: [] as FactoryInput[],
    fake: fakeFactory(o.reusable === undefined ? {} : { reusable: o.reusable }),
  };
  const deps: Deps = {
    // Quiet, so no other test depends on this machine's scope.
    readPtraceScope: () => "1\n",
    prove: async (i) => {
      t.proves.push(i);
      if (o.proveError !== undefined) throw o.proveError;
      return o.proof ?? proofNone();
    },
    startRuntimeHelper: async (opts) => {
      t.helperStarts.push(opts);
      return o.helper === undefined ? fakeRuntimeHelper().helper : o.helper();
    },
  };
  if (o.real === true) {
    deps.createProcessFactory = (i) => {
      t.factoryInputs.push(i);
      // A deps member that leaves the real factory in place still records its input.
      return realFactory()(o.wrapReal === undefined ? i : o.wrapReal(i));
    };
  } else {
    deps.createProcessFactory = (i) => {
      t.factoryInputs.push(i);
      const f = t.fake as unknown as ExecutorFactory & Record<string, unknown>;
      const hook = i.preset.blocked;
      // The scheduler reads blocked as an own function of the factory.
      if (typeof hook === "function")
        f.blocked = () => (hook as () => { message: string } | undefined)();
      return f;
    };
  }
  return { t, deps };
}
let realCreate: ((i: FactoryInput) => ExecutorFactory) | undefined;
const realFactory = (): ((i: FactoryInput) => ExecutorFactory) => {
  assert.ok(realCreate, "real factory not loaded");
  return realCreate;
};
async function loadReal(): Promise<void> {
  realCreate ??= (await import("../src/node/process/executor.ts")).createProcessFactory as never;
}

const NONE = { uncontained: true, memoryLimitBytes: MIN_MEMORY } as const;
const start = async (
  options: unknown,
  r: ReturnType<typeof rig>,
  mode: "plain" | "forwarding" = "plain",
  extra: readonly string[] = [],
): Promise<Pool> => (await load()).startPool(options, { extraReachTargets: extra }, r.deps, mode);

// The sources of the jobs the fake executors hold, in the order they were started.
const sources = (r: ReturnType<typeof rig>): string[] =>
  r.t.fake.execs.flatMap((e) => e.sent.map((j) => (j as { source: string }).source));
const execOf = (r: ReturnType<typeof rig>, source: string) => {
  const e = r.t.fake.execs.find((x) =>
    x.sent.some((j) => (j as { source: string }).source === source),
  );
  assert.ok(e, "no executor holds " + source + "; started: " + sources(r).join(","));
  return e;
};
const code = (o: Outcome): string => (o.ok ? "ok" : String(o.error.code));
const watch = <T>(p: Promise<T>) => {
  const w = { done: false, value: undefined as T | undefined };
  void p.then((v) => {
    w.done = true;
    w.value = v;
  });
  return w;
};
const never = (): Promise<never> => new Promise<never>(() => {});

async function withPool<T>(
  options: unknown,
  r: ReturnType<typeof rig>,
  fn: (p: Pool) => Promise<T>,
  mode: "plain" | "forwarding" = "plain",
): Promise<T> {
  const p = await start(options, r, mode);
  try {
    return await fn(p);
  } finally {
    // Every fake executor answers its end at once, so close() settles once the calls are done.
    for (const e of r.t.fake.execs) if (e.busy) e.done();
    await flush();
    await p.close();
  }
}

// ---- 7h.01 to 7h.04: what is checked before anything runs --------------------------------------------------------

test("7h.01 an option error rejects with Task 1's TypeError or RangeError, and nothing else is read or run", async () => {
  const { createProcessPool } = await load();
  const cases: [string, unknown, ErrorConstructor][] = [
    ["size 0", { ...NONE, size: 0 }, RangeError],
    ["memoryLimitBytes a string", { ...NONE, memoryLimitBytes: "1g" }, TypeError],
    ["maxProcesses 1025", { ...NONE, maxProcesses: 1025 }, RangeError],
    ["launcher an unknown name", { launcher: "docker" }, TypeError],
    ["a non-object", 5, TypeError],
  ];
  for (const [name, options, kind] of cases) {
    const r = rig();
    await assert.rejects(start(options, r), (e: Error) => e instanceof kind, name);
    assert.equal(r.t.proves.length, 0, name + ": prove ran");
    assert.equal(r.t.helperStarts.length, 0, name + ": the helper started");
    assert.equal(r.t.factoryInputs.length, 0, name + ": a factory was built");
  }
  // The public entry rejects the same way. It is called only with options that fail, so no proof runs.
  await assert.rejects(createProcessPool({ size: 0, uncontained: true }), RangeError);
  await assert.rejects(createProcessPool(5), TypeError);
});

test("7h.01 the uid preset with maxProcesses 1 is refused before anything is read or run", async () => {
  await load();
  const options = { ...UID_OPTIONS, maxProcesses: 1 };
  const h = fakeRuntimeHelper();
  const r = rig({ proof: proofUid(300_000, 1), helper: async () => h.helper });
  const reads: string[] = [];
  const record = (deps: Deps): void => {
    deps.readHostFacts = () => {
      reads.push("host");
      return readHostFacts();
    };
    deps.readSystemLayout = () => {
      reads.push("layout");
      return readSystemLayout();
    };
  };
  record(r.deps);
  // A pool that starts anyway is closed, so the failure does not hang the file.
  await assert.rejects(
    start(options, r).then((p) => p.close()),
    (e: Error) => e instanceof RangeError && /maxProcesses: .*uid/.test(e.message),
  );
  assert.equal(r.t.proves.length, 0, "prove ran");
  assert.equal(r.t.helperStarts.length, 0, "the helper started");
  assert.equal(r.t.factoryInputs.length, 0, "a factory was built");
  assert.deepEqual(reads, [], "read before the refusal");
  // The control: with 2 the same rig sees the proof and the host read, so the zeros above mean something.
  const two = rig({ proof: proofUid(300_000, 2), helper: async () => h.helper });
  record(two.deps);
  if (LINUX) {
    await assert.rejects(start({ ...options, maxProcesses: 2 }, two), { code: "not-linux" });
    assert.deepEqual(reads, []);
    assert.equal(two.t.proves.length, 0);
    return;
  }
  await withPool({ ...options, maxProcesses: 2 }, two, async () => {});
  assert.equal(two.t.proves.length, 1);
  assert.deepEqual(reads, ["host"]);
  // Only bubblewrap reads the layout; it shows that read is recorded too.
  reads.length = 0;
  const bwrap = rig({ proof: proofBwrap() });
  record(bwrap.deps);
  await withPool({ launcher: "bubblewrap", memoryLimitBytes: MIN_MEMORY }, bwrap, async () => {});
  assert.deepEqual(reads, ["host", "layout"]);
});

const LIST_TEXT =
  "restact: the pool's extra reach targets must be an array of at most 8 directories";
const COMPONENT = "has an empty, . or .. component";
const CONTROL = "holds a control character";
// X5a.03's values, with the phrase each is refused with.
const FAULTY: readonly (readonly [unknown, string])[] = [
  [undefined, "is not a string"],
  [7, "is not a string"],
  ["/run/\u{d800}", "is not well-formed Unicode"],
  ["/" + "a".repeat(1024), "is over 1,024 bytes"],
  ["/" + "é".repeat(512), "is over 1,024 bytes"],
  ["/run/a\nb", CONTROL],
  ["/run/a\x00b", CONTROL],
  ["/run/a\x1fb", CONTROL],
  ["/run/a\x7fb", CONTROL],
  ["", "is not an absolute path"],
  ["run/restact", "is not an absolute path"],
  ["/", "is the root directory"],
  ["/run/", COMPONENT],
  ["/run//x", COMPONENT],
  ["/run/./x", COMPONENT],
  ["/run/../x", COMPONENT],
  ["/run/.", COMPONENT],
  ["/run/..", COMPONENT],
];
const dirs = (n: number): string[] => Array.from({ length: n }, (_, i) => "/run/d" + i);

test("X5b.02 a faulty list of extra reach targets is a TypeError, before the proof and every read", async () => {
  const mod = await load();
  // The rejection of a start, with what it asked of the dependencies.
  const refused = async (internal: object, name: string): Promise<string> => {
    const r = rig({ proof: proofBwrap() });
    const reads: string[] = [];
    r.deps.readHostFacts = () => {
      reads.push("host");
      return readHostFacts();
    };
    r.deps.readSystemLayout = () => {
      reads.push("layout");
      return readSystemLayout();
    };
    let message = "";
    await assert.rejects(
      mod
        .startPool({ memoryLimitBytes: MIN_MEMORY }, internal as never, r.deps, "plain")
        // A pool that starts anyway is closed, so the failure does not hang the file.
        .then((p) => p.close()),
      (e: Error) => {
        message = e.message;
        return e instanceof TypeError;
      },
      name,
    );
    assert.equal(r.t.proves.length, 0, name + ": prove ran");
    assert.equal(r.t.helperStarts.length, 0, name + ": the helper started");
    assert.equal(r.t.factoryInputs.length, 0, name + ": a factory was built");
    assert.deepEqual(reads, [], name + ": read before the refusal");
    assert.doesNotMatch(message, /[\r\n]/, name + ": one line");
    return message;
  };
  const list = (v: unknown) => ({ extraReachTargets: v });

  for (const [name, value] of [
    ["a string", "/run/x"],
    ["undefined", undefined],
    ["an object with a length", { length: 1, 0: "/run/x" }],
    ["9 directories", dirs(9)],
  ] as const) {
    assert.equal(await refused(list(value), name), LIST_TEXT, name);
  }
  assert.equal(await refused(Object.create(list(["/run/x"])), "an inherited list"), LIST_TEXT);

  const holed = ["/run/x"];
  holed[2] = "/run/y";
  assert.equal(await refused(list(holed), "a hole"), LIST_TEXT);

  for (const [bad, fault] of FAULTY) {
    const name = String(JSON.stringify(bad)).slice(0, 40);
    const shown = typeof bad === "string" ? escapeAndCut(bad).line : typeof bad;
    // A good entry first: every entry is checked.
    const message = await refused(list(["/run/x", bad]), name);
    assert.equal(message, "restact: the pool cannot test the directory " + shown + ": it " + fault);
    if (bad === "/run/a\nb") assert.ok(message.includes("/run/a\\nb"), message);
  }

  // A bad option is named first: the options check comes before the target list.
  await assert.rejects(start({ ...NONE, size: 0 }, rig(), "plain", "/run/x" as never), RangeError);
  // The controls: an empty list and the longest one each start a pool.
  for (const good of [[], dirs(8)]) {
    const ok = rig();
    if (LINUX) {
      await assert.rejects(start(NONE, ok, "plain", good), { code: "not-linux" });
      assert.equal(ok.t.proves.length, 0);
      continue;
    }
    const p = await start(NONE, ok, "plain", good);
    await p.close();
    assert.equal(ok.t.proves.length, 1);
  }
});

test("7h.03 an operator's launcher reaches prove with the reach and launcher it was given", {
  skip: LINUX,
}, async () => {
  await load();
  const launcher = { argv: ["/usr/bin/env"], end: ["/usr/bin/true", "{id}"], env: { ONE: "1" } };
  for (const [uncontained, reach] of [
    [false, "test"],
    [true, "floor"],
  ] as const) {
    const r = rig({ proof: { ...baseProof, reach: uncontained ? "floor" : "tested" } });
    const options = {
      trustedLauncher: true,
      uncontained,
      memoryLimitBytes: MIN_MEMORY,
      launcher,
    };
    await withPool(options, r, async () => {});
    const input = r.t.proves[0];
    assert.ok(input, "prove ran");
    assert.equal(input.reach, reach);
    assert.equal(Object.hasOwn(input, "taskLimit"), false);
    assert.deepEqual([...input.launcher.prefix], launcher.argv);
    const preset = input.launcher.preset;
    assert.equal(preset?.k, "operator");
    if (preset?.k !== "operator") return;
    assert.deepEqual(preset.end, launcher.end);
    assert.deepEqual({ ...preset.env }, launcher.env);
  }
  // Without trustedLauncher the options refuse it, and nothing is read or started.
  const r = rig();
  await assert.rejects(start({ launcher }, r), TypeError);
  assert.equal(r.t.proves.length, 0);
  assert.equal(r.t.factoryInputs.length, 0);
});

test("7h.04 a ProcessPoolRefusedError from the proof is the rejection, the same object", {
  skip: LINUX,
}, async () => {
  await load();
  const err = refuse([{ code: "not-linux", values: { platform: "darwin" } } as Refusal]);
  assert.ok(err instanceof ProcessPoolRefusedError);
  const r = rig({ proveError: err });
  await assert.rejects(start(NONE, r), (e: unknown) => e === err);
  assert.equal(r.t.factoryInputs.length, 0, "a factory was built after a refused proof");
  assert.equal(r.t.helperStarts.length, 0, "the helper started after a refused proof");
  assert.equal(r.t.fake.execs.length, 0, "an executor started after a refused proof");
});

// ---- 7h.05: the report and the pool's own facts -------------------------------------------------------------------

const printable = (s: string): boolean => /^[\x20-\x7e]*$/.test(s);

test("7h.05 NOT_CONTAINED holds the threat model's residuals within the wire's caps", async () => {
  let ns: Record<string, unknown>;
  try {
    ns = (await import(REPORT_PATH)) as Record<string, unknown>;
  } catch (e) {
    assert.fail("src/process/report.ts must exist and load: " + (e as Error).message);
  }
  const nc = ns.NOT_CONTAINED as Record<string, readonly string[]>;
  assert.deepEqual(Object.keys(nc).sort(), ["bubblewrap", "none", "operator", "uid"]);
  for (const [preset, lines] of Object.entries(nc)) {
    assert.ok(lines.length > 0 && lines.length <= 32, preset + ": at most 32 lines");
    for (const l of lines) {
      assert.ok(printable(l) && Buffer.byteLength(l) <= 256, preset + ": " + l);
    }
  }
  const text = (k: string) => (nc[k] ?? []).join("\n").toLowerCase();
  assert.match(text("none"), /network/);
  assert.match(text("none"), /environment/);
  assert.match(text("bubblewrap"), /shared memory/);
  assert.match(text("bubblewrap"), /seccomp/);
  assert.match(text("uid"), /network/);
  assert.match(text("uid"), /setpriv/);
  assert.match(text("uid"), /landlock/);
});

// A line names its subject: every pattern of a residual must match the same line. The wording is the implementation's.
test("7h.05 NOT_CONTAINED names each residual of the threat model", async () => {
  const { NOT_CONTAINED } = (await import(REPORT_PATH)) as {
    NOT_CONTAINED: Record<string, readonly string[]>;
  };
  const named = (preset: string, ...res: RegExp[]): boolean =>
    (NOT_CONTAINED[preset] ?? []).some((l) => res.every((re) => re.test(l)));
  const residuals: [string, string, ...RegExp[]][] = [
    ["none", "signalling the host and other children", /signal/i],
    ["none", "reading their memory at Yama scope 0", /yama|ptrace/i, /credential|input/i],
    ["none", "processes that outlive the call", /outlive|persist|survive|after the call/i],
    ["none", "writable package files", /writ/i, /package/i],
    ["none", "memory means the host's memory", /host'?s? memory|memory of the host/i],
    ["uid", "the host's uid and capabilities with code loaded from /tmp", /\/tmp/, /capabilit/i],
    ["uid", "no helper: network, CPU and slot outlast the deadline", /helper/i, /deadline/i],
    ["uid", "what a startup check of owner and mode misses", /start-?up/i, /access control list/i],
    ["bubblewrap", "a workspace checkout's .env is readable", /\.env/, /workspace|checkout/i],
  ];
  const missing = residuals.filter(([preset, , ...res]) => !named(preset, ...res));
  assert.deepEqual(
    missing.map(([preset, what]) => preset + ": " + what),
    [],
    "residuals no line names",
  );
  const uid = (NOT_CONTAINED.uid ?? []).join("\n");
  assert.doesNotMatch(uid, /slot runs setpriv/i, "a slot does not run setpriv");
  assert.doesNotMatch(
    uid,
    /issues\/635|#635/,
    "what a slot can write is checked: no line cites 635",
  );
});

// The residual lines as ADR 0024's threat model states them, and none of the lines they replace.
test("7h.05 NOT_CONTAINED carries the corrected residual lines and none of the lines they replace", async () => {
  const { NOT_CONTAINED } = (await import(REPORT_PATH)) as {
    NOT_CONTAINED: Record<string, readonly string[]>;
  };
  const want: Record<string, string[]> = {
    none: [
      "At Yama scope 0 an escaped verb can read the memory of the host and the other children, with credentials and other callers' inputs.",
      "A process an escaped verb starts can outlive the call.",
      "An escaped verb can exhaust the host's memory: each process it starts has its own data limit, no task limit applies, and shared memory is not counted.",
    ],
    bubblewrap: [
      "An escaped verb can exhaust the host's memory: each process has its own data limit, and anonymous and SysV shared memory is not counted.",
      "An escaped verb can load the machine with up to taskLimit processes.",
      "No seccomp filter restricts the child's system calls: a kernel bug is open to an escaped verb.",
      "An escaped verb can read the system directories, Node and the package, read-only.",
    ],
    uid: [
      "A slot can write wherever its uid may outside the package, and what it leaves stays after the call.",
      "An escaped verb can exhaust the host's memory: anonymous and SysV shared memory is not counted, and SysV segments, empty files and symbolic links in /dev/shm and /tmp outlive the kill; a long link holds a page of memory.",
      "No seccomp or Landlock filter restricts a slot's system calls: a kernel bug reaches the helper, the host's equal.",
      "If the host loads code from /tmp, an escaped verb can run its code as the host, with the host's uid and capabilities.",
      "While no helper runs, a slot's processes keep the network, CPU and slot past the deadline; maxProcesses such slots leave every call unavailable.",
      "After such a loss a restarted host refuses the uid range until the container restarts.",
      "Startup checks the owner and mode of setpriv, /bin/sh, env, cat, readlink and what they load: a change after startup, and an access control list, are not seen.",
      "A slot can read every file others may read, such as 0644 configuration and secret and token mounts, and every process's command line.",
    ],
  };
  const gone: Record<string, string[]> = {
    none: [
      "At Yama scope 0 an escaped verb can read their memory, with credentials and other callers' inputs.",
      "A process an escaped verb starts can outlive the call and survive after the call ends.",
      "No memory limit protects the host's memory: the limit shell's rlimits do not cap an escaped verb.",
    ],
    bubblewrap: [
      "Memory outside RLIMIT_DATA is not capped: shared memory and /dev/shm.",
      // A child cannot grow a file, so no file is named as memory it can fill.
      "An escaped verb can exhaust the host's memory: each process has its own data limit, and shared memory and /dev/shm are not counted.",
      "An escaped verb can exhaust the host's memory.",
      "A child may start up to taskLimit processes.",
      "No seccomp filter restricts the child's system calls.",
      "The package's files are readable inside the sandbox.",
    ],
    uid: [
      "A slot can write files outside the package where its uid may.",
      "Memory outside RLIMIT_DATA is not capped.",
      "An escaped verb can exhaust the host's memory: shared memory and files in /dev/shm and /tmp are not counted and outlive the kill.",
      "No seccomp or Landlock filter restricts a slot's system calls.",
      "The host's uid and capabilities are exceeded if the host loads code from /tmp.",
      "While no helper runs, a slot's processes keep the network, CPU and slot past the deadline.",
      "setpriv, /bin/sh, env, cat and readlink are trusted to be root-owned and closed; startup checks neither.",
      "A slot that can write one of those files runs its own code as the host or in later calls: see https://github.com/restact/restact-js/issues/635",
      "setpriv's loader and libraries, /bin/sh, env, cat and readlink are trusted to be root-owned and closed; startup does not check them.",
      "A slot that can write setpriv's loader or a library it loads runs its own code as the host, with its four capabilities, at the next start.",
      "A slot that can write /bin/sh, env, cat or readlink carries an escape into later calls: https://github.com/restact/restact-js/issues/635",
    ],
  };
  for (const [preset, lines] of Object.entries(want)) {
    const have = NOT_CONTAINED[preset] ?? [];
    assert.deepEqual(
      lines.filter((l) => !have.includes(l)),
      [],
      preset + ": lines missing",
    );
    assert.deepEqual(
      (gone[preset] ?? []).filter((l) => have.includes(l)),
      [],
      preset + ": lines that were to be replaced",
    );
  }
});

test("7h.05 uncontained with a preset adds a line that the reach test did not run", {
  skip: LINUX,
}, async () => {
  const { NOT_CONTAINED } = (await import(REPORT_PATH)) as {
    NOT_CONTAINED: Record<string, readonly string[]>;
  };
  const skipped = (p: ContainmentProof): ContainmentProof => ({ ...p, reach: "skipped" });
  const cases = [
    { name: "bubblewrap", options: { launcher: "bubblewrap" }, proof: skipped(proofBwrap()) },
    { name: "uid", options: UID_OPTIONS, proof: skipped(proofUid(300_000, 4)) },
  ] as const;
  for (const c of cases) {
    const r = rig({ proof: c.proof });
    await withPool(
      { memoryLimitBytes: MIN_MEMORY, ...c.options, uncontained: true },
      r,
      async (p) => {
        const rep = p.containment as { reach: string; notContained: readonly string[] };
        assert.equal(rep.reach, "skip", c.name);
        const base = NOT_CONTAINED[c.name] ?? [];
        assert.equal(rep.notContained.length, base.length + 1, c.name + ": one line is added");
        for (const l of base) assert.ok(rep.notContained.includes(l), c.name + ": lost " + l);
        const added = rep.notContained.filter((l) => !base.includes(l));
        assert.match(added.join(), /reach/i, c.name);
        assert.match(added.join(), /not run|did not|skipped|not tested/i, c.name);
        assert.ok(
          added.every((l) => printable(l) && Buffer.byteLength(l) <= 256),
          c.name,
        );
        assert.ok(rep.notContained.length <= 32, c.name);
      },
    );
  }
});

test("7h.05 the report per preset, from canned proofs", { skip: LINUX }, async () => {
  const { NOT_CONTAINED } = (await import(REPORT_PATH)) as {
    NOT_CONTAINED: Record<string, readonly string[]>;
  };
  const cases = [
    {
      name: "none",
      options: NONE,
      proof: proofNone(),
      reach: "skip",
      uncontained: true,
      task: false,
    },
    {
      name: "bubblewrap",
      options: { memoryLimitBytes: MIN_MEMORY },
      proof: proofBwrap(),
      reach: "test",
      uncontained: false,
      task: true,
    },
    {
      name: "uid",
      options: { launcher: "uid", uidBase: 300_000, maxProcesses: 9, memoryLimitBytes: MIN_MEMORY },
      proof: proofUid(),
      reach: "test",
      uncontained: false,
      task: true,
    },
  ] as const;
  for (const c of cases) {
    const r = rig({ proof: c.proof });
    await withPool(c.options, r, async (p) => {
      const rep = p.containment as Record<string, unknown> & {
        limits: Record<string, unknown>;
        uidRange?: unknown;
      };
      assert.equal(rep.preset, c.name);
      assert.equal(typeof rep.presetVersion, "string");
      assert.ok(Buffer.byteLength(rep.presetVersion as string) <= 64, c.name + ": presetVersion");
      assert.equal(rep.reach, c.reach, c.name);
      assert.equal(rep.uncontained, c.uncontained, c.name);
      assert.deepEqual(rep.notContained, NOT_CONTAINED[c.name], c.name + ": notContained");
      assert.deepEqual(rep.limits, {
        memoryLimitBytes: MIN_MEMORY,
        ...(c.task ? { taskLimit: 32 } : {}),
        stackBytes: 8_388_608,
      });
      assert.equal(
        Object.hasOwn(rep.limits, "taskLimit"),
        c.task,
        c.name + ": taskLimit only with a preset",
      );
      assert.equal(rep.wasmMaxMemoryBytes, 33_554_432, "896 MiB clamps wasm memory to 32 MiB");
      assert.equal(Object.isFrozen(rep), true, c.name + ": the report is frozen");
      assert.equal(Object.isFrozen(rep.limits), true, c.name + ": its limits are frozen");
      assert.equal(p.memoryLimitBytes, MIN_MEMORY);
      assert.equal(Object.hasOwn(rep, "uidRange"), c.name === "uid");
      if (c.name === "uid")
        assert.deepEqual(rep.uidRange, { first: 300_000, last: 300_009, helper: 300_009 });
    });
    assert.equal(
      r.t.helperStarts.length,
      c.name === "uid" ? 1 : 0,
      c.name + ": the uid helper only under uid",
    );
  }
});

test("7h.05 a long preset version is cut to 64 printable bytes, and the pool's defaults are the spec's", {
  skip: LINUX,
}, async () => {
  const r = rig({ proof: proofBwrap("bubblewrap " + "9".repeat(300)) });
  await withPool({}, r, async (p) => {
    const v = (p.containment as { presetVersion: string }).presetVersion;
    assert.ok(Buffer.byteLength(v) <= 64 && printable(v), "presetVersion " + JSON.stringify(v));
    assert.equal(p.memoryLimitBytes, 1_073_741_824);
    assert.equal(p.maxOutputBytes, 67_108_850);
    assert.equal(p.wasmVerbs.maxComponentBytes, 2_097_152);
    assert.equal(p.wasmVerbs.maxMemoryBytes, 67_108_864, "the clamp at 1024 MiB");
    assert.equal(p.wasmVerbs.pin, pin);
    assert.equal(p.httpFrames, true);
    assert.equal(p.heapCap, true);
    assert.equal(p.asyncImports, true);
    assert.equal(p.preempts, true);
    assert.equal(p.composes, true);
    await flush();
    assert.equal(p.executors.spare, 2, "size defaults to 2 spares");
  });
  const input = r.t.factoryInputs[0];
  assert.ok(input, "the factory was built");
  assert.equal(input.pin, pin, "the factory is given the pinned runner's pin");
  assert.equal(input.integrity, integrityDigest);
  assert.equal(input.memoryCeiling, 67_108_864, "the wasm clamp is the executor's ceiling");
  const proto = Object.getPrototypeOf(input.preset);
  assert.ok(proto === Object.prototype || proto === null, "the preset is a plain object");
  assert.equal(typeof input.preset.afterHello, "function", "bubblewrap's preset checks its init");
  assert.equal(typeof input.preset.end, "function");
  assert.equal(
    typeof input.preset.classifyExit,
    "function",
    "bubblewrap's preset classifies an exit before the hello",
  );
  assert.equal(Object.hasOwn(input.preset, "blocked"), false, "only uid's preset can be blocked");
  const proof = r.t.proves[0];
  assert.ok(proof, "prove ran");
  assert.equal(proof.reach, "test");
  assert.equal(proof.memoryLimitBytes, 1_073_741_824);
  assert.equal(proof.size, 2);
  assert.equal(proof.maxProcesses, 9);
  assert.equal(proof.maxQueuedBytes, 268_435_456);
  assert.equal(proof.taskLimit, 32);
  assert.equal(proof.launcher.preset?.k, "bubblewrap");
});

test("7h.05 maxTicks, a lowered wasmMaxMemoryBytes and the uncontained proof input reach their places", {
  skip: LINUX,
}, async () => {
  const r = rig();
  await withPool({ ...NONE, maxTicks: 777, wasmMaxMemoryBytes: 65_536 }, r, async (p) => {
    assert.equal(p.wasmVerbs.maxMemoryBytes, 65_536);
  });
  assert.equal(r.t.factoryInputs[0]?.maxTicks, 777);
  assert.equal(r.t.factoryInputs[0]?.memoryCeiling, 65_536);
  assert.equal(r.t.proves[0]?.reach, "skip", "uncontained asks the proof to skip the reach tests");
  assert.equal(r.t.proves[0]?.launcher.preset, undefined);
  assert.equal(Object.hasOwn(r.t.proves[0] as object, "taskLimit"), false);
});

// ---- 7h.06 and 7h.07: the calls -----------------------------------------------------------------------------------

test("7h.06 tree and maxRunningPerKey reach the scheduler: a tenant's second tree waits while another tenant starts", {
  skip: LINUX,
}, async () => {
  const r = rig();
  await withPool({ ...NONE, size: 3, maxProcesses: 3, maxRunningPerKey: 1 }, r, async (p) => {
    const call = (name: string, tenant: string) =>
      p.invoke(name, bytes(""), { deadlineMs: 20_000, tree: { token: "tok-" + name, tenant } });
    const a1 = call("a1", TREE_A);
    const a2 = call("a2", TREE_A);
    const b1 = call("b1", TREE_B);
    await flush();
    assert.deepEqual(sources(r).sort(), ["a1", "b1"], "a2 waits on tenant a's share");
    execOf(r, "a1").done();
    await flush();
    assert.deepEqual(sources(r).sort(), ["a1", "a2", "b1"], "a2 starts when a1 ends");
    for (const n of ["a2", "b1"]) execOf(r, n).done();
    const done = await Promise.all([a1, a2, b1]);
    assert.deepEqual(done.map(code), ["ok", "ok", "ok"]);
  });
});

test("7h.06b with every slot lost and the byte ceiling held by queued calls, a call gets the operator refusal", {
  skip: LINUX,
}, async () => {
  const r = rig();
  r.t.fake = fakeFactory({ endMode: "manual" }); // a killed executor's end never comes: the slot is lost
  const options = { ...NONE, size: 1, maxProcesses: 1, maxQueuedBytes: 16 * MIB };
  await withPool(options, r, async (p) => {
    const a = p.invoke("a", new Uint8Array(0), { deadlineMs: 100 });
    await flush();
    assert.equal(r.t.fake.execs[0]?.sent.length, 1, "the first job never started");
    const big = new Uint8Array(8 * MIB - 2);
    const q1 = watch(p.invoke("q", big, { deadlineMs: 60_000 }));
    const q2 = watch(p.invoke("q", big, { deadlineMs: 60_000 }));
    const full = await p.invoke("b", new Uint8Array(0), { deadlineMs: 1000 });
    assert.equal(!full.ok && full.error.message, "the pool is at capacity");
    assert.equal(code(await a), "timeout");
    const until = performance.now() + 20_000;
    while (p.executors.lost !== 1) {
      assert.ok(performance.now() < until, "the slot was never lost: the test proved nothing");
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual([q1.done, q2.done], [false, false], "a queued call ended: its bytes are free");
    const b = await p.invoke("b", new Uint8Array(0), { deadlineMs: 1000 });
    assert.equal(
      !b.ok && b.error.message,
      "operator: every executor slot is lost; restart the host process",
    );
    assert.equal(!b.ok && "retryAfterMs" in b.error, false);
  });
});

test("7h.06 maxQueue and maxProcesses reach the scheduler: a full queue is unavailable", {
  skip: LINUX,
}, async () => {
  const r = rig();
  await withPool({ ...NONE, size: 1, maxProcesses: 1, maxQueue: 1 }, r, async (p) => {
    const held = p.invoke("held", bytes(""), { deadlineMs: 20_000 });
    await flush();
    const queued = watch(p.invoke("queued", bytes(""), { deadlineMs: 20_000 }));
    await flush();
    const refused = await p.invoke("third", bytes(""), { deadlineMs: 20_000 });
    assert.equal(code(refused), "unavailable", "the third call has no place");
    assert.equal(queued.done, false, "the second call waits");
    execOf(r, "held").done();
    await held;
    await flush();
    execOf(r, "queued").done();
    await flush();
    assert.equal(code(queued.value as Outcome), "ok");
    assert.equal(sources(r).includes("third"), false);
  });
});

test("7h.07 a malformed tree and a 129-character correlationId are host-error and reach no executor", {
  skip: LINUX,
}, async () => {
  const r = rig();
  await withPool(NONE, r, async (p) => {
    const bad: Record<string, unknown>[] = [
      { tree: { token: "x", tenant: "NOT-HEX" } },
      { tree: "tree" },
      { correlationId: "c".repeat(129) },
      { correlationId: "has space" },
      { correlationId: "" },
    ];
    for (const extra of bad) {
      const o = await p.invoke(verb("return 1"), bytes(""), { deadlineMs: 5_000, ...extra });
      assert.equal(code(o), "host-error", JSON.stringify(extra));
    }
    const v = await p.validate(verb("return 1"), { correlationId: "c".repeat(129) });
    assert.equal(code(v), "host-error");
    const c = await p.wasmVerbs.compile(fixture("identity"), {
      recompile: false,
      correlationId: "c".repeat(129),
    });
    assert.equal(code(c), "host-error");
    await flush();
    assert.deepEqual(sources(r), [], "no job reached an executor");
    // A correlationId of 128 is accepted.
    const w = watch(
      p.invoke("edge", bytes(""), { deadlineMs: 5_000, correlationId: "c".repeat(128) }),
    );
    await flush();
    assert.deepEqual(sources(r), ["edge"]);
    execOf(r, "edge").done();
    await flush();
    assert.equal(code(w.value as Outcome), "ok");
  });
});

// ---- 7h.08: the pin (R6) --------------------------------------------------------------------------------------------

const OPTION_NAMES = [
  "launcher",
  "maxProcesses",
  "maxQueue",
  "maxQueuedBytes",
  "maxRunningPerKey",
  "maxTicks",
  "memoryLimitBytes",
  "onEvent",
  "onLog",
  "precompile",
  "size",
  "taskLimit",
  "trustedLauncher",
  "uidBase",
  "uncontained",
  "wasmMaxMemoryBytes",
];

test("7h.08 only the sixteen options are read, each once, before any error is raised", async () => {
  await load();
  const seen = new Map<string, number>();
  const note = (k: string | symbol) => {
    if (typeof k === "string") seen.set(k, (seen.get(k) ?? 0) + 1);
  };
  // size 0 is a RangeError, so the check runs to its end and reads every name.
  const proxy = new Proxy(
    { size: 0, uncontained: true },
    {
      get(t, k, rc) {
        note(k);
        return Reflect.get(t, k, rc);
      },
      has(t, k) {
        note(k);
        return Reflect.has(t, k);
      },
      getOwnPropertyDescriptor(t, k) {
        note(k);
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    },
  );
  const r = rig();
  await assert.rejects(start(proxy, r), RangeError);
  assert.deepEqual(
    [...seen.keys()].sort(),
    OPTION_NAMES,
    "a seventeenth name was read or one is missing",
  );
  assert.equal(r.t.proves.length, 0);
  // A named option is read through get once: a getter that changes its answer cannot split the check from the use.
  let reads = 0;
  const flip = {
    uncontained: true,
    get memoryLimitBytes() {
      reads += 1;
      return reads === 1 ? MIN_MEMORY : 1;
    },
  };
  const r2 = rig();
  const p: unknown = await start(flip, r2).catch((e: unknown) => e);
  if (LINUX) assert.ok(p instanceof ProcessPoolRefusedError && p.code === "not-linux");
  else if (p instanceof Error) assert.ok(p instanceof RangeError || p instanceof TypeError);
  else {
    const pool = p as Pool;
    assert.equal(pool.memoryLimitBytes, MIN_MEMORY, "the option was read a second time");
    await pool.close();
  }
  assert.equal(reads, 1, "memoryLimitBytes was read " + String(reads) + " times");
});

async function forwardingProbe(
  callOptions: (forward: unknown, rawLog: unknown) => Record<string, unknown>,
) {
  const forward = { called: 0 };
  const rawLog = { called: 0 };
  const imported = { called: 0 };
  const r = rig();
  const f = async () => {
    forward.called += 1;
    return { k: "ok", v: bytes("f") };
  };
  const l = () => {
    rawLog.called += 1;
  };
  const opts = (extra: Record<string, unknown> = {}) => ({ ...callOptions(f, l), ...extra });
  // No onLog is given, so the job asks for no log lines; a line the fake sends anyway reaches no sink, and rawLog fires
  // only if a call field made the job a forwarded one.
  const noRawLogs = async (e: FakeExec, what: string) => {
    assert.equal((e.sent[0] as { log: unknown }).log, false, what + ": the job asks for logs");
    e.post({ t: "log", e: { stream: "log", line: "from the child" } });
    await flush();
  };
  await withPool(NONE, r, async (p) => {
    const imports = {
      compose: {
        invoke: async () => {
          imported.called += 1;
          return bytes("v");
        },
      },
    };
    // invoke: the child asks for compose and the caller's own import answers it.
    const w = watch(p.invoke("inv", bytes(""), opts({ deadlineMs: 20_000, imports })));
    await flush();
    const e = execOf(r, "inv");
    await noRawLogs(e, "invoke");
    e.bridge(1, "compose");
    await flush();
    assert.equal(imported.called, 1, "the caller's import was not called");
    e.done();
    await flush();
    assert.equal(code(w.value as Outcome), "ok");
    // validate, compile and a wasm invoke carry the same fields and none of them reaches a forwarder.
    const v = watch(p.validate("val", opts()));
    await flush();
    // A validate job's outcome carries no value, as the dispatch checks.
    await noRawLogs(execOf(r, "val"), "validate");
    execOf(r, "val").done({ ok: true, value: undefined as never });
    await flush();
    assert.equal(code(v.value as Outcome), "ok");
    const c = watch(p.wasmVerbs.compile(fixture("identity"), opts({ recompile: false })));
    await flush();
    const ce = r.t.fake.execs.find((x) => x.busy);
    assert.ok(ce, "compile reached an executor");
    await noRawLogs(ce, "compile");
    ce.done();
    await flush();
    const wi = watch(
      p.wasmVerbs.invoke(
        fixture("identity"),
        bytes(""),
        opts({
          deadlineMs: 20_000,
          expectedSha256: "ab".repeat(32),
          fuel: 1000,
          memoryBytes: 65_536,
        }),
      ),
    );
    await flush();
    const we = r.t.fake.execs.find((x) => x.busy);
    assert.ok(we, "wasm invoke reached an executor");
    await noRawLogs(we, "wasm invoke");
    we.done();
    await flush();
    assert.ok(c.done && wi.done, "compile and wasm invoke settled");
  });
  const jobs = r.t.fake.execs.flatMap((e) => e.sent as object[]);
  assert.ok(jobs.length >= 4, "four jobs reached executors, got " + jobs.length);
  for (const j of jobs) assert.equal((j as { log: unknown }).log, false, "a job asks for raw logs");
  assert.equal(forward.called, 0, "a call field reached the forwarder");
  assert.equal(rawLog.called, 0, "a call field reached the raw log sink");
}

test("7h.08 call options named forwarding, __forwarding and rawLog reach neither the forwarder nor the sink", {
  skip: LINUX,
}, async () => {
  await forwardingProbe((forward, rawLog) => ({
    forwarding: { forward, rawLog, log: true },
    __forwarding: { forward, rawLog, log: true },
    rawLog,
  }));
});

test("7h.08 a polluted Object.prototype.forwarding reaches neither the forwarder nor the sink", {
  skip: LINUX,
}, async () => {
  const proto = Object.prototype as Record<string, unknown>;
  try {
    await forwardingProbe((forward, rawLog) => {
      proto.forwarding = { forward, rawLog, log: true };
      proto.fw = { forward, rawLog, log: true };
      proto.__forwarding = { forward, rawLog, log: true };
      proto.rawLog = rawLog;
      return {};
    });
  } finally {
    delete proto.forwarding;
    delete proto.fw;
    delete proto.__forwarding;
    delete proto.rawLog;
  }
});

// ---- 7h.09 and 7h.10: the forwarding pool --------------------------------------------------------------------------

test("7h.09 a forwarded call logs raw, sends the child's imports to the forwarder and ignores a caller's imports", {
  skip: LINUX,
}, async () => {
  const r = rig();
  const seen: unknown[][] = [];
  const reply = { k: "ok", v: bytes("v") };
  const forward = async (iface: string, fn: string, args: readonly unknown[]) => {
    seen.push([iface, fn, [...args]]);
    return reply;
  };
  let callerImport = 0;
  const bump = () => {
    callerImport += 1;
  };
  await withPool(
    NONE,
    r,
    async (p) => {
      const w = watch(
        p.invoke("fw", bytes(""), {
          deadlineMs: 20_000,
          signal: new AbortController().signal,
          forwarding: { forward, rawLog: () => {}, log: true },
          // The forwarding pool takes no imports or onLog: a caller's are never used.
          imports: { compose: { invoke: () => bump() } },
          onLog: () => bump(),
        }),
      );
      await flush();
      const e = execOf(r, "fw");
      assert.equal((e.sent[0] as { log: unknown }).log, true, "the job asks for raw logs");
      e.bridge(1, "compose");
      await flush();
      assert.deepEqual(seen, [["compose", "invoke", ["verb", new Uint8Array(0)]]]);
      assert.equal(e.replies[0]?.r, reply, "the forwarder's reply is passed on unchanged");
      assert.equal(callerImport, 0, "a caller's import ran on the forwarding pool");
      e.done();
      await flush();
      assert.equal(code(w.value as Outcome), "ok");
    },
    "forwarding",
  );
});

test("7h.09 a closed forwarding pool answers unavailable with reason closed, and the plain pool has no reason", {
  skip: LINUX,
}, async () => {
  for (const mode of ["forwarding", "plain"] as const) {
    const r = rig();
    const p = await start(NONE, r, mode);
    await p.close();
    const o = await p.invoke("late", bytes(""), {
      deadlineMs: 5_000,
      signal: new AbortController().signal,
      forwarding: { forward: never, rawLog: () => {}, log: true },
    });
    assert.ok(!o.ok, mode);
    assert.equal(o.error.code, "unavailable", mode);
    if (mode === "forwarding") assert.equal(o.error.reason, "closed");
    else
      assert.equal(
        Object.hasOwn(o.error, "reason"),
        false,
        "the plain pool's error has no reason key",
      );
    assert.deepEqual(sources(r), [], mode + ": a call after close reached an executor");
  }
});

test("7h.09 a refused forwarded call carries the scheduler's reason on a new error object", {
  skip: LINUX,
}, async () => {
  const r = rig();
  await withPool(
    { ...NONE, size: 1, maxProcesses: 1, maxQueue: 0 },
    r,
    async (p) => {
      const fwd = { forward: never, rawLog: () => {}, log: true };
      const call = (n: string) =>
        p.invoke(n, bytes(""), {
          deadlineMs: 20_000,
          signal: new AbortController().signal,
          forwarding: fwd,
        });
      const held = call("held");
      await flush();
      const o = await call("full");
      assert.ok(!o.ok);
      assert.equal(o.error.code, "unavailable");
      assert.equal(o.error.reason, "queue-full");
      execOf(r, "held").done();
      await held;
    },
    "forwarding",
  );
});

test("7h.10 the forwarding pool has the X1 members at run time", { skip: LINUX }, async () => {
  const { startForwardingPool } = await load();
  // startForwardingPool reaches the real proof; a bad option rejects before it, so only the export's shape is read here.
  assert.equal(startForwardingPool.length >= 1, true);
  await assert.rejects(
    startForwardingPool({ size: 0, uncontained: true }, { extraReachTargets: [] }),
    RangeError,
  );
  const r = rig({ proof: proofNone() });
  await withPool(
    NONE,
    r,
    async (p) => {
      for (const k of [
        "containment",
        "memoryLimitBytes",
        "maxOutputBytes",
        "invoke",
        "validate",
        "close",
      ]) {
        assert.ok(k in p, "missing " + k);
      }
      for (const k of ["compile", "invoke"])
        assert.equal(typeof p.wasmVerbs[k], "function", "wasmVerbs." + k);
      assert.equal(typeof p.wasmVerbs.maxComponentBytes, "number");
      assert.equal(typeof p.wasmVerbs.maxMemoryBytes, "number");
      const plain = await start(NONE, rig({ proof: proofNone() }), "plain");
      try {
        assert.deepEqual(
          p.containment,
          plain.containment,
          "the forwarding pool reports the same containment",
        );
      } finally {
        await plain.close();
      }
    },
    "forwarding",
  );
});

test("7h.10a the forwarding pool carries its checked maxProcesses and maxQueue", {
  skip: LINUX,
}, async () => {
  for (const [given, maxProcesses, maxQueue] of [
    [{}, 9, 64],
    [{ maxProcesses: 3, maxQueue: 5 }, 3, 5],
    [{ maxProcesses: 1, maxQueue: 0 }, 1, 0],
  ] as const) {
    await withPool(
      { ...NONE, ...given },
      rig(),
      async (p) => {
        assert.equal(p.maxProcesses, maxProcesses);
        assert.equal(p.maxQueue, maxQueue);
      },
      "forwarding",
    );
  }
});

test("7h.10b the two values stay as checked when the option getters change their answers", {
  skip: LINUX,
}, async () => {
  const reads = { maxProcesses: 0, maxQueue: 0 };
  const options = {
    ...NONE,
    get maxProcesses() {
      return reads.maxProcesses++ === 0 ? 3 : 7;
    },
    get maxQueue() {
      return reads.maxQueue++ === 0 ? 0 : 5;
    },
  };
  await withPool(
    options,
    rig(),
    async (p) => {
      for (let i = 0; i < 2; i++) assert.deepEqual([p.maxProcesses, p.maxQueue], [3, 0]);
      assert.deepEqual(reads, { maxProcesses: 1, maxQueue: 1 });
    },
    "forwarding",
  );
});

test("7h.10c the plain pool has neither as an own member", { skip: LINUX }, async () => {
  await withPool(NONE, rig(), async (p) => {
    assert.equal(Object.hasOwn(p, "maxProcesses"), false);
    assert.equal(Object.hasOwn(p, "maxQueue"), false);
  });
});

// This pool's option is maxProcesses; it ignores maxWorkers without a word.
test("9a.11 a stalled composition on this pool tells the operator to raise maxProcesses", {
  skip: LINUX,
}, async () => {
  const r = rig();
  const events: { kind: string; fix?: string }[] = [];
  const options = {
    ...NONE,
    size: 1,
    maxProcesses: 1,
    onEvent: (e: never) => void events.push(e),
  };
  await withPool(options, r, async (p) => {
    const tree = { token: "tok-a", tenant: TREE_A };
    const children: Outcome[] = [];
    const invoke = async () => {
      children.push(
        await p.invoke("child", bytes(""), {
          deadlineMs: 5_000,
          tree: { ...tree, nested: true },
        }),
      );
      return bytes("");
    };
    const imports = { compose: { invoke } };
    const root = watch(p.invoke("root", bytes(""), { deadlineMs: 20_000, tree, imports }));
    await flush();
    execOf(r, "root").bridge(1, "compose");
    await flush();
    assert.equal(children.length, 1, "the child was not refused: the test proved nothing");
    const stalls = events.filter((e) => e.kind === "compose-stalled");
    assert.equal(stalls.length, 1, JSON.stringify(events));
    assert.equal(stalls[0]?.fix, "raise maxProcesses: every executor waits on a composed call");
    execOf(r, "root").done();
    await flush();
    assert.equal(code(root.value as Outcome), "ok");
  });
});

// ---- 7h.11: close, with real children ------------------------------------------------------------------------------

test("7h.11 close(): a queued call is unavailable, a running call reaches its deadline, no child is left", {
  skip: LINUX,
}, async () => {
  await loadReal();
  const spawned: Spawned[] = [];
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  const r = rig({
    real: true,
    wrapReal: (i) => ({
      ...i,
      spawn: (spec: unknown) => {
        const sp = spawnChild(spec as never);
        spawned.push(sp);
        return sp;
      },
    }),
  });
  const p = await start({ ...NONE, size: 1, maxProcesses: 1, maxQueue: 2 }, r);
  try {
    const running = p.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 1_500 });
    await flush();
    const queued = p.invoke(verb("return 1"), bytes(""), { deadlineMs: 1_500 });
    await flush();
    const closing = p.close();
    const q = await queued;
    assert.ok(!q.ok);
    assert.equal(q.error.code, "unavailable");
    assert.match(String(q.error.message), /the pool is closed/);
    const ran = await running;
    assert.equal(code(ran), "timeout", "the running call ends at its deadline");
    await closing;
    assert.ok(spawned.length >= 1, "the spawn seam fired, so the test saw a real child");
    for (const sp of spawned) {
      assert.equal(
        existsSync("/proc/" + String(sp.pid)),
        false,
        "child " + String(sp.pid) + " is still there",
      );
    }
    await p.close(); // a second close is a no-op
  } finally {
    await reapAll(spawned);
    await p.close();
  }
});

// ---- 7h.12: one entry publishes the pool -------------------------------------------------------------------------------------

test("7h.12 pool.ts is published by the ./process entry and by no other", () => {
  for (const f of ["pool.ts", "index.ts"]) {
    assert.ok(existsSync(join(PKG, "src/node/process", f)), `src/node/process/${f} must exist`);
  }
  for (const e of [
    "src/index.ts",
    "src/node/index.ts",
    "src/contract/index.ts",
    "src/workerd/index.ts",
  ]) {
    assert.doesNotMatch(
      readFileSync(join(PKG, e), "utf8"),
      /process\/pool|createProcessPool|startForwardingPool/,
      e,
    );
  }
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(pkg.exports), [
    ".",
    "./node",
    "./process",
    "./process/server",
    "./contract",
    "./workerd",
    "./workerd/executor",
    "./workerd/js-child",
    "./workerd/wr-child",
    "./workerd/cc-child",
    "./workerd/external",
  ]);
  assert.deepEqual(
    Object.keys(pkg.exports).filter((k) => /process|pool/.test(k)),
    ["./process", "./process/server"],
  );
});

// ---- 7h.13: precompile ----------------------------------------------------------------------------------------------

// A fake child that exits when its group is killed, so a pool of unready spares closes. The real factory runs over it.
function spawnSeam() {
  const specs: { precompile?: string }[] = [];
  const seam = (spec: unknown): Spawned => {
    specs.push(spec as { precompile?: string });
    const f = fakeSpawned();
    const kill = f.sp.killGroup.bind(f.sp);
    f.sp.killGroup = () => {
      const sent = kill();
      f.exit(null, "SIGKILL");
      return sent;
    };
    return f.sp as unknown as Spawned;
  };
  return { specs, seam };
}

test("7h.13 precompile defaults to js and each value reaches every spare's spawn spec", {
  skip: LINUX,
}, async () => {
  await loadReal();
  for (const value of [undefined, "none", "js", "wasm-run", "compile"] as const) {
    const s = spawnSeam();
    const r = rig({ real: true, wrapReal: (i) => ({ ...i, spawn: s.seam }) });
    const opts =
      value === undefined
        ? { ...NONE, size: 3, maxProcesses: 3 }
        : { ...NONE, size: 3, maxProcesses: 3, precompile: value };
    const p = await start(opts, r);
    try {
      for (let n = 0; n < 100 && s.specs.length < 3; n++) await tick();
      assert.equal(s.specs.length, 3, "one spawn per spare");
      assert.deepEqual(
        s.specs.map((x) => x.precompile),
        Array(3).fill(value ?? "js"),
        String(value),
      );
      assert.equal(r.t.factoryInputs[0]?.precompile, value ?? "js");
    } finally {
      await p.close();
    }
  }
});

test("7h.13 a precompile that is not a string is a TypeError, an unknown string a RangeError, and no proof runs", async () => {
  await load();
  const cases: [unknown, ErrorConstructor][] = [
    [5, TypeError],
    [null, TypeError],
    [true, TypeError],
    ["all", RangeError],
    ["", RangeError],
    ["JS", RangeError],
  ];
  for (const [value, kind] of cases) {
    const r = rig();
    await assert.rejects(
      start({ ...NONE, precompile: value }, r),
      (e: Error) => e instanceof kind && /precompile/.test(e.message),
      JSON.stringify(value),
    );
    assert.equal(r.t.proves.length, 0, JSON.stringify(value) + ": prove ran");
    assert.equal(r.t.factoryInputs.length, 0);
  }
});

test("7h.13 an inherited precompile is not an option", { skip: LINUX }, async () => {
  const proto = Object.prototype as Record<string, unknown>;
  proto.precompile = "bogus";
  try {
    const r = rig();
    const p = await start(NONE, r);
    await p.close();
    assert.equal(r.t.factoryInputs[0]?.precompile, "js", "a polluted prototype set the precompile");
  } finally {
    delete proto.precompile;
  }
});

// ---- 7h.14 and 7h.15: the uid helper -------------------------------------------------------------------------------

const UID_OPTIONS = {
  launcher: "uid",
  uidBase: 300_000,
  maxProcesses: 4,
  memoryLimitBytes: MIN_MEMORY,
} as const;

test("673 preflight ends after the uid proof and a later pool proves the host again", {
  skip: LINUX,
}, async () => {
  const { startPool } = await load();
  const r = rig({ proof: proofUid(300_000, 4) });
  const report = await startPool(UID_OPTIONS, { extraReachTargets: [] }, r.deps, "preflight");
  assert.equal(r.t.proves.length, 1);
  assert.equal(r.t.proves[0]?.reach, "test");
  assert.equal(r.t.proves[0]?.memoryLimitBytes, MIN_MEMORY);
  assert.equal(r.t.helperStarts.length, 0);
  assert.equal(r.t.factoryInputs.length, 0);
  assert.equal(r.t.fake.execs.length, 0);
  assert.ok(Object.isFrozen(report));
  assert.deepEqual(report.uidRange, { first: 300_000, last: 300_004, helper: 300_004 });
  await withPool(UID_OPTIONS, r, async (pool) => {
    assert.equal(r.t.proves.length, 2);
    assert.equal(r.t.helperStarts.length, 1);
    assert.deepEqual(pool.containment, report);
  });
});

test("673 preflight rejects bad options before proof and keeps every refusal from the proof", async () => {
  const { startPool } = await load();
  const error = refuse(
    Array.from(
      { length: 17 },
      (_, i): Refusal => ({
        code: "uid-range",
        values: { id: 300_000 + i, place: i % 2 ? "/etc/group" : "/etc/passwd" },
      }),
    ),
  );
  const r = rig({ proveError: error });
  const preflight = (o: unknown) => startPool(o, { extraReachTargets: [] }, r.deps, "preflight");
  await assert.rejects(preflight({ ...UID_OPTIONS, maxProcesses: 1 }), RangeError);
  assert.equal(r.t.proves.length, 0);
  const valid = { ...UID_OPTIONS, maxProcesses: 16, uncontained: true };
  if (LINUX) {
    await assert.rejects(preflight(valid), { code: "not-linux" });
    assert.equal(r.t.proves.length, 0);
    return;
  }
  await assert.rejects(preflight(valid), (e) => {
    assert.ok(e instanceof ProcessPoolRefusedError);
    assert.deepEqual(e.refusals, error.refusals);
    assert.equal(e.message.match(/^Fix: /gm)?.length, 17);
    assert.equal(e.message.match(/^Docs: .*#uid-range$/gm)?.length, 17);
    return true;
  });
  assert.equal(r.t.proves.length, 1);
  assert.equal(r.t.proves[0]?.launcher.preset?.k, "uid");
  assert.equal(r.t.helperStarts.length, 0);
  assert.equal(r.t.factoryInputs.length, 0);
});

test("7h.14 the uid run-time helper starts with replyMs equal to the end's own wait, over the range", {
  skip: LINUX,
}, async () => {
  const h = fakeRuntimeHelper();
  const r = rig({ proof: proofUid(300_000, 4), helper: async () => h.helper });
  await withPool(UID_OPTIONS, r, async () => {
    assert.equal(r.t.helperStarts.length, 1, "one helper per pool");
    const o = r.t.helperStarts[0] as Record<string, unknown>;
    assert.equal(o.replyMs, END_WAIT_MS, "a helper reply must not outlast the end's wait");
    assert.deepEqual(o.range, { uidBase: 300_000, slots: 4 });
    assert.equal(typeof o.emit, "function", "the helper reports through the pool's events");
    const preset = r.t.factoryInputs[0]?.preset as Record<string, unknown>;
    assert.equal(typeof preset.beforeStart, "function");
    assert.equal(typeof preset.end, "function");
    assert.equal(typeof preset.blocked, "function", "the preset can be blocked by the helper");
  });
  assert.equal(h.t.closes, 1, "the helper closes once after the pool");
});

test("7h.14 a refused helper start rejects the pool and leaves no executor", {
  skip: LINUX,
}, async () => {
  await load();
  const err = refuse([
    { code: "helper-start", values: { status: "down", step: "start" } } as Refusal,
  ]);
  const r = rig({ proof: proofUid(300_000, 4), helper: async () => Promise.reject(err) });
  await assert.rejects(start(UID_OPTIONS, r), (e: unknown) => e === err);
  assert.equal(r.t.fake.execs.length, 0, "an executor started without its helper");
});

test("7h.15 a helper that is down reaches the operator with its fix, and a call that needs a child is refused", {
  skip: LINUX,
}, async () => {
  const { startRuntimeHelper } = await import("../src/node/process/helperRuntime.ts");
  let exit!: () => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((res) => {
    exit = () => res({ code: 1, signal: null });
  });
  const fake: Helper = {
    pid: 4242,
    startTime: 1n,
    kill: async () => ({ ok: true }),
    close: async () => ({ ok: true }),
    abandon: async () => {},
    exited: exited as never,
  };
  let real: RuntimeHelper | undefined;
  const r = rig({
    proof: proofUid(300_000, 4),
    reusable: false,
    helper: async () => {
      throw new Error("replaced below");
    },
  });
  // The real run-time helper over a fake process, so its events and its blocked answer are the real ones.
  r.deps.startRuntimeHelper = async (o) => {
    r.t.helperStarts.push(o);
    real = await startRuntimeHelper(o as never, { start: async () => fake, holders: () => [] });
    return real;
  };
  const events: { kind: string; fix?: string; correlationId: unknown }[] = [];
  const p = await start(
    { ...UID_OPTIONS, size: 1, maxProcesses: 2, onEvent: (e: never) => void events.push(e) },
    r,
  );
  try {
    const held = p.invoke("held", bytes(""), { deadlineMs: 20_000 });
    await flush();
    exit();
    await flush();
    const died = events.find((e) => e.kind === "helper-died");
    assert.ok(died, "the pool's onEvent saw no helper-died: " + JSON.stringify(events));
    const blocked = (real as RuntimeHelper).blocked();
    assert.ok(blocked, "the helper reads as down");
    assert.ok(
      typeof died.fix === "string" && died.fix.length > 0,
      "the event carries the fix text",
    );
    assert.equal(died.fix, blocked.fix, "the fix the operator reads is the preset's blocked() fix");
    // The call that holds the first place ends first. The spare is ready but is one-job: with the helper down its end could
    // not be shown, so it must not take the next call, and the replacement is blocked.
    execOf(r, "held").done();
    await held;
    await flush();
    const refused = await p.invoke("needs-a-child", bytes(""), { deadlineMs: 20_000 });
    assert.ok(!refused.ok);
    assert.equal(refused.error.code, "unavailable");
    assert.equal(
      refused.error.message,
      blocked.message,
      "the factory's blocked message is the answer",
    );
    assert.equal(
      Object.hasOwn(refused.error, "retryAfterMs"),
      false,
      "an operator refusal has no retry hint",
    );
    assert.equal(sources(r).includes("needs-a-child"), false);
  } finally {
    await p.close();
  }
});

// ---- 7h.16: a bubblewrap child that exits before its hello ---------------------------------------------------------------

// A bubblewrap child that never started (no child-pid in the outer's status stream, or an AppArmor restriction on the
// host) must not read as task-limit. The executor asks the preset's classifyExit(c: { slot, spawned }), which returns a
// Refusal or undefined, and the proof reads the same exit with the same host readings. A preset without the hook keeps
// the shell's answer. The hook under test is bwrapRuntime's own, given the host's readings through its hostUserns seam.
const HOST_OK: HostUserns = { apparmorRestrict: 0, maxUserNamespaces: 1000, release: "other" };
const HOST_APPARMOR: HostUserns = {
  apparmorRestrict: 1,
  maxUserNamespaces: 1000,
  release: "ubuntu 24.04",
};

async function exitBeforeHello(o: {
  status: { k: "ok"; childPid?: number; exitCode?: number } | { k: "malformed" };
  host: HostUserns;
  hook: boolean;
  stderr?: string;
}) {
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const fake = fakeSpawned({ pid: 5000 });
  fake.sp.statusNow = () => o.status as never;
  const spec = {
    launcher: { prefix: [], node: host.node, root: host.root },
    host,
    mode: "skip" as const,
    dataBytes: 1_073_741_824,
    taskLimit: 32,
    extraDescriptor: false,
  };
  const preset = o.hook ? bwrapRuntime({ hostUserns: () => o.host }) : {};
  const factory = createProcessFactory({
    spec: () => spec,
    pin: host.pin,
    integrity: host.integrity,
    preset: preset as never,
    precompile: "none",
    memoryCeiling: 33_554_432,
    emit: () => {},
    spawn: () => fake.sp as unknown as Spawned,
  } as never);
  const exec = factory.start(0);
  const exits: { start?: { classification: string } }[] = [];
  exec.onExit((e) => void exits.push(e as never));
  if (o.stderr !== undefined) fake.stderr(Buffer.from(o.stderr));
  fake.exit(1, null);
  await micro();
  await tick();
  // What the proof gives for the same exit, from classifyStart with the preset's readings.
  const proofCode = classifyStart(
    { k: "exited", code: 1, signal: null, stderrHead: o.stderr ?? "" },
    {
      shell: {
        mode: "skip",
        dataBytes: 1_073_741_824,
        taskLimit: 32,
        hostPid: host.pid,
        hostPidNamespace: host.pidNamespace,
        node: host.node,
        root: host.root,
        packageFiles: [],
      } as never,
      userNamespace: host.userNamespace,
      preset: { status: o.status, host: o.host },
    },
  )[0]?.code;
  return { exits, proofCode };
}

test("7h.16 under bubblewrap a child that exits before its hello is classified as the proof would, not as task-limit", {
  skip: LINUX,
}, async () => {
  const cases = [
    { name: "no child-pid", status: { k: "ok" } as const, host: HOST_OK, want: "bwrap-userns" },
    {
      name: "malformed stream",
      status: { k: "malformed" } as const,
      host: HOST_OK,
      want: "bwrap-userns",
    },
    {
      name: "apparmor restriction",
      status: { k: "ok" } as const,
      host: HOST_APPARMOR,
      want: "bwrap-apparmor",
    },
    {
      name: "setup failure after the child-pid",
      status: { k: "ok", childPid: 7 } as const,
      host: HOST_OK,
      want: "bwrap-setup",
      stderr: "bwrap: setting up uid map: Permission denied\n",
    },
  ];
  for (const c of cases) {
    const t = await exitBeforeHello({
      status: c.status,
      host: c.host,
      hook: true,
      stderr: c.stderr,
    });
    assert.equal(t.proofCode, c.want, c.name + ": the proof's own code");
    assert.equal(t.exits.length, 1, c.name);
    assert.equal(
      t.exits[0]?.start?.classification,
      c.want,
      c.name + ": the executor's start classification",
    );
    assert.notEqual(t.exits[0]?.start?.classification, "task-limit", c.name);
  }
});

test("7h.16 a child the outer ran to an exit code, and a preset without the hook, keep the shell's answer", {
  skip: LINUX,
}, async () => {
  const ran = await exitBeforeHello({
    status: { k: "ok", childPid: 7, exitCode: 1 },
    host: HOST_OK,
    hook: true,
  });
  assert.equal(
    ran.exits[0]?.start?.classification,
    "task-limit",
    "a child that ran is the shell's to classify",
  );
  assert.equal(ran.proofCode, "task-limit");
  const bare = await exitBeforeHello({ status: { k: "ok" }, host: HOST_OK, hook: false });
  assert.equal(
    bare.exits[0]?.start?.classification,
    "task-limit",
    "no hook, no change for other presets",
  );
});

// ---- 7h.17 to 7h.25: spares, caps, own reads, forwarding and start failures ------------------------------------------

test("7h.17 a one-job child is replaced: three calls in a row each start on a ready spare", {
  skip: LINUX,
}, async () => {
  const r = rig({ reusable: false });
  await withPool({ ...NONE, size: 2, maxProcesses: 4 }, r, async (p) => {
    await flush();
    assert.equal(p.executors.spare, 2, "the pool starts with its spares");
    for (let i = 0; i < 3; i++) {
      const name = "call" + i;
      const ready = r.t.fake.execs.length;
      const w = watch(p.invoke(name, bytes(""), { deadlineMs: 20_000 }));
      await flush();
      assert.ok(
        r.t.fake.execs.indexOf(execOf(r, name)) < ready,
        "call " + i + " started a child of its own instead of taking a spare",
      );
      execOf(r, name).done();
      await flush();
      assert.equal(code(w.value as Outcome), "ok");
      assert.equal(p.executors.spare, 2, "the spares are back after call " + i);
    }
  });
});

test("7h.17 spares refill while size children are busy, up to maxProcesses", {
  skip: LINUX,
}, async () => {
  for (const c of [
    { maxProcesses: 4, spare: 2 },
    { maxProcesses: 3, spare: 1 },
  ]) {
    const r = rig({ reusable: false });
    await withPool({ ...NONE, size: 2, maxProcesses: c.maxProcesses }, r, async (p) => {
      await flush();
      const a = p.invoke("a", bytes(""), { deadlineMs: 20_000 });
      const b = p.invoke("b", bytes(""), { deadlineMs: 20_000 });
      await flush();
      assert.deepEqual(sources(r).sort(), ["a", "b"]);
      assert.equal(p.executors.spare, c.spare, "maxProcesses " + c.maxProcesses);
      assert.equal(p.executors.live, 2 + c.spare, "maxProcesses " + c.maxProcesses);
      for (const n of ["a", "b"]) execOf(r, n).done();
      assert.deepEqual((await Promise.all([a, b])).map(code), ["ok", "ok"]);
    });
  }
});

test("7h.18 heapBytes is capped as createPool caps it: no lower than the built-in heap is no cap", {
  skip: LINUX,
}, async () => {
  const r = rig();
  await withPool(NONE, r, async (p) => {
    const sentCap = async (name: string, heapBytes: number): Promise<unknown> => {
      const w = watch(p.invoke(name, bytes(""), { deadlineMs: 20_000, heapBytes }));
      await flush();
      const e = execOf(r, name);
      // A reusable executor holds the earlier calls' jobs too: the cap is the one of this call's job.
      const job = e.sent.find((j) => (j as { source: string }).source === name);
      const cap = (job as { heapBytes?: number }).heapBytes;
      e.done();
      await flush();
      assert.equal(code(w.value as Outcome), "ok", name + " heapBytes " + heapBytes);
      return cap;
    };
    assert.equal(await sentCap("big", 2 ** 32), undefined, "2**32 is no cap");
    assert.equal(await sentCap("builtin", 24 * MIB), undefined, "the built-in heap is no cap");
    assert.equal(await sentCap("low", 2 * MIB), 2 * MIB, "a lower cap is sent as it is");
    const bad = await p.invoke("bad", bytes(""), { deadlineMs: 20_000, heapBytes: 1000 });
    assert.ok(!bad.ok, "a cap under 1 MiB is refused");
    assert.equal(sources(r).includes("bad"), false);
  });
});

for (const [name, value] of [
  ["runMs", 5],
  ["heapBytes", 1000],
] as const)
  test(`7h.18 an inherited ${name} is no limit of a call that names none`, {
    skip: LINUX,
  }, async () => {
    const r = rig();
    await withPool(NONE, r, async (p) => {
      for (const kind of ["invoke", "validate"] as const) {
        const w = await pollutedAsync(name, value, async () => {
          const pending = watch(
            kind === "invoke"
              ? p.invoke(kind, bytes(""), { deadlineMs: 20_000 })
              : p.validate(kind, {}),
          );
          await flush();
          await sleep(30);
          return pending;
        });
        assert.equal(w.done, false, kind + " ended early: " + JSON.stringify(w.value));
        // A validate job's outcome carries no value, as the dispatch checks.
        execOf(r, kind).done(
          kind === "validate" ? { ok: true, value: undefined as never } : undefined,
        );
        await flush();
        assert.equal(code(w.value as Outcome), "ok", kind);
      }
    });
  });

test("7h.19 the pool's deps are own reads: a member on Object.prototype is never used", {
  skip: LINUX,
}, async () => {
  const mod = await load();
  const r = rig();
  const proto = Object.prototype as Record<string, unknown>;
  const names = ["readHostFacts", "readSystemLayout", "startRuntimeHelper"];
  // A throwing getter, so a read through the prototype fails the start.
  for (const n of names)
    Object.defineProperty(proto, n, {
      configurable: true,
      get() {
        throw new Error("a dep was read through the prototype: " + n);
      },
    });
  try {
    const deps = { prove: r.deps.prove, createProcessFactory: r.deps.createProcessFactory };
    const p = await mod.startPool(NONE, { extraReachTargets: [] }, deps as Deps, "plain");
    await p.close();
  } finally {
    for (const n of names) delete proto[n];
  }
  assert.equal(r.t.proves.length, 1, "the given prove ran");
});

test("7h.20 forwarding pool: a wasm invoke asks for raw logs and sends the child's imports to the forwarder", {
  skip: LINUX,
}, async () => {
  const r = rig();
  const raw: unknown[] = [];
  const seen: unknown[][] = [];
  let callerSide = 0;
  const bump = () => {
    callerSide += 1;
  };
  await withPool(
    NONE,
    r,
    async (p) => {
      const w = watch(
        p.wasmVerbs.invoke(fixture("identity"), bytes(""), {
          deadlineMs: 20_000,
          expectedSha256: "ab".repeat(32),
          fuel: 1000,
          memoryBytes: 65_536,
          forwarding: {
            forward: async (iface: string, fn: string) => {
              seen.push([iface, fn]);
              return { k: "ok", v: bytes("v") };
            },
            rawLog: (l: unknown) => void raw.push(l),
            log: true,
          },
          // The forwarding pool uses neither of these.
          imports: { compose: { invoke: bump } },
          onLog: bump,
        }),
      );
      await flush();
      const e = r.t.fake.execs.find((x) => x.busy);
      assert.ok(e, "the wasm invoke reached an executor");
      assert.equal((e.sent[0] as { log: unknown }).log, true, "the job asks for raw logs");
      e.post({ t: "log", e: { stream: "log", line: "hello" } });
      e.bridge(1, "compose");
      await flush();
      assert.deepEqual(raw, [{ stream: "log", line: "hello" }]);
      assert.deepEqual(seen, [["compose", "invoke"]]);
      assert.equal(callerSide, 0, "a caller's import or sink ran on the forwarding pool");
      e.done();
      await flush();
      assert.ok(w.done, "the call settled");
    },
    "forwarding",
  );
});

test("7h.20 forwarding pool: a call without forwarding is host-error and sends no job", {
  skip: LINUX,
}, async () => {
  const noop = async () => ({ k: "host" });
  const missing: (Record<string, unknown> | undefined)[] = [
    undefined,
    {},
    { forwarding: { forward: noop, log: true } },
    { forwarding: { forward: noop, rawLog: "not a function", log: true } },
    { forwarding: { forward: 1, rawLog: () => {}, log: true } },
    { forwarding: { forward: noop, rawLog: () => {} } },
    { forwarding: { forward: noop, rawLog: () => {}, log: 1 } },
    { forwarding: null },
  ];
  const wasm = { expectedSha256: "ab".repeat(32), fuel: 1000, memoryBytes: 65_536 };
  const calls: [string, (p: Pool, o: Record<string, unknown> | undefined) => Promise<Outcome>][] = [
    ["invoke", (p, o) => p.invoke("x", bytes(""), { deadlineMs: 5_000, ...o })],
    ["validate", (p, o) => p.validate("x", o)],
    ["compile", (p, o) => p.wasmVerbs.compile(fixture("identity"), { recompile: false, ...o })],
    [
      "wasm invoke",
      (p, o) =>
        p.wasmVerbs.invoke(fixture("identity"), bytes(""), {
          deadlineMs: 5_000,
          ...wasm,
          ...o,
        }),
    ],
  ];
  for (const [name, call] of calls) {
    const r = rig();
    await withPool(
      NONE,
      r,
      async (p) => {
        // Watched, not awaited: a row the pool wrongly serves stays pending, and must fail the test instead of hanging it.
        const got: string[] = [];
        for (const o of missing) {
          const w = watch(call(p, o));
          await flush();
          // The text too: the pool's catch-all has the same code, so a throw would look like this refusal.
          const v = w.value as { error?: { message?: string } } | undefined;
          got.push(
            JSON.stringify(o) +
              " " +
              (w.done ? code(w.value as Outcome) + " " + v?.error?.message : "served"),
          );
        }
        const why =
          "a forwarded call needs forwarding with forward and rawLog functions and a boolean log";
        assert.deepEqual(
          got,
          missing.map((o) => JSON.stringify(o) + " host-error " + why),
          name,
        );
        assert.equal(
          r.t.fake.execs.filter((e) => e.sent.length > 0).length,
          0,
          name + ": a job reached an executor",
        );
        // The same call with a forwarder is served, so the refusals above were about forwarding and nothing else.
        void call(p, { forwarding: { forward: noop, rawLog: () => {}, log: true } });
        await flush();
        assert.equal(r.t.fake.execs.filter((e) => e.sent.length > 0).length, 1, name + ": control");
      },
      "forwarding",
    );
  }
});

test("X4b1.03 the forwarding's log flag is the job's, for each of the pool's four calls", {
  skip: LINUX,
}, async () => {
  const r = rig();
  await withPool(
    NONE,
    r,
    async (p) => {
      const wasm = { expectedSha256: "ab".repeat(32), fuel: 1000, memoryBytes: 65_536 };
      const calls: [string, (o: Record<string, unknown>) => Promise<unknown>][] = [
        ["invoke", (o) => p.invoke("x", bytes(""), { deadlineMs: 20_000, ...o })],
        ["validate", (o) => p.validate("x", o)],
        ["compile", (o) => p.wasmVerbs.compile(fixture("identity"), { recompile: false, ...o })],
        [
          "wasm invoke",
          (o) =>
            p.wasmVerbs.invoke(fixture("identity"), bytes(""), {
              deadlineMs: 20_000,
              ...wasm,
              ...o,
            }),
        ],
      ];
      for (const [name, call] of calls)
        for (const log of [false, true]) {
          const w = watch(call({ forwarding: { forward: never, rawLog: () => {}, log } }));
          await flush();
          const e = r.t.fake.execs.find((x) => x.busy);
          assert.ok(e, name + ": no job reached an executor");
          assert.equal((e.sent.at(-1) as { log: unknown }).log, log, name + " log " + log);
          // A validate job's outcome carries no value, as the dispatch checks.
          e.done(name === "validate" ? { ok: true, value: undefined as never } : undefined);
          await flush();
          assert.ok(w.done, name + ": the call did not settle");
        }
    },
    "forwarding",
  );
});

test("X4b1.04 the forwarding pool's internal onEvent receives the pool's events, and only as an own property", {
  skip: LINUX,
}, async () => {
  const mod = await load();
  type Seen = { kind: string; security: boolean };
  // One breach on a fresh pool; returns what the internal sink and the option's sink saw.
  const breach = async (
    mode: "plain" | "forwarding",
    internal: (sink: (e: Seen) => void) => { extraReachTargets: readonly string[] },
    withOption: boolean,
  ) => {
    const inner: Seen[] = [];
    const option: Seen[] = [];
    const r = rig();
    const p = await mod.startPool(
      withOption ? { ...NONE, onEvent: (e: Seen) => void option.push(e) } : NONE,
      internal((e) => void inner.push(e)),
      r.deps,
      mode as "forwarding",
    );
    const call = p.invoke("x", bytes(""), {
      deadlineMs: 20_000,
      ...{ forwarding: { forward: never, rawLog: () => {}, log: false } },
    } as never);
    await flush();
    const e = r.t.fake.execs.find((x) => x.busy);
    assert.ok(e, "no job reached an executor");
    e.post({ t: "nope" });
    assert.equal(code((await call) as Outcome), "host-error");
    await p.close();
    const only = (all: Seen[]) => all.filter((x) => x.kind === "protocol-breach");
    return { inner: only(inner), option: only(option) };
  };
  // Without an own sink, or outside forwarding mode, the option's sink stays; its one event shows the breach happened.
  const inherited = await breach(
    "forwarding",
    (onEvent) =>
      Object.assign(Object.create({ onEvent }) as object, { extraReachTargets: [] as string[] }),
    true,
  );
  assert.equal(inherited.inner.length, 0, "an onEvent on the prototype was read");
  assert.equal(inherited.option.length, 1);
  const plain = await breach("plain", (onEvent) => ({ extraReachTargets: [], onEvent }), true);
  assert.equal(plain.inner.length, 0, "the plain pool read internal.onEvent");
  assert.equal(plain.option.length, 1);
  // An option sink is given too: the internal one must win, not only fill its absence.
  const own = await breach("forwarding", (onEvent) => ({ extraReachTargets: [], onEvent }), true);
  assert.equal(own.inner.length, 1, "internal.onEvent received no protocol-breach");
  assert.equal(own.inner[0]?.security, true);
  assert.equal(own.option.length, 0, "the option's sink won over internal.onEvent");
});

test("7h.20 forwarding pool: compile, validate and wasm invoke on a closed pool are unavailable with reason closed", {
  skip: LINUX,
}, async () => {
  const fwd = { forward: never, rawLog: () => {}, log: true };
  for (const mode of ["forwarding", "plain"] as const) {
    const r = rig();
    const p = await start(NONE, r, mode);
    await p.close();
    const outs = {
      compile: await p.wasmVerbs.compile(fixture("identity"), {
        recompile: false,
        forwarding: fwd,
      }),
      validate: await p.validate("x", { forwarding: fwd }),
      wasmInvoke: await p.wasmVerbs.invoke(fixture("identity"), bytes(""), {
        deadlineMs: 5_000,
        expectedSha256: "ab".repeat(32),
        fuel: 1000,
        memoryBytes: 65_536,
        forwarding: fwd,
      }),
    };
    for (const [name, o] of Object.entries(outs)) {
      assert.ok(!o.ok, mode + " " + name);
      assert.equal(o.error.code, "unavailable", mode + " " + name);
      if (mode === "forwarding") assert.equal(o.error.reason, "closed", name);
      else assert.equal(Object.hasOwn(o.error, "reason"), false, mode + " " + name + ": no reason");
    }
    assert.deepEqual(sources(r), [], mode + ": a call after close reached an executor");
  }
});

test("7h.21 a uid helper that resolves to nothing rejects the pool and builds no factory", {
  skip: LINUX,
}, async () => {
  const r = rig({ proof: proofUid(300_000, 4), helper: async () => undefined as never });
  await assert.rejects(start(UID_OPTIONS, r), () => true, "a uid pool started without its helper");
  assert.equal(r.t.factoryInputs.length, 0, "a factory was built with no uid preset");
  assert.equal(r.t.fake.execs.length, 0, "a child started without its helper");
});

test("7h.22 internal.extraReachTargets is an own property: one on the prototype is not read", async () => {
  const r = rig();
  const inherited = Object.create({ extraReachTargets: [] }) as { extraReachTargets: string[] };
  // An inherited empty list is not the caller's own, so the pool does not start.
  await assert.rejects((await load()).startPool(NONE, inherited, r.deps, "plain"), TypeError);
  assert.equal(r.t.proves.length, 0, "the proof ran for an internal with no own list");
});

test("7h.23 a factory that throws closes the uid helper and rejects with its error", {
  skip: LINUX,
}, async () => {
  const h = fakeRuntimeHelper();
  const r = rig({ proof: proofUid(300_000, 4), helper: async () => h.helper });
  const boom = new Error("factory failed");
  r.deps.createProcessFactory = () => {
    throw boom;
  };
  await assert.rejects(start(UID_OPTIONS, r), (e: unknown) => e === boom);
  assert.equal(h.t.closes, 1, "the helper stayed open");
});

test("7h.23 a scheduler that cannot be built closes the uid helper", { skip: LINUX }, async () => {
  const h = fakeRuntimeHelper();
  const r = rig({ proof: proofUid(300_000, 4), helper: async () => h.helper });
  // A factory the scheduler cannot read its members from.
  r.deps.createProcessFactory = () => null as never;
  await assert.rejects(start(UID_OPTIONS, r));
  assert.equal(h.t.closes, 1, "the helper stayed open");
});

test("7h.24 a preset version with control or non-ASCII characters is reported as printable text", {
  skip: LINUX,
}, async () => {
  const r = rig({ proof: proofBwrap("bubblewrap 0.9\x00\x1b[31m\xe9\n!") });
  await withPool({}, r, async (p) => {
    const v = (p.containment as { presetVersion: string }).presetVersion;
    assert.ok(printable(v), "presetVersion " + JSON.stringify(v));
    assert.ok(v.startsWith("bubblewrap 0.9") && v.endsWith("!"), "the text around is kept: " + v);
  });
});

test("7h.25 startForwardingPool treats undefined options as {}: the next check is the one that answers", async () => {
  const { startForwardingPool } = await load();
  // The getter ends the start at the list's one read, so no proof can run whatever the check of the list does.
  const sentinel = new Error("restact-test: the list was read");
  let reads = 0;
  const internal = {
    get extraReachTargets(): readonly string[] {
      reads += 1;
      throw sentinel;
    },
  };
  await assert.rejects(startForwardingPool(undefined, internal), (e: unknown) => e === sentinel);
  assert.equal(reads, 1);
});

// ---- live tests (the orchestrator runs these) ----------------------------------------------------------------------------

const LIVE =
  process.env.RESTACT_PROOF_LIVE === "1"
    ? false
    : "set RESTACT_PROOF_LIVE=1: this test starts a real pool, which runs the growing proof";
const BWRAP_LIVE =
  LIVE !== false ? LIVE : process.env.RESTACT_BWRAP === "1" ? false : "set RESTACT_BWRAP=1 as well";
const UID_LIVE =
  process.env.RESTACT_UID === "1" && process.env.RESTACT_UID_BASE !== undefined
    ? false
    : "set RESTACT_UID=1 and RESTACT_UID_BASE: a uid test runs in the container only";

const childrenOfThisProcess = (): number[] => {
  const out: number[] = [];
  for (const n of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(n)) continue;
    try {
      const stat = readFileSync("/proc/" + n + "/stat", "latin1");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(rest[1]) === process.pid) out.push(Number(n));
    } catch {
      // gone between the listing and the read
    }
  }
  return out;
};
// The ticks of utime and stime of a process and everything below it, from one scan of /proc.
const treeTicks = (): Map<number, number> => {
  const own = new Map<number, number>();
  const parent = new Map<number, number>();
  for (const n of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(n)) continue;
    try {
      const stat = readFileSync("/proc/" + n + "/stat", "latin1");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      parent.set(Number(n), Number(rest[1]));
      own.set(Number(n), Number(rest[11]) + Number(rest[12]));
    } catch {
      // gone between the listing and the read
    }
  }
  const total = new Map<number, number>();
  for (const [pid, ticks] of own) {
    // Walk up with a bound: a pid reused mid-scan cannot make a cycle run for ever.
    let p: number | undefined = pid;
    for (let i = 0; p !== undefined && i < 64; i++) {
      total.set(p, (total.get(p) ?? 0) + ticks);
      p = parent.get(p);
    }
  }
  return total;
};
// Field 22 of /proc/PID/stat: the start time in ticks since boot, which tells a pid reused from its predecessor.
const startTimeOf = (pid: number): string => {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "latin1");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "?";
  } catch {
    return "gone";
  }
};
// The member of `pre` whose tree burned the most CPU until the call settled, with every candidate's figures for a failure
// message. The highest reading counts, since the child may be gone by the last one.
const burnerDuring = async (
  pre: readonly number[],
  call: Promise<unknown>,
): Promise<{
  pid: number | undefined;
  ticks: number;
  start: string;
  settledAt: number;
  report: string;
}> => {
  const first = treeTicks();
  const rows = pre.map((pid) => ({ pid, ticks: 0, start: startTimeOf(pid) }));
  let settledAt = 0;
  const done = call.finally(() => {
    settledAt = performance.now();
  });
  while (settledAt === 0) {
    // Far apart: a scan of /proc blocks the thread that holds the pool's deadline timer.
    await Promise.race([done, new Promise((r) => setTimeout(r, 200))]);
    const now = treeTicks();
    for (const r of rows)
      r.ticks = Math.max(r.ticks, (now.get(r.pid) ?? 0) - (first.get(r.pid) ?? 0));
  }
  rows.sort((a, b) => b.ticks - a.ticks);
  return {
    pid: rows[0]?.pid,
    ticks: rows[0]?.ticks ?? 0,
    start: rows[0]?.start ?? "?",
    settledAt,
    report: rows.map((r) => "pid " + r.pid + " +" + r.ticks + " ticks start " + r.start).join("; "),
  };
};
const waitGone = async (before: readonly number[], ms: number): Promise<number[]> => {
  const deadline = Date.now() + ms;
  let extra: number[] = [];
  do {
    extra = childrenOfThisProcess().filter((p) => !before.includes(p));
    if (extra.length === 0) return extra;
    await new Promise((r) => setTimeout(r, 25));
  } while (Date.now() < deadline);
  return extra;
};

async function liveCalls(p: Pool): Promise<void> {
  const j = await p.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
  assert.ok(j.ok, "a JS invoke: " + JSON.stringify(j));
  const c = await p.wasmVerbs.compile(fixture("identity"), { recompile: false });
  assert.ok(c.ok, "compile: " + JSON.stringify(c));
  const env = c.value as { artifact: Uint8Array; artifactSha256: string };
  const w = await p.wasmVerbs.invoke(env.artifact, bytes("y"), {
    expectedSha256: env.artifactSha256,
    fuel: 1_000_000,
    memoryBytes: 16 * MIB,
    deadlineMs: 20_000,
    imports: { identity: { subject: () => "bob" } },
  });
  assert.ok(w.ok, "a wasm invoke: " + JSON.stringify(w));
  // Two spares ready means no replacement is booting (a boot burns CPU too), so the loop's child is one of these.
  for (let i = 0; i < 100 && p.executors.spare !== 2; i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(p.executors.spare, 2, "two spares are ready before the loop is submitted");
  const pre = childrenOfThisProcess();
  const t0 = performance.now();
  const looping = p.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 2_000 });
  const burner = await burnerDuring(pre, looping);
  const tookMs = burner.settledAt - t0;
  assert.ok(
    burner.pid !== undefined && burner.ticks >= 10,
    "no child of this process burns CPU while the loop runs: " + burner.report,
  );
  const loop = await looping;
  assert.equal(code(loop), "timeout");
  assert.ok(tookMs < 3_000, "the looping verb ended within 3,000 ms: " + tookMs);
  const end = Date.now() + 1_000;
  // A pid is alive only while its start time is the one read before the loop: a reused pid is another process.
  const aliveNow = () =>
    childrenOfThisProcess().includes(burner.pid as number) &&
    startTimeOf(burner.pid as number) === burner.start;
  let alive = true;
  do {
    alive = aliveNow();
    if (!alive) break;
    await new Promise((r) => setTimeout(r, 25));
  } while (Date.now() < end);
  assert.equal(
    alive,
    false,
    "the loop's child " +
      burner.pid +
      " is still alive 1,000 ms after its timeout (start time " +
      startTimeOf(burner.pid as number) +
      ", read before the loop " +
      burner.start +
      "): " +
      burner.report,
  );
}

test("7h.L01 an uncontained pool starts, serves a JS invoke and leaves no child", {
  skip: LIVE,
}, async () => {
  const { createProcessPool } = await load();
  const before = childrenOfThisProcess();
  const p = await createProcessPool({
    uncontained: true,
    memoryLimitBytes: MIN_MEMORY,
    size: 2,
    maxProcesses: 3,
  });
  try {
    assert.equal(p.containment.preset, "none");
    const o = await p.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
    assert.ok(o.ok, JSON.stringify(o));
  } finally {
    await p.close();
  }
  assert.deepEqual(await waitGone(before, 1_000), [], "a child is left");
});

test("7h.L02 the default pool is bubblewrap, serves JS and wasm, and ends a loop at its deadline", {
  skip: BWRAP_LIVE,
}, async () => {
  const { createProcessPool } = await load();
  const version = /\d+\.\d+(\.\d+)?/.exec(
    execFileSync("/usr/bin/bwrap", ["--version"], { encoding: "utf8" }),
  )?.[0];
  assert.ok(version, "bwrap --version has a version");
  const before = childrenOfThisProcess();
  const p = await createProcessPool({ size: 2, maxProcesses: 3 });
  try {
    assert.equal(p.containment.preset, "bubblewrap");
    assert.ok(
      String(p.containment.presetVersion).includes(version),
      "presetVersion names bwrap's version: saw " +
        JSON.stringify(p.containment.presetVersion) +
        ", wanted " +
        version,
    );
    await liveCalls(p);
  } finally {
    await p.close();
  }
  assert.deepEqual(
    await waitGone(before, 1_000),
    [],
    "a child is left after the loop and the close",
  );
});

test("7h.K01 the uid pool serves the same calls", { skip: UID_LIVE }, async () => {
  const { createProcessPool } = await load();
  const uidBase = Number(process.env.RESTACT_UID_BASE);
  const p = await createProcessPool({ launcher: "uid", uidBase, maxProcesses: 4, size: 2 });
  try {
    assert.equal(p.containment.preset, "uid");
    assert.deepEqual(p.containment.uidRange, {
      first: uidBase,
      last: uidBase + 4,
      helper: uidBase + 4,
    });
    await liveCalls(p);
  } finally {
    await p.close();
  }
});

// ---- X5d: a directory the children must not be able to search (ADR 0042 X5) ----------------------------------------------

// The sandbox has a /usr, so a real proof's canary finds that name searchable and no pool starts.
test("7h.L03 (X5d.05) under bubblewrap a target of /usr is refused reach-socket and no child is left", {
  skip: BWRAP_LIVE,
  timeout: 90_000,
}, async () => {
  const { startPool } = await load();
  const before = childrenOfThisProcess();
  let pool: Pool | undefined;
  try {
    await assert.rejects(
      async () => {
        pool = await startPool(
          { size: 2, maxProcesses: 3 },
          { extraReachTargets: ["/usr"] },
          {},
          "forwarding",
        );
      },
      (e: unknown) => {
        assert.ok(e instanceof ProcessPoolRefusedError, String(e));
        const seen = e.refusals.map((r) => [r.code, r.values]);
        assert.deepEqual(
          seen,
          [["reach-socket", { found: "searchable", path: "/usr" }]],
          e.message,
        );
        return true;
      },
    );
  } finally {
    await pool?.close();
  }
  assert.deepEqual(await waitGone(before, 1_000), [], "a child is left");
});

// The directory changes after the check: the running spares passed it, so the next child to start is the one that asks.
// It is made under /run, which a slot can reach, and root keeps the set-group-id bit of 2750.
test("7h.K02 (X5d.09) a uid pool refuses a target it can search, and a directory opened later fails the next start", {
  skip: UID_LIVE,
  timeout: 120_000,
}, async () => {
  const uidBase = needUid();
  const { startPool } = await load();
  const events: Seen[] = [];
  const dir = mkdtempSync("/run/restact-x5-");
  const options = {
    launcher: "uid",
    uidBase,
    size: 2,
    maxProcesses: 4,
    onEvent: (e: Seen) => void events.push(e),
  };
  const start = () => startPool(options, { extraReachTargets: [dir] }, {}, "plain");
  let pool: Pool | undefined;
  try {
    chmodSync(dir, 0o755);
    await assert.rejects(
      async () => {
        pool = await start();
      },
      (e: unknown) => {
        assert.ok(e instanceof ProcessPoolRefusedError, String(e));
        // One target, and the start at 2750 below shows this host passes every other check.
        const seen = e.refusals.map((r) => [r.code, r.values]);
        assert.deepEqual(seen, [["reach-socket", { found: "searchable", path: dir }]], e.message);
        return true;
      },
    );

    chmodSync(dir, 0o2750);
    assert.equal(statSync(dir).mode & 0o7777, 0o2750, "the directory keeps mode 2750");
    const p = await start();
    pool = p;
    const call = (deadlineMs = 5_000) => p.invoke(verb("return input"), bytes("x"), { deadlineMs });
    // The first call may wait for a child to boot.
    const first = await call(20_000);
    assert.ok(first.ok, "a call on the closed directory: " + JSON.stringify(first));
    for (let i = 0; i < 100 && p.executors.spare !== 2; i++) await sleep(50);
    assert.equal(p.executors.spare, 2, "two spares passed the check");
    const reached = () => events.find((e) => e.kind === "reach-failed");
    assert.equal(reached(), undefined, "no reach failure while the directory is closed");

    chmodSync(dir, 0o755);
    const codes: string[] = [];
    for (let i = 0; i < 6 && !(reached() && codes.includes("unavailable")); i++) {
      const o = await call();
      codes.push(o.ok ? "ok" : String(o.error.code));
    }
    const event = reached();
    assert.ok(event, "a reach-failed event within 6 calls: " + JSON.stringify({ codes, events }));
    assert.equal(event.classification, "reach-socket");
    assert.equal(event.security, true);
    assert.ok(codes.includes("unavailable"), "a call ends unavailable: " + codes.join(","));
  } finally {
    try {
      await pool?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---- 7h.17: Yama scope under bubblewrap (ADR 0024, the ruling of 2026-12-24) -----------------------------------------

type Seen = {
  kind: string;
  slot: unknown;
  correlationId: unknown;
  classification: string;
  security: boolean;
  dropped: number;
  fix?: string;
};

const fsError = (code: string) => (): never => {
  throw Object.assign(new Error(code + ": ptrace_scope"), { code });
};

// Starts a pool with the given scope reader, makes one call and closes. Everything an operator sees is returned.
async function yama(
  read: () => string,
  o: {
    options?: Record<string, unknown>;
    proof?: ContainmentProof;
    subscribe?: boolean;
    mode?: "plain" | "forwarding";
  } = {},
) {
  const r = rig({ proof: o.proof ?? proofBwrap() });
  let reads = 0;
  r.deps.readPtraceScope = () => {
    reads += 1;
    return read();
  };
  const events: Seen[] = [];
  const printed: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void printed.push(a.join(" "));
  try {
    const options = {
      memoryLimitBytes: MIN_MEMORY,
      ...o.options,
      ...(o.subscribe === false ? {} : { onEvent: (e: Seen) => void events.push(e) }),
    };
    const p = await start(options, r, o.mode ?? "plain");
    const report = p.containment as { notContained: readonly string[] };
    try {
      if (o.mode !== "forwarding") {
        const call = p.invoke("a", bytes(""), { deadlineMs: 20_000 });
        await flush();
        execOf(r, "a").done();
        assert.equal(code(await call), "ok", "the warning never stops a call");
      }
    } finally {
      await p.close();
    }
    return { reads, events, printed, notContained: report.notContained };
  } finally {
    console.warn = warn;
  }
}

const baseLines = async (name: "bubblewrap" | "uid" | "none"): Promise<readonly string[]> => {
  const { NOT_CONTAINED } = (await import(REPORT_PATH)) as {
    NOT_CONTAINED: Record<string, readonly string[]>;
  };
  return NOT_CONTAINED[name] ?? [];
};

// The one line the report gains over the preset's own, within the wire's caps.
async function addedLine(notContained: readonly string[], why: string): Promise<string> {
  const base = await baseLines("bubblewrap");
  assert.equal(notContained.length, base.length + 1, why + ": one line is added");
  assert.deepEqual(
    base.filter((l) => !notContained.includes(l)),
    [],
    why + ": the preset's lines stay",
  );
  const line = notContained.find((l) => !base.includes(l));
  assert.ok(line, why);
  assert.ok(printable(line) && Buffer.byteLength(line) <= 256, why + ": caps: " + line);
  assert.ok(notContained.length <= 32, why);
  assert.ok(Object.isFrozen(notContained), why + ": frozen");
  return line;
}

const CAN_SURVIVE = [
  /init/i,
  /trac|attach/i,
  /past|after|outliv/i,
  /kernel\.yama\.ptrace_scope\W+(?:to\W+)?1\b/,
  /prevent|stop|refus/i,
  /documentation/i,
];

const WARNS: [string, () => string, string][] = [
  ["0", () => "0\n", "yama-scope-0"],
  ["absent", fsError("ENOENT"), "yama-absent"],
  ["EACCES", fsError("EACCES"), "yama-unreadable"],
  ["EIO", fsError("EIO"), "yama-unreadable"],
  [
    "a thrown string",
    () => {
      throw "no";
    },
    "yama-unreadable",
  ],
  ["empty", () => "", "yama-unreadable"],
  ["4", () => "4\n", "yama-unreadable"],
  ["10", () => "10\n", "yama-unreadable"],
  ["-1", () => "-1\n", "yama-unreadable"],
  ["text", () => "off\n", "yama-unreadable"],
];

for (const [name, read, classification] of WARNS) {
  test(`7h.17 bubblewrap, Yama scope ${name}: the pool starts and warns in the report, one event and the log`, {
    skip: LINUX,
  }, async () => {
    const seen = await yama(read);
    assert.equal(seen.reads, 1, "the scope is read once");

    const line = await addedLine(seen.notContained, name);
    if (classification === "yama-unreadable") {
      assert.match(line, /could not (?:be )?read|unreadable|not be read/i);
      assert.match(line, /scope 0\b/i, "what 0 would mean");
    } else {
      for (const re of CAN_SURVIVE) assert.match(line, re, name);
    }

    const events = seen.events.filter((e) => e.kind === "host-setting");
    assert.equal(events.length, 1, "one event: " + JSON.stringify(seen.events));
    const e = events[0] as Seen;
    assert.equal(e.classification, classification);
    assert.equal(e.security, true);
    assert.equal(e.slot, null);
    assert.equal(e.correlationId, null);
    assert.equal(e.dropped, 0);
    assert.match(e.fix ?? "", /kernel\.yama\.ptrace_scope\W+(?:to\W+)?1\b/);

    // A security event is printed even with a subscriber.
    const logged = seen.printed.filter((l) => l.includes("host-setting"));
    assert.equal(logged.length, 1, JSON.stringify(seen.printed));
    assert.ok(logged[0]?.includes("classification=" + classification), logged[0]);
    assert.ok(logged[0]?.includes(e.fix as string), logged[0]);
  });
}

test("7h.17 with no onEvent the warning is one log line", { skip: LINUX }, async () => {
  const seen = await yama(() => "0\n", { subscribe: false });
  assert.equal(seen.reads, 1);
  const logged = seen.printed.filter((l) => l.includes("host-setting"));
  assert.equal(logged.length, 1, JSON.stringify(seen.printed));
  assert.ok(logged[0]?.includes("classification=yama-scope-0"), logged[0]);
});

test("7h.17 the forwarding pool warns too", { skip: LINUX }, async () => {
  const seen = await yama(() => "0\n", { mode: "forwarding" });
  assert.equal(seen.reads, 1);
  await addedLine(seen.notContained, "forwarding");
  assert.deepEqual(
    seen.events.filter((e) => e.kind === "host-setting").map((e) => e.classification),
    ["yama-scope-0"],
  );
});

test("7h.17 with the reach test skipped, the warning and the reach line are both added", {
  skip: LINUX,
}, async () => {
  const seen = await yama(() => "0\n", {
    options: { launcher: "bubblewrap", uncontained: true },
    proof: { ...proofBwrap(), reach: "skipped" },
  });
  const base = await baseLines("bubblewrap");
  const added = seen.notContained.filter((l) => !base.includes(l));
  assert.equal(seen.notContained.length, base.length + 2, JSON.stringify(added));
  assert.ok(added.some((l) => /reach test did not run/i.test(l)));
  assert.ok(added.some((l) => /ptrace_scope/.test(l)));
});

for (const scope of ["1", "2", "3"]) {
  test(`7h.17 bubblewrap, Yama scope ${scope} is read and says nothing`, {
    skip: LINUX,
  }, async () => {
    const seen = await yama(() => scope + "\n");
    assert.equal(seen.reads, 1, "the scope is read once");
    assert.deepEqual(seen.notContained, await baseLines("bubblewrap"));
    assert.deepEqual(seen.events, []);
    assert.deepEqual(
      seen.printed.filter((l) => /host-setting|yama/i.test(l)),
      [],
    );
  });
}

test("6d.R06 (7h.17) an operator's launcher reads no Yama setting and emits no event of its own", {
  skip: LINUX,
}, async () => {
  for (const uncontained of [false, true]) {
    const r = rig({ proof: { ...baseProof, reach: uncontained ? "floor" : "tested" } });
    let reads = 0;
    r.deps.readPtraceScope = () => {
      reads += 1;
      return "0\n";
    };
    const events: Seen[] = [];
    const options = {
      trustedLauncher: true,
      uncontained,
      memoryLimitBytes: MIN_MEMORY,
      launcher: { argv: ["/usr/bin/env"] },
      onEvent: (e: Seen) => void events.push(e),
    };
    await withPool(options, r, async (p) => {
      const rep = p.containment as { notContained: readonly string[] };
      assert.equal(
        rep.notContained.some((l) => /ptrace_scope|yama/i.test(l)),
        false,
      );
    });
    assert.equal(reads, 0, "nothing is read");
    assert.deepEqual(events, []);
  }
});

test("7h.17 the uid preset and no launcher read nothing and say nothing new", {
  skip: LINUX,
}, async () => {
  const cases = [
    { name: "uid", options: UID_OPTIONS, proof: proofUid(300_000, 4), base: "uid" },
    { name: "none", options: NONE, proof: proofNone(), base: "none" },
  ] as const;
  for (const c of cases) {
    const r = rig({ proof: c.proof });
    let reads = 0;
    r.deps.readPtraceScope = () => {
      reads += 1;
      return "0\n";
    };
    const events: Seen[] = [];
    const options = { ...c.options, onEvent: (e: Seen) => void events.push(e) };
    await withPool(options, r, async (p) => {
      const rep = p.containment as { notContained: readonly string[] };
      const base = await baseLines(c.base);
      assert.deepEqual(
        rep.notContained.filter((l) => !base.includes(l) && !/reach test/i.test(l)),
        [],
        c.name,
      );
    });
    assert.equal(reads, 0, c.name + ": nothing is read");
    assert.deepEqual(events, [], c.name);
  }
});

// The seam's default is the real file. The read is intercepted, so the verdict does not depend on this machine's scope.
test("7h.17 without a seam the pool reads /proc/sys/kernel/yama/ptrace_scope once", {
  skip: LINUX,
}, async () => {
  const path = "/proc/sys/kernel/yama/ptrace_scope";
  const real = fs.readFileSync;
  let reads = 0;
  const mocked = mock.method(fs, "readFileSync", ((file: unknown, ...rest: unknown[]) => {
    if (file !== path) return (real as (...a: unknown[]) => unknown)(file, ...rest);
    reads += 1;
    return "0\n";
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = rig({ proof: proofBwrap() });
    delete r.deps.readPtraceScope;
    await withPool({ memoryLimitBytes: MIN_MEMORY }, r, async (p) => {
      assert.equal(reads, 1, "the real file was not read");
      await addedLine((p.containment as { notContained: string[] }).notContained, "default");
    });
  } finally {
    console.warn = warn;
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

// ---- X5b: the extra reach targets (ADR 0042 X5) ------------------------------------------------------------------

const TARGETS = ["/run/restact", "/run/my dir"] as const;
const SOCKET_LINE =
  "The executor server's socket directory was not tested: an escaped verb may connect to the server and submit jobs as a client.";

// The launchers whose children make the reach test, and the same ones plus none with the test opted out.
const tested = () => [
  {
    name: "bubblewrap",
    // Named, since no launcher and uncontained: true is no preset.
    options: { launcher: "bubblewrap", memoryLimitBytes: MIN_MEMORY },
    proof: proofBwrap(),
  },
  { name: "uid", options: UID_OPTIONS, proof: proofUid(300_000, 4) },
  {
    name: "operator",
    options: {
      trustedLauncher: true,
      memoryLimitBytes: MIN_MEMORY,
      launcher: { argv: ["/usr/bin/env"] },
    },
    proof: { ...baseProof, reach: "tested" } as ContainmentProof,
  },
];
const opted = () => [
  { name: "none", options: NONE, proof: proofNone() },
  ...tested().map((c) => ({
    name: c.name,
    options: { ...c.options, uncontained: true },
    proof: { ...c.proof, reach: c.name === "operator" ? "floor" : "skipped" } as ContainmentProof,
  })),
];
type Targeted = { extraReachTargets?: readonly string[] };
// What the proof and two of the factory's children were given.
const given = (r: ReturnType<typeof rig>): [string, Targeted][] => {
  const input = r.t.proves[0];
  const factory = r.t.factoryInputs[0];
  assert.ok(input && factory, "prove ran and the factory was built");
  return [
    ["prove", input as Targeted],
    ["spec(0)", factory.spec(0) as Targeted],
    ["spec(1)", factory.spec(1) as Targeted],
  ];
};

test("X5b.01 pure: shellInputOf carries a spec's extraReachTargets for each kind of launcher, and takes none from a prototype", () => {
  const host = {
    pid: 4242,
    pidNamespace: "pid:[4026531836]",
    root: "/srv/pkg",
    packageFiles: ["/srv/pkg/a.js"],
  };
  const base = { prefix: [], node: "/usr/bin/node", root: "/srv/pkg" };
  for (const [name, preset] of [
    ["none", undefined],
    ["bubblewrap", { k: "bubblewrap" }],
    ["uid", { k: "uid", range: { uidBase: 300_000, slots: 4 } }],
    ["operator", { k: "operator", env: {} }],
  ] as const) {
    const spec = {
      launcher: preset === undefined ? base : { ...base, preset },
      host,
      mode: "test",
      dataBytes: MIN_MEMORY,
      slot: 0,
      extraDescriptor: false,
    } as unknown as SpawnSpec;
    const input = shellInputOf({ ...spec, extraReachTargets: TARGETS } as SpawnSpec);
    assert.deepEqual(input.extraReachTargets, TARGETS, name);
    assert.equal(Object.hasOwn(shellInputOf(spec), "extraReachTargets"), false, name);
    const inherited = polluted("extraReachTargets", [...TARGETS], () => shellInputOf(spec));
    assert.equal(Object.hasOwn(inherited, "extraReachTargets"), false, name + ": inherited");
  }
});

test("X5b.03 the list reaches the proof and every child's spec as a frozen copy", {
  skip: LINUX,
}, async () => {
  for (const c of tested()) {
    const r = rig({ proof: c.proof });
    const list: string[] = [...TARGETS];
    const p = await start(c.options, r, "forwarding", list);
    try {
      const check = (when: string) => {
        for (const [where, got] of given(r)) {
          const at = c.name + ", " + where + when;
          assert.deepEqual(got.extraReachTargets, TARGETS, at);
          assert.ok(Object.isFrozen(got.extraReachTargets), at + ": frozen");
        }
      };
      check("");
      list[0] = "/run/changed";
      list.push("/run/more");
      check(" after the caller changed its array");
    } finally {
      await p.close();
    }
  }
});

test("X5b.03 an entry with a getter is read once, so what was checked is what the children get", {
  skip: LINUX,
}, async () => {
  const list: string[] = [...TARGETS];
  let reads = 0;
  Object.defineProperty(list, 1, {
    configurable: true,
    enumerable: true,
    // A second read would hand over a value the check never saw.
    get: () => (reads++ === 0 ? TARGETS[1] : "/run/../later"),
  });
  const r = rig({ proof: proofBwrap() });
  const p = await start({ memoryLimitBytes: MIN_MEMORY }, r, "forwarding", list);
  try {
    for (const [where, got] of given(r)) assert.deepEqual(got.extraReachTargets, TARGETS, where);
    assert.equal(reads, 1);
  } finally {
    await p.close();
  }
});

test("X5b.04 under uncontained no launcher's proof or child is given the list", {
  skip: LINUX,
}, async () => {
  for (const c of opted()) {
    const r = rig({ proof: c.proof });
    const p = await start(c.options, r, "forwarding", [...TARGETS]);
    try {
      for (const [where, got] of given(r)) {
        assert.equal(Object.hasOwn(got, "extraReachTargets"), false, c.name + ", " + where);
      }
    } finally {
      await p.close();
    }
  }
});

async function reportLines(
  options: unknown,
  r: ReturnType<typeof rig>,
  list: readonly string[],
): Promise<readonly string[]> {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const p = await start(options, r, "forwarding", list);
    await p.close();
    const lines = (p.containment as { notContained: readonly string[] }).notContained;
    assert.ok(Object.isFrozen(lines), "frozen");
    assert.ok(lines.length <= 32);
    for (const l of lines) assert.ok(printable(l) && Buffer.byteLength(l) <= 256, l);
    return lines;
  } finally {
    console.warn = warn;
  }
}

test("X5b.05 a pool given a target whose directory no child tested says so in the report, last", {
  skip: LINUX,
}, async () => {
  const count = (lines: readonly string[], re: RegExp) => lines.filter((l) => re.test(l)).length;
  for (const c of opted()) {
    const lines = await reportLines(c.options, rig({ proof: c.proof }), TARGETS);
    assert.equal(lines.filter((l) => l === SOCKET_LINE).length, 1, c.name);
    assert.equal(lines.at(-1), SOCKET_LINE, c.name + ": last");
    assert.equal(count(lines, /reach test did not run/i), c.name === "none" ? 0 : 1, c.name);
  }
  // With the Yama line too, the socket line stays last.
  const bwrap = opted().find((c) => c.name === "bubblewrap");
  assert.ok(bwrap);
  const r = rig({ proof: bwrap.proof });
  r.deps.readPtraceScope = () => "0\n";
  const lines = await reportLines(bwrap.options, r, TARGETS);
  assert.equal(count(lines, /ptrace_scope/), 1);
  assert.equal(lines.at(-1), SOCKET_LINE, "after the Yama line");
});

test("X5b.05 no socket line where the children test the directory, or where the pool was given none", {
  skip: LINUX,
}, async () => {
  for (const c of tested()) {
    const lines = await reportLines(c.options, rig({ proof: c.proof }), TARGETS);
    assert.equal(lines.includes(SOCKET_LINE), false, c.name + " with a target");
  }
  for (const c of opted()) {
    const lines = await reportLines(c.options, rig({ proof: c.proof }), []);
    assert.equal(lines.includes(SOCKET_LINE), false, c.name + " with no target");
  }
});

test("X5b.07 extraReachTargets among the pool's options reaches neither the proof nor a child", {
  skip: LINUX,
}, async () => {
  for (const mode of ["plain", "forwarding"] as const) {
    const r = rig({ proof: proofBwrap() });
    await withPool(
      { memoryLimitBytes: MIN_MEMORY, extraReachTargets: ["/run/x"] },
      r,
      async () => {
        for (const [where, got] of given(r)) {
          assert.equal(Object.hasOwn(got, "extraReachTargets"), false, mode + ", " + where);
        }
      },
      mode,
    );
  }
});
