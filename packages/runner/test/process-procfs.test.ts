// Tests for the process executor's /proc and cgroup parsers (ADR 0024 slice 6a, design note task 6a.1). The numbers in the
// test names are the note's (6a.P01 to 6a.P16); P17 and P18 add the shared hostile-text and prototype checks. Pure,
// except P16, which reads this test process's own /proc and is skipped off Linux, and the P15 import check, which
// creates and removes one empty directory under the system temp directory. No process is spawned.
//
// The text under fixtures/procfs/ was recorded by scripts/capture-procfs.ts on the images slice 8 names. The expected
// values in each expected.json were worked out by hand from that text. The parsers are pure (no node: import); slice
// 5's 5.08 scan (test/wit-table.test.ts) covers every src/process/*.ts, so this file adds no scan of its own.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { IdRange, Mount } from "../src/process/procfs.ts";
import {
  parseCgroup,
  parseCgroupCount,
  parseCgroupLimit,
  parseCmdline,
  parseFlag,
  parseIdMap,
  parseLimits,
  parseMeminfo,
  parseMemoryStat,
  parseMountinfo,
  parseMountinfoSuper,
  parsePidNamespace,
  parseStat,
  parseStatus,
  toParent,
} from "../src/process/procfs.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/procfs/", import.meta.url));
const CAPTURES = [
  "ubuntu-24.04/plain",
  "ubuntu-24.04/scoped",
  "ubuntu-26.04/plain",
  "ubuntu-26.04/scoped",
] as const;

// ---- helpers ------------------------------------------------------------------------------------------------------

/** Turns {"$big":"123"} into 123n and the string "undefined" into undefined, recursively. */
const revive = (v: unknown): unknown => {
  if (v === "undefined") return undefined;
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x !== null && typeof x === "object") {
      const o = x as Record<string, unknown>;
      if (typeof o.$big === "string" && Object.keys(o).length === 1) return BigInt(o.$big);
      return Object.fromEntries(Object.entries(o).map(([k, val]) => [k, walk(val)]));
    }
    return x;
  };
  return walk(v);
};

type Role =
  | "status"
  | "stat"
  | "limits"
  | "cgroup"
  | "mountinfo"
  | "idmap"
  | "ns-pid"
  | "meminfo"
  | "cgroup-limit"
  | "cgroup-count"
  | "memory-stat"
  | "flag"
  | "unparsed"
  | "manifest";

type Level = {
  level: number;
  path: string;
  pidsMax: number | "max" | null;
  pidsCurrent: number | null;
  memoryMax: number | "max" | null;
  memoryCurrent: number | null;
  inactiveFile: number;
  oomGroup: 0 | 1 | null;
};

type Expected = {
  files: Record<string, Role>;
  absent: string[];
  status: { self: unknown; pid1: unknown };
  stat: unknown;
  limits: unknown;
  cgroup: unknown;
  nsPid: string;
  idMaps: { uid: unknown; gid: unknown };
  meminfo: unknown;
  mountinfo: { count: number; first: unknown; root: unknown; cgroup2: unknown; last: unknown };
  cgroupLevels: Level[];
};

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const expectedOf = (dir: string): Expected => readJson<Expected>(`${FIXTURES + dir}/expected.json`);
const rec = (dir: string, name: string): string =>
  readFileSync(`${FIXTURES + dir}/${name}.txt`, "utf8");

/** Calls a parser and turns a throw into a test failure that names it. */
const run = <T>(label: string, f: () => T): T => {
  try {
    return f();
  } catch (e) {
    assert.fail(`${label} threw ${String(e)}`);
  }
};

const textParsers: Record<string, (t: string) => unknown> = {
  parseStatus,
  parseStat,
  parseLimits,
  parseMeminfo,
  parseCgroup,
  parseMountinfo,
  parseIdMap,
  parseCgroupLimit,
  parseCgroupCount,
  parseMemoryStat,
  parseFlag,
  parsePidNamespace,
};

const bytesOfHex = (hex: string): Uint8Array =>
  Uint8Array.from((hex.match(/../g) ?? []).map((h) => Number.parseInt(h, 16)));

type SyntheticCase = {
  id: string;
  label: string;
  parser: string;
  lines?: string[];
  text?: string;
  hex?: string;
  map?: unknown;
  input?: number;
  expect: unknown;
};

const synthetic = readJson<{ cases: SyntheticCase[] }>(`${FIXTURES}synthetic/expected.json`).cases;

const callCase = (c: SyntheticCase): unknown => {
  if (c.parser === "toParent") return toParent(c.input as number, revive(c.map) as IdRange[]);
  if (c.parser === "parseCmdline") return parseCmdline(bytesOfHex(c.hex ?? ""));
  const input = c.text ?? `${(c.lines ?? []).join("\n")}\n`;
  const f = textParsers[c.parser];
  assert.ok(f, `synthetic case ${c.id} names an unknown parser ${c.parser}`);
  return f(input);
};

const syntheticTest = (label: string, what: string) => {
  const mine = synthetic.filter((c) => c.label === label);
  test(`6a.${label} ${what} (synthetic cases)`, async (t) => {
    // A renamed label in expected.json must fail here, not silently run nothing.
    assert.ok(mine.length > 0, `no synthetic case carries the label ${label}`);
    for (const c of mine) {
      await t.test(c.id, () => {
        assert.deepStrictEqual(
          run(c.id, () => callCase(c)),
          revive(c.expect),
        );
      });
    }
  });
};

// ---- P01 to P12: recorded text and synthetic cases ----------------------------------------------------------------

for (const dir of CAPTURES) {
  const exp = expectedOf(dir);

  test(`6a.P01 parseStatus on the recorded status of the process and of pid 1 (${dir})`, () => {
    assert.deepStrictEqual(parseStatus(rec(dir, "self-status")), revive(exp.status.self));
    assert.deepStrictEqual(parseStatus(rec(dir, "pid1-status")), revive(exp.status.pid1));
  });

  test(`6a.P03 parseStat on the recorded stat (${dir})`, () => {
    assert.deepStrictEqual(parseStat(rec(dir, "self-stat")), revive(exp.stat));
  });

  test(`6a.P06 parseLimits on the recorded limits (${dir})`, () => {
    assert.deepStrictEqual(parseLimits(rec(dir, "self-limits")), revive(exp.limits));
  });

  test(`6a.P07 parseMeminfo on the recorded meminfo (${dir})`, () => {
    assert.deepStrictEqual(parseMeminfo(rec(dir, "meminfo")), exp.meminfo);
  });

  test(`6a.P08 parseCgroup on the recorded membership (${dir})`, () => {
    assert.deepStrictEqual(parseCgroup(rec(dir, "self-cgroup")), exp.cgroup);
  });

  test(`6a.P09 parseMountinfo on the recorded mounts (${dir})`, () => {
    const mounts = parseMountinfo(rec(dir, "self-mountinfo"));
    assert.ok(mounts, "parseMountinfo returned undefined");
    assert.equal(mounts.length, exp.mountinfo.count);
    assert.deepStrictEqual(mounts[0], exp.mountinfo.first);
    assert.deepStrictEqual(mounts.at(-1), exp.mountinfo.last);
    assert.deepStrictEqual(
      mounts.find((m: Mount) => m.point === "/"),
      exp.mountinfo.root,
    );
    const cg = mounts.filter((m: Mount) => m.fsType === "cgroup2");
    assert.deepStrictEqual(cg, [exp.mountinfo.cgroup2]);
    // The optional fields (shared:N) end at the "-" and are not options.
    for (const m of mounts)
      assert.ok(!m.options.some((o: string) => /^(shared|master|unbindable):/.test(o)), m.point);
    assert.equal(
      new Set(mounts.map((m: Mount) => m.id)).size,
      mounts.length,
      "mount ids are unique",
    );
  });

  test(`6a.P10 parseIdMap and toParent on the recorded maps (${dir})`, () => {
    for (const [name, want] of [
      ["self-uid_map", exp.idMaps.uid],
      ["self-gid_map", exp.idMaps.gid],
    ] as const) {
      const map = parseIdMap(rec(dir, name));
      assert.deepStrictEqual(map, want);
      assert.ok(map);
      assert.equal(toParent(0, map), 0);
      assert.equal(toParent(1001, map), 1001);
      assert.equal(toParent(4294967295, map), undefined, "uid -1 is never mapped");
    }
  });

  test(`6a.P11 cgroup limits, counts, memory.stat and oom.group on the recorded chain (${dir})`, () => {
    assert.equal(
      exp.cgroupLevels.length,
      3,
      "three levels: the scope or service, /system.slice, /",
    );
    for (const l of exp.cgroupLevels) {
      const at = (f: string) => `cgroup-${l.level}-${f}`;
      const file = (f: string, expected: unknown, parse: (t: string) => unknown) => {
        if (expected === null) {
          assert.ok(exp.absent.includes(at(f)), `${at(f)} is recorded absent`);
          return;
        }
        assert.deepStrictEqual(parse(rec(dir, at(f))), expected, at(f));
      };
      file("pids.max", l.pidsMax, parseCgroupLimit);
      file("pids.current", l.pidsCurrent, parseCgroupCount);
      file("memory.max", l.memoryMax, parseCgroupLimit);
      file("memory.current", l.memoryCurrent, parseCgroupCount);
      file("memory.oom.group", l.oomGroup, parseFlag);
      assert.deepStrictEqual(parseMemoryStat(rec(dir, at("memory.stat"))), {
        inactiveFile: l.inactiveFile,
      });
    }
    // The first level is the process's own cgroup and the chain ends at the root.
    assert.equal(exp.cgroupLevels[0]?.path, (exp.cgroup as { v2: string }).v2);
    assert.equal(exp.cgroupLevels.at(-1)?.path, "/");
  });

  test(`6a.P12 parsePidNamespace on the recorded link text (${dir})`, () => {
    // The capture script appends one newline to the link text; the link itself has none.
    const raw = rec(dir, "self-ns-pid");
    assert.equal(raw.endsWith("\n"), true);
    assert.equal(parsePidNamespace(raw.slice(0, -1)), exp.nsPid);
    assert.equal(parsePidNamespace(raw), undefined, "a trailing newline is refused");
  });

  test(`6a.P01 every recorded file of a parsed role parses (${dir})`, () => {
    for (const [name, role] of Object.entries(exp.files)) {
      if (role === "unparsed" || role === "manifest") continue;
      const raw = rec(dir, name);
      const input = role === "ns-pid" ? raw.slice(0, -1) : raw;
      const f = {
        status: parseStatus,
        stat: parseStat,
        limits: parseLimits,
        cgroup: parseCgroup,
        mountinfo: parseMountinfo,
        idmap: parseIdMap,
        "ns-pid": parsePidNamespace,
        meminfo: parseMeminfo,
        "cgroup-limit": parseCgroupLimit,
        "cgroup-count": parseCgroupCount,
        "memory-stat": parseMemoryStat,
        flag: parseFlag,
      }[role];
      assert.ok(f, `no parser for role ${role}`);
      assert.notEqual(f(input), undefined, name);
    }
  });
}

syntheticTest("P01", "parseStatus with every capability bit");
syntheticTest("P02", "parseStatus, missing, duplicated and malformed fields");
syntheticTest("P03", "parseStat comm and start time");
syntheticTest("P04", "parseStat, malformed lines");
syntheticTest("P05", "parseCmdline");
syntheticTest("P06", "parseLimits");
syntheticTest("P07", "parseMeminfo");
syntheticTest("P08", "parseCgroup");
syntheticTest("P09", "parseMountinfo");
syntheticTest("P10", "parseIdMap and toParent");
syntheticTest("P11", "cgroup scalars and memory.stat");
syntheticTest("P12", "parsePidNamespace");

test("6a.P10 a map of 340 extents parses and one of 341 does not", () => {
  // 340 is the kernel's extent limit since 4.15; a longer file is not text the kernel wrote.
  const lines = (n: number) =>
    `${Array.from({ length: n }, (_, i) => `${i} ${i + 1000} 1`).join("\n")}\n`;
  assert.equal(parseIdMap(lines(340))?.length, 340);
  assert.equal(parseIdMap(lines(341)), undefined);
});

// ---- P13: the fixture tree is accounted for -----------------------------------------------------------------------

test("6a.P13 every fixture file is named in an expected.json, and every name there exists", () => {
  const top = readdirSync(FIXTURES).sort();
  assert.deepStrictEqual(top, ["synthetic", "ubuntu-24.04", "ubuntu-26.04"]);
  for (const image of ["ubuntu-24.04", "ubuntu-26.04"]) {
    assert.deepStrictEqual(readdirSync(FIXTURES + image).sort(), ["plain", "scoped"]);
  }
  for (const dir of [...CAPTURES, "synthetic"]) {
    const exp = readJson<{ files: Record<string, string> }>(`${FIXTURES + dir}/expected.json`);
    const onDisk = readdirSync(FIXTURES + dir)
      .filter((f) => f !== "expected.json")
      .sort();
    const named = Object.keys(exp.files)
      .map((n) => (n === "manifest" ? "manifest.json" : `${n}.txt`))
      .sort();
    assert.deepStrictEqual(onDisk, named, dir);
  }
  for (const dir of CAPTURES) {
    // What the capture recorded as "ok" is on disk; what it recorded as absent is not, and is named as absent.
    const manifest = readJson<{ files: Record<string, string> }>(`${FIXTURES + dir}/manifest.json`);
    const exp = expectedOf(dir);
    for (const [name, outcome] of Object.entries(manifest.files)) {
      if (outcome === "ok") assert.ok(name in exp.files, `${dir} names ${name}`);
      else {
        assert.equal(outcome, "absent", `${dir} ${name}`);
        assert.ok(exp.absent.includes(name), `${dir} lists ${name} as absent`);
        assert.ok(!(name in exp.files), `${dir} ${name} has no file`);
      }
    }
  }
});

// ---- P14: mutations -----------------------------------------------------------------------------------------------

const PARSE_BY_ROLE: Record<string, (t: string) => unknown> = {
  status: parseStatus,
  stat: parseStat,
  limits: parseLimits,
  cgroup: parseCgroup,
  mountinfo: parseMountinfo,
  idmap: parseIdMap,
  "ns-pid": parsePidNamespace,
  meminfo: parseMeminfo,
  "cgroup-limit": parseCgroupLimit,
  "cgroup-count": parseCgroupCount,
  "memory-stat": parseMemoryStat,
  flag: parseFlag,
};

/** mulberry32: a small seeded generator, so a failing mutation reproduces. */
const seeded = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Every number or bigint inside a parse result. */
const numbersIn = (v: unknown, out: (number | bigint)[] = []): (number | bigint)[] => {
  if (typeof v === "number" || typeof v === "bigint") out.push(v);
  else if (Array.isArray(v)) for (const x of v) numbersIn(x, out);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) numbersIn(x, out);
  return out;
};

test("6a.P14 2000 seeded mutations of the recorded files never throw, never invent a number and leave Object.prototype alone", () => {
  const corpus: { role: string; name: string; text: string }[] = [];
  for (const dir of CAPTURES) {
    for (const [name, role] of Object.entries(expectedOf(dir).files)) {
      if (!(role in PARSE_BY_ROLE)) continue;
      const raw = rec(dir, name);
      corpus.push({
        role,
        name: `${dir}/${name}`,
        text: role === "ns-pid" ? raw.slice(0, -1) : raw,
      });
    }
  }
  assert.ok(corpus.length >= 80, "the corpus is the recorded files of every parsed role");
  const protoBefore = JSON.stringify(Object.getOwnPropertyNames(Object.prototype).sort());
  const rnd = seeded(0x5eed0601);
  const pick = (n: number) => Math.floor(rnd() * n);
  const ALPHABET = "0123456789-+xX \t\n\r\0\\:()[]abz_/.,";
  let defined = 0;
  let refused = 0;
  for (let i = 0; i < 2000; i++) {
    const item = corpus[pick(corpus.length)];
    assert.ok(item);
    const parse = PARSE_BY_ROLE[item.role];
    assert.ok(parse);
    let t = item.text;
    const at = pick(t.length + 1);
    switch (pick(5)) {
      case 0: // flip
        t = t.slice(0, at) + ALPHABET[pick(ALPHABET.length)] + t.slice(at + 1);
        break;
      case 1: // insert
        t = t.slice(0, at) + ALPHABET[pick(ALPHABET.length)] + t.slice(at);
        break;
      case 2: // delete
        t = t.slice(0, at) + t.slice(at + 1 + pick(3));
        break;
      case 3: // truncate
        t = t.slice(0, at);
        break;
      default: {
        // duplicate one line
        const lines = t.split("\n");
        const k = pick(lines.length);
        lines.splice(k, 0, lines[k] ?? "");
        t = lines.join("\n");
      }
    }
    const tokens = new Set(t.split(/[^0-9a-z]+/i));
    const label = `mutation ${i} of ${item.name}: ${JSON.stringify(t.slice(0, 120))}`;
    const result = run(label, () => parse(t));
    if (result === undefined) {
      refused++;
      continue;
    }
    defined++;
    for (const n of numbersIn(result)) {
      // Each number is text of the input: decimal, a 16-digit hex capability set, or MemAvailable in kB.
      // Whole tokens: a substring match would let 0 and 1 pass for any text.
      const seen =
        tokens.has(String(n)) ||
        (typeof n === "bigint" && tokens.has(n.toString(16).padStart(16, "0"))) ||
        (item.role === "meminfo" && typeof n === "number" && tokens.has(String(n / 1024)));
      assert.ok(seen, `${label} returned ${String(n)} which is not in the text`);
    }
  }
  // Both outcomes occur, so the loop is exercising the parsers and not a constant.
  assert.ok(defined > 0 && refused > 0, `defined ${defined}, refused ${refused}`);
  assert.equal(JSON.stringify(Object.getOwnPropertyNames(Object.prototype).sort()), protoBefore);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.keys(Object.prototype).length, 0);
});

// ---- P15: nothing personal in the recorded text -------------------------------------------------------------------

test("6a.P15 no recorded file carries a home directory or user name other than the scrub markers", () => {
  // The effect of the scrub on the fixtures; the scrub itself is tested directly below.
  for (const dir of [...CAPTURES, "synthetic"]) {
    for (const f of readdirSync(FIXTURES + dir)) {
      const text = readFileSync(`${FIXTURES + dir}/${f}`, "utf8");
      for (const m of text.matchAll(/\/home\/([^\s"'/:\\]*)/g)) {
        assert.equal(m[1], "user", `${dir}/${f} has the home directory /home/${m[1]}`);
      }
      assert.ok(!/\/(Users|root)\/[A-Za-z]/.test(text.replace(/\/root\/?\s/g, "")), `${dir}/${f}`);
    }
  }
});

type Scrub = (text: string) => string;
type ScrubModule = { makeScrub?: (homes: readonly string[], userName: string) => Scrub };

// The script runs a capture when it is the main module. It is imported once, with argv naming an output directory that
// does not exist: a capture run by the import would create it. The import is lazy so a missing or broken script fails
// the P15 tests and not the whole file.
const importProbe = (() => {
  let loaded: Promise<{ mod: ScrubModule; createdOutDir: boolean }> | undefined;
  return () => {
    loaded ??= (async () => {
      const parent = mkdtempSync(join(tmpdir(), "procfs-import-"));
      const outDir = join(parent, "must-not-exist");
      const savedArgv = process.argv;
      process.argv = [savedArgv[0] ?? "node", savedArgv[1] ?? "test", outDir, "import-probe"];
      try {
        const mod = (await import("../scripts/capture-procfs.ts")) as ScrubModule;
        return { mod, createdOutDir: existsSync(outDir) };
      } finally {
        process.argv = savedArgv;
        rmSync(parent, { recursive: true, force: true });
      }
    })();
    return loaded;
  };
})();

const scrubOf = async (homes: string[], userName: string): Promise<Scrub> => {
  const { mod } = await importProbe();
  assert.equal(typeof mod.makeScrub, "function", "scripts/capture-procfs.ts exports makeScrub");
  return (mod.makeScrub as NonNullable<ScrubModule["makeScrub"]>)(homes, userName);
};

test("6a.P15 importing scripts/capture-procfs.ts runs no capture", async () => {
  const { createdOutDir } = await importProbe();
  assert.equal(createdOutDir, false, "the import wrote the output directory named in argv");
});

test("6a.P15 makeScrub replaces a plain home directory and the regex characters in it", async () => {
  const s = await scrubOf(["/home/ann", "/home/a+b"], "zed");
  assert.equal(s("x /home/ann/src and /home/ann\n"), "x /home/user/src and /home/user\n");
  assert.equal(s("/home/a+b/x /home/aab/x"), "/home/user/x /home/aab/x");
});

test("6a.P15 makeScrub replaces a home directory written with mountinfo octal escapes", async () => {
  // mountinfo writes space, tab, newline and backslash as \040, \011, \012 and \134.
  const cases: [string, string][] = [
    ["/home/a b", "/home/a\\040b"],
    ["/home/a\tb", "/home/a\\011b"],
    ["/home/a\nb", "/home/a\\012b"],
    ["/home/a\\b", "/home/a\\134b"],
  ];
  for (const [home, escaped] of cases) {
    const s = await scrubOf([home], "zed");
    const line = `36 35 0:1 / ${escaped}/src rw - ext4 /dev/x rw\n`;
    assert.equal(s(line), "36 35 0:1 / /home/user/src rw - ext4 /dev/x rw\n", escaped);
    assert.equal(s(`${home}/y`), "/home/user/y", "the raw form is replaced too");
  }
});

test("6a.P15 makeScrub replaces the user name on word boundaries only", async () => {
  const s = await scrubOf([], "al");
  assert.equal(
    s("al alice mal al_x al.b (al) 9al al"),
    "user alice mal al_x user.b (user) 9al user",
  );
  // A dot in the name is not a wildcard.
  assert.equal((await scrubOf([], "a.b"))("axb a.b"), "axb user");
});

test("6a.P15 makeScrub does not rewrite a path whose component only starts with the home", async () => {
  const s = await scrubOf(["/home/al"], "zed");
  assert.equal(s("/home/alice/x /home/al/y /home/al"), "/home/alice/x /home/user/y /home/user");
});

test("6a.P15 makeScrub strips trailing slashes from a home and skips one that is then empty", async () => {
  const s = await scrubOf(["/home/ann/", "///"], "zed");
  assert.equal(s("/home/ann/src /home/ann /home/annie"), "/home/user/src /home/user /home/annie");
});

test("6a.P15 makeScrub matches a home only at the start of a path", async () => {
  const s = await scrubOf(["/root"], "zed");
  assert.equal(s("/dev/root /sysroot/x"), "/dev/root /sysroot/x");
  assert.equal(s("/root/x"), "/home/user/x");
  assert.equal(s("/root\n/root"), "/home/user\n/home/user");
});

test("6a.P15 makeScrub ignores an empty home and the root directory", async () => {
  const s = await scrubOf(["", "/"], "zed");
  assert.equal(s("/ /etc/x /home/q\n"), "/ /etc/x /home/q\n");
});

// ---- P16: the test process's own /proc (B0) -----------------------------------------------------------------------

const onLinux = process.platform === "linux";

test("6a.P16 B0 the test process's own /proc files parse", {
  skip: !onLinux && "needs Linux /proc",
}, () => {
  const own = (f: string) => readFileSync(`/proc/${f}`, "utf8");
  const status = parseStatus(own("self/status"));
  assert.ok(status, "status parses");
  assert.equal(status.pid, process.pid);
  assert.equal(status.uid[0], process.getuid?.());
  assert.ok(status.nspid && status.nspid.length >= 1, "NSpid is present on this kernel");
  assert.equal(status.nspid.at(-1), process.pid);
  const stat = parseStat(own("self/stat"));
  assert.ok(stat, "stat parses");
  assert.equal(stat.pid, process.pid);
  assert.equal(stat.ppid, process.ppid);
  assert.ok(parseLimits(own("self/limits")), "limits parse");
  const cg = parseCgroup(own("self/cgroup"));
  assert.ok(cg, "cgroup parses");
  assert.ok(cg.v2 !== undefined || cg.v1.length > 0);
  const mounts = parseMountinfo(own("self/mountinfo"));
  assert.ok(mounts && mounts.length > 0, "mountinfo parses");
  assert.ok(
    mounts.some((m: Mount) => m.fsType === "proc" && m.point === "/proc"),
    "/proc is a mount",
  );
  const mem = parseMeminfo(own("meminfo"));
  assert.ok(mem && mem.memAvailable > 0, "meminfo parses");
});

// ---- P17: hostile text, shared by every text parser ---------------------------------------------------------------

const same = "ubuntu-24.04/plain";
type Sample = {
  name: string;
  parse: (t: string) => unknown;
  good: string;
  nul: string;
  cr: string; // a CR inside a field the parser reads
  crlf?: true; // CRLF line ends are refused (a CR lands in a field the parser reads)
  longUnread?: string; // a line over 4 KiB that the parser does not read: skipped, the rest parses as in good
  longRead?: string; // a line over 4 KiB whose fields are valid: accepted
};
// Every input stays under 64 KiB.
const junkLine = (prefix: string, n: number) => `${prefix + "x".repeat(n)}\n`;
const samples: Sample[] = [
  {
    name: "parseStatus",
    parse: parseStatus,
    good: rec(same, "self-status"),
    nul: `${rec(same, "self-status")}Junk:\t\0x\n`,
    cr: rec(same, "self-status").replace(/^Pid:\t(\d+)/m, "Pid:\t$1\r"),
    crlf: true,
    longUnread: rec(same, "self-status") + junkLine("Junk:\t", 5000),
    // The shape of a user with 1,000 supplementary groups.
    longRead: rec(same, "self-status").replace(/^Groups:.*$/m, `Groups:\t${"1000 ".repeat(1000)}`),
  },
  {
    name: "parseStat",
    parse: parseStat,
    good: rec(same, "self-stat"),
    nul: rec(same, "self-stat").replace("(node)", "(no\0de)"),
    cr: rec(same, "self-stat").replace(/\) (\S) (\d+)/, ") $1 $2\r"),
  },
  {
    name: "parseLimits",
    parse: parseLimits,
    good: rec(same, "self-limits"),
    nul: `${rec(same, "self-limits")}Max junk\0 row\n`,
    cr: rec(same, "self-limits").replace(/^(Max cpu time\s+)(\S)/m, "$1$2\r"),
    crlf: true,
    longUnread: rec(same, "self-limits") + junkLine("Max junk ", 5000),
  },
  {
    name: "parseMeminfo",
    parse: parseMeminfo,
    good: rec(same, "meminfo"),
    nul: `${rec(same, "meminfo")}Junk:\0 1 kB\n`,
    cr: rec(same, "meminfo").replace(/^(MemAvailable:\s+\d)/m, "$1\r"),
    crlf: true,
    longUnread: rec(same, "meminfo") + junkLine("Junk: ", 5000),
  },
  {
    name: "parseCgroup",
    parse: parseCgroup,
    good: rec(same, "self-cgroup"),
    nul: "0::/system\0.slice\n",
    cr: "0\r::/a\n",
    longRead: `0::/${"a".repeat(5000)}\n`,
  },
  {
    name: "parseMountinfo",
    parse: parseMountinfo,
    good: rec(same, "self-mountinfo"),
    nul: "36 35 98:0 / /m\0nt rw - ext3 /dev/root rw\n",
    cr: "3\r6 35 98:0 / /mnt rw - ext3 /dev/root rw\n",
    longRead: `36 35 98:0 / /${"a".repeat(5000)} rw - ext3 /dev/root rw\n`,
  },
  {
    name: "parseIdMap",
    parse: parseIdMap,
    good: rec(same, "self-uid_map"),
    nul: "0 0 1\0\n",
    cr: "0\r 0 1\n",
    crlf: true,
  },
  {
    name: "parseCgroupLimit",
    parse: parseCgroupLimit,
    good: "512\n",
    nul: "5\x0012\n",
    cr: "5\r12\n",
    crlf: true,
  },
  {
    name: "parseCgroupCount",
    parse: parseCgroupCount,
    good: "512\n",
    nul: "5\x0012\n",
    cr: "5\r12\n",
    crlf: true,
  },
  {
    name: "parseMemoryStat",
    parse: parseMemoryStat,
    good: rec(same, "cgroup-0-memory.stat"),
    nul: "junk\0 1\ninactive_file 5\n",
    cr: rec(same, "cgroup-0-memory.stat").replace(/^(inactive_file \d)/m, "$1\r"),
    crlf: true,
    longUnread: rec(same, "cgroup-0-memory.stat") + junkLine("zswap ", 5000),
  },
  { name: "parseFlag", parse: parseFlag, good: "1\n", nul: "1\0\n", cr: "1\r\n", crlf: true },
];

test("6a.P17 every text parser accepts its recorded sample and refuses the hostile variants of it", async (t) => {
  for (const s of samples) {
    await t.test(s.name, () => {
      assert.ok(s.good.endsWith("\n"), "sample ends with a newline");
      const good = run(s.name, () => s.parse(s.good));
      assert.notEqual(good, undefined, "the sample parses");
      for (const input of [s.good, s.nul, s.cr, s.longUnread, s.longRead])
        assert.ok((input ?? "").length < 64 * 1024, "inputs stay under 64 KiB");
      assert.notEqual(s.cr, s.good, "the CR variant differs from the sample");
      const refused: [string, string][] = [
        ["an empty file", ""],
        ["a file with no final newline", s.good.slice(0, -1)],
        ["a NUL byte", s.nul],
        ["a CR inside a field the parser reads", s.cr],
      ];
      if (s.crlf) refused.push(["CRLF line ends", s.good.replace(/\n/g, "\r\n")]);
      for (const [what, text] of refused) {
        assert.equal(
          run(`${s.name} on ${what}`, () => s.parse(text)),
          undefined,
          `${s.name} accepted ${what}`,
        );
      }
      // The parsers set no per-line cap: a long line they do not read is skipped, and one they read is held to its grammar.
      if (s.longUnread) {
        assert.deepStrictEqual(
          run(s.name, () => s.parse(s.longUnread as string)),
          good,
          "a line over 4 KiB that is not read changes nothing",
        );
      }
      if (s.longRead) {
        assert.notEqual(
          run(s.name, () => s.parse(s.longRead as string)),
          undefined,
          "a valid line over 4 KiB is accepted",
        );
      }
    });
  }
});

test("6a.P17 parseCmdline never throws on arbitrary bytes and refuses what is not UTF-8", () => {
  const rnd = seeded(0x5eed0602);
  // 300 random buffers of at most 64 bytes: a bounded count.
  for (let i = 0; i < 300; i++) {
    const b = Uint8Array.from({ length: Math.floor(rnd() * 64) }, () => Math.floor(rnd() * 256));
    const r = run(`parseCmdline ${i}`, () => parseCmdline(b));
    if (r !== undefined)
      assert.deepStrictEqual(r.join("\0"), new TextDecoder().decode(b).replace(/\0$/, ""));
  }
});

// ---- P18: prototype and key safety --------------------------------------------------------------------------------

test("6a.P18 keys named like Object.prototype members in the text change nothing outside the result", () => {
  const before = JSON.stringify(Object.getOwnPropertyNames(Object.prototype).sort());
  const status = parseStatus(
    `${rec(same, "self-status")}__proto__:\t1\nconstructor:\t2\nhasOwnProperty:\t3\ntoString:\t4\n`,
  );
  assert.ok(status);
  assert.deepStrictEqual(Object.keys(status).sort(), [
    "capAmb",
    "capBnd",
    "capEff",
    "capInh",
    "capPrm",
    "gid",
    "groups",
    "noNewPrivs",
    "nspid",
    "pid",
    "ppid",
    "threads",
    "uid",
  ]);
  assert.deepStrictEqual(
    parseMemoryStat("__proto__ 5\nconstructor 6\ntoString 7\ninactive_file 9\n"),
    { inactiveFile: 9 },
  );
  const limits = parseLimits(
    rec(same, "self-limits") +
      "Max __proto__            1                    1                    x\n",
  );
  assert.ok(limits);
  assert.deepStrictEqual(Object.keys(limits).sort(), [
    "core",
    "cpu",
    "data",
    "fileSize",
    "processes",
    "stack",
  ]);
  assert.equal(JSON.stringify(Object.getOwnPropertyNames(Object.prototype).sort()), before);
  assert.equal(({} as Record<string, unknown>).inactiveFile, undefined);
});

// ---- P09: lines the parsers do not read are skipped whatever their length ---------------------------------------------

test("6a.P09 a 90-layer overlay line (over 6,000 characters) parses with the rest of mountinfo", () => {
  const layers = Array.from(
    { length: 90 },
    (_, i) => `/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/${i + 1}/fs`,
  ).join(":");
  const overlay = `99 30 0:50 / /run/containerd/rootfs rw,relatime - overlay overlay rw,lowerdir=${layers},upperdir=/u,workdir=/w`;
  assert.ok(overlay.length > 6000 && overlay.length < 64 * 1024, `line length ${overlay.length}`);
  const mounts = parseMountinfo(`${rec(same, "self-mountinfo")}${overlay}\n`);
  assert.ok(mounts, "parseMountinfo returned undefined");
  assert.deepStrictEqual(mounts.at(-1), {
    id: 99,
    parent: 30,
    device: "0:50",
    root: "/",
    point: "/run/containerd/rootfs",
    options: ["rw", "relatime"],
    fsType: "overlay",
    source: "overlay",
  });
  assert.equal(mounts.length, (parseMountinfo(rec(same, "self-mountinfo"))?.length ?? 0) + 1);
});

// ---- P02, P06, P07, P11, P17: an absent field is the failure value ------------------------------------------------------

const dropLine = (text: string, startsWith: string): string => {
  const kept = text.split("\n").filter((l) => !l.startsWith(startsWith));
  const out = kept.join("\n");
  assert.notEqual(out, text, `the text has a line starting ${JSON.stringify(startsWith)}`);
  return out;
};

for (const dir of CAPTURES) {
  test(`6a.P02 parseStatus fails when any field its callers read is absent (${dir})`, () => {
    for (const f of ["self-status", "pid1-status"]) {
      const text = rec(dir, f);
      assert.notEqual(parseStatus(text), undefined, `${f} parses whole`);
      for (const key of [
        "Pid",
        "PPid",
        "Threads",
        "Uid",
        "Gid",
        "CapPrm",
        "CapEff",
        "NoNewPrivs",
        "NSpid",
      ]) {
        assert.equal(parseStatus(dropLine(text, `${key}:`)), undefined, `${f} without ${key}`);
      }
    }
  });

  test(`6a.P06 parseLimits fails when any of its six rows is absent (${dir})`, () => {
    const text = rec(dir, "self-limits");
    assert.notEqual(parseLimits(text), undefined, "the limits parse whole");
    for (const row of [
      "Max cpu time",
      "Max file size",
      "Max data size",
      "Max core file size",
      "Max processes",
      "Max stack size",
    ]) {
      assert.equal(parseLimits(dropLine(text, `${row} `)), undefined, `without ${row}`);
    }
  });

  test(`6a.P07 parseMeminfo fails without MemAvailable (${dir})`, () => {
    assert.equal(parseMeminfo(dropLine(rec(dir, "meminfo"), "MemAvailable:")), undefined);
  });

  test(`6a.P11 parseMemoryStat fails without inactive_file (${dir})`, () => {
    for (const level of [0, 1, 2]) {
      const text = rec(dir, `cgroup-${level}-memory.stat`);
      assert.notEqual(parseMemoryStat(text), undefined, `level ${level} parses whole`);
      assert.equal(parseMemoryStat(dropLine(text, "inactive_file ")), undefined, `level ${level}`);
    }
  });
}

test("6a.P17 text with none of the fields a parser needs is the failure value", () => {
  assert.equal(parseLimits("hello\n"), undefined);
  assert.equal(parseMemoryStat("x\n"), undefined);
  assert.equal(parseStatus("hello\n"), undefined);
  assert.equal(parseMeminfo("hello\n"), undefined);
});

// ---- P17: blank lines ---------------------------------------------------------------------------------------------------

test("6a.P17 blank lines are refused in cgroup, mountinfo and the id maps", () => {
  assert.equal(parseCgroup("0::/a\n\n"), undefined);
  assert.equal(parseMountinfo(`\n${rec(same, "self-mountinfo")}`), undefined);
  assert.equal(parseIdMap("0 0 1\n\n"), undefined);
});

test("6a.P17 blank lines are ignored in status, limits, meminfo and memory.stat", () => {
  // Inserted after the first line, so the text still ends with one newline and parses as before.
  const blank = (t: string) => t.replace("\n", "\n\n");
  for (const [parse, text] of [
    [parseStatus, rec(same, "self-status")],
    [parseLimits, rec(same, "self-limits")],
    [parseMeminfo, rec(same, "meminfo")],
    [parseMemoryStat, rec(same, "cgroup-0-memory.stat")],
  ] as const) {
    const want = parse(text);
    assert.notEqual(want, undefined);
    assert.deepStrictEqual(parse(blank(text)), want, parse.name);
  }
});

// ---- 6c.A02: parseStatus reads the capability sets and the groups the uid preset checks --------------------------------

// A status text as the kernel writes it: Groups lists each id followed by one space. An empty list reads "Groups:\t" or,
// as kernels write it, "Groups:\t " (a tab and one space).
const statusText = (groups: string): string =>
  [
    "Name:\tsleep",
    "Umask:\t0022",
    "State:\tS (sleeping)",
    "Tgid:\t4243",
    "Ngid:\t0",
    "Pid:\t4243",
    "PPid:\t4200",
    "TracerPid:\t0",
    "Uid:\t2001\t2001\t2001\t2001",
    "Gid:\t2001\t2001\t2001\t2001",
    "FDSize:\t64",
    "Groups:\t" + groups,
    "NStgid:\t4243",
    "NSpid:\t4243",
    "Threads:\t1",
    "CapInh:\t0000000000000080",
    "CapPrm:\t00000000000001e0",
    "CapEff:\t00000000000000e0",
    "CapBnd:\t0000000000000100",
    "CapAmb:\t0000000000000020",
    "NoNewPrivs:\t1",
    "",
  ].join("\n");

describe("6c.A02 parseStatus reads CapInh, CapBnd, CapAmb and Groups", () => {
  const pick = (s: ReturnType<typeof parseStatus>) =>
    s && { capInh: s.capInh, capBnd: s.capBnd, capAmb: s.capAmb, groups: s.groups };
  test("the three sets, as bigints", () => {
    const s = parseStatus(statusText(""));
    assert.ok(s, "the text parses");
    assert.equal(s.capInh, 0x80n);
    assert.equal(s.capBnd, 0x100n);
    assert.equal(s.capAmb, 0x20n);
  });
  test("Groups: none, one, several", () => {
    assert.deepStrictEqual(pick(parseStatus(statusText("")))?.groups, []);
    // The kernel's empty list is a tab and one space.
    assert.deepStrictEqual(pick(parseStatus(statusText(" ")))?.groups, []);
    assert.deepStrictEqual(pick(parseStatus(statusText("1000 ")))?.groups, [1000]);
    assert.deepStrictEqual(
      pick(parseStatus(statusText("4 24 27 1000 ")))?.groups,
      [4, 24, 27, 1000],
    );
  });
  test("a Groups line of 1000 ids over 4 KiB reads all 1000", () => {
    const s = parseStatus(statusText("1000 ".repeat(1000)));
    assert.ok(s, "the text parses");
    assert.equal(s.groups.length, 1000);
    assert.ok(s.groups.every((g) => g === 1000));
  });
  test("the fields 6a reads are read as before", () => {
    const s = parseStatus(statusText(""));
    assert.ok(s, "the text parses");
    assert.equal(s.pid, 4243);
    assert.equal(s.ppid, 4200);
    assert.deepStrictEqual(s.uid, [2001, 2001, 2001, 2001]);
    assert.equal(s.capPrm, 0x1e0n);
    assert.equal(s.capEff, 0xe0n);
    assert.equal(s.noNewPrivs, 1);
  });
  test("the text parses whole, so a missing line below is the cause of the undefined", () => {
    assert.notEqual(parseStatus(statusText("")), undefined);
  });
  test("a missing CapInh, CapBnd, CapAmb or Groups line is undefined", () => {
    for (const key of ["CapInh", "CapBnd", "CapAmb", "Groups"]) {
      assert.equal(parseStatus(dropLine(statusText(""), key + ":")), undefined, key);
    }
  });
  // Negative: a status the kernel did not write must not read as a process with no groups or empty sets.
  test("a duplicated or malformed line is undefined", () => {
    const base = statusText("");
    assert.equal(
      parseStatus(base.replace("NoNewPrivs:", "CapAmb:\t0000000000000000\nNoNewPrivs:")),
      undefined,
    );
    assert.equal(parseStatus(base.replace("CapBnd:\t0000000000000100", "CapBnd:\t100")), undefined);
    assert.equal(
      parseStatus(base.replace("CapInh:\t0000000000000080", "CapInh:\t000000000000008G")),
      undefined,
    );
    assert.equal(parseStatus(statusText("1000 abc ")), undefined);
    assert.equal(parseStatus(statusText("-1 ")), undefined);
    assert.equal(parseStatus(statusText("01000 ")), undefined);
    assert.equal(parseStatus(statusText("4294967296 ")), undefined);
    assert.equal(parseStatus(base.replace("Groups:\t", "Groups:\t1000 \nGroups:\t")), undefined);
  });
});

// ---- parseMountinfoSuper: the superblock options (slice 6c) -------------------------------------------------------

test("6c.P18 parseMountinfoSuper gives each mount's last field as superOptions, and parseMountinfo gives none", () => {
  const text =
    "22 1 0:21 / / rw,relatime - ext4 /dev/sda1 rw,errors=remount-ro\n" +
    "29 22 0:23 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw,hidepid=2,gid=100\n";
  const full = parseMountinfoSuper(text);
  assert.ok(full, "parseMountinfoSuper returned undefined");
  assert.deepStrictEqual(
    full.map((m) => [m.point, m.superOptions]),
    [
      ["/", ["rw", "errors=remount-ro"]],
      ["/proc", ["rw", "hidepid=2", "gid=100"]],
    ],
  );
  assert.deepStrictEqual(full[1]?.options, ["rw", "nosuid", "nodev", "noexec", "relatime"]);
  const plain = parseMountinfo(text);
  assert.ok(plain, "parseMountinfo returned undefined");
  assert.ok(
    plain.every((m) => !("superOptions" in m)),
    "parseMountinfo's result has no superOptions",
  );
  assert.equal(parseMountinfoSuper("22 1 0:21 / / rw - ext4 /dev/sda1\n"), undefined);
});
