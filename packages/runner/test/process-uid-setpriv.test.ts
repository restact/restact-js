// Task 9.A (issue 858): the uid preset runs /usr/bin/setpriv, and /bin/setpriv only where the first path does not exist
// (Alpine). Pure but for stand-ins: no process starts and nothing of this machine's /usr or /bin is read.
// The seams these tests name, each the smallest addition:
//   launcherFor(o, host, layout, maxProcesses, lstat?)   makes the choice; preset.setpriv holds it
//   PoolDeps.setprivLstat                                the lstat startPool hands to launcherFor
//   StartHelperOptions.setpriv, StaticInput.preset.setpriv
//   ProveIo.readSetprivBinary(path), ProveIo.readSetprivChain(path)
// The defaults of those seams are node:fs itself, so the tests of them replace node:fs's own functions.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, type TestContext, test } from "node:test";
import type { ProbeIo } from "../src/node/process/bubblewrap.ts";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { StartHelperOptions } from "../src/node/process/uid.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import type { StaticInput } from "../src/process/preconditions.ts";
import { ProcessPoolRefusedError, type Refusal, refusalText } from "../src/process/refusals.ts";
import { judgeSetprivChain, setprivProbeArgv, slotArgv } from "../src/process/uid.ts";
import { loadLaunchers } from "./process-bwrap-helpers.ts";
import { hostFacts, LINUX } from "./process-proof-helpers.ts";
import { NO_LAYOUT, UID_BASE, uidOptions } from "./process-uid-helpers.ts";
import { driveProve, link, ok } from "./process-uid-proof-helpers.ts";

const USR = "/usr/bin/setpriv";
const BIN = "/bin/setpriv";
// USR contains BIN as a substring, so a text is searched for BIN on its own.
const BARE_BIN = /(?<!\/usr)\/bin\/setpriv/;
const SLOTS = 2;
const UNGATED = { skip: LINUX, timeout: 20_000 } as const;
// The path and what was found there are the refusal's values; the two paths the preset may run are fixed text.
const absentCause = (path: string): string =>
  "Cause: the uid preset needs /usr/bin/setpriv, or /bin/setpriv where that does not exist, and " +
  JSON.stringify(path) +
  ' is "absent".';
const causeOf = (r: Refusal): string | undefined => refusalText(r).split("\n")[1];

type Stat = { uid: number; mode: number };
type Lstat = (path: string) => Stat;
const errno = (code: string): Error => Object.assign(new Error(code), { code });

// A fake file system for the choice. `asked` is what shows that the choice went through it.
function fakeFs(entries: Record<string, Stat | string>) {
  const asked: string[] = [];
  const lstat: Lstat = (path) => {
    asked.push(path);
    const e = entries[path] ?? "ENOENT";
    if (typeof e === "string") throw errno(e);
    return e;
  };
  return { entries, asked, lstat };
}
const FILE = { uid: 0, mode: 0o100755 };
const alpine = () => fakeFs({ [BIN]: FILE });

async function launcherOver(lstat: Lstat, options = uidOptions()): Promise<Launcher> {
  const { launcherFor } = await loadLaunchers();
  const make = launcherFor as unknown as (...a: unknown[]) => Launcher;
  return make(options, await hostFacts(), NO_LAYOUT, SLOTS, lstat);
}

function chosen(l: Launcher): { setpriv: unknown; run: string | undefined } {
  const p = l.preset;
  assert.ok(p?.k === "uid", "the launcher carries the uid preset");
  return { setpriv: (p as { setpriv?: unknown }).setpriv, run: p.slotPrefix(UID_BASE)[0] };
}

const refusals = (err: unknown): readonly Refusal[] => {
  assert.ok(err instanceof ProcessPoolRefusedError, String(err));
  return err.refusals;
};

describe("9.A01 the choice of setpriv", () => {
  test("9.A01 /usr/bin/setpriv is used where it exists, and /bin/setpriv beside it changes nothing", async () => {
    const fs = fakeFs({ [USR]: FILE, [BIN]: FILE });
    const c = chosen(await launcherOver(fs.lstat));
    assert.ok(fs.asked.includes(USR), "the choice asked the injected lstat");
    assert.deepEqual(c, { setpriv: USR, run: USR });
  });

  test("9.A02 /bin/setpriv is used where /usr/bin/setpriv does not exist, for every slot", async () => {
    const fs = alpine();
    const l = await launcherOver(fs.lstat);
    assert.ok(fs.asked.includes(USR), "the choice asked the injected lstat");
    assert.deepEqual(chosen(l), { setpriv: BIN, run: BIN });
    // Only the program differs from the /usr/bin argv.
    const p = l.preset;
    assert.ok(p?.k === "uid");
    assert.deepEqual(p.slotPrefix(UID_BASE + 1).slice(1), slotArgv(UID_BASE + 1).slice(1));
  });

  // Negative: a slot that can spoil /usr/bin/setpriv must not move the host to another program.
  const spoiled: [string, Stat | string][] = [
    // lstat sees a dangling link that stat would report as ENOENT.
    ["a symbolic link, dangling or not", { uid: 0, mode: 0o120777 }],
    ["a directory", { uid: 0, mode: 0o040755 }],
    ["not executable", { uid: 0, mode: 0o100644 }],
    ["writable by others", { uid: 0, mode: 0o100757 }],
    ["another user's", { uid: 1000, mode: 0o100755 }],
    ...["EACCES", "EPERM", "EIO", "ELOOP", "ENOTDIR"].map((c): [string, string] => [
      "unreadable with " + c,
      c,
    ]),
  ];
  for (const [what, entry] of spoiled) {
    test(
      "9.A03 /usr/bin/setpriv that is " + what + " is kept and judged, never skipped",
      async () => {
        const fs = fakeFs({ [USR]: entry, [BIN]: FILE });
        const c = chosen(await launcherOver(fs.lstat));
        assert.ok(fs.asked.includes(USR), "the choice asked the injected lstat");
        assert.deepEqual(c, { setpriv: USR, run: USR });
      },
    );
  }

  test("9.A04 the choice is made once: a /usr/bin/setpriv that appears later is not picked up", async () => {
    const fs = alpine();
    const l = await launcherOver(fs.lstat);
    const reads = fs.asked.length;
    assert.ok(reads > 0, "the choice asked the injected lstat");
    fs.entries[USR] = FILE;
    assert.deepEqual(chosen(l), { setpriv: BIN, run: BIN });
    assert.equal(fs.asked.length, reads, "a slot start reads nothing again");
  });
});

describe("9.A05 the path that is checked is the path that runs", () => {
  const BIN_CHAIN = [link(BIN, 0, 0o100755), link("/bin", 0, 0o040755), link("/", 0, 0o040755)];

  test("9.A05 the proof reads, probes and starts the chosen /bin/setpriv", UNGATED, async () => {
    const l = await launcherOver(alpine().lstat);
    const setprivReads: [string, string | undefined][] = [];
    const d = await driveProve({
      launcher: () => l,
      maxProcesses: SLOTS,
      chain: ok(BIN_CHAIN),
      setprivReads,
    });
    assert.deepEqual(setprivReads, [
      ["binary", BIN],
      ["chain", BIN],
      ["programs", BIN],
      ["probe", BIN],
    ]);
    assert.equal((d.startOptions[0] as { setpriv?: string } | undefined)?.setpriv, BIN);
    assert.equal(d.calls[0]?.file, BIN, "the canary runs under the chosen setpriv");
  });

  test(
    "9.A06 a /bin/setpriv that is not executable is refused by that name, and nothing runs",
    UNGATED,
    async () => {
      const l = await launcherOver(alpine().lstat);
      const d = await driveProve({
        launcher: () => l,
        maxProcesses: SLOTS,
        binary: ok("not-executable"),
      });
      const [r] = refusals(d.err);
      assert.deepEqual(
        [r?.code, r?.values],
        ["setpriv-absent", { path: BIN, found: "not-executable" }],
      );
      assert.match(refusalText(r as Refusal), BARE_BIN);
      assert.deepEqual(d.calls, []);
      assert.equal(d.log.includes("probe-setpriv"), false);
    },
  );

  test("9.A07 the helper starts under the setpriv it is given", UNGATED, async () => {
    const { startHelper } = await import("../src/node/process/uid.ts");
    const argvs: (readonly string[])[] = [];
    const io = {
      spawn(argv: readonly string[]) {
        argvs.push(argv);
        return {
          pid: 4_194_301,
          stdin: { write() {}, end() {} },
          lines: (async function* () {})(),
          exited: Promise.resolve({ code: 1, signal: null }),
          kill() {},
        };
      },
      status: () => undefined,
      startTime: () => undefined,
    };
    const host = await hostFacts();
    await startHelper(
      {
        node: host.node,
        root: host.root,
        range: { uidBase: UID_BASE, slots: SLOTS },
        id: "0".repeat(32),
        setpriv: BIN,
      } as never,
      io as never,
    );
    assert.equal(argvs.length, 1, "the spawn went through the io");
    assert.equal(argvs[0]?.[0], BIN);
  });

  test(
    "9.A08 the pool makes one choice and hands it to the proof, the slots and the run-time helper",
    UNGATED,
    async () => {
      const { startPool } = await import("../src/node/process/pool.ts");
      const fs = alpine();
      const stop = new Error("restact-test: the pool got as far as the helper");
      let atProof: ReturnType<typeof chosen> | undefined;
      let atHelper: unknown;
      const deps = {
        setprivLstat: fs.lstat,
        prove: async (i: { launcher: Launcher }) => {
          atProof = chosen(i.launcher);
          fs.entries[USR] = FILE;
          return {
            dataLimitBytes: 1_073_741_824,
            control: { reachedBytes: 1 },
            growers: [{ reachedBytes: 1 }],
            ended: { count: 3, slowestMs: 5 },
            host: { pid: process.pid, pidNamespace: "pid:[1]", oomGroup: false },
            reach: "tested",
            taskLimit: 32,
            preset: { name: "uid", version: "v", uidBase: UID_BASE, slots: SLOTS },
          };
        },
        startRuntimeHelper: async (o: { setpriv?: string }) => {
          atHelper = o.setpriv;
          throw stop;
        },
      };
      const options = {
        launcher: "uid",
        uidBase: UID_BASE,
        memoryLimitBytes: 939_524_096,
        maxProcesses: SLOTS,
        size: 1,
        taskLimit: 32,
      };
      checkProcessOptions(options);
      await assert.rejects(
        startPool(options, { extraReachTargets: [] }, deps as never, "plain"),
        (e) => e === stop,
      );
      assert.ok(fs.asked.includes(USR), "the pool's lstat was asked");
      assert.deepEqual(atProof, { setpriv: BIN, run: BIN });
      assert.equal(atHelper, BIN);
    },
  );

  test("9.A09 the option probe accepts /bin/setpriv and reads its version from it", async () => {
    const { probeSetpriv } = await import("../src/node/process/uid.ts");
    const argv = [BIN, ...setprivProbeArgv(UID_BASE).slice(1)];
    const runs: (readonly string[])[] = [];
    const io = {
      async run(a: readonly string[]) {
        runs.push(a);
        const failed = runs.length === 1;
        return { status: failed ? 1 : 0, signal: null, timedOut: false, stdout: "v\n", stderr: "" };
      },
    } as unknown as ProbeIo;
    assert.deepEqual(await probeSetpriv(argv, io), {
      code: "setpriv-options",
      values: { status: "exit 1", version: "v" },
    });
    assert.deepEqual(runs, [argv, [BIN, "--version"]]);
  });

  // Negative: widening the probe to two paths must not widen it to any path.
  test("9.A10 the option probe runs no third program", async () => {
    const { probeSetpriv } = await import("../src/node/process/uid.ts");
    let ran = 0;
    const io = {
      async run() {
        ran += 1;
        throw new Error("ran");
      },
    } as unknown as ProbeIo;
    for (const program of ["/usr/local/bin/setpriv", "/tmp/setpriv", "setpriv", "/bin/sh"]) {
      await assert.rejects(
        probeSetpriv([program, ...setprivProbeArgv(UID_BASE).slice(1)], io),
        TypeError,
        program,
      );
    }
    assert.equal(ran, 0);
  });
});

describe("9.A11 /bin/setpriv is judged as /usr/bin/setpriv is", () => {
  const chain = (at: string, over: Partial<Stat>) =>
    [
      { path: BIN, uid: 0, mode: 0o100755 },
      { path: "/bin", uid: 0, mode: 0o040755 },
      { path: "/", uid: 0, mode: 0o040755 },
    ].map((l) => (l.path === at ? { ...l, ...over } : l));

  test("9.A11 a chain only root can write passes", () => {
    assert.equal(judgeSetprivChain(chain(BIN, {})), undefined);
  });

  const faults: [string, string, Partial<Stat>][] = [
    ["the file writable by its group", BIN, { mode: 0o100775 }],
    ["the file another user's", BIN, { uid: 1000 }],
    ["the file a link", BIN, { mode: 0o120777 }],
    ["/bin writable by others", "/bin", { mode: 0o040757 }],
    // What a system with /bin linked into /usr gives, if the fallback were ever reached there.
    ["/bin a link", "/bin", { mode: 0o120777 }],
    ["the root directory another user's", "/", { uid: 1000 }],
  ];
  for (const [what, at, over] of faults) {
    test("9.A12 " + what + " is setpriv-writable naming that path", () => {
      const r = judgeSetprivChain(chain(at, over));
      assert.equal(r?.code, "setpriv-writable");
      assert.equal((r?.values as { path?: string } | undefined)?.path, at);
    });
    test("9.A13 " + what + ": the text names /bin/setpriv and nothing under /usr", () => {
      const r = judgeSetprivChain(chain(at, over));
      assert.ok(r, "refused");
      const text = refusalText(r);
      assert.match(text, BARE_BIN);
      assert.doesNotMatch(text, /\/usr/);
    });
  }
});

// Stock Alpine has a link to busybox there, so the Fix for a link must say what replaces it.
describe("9.A17 a link at /bin/setpriv", () => {
  const BUSYBOX = [link(BIN, 0, 0o120777), link("/bin", 0, 0o040755), link("/", 0, 0o040755)];
  const targets = [
    ["to busybox", ok("executable" as const)],
    ["to nothing", { k: "absent" as const }],
  ] as const;
  for (const [what, binary] of targets) {
    test(
      "9.A17 a link " + what + " is setpriv-writable and the Fix names apk add setpriv",
      UNGATED,
      async () => {
        const l = await launcherOver(alpine().lstat);
        const d = await driveProve({
          launcher: () => l,
          maxProcesses: SLOTS,
          binary,
          chain: ok(BUSYBOX),
        });
        const found = refusals(d.err);
        assert.deepEqual(
          found.map((r) => r.code),
          ["setpriv-writable"],
        );
        const r = found[0] as Refusal;
        const v = r.values as { path?: string; kind?: string };
        assert.deepEqual([v.path, v.kind], [BIN, "link"]);
        const fix = refusalText(r).split("\n")[2] as string;
        assert.match(fix, /^Fix: /);
        assert.match(fix, /apk add setpriv/);
        assert.match(fix, /owned by root/);
        assert.match(fix, /no symbolic link/);
        // Alpine installs a link there, so no claim about what a distribution installs.
        assert.doesNotMatch(fix, /distribution/);
        assert.deepEqual(d.calls, []);
        assert.equal(d.log.includes("probe-setpriv"), false);
      },
    );
  }
});

describe("9.A14 neither path exists", () => {
  test("9.A14 setpriv-absent names both paths and the Alpine package", UNGATED, async () => {
    const fs = fakeFs({});
    const l = await launcherOver(fs.lstat);
    const d = await driveProve({
      launcher: () => l,
      maxProcesses: SLOTS,
      binary: { k: "absent" },
      // What a chain read of a missing path gives, should the proof make one.
      chain: { k: "unreadable", path: BIN, errno: "ENOENT" },
    });
    assert.ok(fs.asked.includes(USR), "the choice asked the injected lstat");
    assert.deepEqual(
      refusals(d.err).map((r) => r.code),
      ["setpriv-absent"],
    );
    const [r] = refusals(d.err);
    const text = refusalText(r as Refusal);
    assert.equal(causeOf(r as Refusal), absentCause(BIN));
    assert.match(text, /apk add setpriv/);
    assert.deepEqual(d.calls, []);
  });
});

// A dangling link is there for lstat and absent for the binary's stat. It is a link, and refused as one.
describe("9.A16 a dangling /usr/bin/setpriv", () => {
  test(
    "9.A16 it is setpriv-writable as a link, and nothing falls back to /bin/setpriv",
    UNGATED,
    async () => {
      const fs = fakeFs({ [USR]: { uid: 0, mode: 0o120777 }, [BIN]: FILE });
      const l = await launcherOver(fs.lstat);
      const setprivReads: [string, string | undefined][] = [];
      const d = await driveProve({
        launcher: () => l,
        maxProcesses: SLOTS,
        binary: { k: "absent" },
        chain: ok([
          link(USR, 0, 0o120777),
          link("/usr/bin", 0, 0o040755),
          link("/usr", 0, 0o040755),
          link("/", 0, 0o040755),
        ]),
        setprivReads,
      });
      assert.ok(fs.asked.includes(USR), "the choice asked the injected lstat");
      assert.deepEqual(chosen(l), { setpriv: USR, run: USR });
      assert.ok(setprivReads.length > 0, "the proof read setpriv");
      assert.deepEqual(
        setprivReads.filter(([what, path]) => what === "probe" || path !== USR),
        [],
      );
      const found = refusals(d.err);
      assert.deepEqual(
        found.map((r) => r.code),
        ["setpriv-writable"],
      );
      const v = (found[0] as Refusal).values as { path?: string; kind?: string };
      assert.deepEqual([v.path, v.kind], [USR, "link"]);
      assert.deepEqual(d.calls, []);
    },
  );
});

describe("9.A15 the other launchers", () => {
  test("9.A15 an uncontained launcher makes no choice of setpriv and adds no argv", async () => {
    const fs = alpine();
    const l = await launcherOver(
      fs.lstat,
      checkProcessOptions({ uncontained: true, memoryLimitBytes: 939_524_096 }),
    );
    assert.deepEqual(fs.asked, []);
    assert.deepEqual(l.prefix, []);
    assert.equal(l.preset, undefined);
  });
});

// A preset that does not run setpriv must not depend on what is at either path.
describe("9.A18 the bubblewrap preset and a pool with no preset read no setpriv path", () => {
  test("9.A18 the bubblewrap launcher makes no choice of setpriv", async () => {
    const fs = alpine();
    const l = await launcherOver(fs.lstat, checkProcessOptions({ memoryLimitBytes: 939_524_096 }));
    assert.equal(l.preset?.k, "bubblewrap");
    assert.deepEqual(fs.asked, []);
  });

  const pools = [
    ["the bubblewrap preset", {}],
    ["no preset", { uncontained: true }],
  ] as const;
  for (const [what, extra] of pools) {
    test("9.A18 a pool with " + what + " never asks for a setpriv path", UNGATED, async () => {
      const { startPool } = await import("../src/node/process/pool.ts");
      const fs = alpine();
      const stop = new Error("restact-test: the pool got as far as the proof");
      let proofs = 0;
      const deps = {
        setprivLstat: fs.lstat,
        readSystemLayout: () => NO_LAYOUT,
        prove: async () => {
          proofs += 1;
          throw stop;
        },
      };
      const options = { memoryLimitBytes: 939_524_096, size: 1, ...extra };
      await assert.rejects(
        startPool(options, { extraReachTargets: [] }, deps as never, "plain"),
        (e) => e === stop,
      );
      assert.equal(proofs, 1);
      assert.deepEqual(fs.asked, []);
    });
  }
});

// Puts a made-up /usr/bin/setpriv and /bin/setpriv behind node:fs, for the code that no seam reaches: the defaults.
// Every other path stays real. `asked` records "<function> <path>" for the made-up paths.
function fakeNodeFs(t: TestContext, entries: Record<string, { lstat?: Stat; stat?: Stat }>) {
  const asked: string[] = [];
  const real = { lstatSync: fs.lstatSync, statSync: fs.statSync, accessSync: fs.accessSync };
  const over = (name: keyof typeof real, give: (path: string) => unknown) => {
    const impl = real[name] as (...a: unknown[]) => unknown;
    t.mock.method(fs, name, ((path: unknown, ...rest: unknown[]) => {
      if (typeof path !== "string" || !Object.hasOwn(entries, path)) return impl(path, ...rest);
      asked.push(name + " " + path);
      return give(path);
    }) as never);
  };
  const found = (path: string, s: Stat | undefined) => {
    if (s === undefined) throw errno("ENOENT");
    return { ...s, isFile: () => (s.mode & 0o170000) === 0o100000 };
  };
  over("lstatSync", (p) => found(p, entries[p]?.lstat));
  over("statSync", (p) => found(p, entries[p]?.stat));
  over("accessSync", (p) => void found(p, entries[p]?.stat));
  // The modules under test hold named imports of node:fs, which follow only after this.
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return asked;
}

const LINK = { uid: 0, mode: 0o120777 };
const DIR = { uid: 0, mode: 0o040755 };
// lstat sees the link, stat finds nothing behind it: only the two disagree about whether the path exists.
const DANGLING = { [USR]: { lstat: LINK }, [BIN]: { lstat: FILE, stat: FILE } };

describe("9.A19 the real defaults", () => {
  test("9.A19 launcherFor's default does not follow a link: a dangling one counts as present", async (t) => {
    const { launcherFor } = await loadLaunchers();
    const host = await hostFacts();
    const asked = fakeNodeFs(t, DANGLING);
    const l = launcherFor(uidOptions(), host, NO_LAYOUT, SLOTS);
    assert.ok(asked.length > 0, "the choice went through node:fs");
    assert.deepEqual(chosen(l), { setpriv: USR, run: USR });
  });

  test("9.A20 startPool's default does not follow a link either", UNGATED, async (t) => {
    const { startPool } = await import("../src/node/process/pool.ts");
    const stop = new Error("restact-test: the pool got as far as the proof");
    let atProof: ReturnType<typeof chosen> | undefined;
    const deps = {
      prove: async (i: { launcher: Launcher }) => {
        atProof = chosen(i.launcher);
        throw stop;
      },
    };
    const options = {
      launcher: "uid" as const,
      uidBase: UID_BASE,
      memoryLimitBytes: 939_524_096,
      maxProcesses: SLOTS,
      size: 1,
      taskLimit: 32,
    };
    const asked = fakeNodeFs(t, DANGLING);
    await assert.rejects(
      startPool(options, { extraReachTargets: [] }, deps as never, "plain"),
      (e) => e === stop,
    );
    assert.ok(asked.length > 0, "the choice went through node:fs");
    assert.deepEqual(atProof, { setpriv: USR, run: USR });
  });

  test(
    "9.A21 the proof's own readers of the binary and its chain read the chosen path",
    UNGATED,
    async (t) => {
      const l = await launcherOver(alpine().lstat);
      // Nothing at /usr/bin/setpriv: a reader that ignores its path finds no file there.
      const asked = fakeNodeFs(t, {
        [USR]: {},
        [BIN]: { lstat: FILE, stat: FILE },
        "/bin": { lstat: DIR },
        "/": { lstat: DIR },
      });
      const d = await driveProve({
        // driveProve builds a launcher of its own first; what that one read does not count.
        launcher: () => {
          asked.length = 0;
          return l;
        },
        maxProcesses: SLOTS,
        realSetprivReads: true,
      });
      assert.ok(asked.includes("statSync " + BIN), "the binary was read at " + BIN);
      assert.ok(asked.includes("lstatSync " + BIN), "the chain was read from " + BIN);
      assert.deepEqual(
        asked.filter((a) => a.endsWith(" " + USR)),
        [],
      );
      // The canary ran, so the static readings passed.
      assert.equal(d.calls[0]?.file, BIN);
    },
  );
});

// Checked by the typecheck, not at run time: a caller that forgets setpriv must not compile.
type IsRequired<T, K extends keyof T> = Record<never, never> extends Pick<T, K> ? false : true;
type UidInput = Extract<NonNullable<StaticInput["preset"]>, { k: "uid" }>;

test("9.A22 setpriv is a required member of StartHelperOptions and of the uid preset's input", () => {
  const helper: IsRequired<StartHelperOptions, "setpriv"> = true;
  const input: IsRequired<UidInput, "setpriv"> = true;
  assert.ok(helper && input);
});
