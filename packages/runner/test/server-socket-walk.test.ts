// The executor server's socket walk (ADR 0042 sections 7 and 10, plan Task 13). Pure: records and a fake filesystem, no
// socket and no disk. Each test name carries an X4a2 number.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ServerRefusal } from "../src/node/external/refusals.ts";
import {
  checkSocketWalk,
  gatherSocketWalk,
  type LstatRecord,
  MAX_LINKS,
  type SocketWalk,
  type WalkFs,
} from "../src/node/external/socket-path.ts";

const ME = 1000;
const ROOT = 0;
const rec = (
  path: string,
  kind: LstatRecord["kind"],
  uid: number,
  mode: number,
  errno?: string,
): LstatRecord => ({ path, kind, uid, gid: uid, mode, ...(errno === undefined ? {} : { errno }) });
const d = (path: string, uid: number, mode: number) => rec(path, "dir", uid, mode);
const l = (path: string, uid: number) => rec(path, "link", uid, 0o777);
const octal = (m: number) => m.toString(8).padStart(4, "0");

const SOCK = "/run/restact/x.sock";
const good = (): LstatRecord[] => [
  d("/", ROOT, 0o755),
  d("/run", ROOT, 0o755),
  d("/run/restact", ME, 0o2750),
];
const missingAt = rec(SOCK, "missing", 0, 0);
function walk(over: Partial<SocketWalk> & { passed?: readonly LstatRecord[] } = {}): SocketWalk {
  const passed = over.passed ?? good();
  const last = passed[passed.length - 1] as LstatRecord;
  return {
    socketPath: SOCK,
    dir: last,
    real: last.path,
    passed,
    tooManyLinks: false,
    at: missingAt,
    ...over,
  };
}
const codes = (rs: readonly ServerRefusal[]) => rs.map((r) => r.code);
const whyOf = (rs: readonly ServerRefusal[], code: string, key = "why") =>
  rs.filter((r) => r.code === code).map((r) => r.values[key]);

describe("X4a2.01 a directory the server may use", () => {
  test("root-owned ancestors, a 2750 directory of the server's uid, no socket yet", () => {
    const v = checkSocketWalk(walk(), ME);
    assert.deepEqual(v.refusals, []);
    assert.equal(v.existing, "none");
  });
});

describe("X4a2.02 an ancestor others can change", () => {
  const cases: [string, LstatRecord, string][] = [
    [
      "sticky and world-writable, as /tmp",
      d("/run", ROOT, 0o1777),
      "is writable by its group or others (mode 1777)",
    ],
    [
      "group-writable with the sticky bit",
      d("/run", ROOT, 0o1770),
      "is writable by its group or others (mode 1770)",
    ],
    ["group-writable", d("/run", ROOT, 0o775), "is writable by its group or others (mode 0775)"],
    [
      "owned by another user",
      d("/run", 1001, 0o755),
      "is owned by uid 1001, neither root nor the server's uid 1000",
    ],
  ];
  for (const [name, bad, why] of cases) {
    test(name, () => {
      const p = [d("/", ROOT, 0o755), bad, d("/run/restact", ME, 0o2750)];
      const v = checkSocketWalk(walk({ passed: p }), ME);
      assert.deepEqual(codes(v.refusals), ["socket-ancestor"]);
      assert.equal(v.refusals[0]?.values.path, "/run");
      assert.equal(v.refusals[0]?.values.why, why);
    });
  }
  test("an ancestor of the server's own uid and mode 0755 passes", () => {
    const p = [d("/", ROOT, 0o755), d("/run", ME, 0o755), d("/run/restact", ME, 0o2750)];
    assert.deepEqual(checkSocketWalk(walk({ passed: p }), ME).refusals, []);
  });
  test("octal modes print as four digits", () => {
    assert.equal(octal(0o775), "0775");
  });
});

describe("X4a2.03 a symbolic link on the way", () => {
  test("owned by another user refuses", () => {
    const p = [d("/", ROOT, 0o755), l("/run", 1001), d("/run/restact", ME, 0o2750)];
    const v = checkSocketWalk(walk({ passed: p }), ME);
    assert.deepEqual(codes(v.refusals), ["socket-ancestor"]);
    assert.equal(v.refusals[0]?.values.why, "is a symbolic link owned by uid 1001");
  });
  test("owned by root, whatever its mode, passes", () => {
    const p = [d("/", ROOT, 0o755), l("/run", ROOT), d("/run/restact", ME, 0o2750)];
    assert.deepEqual(checkSocketWalk(walk({ passed: p }), ME).refusals, []);
  });
});

describe("X4a2.04 a link's target is walked too", () => {
  test("a second link held in a 0777 directory refuses for that directory", () => {
    const p = [
      d("/", ROOT, 0o755),
      d("/a", ROOT, 0o777),
      l("/a/l", ROOT),
      d("/b", ROOT, 0o755),
      d("/b/c", ME, 0o2750),
    ];
    const v = checkSocketWalk(
      walk({ passed: p, socketPath: "/a/l/x.sock", at: rec("/b/c/x.sock", "missing", 0, 0) }),
      ME,
    );
    assert.deepEqual(codes(v.refusals), ["socket-ancestor"]);
    assert.equal(v.refusals[0]?.values.path, "/a");
  });
  test("a link inside another link's target is walked: gather, then check", async () => {
    // /x/l1 -> /y/l2, and l2 sits in /y (0777) and points at /w, so the socket directory /x/l1/z is /w/z. A walk that stops at the first link misses /y.
    const tree: Record<string, [LstatRecord["kind"], number, number, string?]> = {
      "/": ["dir", 0, 0o755],
      "/x": ["dir", 0, 0o755],
      "/x/l1": ["link", 0, 0o777, "/y/l2"],
      "/y": ["dir", 0, 0o777],
      "/y/l2": ["link", 0, 0o777, "/w"],
      "/w": ["dir", 0, 0o755],
      "/w/z": ["dir", ME, 0o2750],
      "/x/l1/z": ["dir", ME, 0o2750],
    };
    const fs: WalkFs = {
      async lstat(p) {
        const n = tree[p];
        return n === undefined ? rec(p, "missing", 0, 0) : rec(p, n[0], n[1], n[2]);
      },
      async readlink(p) {
        const t = tree[p]?.[3];
        if (t === undefined) throw new Error("not a link " + p);
        return t;
      },
    };
    const w = await gatherSocketWalk("/x/l1/z/s.sock", fs);
    assert.equal(w.real, "/w/z");
    assert.ok(
      w.passed.some((r) => r.path === "/y/l2"),
      "the second link was met",
    );
    const v = checkSocketWalk(w, ME);
    assert.deepEqual(codes(v.refusals), ["socket-ancestor"]);
    assert.equal(v.refusals[0]?.values.path, "/y");
  });
  test("/var/run -> /run with every record root and 0755 passes", () => {
    const p = [
      d("/", ROOT, 0o755),
      d("/var", ROOT, 0o755),
      l("/var/run", ROOT),
      d("/run", ROOT, 0o755),
      d("/run/restact", ME, 0o2750),
    ];
    assert.deepEqual(
      checkSocketWalk(walk({ passed: p, socketPath: "/var/run/restact/x.sock" }), ME).refusals,
      [],
    );
  });
});

describe("X4a2.05 the socket's own directory", () => {
  const dirCases: [string, LstatRecord, string][] = [
    ["does not exist", rec("/run/restact", "missing", 0, 0), "does not exist"],
    ["is a file", rec("/run/restact", "file", ME, 0o600), "is not a directory"],
    [
      "is owned by another user",
      d("/run/restact", 1001, 0o2750),
      "is owned by uid 1001, not the server's uid 1000",
    ],
    [
      "is group-writable",
      d("/run/restact", ME, 0o770),
      "is writable by its group or others (mode 0770)",
    ],
    [
      "is searchable by others",
      d("/run/restact", ME, 0o751),
      "is searchable by others (mode 0751)",
    ],
  ];
  for (const [name, bad, why] of dirCases) {
    test(name, () => {
      const p = [d("/", ROOT, 0o755), d("/run", ROOT, 0o755), bad];
      const v = checkSocketWalk(walk({ passed: p }), ME);
      assert.deepEqual(codes(v.refusals), ["socket-dir"]);
      assert.equal(v.refusals[0]?.values.why, why);
    });
  }
  test("a configured directory that is a link refuses, though its target is fine", () => {
    const p = [
      d("/", ROOT, 0o755),
      d("/run", ROOT, 0o755),
      l("/run/restact", ROOT),
      d("/srv", ROOT, 0o755),
      d("/srv/restact", ME, 0o2750),
    ];
    const v = checkSocketWalk(
      walk({
        passed: p,
        dir: l("/run/restact", ROOT),
        real: "/srv/restact",
        at: rec("/srv/restact/x.sock", "missing", 0, 0),
      }),
      ME,
    );
    assert.deepEqual(codes(v.refusals), ["socket-dir"]);
    assert.equal(v.refusals[0]?.values.why, "is a symbolic link");
  });
});

describe("X4a2.06 what already sits at the socket path", () => {
  const spath = SOCK;
  test("a socket of another user refuses and names its owner", () => {
    const v = checkSocketWalk(walk({ at: rec(spath, "socket", 1001, 0o660) }), ME);
    assert.deepEqual(codes(v.refusals), ["socket-path"]);
    assert.equal(v.refusals[0]?.values.path, spath);
    assert.equal(v.refusals[0]?.values.owner, 1001);
    assert.equal(v.refusals[0]?.values.uid, ME);
  });
  // Neither the plan nor refusals.ts spells the kind words; these pin the spellings socket-path.ts uses.
  const kinds: [LstatRecord["kind"], RegExp][] = [
    ["file", /^regular file$/],
    ["dir", /^directory$/],
    ["link", /^symbolic link$/],
  ];
  for (const [kind, spelled] of kinds) {
    test("a " + kind + " refuses and names its kind", () => {
      const v = checkSocketWalk(walk({ at: rec(spath, kind, ME, 0o600) }), ME);
      assert.deepEqual(codes(v.refusals), ["socket-path"]);
      assert.equal(v.refusals[0]?.values.path, spath);
      assert.match(String(v.refusals[0]?.values.kind), spelled);
      assert.equal(Object.hasOwn(v.refusals[0]?.values ?? {}, "owner"), false);
    });
  }
  test("a socket of the server's uid is its own", () => {
    const v = checkSocketWalk(walk({ at: rec(spath, "socket", ME, 0o660) }), ME);
    assert.deepEqual(v.refusals, []);
    assert.equal(v.existing, "own-socket");
  });
});

describe("X4a2.07 a walk that did not finish", () => {
  test("too many links refuses socket-ancestor", () => {
    const v = checkSocketWalk(walk({ tooManyLinks: true }), ME);
    assert.ok(codes(v.refusals).includes("socket-ancestor"));
    assert.ok(
      whyOf(v.refusals, "socket-ancestor").includes("takes more than 40 symbolic links to resolve"),
    );
    assert.equal(MAX_LINKS, 40);
  });
  test("a link cycle gathered then checked reports socket-ancestor alone, not socket-dir", async () => {
    const tree: Record<string, string | undefined> = { "/p/one": "two", "/p/two": "one" };
    const fs: WalkFs = {
      async lstat(p) {
        if (p === "/" || p === "/p") return d(p, ROOT, 0o755);
        return tree[p] === undefined ? rec(p, "missing", 0, 0) : l(p, ROOT);
      },
      async readlink(p) {
        return tree[p] as string;
      },
    };
    const w = await gatherSocketWalk("/p/one/x.sock", fs);
    assert.equal(w.tooManyLinks, true);
    assert.deepEqual(codes(checkSocketWalk(w, ME).refusals), ["socket-ancestor"]);
  });
  test("an unreadable component refuses and names its errno", () => {
    const p = [d("/", ROOT, 0o755), rec("/run", "error", 0, 0, "EACCES")];
    const v = checkSocketWalk(walk({ passed: p, dir: p[1] as LstatRecord, real: "/run" }), ME);
    assert.ok(whyOf(v.refusals, "socket-ancestor").includes("cannot be read (EACCES)"));
    assert.equal(v.refusals.find((r) => r.code === "socket-ancestor")?.values.path, "/run");
  });
});

describe("X4a2.08 every failure is reported", () => {
  test("a bad ancestor and a bad directory give both refusals", () => {
    const p = [d("/", ROOT, 0o755), d("/run", ROOT, 0o1777), d("/run/restact", ME, 0o751)];
    const v = checkSocketWalk(walk({ passed: p }), ME);
    assert.deepEqual([...codes(v.refusals)].sort(), ["socket-ancestor", "socket-dir"]);
  });
});

describe("X4a2.09 gatherSocketWalk", () => {
  type Node = { kind: LstatRecord["kind"]; uid?: number; mode?: number; target?: string };
  const fakeFs = (tree: Record<string, Node>) => {
    const calls: string[] = [];
    const fs: WalkFs = {
      async lstat(p) {
        calls.push("lstat " + p);
        const n = tree[p];
        if (n === undefined) return rec(p, "missing", 0, 0);
        return rec(p, n.kind, n.uid ?? 0, n.mode ?? 0o755);
      },
      async readlink(p) {
        calls.push("readlink " + p);
        const n = tree[p];
        if (n?.target === undefined) throw new Error("readlink of a non-link " + p);
        return n.target;
      },
    };
    return { fs, calls };
  };
  test("a relative link is followed and every component is recorded in order", async () => {
    const { fs, calls } = fakeFs({
      "/": { kind: "dir" },
      "/a": { kind: "dir" },
      "/a/l": { kind: "link", target: "../b/c" },
      "/b": { kind: "dir" },
      "/b/c": { kind: "dir", uid: ME, mode: 0o2750 },
    });
    const w = await gatherSocketWalk("/a/l/x.sock", fs);
    assert.deepEqual(
      w.passed.map((r) => r.path),
      ["/", "/a", "/a/l", "/b", "/b/c"],
    );
    assert.equal(w.real, "/b/c");
    assert.equal(w.tooManyLinks, false);
    assert.equal(w.at.path, "/b/c/x.sock");
    assert.equal(w.at.kind, "missing");
    assert.equal(w.socketPath, "/a/l/x.sock");
    assert.equal(w.dir.path, "/a/l");
    assert.equal(w.dir.kind, "link");
    assert.ok(calls.length > 0, "the fake was used");
    assert.ok(
      calls.every((c) => /^(lstat|readlink) /.test(c)),
      "reads only",
    );
  });
  test("a cycle of two links stops after 40", async () => {
    const { fs, calls } = fakeFs({
      "/": { kind: "dir" },
      "/p": { kind: "dir" },
      "/p/one": { kind: "link", target: "two" },
      "/p/two": { kind: "link", target: "one" },
    });
    const w = await gatherSocketWalk("/p/one/x.sock", fs);
    assert.equal(w.tooManyLinks, true);
    const reads = calls.filter((c) => c.startsWith("readlink ")).length;
    assert.ok(reads >= MAX_LINKS && reads <= MAX_LINKS + 1, "readlink calls " + reads);
  });
  test("a missing component ends the walk with that record", async () => {
    const { fs } = fakeFs({ "/": { kind: "dir" } });
    const w = await gatherSocketWalk("/nope/deeper/x.sock", fs);
    assert.deepEqual(
      w.passed.map((r) => [r.path, r.kind]),
      [
        ["/", "dir"],
        ["/nope", "missing"],
      ],
    );
    assert.equal(w.passed.length, 2);
  });
});
