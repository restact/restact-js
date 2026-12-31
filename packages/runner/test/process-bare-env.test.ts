// A name on the host's Object.prototype reaches no environment this package hands a process, and is never read as a
// limit, a slot, a probe's result or a launcher preset that was left out (issue #932). Nothing here starts a process: spawn is a
// stand-in wherever a case would reach one.
import assert from "node:assert/strict";
import cp, { type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mock, test } from "node:test";
import { createChildFactory } from "../src/node/childproc.ts";
import { MEMORY_LIMIT } from "../src/process/options.ts";
import { containmentReport } from "../src/process/report.ts";
import { childArgv, shellArgs } from "../src/process/shell.ts";
import { classifyStart } from "../src/process/start.ts";
import { polluted, pollutedAsync } from "./pollute.ts";
import {
  loadBwrapHost as loadHost,
  loadLaunchers,
  loadProof,
  loadSpawn,
} from "./process-bwrap-helpers.ts";
import { hostFacts } from "./process-proof-helpers.ts";
import { NO_LAYOUT, uidOptions } from "./process-uid-helpers.ts";
import { driveProve, stubSpawn } from "./process-uid-proof-helpers.ts";

const NAME = "RESTACT_INHERITED";
const LINUX = process.platform === "linux" ? false : "Linux only";

// What spawn was given, read at the call, while the name is still there.
type Seen = { bare: boolean; names: string[] };
const seen = (env: object): Seen => {
  const names: string[] = [];
  for (const k in env) names.push(k);
  return { bare: Object.getPrototypeOf(env) === null, names };
};

// Runs f with spawn replaced by one that records the environment and then fails.
async function envsOf(f: () => unknown): Promise<Seen[]> {
  const out: Seen[] = [];
  const m = mock.method(cp, "spawn", (_file: string, _args: string[], o: SpawnOptions) => {
    out.push(seen(o.env as object));
    throw new Error("restact-test: no spawn");
  });
  syncBuiltinESMExports();
  try {
    // Enumerable: Node's spawn walks the environment with for..in.
    await pollutedAsync(NAME, "1", async () => await f(), true).catch(() => {});
  } finally {
    m.mock.restore();
    syncBuiltinESMExports();
  }
  return out;
}

const COVERAGE_ONLY = [{ bare: true, names: ["NODE_V8_COVERAGE"] }];
const EMPTY = [{ bare: true, names: [] }];

test("the uid helper's environment has no prototype", async () => {
  const { realHelperIo } = await import("../src/node/process/uid.ts");
  const got = await envsOf(() => realHelperIo().spawn(["/nonexistent/restact-932"], {}));
  assert.deepEqual(got, COVERAGE_ONLY);
});

test("a short process of the proof gets an environment with no prototype", async () => {
  const { reapUidSlot } = await loadProof();
  const preset = { k: "uid", range: { uidBase: 1, slots: 1 }, slotPrefix: () => ["/nonexistent"] };
  const got = await envsOf(() =>
    reapUidSlot({ launcher: { preset } as never, helper: {} as never, slot: 0 }),
  );
  assert.deepEqual(got, COVERAGE_ONLY);
});

test("the Node pool's child gets an environment with no prototype", async () => {
  const factory = createChildFactory({ memoryCeiling: 1, maxTicks: undefined });
  const got = await envsOf(() => (factory.start as () => unknown)());
  assert.deepEqual(got, COVERAGE_ONLY);
});

test("the Deno child gets an environment with no prototype", async () => {
  const given: object[] = [];
  const g = globalThis as { Deno?: unknown };
  g.Deno = {
    Command: class {
      constructor(_file: string, o: { env: object }) {
        given.push(o.env);
      }
      spawn(): never {
        throw new Error("restact-test: no spawn");
      }
    },
  };
  try {
    assert.throws(
      () =>
        (
          createChildFactory({ memoryCeiling: 1, maxTicks: undefined })
            .start as unknown as () => void
        )(),
      {
        message: "restact-test: no spawn",
      },
    );
  } finally {
    delete g.Deno;
  }
  assert.deepEqual(given.map(seen), [{ bare: true, names: [] }]);
});

for (const name of ["bubblewrap", "setpriv"] as const) {
  test(`the ${name} option probe's environment has no prototype`, async () => {
    const { makeProbeIo, probeBubblewrap } = await loadHost();
    const { probeSetpriv } = await import("../src/node/process/uid.ts");
    const got: Seen[] = [];
    const dirs: unknown[] = [];
    const io = makeProbeIo(((_f: string, _a: string[], o: SpawnOptions) => {
      got.push(seen(o.env as object));
      dirs.push(o.cwd);
      throw new Error("restact-test: no spawn");
    }) as never);
    await pollutedAsync(
      NAME,
      "1",
      async () =>
        name === "bubblewrap"
          ? await probeBubblewrap(["/usr/bin/bwrap", "--"], io)
          : await probeSetpriv(["/usr/bin/setpriv", "--version"], io),
      true,
    );
    assert.deepEqual(got, [...EMPTY, ...EMPTY], "the option run and the --version run");
    assert.deepEqual(dirs, ["/", "/"], "neither runs in the host's working directory");
  });
}

// ---- optional members -----------------------------------------------------------------------------------------------

async function spec(extra: object = {}) {
  const host = await hostFacts();
  return {
    launcher: { prefix: [], node: host.node, root: host.root },
    host,
    mode: "test",
    dataBytes: MEMORY_LIMIT.min,
    extraDescriptor: false,
    ...extra,
  } as never;
}

for (const name of ["taskLimit", "helperPid", "floorSkips", "extraReachTargets"]) {
  test(`what the limit shell is told reads no inherited ${name}`, { skip: LINUX }, async () => {
    const { shellInputOf } = await loadSpawn();
    const s = await spec();
    const read = polluted(name, 7, () => (shellInputOf(s) as Record<string, unknown>)[name]);
    assert.equal(read, undefined);
  });
}

for (const [name, value] of [
  ["taskLimit", 7],
  ["helperPid", 7],
  ["floorSkips", ["nonet"]],
  ["extraReachTargets", ["/srv/x"]],
  ["precompile", "js"],
] as const) {
  test(`a spawn's command line is the same with an inherited ${name}`, {
    skip: LINUX,
  }, async () => {
    const { spawnChild } = await loadSpawn();
    const s = await spec();
    const argv = () => {
      let got: string[] = [];
      const m = mock.method(cp, "spawn", (_file: string, args: string[]) => {
        got = args.filter((a) => !a.startsWith("--restact-id="));
        throw new Error("restact-test: no spawn");
      });
      syncBuiltinESMExports();
      try {
        spawnChild(s);
      } catch {
        // the stand-in's own failure
      } finally {
        m.mock.restore();
        syncBuiltinESMExports();
      }
      assert.ok(got.length > 0, "spawn was reached");
      return got;
    };
    const own = argv();
    assert.deepEqual(polluted(name, value, argv), own);
  });
}

test("a refused start with no task limit reads no inherited one", { skip: LINUX }, async () => {
  const { shellInputOf } = await loadSpawn();
  const s = await spec();
  const exited = { k: "exited", code: 1, signal: null, stderrHead: "" } as const;
  const got = polluted("taskLimit", 7, () =>
    classifyStart(exited, { shell: shellInputOf(s), userNamespace: false }),
  );
  assert.deepEqual(
    got.map((r) => r.code),
    ["canary-start"],
  );
});

test("a uid spawn with no slot of its own takes no inherited one", { skip: LINUX }, async () => {
  const { shellInputOf } = await loadSpawn();
  const { launcherFor } = await loadLaunchers();
  const host = await hostFacts();
  const launcher = launcherFor(uidOptions(), host, NO_LAYOUT, 2);
  const s = await spec({ launcher });
  assert.throws(() => polluted("slot", 0, () => shellInputOf(s)), /the slot undefined/);
});

test("the child's argv takes no inherited precompile", () => {
  const c = { node: "/usr/bin/node", root: "/srv/pkg", entry: "/srv/pkg/c.js", id: "0".repeat(32) };
  const argv = polluted("precompile", "js", () => childArgv(c));
  assert.equal(
    argv.some((a) => a.startsWith("--restact-precompile=")),
    false,
  );
});

test("the limit shell's words take no inherited floor skip", () => {
  const input = {
    mode: "floor",
    dataBytes: MEMORY_LIMIT.min,
    hostPid: 2,
    hostPidNamespace: "pid:[1]",
    node: "/usr/bin/node",
    root: "/srv/pkg",
    packageFiles: [],
  } as const;
  const words = shellArgs(input);
  assert.deepEqual(
    polluted("floorSkips", ["nonet"], () => shellArgs(input)),
    words,
  );
});

test("a refused start reads no inherited preset", () => {
  const shell = {} as never;
  const exited = { k: "exited", code: 1, signal: null, stderrHead: "" } as const;
  const got = polluted("preset", { status: {}, host: {} }, () =>
    classifyStart(exited, { shell, userNamespace: false }),
  );
  assert.deepEqual(
    got.map((r) => r.code),
    ["canary-start"],
  );
});

test("a canary's limits are judged with no inherited taskLimit", async () => {
  const { judgeState } = await import("../src/process/proof.ts");
  const table = [
    "Limit                     Soft Limit           Hard Limit           Units     ",
    "Max cpu time              300                  300                  seconds   ",
    "Max file size             0                    0                    bytes     ",
    "Max data size             unlimited            unlimited            bytes",
    "Max core file size        0                    0                    bytes     ",
    "Max processes             99                   99                   processes ",
    "Max stack size            8388608              8388608              bytes     ",
    "",
  ].join("\n");
  const { parseLimits } = await import("../src/process/procfs.ts");
  const hostLimits = parseLimits(table);
  assert.ok(hostLimits);
  const judge = () =>
    judgeState(
      { k: "state", env: [], fds: [], limits: table },
      { fds: [], dataLimit: "unlimited", hostLimits },
    );
  assert.equal(judge(), undefined, "the table passes by itself");
  assert.equal(polluted("taskLimit", 7, judge), undefined);
});

test("a probe whose spawn threw is refused with an inherited passing result", async () => {
  const { probeBubblewrap } = await loadHost();
  const io = {
    run: async () => {
      throw Object.assign(new Error("restact-test"), { code: "EMFILE" });
    },
  };
  const names = Object.entries({ stdout: "x", signal: null, status: 0, timedOut: false });
  for (const [k, value] of names) {
    Object.defineProperty(Object.prototype, k, { configurable: true, writable: true, value });
  }
  let got: unknown;
  try {
    got = await probeBubblewrap(["/usr/bin/bwrap", "--"], io);
  } finally {
    for (const [k] of names) delete (Object.prototype as unknown as Record<string, unknown>)[k];
  }
  assert.deepEqual(got, {
    code: "bwrap-options",
    values: { status: "spawn failed EMFILE", version: "unknown" },
  });
});

test("a probe that exited 1 says so with an inherited threw", async () => {
  const { probeBubblewrap } = await loadHost();
  const io = {
    run: async () => ({ status: 1, signal: null, stdout: "", stderr: "", timedOut: false }),
  };
  const got = await pollutedAsync("threw", "EMFILE", () =>
    probeBubblewrap(["/usr/bin/bwrap", "--"], io),
  );
  assert.ok("code" in got);
  assert.equal((got.values as { status?: unknown }).status, "exit 1");
});

test("the report of a pool with no launcher takes no inherited preset", async () => {
  const { checkProcessOptions } = await import("../src/process/options.ts");
  const options = checkProcessOptions({ uncontained: true });
  const proof = {
    reach: "skipped" as const,
    dataLimitBytes: MEMORY_LIMIT.min,
    control: { reachedBytes: 1 },
    growers: [{ reachedBytes: 1 }, { reachedBytes: 1 }] as const,
    ended: { count: 3, slowestMs: 5 },
    host: { pid: 1, pidNamespace: "pid:[1]", oomGroup: false },
  };
  const own = containmentReport(options, proof);
  assert.equal(own.preset, "none");
  const got = polluted("preset", { name: "bubblewrap", version: "1" }, () =>
    containmentReport(options, proof),
  );
  assert.deepEqual(got, own);
});

const PROOF = {
  memoryLimitBytes: 1,
  size: 1,
  maxProcesses: 1,
  maxQueuedBytes: 1,
  reach: "skip",
} as const;

test("a proof takes no inherited io", { skip: LINUX }, async () => {
  const { prove } = await loadProof();
  const launcher = { prefix: [], node: process.execPath, root: "/" };
  const stub = stubSpawn({ log: [] });
  try {
    const io = {
      readStatic: () => {
        throw new Error("restact-test: inherited io");
      },
    };
    await assert.rejects(
      pollutedAsync("io", io, () => prove({ ...PROOF, launcher })),
      { name: "ProcessPoolRefusedError" },
    );
  } finally {
    stub.restore();
  }
});

test("a proof calls no inherited onSpawn", { skip: LINUX }, async () => {
  let calls = 0;
  const d = await pollutedAsync(
    "onSpawn",
    () => {
      calls++;
    },
    () => driveProve({ noOnSpawn: true }),
  );
  assert.ok(d.log.includes("spawn"), "a canary was started: " + d.log.join(","));
  assert.equal(calls, 0);
});

test("a proof gives its canaries no inherited task limit", { skip: LINUX }, async () => {
  const words = async () => {
    const d = await driveProve({ noTaskLimit: true });
    // The word before the host's pid is the task limit.
    const args = d.calls[0]?.args ?? [];
    return args[args.indexOf(String(process.pid)) - 1];
  };
  assert.equal(await words(), "-");
  assert.equal(await pollutedAsync("taskLimit", 7, words), "-");
});
