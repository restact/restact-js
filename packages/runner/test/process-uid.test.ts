// Task 6c.1: the pure core of the uid preset (ADR 0024 sections 7 and 8; design note sections 3 and 4). Nothing here
// starts a process, changes a uid or reads a file but the recorded id files beside this test. Every expected argv,
// refusal and number is written out below, never computed by the code under test. Each test name carries a 6c.A number.
//
// The module under test, src/process/uid.ts, does not exist yet, so it loads through a variable specifier inside each
// test (a missing module fails each test with ERR_MODULE_NOT_FOUND) and the shapes below stand in for its types.
//
// Choices where the note leaves a shape open:
//  1. slotArgv, helperArgv and setprivProbeArgv return setpriv's options only, from "/usr/bin/setpriv" through the last
//     capability option: the caller appends the command, with no "--". The probe is helperArgv plus "--version".
//  2. A uid is a whole number from 1 to 4294967294; any other value throws an Error whose message starts "restact:".
//     No argv ever names uid 0 or the invalid id 4294967295.
//  3. parseIdFile returns { first, count } spans: passwd and group give count 1, subid gives its own count. Blank lines
//     and lines starting "#" are skipped, an empty file is [], and one bad line makes the whole file undefined.
//     A span's last id (first + count - 1) is at most 4294967295, and a count is at least 1.
//  4. parseStatus gains capInh, capBnd, capAmb (bigint) and groups (number[]); each missing line is undefined overall.
//     Groups is the kernel's text: "Groups:\t" then each id followed by one space.
//  5. judgeRange(range, maps, files): range is { uidBase, slots } with the ids uidBase to uidBase + slots, the last the
//     spare. maps is { uid, gid } as parseIdMap gives them (an id is mapped when inside <= id < inside + count). files is
//     { passwd, group, subuid, subgid } spans. It returns one uid-range refusal per bad id, in id order, naming the
//     first failing place of: "uid_map", "gid_map", "/etc/passwd", "/etc/group", "/etc/subuid", "/etc/subgid". A range
//     with an id past 4294967294 gives one refusal instead, naming the first such id with the place "past 4294967294".
//  6. judgeProcMount takes { point, fsType, superOptions } entries: hidepid is a superblock option, which mountinfo prints
//     after the file system type and which parseMountinfo does not keep today. Only the entry at "/proc" counts.
//  7. judgeSlotWritable(kind, chain, hostUid): kind is "tmpdir" or "compile-cache"; chain runs from the directory up to
//     "/" as { path, uid, mode } with mode the permission bits alone (0o1777). It names the first entry at fault: an owner
//     that is neither hostUid nor 0 (an overflow owner, 65534, included) or a mode with a group or other write bit.
//     The refusal's values are kind, path, owner (a number) and mode (octal digits, "1777").
//  8. judgeRangeBusy(entries, ids, helperPid?): entries are { pid, uid, gid } with the four ids each, or { pid,
//     unreadable }; ids lists the range with the spare last. The refusal's ids and pids are comma-joined, pids and ids
//     ascending; an unreadable entry counts as busy and puts "unreadable" in ids.
//  9. judgeIdState(status, want, who): want is { id, caps, ppid } with caps the value of all five capability sets
//     (0n for a slot, HELPER_CAPS for the helper). The checks, in the order tried: uid-real, uid-effective, uid-saved,
//     uid-fs, gid-real, gid-effective, gid-saved, gid-fs, groups, cap-inh, cap-prm, cap-eff, cap-bnd, cap-amb,
//     no-new-privs, ppid. want and got are strings: ids in decimal, groups comma-joined ("none" when empty), a capability
//     set as 16 lowercase hex digits. The first failing check is the refusal.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { IdRange, Status } from "../src/process/procfs.ts";

type IdSpan = { first: number; count: number };
type Id4 = readonly [number, number, number, number];
type StatusT = Status & {
  capInh: bigint;
  capBnd: bigint;
  capAmb: bigint;
  groups: readonly number[];
};
type R = { code: string; values: Readonly<Record<string, unknown>> } | undefined;
type Files = {
  passwd: readonly IdSpan[];
  group: readonly IdSpan[];
  subuid: readonly IdSpan[];
  subgid: readonly IdSpan[];
};
type Maps = { uid: readonly IdRange[]; gid: readonly IdRange[] };
type ProcMount = { point: string; fsType: string; superOptions: readonly string[] };
type Link = { path: string; uid: number; mode: number };
type ScanEntry = { pid: number; uid: Id4; gid: Id4 } | { pid: number; unreadable: string };
type UidModule = {
  SETPRIV: string;
  UID_CAPS: bigint;
  HELPER_CAPS: bigint;
  slotArgv(uid: number): readonly string[];
  helperArgv(spare: number): readonly string[];
  setprivProbeArgv(spare: number): readonly string[];
  parseIdFile(text: string, kind: "passwd" | "group" | "subid"): IdSpan[] | undefined;
  judgeUidHost(status: StatusT): R;
  judgeRange(range: { uidBase: number; slots: number }, maps: Maps, files: Files): readonly R[];
  judgeProcMount(mounts: readonly ProcMount[]): R;
  judgeSlotWritable(kind: "tmpdir" | "compile-cache", chain: readonly Link[], hostUid: number): R;
  judgeRangeBusy(entries: readonly ScanEntry[], ids: readonly number[], helperPid?: number): R;
  judgeIdState(status: StatusT, want: { id: number; caps: bigint; ppid: number }, who: string): R;
};

const UID_MODULE = "../src/process/uid.ts";
const load = async (): Promise<UidModule> => (await import(UID_MODULE)) as UidModule;
// The refusal as plain data: the values object may be frozen, and deepStrictEqual compares prototypes.
const plain = (r: R) => (r === undefined ? undefined : { code: r.code, values: { ...r.values } });
const restactError = (e: unknown): boolean =>
  e instanceof Error && e.message.startsWith("restact:");
const fixture = (name: string): string =>
  readFileSync(new URL("./fixtures/process/ids/" + name, import.meta.url), "utf8");

const status = (over: Partial<StatusT> = {}): StatusT => ({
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
  test("the constants", async () => {
    const m = await load();
    assert.equal(m.SETPRIV, "/usr/bin/setpriv");
    // KILL (5), SETGID (6), SETUID (7), SETPCAP (8): 0x20 + 0x40 + 0x80 + 0x100.
    assert.equal(m.UID_CAPS, 0x1e0n);
    assert.equal(m.HELPER_CAPS, 0x80n);
  });
  test("slotArgv(2001)", async () => {
    const m = await load();
    assert.deepEqual(m.slotArgv(2001), [
      "/usr/bin/setpriv",
      "--reuid=2001",
      "--regid=2001",
      "--clear-groups",
      "--no-new-privs",
      "--bounding-set=-all",
      "--inh-caps=-all",
    ]);
  });
  test("helperArgv(2003) keeps setuid and nothing else", async () => {
    const m = await load();
    assert.deepEqual(m.helperArgv(2003), [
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
  test("setprivProbeArgv(2003) is the helper's options and --version", async () => {
    const m = await load();
    assert.deepEqual(m.setprivProbeArgv(2003), [...m.helperArgv(2003), "--version"]);
    assert.equal(m.setprivProbeArgv(2003).at(-1), "--version");
    assert.deepEqual(m.setprivProbeArgv(2003), [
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
  test("no argv holds a bare -- : the command follows the options directly", async () => {
    const m = await load();
    for (const argv of [m.slotArgv(2001), m.helperArgv(2003), m.setprivProbeArgv(2003)]) {
      assert.ok(!argv.includes("--"));
    }
  });
  test("the ends of the id range are accepted", async () => {
    const m = await load();
    assert.equal(m.slotArgv(1)[1], "--reuid=1");
    assert.equal(m.slotArgv(4294967294)[2], "--regid=4294967294");
  });
  // Negative: uid 0 would make the host run a slot as root, and 4294967295 is the kernel's invalid id.
  test("a uid that is not a whole number from 1 to 4294967294 throws, for each of the three", async () => {
    const m = await load();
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
    for (const f of [m.slotArgv, m.helperArgv, m.setprivProbeArgv]) {
      for (const v of bad) {
        assert.throws(() => f(v as number), restactError, f.name + " " + String(v));
      }
    }
  });
});

describe("6c.A03 judgeUidHost", () => {
  const caps = "CAP_KILL,CAP_SETGID,CAP_SETUID,CAP_SETPCAP";
  test("uid 1000 without capabilities names the uid and all four", async () => {
    const m = await load();
    assert.deepStrictEqual(
      plain(m.judgeUidHost(status({ uid: [1000, 1000, 1000, 1000], capEff: 0n }))),
      {
        code: "uid-capabilities",
        values: { uid: 1000, missing: caps, capEff: "0000000000000000" },
      },
    );
  });
  test("uid 0 without CAP_SETPCAP names it", async () => {
    const m = await load();
    assert.deepStrictEqual(plain(m.judgeUidHost(status({ uid: [0, 0, 0, 0], capEff: 0xe0n }))), {
      code: "uid-capabilities",
      values: { uid: 0, missing: "CAP_SETPCAP", capEff: "00000000000000e0" },
    });
  });
  test("uid 0 without CAP_KILL names it alone", async () => {
    const m = await load();
    assert.deepStrictEqual(plain(m.judgeUidHost(status({ uid: [0, 0, 0, 0], capEff: 0x1c0n }))), {
      code: "uid-capabilities",
      values: { uid: 0, missing: "CAP_KILL", capEff: "00000000000001c0" },
    });
  });
  test("uid 0 with exactly the four, with Docker's default set, and with all, passes", async () => {
    const m = await load();
    for (const capEff of [0x1e0n, 0xa80425fbn, 0x1ffffffffffn]) {
      assert.equal(
        m.judgeUidHost(status({ uid: [0, 0, 0, 0], capEff })),
        undefined,
        String(capEff),
      );
    }
  });
});

describe("6c.A04 parseIdFile over recorded Debian and Ubuntu texts", () => {
  const one = (...ids: number[]): IdSpan[] => ids.map((first) => ({ first, count: 1 }));
  test("Debian 12 passwd, group and subuid", async () => {
    const m = await load();
    assert.deepStrictEqual(
      m.parseIdFile(fixture("debian-12-passwd"), "passwd"),
      one(0, 1, 33, 42, 65534, 1000),
    );
    assert.deepStrictEqual(
      m.parseIdFile(fixture("debian-12-group"), "group"),
      one(0, 1, 4, 33, 65534, 1000),
    );
    assert.deepStrictEqual(m.parseIdFile(fixture("debian-12-subuid"), "subid"), [
      { first: 100000, count: 65536 },
      { first: 165536, count: 65536 },
    ]);
  });
  test("an empty subgid file, as Debian ships one, is no span and not a fault", async () => {
    const m = await load();
    assert.deepStrictEqual(m.parseIdFile(fixture("debian-12-subgid-empty"), "subid"), []);
  });
  test("Ubuntu 24.04 passwd, group and subuid", async () => {
    const m = await load();
    assert.deepStrictEqual(
      m.parseIdFile(fixture("ubuntu-24.04-passwd"), "passwd"),
      one(0, 998, 105, 65534, 1001),
    );
    assert.deepStrictEqual(
      m.parseIdFile(fixture("ubuntu-24.04-group"), "group"),
      one(0, 4, 27, 998, 65534, 1001),
    );
    assert.deepStrictEqual(m.parseIdFile(fixture("ubuntu-24.04-subuid"), "subid"), [
      { first: 100000, count: 65536 },
    ]);
  });
  test("a blank line and a # line are skipped", async () => {
    const m = await load();
    assert.deepStrictEqual(m.parseIdFile("# subordinate ids\n\nbuilder:200000:10\n", "subid"), [
      { first: 200000, count: 10 },
    ]);
  });
  test("too few fields is malformed, in each kind", async () => {
    const m = await load();
    assert.equal(m.parseIdFile("daemon:x:1:1:daemon\n", "passwd"), undefined);
    assert.equal(m.parseIdFile("adm:x:4\n", "group"), undefined);
    assert.equal(m.parseIdFile("devuser1:100000\n", "subid"), undefined);
  });
  test("an id that is not decimal is malformed", async () => {
    const m = await load();
    // Nine texts, a fixed count.
    for (const id of ["", "one", "+1000", "-1", "0x3e8", "1000.5", " 1000", "1e3", "١٠٠٠"]) {
      assert.equal(
        m.parseIdFile("daemon:x:" + id + ":1:daemon:/usr/sbin:/usr/sbin/nologin\n", "passwd"),
        undefined,
        "passwd " + JSON.stringify(id),
      );
      assert.equal(
        m.parseIdFile("adm:x:" + id + ":\n", "group"),
        undefined,
        "group " + JSON.stringify(id),
      );
      assert.equal(
        m.parseIdFile("devuser1:" + id + ":65536\n", "subid"),
        undefined,
        "subid first " + JSON.stringify(id),
      );
      assert.equal(
        m.parseIdFile("devuser1:100000:" + id + "\n", "subid"),
        undefined,
        "subid count " + JSON.stringify(id),
      );
    }
  });
  test("a count of 0 is malformed", async () => {
    const m = await load();
    assert.equal(m.parseIdFile("devuser1:100000:0\n", "subid"), undefined);
  });
  test("a span past 2^32 - 1 is malformed, and one that ends on it is not", async () => {
    const m = await load();
    assert.deepStrictEqual(m.parseIdFile("x:4294967290:6\n", "subid"), [
      { first: 4294967290, count: 6 },
    ]);
    assert.equal(m.parseIdFile("x:4294967290:7\n", "subid"), undefined);
    assert.equal(m.parseIdFile("x:4294967296:1\n", "subid"), undefined);
    assert.equal(m.parseIdFile("daemon:x:4294967296:1:d:/:/bin/sh\n", "passwd"), undefined);
  });
  // Negative: a file that is half read must not pass for a shorter list that hides an id.
  test("one bad line among good ones makes the whole file malformed", async () => {
    const m = await load();
    const text = fixture("debian-12-passwd") + "broken:x:abc:1:b:/:/bin/sh\n";
    assert.equal(m.parseIdFile(text, "passwd"), undefined);
  });
});

describe("6c.A05 judgeRange", () => {
  const range = { uidBase: 2000, slots: 2 }; // 2000, 2001 and the spare 2002
  const FULL: readonly IdRange[] = [{ inside: 0, outside: 0, count: 4294967295 }];
  const NONE: Files = { passwd: [], group: [], subuid: [], subgid: [] };
  const maps: Maps = { uid: FULL, gid: FULL };
  const one = (id: number, place: string) => ({ code: "uid-range", values: { id, place } });
  const run = async (r: { uidBase: number; slots: number }, mp: Maps, files: Files) => {
    const m = await load();
    return m.judgeRange(r, mp, files).map(plain);
  };
  test("a range that is mapped and named nowhere passes", async () => {
    assert.deepStrictEqual(await run(range, maps, NONE), []);
  });
  test("an id outside uid_map: one refusal, the id and the place", async () => {
    const uid = [{ inside: 0, outside: 0, count: 2002 }]; // 0 to 2001: the spare is outside
    assert.deepStrictEqual(await run(range, { uid, gid: FULL }, NONE), [one(2002, "uid_map")]);
  });
  test("an id in a hole of uid_map is found, the spare being mapped", async () => {
    const uid = [
      { inside: 0, outside: 0, count: 2001 },
      { inside: 2002, outside: 2002, count: 1000 },
    ];
    assert.deepStrictEqual(await run(range, { uid, gid: FULL }, NONE), [one(2001, "uid_map")]);
  });
  test("an id outside gid_map", async () => {
    const gid = [
      { inside: 0, outside: 0, count: 2000 },
      { inside: 2001, outside: 2001, count: 100 },
    ];
    assert.deepStrictEqual(await run(range, { uid: FULL, gid }, NONE), [one(2000, "gid_map")]);
  });
  test("an id in passwd, in group, and inside a subordinate span: one refusal each", async () => {
    assert.deepStrictEqual(
      await run(range, maps, { ...NONE, passwd: [{ first: 2001, count: 1 }] }),
      [one(2001, "/etc/passwd")],
    );
    assert.deepStrictEqual(
      await run(range, maps, { ...NONE, group: [{ first: 2000, count: 1 }] }),
      [one(2000, "/etc/group")],
    );
    assert.deepStrictEqual(
      await run(range, maps, { ...NONE, subuid: [{ first: 1000, count: 1001 }] }),
      [one(2000, "/etc/subuid")],
    );
    assert.deepStrictEqual(
      await run(range, maps, { ...NONE, subgid: [{ first: 1500, count: 501 }] }),
      [one(2000, "/etc/subgid")],
    );
  });
  test("the spare is checked like a slot", async () => {
    assert.deepStrictEqual(
      await run(range, maps, { ...NONE, passwd: [{ first: 2002, count: 1 }] }),
      [one(2002, "/etc/passwd")],
    );
    assert.deepStrictEqual(
      await run(range, maps, { ...NONE, subgid: [{ first: 2002, count: 5000 }] }),
      [one(2002, "/etc/subgid")],
    );
  });
  test("a span that ends one id below the range, or starts one above it, does not touch it", async () => {
    assert.deepStrictEqual(
      await run(range, maps, {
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
  test("two bad ids give two refusals in id order", async () => {
    assert.deepStrictEqual(
      await run(range, maps, { ...NONE, passwd: [{ first: 2000, count: 2 }] }),
      [one(2000, "/etc/passwd"), one(2001, "/etc/passwd")],
    );
  });
  test("an id that fails two places names the first of them", async () => {
    const uid = [{ inside: 0, outside: 0, count: 2002 }];
    assert.deepStrictEqual(
      await run(range, { uid, gid: FULL }, { ...NONE, passwd: [{ first: 2002, count: 1 }] }),
      [one(2002, "uid_map")],
    );
  });
  test("a range with an id past 2^32 - 2 refuses once, naming the first id past it", async () => {
    const want = [one(4294967295, "past 4294967294")];
    assert.deepStrictEqual(await run({ uidBase: 4294967293, slots: 2 }, maps, NONE), want);
    assert.deepStrictEqual(await run({ uidBase: 4294967294, slots: 3 }, maps, NONE), want);
  });
  test("a range that ends on 2^32 - 2 passes", async () => {
    assert.deepStrictEqual(await run({ uidBase: 4294967293, slots: 1 }, maps, NONE), []);
  });
});

describe("6c.A06 judgeProcMount", () => {
  const proc = (...superOptions: string[]): ProcMount => ({
    point: "/proc",
    fsType: "proc",
    superOptions,
  });
  const refusal = (option: string) => ({ code: "uid-proc-hidden", values: { option } });
  test("hidepid=1, 2, noaccess and invisible refuse, naming the option", async () => {
    const m = await load();
    for (const option of ["hidepid=1", "hidepid=2", "hidepid=noaccess", "hidepid=invisible"]) {
      assert.deepStrictEqual(
        plain(m.judgeProcMount([proc("rw", option)])),
        refusal(option),
        option,
      );
    }
  });
  test("hidepid with a gid= option still refuses", async () => {
    const m = await load();
    assert.deepStrictEqual(
      plain(m.judgeProcMount([proc("rw", "hidepid=2", "gid=1000")])),
      refusal("hidepid=2"),
    );
  });
  test("hidepid=0, hidepid=off, no hidepid and subset=pid pass", async () => {
    const m = await load();
    for (const opts of [["rw", "hidepid=0"], ["rw", "hidepid=off"], ["rw"], ["rw", "subset=pid"]]) {
      assert.equal(m.judgeProcMount([proc(...opts)]), undefined, opts.join(","));
    }
  });
  test("a mount of another path with hidepid is not /proc", async () => {
    const m = await load();
    const other: ProcMount = {
      point: "/mnt/procview",
      fsType: "proc",
      superOptions: ["rw", "hidepid=2"],
    };
    assert.equal(m.judgeProcMount([proc("rw"), other]), undefined);
  });
});

describe("6c.A07 judgeSlotWritable", () => {
  const refusal = (kind: string, path: string, owner: number, mode: string) => ({
    code: "uid-tmp-writable",
    values: { kind, path, owner, mode },
  });
  test("/tmp at 1777 refuses, naming the directory, its owner and its mode", async () => {
    const m = await load();
    const chain = [
      { path: "/tmp", uid: 0, mode: 0o1777 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.deepStrictEqual(
      plain(m.judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/tmp", 0, "1777"),
    );
    assert.deepStrictEqual(
      plain(m.judgeSlotWritable("compile-cache", chain, 1000)),
      refusal("compile-cache", "/tmp", 0, "1777"),
    );
  });
  test("a 0700 directory in a chain of the host's uid and root, none group- or other-writable, passes", async () => {
    const m = await load();
    const chain = [
      { path: "/var/lib/restact/tmp", uid: 1000, mode: 0o700 },
      { path: "/var/lib/restact", uid: 1000, mode: 0o755 },
      { path: "/var/lib", uid: 0, mode: 0o755 },
      { path: "/var", uid: 0, mode: 0o755 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.equal(m.judgeSlotWritable("tmpdir", chain, 1000), undefined);
  });
  test("a host that is root passes a chain of root", async () => {
    const m = await load();
    const chain = [
      { path: "/root/.tmp", uid: 0, mode: 0o700 },
      { path: "/root", uid: 0, mode: 0o700 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.equal(m.judgeSlotWritable("tmpdir", chain, 0), undefined);
  });
  test("an ancestor owned by 2001 refuses", async () => {
    const m = await load();
    const chain = [
      { path: "/srv/work/tmp", uid: 1000, mode: 0o700 },
      { path: "/srv/work", uid: 2001, mode: 0o755 },
      { path: "/srv", uid: 0, mode: 0o755 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.deepStrictEqual(
      plain(m.judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/srv/work", 2001, "755"),
    );
  });
  // Negative: an owner outside the user namespace's map reads as the overflow uid, which is neither the host nor root.
  test("an ancestor owned by the overflow uid refuses", async () => {
    const m = await load();
    const chain = [
      { path: "/srv/tmp", uid: 1000, mode: 0o700 },
      { path: "/srv", uid: 65534, mode: 0o755 },
      { path: "/", uid: 0, mode: 0o755 },
    ];
    assert.deepStrictEqual(
      plain(m.judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/srv", 65534, "755"),
    );
  });
  test("the host's own uid is not root's: a directory of 1000 under a root host refuses", async () => {
    const m = await load();
    const chain = [{ path: "/home/devuser1/tmp", uid: 1000, mode: 0o700 }];
    assert.deepStrictEqual(
      plain(m.judgeSlotWritable("tmpdir", chain, 0)),
      refusal("tmpdir", "/home/devuser1/tmp", 1000, "700"),
    );
  });
  test("a group-writable or other-writable mode refuses, on the directory and on an ancestor", async () => {
    const m = await load();
    for (const mode of [0o770, 0o720, 0o702, 0o777, 0o2775]) {
      const own = [{ path: "/d", uid: 1000, mode }];
      assert.deepStrictEqual(
        plain(m.judgeSlotWritable("tmpdir", own, 1000)),
        refusal("tmpdir", "/d", 1000, mode.toString(8)),
        "own " + mode.toString(8),
      );
      const up = [
        { path: "/d/t", uid: 1000, mode: 0o700 },
        { path: "/d", uid: 1000, mode },
      ];
      assert.deepStrictEqual(
        plain(m.judgeSlotWritable("tmpdir", up, 1000)),
        refusal("tmpdir", "/d", 1000, mode.toString(8)),
        "up " + mode.toString(8),
      );
    }
  });
  test("a read-only group or other bit passes: 0755 and 0750", async () => {
    const m = await load();
    for (const mode of [0o755, 0o750, 0o705]) {
      assert.equal(
        m.judgeSlotWritable("tmpdir", [{ path: "/d", uid: 1000, mode }], 1000),
        undefined,
        mode.toString(8),
      );
    }
  });
  test("the entry nearest the directory is the one named", async () => {
    const m = await load();
    const chain = [
      { path: "/tmp/a", uid: 2001, mode: 0o700 },
      { path: "/tmp", uid: 0, mode: 0o1777 },
    ];
    assert.deepStrictEqual(
      plain(m.judgeSlotWritable("tmpdir", chain, 1000)),
      refusal("tmpdir", "/tmp/a", 2001, "700"),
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
  test("an id of the range in any of the eight fields refuses, naming the pid", async () => {
    const m = await load();
    // Eight fields, a fixed count of eight runs.
    for (let at = 0; at < 4; at++) {
      assert.deepStrictEqual(
        plain(m.judgeRangeBusy([{ pid: 4711, uid: four(2001, at), gid: none }], IDS)),
        busy("2001", "4711"),
        "uid " + String(at),
      );
      assert.deepStrictEqual(
        plain(m.judgeRangeBusy([{ pid: 4711, uid: none, gid: four(2002, at) }], IDS)),
        busy("2002", "4711"),
        "gid " + String(at),
      );
    }
  });
  test("processes of other ids, 2000 and 2004 included, pass", async () => {
    const m = await load();
    const entries: ScanEntry[] = [
      { pid: 1, uid: none, gid: none },
      { pid: 4600, uid: [1000, 1000, 1000, 1000], gid: [1000, 1000, 1000, 1000] },
      { pid: 4601, uid: [2000, 2000, 2000, 2000], gid: [2000, 2000, 2000, 2000] },
      { pid: 4602, uid: [2004, 2004, 2004, 2004], gid: [2004, 2004, 2004, 2004] },
    ];
    assert.equal(m.judgeRangeBusy(entries, IDS), undefined);
  });
  test("the spare held by the helper's pid alone passes", async () => {
    const m = await load();
    const helper: ScanEntry = {
      pid: 4800,
      uid: [2003, 2003, 2003, 2003],
      gid: [2003, 2003, 2003, 2003],
    };
    assert.equal(m.judgeRangeBusy([helper], IDS, 4800), undefined);
  });
  test("the spare held by another pid refuses, and so does the helper's own with no helper named", async () => {
    const m = await load();
    const holder: ScanEntry = {
      pid: 4800,
      uid: [2003, 2003, 2003, 2003],
      gid: [2003, 2003, 2003, 2003],
    };
    assert.deepStrictEqual(plain(m.judgeRangeBusy([holder], IDS, 4801)), busy("2003", "4800"));
    assert.deepStrictEqual(plain(m.judgeRangeBusy([holder], IDS)), busy("2003", "4800"));
  });
  // Negative: the helper's pass covers the spare only, so a slot id on the helper's pid is a process of the range.
  test("the helper's pid holding a slot id in one field refuses", async () => {
    const m = await load();
    const odd: ScanEntry = {
      pid: 4800,
      uid: [2003, 2003, 2001, 2003],
      gid: [2003, 2003, 2003, 2003],
    };
    assert.deepStrictEqual(plain(m.judgeRangeBusy([odd], IDS, 4800)), busy("2001", "4800"));
  });
  test("several holders are named once each, pids and ids ascending", async () => {
    const m = await load();
    const entries: ScanEntry[] = [
      { pid: 4712, uid: [2003, 2003, 2003, 2003], gid: none },
      { pid: 4711, uid: [2001, 2001, 2001, 2001], gid: none },
      { pid: 4713, uid: [2001, 2001, 2001, 2001], gid: [2001, 2001, 2001, 2001] },
    ];
    assert.deepStrictEqual(
      plain(m.judgeRangeBusy(entries, IDS)),
      busy("2001,2003", "4711,4712,4713"),
    );
  });
  test("an unreadable entry refuses, naming its pid", async () => {
    const m = await load();
    assert.deepStrictEqual(
      plain(m.judgeRangeBusy([{ pid: 4900, unreadable: "EACCES" }], IDS)),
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
  const run = async (s: StatusT, want = WANT) => {
    const m = await load();
    return plain(m.judgeIdState(s, want, "canary-2"));
  };
  test("a slot's status as setpriv leaves it passes", async () => {
    assert.equal(await run(status()), undefined);
  });
  test("each of the eight id fields, one wrong at a time", async () => {
    const names = ["real", "effective", "saved", "fs"];
    // Eight runs: four positions in each of two arrays.
    for (let at = 0; at < 4; at++) {
      const u = [2001, 2001, 2001, 2001] as [number, number, number, number];
      u[at] = 0;
      assert.deepStrictEqual(
        await run(status({ uid: u })),
        bad("uid-" + String(names[at]), "2001", "0"),
        "uid " + String(at),
      );
      const g = [2001, 2001, 2001, 2001] as [number, number, number, number];
      g[at] = 65534;
      assert.deepStrictEqual(
        await run(status({ gid: g })),
        bad("gid-" + String(names[at]), "2001", "65534"),
        "gid " + String(at),
      );
    }
  });
  test("a group, and several", async () => {
    assert.deepStrictEqual(await run(status({ groups: [4] })), bad("groups", "none", "4"));
    assert.deepStrictEqual(await run(status({ groups: [4, 27] })), bad("groups", "none", "4,27"));
  });
  test("each of the five capability sets, one wrong at a time", async () => {
    const sets = [
      ["capInh", "cap-inh"],
      ["capPrm", "cap-prm"],
      ["capEff", "cap-eff"],
      ["capBnd", "cap-bnd"],
      ["capAmb", "cap-amb"],
    ] as const;
    for (const [field, check] of sets) {
      assert.deepStrictEqual(
        await run(status({ [field]: 0x80n })),
        bad(check, "0000000000000000", "0000000000000080"),
        check,
      );
    }
  });
  test("NoNewPrivs 0 and a wrong PPid", async () => {
    assert.deepStrictEqual(await run(status({ noNewPrivs: 0 })), bad("no-new-privs", "1", "0"));
    assert.deepStrictEqual(await run(status({ ppid: 1 })), bad("ppid", "4200", "1"));
  });
  test("the helper's sets are HELPER_CAPS in all five, and a set short of it names the check", async () => {
    const m = await load();
    const want = { id: 2003, caps: m.HELPER_CAPS, ppid: 4200 };
    const ok = status({
      uid: [2003, 2003, 2003, 2003],
      gid: [2003, 2003, 2003, 2003],
      capInh: 0x80n,
      capPrm: 0x80n,
      capEff: 0x80n,
      capBnd: 0x80n,
      capAmb: 0x80n,
    });
    assert.equal(plain(m.judgeIdState(ok, want, "helper")), undefined);
    assert.deepStrictEqual(plain(m.judgeIdState({ ...ok, capAmb: 0n }, want, "helper")), {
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
    assert.deepStrictEqual(plain(m.judgeIdState({ ...ok, capBnd: 0xa0n }, want, "helper")), {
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
  test("with two faults the first in the order is named", async () => {
    assert.deepStrictEqual(
      await run(status({ uid: [0, 2001, 2001, 2001], ppid: 1, noNewPrivs: 0 })),
      bad("uid-real", "2001", "0"),
    );
  });
});
