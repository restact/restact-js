// Task 6c.1: the pure core of the uid preset (ADR 0024 sections 7 and 8; design note sections 3 and 4). Nothing here
// starts a process, changes a uid or reads a file but the sample id files beside this test. Every expected argv,
// refusal and number is written out below, never computed by the code under test. Each test name carries a 6c.A number.
//
// Choices where the note leaves a shape open:
//  1. slotArgv, helperArgv and setprivProbeArgv return setpriv's options only, from "/usr/bin/setpriv" through the last
//     capability option: the caller appends the command, with no "--". The probe is helperArgv plus "--version".
//  2. A uid is a whole number from 1 to 4294967294; any other value throws an Error whose message starts "restact:".
//     No argv ever names uid 0 or the invalid id 4294967295.
//  3. parseIdFile returns { first, count } spans: passwd and group give count 1 per id, subid gives its own count. A
//     passwd line gives its uid and primary gid, and a name that is a canonical decimal id gives that id too. A line's
//     leading whitespace is dropped. Blank lines and lines starting "#" are skipped, an empty file is [], and one bad
//     line makes the whole file undefined.
//     A span's last id (first + count - 1) is at most 4294967295, and a count is at least 1.
//  4. parseStatus gains capInh, capBnd, capAmb (bigint) and groups (number[]); each missing line is undefined overall.
//     Groups is the kernel's text: "Groups:\t" then each id followed by one space.
//  5. judgeRange(range, maps, files, host): range is { uidBase, slots } with the ids uidBase to uidBase + slots, the last the
//     spare; uidBase is from 1, slots is from 0 to 1024, and any other value throws. maps is { uid, gid } as parseIdMap
//     gives them (an id is mapped when inside <= id < inside + count). files is { passwd, group, subuid, subgid } spans.
//     host is { uid, gid, groups }: the four uid and the four gid fields of the host's own status, and its Groups line.
//     It returns one uid-range refusal per bad id, in id order, naming the first failing place of: "uid_map", "gid_map", "the host's own uid", "the host's own gid", "one of the host's supplementary groups", "/etc/passwd", "/etc/group", "/etc/subuid", "/etc/subgid". A range
//     with an id past 4294967294 gives one refusal instead, naming the first such id with the place "past 4294967294".
//  6. judgeProcMount takes { point, fsType, superOptions } entries: hidepid is a superblock option, which
//     mountinfo prints after the file system type. Only entries at "/proc" count: every one must be a proc file
//     system, else the option is "no /proc mount", and hidepid is judged on every proc entry there.
//  7. judgeSlotWritable(kind, chain, hostUid): kind is "tmpdir" or "compile-cache"; chain runs from the directory up to
//     "/" as { path, uid, mode } with mode the permission bits alone (0o1777). It names the first entry at fault: an owner
//     that is neither hostUid nor 0 (an overflow owner, 65534, included) or a mode with a group or other write bit.
//     The refusal's values are kind, path, owner (a number) and mode (octal digits, "1777"). A chain that is empty, stops
//     short of "/", starts at a relative path or has a gap (an entry that is not the parent of the one before) throws.
//  8. judgeRangeBusy(entries, ids, helperPid?): entries are { pid, uid, gid } with the four ids each, or { pid,
//     unreadable }; ids lists the range with the spare last. The refusal's ids and pids are comma-joined, pids and ids
//     ascending; an unreadable entry counts as busy and puts "unreadable" in ids. An empty ids list throws.
//  9. judgeIdState(status, want, who): want is { id, caps, ppid } with caps the value of all five capability sets
//     (0n for a slot, HELPER_CAPS for the helper). The checks, in the order tried: uid-real, uid-effective, uid-saved,
//     uid-fs, gid-real, gid-effective, gid-saved, gid-fs, groups, cap-inh, cap-prm, cap-eff, cap-bnd, cap-amb,
//     no-new-privs, ppid. want and got are strings: ids in decimal, groups comma-joined ("none" when empty), a capability
//     set as 16 lowercase hex digits. The first failing check is the refusal.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { IdRange, Status } from "../src/process/procfs.ts";
import type { Refusal } from "../src/process/refusals.ts";
import * as uidModule from "../src/process/uid.ts";
import {
  HELPER_CAPS,
  helperArgv,
  type IdFiles,
  type IdMaps,
  type IdSpan,
  judgeIdState,
  judgeProcMount,
  judgeRange,
  judgeRangeBusy,
  judgeSlotWritable,
  judgeUidHost,
  type ProcMount,
  parseIdFile,
  type ScanEntry,
  SETPRIV,
  setprivProbeArgv,
  slotArgv,
  UID_CAPS,
} from "../src/process/uid.ts";

type Id4 = readonly [number, number, number, number];
type Files = IdFiles;
type Maps = IdMaps;
type R = Refusal | undefined;

// The refusal as plain data: the values object may be frozen, and deepStrictEqual compares prototypes.
const plain = (r: R) => (r === undefined ? undefined : { code: r.code, values: { ...r.values } });
const restactError = (e: unknown): boolean =>
  e instanceof Error && e.message.startsWith("restact:");
const fixture = (name: string): string =>
  readFileSync(new URL("./fixtures/process/ids/" + name, import.meta.url), "utf8");

const status = (over: Partial<Status> = {}): Status => ({
  pid: 4243,
  ppid: 4200,
  threads: 1,
  uid: [2001, 2001, 2001, 2001],
  gid: [2001, 2001, 2001, 2001],
  capInh: 0n,
  capPrm: 0n,
  capEff: 0n,
  capBnd: 0n,
  capAmb: 0n,
  noNewPrivs: 1,
  nspid: [4243],
  groups: [],
  ...over,
});

describe("6c.A01 the argv is section 7's, with no --", () => {
  test("the constants", () => {
    assert.equal(SETPRIV, "/usr/bin/setpriv");
    // KILL (5), SETGID (6), SETUID (7), SETPCAP (8): 0x20 + 0x40 + 0x80 + 0x100.
    assert.equal(UID_CAPS, 0x1e0n);
    assert.equal(HELPER_CAPS, 0x80n);
  });
  test("slotArgv(2001)", () => {
    assert.deepEqual(slotArgv(2001), [
      "/usr/bin/setpriv",
      "--reuid=2001",
      "--regid=2001",
      "--clear-groups",
      "--no-new-privs",
      "--bounding-set=-all",
      "--inh-caps=-all",
    ]);
  });
  test("helperArgv(2003) keeps setuid and nothing else", () => {
    assert.deepEqual(helperArgv(2003), [
      "/usr/bin/setpriv",
      "--reuid=2003",
      "--regid=2003",
      "--clear-groups",
      "--no-new-privs",
      "--bounding-set=-all,+setuid",
      "--inh-caps=-all,+setuid",
      "--ambient-caps=-all,+setuid",
    ]);
  });
  test("setprivProbeArgv(2003) is the helper's options and --version", () => {
    assert.deepEqual(setprivProbeArgv(2003), [...helperArgv(2003), "--version"]);
    assert.equal(setprivProbeArgv(2003).at(-1), "--version");
    assert.deepEqual(setprivProbeArgv(2003), [
      "/usr/bin/setpriv",
      "--reuid=2003",
      "--regid=2003",
      "--clear-groups",
      "--no-new-privs",
      "--bounding-set=-all,+setuid",
      "--inh-caps=-all,+setuid",
      "--ambient-caps=-all,+setuid",
      "--version",
    ]);
  });
  test("no argv holds a bare -- : the command follows the options directly", () => {
    for (const argv of [slotArgv(2001), helperArgv(2003), setprivProbeArgv(2003)]) {
      assert.ok(!argv.includes("--"));
    }
  });
  test("the ends of the id range are accepted", () => {
    assert.equal(slotArgv(1)[1], "--reuid=1");
    assert.equal(slotArgv(4294967294)[2], "--regid=4294967294");
  });
  // Negative: uid 0 would make the host run a slot as root, and 4294967295 is the kernel's invalid id.
  test("a uid that is not a whole number from 1 to 4294967294 throws, for each of the three", () => {
    // Nine values, three functions: a fixed 27 calls.
    const bad = [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      4294967295,
      2 ** 53,
      "2001",
      undefined,
    ];
    for (const f of [slotArgv, helperArgv, setprivProbeArgv]) {
      for (const v of bad) {
        assert.throws(() => f(v as number), restactError, f.name + " " + String(v));
      }
    }
  });
});

describe("6c.A03 judgeUidHost", () => {
  const caps = "CAP_KILL,CAP_SETGID,CAP_SETUID,CAP_SETPCAP";
  const ZERO = "0000000000000000";
  const FOUR = 0x1e0n;
  test("uid 1000 without capabilities names the uid and all four, and never a uid", () => {
    assert.deepStrictEqual(
      plain(judgeUidHost(status({ uid: [1000, 1000, 1000, 1000], capEff: 0n }))),
      {
        code: "uid-capabilities",
        values: { uid: 1000, missing: caps, capEff: ZERO, capAmb: ZERO },
      },
    );
  });
  // A process that is not uid 0 passes only its ambient set to setpriv (capabilities(7)), so both sets must hold the four.
  test("uid 1000 with the four in its effective and ambient sets passes", () => {
    assert.equal(
      judgeUidHost(
        status({
          uid: [1000, 1000, 1000, 1000],
          capEff: FOUR,
          capPrm: FOUR,
          capInh: FOUR,
          capAmb: FOUR,
        }),
      ),
      undefined,
    );
  });
  // Negative: the effective set alone does not reach setpriv from a non-root host, so it must be refused.
  test("uid 1000 with the four effective and an empty ambient set names all four", () => {
    assert.deepStrictEqual(
      plain(judgeUidHost(status({ uid: [1000, 1000, 1000, 1000], capEff: FOUR, capAmb: 0n }))),
      {
        code: "uid-capabilities",
        values: { uid: 1000, missing: caps, capEff: "00000000000001e0", capAmb: ZERO },
      },
    );
  });
  test("uid 1000 with the four effective and three ambient names the one ambient lacks", () => {
    assert.deepStrictEqual(
      plain(judgeUidHost(status({ uid: [1000, 1000, 1000, 1000], capEff: FOUR, capAmb: 0x1a0n }))),
      {
        code: "uid-capabilities",
        values: {
          uid: 1000,
          missing: "CAP_SETGID",
          capEff: "00000000000001e0",
          capAmb: "00000000000001a0",
        },
      },
    );
  });
  test("uid 1000 with one capability missing from both sets names it once", () => {
    assert.deepStrictEqual(
      plain(
        judgeUidHost(status({ uid: [1000, 1000, 1000, 1000], capEff: 0x1a0n, capAmb: 0x1a0n })),
      ),
      {
        code: "uid-capabilities",
        values: {
          uid: 1000,
          missing: "CAP_SETGID",
          capEff: "00000000000001a0",
          capAmb: "00000000000001a0",
        },
      },
    );
  });
  test("a capability missing from the effective set and another from the ambient one are both named, in order", () => {
    assert.deepStrictEqual(
      plain(
        judgeUidHost(status({ uid: [1000, 1000, 1000, 1000], capEff: 0x1c0n, capAmb: 0x160n })),
      ),
      {
        code: "uid-capabilities",
        values: {
          uid: 1000,
          missing: "CAP_KILL,CAP_SETUID",
          capEff: "00000000000001c0",
          capAmb: "0000000000000160",
        },
      },
    );
  });
  // Negative: the four in the permitted and inheritable sets are not in effect or ambient; both of those count.
  test("the four in every set but the effective and ambient ones refuse", () => {
    assert.deepStrictEqual(
      plain(
        judgeUidHost(
          status({
            uid: [1000, 1000, 1000, 1000],
            capEff: 0n,
            capPrm: FOUR,
            capInh: FOUR,
            capAmb: 0n,
          }),
        ),
      ),
      {
        code: "uid-capabilities",
        values: { uid: 1000, missing: caps, capEff: ZERO, capAmb: ZERO },
      },
    );
  });
  // Negative: an ambient set without the effective set is no host either.
  test("the four ambient and none effective refuse for all four", () => {
    assert.deepStrictEqual(
      plain(judgeUidHost(status({ uid: [1000, 1000, 1000, 1000], capEff: 0n, capAmb: FOUR }))),
      {
        code: "uid-capabilities",
        values: { uid: 1000, missing: caps, capEff: ZERO, capAmb: "00000000000001e0" },
      },
    );
  });
  // The effective uid (the second field) is what decides whether the ambient set is required; the other three do not.
  test("the effective uid decides: a host whose effective uid is not 0 is judged by the stricter reading", () => {
    assert.equal(judgeUidHost(status({ uid: [1000, 0, 0, 0], capEff: FOUR })), undefined);
    assert.equal(
      judgeUidHost(status({ uid: [0, 1000, 1000, 1000], capEff: FOUR, capAmb: FOUR })),
      undefined,
    );
    assert.deepStrictEqual(
      plain(judgeUidHost(status({ uid: [0, 1000, 1000, 1000], capEff: FOUR, capAmb: 0n }))),
      {
        code: "uid-capabilities",
        values: { uid: 1000, missing: caps, capEff: "00000000000001e0", capAmb: ZERO },
      },
    );
    assert.deepStrictEqual(
      plain(judgeUidHost(status({ uid: [0, 1000, 1000, 1000], capEff: 0xe0n, capAmb: 0xe0n }))),
      {
        code: "uid-capabilities",
        values: {
          uid: 1000,
          missing: "CAP_SETPCAP",
          capEff: "00000000000000e0",
          capAmb: "00000000000000e0",
        },
      },
    );
  });
  // A uid 0 host is judged on its effective set alone: its ambient set is empty and setpriv inherits what root holds.
  test("uid 0 without CAP_SETPCAP names it, with the ambient set read as it is", () => {
    assert.deepStrictEqual(plain(judgeUidHost(status({ uid: [0, 0, 0, 0], capEff: 0xe0n }))), {
      code: "uid-capabilities",
      values: { uid: 0, missing: "CAP_SETPCAP", capEff: "00000000000000e0", capAmb: ZERO },
    });
  });
  test("uid 0 without CAP_KILL names it alone", () => {
    assert.deepStrictEqual(plain(judgeUidHost(status({ uid: [0, 0, 0, 0], capEff: 0x1c0n }))), {
      code: "uid-capabilities",
      values: { uid: 0, missing: "CAP_KILL", capEff: "00000000000001c0", capAmb: ZERO },
    });
  });
  test("uid 0 with exactly the four, with Docker's default set, and with all, passes with an empty ambient set", () => {
    for (const capEff of [FOUR, 0xa80425fbn, 0x1ffffffffffn]) {
      assert.equal(
        judgeUidHost(status({ uid: [0, 0, 0, 0], capEff, capAmb: 0n })),
        undefined,
        String(capEff),
      );
    }
  });
});

describe("6c.A04 parseIdFile over sample Debian and Ubuntu texts", () => {
  const one = (...ids: number[]): IdSpan[] => ids.map((first) => ({ first, count: 1 }));
  test("Debian 12 passwd, group and subuid", () => {
    assert.deepStrictEqual(
      parseIdFile(fixture("debian-12-passwd"), "passwd"),
      one(0, 0, 1, 1, 33, 33, 42, 65534, 65534, 65534, 1000, 1000),
    );
    assert.deepStrictEqual(
      parseIdFile(fixture("debian-12-group"), "group"),
      one(0, 1, 4, 33, 65534, 1000),
    );
    assert.deepStrictEqual(parseIdFile(fixture("debian-12-subuid"), "subid"), [
      { first: 100000, count: 65536 },
      { first: 165536, count: 65536 },
    ]);
  });
  test("an empty subgid file, as Debian ships one, is no span and not a fault", () => {
    assert.deepStrictEqual(parseIdFile(fixture("debian-12-subgid-empty"), "subid"), []);
  });
  test("Ubuntu 24.04 passwd, group and subuid", () => {
    assert.deepStrictEqual(
      parseIdFile(fixture("ubuntu-24.04-passwd"), "passwd"),
      one(0, 0, 998, 998, 105, 65534, 65534, 65534, 1001, 1001),
    );
    assert.deepStrictEqual(
      parseIdFile(fixture("ubuntu-24.04-group"), "group"),
      one(0, 4, 27, 998, 65534, 1001),
    );
    assert.deepStrictEqual(parseIdFile(fixture("ubuntu-24.04-subuid"), "subid"), [
      { first: 100000, count: 65536 },
    ]);
  });
  test("a blank line and a # line are skipped", () => {
    assert.deepStrictEqual(parseIdFile("# subordinate ids\n\nbuilder:200000:10\n", "subid"), [
      { first: 200000, count: 10 },
    ]);
  });
  test("too few fields is malformed, in each kind", () => {
    assert.equal(parseIdFile("daemon:x:1:1:daemon\n", "passwd"), undefined);
    assert.equal(parseIdFile("adm:x:4\n", "group"), undefined);
    assert.equal(parseIdFile("devuser1:100000\n", "subid"), undefined);
  });
  test("an id that is not decimal is malformed", () => {
    // Nine texts, a fixed count.
    for (const id of ["", "one", "+1000", "-1", "0x3e8", "1000.5", " 1000", "1e3", "١٠٠٠"]) {
      assert.equal(
        parseIdFile("daemon:x:" + id + ":1:daemon:/usr/sbin:/usr/sbin/nologin\n", "passwd"),
        undefined,
        "passwd " + JSON.stringify(id),
      );
      assert.equal(
        parseIdFile("adm:x:" + id + ":\n", "group"),
        undefined,
        "group " + JSON.stringify(id),
      );
      assert.equal(
        parseIdFile("devuser1:" + id + ":65536\n", "subid"),
        undefined,
        "subid first " + JSON.stringify(id),
      );
      assert.equal(
        parseIdFile("devuser1:100000:" + id + "\n", "subid"),
        undefined,
        "subid count " + JSON.stringify(id),
      );
    }
  });
  // A passwd line gives its uid, then its primary gid, so a slot that shares a gid with an account is found.
  test("a passwd line gives its uid and its primary gid", () => {
    assert.deepStrictEqual(
      parseIdFile("svc:x:5000:2001:Service:/srv:/bin/sh\n", "passwd"),
      one(5000, 2001),
    );
  });
  // setpriv looks --reuid and --regid up as account names before numbers, so a decimal name names that id.
  test("an account name that is a canonical decimal id gives that id too", () => {
    assert.deepStrictEqual(parseIdFile("2001:x:0:0::/root:/bin/sh\n", "passwd"), one(0, 0, 2001));
    assert.deepStrictEqual(parseIdFile("2001:x:0:\n", "group"), one(0, 2001));
    // A name with a leading zero or a sign is not the id: getpwnam("2001") does not match "02001" or "+2001".
    assert.deepStrictEqual(parseIdFile("02001:x:0:0::/root:/bin/sh\n", "passwd"), one(0, 0));
    assert.deepStrictEqual(parseIdFile("+2001:x:0:\n", "group"), one(0));
  });
  // glibc's line reader drops a line's leading whitespace before it parses, so getpwnam("2001") finds " 2001:...".
  test("leading whitespace on a line is dropped, as glibc's reader does", () => {
    assert.deepStrictEqual(parseIdFile(" 2001:x:0:0::/root:/bin/sh\n", "passwd"), one(0, 0, 2001));
    assert.deepStrictEqual(parseIdFile("\t2001:x:0:\n", "group"), one(0, 2001));
    assert.deepStrictEqual(parseIdFile("  # note\n", "passwd"), []);
    for (const ws of ["\v", "\f", "\r"]) {
      assert.deepStrictEqual(
        parseIdFile(ws + "2001:x:0:0::/root:/bin/sh\n", "passwd"),
        one(0, 0, 2001),
        JSON.stringify(ws),
      );
    }
  });
  test("a passwd line with six fields, or a gid that is not decimal, is malformed", () => {
    assert.equal(parseIdFile("daemon:x:1:1:daemon:/usr/sbin\n", "passwd"), undefined);
    assert.equal(parseIdFile("daemon:x:1:one:daemon:/usr/sbin:/bin/sh\n", "passwd"), undefined);
    assert.equal(parseIdFile("daemon:x:1::daemon:/usr/sbin:/bin/sh\n", "passwd"), undefined);
    assert.equal(parseIdFile("daemon:x:1:4294967296:d:/:/bin/sh\n", "passwd"), undefined);
  });
  test("a subid line with four fields is malformed", () => {
    assert.equal(parseIdFile("a:1:2:3\n", "subid"), undefined);
  });
  test("a count of 0 is malformed", () => {
    assert.equal(parseIdFile("devuser1:100000:0\n", "subid"), undefined);
  });
  test("a span past 2^32 - 1 is malformed, and one that ends on it is not", () => {
    assert.deepStrictEqual(parseIdFile("x:4294967290:6\n", "subid"), [
      { first: 4294967290, count: 6 },
    ]);
    assert.equal(parseIdFile("x:4294967290:7\n", "subid"), undefined);
    assert.equal(parseIdFile("x:4294967296:1\n", "subid"), undefined);
    assert.equal(parseIdFile("daemon:x:4294967296:1:d:/:/bin/sh\n", "passwd"), undefined);
  });
  // Negative: a file that is half read must not pass for a shorter list that hides an id.
  test("one bad line among good ones makes the whole file malformed", () => {
    const text = fixture("debian-12-passwd") + "broken:x:abc:1:b:/:/bin/sh\n";
    assert.equal(parseIdFile(text, "passwd"), undefined);
  });
});

describe("6c.A05 judgeRange", () => {
  const range = { uidBase: 2000, slots: 2 }; // 2000, 2001 and the spare 2002
  const FULL: readonly IdRange[] = [{ inside: 0, outside: 0, count: 4294967295 }];
  const NONE: Files = { passwd: [], group: [], subuid: [], subgid: [] };
  const maps: Maps = { uid: FULL, gid: FULL };
  // A root host: its ids are never in a range, which starts at 1.
  const ROOT = { uid: [0, 0, 0, 0], gid: [0, 0, 0, 0], groups: [] as number[] };
  const one = (id: number, place: string) => ({ code: "uid-range", values: { id, place } });
  const run = (r: { uidBase: number; slots: number }, mp: Maps, files: Files, host = ROOT) => {
    return judgeRange(r, mp, files, host).map(plain);
  };
  test("a range that is mapped and named nowhere passes", () => {
    assert.deepStrictEqual(run(range, maps, NONE), []);
  });
  test("an id outside uid_map: one refusal, the id and the place", () => {
    const uid = [{ inside: 0, outside: 0, count: 2002 }]; // 0 to 2001: the spare is outside
    assert.deepStrictEqual(run(range, { uid, gid: FULL }, NONE), [one(2002, "uid_map")]);
  });
  test("an id in a hole of uid_map is found, the spare being mapped", () => {
    const uid = [
      { inside: 0, outside: 0, count: 2001 },
      { inside: 2002, outside: 2002, count: 1000 },
    ];
    assert.deepStrictEqual(run(range, { uid, gid: FULL }, NONE), [one(2001, "uid_map")]);
  });
  test("an id outside gid_map", () => {
    const gid = [
      { inside: 0, outside: 0, count: 2000 },
      { inside: 2001, outside: 2001, count: 100 },
    ];
    assert.deepStrictEqual(run(range, { uid: FULL, gid }, NONE), [one(2000, "gid_map")]);
  });
  test("an id in passwd, in group, and inside a subordinate span: one refusal each", () => {
    assert.deepStrictEqual(run(range, maps, { ...NONE, passwd: [{ first: 2001, count: 1 }] }), [
      one(2001, "/etc/passwd"),
    ]);
    assert.deepStrictEqual(run(range, maps, { ...NONE, group: [{ first: 2000, count: 1 }] }), [
      one(2000, "/etc/group"),
    ]);
    assert.deepStrictEqual(run(range, maps, { ...NONE, subuid: [{ first: 1000, count: 1001 }] }), [
      one(2000, "/etc/subuid"),
    ]);
    assert.deepStrictEqual(run(range, maps, { ...NONE, subgid: [{ first: 1500, count: 501 }] }), [
      one(2000, "/etc/subgid"),
    ]);
  });
  // Negative: an account whose primary gid is in the range gives a slot that gid, with no group of that number in /etc/group.
  test("an id that is the primary gid of a passwd line refuses", () => {
    const passwd = parseIdFile("svc:x:5000:2001:Service:/srv:/bin/sh\n", "passwd");
    assert.ok(passwd, "the text parses");
    assert.deepStrictEqual(run(range, maps, { ...NONE, passwd }), [one(2001, "/etc/passwd")]);
  });
  // Negative: setpriv resolves --reuid=2001 as the account named "2001" before the number, so that account's id is the slot's.
  test("an id that is a decimal account name in passwd or group refuses", () => {
    const passwd = parseIdFile("2001:x:0:0::/root:/bin/sh\n", "passwd");
    const group = parseIdFile("2001:x:0:\n", "group");
    assert.ok(passwd && group, "the texts parse");
    assert.deepStrictEqual(run(range, maps, { ...NONE, passwd }), [one(2001, "/etc/passwd")]);
    assert.deepStrictEqual(run(range, maps, { ...NONE, group }), [one(2001, "/etc/group")]);
  });
  test("the spare is checked like a slot", () => {
    assert.deepStrictEqual(run(range, maps, { ...NONE, passwd: [{ first: 2002, count: 1 }] }), [
      one(2002, "/etc/passwd"),
    ]);
    assert.deepStrictEqual(run(range, maps, { ...NONE, subgid: [{ first: 2002, count: 5000 }] }), [
      one(2002, "/etc/subgid"),
    ]);
  });
  test("a span that ends one id below the range, or starts one above it, does not touch it", () => {
    assert.deepStrictEqual(
      run(range, maps, {
        ...NONE,
        passwd: [
          { first: 1999, count: 1 },
          { first: 2003, count: 1 },
        ],
        subuid: [
          { first: 1000, count: 1000 },
          { first: 2003, count: 10 },
        ],
      }),
      [],
    );
  });
  test("two bad ids give two refusals in id order", () => {
    assert.deepStrictEqual(run(range, maps, { ...NONE, passwd: [{ first: 2000, count: 2 }] }), [
      one(2000, "/etc/passwd"),
      one(2001, "/etc/passwd"),
    ]);
  });
  test("an id that fails two places names the first of them", () => {
    const uid = [{ inside: 0, outside: 0, count: 2002 }];
    assert.deepStrictEqual(
      run(range, { uid, gid: FULL }, { ...NONE, passwd: [{ first: 2002, count: 1 }] }),
      [one(2002, "uid_map")],
    );
  });
  test("a range with an id past 2^32 - 2 refuses once, naming the first id past it", () => {
    const want = [one(4294967295, "past 4294967294")];
    assert.deepStrictEqual(run({ uidBase: 4294967293, slots: 2 }, maps, NONE), want);
    assert.deepStrictEqual(run({ uidBase: 4294967294, slots: 3 }, maps, NONE), want);
  });
  test("a range that ends on 2^32 - 2 passes", () => {
    assert.deepStrictEqual(run({ uidBase: 4294967293, slots: 1 }, maps, NONE), []);
  });
  // Negative: a slot that held an id of the host would signal the host, and the host would signal it; each id is one
  // refusal (a root host cannot hit this, a range starting at 1).
  const mine = (
    uid: number[],
    gid: number[] = [1000, 1000, 1000, 1000],
    groups: number[] = [],
  ) => ({ uid, gid, groups });
  test("an id that is the host's own uid refuses with that place, and the id after it passes", () => {
    const r = { uidBase: 998, slots: 3 }; // 998 to 1001, the spare last
    assert.deepStrictEqual(run(r, maps, NONE, mine([1000, 1000, 1000, 1000], [5, 5, 5, 5])), [
      one(1000, "the host's own uid"),
    ]);
  });
  test("an id that is the host's own gid refuses with that place", () => {
    const r = { uidBase: 1498, slots: 3 };
    assert.deepStrictEqual(
      run(r, maps, NONE, mine([1000, 1000, 1000, 1000], [1500, 1500, 1500, 1500])),
      [one(1500, "the host's own gid")],
    );
  });
  test("any of the four fields counts, so a real uid or a saved gid is the host's own", () => {
    const r = { uidBase: 2000, slots: 2 };
    for (let at = 0; at < 4; at++) {
      const u = [1, 1, 1, 1];
      u[at] = 2001;
      assert.deepStrictEqual(
        run(r, maps, NONE, mine(u, [1, 1, 1, 1])),
        [one(2001, "the host's own uid")],
        "uid field " + String(at),
      );
      const g = [1, 1, 1, 1];
      g[at] = 2002;
      assert.deepStrictEqual(
        run(r, maps, NONE, mine([1, 1, 1, 1], g)),
        [one(2002, "the host's own gid")],
        "gid field " + String(at),
      );
    }
  });
  test("the spare is checked like a slot", () => {
    assert.deepStrictEqual(run(range, maps, NONE, mine([2002, 2002, 2002, 2002])), [
      one(2002, "the host's own uid"),
    ]);
  });
  // Negative: a slot's id is its gid too, so a slot with a supplementary group of the host (a Kubernetes fsGroup, docker
  // --group-add) that no account file names would get that group's access.
  const SUPPLEMENTARY = "one of the host's supplementary groups";
  test("an id among the host's supplementary groups refuses with that place, for a root host and another", () => {
    for (const host of [
      { ...ROOT, groups: [1999, 2001, 2003] },
      mine([1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000], [4, 2001]),
    ]) {
      assert.deepStrictEqual(run(range, maps, NONE, host), [one(2001, SUPPLEMENTARY)]);
    }
  });
  test("every supplementary group in the range refuses, the first slot and the spare included", () => {
    assert.deepStrictEqual(run(range, maps, NONE, { ...ROOT, groups: [2002, 7, 2000] }), [
      one(2000, SUPPLEMENTARY),
      one(2002, SUPPLEMENTARY),
    ]);
  });
  test("a supplementary group is named after the maps and the host's own ids, and before an account file", () => {
    const gid = [
      { inside: 0, outside: 0, count: 2002 },
      { inside: 2003, outside: 2003, count: 10 },
    ]; // every id of the range but the spare
    const host = mine([1, 1, 1, 1], [2000, 2000, 2000, 2000], [2000, 2001, 2002]);
    const files = { ...NONE, group: [{ first: 2000, count: 3 }] };
    assert.deepStrictEqual(run(range, { uid: FULL, gid }, files, host), [
      one(2000, "the host's own gid"),
      one(2001, SUPPLEMENTARY),
      one(2002, "gid_map"),
    ]);
  });
  test("an id that is both the host's uid and its gid names the uid", () => {
    assert.deepStrictEqual(
      run(range, maps, NONE, mine([2000, 2000, 2000, 2000], [2000, 2000, 2000, 2000])),
      [one(2000, "the host's own uid")],
    );
  });
  test("two ids of the host in the range give two refusals in id order, a uid and a gid", () => {
    assert.deepStrictEqual(
      run(range, maps, NONE, mine([2001, 2001, 2001, 2001], [2000, 2000, 2000, 2000])),
      [one(2000, "the host's own gid"), one(2001, "the host's own uid")],
    );
  });
  // The maps are checked first, and the host's ids before the account files.
  test("an unmapped id names its map before the host, and the host before an account file", () => {
    const hole = [
      { inside: 0, outside: 0, count: 2001 },
      { inside: 2002, outside: 2002, count: 1000 },
    ]; // every id of the range but 2001
    const own = mine([2001, 2001, 2001, 2001]);
    assert.deepStrictEqual(run(range, { uid: hole, gid: FULL }, NONE, own), [one(2001, "uid_map")]);
    assert.deepStrictEqual(run(range, { uid: FULL, gid: hole }, NONE, own), [one(2001, "gid_map")]);
    const files = {
      ...NONE,
      passwd: [{ first: 2001, count: 1 }],
      subuid: [{ first: 2000, count: 3 }],
    };
    assert.deepStrictEqual(run(range, maps, files, own), [
      one(2000, "/etc/subuid"),
      one(2001, "the host's own uid"),
      one(2002, "/etc/subuid"),
    ]);
  });
  test("a host whose ids are outside the range leaves the range as it was", () => {
    assert.deepStrictEqual(
      run(range, maps, NONE, mine([1999, 2003, 1000, 0], [1999, 2003, 1000, 0])),
      [],
    );
  });
  test("past 2^32 - 2 still gives its one refusal, whatever the host's ids", () => {
    assert.deepStrictEqual(
      run({ uidBase: 4294967293, slots: 2 }, maps, NONE, mine([4294967293, 0, 0, 0])),
      [one(4294967295, "past 4294967294")],
    );
  });
  // Negative: uid 0 is never a base, and the numbers must be whole and safe.
  test("a uidBase below 1 or not a safe whole number, and slots below 0 or not whole, throw", () => {
    for (const r of [
      { uidBase: 0, slots: 2 },
      { uidBase: -1, slots: 2 },
      { uidBase: 1.5, slots: 2 },
      { uidBase: 2 ** 53, slots: 2 },
      { uidBase: Number.NaN, slots: 2 },
      { uidBase: 2000, slots: -1 },
      { uidBase: 2000, slots: 1.5 },
    ]) {
      assert.throws(() => judgeRange(r, maps, NONE, ROOT), restactError, JSON.stringify(r));
    }
  });
  test("slots up to 1024 are judged and 1025 throws", () => {
    assert.equal(judgeRange({ uidBase: 2000, slots: 1024 }, maps, NONE, ROOT).length, 0);
    assert.throws(() => judgeRange({ uidBase: 2000, slots: 1025 }, maps, NONE, ROOT), restactError);
  });
  test("a uidBase of 1 is the lowest base", () => {
    assert.deepStrictEqual(run({ uidBase: 1, slots: 1 }, maps, NONE), []);
  });
});

describe("6c.A06 judgeProcMount", () => {
  const proc = (...superOptions: string[]): ProcMount => ({
    point: "/proc",
    fsType: "proc",
    superOptions,
  });
  const refusal = (option: string) => ({ code: "uid-proc-hidden", values: { option } });
  test("hidepid=1, 2, noaccess and invisible refuse, naming the option", () => {
    for (const option of ["hidepid=1", "hidepid=2", "hidepid=noaccess", "hidepid=invisible"]) {
      assert.deepStrictEqual(plain(judgeProcMount([proc("rw", option)])), refusal(option), option);
    }
  });
  test("hidepid with a gid= option still refuses", () => {
    assert.deepStrictEqual(
      plain(judgeProcMount([proc("rw", "hidepid=2", "gid=1000")])),
      refusal("hidepid=2"),
    );
  });
  test("hidepid=0, hidepid=off, no hidepid and subset=pid pass", () => {
    for (const opts of [["rw", "hidepid=0"], ["rw", "hidepid=off"], ["rw"], ["rw", "subset=pid"]]) {
      assert.equal(judgeProcMount([proc(...opts)]), undefined, opts.join(","));
    }
  });
  // Negative: with no proc mount at /proc the scan has nothing to read, so it refuses.
  test("no mount at /proc refuses as no /proc mount, and one of another file system type names its type", () => {
    const want = refusal("no /proc mount");
    assert.deepStrictEqual(plain(judgeProcMount([])), want);
    const other: ProcMount = { point: "/mnt/procview", fsType: "proc", superOptions: ["rw"] };
    assert.deepStrictEqual(plain(judgeProcMount([other])), want);
    const tmpfs: ProcMount = { point: "/proc", fsType: "tmpfs", superOptions: ["rw"] };
    assert.deepStrictEqual(plain(judgeProcMount([tmpfs])), refusal("tmpfs at /proc"));
  });
  // Negative: the list's order does not say which mount is on top, so every mount at /proc must be proc.
  test("a mount at /proc of another file system type refuses in either order", () => {
    const tmpfs: ProcMount = { point: "/proc", fsType: "tmpfs", superOptions: ["rw"] };
    assert.deepStrictEqual(plain(judgeProcMount([proc("rw"), tmpfs])), refusal("tmpfs at /proc"));
    assert.deepStrictEqual(plain(judgeProcMount([tmpfs, proc("rw")])), refusal("tmpfs at /proc"));
    // The first entry of another type names the option.
    const overlay: ProcMount = { point: "/proc", fsType: "overlay", superOptions: ["rw"] };
    assert.deepStrictEqual(
      plain(judgeProcMount([proc("rw"), overlay, tmpfs])),
      refusal("overlay at /proc"),
    );
    assert.equal(judgeProcMount([proc("rw")]), undefined);
    assert.equal(judgeProcMount([proc("rw"), proc("rw")]), undefined);
    assert.deepStrictEqual(
      plain(judgeProcMount([proc("rw", "hidepid=2"), proc("rw")])),
      refusal("hidepid=2"),
    );
  });
  test("a mount of another path with hidepid is not /proc", () => {
    const other: ProcMount = {
      point: "/mnt/procview",
      fsType: "proc",
      superOptions: ["rw", "hidepid=2"],
    };
    assert.equal(judgeProcMount([proc("rw"), other]), undefined);
  });
});

describe("6c.A07 judgeSlotWritable", () => {
  const refusal = (kind: string, path: string, owner: number, mode: string) => ({
    code: "uid-tmp-writable",
    values: { kind, path, owner, mode },
  });
  test("/tmp at 1777 refuses, naming the directory, its owner and its mode", () => {
    const chain = [
      { path: "/tmp", uid: 0, mode: 0o1777 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.deepStrictEqual(
      plain(judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/tmp", 0, "1777"),
    );
    assert.deepStrictEqual(
      plain(judgeSlotWritable("compile-cache", chain, 1000)),
      refusal("compile-cache", "/tmp", 0, "1777"),
    );
  });
  test("a 0700 directory in a chain of the host's uid and root, none group- or other-writable, passes", () => {
    const chain = [
      { path: "/var/lib/restact/tmp", uid: 1000, mode: 0o700 },
      { path: "/var/lib/restact", uid: 1000, mode: 0o755 },
      { path: "/var/lib", uid: 0, mode: 0o755 },
      { path: "/var", uid: 0, mode: 0o755 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.equal(judgeSlotWritable("tmpdir", chain, 1000), undefined);
  });
  test("a host that is root passes a chain of root", () => {
    const chain = [
      { path: "/root/.tmp", uid: 0, mode: 0o700 },
      { path: "/root", uid: 0, mode: 0o700 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.equal(judgeSlotWritable("tmpdir", chain, 0), undefined);
  });
  test("an ancestor owned by 2001 refuses", () => {
    const chain = [
      { path: "/srv/work/tmp", uid: 1000, mode: 0o700 },
      { path: "/srv/work", uid: 2001, mode: 0o755 },
      { path: "/srv", uid: 0, mode: 0o755 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.deepStrictEqual(
      plain(judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/srv/work", 2001, "755"),
    );
  });
  // Negative: an owner outside the user namespace's map reads as the overflow uid, which is neither the host nor root.
  test("an ancestor owned by the overflow uid refuses", () => {
    const chain = [
      { path: "/srv/tmp", uid: 1000, mode: 0o700 },
      { path: "/srv", uid: 65534, mode: 0o755 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.deepStrictEqual(
      plain(judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/srv", 65534, "755"),
    );
  });
  test("the host's own uid is not root's: a directory of 1000 under a root host refuses", () => {
    const chain = [{ path: "/home/devuser1/tmp", uid: 1000, mode: 0o700 }];
    assert.deepStrictEqual(
      plain(judgeSlotWritable("tmpdir", chain, 0)),
      refusal("tmpdir", "/home/devuser1/tmp", 1000, "700"),
    );
  });
  test("a group-writable or other-writable mode refuses, on the directory and on an ancestor", () => {
    for (const mode of [0o770, 0o720, 0o702, 0o777, 0o2775]) {
      const own = [{ path: "/d", uid: 1000, mode }];
      assert.deepStrictEqual(
        plain(judgeSlotWritable("tmpdir", own, 1000)),
        refusal("tmpdir", "/d", 1000, mode.toString(8)),
        "own " + mode.toString(8),
      );
      const up = [
        { path: "/d/t", uid: 1000, mode: 0o700 },
        { path: "/d", uid: 1000, mode },
      ];
      assert.deepStrictEqual(
        plain(judgeSlotWritable("tmpdir", up, 1000)),
        refusal("tmpdir", "/d", 1000, mode.toString(8)),
        "up " + mode.toString(8),
      );
    }
  });
  test("a read-only group or other bit passes: 0755 and 0750", () => {
    for (const mode of [0o755, 0o750, 0o705]) {
      const chain = [
        { path: "/d", uid: 1000, mode },
        { path: "/", uid: 0, mode: 0o755 },
      ];
      assert.equal(judgeSlotWritable("tmpdir", chain, 1000), undefined, mode.toString(8));
    }
  });
  // Negative: a chain that is empty, or stops short of "/", has not been checked up to the root, so it throws.
  test("an empty chain, or one that does not end at /, throws", () => {
    assert.throws(() => judgeSlotWritable("tmpdir", [], 1000), restactError);
    const short = [
      { path: "/srv/tmp", uid: 1000, mode: 0o700 },
      { path: "/srv", uid: 0, mode: 0o755 },
    ];
    assert.throws(() => judgeSlotWritable("tmpdir", short, 1000), restactError);
  });
  // Negative: a chain with a gap leaves /srv unchecked, so it throws.
  test("a chain with a gap throws", () => {
    const gap = [
      { path: "/srv/tmp", uid: 1000, mode: 0o700 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.throws(() => judgeSlotWritable("tmpdir", gap, 1000), restactError);
    const sibling = [
      { path: "/srv/tmp", uid: 1000, mode: 0o700 },
      { path: "/var", uid: 0, mode: 0o755 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.throws(() => judgeSlotWritable("tmpdir", sibling, 1000), restactError);
  });
  // Negative: a relative first path has no parent chain to check, so it throws.
  test("a chain that starts at a relative path throws", () => {
    const relative = [
      { path: "a", uid: 1000, mode: 0o700 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.throws(() => judgeSlotWritable("tmpdir", relative, 1000), restactError);
  });
  test("a fault found before the chain ends short is still the refusal", () => {
    const chain = [{ path: "/d", uid: 1000, mode: 0o777 }];
    assert.deepStrictEqual(
      plain(judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/d", 1000, "777"),
    );
  });
  // The mode shows the permission bits, with the setuid, setgid and sticky bits and no file-type bits above them.
  test("a mode with a file-type bit shows its four low octal digits", () => {
    const chain = [
      { path: "/d", uid: 1000, mode: 0o41777 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.deepStrictEqual(
      plain(judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/d", 1000, "1777"),
    );
  });
  test("the entry nearest the directory is the one named", () => {
    const chain = [
      { path: "/tmp/a", uid: 2001, mode: 0o700 },
      { path: "/tmp", uid: 0, mode: 0o1777 },
    ];
    assert.deepStrictEqual(
      plain(judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/tmp/a", 2001, "700"),
    );
  });
});

// 6c.N05: the chain /usr/bin/setpriv, /usr/bin, /usr, / (task 8, issue 558). Read through the namespace, so that a missing
// export fails each test with its name and not the whole file at the import.
type Link = { path: string; uid: number; mode: number };
const judgeChain = (chain: readonly Link[]): R => {
  const f = (uidModule as Record<string, unknown>).judgeSetprivChain;
  assert.equal(typeof f, "function", "src/process/uid.ts exports judgeSetprivChain");
  return (f as (c: readonly Link[]) => R)(chain);
};
const FILE = 0o100000;
const DIR = 0o040000;
const SYMLINK = 0o120000;
// A healthy chain as lstat reports it: type bits and permission bits in mode.
const goodChain = (): Link[] => [
  { path: "/usr/bin/setpriv", uid: 0, mode: FILE | 0o755 },
  { path: "/usr/bin", uid: 0, mode: DIR | 0o755 },
  { path: "/usr", uid: 0, mode: DIR | 0o755 },
  { path: "/", uid: 0, mode: DIR | 0o555 },
];

describe("6c.N05 judgeSetprivChain", () => {
  const writable = (path: string, kind: string, owner: number, mode: string) => ({
    code: "setpriv-writable",
    values: { path, kind, owner, mode },
  });
  test("root's 0755 chain, and / at 0555, pass", () => {
    assert.equal(judgeChain(goodChain()), undefined);
    const closed = goodChain().map((l) => ({ ...l, mode: (l.mode & ~0o7777) | 0o555 }));
    closed[0] = { path: "/usr/bin/setpriv", uid: 0, mode: FILE | 0o555 };
    assert.equal(judgeChain(closed), undefined);
  });
  // Negative: a slot is no group and no capability, so only an owner that is not root, a write bit or a link can let one in.
  test("each link owned by 1000, 2001 or 65534 refuses, naming that link, its kind, owner and mode", () => {
    for (const owner of [1000, 2001, 65534]) {
      for (let at = 0; at < 4; at++) {
        const chain = goodChain();
        const l = chain[at] as Link;
        chain[at] = { ...l, uid: owner };
        assert.deepStrictEqual(
          plain(judgeChain(chain)),
          writable(l.path, at === 0 ? "file" : "directory", owner, (l.mode & 0o7777).toString(8)),
          String(owner) + " at " + l.path,
        );
      }
    }
  });
  test("the host's own uid is no more root than a slot's: a chain of 1000 refuses at its first link", () => {
    const chain = goodChain().map((l) => ({ ...l, uid: 1000 }));
    assert.deepStrictEqual(
      plain(judgeChain(chain)),
      writable("/usr/bin/setpriv", "file", 1000, "755"),
    );
  });
  test("a group or other write bit refuses: 0775, 0757, 1777 and 0722 on a directory, 0775 on the file", () => {
    for (const mode of [0o775, 0o757, 0o1777, 0o722, 0o702]) {
      const chain = goodChain();
      chain[1] = { path: "/usr/bin", uid: 0, mode: DIR | mode };
      assert.deepStrictEqual(
        plain(judgeChain(chain)),
        writable("/usr/bin", "directory", 0, mode.toString(8)),
        mode.toString(8),
      );
    }
    const file = goodChain();
    file[0] = { path: "/usr/bin/setpriv", uid: 0, mode: FILE | 0o775 };
    assert.deepStrictEqual(plain(judgeChain(file)), writable("/usr/bin/setpriv", "file", 0, "775"));
  });
  test("a setgid or setuid bit and a read-only group or other bit pass: 2755, 4755, 0750, 0705", () => {
    for (const mode of [0o2755, 0o4755, 0o750, 0o705]) {
      const chain = goodChain();
      chain[1] = { path: "/usr/bin", uid: 0, mode: DIR | mode };
      assert.equal(judgeChain(chain), undefined, mode.toString(8));
    }
  });
  test("a symbolic link refuses by its type bits, whoever owns it and wherever it points", () => {
    for (let at = 0; at < 4; at++) {
      const chain = goodChain();
      const l = chain[at] as Link;
      chain[at] = { ...l, mode: SYMLINK | 0o777 };
      assert.deepStrictEqual(
        plain(judgeChain(chain)),
        writable(l.path, "link", 0, "777"),
        "a link at " + l.path,
      );
    }
    // The link is judged as a link, not as a root-owned 0777 file: a 0755 link refuses too.
    const quiet = goodChain();
    quiet[2] = { path: "/usr", uid: 0, mode: SYMLINK | 0o755 };
    assert.deepStrictEqual(plain(judgeChain(quiet)), writable("/usr", "link", 0, "755"));
  });
  test("the link nearest the file is the one named", () => {
    const chain = goodChain();
    chain[1] = { path: "/usr/bin", uid: 1000, mode: DIR | 0o755 };
    chain[2] = { path: "/usr", uid: 2001, mode: DIR | 0o777 };
    assert.deepStrictEqual(
      plain(judgeChain(chain)),
      writable("/usr/bin", "directory", 1000, "755"),
    );
  });
  // Negative: a chain that has not been checked up to / leaves a directory unjudged, so it throws and never passes.
  test("a gap, a wrong start, a chain that does not end at / and an empty chain throw", () => {
    const gap = goodChain();
    gap.splice(1, 1);
    assert.throws(() => judgeChain(gap), restactError, "a gap");
    const sibling = goodChain();
    sibling[2] = { path: "/opt", uid: 0, mode: DIR | 0o755 };
    assert.throws(() => judgeChain(sibling), restactError, "a sibling for a parent");
    const relative = goodChain();
    relative[0] = { path: "usr/bin/setpriv", uid: 0, mode: FILE | 0o755 };
    assert.throws(() => judgeChain(relative), restactError, "a relative start");
    assert.throws(() => judgeChain(goodChain().slice(0, 3)), restactError, "no /");
    assert.throws(() => judgeChain([]), restactError, "empty");
  });
  test("a fault found before the chain ends short is still the refusal", () => {
    assert.deepStrictEqual(
      plain(judgeChain([{ path: "/usr/bin/setpriv", uid: 1000, mode: FILE | 0o755 }])),
      writable("/usr/bin/setpriv", "file", 1000, "755"),
    );
  });
});

describe("6c.A08 judgeRangeBusy", () => {
  const IDS = [2001, 2002, 2003]; // two slots and the spare 2003
  const four = (id: number, at: number): Id4 => {
    const a: [number, number, number, number] = [0, 0, 0, 0];
    a[at] = id;
    return a;
  };
  const busy = (ids: string, pids: string) => ({ code: "uid-range-busy", values: { ids, pids } });
  const none: Id4 = [0, 0, 0, 0];
  test("an id of the range in any of the eight fields refuses, naming the pid", () => {
    // Eight fields, a fixed count of eight runs.
    for (let at = 0; at < 4; at++) {
      assert.deepStrictEqual(
        plain(judgeRangeBusy([{ pid: 4711, uid: four(2001, at), gid: none }], IDS)),
        busy("2001", "4711"),
        "uid " + String(at),
      );
      assert.deepStrictEqual(
        plain(judgeRangeBusy([{ pid: 4711, uid: none, gid: four(2002, at) }], IDS)),
        busy("2002", "4711"),
        "gid " + String(at),
      );
    }
  });
  test("processes of other ids, 2000 and 2004 included, pass", () => {
    const entries: ScanEntry[] = [
      { pid: 1, uid: none, gid: none },
      { pid: 4600, uid: [1000, 1000, 1000, 1000], gid: [1000, 1000, 1000, 1000] },
      { pid: 4601, uid: [2000, 2000, 2000, 2000], gid: [2000, 2000, 2000, 2000] },
      { pid: 4602, uid: [2004, 2004, 2004, 2004], gid: [2004, 2004, 2004, 2004] },
    ];
    assert.equal(judgeRangeBusy(entries, IDS), undefined);
  });
  test("the spare held by the helper's pid alone passes", () => {
    const helper: ScanEntry = {
      pid: 4800,
      uid: [2003, 2003, 2003, 2003],
      gid: [2003, 2003, 2003, 2003],
    };
    assert.equal(judgeRangeBusy([helper], IDS, 4800), undefined);
  });
  test("the spare held by another pid refuses, and so does the helper's own with no helper named", () => {
    const holder: ScanEntry = {
      pid: 4800,
      uid: [2003, 2003, 2003, 2003],
      gid: [2003, 2003, 2003, 2003],
    };
    assert.deepStrictEqual(plain(judgeRangeBusy([holder], IDS, 4801)), busy("2003", "4800"));
    assert.deepStrictEqual(plain(judgeRangeBusy([holder], IDS)), busy("2003", "4800"));
  });
  // Negative: the helper's pass covers the spare only, so a slot id on the helper's pid is a process of the range.
  test("the helper's pid holding a slot id in one field refuses", () => {
    const odd: ScanEntry = {
      pid: 4800,
      uid: [2003, 2003, 2001, 2003],
      gid: [2003, 2003, 2003, 2003],
    };
    assert.deepStrictEqual(plain(judgeRangeBusy([odd], IDS, 4800)), busy("2001", "4800"));
  });
  test("several holders are named once each, pids and ids ascending", () => {
    const entries: ScanEntry[] = [
      { pid: 4712, uid: [2003, 2003, 2003, 2003], gid: none },
      { pid: 4711, uid: [2001, 2001, 2001, 2001], gid: none },
      { pid: 4713, uid: [2001, 2001, 2001, 2001], gid: [2001, 2001, 2001, 2001] },
    ];
    assert.deepStrictEqual(
      plain(judgeRangeBusy(entries, IDS)),
      busy("2001,2003", "4711,4712,4713"),
    );
  });
  // Negative: with no ids every entry would pass, which reads as a quiet host.
  test("an empty id list throws", () => {
    assert.throws(() => judgeRangeBusy([{ pid: 4711, uid: none, gid: none }], []), restactError);
    assert.throws(() => judgeRangeBusy([], []), restactError);
  });
  test("an unreadable entry refuses, naming its pid", () => {
    assert.deepStrictEqual(
      plain(judgeRangeBusy([{ pid: 4900, unreadable: "EACCES" }], IDS)),
      busy("unreadable", "4900"),
    );
  });
});

describe("6c.A09 judgeIdState", () => {
  const WANT = { id: 2001, caps: 0n, ppid: 4200 };
  const bad = (check: string, want: string, got: string) => ({
    code: "uid-state",
    values: { process: "canary-2", pid: 4243, check, want, got },
  });
  const run = (s: Status, want = WANT) => {
    return plain(judgeIdState(s, want, "canary-2"));
  };
  test("a slot's status as setpriv leaves it passes", () => {
    assert.equal(run(status()), undefined);
  });
  test("each of the eight id fields, one wrong at a time", () => {
    const names = ["real", "effective", "saved", "fs"];
    // Eight runs: four positions in each of two arrays.
    for (let at = 0; at < 4; at++) {
      const u = [2001, 2001, 2001, 2001] as [number, number, number, number];
      u[at] = 0;
      assert.deepStrictEqual(
        run(status({ uid: u })),
        bad("uid-" + String(names[at]), "2001", "0"),
        "uid " + String(at),
      );
      const g = [2001, 2001, 2001, 2001] as [number, number, number, number];
      g[at] = 65534;
      assert.deepStrictEqual(
        run(status({ gid: g })),
        bad("gid-" + String(names[at]), "2001", "65534"),
        "gid " + String(at),
      );
    }
  });
  test("a group, and several", () => {
    assert.deepStrictEqual(run(status({ groups: [4] })), bad("groups", "none", "4"));
    assert.deepStrictEqual(run(status({ groups: [4, 27] })), bad("groups", "none", "4,27"));
  });
  test("each of the five capability sets, one wrong at a time", () => {
    const sets = [
      ["capInh", "cap-inh"],
      ["capPrm", "cap-prm"],
      ["capEff", "cap-eff"],
      ["capBnd", "cap-bnd"],
      ["capAmb", "cap-amb"],
    ] as const;
    for (const [field, check] of sets) {
      assert.deepStrictEqual(
        run(status({ [field]: 0x80n })),
        bad(check, "0000000000000000", "0000000000000080"),
        check,
      );
    }
  });
  test("NoNewPrivs 0 and a wrong PPid", () => {
    assert.deepStrictEqual(run(status({ noNewPrivs: 0 })), bad("no-new-privs", "1", "0"));
    assert.deepStrictEqual(run(status({ ppid: 1 })), bad("ppid", "4200", "1"));
  });
  test("the helper's sets are HELPER_CAPS in all five, and a set short of it names the check", () => {
    const want = { id: 2003, caps: HELPER_CAPS, ppid: 4200 };
    const ok = status({
      uid: [2003, 2003, 2003, 2003],
      gid: [2003, 2003, 2003, 2003],
      capInh: 0x80n,
      capPrm: 0x80n,
      capEff: 0x80n,
      capBnd: 0x80n,
      capAmb: 0x80n,
    });
    assert.equal(plain(judgeIdState(ok, want, "helper")), undefined);
    assert.deepStrictEqual(plain(judgeIdState({ ...ok, capAmb: 0n }, want, "helper")), {
      code: "uid-state",
      values: {
        process: "helper",
        pid: 4243,
        check: "cap-amb",
        want: "0000000000000080",
        got: "0000000000000000",
      },
    });
    // Negative: the helper must not hold more than setuid, CAP_KILL included.
    assert.deepStrictEqual(plain(judgeIdState({ ...ok, capBnd: 0xa0n }, want, "helper")), {
      code: "uid-state",
      values: {
        process: "helper",
        pid: 4243,
        check: "cap-bnd",
        want: "0000000000000080",
        got: "00000000000000a0",
      },
    });
  });
  test("with two faults the first in the order is named", () => {
    assert.deepStrictEqual(
      run(status({ uid: [0, 2001, 2001, 2001], ppid: 1, noNewPrivs: 0 })),
      bad("uid-real", "2001", "0"),
    );
  });
});

// #673 PR 2. Read through the namespace, so that a missing export fails these tests alone.
type Host = Parameters<typeof judgeRange>[3];
type FreeBase = (
  slots: number,
  maps: IdMaps,
  files: IdFiles,
  host: Host,
  held: ReadonlySet<number>,
) => number | undefined;
const freeBase: FreeBase = (...a) =>
  (uidModule as unknown as { freeBase: FreeBase }).freeBase(...a);

describe("673.A01 freeBase", () => {
  const SLOTS = 9;
  const CANDIDATES = [98304, 98560, 98816, 99072, 99328, 99584, 60928];
  const mapOf = (count: number): IdMaps => {
    const m = [{ inside: 0, outside: 0, count }];
    return { uid: m, gid: m };
  };
  const FULL = mapOf(4294967295);
  const NONE: IdFiles = { passwd: [], group: [], subuid: [], subgid: [] };
  const ROOT: Host = { uid: [0, 0, 0, 0], gid: [0, 0, 0, 0], groups: [] };
  const NOTHING: ReadonlySet<number> = new Set();
  const spans = (...ids: number[]): IdSpan[] => ids.map((first) => ({ first, count: 1 }));
  const free = (
    o: {
      slots?: number;
      maps?: IdMaps;
      files?: Partial<IdFiles>;
      host?: Host;
      held?: number[];
    } = {},
  ) =>
    freeBase(
      o.slots ?? SLOTS,
      o.maps ?? FULL,
      { ...NONE, ...o.files },
      o.host ?? ROOT,
      o.held === undefined ? NOTHING : new Set(o.held),
    );

  test("the first candidate on a full map", () => {
    assert.equal(free(), 98304);
  });

  test("60928 on a map of 65,536 ids", () => {
    assert.equal(free({ maps: mapOf(65536) }), 60928);
  });

  test("a candidate touched anywhere in its range is passed over, and the id past it does not count", () => {
    const at: [string, (id: number) => Parameters<typeof free>[0]][] = [
      ["passwd", (id) => ({ files: { passwd: spans(id) } })],
      ["group", (id) => ({ files: { group: spans(id) } })],
      ["subuid", (id) => ({ files: { subuid: spans(id) } })],
      ["subgid", (id) => ({ files: { subgid: spans(id) } })],
      ["host uid", (id) => ({ host: { ...ROOT, uid: [0, id, 0, 0] } })],
      ["host gid", (id) => ({ host: { ...ROOT, gid: [0, id, 0, 0] } })],
      ["host group", (id) => ({ host: { ...ROOT, groups: [id] } })],
      ["held", (id) => ({ held: [id] })],
    ];
    for (const [name, o] of at) {
      // The first id and the spare.
      assert.equal(free(o(98304)), 98560, name + " first");
      assert.equal(free(o(98304 + SLOTS)), 98560, name + " spare");
      assert.equal(free(o(98304 + SLOTS + 1)), 98304, name + " past");
    }
  });

  test("the candidates in order, 60928 last, and no eighth", () => {
    for (const [i, expected] of CANDIDATES.entries()) {
      assert.equal(free({ held: CANDIDATES.slice(0, i) }), expected);
    }
    // Every other id is free.
    assert.equal(free({ held: CANDIDATES }), undefined);
  });

  test("none free gives undefined", () => {
    assert.equal(free({ maps: mapOf(1000) }), undefined);
    assert.equal(free({ files: { subuid: [{ first: 0, count: 4294967295 }] } }), undefined);
  });

  // 61184 starts systemd's dynamic users, which no account file names, and 100000 the subordinate ids.
  test("1,024 slots fit the first three candidates alone", () => {
    assert.equal(free({ slots: 1024 }), 98304);
    // One held id that leaves the second, and one that leaves the third.
    assert.equal(free({ slots: 1024, held: [98400] }), 98560);
    assert.equal(free({ slots: 1024, held: [98600] }), 98816);
    // All three held: 99072 + 1024 is past 99999 and 60928 + 1024 past 61183.
    assert.equal(free({ slots: 1024, held: [99000] }), undefined);
    assert.equal(
      free({ slots: 1024, files: { subuid: [{ first: 100000, count: 65536 }] } }),
      98304,
    );
  });

  test("60928 serves at most 255 slots", () => {
    assert.equal(free({ slots: 255, maps: mapOf(65536) }), 60928);
    assert.equal(free({ slots: 256, maps: mapOf(65536) }), undefined);
  });

  test("the last id is at most 99999", () => {
    // 99000 is held by the first three candidates' ranges and lies below the fourth.
    assert.equal(free({ slots: 927, held: [99000] }), 99072);
    assert.equal(free({ slots: 928, held: [99000] }), undefined);
    // The same boundary at a later candidate.
    const held = [98600, 99000, 99400];
    assert.equal(free({ slots: 415, held }), 99584);
    assert.equal(free({ slots: 416, held }), undefined);
  });

  test("every result passes judgeRange, over the maps and files listed here", () => {
    const maps = [1000, 61000, 61184, 65536, 98314, 99000, 100000, 100100, 4294967295].map(mapOf);
    const files: Partial<IdFiles>[] = [
      {},
      { passwd: spans(98304) },
      { group: spans(98313, 98561) },
      { subuid: [{ first: 100000, count: 65536 }] },
      { subuid: [{ first: 98304, count: 1536 }] },
      { subgid: [{ first: 60000, count: 40000 }] },
      { passwd: spans(60930), group: spans(99600) },
      { passwd: spans(99000) },
    ];
    let found = 0;
    for (const m of maps) {
      for (const f of files) {
        for (const slots of [2, 9, 255, 256, 300, 1024]) {
          const base = free({ maps: m, files: f, slots });
          if (base === undefined) continue;
          found++;
          assert.ok(CANDIDATES.includes(base), String(base));
          assert.ok(base + slots <= (base === 60928 ? 61183 : 99999), `${base} + ${slots}`);
          assert.deepStrictEqual(
            judgeRange({ uidBase: base, slots }, m, { ...NONE, ...f }, ROOT),
            [],
          );
        }
      }
    }
    assert.ok(found > 100, "the table finds bases: " + String(found));
  });
});
