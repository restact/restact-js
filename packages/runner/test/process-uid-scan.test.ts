// Issue #883: a /proc/<pid>/status that cannot be read once is no proof of a holder. The kernel prints "Threads:\t0" for
// a task that is being released, so a scan reads such a status again, at most 3 reads in all, and a refusal never names an
// id it did not read. Everything here is pure: the reads are scripted and no process is started.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, mock, test } from "node:test";
import { startRuntimeHelper } from "../src/node/process/helperRuntime.ts";
import { holdersOfIds } from "../src/node/process/uid.ts";
import { uidRuntime } from "../src/node/process/uidRun.ts";
import { ProcessPoolRefusedError, type Refusal } from "../src/process/refusals.ts";
import {
  driveProve,
  FAKE_NODE_PID,
  fakeHelper,
  holding,
  RANGE as PROOF_RANGE,
} from "./process-uid-proof-helpers.ts";

const PURE = { skip: process.platform !== "linux", timeout: 20_000 } as const;

const BASE = 300_000;
const RANGE = { uidBase: BASE, slots: 4 };
const SPARE = BASE + RANGE.slots;
// Above pid_max, so a read that misses the script finds no process.
const PID = 4_194_310;
const OTHER_PID = 4_194_311;

const statusText = (id: number, threads = 1, state = "S (sleeping)"): string => {
  const four = [id, id, id, id].join("\t");
  return [
    "Name:\tx",
    "State:\t" + state,
    "Pid:\t4243",
    "PPid:\t1",
    "Uid:\t" + four,
    "Gid:\t" + four,
    "Groups:\t ",
    "NSpid:\t4243",
    "Threads:\t" + String(threads),
    "CapInh:\t0000000000000000",
    "CapPrm:\t0000000000000000",
    "CapEff:\t0000000000000000",
    "CapBnd:\t0000000000000000",
    "CapAmb:\t0000000000000000",
    "NoNewPrivs:\t0",
    "",
  ].join("\n");
};
// What the kernel shows for a task that is being released.
const releasing = statusText(0, 0, "X (dead)");

const failure = (code: string): Error =>
  Object.assign(new Error("restact-test: " + code), { code });

// A status whose reads answer in order, the last answer for every later read, and how many reads there were.
function script(...answers: (string | Error)[]) {
  let reads = 0;
  return {
    reads: () => reads,
    read: (): string => {
      const a = answers[Math.min(reads++, answers.length - 1)];
      if (a === undefined || a instanceof Error) throw a ?? failure("ENOENT");
      return a;
    },
  };
}
type Script = ReturnType<typeof script>;

const scanOne = (s: Script) =>
  holdersOfIds(BASE, BASE, { list: () => [String(PID)], read: s.read });

describe("883 holdersOfIds reads a status it cannot read or parse again", () => {
  const gone: [string, string | Error][] = [
    ["a released task's status (Threads 0)", releasing],
    ["a text that does not parse", "garbage"],
    ["EACCES", failure("EACCES")],
    ["EIO", failure("EIO")],
  ];
  for (const [name, first] of gone) {
    for (const code of ["ENOENT", "ESRCH"]) {
      test(name + " and then " + code + " is no holder", PURE, () => {
        const s = script(first, failure(code));
        assert.deepEqual([...scanOne(s)], []);
        assert.equal(s.reads(), 2);
      });
    }
  }

  test("a readable later status outside the range is no holder", PURE, () => {
    const s = script(releasing, statusText(1000));
    assert.deepEqual([...scanOne(s)], []);
    assert.equal(s.reads(), 2);
  });

  test("a readable later status inside the range is a holder", PURE, () => {
    const s = script(releasing, statusText(BASE));
    assert.deepEqual([...scanOne(s)], [PID]);
    assert.equal(s.reads(), 2);
  });

  test("the third read still decides", PURE, () => {
    const s = script(failure("EIO"), releasing, failure("ENOENT"));
    assert.deepEqual([...scanOne(s)], []);
    assert.equal(s.reads(), 3);
  });

  // Fail closed, and bounded: a status that never reads counts after the third read and is not read a fourth time.
  for (const [name, always] of [...gone]) {
    test(name + " at every read counts, after 3 reads", PURE, () => {
      const s = script(always);
      assert.deepEqual([...scanOne(s)], [PID]);
      assert.equal(s.reads(), 3);
    });
  }

  test("a zombie of the range (Threads 1) counts at the first read", PURE, () => {
    const s = script(statusText(BASE, 1, "Z (zombie)"), failure("ENOENT"));
    assert.deepEqual([...scanOne(s)], [PID]);
    assert.equal(s.reads(), 1);
  });

  test("a process gone at the first read is not read again", PURE, () => {
    const s = script(failure("ENOENT"));
    assert.deepEqual([...scanOne(s)], []);
    assert.equal(s.reads(), 1);
  });
});

// ---- the run-time callers, over the real scan and a scripted /proc ---------------------------------------------------

// The callers' default scan reads through node:fs, so the script stands in for /proc there. A read of a process the script
// does not name is gone.
async function withProc<T>(
  procs: Record<number, Script> | "unlistable",
  body: () => T,
): Promise<Awaited<T>> {
  const readdir = fs.readdirSync;
  const readFile = fs.readFileSync;
  mock.method(fs, "readdirSync", ((path: unknown, ...rest: unknown[]) => {
    if (path !== "/proc") return (readdir as (...a: unknown[]) => unknown)(path, ...rest);
    if (procs === "unlistable") throw failure("EACCES");
    return Object.keys(procs);
  }) as never);
  mock.method(fs, "readFileSync", ((path: unknown, ...rest: unknown[]) => {
    const pid = /^\/proc\/([0-9]+)\/status$/.exec(String(path))?.[1];
    if (pid === undefined) return (readFile as (...a: unknown[]) => unknown)(path, ...rest);
    const s = procs === "unlistable" ? undefined : procs[Number(pid)];
    if (s === undefined) throw failure("ENOENT");
    return s.read();
  }) as never);
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const helper = () => fakeHelper([]);
const beforeStart = (): Refusal | undefined => {
  const h = helper();
  const rt = uidRuntime({
    range: RANGE,
    helper: { current: () => h, blocked: () => undefined, kill: h.kill, close: async () => {} },
  });
  return rt.beforeStart?.(1);
};
// The refusal of the pool's first start by the scan of the spare uid, or undefined when it started.
const spareStart = async (): Promise<Refusal | undefined> => {
  const h = helper();
  try {
    const rt = await startRuntimeHelper(
      {
        node: "/stand/in/node",
        root: "/stand/in/root",
        range: RANGE,
        id: "883",
        setpriv: "/usr/bin/setpriv",
        emit: () => {},
      },
      { start: async () => h },
    );
    await rt.close();
    return undefined;
  } catch (e) {
    if (!(e instanceof ProcessPoolRefusedError)) throw e;
    assert.equal(h.abandons(), 1, "a refused start abandons the helper");
    return e.refusals[0];
  }
};

const busy = (ids: string, pids: string) => ({ code: "uid-range-busy", values: { ids, pids } });
const plain = (r: Refusal | undefined) =>
  r === undefined ? undefined : { code: r.code, values: { ...r.values } };

const callers = [
  { name: "beforeStart", id: BASE + 1, run: async () => beforeStart() },
  { name: "the spare's check", id: SPARE, run: spareStart },
];

for (const c of callers) {
  describe("883 " + c.name, () => {
    test("a released task that is gone at the next read does not refuse", PURE, async () => {
      const s = script(releasing, failure("ENOENT"));
      assert.equal(plain(await withProc({ [PID]: s }, c.run)), undefined);
      assert.equal(s.reads(), 2, "the scripted /proc was read");
    });

    test("an unreadable holder alone is named as ids unreadable", PURE, async () => {
      const s = script(failure("EACCES"));
      const r = await withProc({ [PID]: s }, c.run);
      assert.ok(s.reads() > 0, "the scripted /proc was read");
      assert.deepEqual(plain(r), busy("unreadable", String(PID)));
    });

    test("a readable and an unreadable holder give the id and unreadable", PURE, async () => {
      const procs = { [PID]: script(statusText(c.id)), [OTHER_PID]: script(failure("EIO")) };
      const r = await withProc(procs, c.run);
      assert.deepEqual(plain(r), busy(c.id + ",unreadable", PID + "," + OTHER_PID));
    });

    test("a readable holder alone is named with its id", PURE, async () => {
      const s = script(statusText(c.id));
      const r = await withProc({ [PID]: s }, c.run);
      assert.deepEqual(plain(r), busy(String(c.id), String(PID)));
    });

    test("a /proc that cannot be listed refuses and names no id", PURE, async () => {
      const r = await withProc("unlistable", c.run);
      assert.deepEqual(plain(r), busy("unreadable", "0"));
    });
  });
}

// ---- the proof -------------------------------------------------------------------------------------------------------

const PROOF_BASE = PROOF_RANGE.uidBase;
const PROOF_TOP = PROOF_BASE + PROOF_RANGE.slots;
const HOLDER = 9999;

// The proof's status(pid) for the one holder, over a script; every other pid is gone.
const statusOver = (answers: (number | "malformed" | Error)[]) => {
  let reads = 0;
  return {
    reads: () => reads,
    status: (pid: number) => {
      if (pid !== HOLDER) throw failure("ENOENT");
      const a = answers[Math.min(reads++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return typeof a === "number" ? holding(pid, a) : undefined;
    },
  };
};
const busyRefusals = (err: unknown) =>
  err instanceof ProcessPoolRefusedError
    ? err.refusals.filter((r) => r.code === "uid-range-busy").map(plain)
    : [];

describe("883 the proof's scan of the range reads a holder's status again", () => {
  // The holder is reported by the first read of the whole range alone.
  const scan = async (s: ReturnType<typeof statusOver>) =>
    driveProve({
      holders: ({ lo, hi, n }) =>
        lo === PROOF_BASE && hi === PROOF_TOP && n === 1 ? [HOLDER] : [],
      status: s.status,
    });

  const free: [string, (number | "malformed" | Error)[]][] = [
    ["a status that does not parse, then gone", ["malformed", failure("ENOENT")]],
    ["EACCES, then gone", [failure("EACCES"), failure("ESRCH")]],
    ["EIO, then a status outside the range", [failure("EIO"), 1000]],
  ];
  for (const [name, answers] of free) {
    test(name + ": not busy, and the proof goes on to a canary", PURE, async () => {
      const s = statusOver(answers);
      const d = await scan(s);
      assert.equal(s.reads(), 2);
      assert.deepEqual(busyRefusals(d.err), []);
      assert.ok(d.calls.length >= 1, "a canary was started: " + d.log.join(","));
    });
  }

  test("a status that does not parse, then one in the range, names that id", PURE, async () => {
    const s = statusOver(["malformed", PROOF_BASE + 1]);
    const d = await scan(s);
    const r = busy(String(PROOF_BASE + 1), String(HOLDER));
    assert.deepEqual(busyRefusals(d.err), [{ ...r, values: { ...r.values, fitUidBase: 98304 } }]);
    assert.equal(s.reads(), 2);
  });

  // pid 0 stands for a /proc that could not be listed. It has no status to read, which must not read as a gone process.
  test("a /proc that could not be listed is busy, as ids unreadable", PURE, async () => {
    const d = await driveProve({
      holders: ({ lo, hi, n }) => (lo === PROOF_BASE && hi === PROOF_TOP && n === 1 ? [0] : []),
      status: () => {
        throw failure("ENOENT");
      },
    });
    assert.deepEqual(busyRefusals(d.err), [busy("unreadable", "0")]);
    assert.equal(d.calls.length, 0, "no canary was started");
  });

  for (const code of ["EACCES", "EIO"]) {
    test(code + " at every read is busy with ids unreadable, after 3 reads", PURE, async () => {
      const s = statusOver([failure(code)]);
      const d = await scan(s);
      assert.deepEqual(busyRefusals(d.err), [busy("unreadable", String(HOLDER))]);
      assert.equal(s.reads(), 3);
      assert.equal(d.calls.length, 0, "no canary was started");
    });
  }
});

describe("883 the proof's scan of the range keeps an entry it could not read", () => {
  // Gone at the next read, so a proof that drops the entry, or reads it again, sees a free range.
  test("3 EIO, then gone: busy with ids unreadable, after 3 reads", PURE, async () => {
    const s = script(failure("EIO"), failure("EIO"), failure("EIO"), failure("ENOENT"));
    const d = await driveProve({ proc: { pids: [HOLDER], status: () => s.read() } });
    assert.deepEqual(busyRefusals(d.err), [busy("unreadable", String(HOLDER))]);
    assert.equal(s.reads(), 3);
    assert.equal(d.calls.length, 0, "no canary was started");
  });
});

describe("883 the end of the proof names a holder that is left, read or not", () => {
  // A pid above pid_max, for the holder that the ends of the proof find.
  const LEFT = 4_194_311;
  const appears: [string, string | Error][] = [
    ["a holder that cannot be read", failure("EIO")],
    ["a holder of an id of the range", statusText(PROOF_BASE + 1)],
  ];
  for (const [name, then] of appears) {
    // Gone at the range scan and at the claim of slot 0; the helper then exits, so the next scan is an end of the proof.
    test(name + " is in proof-end with its pid", PURE, async () => {
      const s = script(failure("ENOENT"), failure("ENOENT"), then);
      const d = await driveProve({
        canary: true,
        helperExitsAtFirstSpawn: true,
        // The fake canary's pid is listed too, as gone: without io.status its status is read from /proc.
        proc: {
          pids: [FAKE_NODE_PID, LEFT],
          status: (pid) => {
            if (pid !== LEFT) throw failure("ENOENT");
            return s.read();
          },
        },
      });
      assert.ok(s.reads() >= 3, "the scripted /proc was read: " + String(s.reads()));
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      const ends = d.err.refusals.filter((r) => r.code === "proof-end").map(plain);
      assert.ok(
        ends.some((r) =>
          Object.values(r?.values ?? {})
            .join(" ")
            .includes(String(LEFT)),
        ),
        "proof-end names " + String(LEFT) + ": " + JSON.stringify(d.err.refusals),
      );
    });
  }
});

describe("883 the proof's claim of a slot names no id it did not read", () => {
  // The range scan finds nothing; the read of slot 0's own id, before the first canary, finds the holders.
  const claim = async (pids: number[], status: (pid: number) => ReturnType<typeof holding>) => {
    const d = await driveProve({
      holders: ({ lo, hi, n }) => (lo === PROOF_BASE && hi === PROOF_BASE && n === 1 ? pids : []),
      status,
    });
    assert.ok(
      d.holdersCalls.some((q) => q.lo === PROOF_BASE && q.hi === PROOF_BASE),
      "slot 0 was claimed",
    );
    assert.equal(d.calls.length, 0, "no canary was started over a held id");
    return busyRefusals(d.err);
  };
  const unreadable = (): never => {
    throw failure("EACCES");
  };

  test("an unreadable holder alone is ids unreadable", PURE, async () => {
    assert.deepEqual(await claim([HOLDER], unreadable), [busy("unreadable", String(HOLDER))]);
  });

  test("a readable and an unreadable holder give the id and unreadable", PURE, async () => {
    const r = await claim([HOLDER, HOLDER + 1], (pid) =>
      pid === HOLDER ? holding(pid, PROOF_BASE) : unreadable(),
    );
    assert.deepEqual(r, [busy(PROOF_BASE + ",unreadable", HOLDER + "," + (HOLDER + 1))]);
  });

  // pid 0 stands for a /proc that could not be listed. It has no status to read, which must not read as a gone process.
  test("a /proc that could not be listed still refuses, as ids unreadable", PURE, async () => {
    const r = await claim([0], () => {
      throw failure("ENOENT");
    });
    assert.deepEqual(r, [busy("unreadable", "0")]);
  });
});

// The claim over the proof's own scan: the range scan finds the holder gone, the claim's scan fails to read it 3 times,
// and whatever /proc says after that was not what made it a holder, so no id may be named from it.
describe("883 the proof's claim names no id when its scan read none", () => {
  const later: [string, string | Error][] = [
    ["then gone", failure("ENOENT")],
    ["then a status outside the range", statusText(1000)],
  ];
  for (const [name, after] of later) {
    test("3 EIO in the claim's scan, " + name + ": busy with ids unreadable", PURE, async () => {
      const s = script(failure("ENOENT"), failure("EIO"), failure("EIO"), failure("EIO"), after);
      const d = await driveProve({ proc: { pids: [HOLDER], status: () => s.read() } });
      assert.ok(s.reads() >= 4, "the scripted /proc was read: " + String(s.reads()));
      assert.deepEqual(busyRefusals(d.err), [busy("unreadable", String(HOLDER))]);
      assert.equal(d.calls.length, 0, "no canary was started over a held id");
    });
  }
});

describe("883 the proof's scan of the range drops a holder gone at its second read", () => {
  test("a holder at the first read, then gone: not busy", PURE, async () => {
    const s = script(statusText(PROOF_BASE + 1), failure("ENOENT"));
    const d = await driveProve({ proc: { pids: [HOLDER], status: () => s.read() } });
    assert.ok(s.reads() >= 2, "the holder was read again: " + String(s.reads()));
    assert.deepEqual(busyRefusals(d.err), []);
    assert.ok(d.calls.length >= 1, "a canary was started: " + d.log.join(","));
  });
});

// ---- #673 PR 2: the figure of uid-range-busy -------------------------------------------------------------------------

const CANDIDATES = [98304, 98560, 98816, 99072, 99328, 99584, 60928];
const HELD = PROOF_BASE + 1;
// id is what the fake scan finds it by; over replaces the fields of a status that holds it in all eight.
type Proc = { pid: number; id: number; over?: Parameters<typeof holding>[2] };
const OTHER_POOL: Proc = { pid: HOLDER, id: HELD };
// A /proc of these processes, asked by span as the real scan is, so the proof may scan the candidates any way it likes.
// An unreadable one holds every span, as the real scan counts it.
const driveOver = async (
  procs: Proc[],
  o: {
    unreadable?: number;
    unlistable?: "always" | "after-range";
    throws?: "after-range";
    passwd?: number;
  } = {},
) => {
  let scans = 0;
  const d = await driveProve({
    ...(o.passwd === undefined
      ? {}
      : {
          statics: {
            files: {
              passwd: { k: "ok", v: [{ first: o.passwd, count: 1 }] },
              group: { k: "ok", v: [] },
              subuid: { k: "absent" },
              subgid: { k: "absent" },
            },
          },
        }),
    holders: ({ lo, hi }) => {
      scans++;
      if (o.throws === "after-range" && scans > 1) throw failure("EMFILE");
      if (o.unlistable === "always" || (o.unlistable === "after-range" && scans > 1)) return [0];
      const pids = procs.filter((p) => p.id >= lo && p.id <= hi).map((p) => p.pid);
      return o.unreadable === undefined ? pids : [...pids, o.unreadable];
    },
    status: (pid) => {
      if (pid === o.unreadable) throw failure("EACCES");
      const p = procs.find((x) => x.pid === pid);
      if (p === undefined) throw failure("ENOENT");
      return holding(pid, p.id, p.over);
    },
  });
  if (o.throws !== undefined) assert.equal(scans, 2, "the second scan was made");
  assert.equal(d.calls.length, 0, "no canary was started");
  assert.equal(d.helper?.abandons(), 1, "the helper was abandoned");
  assert.deepEqual(d.helper?.kills, [], "no kill line");
  assert.equal(d.helper?.closes(), 0);
  return d;
};
const figureOf = async (...a: Parameters<typeof driveOver>) => {
  const d = await driveOver(...a);
  const [r, ...more] = busyRefusals(d.err);
  assert.ok(r !== undefined && more.length === 0, String(d.err));
  return (r.values as Record<string, unknown>)["fitUidBase"];
};

describe("673.S01 uid-range-busy names a base that no process holds", () => {
  test("the first candidate, found by a scan of /proc at the refusal", PURE, async () => {
    const d = await driveOver([OTHER_POOL]);
    const r = busy(String(HELD), String(HOLDER));
    assert.deepEqual(busyRefusals(d.err), [{ ...r, values: { ...r.values, fitUidBase: 98304 } }]);
    assert.ok(
      d.holdersCalls.some((c) => c.lo <= 98304 && c.hi >= 98304),
      "the candidate was scanned: " + JSON.stringify(d.holdersCalls),
    );
  });

  test("a candidate that a process holds is passed over", PURE, async () => {
    const procs = [OTHER_POOL, { pid: HOLDER + 1, id: 98304 + 1 }];
    assert.equal(await figureOf(procs), 98560);
  });

  test("a process on a candidate's spare passes it over", PURE, async () => {
    const spare = { pid: HOLDER + 1, id: 98304 + PROOF_RANGE.slots };
    assert.equal(await figureOf([OTHER_POOL, spare]), 98560);
  });

  test("the spare of the last candidate of the 98304 group counts too", PURE, async () => {
    const earlier = [98304, 98560, 98816, 99072, 99328].map((id, i) => ({
      pid: HOLDER + 1 + i,
      id,
    }));
    // The control: without the spare's process it is the figure.
    assert.equal(await figureOf([OTHER_POOL, ...earlier]), 99584);
    const spare = { pid: HOLDER + 10, id: 99584 + PROOF_RANGE.slots };
    assert.equal(await figureOf([OTHER_POOL, ...earlier, spare]), 60928);
  });

  const four = (a: number, b: number, c: number, d: number): [number, number, number, number] => [
    a,
    b,
    c,
    d,
  ];
  const OUT = four(1000, 1000, 1000, 1000);
  const only: [string, Proc["over"]][] = [
    ["a gid", { uid: OUT }],
    ["a saved uid", { uid: four(1000, 1000, 98304, 1000), gid: OUT }],
    ["a file-system uid", { uid: four(1000, 1000, 1000, 98304), gid: OUT }],
  ];
  for (const [name, over] of only) {
    test("a candidate held only by " + name + " is passed over", PURE, async () => {
      const p = { pid: HOLDER + 1, id: 98304, ...(over === undefined ? {} : { over }) };
      assert.equal(await figureOf([OTHER_POOL, p]), 98560);
    });
  }

  test("a candidate that an account names is passed over", PURE, async () => {
    assert.equal(await figureOf([OTHER_POOL], { passwd: 98304 }), 98560);
  });

  test("every candidate held: no figure", PURE, async () => {
    // The control: with the candidates clear there is a figure.
    assert.equal(await figureOf([OTHER_POOL]), 98304);
    const all = CANDIDATES.map((id, i) => ({ pid: HOLDER + 1 + i, id }));
    assert.equal(await figureOf([OTHER_POOL, ...all]), undefined);
  });
});

describe("673.S02 a /proc that cannot be read names no base", () => {
  test("a /proc that cannot be listed", PURE, async () => {
    assert.equal(await figureOf([OTHER_POOL]), 98304);
    assert.equal(await figureOf([OTHER_POOL], { unlistable: "always" }), undefined);
  });

  test("one that can no longer be listed after the range was read", PURE, async () => {
    assert.equal(await figureOf([OTHER_POOL]), 98304);
    assert.equal(await figureOf([OTHER_POOL], { unlistable: "after-range" }), undefined);
  });

  test("a second scan that throws leaves the refusal without a figure", PURE, async () => {
    const d = await driveOver([OTHER_POOL], { throws: "after-range" });
    assert.deepEqual(busyRefusals(d.err), [busy(String(HELD), String(HOLDER))]);
  });

  test("a status that cannot be read", PURE, async () => {
    assert.equal(await figureOf([OTHER_POOL]), 98304);
    assert.equal(await figureOf([OTHER_POOL], { unreadable: HOLDER + 1 }), undefined);
  });
});
