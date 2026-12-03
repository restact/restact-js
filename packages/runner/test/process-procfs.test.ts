// Tests for the process executor's /proc and cgroup parsers (ADR 0024 slice 6a, design note task 6a.1). The numbers in the
// test names are the note's (6a.P01 to 6a.P16); P17 and P18 add the shared hostile-text and prototype checks. Pure,
// except P16, which reads this test process's own /proc and is skipped off Linux. No process is spawned.
//
// The text under fixtures/procfs/ was recorded by scripts/capture-procfs.ts on the images slice 8 names. The expected
// values in each expected.json were worked out by hand from that text. The parsers are pure (no node: import); slice
// 5's 5.08 scan covers src/process/*.ts once it merges (PR #407), so this file adds no scan of its own.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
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
    const label = `mutation ${i} of ${item.name}: ${JSON.stringify(t.slice(0, 120))}`;
    const result = run(label, () => parse(t));
    if (result === undefined) {
      refused++;
      continue;
    }
    defined++;
    for (const n of numbersIn(result)) {
      // Each number is text of the input: decimal, a 16-digit hex capability set, or MemAvailable in kB.
      const seen =
        t.includes(String(n)) ||
        (typeof n === "bigint" && t.includes(n.toString(16).padStart(16, "0"))) ||
        (item.role === "meminfo" && typeof n === "number" && t.includes(String(n / 1024)));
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
  // scripts/capture-procfs.ts runs its scrub at the top level of a CLI, so a unit test of the scrub itself needs the
  // function exported; this test checks its effect on the fixtures that were produced with it.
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
  long?: string; // a line over 4 KiB
  longOk?: string; // a line of 3000 characters, which is still accepted
};
const junkLine = (prefix: string, n: number) => `${prefix + "x".repeat(n)}\n`;
const samples: Sample[] = [
  {
    name: "parseStatus",
    parse: parseStatus,
    good: rec(same, "self-status"),
    nul: `${rec(same, "self-status")}Junk:\t\0x\n`,
    long: rec(same, "self-status") + junkLine("Junk:\t", 5000),
    longOk: rec(same, "self-status") + junkLine("Junk:\t", 3000),
  },
  {
    name: "parseStat",
    parse: parseStat,
    good: rec(same, "self-stat"),
    nul: rec(same, "self-stat").replace("(node)", "(no\0de)"),
    long: rec(same, "self-stat").replace("(node)", `(${"n".repeat(5000)})`),
  },
  {
    name: "parseLimits",
    parse: parseLimits,
    good: rec(same, "self-limits"),
    nul: `${rec(same, "self-limits")}Max junk\0 row\n`,
    long: rec(same, "self-limits") + junkLine("Max junk ", 5000),
  },
  {
    name: "parseMeminfo",
    parse: parseMeminfo,
    good: rec(same, "meminfo"),
    nul: `${rec(same, "meminfo")}Junk:\0 1 kB\n`,
    long: rec(same, "meminfo") + junkLine("Junk: ", 5000),
  },
  {
    name: "parseCgroup",
    parse: parseCgroup,
    good: rec(same, "self-cgroup"),
    nul: "0::/system\0.slice\n",
    long: `0::/${"a".repeat(5000)}\n`,
    longOk: `0::/${"a".repeat(3000)}\n`,
  },
  {
    name: "parseMountinfo",
    parse: parseMountinfo,
    good: rec(same, "self-mountinfo"),
    nul: "36 35 98:0 / /m\0nt rw - ext3 /dev/root rw\n",
    long: `36 35 98:0 / /${"a".repeat(5000)} rw - ext3 /dev/root rw\n`,
    longOk: `36 35 98:0 / /${"a".repeat(3000)} rw - ext3 /dev/root rw\n`,
  },
  {
    name: "parseIdMap",
    parse: parseIdMap,
    good: rec(same, "self-uid_map"),
    nul: "0 0 1\0\n",
    long: `${" ".repeat(5000)}0 0 4294967295\n`,
  },
  { name: "parseCgroupLimit", parse: parseCgroupLimit, good: "512\n", nul: "5\x0012\n" },
  { name: "parseCgroupCount", parse: parseCgroupCount, good: "512\n", nul: "5\x0012\n" },
  {
    name: "parseMemoryStat",
    parse: parseMemoryStat,
    good: rec(same, "cgroup-0-memory.stat"),
    nul: "junk\0 1\ninactive_file 5\n",
  },
  { name: "parseFlag", parse: parseFlag, good: "1\n", nul: "1\0\n" },
];

test("6a.P17 every text parser accepts its recorded sample and refuses the hostile variants of it", async (t) => {
  for (const s of samples) {
    await t.test(s.name, () => {
      assert.ok(s.good.endsWith("\n"), "sample ends with a newline");
      assert.notEqual(
        run(s.name, () => s.parse(s.good)),
        undefined,
        "the sample parses",
      );
      const variants: [string, string][] = [
        ["an empty file", ""],
        ["a file with no final newline", s.good.slice(0, -1)],
        ["CRLF line ends", s.good.replace(/\n/g, "\r\n")],
        ["a NUL byte", s.nul],
      ];
      if (s.long) variants.push(["a line over 4 KiB", s.long]);
      for (const [what, text] of variants) {
        assert.equal(
          run(`${s.name} on ${what}`, () => s.parse(text)),
          undefined,
          `${s.name} accepted ${what}`,
        );
      }
      if (s.longOk) {
        assert.notEqual(
          run(s.name, () => s.parse(s.longOk as string)),
          undefined,
          "a 3000-character line is accepted",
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
    "capEff",
    "capPrm",
    "gid",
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
  ]);
  assert.equal(JSON.stringify(Object.getOwnPropertyNames(Object.prototype).sort()), before);
  assert.equal(({} as Record<string, unknown>).inactiveFile, undefined);
});
