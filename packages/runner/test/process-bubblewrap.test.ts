// Task 6b.1: the pure core of the bubblewrap preset (ADR 0024 sections 7 and 8; design note section 4). Nothing here
// starts a process, reads a file or sets a timer. Every expected argv, text and number is written out below, never
// computed by the code under test. Each test name carries a 6b.A number.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
// A namespace import, so an export the newer tests need does not stop the older ones from loading.
import * as bubblewrap from "../src/process/bubblewrap.ts";
import {
  BWRAP,
  type BwrapStatus,
  bwrapArgv,
  classifyPresetStart,
  type HostUserns,
  INSIDE,
  insidePath,
  judgeInit,
  judgeLayout,
  parseStatusStream,
  probeArgv,
  STATUS_FD,
  type SystemLayout,
} from "../src/process/bubblewrap.ts";
import type { ProcEntry } from "../src/process/proof.ts";
import type { Refusal } from "../src/process/refusals.ts";

const restactTypeError = (e: unknown): boolean =>
  e instanceof TypeError && e.message.startsWith("restact:");
const valuesOf = (r: Refusal | string | { pid: number }): Record<string, unknown> =>
  (r as { values: Record<string, unknown> }).values;

// The layout of the development machine: /usr/lib64 is a link to lib, and the three root paths are links.
const HERE: SystemLayout = [
  { path: "/usr/bin", kind: "dir" },
  { path: "/usr/lib", kind: "dir" },
  { path: "/usr/lib64", kind: { link: "lib" } },
  { path: "/bin", kind: { link: "usr/bin" } },
  { path: "/lib", kind: { link: "usr/lib" } },
  { path: "/lib64", kind: { link: "usr/lib" } },
];
// Debian: /usr/lib64 is a directory and /lib64 links to it.
const DEBIAN: SystemLayout = [
  { path: "/usr/bin", kind: "dir" },
  { path: "/usr/lib", kind: "dir" },
  { path: "/usr/lib64", kind: "dir" },
  { path: "/bin", kind: { link: "usr/bin" } },
  { path: "/lib", kind: { link: "usr/lib" } },
  { path: "/lib64", kind: { link: "usr/lib64" } },
];
const NODE = "/usr/local/bin/node";
const ROOT = "/srv/app/node_modules/@restact/runner";

describe("6b.A01 bwrapArgv is section 4's argv", () => {
  test("the constants", () => {
    assert.equal(BWRAP, "/usr/bin/bwrap");
    assert.equal(STATUS_FD, 4);
    assert.deepEqual({ ...INSIDE }, { node: "/opt/restact/node", root: "/opt/restact/runner" });
  });
  test("this machine's layout", () => {
    assert.deepEqual(bwrapArgv({ node: NODE, root: ROOT, layout: HERE }), [
      "/usr/bin/bwrap",
      "--unshare-user",
      "--disable-userns",
      "--unshare-all",
      "--unshare-cgroup",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--json-status-fd",
      "4",
      "--ro-bind",
      "/usr/bin",
      "/usr/bin",
      "--ro-bind",
      "/usr/lib",
      "/usr/lib",
      "--symlink",
      "lib",
      "/usr/lib64",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib",
      "/lib64",
      "--ro-bind",
      "/usr/local/bin/node",
      "/opt/restact/node",
      "--ro-bind",
      "/srv/app/node_modules/@restact/runner",
      "/opt/restact/runner",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--remount-ro",
      "/dev",
      "--remount-ro",
      "/",
      "--chdir",
      "/",
      "--",
    ]);
  });
  test("a Debian layout binds /usr/lib64 and links /lib64 to usr/lib64", () => {
    assert.deepEqual(bwrapArgv({ node: NODE, root: ROOT, layout: DEBIAN }), [
      "/usr/bin/bwrap",
      "--unshare-user",
      "--disable-userns",
      "--unshare-all",
      "--unshare-cgroup",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--json-status-fd",
      "4",
      "--ro-bind",
      "/usr/bin",
      "/usr/bin",
      "--ro-bind",
      "/usr/lib",
      "/usr/lib",
      "--ro-bind",
      "/usr/lib64",
      "/usr/lib64",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
      "--ro-bind",
      "/usr/local/bin/node",
      "/opt/restact/node",
      "--ro-bind",
      "/srv/app/node_modules/@restact/runner",
      "/opt/restact/runner",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--remount-ro",
      "/dev",
      "--remount-ro",
      "/",
      "--chdir",
      "/",
      "--",
    ]);
  });
  test("an absent entry is left out", () => {
    const layout: SystemLayout = [
      { path: "/usr/bin", kind: "dir" },
      { path: "/usr/lib", kind: "dir" },
      { path: "/usr/lib64", kind: "absent" },
      { path: "/bin", kind: { link: "usr/bin" } },
      { path: "/lib", kind: { link: "usr/lib" } },
      { path: "/lib64", kind: "absent" },
    ];
    const argv = bwrapArgv({ node: NODE, root: ROOT, layout });
    assert.deepEqual(argv.slice(11, 27), [
      "--ro-bind",
      "/usr/bin",
      "/usr/bin",
      "--ro-bind",
      "/usr/lib",
      "/usr/lib",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--ro-bind",
      "/usr/local/bin/node",
      "/opt/restact/node",
      "--ro-bind",
    ]);
    assert.ok(!argv.includes("/usr/lib64"));
    assert.ok(!argv.includes("/lib64"));
  });
  test("the /usr entries come before the root links, whatever the order of the layout", () => {
    const shuffled = [HERE[5], HERE[2], HERE[0], HERE[4], HERE[1], HERE[3]] as SystemLayout;
    assert.deepEqual(
      bwrapArgv({ node: NODE, root: ROOT, layout: shuffled }),
      bwrapArgv({ node: NODE, root: ROOT, layout: HERE }),
    );
  });
  // Negative: a relative path would resolve against the host's working directory, not the one the host checked.
  test("a relative node or root path is an internal error", () => {
    for (const [node, root] of [
      ["node", ROOT],
      [NODE, "srv/app/runner"],
      ["", ROOT],
      [NODE, ""],
    ] as const) {
      assert.throws(
        () => bwrapArgv({ node, root, layout: HERE }),
        restactTypeError,
        node + " " + root,
      );
    }
  });
  test("the status descriptor is --json-status-fd 4, and no --info-fd is passed", () => {
    const argv = bwrapArgv({ node: NODE, root: ROOT, layout: HERE });
    const at = argv.indexOf("--json-status-fd");
    assert.ok(at > 0);
    assert.equal(argv[at + 1], "4");
    assert.ok(!argv.includes("--info-fd"));
    assert.equal(argv.at(-1), "--");
  });
});

describe("6b.A02 judgeLayout", () => {
  const withEntries = (...over: SystemLayout[number][]): SystemLayout =>
    HERE.map((e) => over.find((o) => o.path === e.path) ?? e);
  const byPath = (rs: readonly Refusal[]) =>
    rs
      .map((r): Record<string, unknown> => ({ code: r.code, ...valuesOf(r) }))
      .sort((a, b) => String(a.path).localeCompare(String(b.path)));
  test("this machine's and Debian's layouts pass", () => {
    assert.deepEqual(judgeLayout(HERE), []);
    assert.deepEqual(judgeLayout(DEBIAN), []);
  });
  test("a /bin that is a directory, a /lib64 that links to /opt/lib and a /lib that is a file are three refusals", () => {
    const rs = judgeLayout(
      withEntries(
        { path: "/bin", kind: "dir" },
        { path: "/lib64", kind: { link: "/opt/lib" } },
        { path: "/lib", kind: "other" },
      ),
    );
    assert.deepEqual(byPath(rs), [
      { code: "bwrap-layout", path: "/bin", found: "dir" },
      { code: "bwrap-layout", path: "/lib", found: "other" },
      { code: "bwrap-layout", path: "/lib64", found: "link to /opt/lib" },
    ]);
  });
  test("a link target of usr/lib, /usr/lib or ../usr/lib (read from /) passes", () => {
    for (const link of ["usr/lib", "/usr/lib", "../usr/lib"]) {
      assert.deepEqual(judgeLayout(withEntries({ path: "/lib64", kind: { link } })), [], link);
    }
  });
  // Negative: a root link that leaves /usr would give the sandbox a library path the host did not choose.
  test("a target that resolves outside /usr refuses", () => {
    for (const link of ["/opt/lib", "../opt/lib", "usr/../opt/lib", "/usrx/lib", "opt/lib"]) {
      const rs = judgeLayout(withEntries({ path: "/lib64", kind: { link } }));
      assert.equal(rs.length, 1, link);
      assert.equal(rs[0]?.code, "bwrap-layout", link);
      assert.equal(valuesOf(rs[0] as Refusal).path, "/lib64", link);
    }
  });
  test("a target of 4096 bytes passes and one of 4097 refuses", () => {
    const at = (n: number) => "usr/" + "a".repeat(n - 4);
    assert.deepEqual(judgeLayout(withEntries({ path: "/lib64", kind: { link: at(4096) } })), []);
    const rs = judgeLayout(withEntries({ path: "/lib64", kind: { link: at(4097) } }));
    assert.deepEqual(
      rs.map((r) => r.code),
      ["bwrap-layout"],
    );
  });
  // The 4096-byte bound counts UTF-8 bytes: "é" is two, so 2046 of them after "usr/" fill it exactly.
  test("the byte bound is on UTF-8 bytes, not characters", () => {
    const at = (n: number) => "usr/" + "é".repeat(n);
    assert.deepEqual(judgeLayout(withEntries({ path: "/lib64", kind: { link: at(2046) } })), []);
    const rs = judgeLayout(withEntries({ path: "/lib64", kind: { link: at(2047) } }));
    assert.deepEqual(
      rs.map((r) => r.code),
      ["bwrap-layout"],
    );
  });
  test("a target with a control character refuses, on a root link and on a /usr link", () => {
    // Every C0 control character and DEL reaches argv or a line of text; each is refused, a high character is not.
    const bad = [
      "usr/li\nb",
      "usr/lib\n",
      "usr/li\0b",
      "usr/li\tb",
      "usr/li\rb",
      "usr/li\x01b",
      "usr/li\x7fb",
    ];
    for (const path of ["/lib64", "/usr/lib64"]) {
      for (const link of bad) {
        const rs = judgeLayout(withEntries({ path, kind: { link } }));
        assert.equal(rs.length, 1, path + " " + JSON.stringify(link));
        assert.equal(rs[0]?.code, "bwrap-layout");
        assert.equal(valuesOf(rs[0] as Refusal).path, path);
      }
    }
    assert.deepEqual(judgeLayout(withEntries({ path: "/lib64", kind: { link: "usr/lié" } })), []);
  });
  // Negative: found names the fault and never the target, which is text from the host's disk.
  test("found holds the fault text and not the link target", () => {
    const over = judgeLayout(
      withEntries({ path: "/lib64", kind: { link: "usr/" + "a".repeat(4097) } }),
    );
    assert.deepEqual(
      over.map((r) => valuesOf(r)),
      [{ path: "/lib64", found: "link target over 4096 bytes" }],
    );
    const ctl = judgeLayout(withEntries({ path: "/lib64", kind: { link: "usr/li\nb" } }));
    assert.deepEqual(
      ctl.map((r) => valuesOf(r)),
      [{ path: "/lib64", found: "link target with a control character" }],
    );
  });
  test("a /usr path that is a file is one refusal; a directory, a link anywhere or an absent entry passes", () => {
    const rs = judgeLayout(withEntries({ path: "/usr/lib", kind: "other" }));
    assert.deepEqual(
      rs.map((r) => ({ code: r.code, ...valuesOf(r) })),
      [{ code: "bwrap-layout", path: "/usr/lib", found: "other" }],
    );
    assert.deepEqual(
      judgeLayout(withEntries({ path: "/usr/lib64", kind: { link: "/opt/lib" } })),
      [],
    );
    assert.deepEqual(judgeLayout(withEntries({ path: "/usr/lib64", kind: "absent" })), []);
  });
  test("an absent root link passes: it is left out of the argv", () => {
    assert.deepEqual(judgeLayout(withEntries({ path: "/lib64", kind: "absent" })), []);
  });
});

describe("6b.A03 probeArgv", () => {
  test("the prefix up to its --, then --version", () => {
    assert.deepEqual(probeArgv(bwrapArgv({ node: NODE, root: ROOT, layout: HERE })), [
      "/usr/bin/bwrap",
      "--unshare-user",
      "--disable-userns",
      "--unshare-all",
      "--unshare-cgroup",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--json-status-fd",
      "4",
      "--ro-bind",
      "/usr/bin",
      "/usr/bin",
      "--ro-bind",
      "/usr/lib",
      "/usr/lib",
      "--symlink",
      "lib",
      "/usr/lib64",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib",
      "/lib64",
      "--ro-bind",
      "/usr/local/bin/node",
      "/opt/restact/node",
      "--ro-bind",
      "/srv/app/node_modules/@restact/runner",
      "/opt/restact/runner",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--remount-ro",
      "/dev",
      "--remount-ro",
      "/",
      "--chdir",
      "/",
      "--version",
    ]);
  });
  test("a short prefix", () => {
    assert.deepEqual(probeArgv(["/usr/bin/bwrap", "--unshare-user", "--"]), [
      "/usr/bin/bwrap",
      "--unshare-user",
      "--version",
    ]);
  });
  // Negative: a /usr link target is any text, so a target of exactly "--" must not end the prefix early.
  test("a link target of -- does not cut the prefix", () => {
    const layout = HERE.map((e) =>
      e.path === "/usr/lib64" ? { path: e.path, kind: { link: "--" } } : e,
    );
    const argv = bwrapArgv({ node: NODE, root: ROOT, layout });
    assert.ok(
      argv.indexOf("--") < argv.length - 1,
      "the target is in the argv before the real terminator",
    );
    assert.deepEqual(probeArgv(argv), [...argv.slice(0, -1), "--version"]);
  });
  test("a prefix with no -- is an internal error, not an argv that would run a command", () => {
    assert.throws(() => probeArgv(["/usr/bin/bwrap", "--unshare-user"]), restactTypeError);
    assert.throws(() => probeArgv([]), restactTypeError);
  });
  // Negative: a prefix whose last element is not -- carries a command; cutting at an earlier -- would run it.
  test("a prefix that does not end in -- is an internal error, even with a -- inside it", () => {
    assert.throws(() => probeArgv(["/usr/bin/bwrap", "--", "extra"]), restactTypeError);
    assert.throws(
      () => probeArgv(["/usr/bin/bwrap", "--", "/bin/sh", "--", "x"]),
      restactTypeError,
    );
  });
});

describe("6b.A04 insidePath", () => {
  test("a file under the host root maps to the same path under the inside root", () => {
    assert.equal(
      insidePath("/h/pkg/dist/a.js", "/h/pkg", "/opt/restact/runner"),
      "/opt/restact/runner/dist/a.js",
    );
    assert.equal(
      insidePath("/h/pkg/a.js", "/h/pkg", "/opt/restact/runner"),
      "/opt/restact/runner/a.js",
    );
  });
  // Negative: a path outside the root must never be given an inside name, or the child would be pointed at the host's.
  test("the root itself, a sibling that shares its prefix, a relative path and a path through .. are errors", () => {
    for (const p of [
      "/h/pkg",
      "/h/pkgx/a",
      "pkg/a.js",
      "/h/pkg/../etc/a.js",
      "/h/other/a.js",
      "",
    ]) {
      assert.throws(
        () => insidePath(p, "/h/pkg", "/opt/restact/runner"),
        restactTypeError,
        JSON.stringify(p),
      );
    }
  });
});

describe("6b.A05 parseStatusStream", () => {
  // The first object is written once the namespaces exist: --json-status-fd writes it on one line, as
  // `{ "child-pid": N, "<ns>-namespace": N, ... }`, and --info-fd writes the members on lines of their own. The exit
  // object `{ "exit-code": N }` follows only after an exec; both end in a newline.
  const NS = [
    '"cgroup-namespace": 4026531835',
    '"ipc-namespace": 4026532297',
    '"mnt-namespace": 4026532295',
    '"net-namespace": 4026532299',
    '"pid-namespace": 4026532298',
    '"uts-namespace": 4026532296',
  ];
  const FORMS = {
    "members on lines (--info-fd)":
      '{\n    "child-pid": 4243,\n    ' + NS.join(",\n    ") + "\n}\n",
    "members on one line (--json-status-fd)": '{ "child-pid": 4243, ' + NS.join(", ") + " }\n",
  };
  const EXIT = '{ "exit-code": 0 }\n';
  const fields = (s: BwrapStatus) => {
    assert.equal(s.k, "ok", JSON.stringify(s));
    const { childPid, exitCode } = s as { childPid?: number; exitCode?: number };
    return { childPid, exitCode };
  };
  for (const [name, first] of Object.entries(FORMS)) {
    test(`both objects in one chunk (${name})`, () => {
      assert.deepEqual(fields(parseStatusStream(first + EXIT)), { childPid: 4243, exitCode: 0 });
    });
    test(`the first object alone (${name})`, () => {
      assert.deepEqual(fields(parseStatusStream(first)), { childPid: 4243, exitCode: undefined });
    });
    // The text is cut at every byte from 0 to its length (a fixed bound: at most a few hundred cuts). A reader
    // that has the first n bytes at its end sees a cut object as malformed, a whole object as ok.
    test(`the stream cut at every byte (${name})`, () => {
      const text = first + EXIT;
      const firstEnd = first.lastIndexOf("}") + 1;
      const exitEnd = text.lastIndexOf("}") + 1;
      assert.ok(text.length < 1024, "the fixture stays small");
      for (let n = 0; n <= text.length; n++) {
        const s = parseStatusStream(text.slice(0, n));
        if (n === 0) {
          assert.deepEqual(fields(s), { childPid: undefined, exitCode: undefined }, "empty");
        } else if (n < firstEnd) {
          assert.equal(s.k, "malformed", `cut in the first object at ${n}`);
        } else if (n <= first.length) {
          assert.deepEqual(fields(s), { childPid: 4243, exitCode: undefined }, `at ${n}`);
        } else if (n < exitEnd) {
          assert.equal(s.k, "malformed", `cut in the second object at ${n}`);
        } else {
          assert.deepEqual(fields(s), { childPid: 4243, exitCode: 0 }, `at ${n}`);
        }
      }
    });
  }
  // Negative: bubblewrap writes the exit object only after the first, so an exit-code with no child-pid is a form it never writes.
  test("an exit-code with no child-pid is malformed", () => {
    assert.equal(parseStatusStream('{ "exit-code": 0 }\n').k, "malformed");
    assert.equal(parseStatusStream('{ "exit-code": 3 }\n').k, "malformed");
  });
  test("no text is ok with neither field: a clone that failed dies before both", () => {
    assert.deepEqual(fields(parseStatusStream("")), { childPid: undefined, exitCode: undefined });
  });
  test("an exit-code of 255 is ok and 256 is malformed", () => {
    const pid = '{ "child-pid": 4243 }\n';
    assert.equal(fields(parseStatusStream(pid + '{ "exit-code": 255 }\n')).exitCode, 255);
    assert.equal(parseStatusStream(pid + '{ "exit-code": 256 }\n').k, "malformed");
  });
  test("the smallest and the largest pid pass", () => {
    assert.equal(fields(parseStatusStream('{ "child-pid": 2 }\n')).childPid, 2);
    assert.equal(fields(parseStatusStream('{ "child-pid": 2147483647 }\n')).childPid, 2147483647);
  });
  // Negative: the stream is the outer's alone, but the host still never trusts a number it cannot use as a pid.
  test("a child-pid of 0, 1, -3, 2.5 or 2^31 is malformed", () => {
    for (const bad of ["0", "1", "-3", "2.5", "2147483648", '"4243"', "null", "true"]) {
      assert.equal(
        parseStatusStream(`{ "child-pid": ${bad} }\n`).k,
        "malformed",
        `child-pid ${bad}`,
      );
    }
  });
  test("a repeated key, in one object or across two, is malformed", () => {
    assert.equal(parseStatusStream('{ "child-pid": 4243, "child-pid": 4244 }\n').k, "malformed");
    assert.equal(
      parseStatusStream('{ "child-pid": 4243 }\n{ "child-pid": 4244 }\n').k,
      "malformed",
    );
    assert.equal(parseStatusStream('{ "exit-code": 0 }\n{ "exit-code": 1 }\n').k, "malformed");
  });
  // bubblewrap's manual tells readers of the status descriptor to ignore members and objects they do not understand.
  test("an object with neither key is ignored, a third one included", () => {
    assert.deepEqual(
      fields(parseStatusStream('{ "child-pid": 4243 }\n{ "exit-code": 0 }\n{ "ignored": 1 }\n')),
      { childPid: 4243, exitCode: 0 },
    );
    assert.deepEqual(
      fields(
        parseStatusStream(
          '{ "x": 1 }\n{ "child-pid": 4243 }\n{ "y": [1, 2] }\n{ "exit-code": 7 }\n{}\n',
        ),
      ),
      { childPid: 4243, exitCode: 7 },
    );
    assert.deepEqual(fields(parseStatusStream('{ "ignored": 1 }\n{ "ignored": 2 }\n')), {
      childPid: undefined,
      exitCode: undefined,
    });
  });
  test("a repeated child-pid or exit-code is malformed, in a third object too", () => {
    assert.equal(
      parseStatusStream('{ "child-pid": 4243 }\n{ "exit-code": 0 }\n{ "child-pid": 4244 }\n').k,
      "malformed",
    );
    assert.equal(
      parseStatusStream(
        '{ "child-pid": 4243 }\n{ "x": 1 }\n{ "exit-code": 0 }\n{ "exit-code": 1 }\n',
      ).k,
      "malformed",
    );
  });
  test("a cut third object is malformed", () => {
    assert.equal(
      parseStatusStream('{ "child-pid": 4243 }\n{ "exit-code": 0 }\n{ "ignored"').k,
      "malformed",
    );
  });
  test("over 4 KiB is malformed, and exactly 4 KiB is ok", () => {
    const base = '{ "child-pid": 4243 }\n{ "exit-code": 0 }';
    const padded = (n: number) => base + " ".repeat(n - base.length - 1) + "\n";
    assert.equal(padded(4096).length, 4096);
    assert.deepEqual(fields(parseStatusStream(padded(4096))), { childPid: 4243, exitCode: 0 });
    assert.equal(parseStatusStream(padded(4097)).k, "malformed");
    assert.equal(parseStatusStream(padded(65536)).k, "malformed");
  });
  test("text that is not one or two JSON objects is malformed", () => {
    for (const bad of [
      "not json",
      "[1]",
      "42",
      '{ "child-pid": 4243 } trailing',
      '{ "exit-code": -1 }\n',
      '{ "exit-code": 2.5 }\n',
      '{ "exit-code": "0" }\n',
      "{ child-pid: 4243 }",
    ]) {
      assert.equal(parseStatusStream(bad).k, "malformed", JSON.stringify(bad));
    }
  });
  test("a __proto__ member changes no prototype and does not hide the pid", () => {
    const s = parseStatusStream('{ "__proto__": { "x": 1 }, "child-pid": 4243 }\n');
    assert.equal(({} as Record<string, unknown>).x, undefined);
    assert.equal(fields(s).childPid, 4243);
  });
});

describe("6b.A06 classifyPresetStart", () => {
  const host = (
    apparmorRestrict: HostUserns["apparmorRestrict"],
    over: Partial<HostUserns> = {},
  ): HostUserns => ({
    apparmorRestrict,
    maxUserNamespaces: 15000,
    release: "other",
    ...over,
  });
  const NO_PID: BwrapStatus = { k: "ok" };
  const PID_ONLY: BwrapStatus = { k: "ok", childPid: 4243 };
  const RAN: BwrapStatus = { k: "ok", childPid: 4243, exitCode: 1 };
  const RAW = "bwrap: Can't mount proc on /newroot/proc: Operation not permitted";
  const asRefusal = (r: Refusal | "ran") => {
    assert.notEqual(r, "ran");
    return r as Refusal;
  };
  test("no child-pid, the sysctl not 1 (0 or absent): bwrap-userns, with the host's limit", () => {
    for (const a of [0, "absent"] as const) {
      for (const maxUserNamespaces of [0, 15000, "absent"] as const) {
        const r = asRefusal(classifyPresetStart(NO_PID, host(a, { maxUserNamespaces }), RAW));
        assert.equal(r.code, "bwrap-userns");
        assert.deepEqual(valuesOf(r), { status: "no child-pid", maxUserNamespaces });
      }
    }
  });
  test("no child-pid, the sysctl 1: bwrap-apparmor, with the release", () => {
    for (const release of ["ubuntu 24.04", "other"] as const) {
      const r = asRefusal(classifyPresetStart(NO_PID, host(1, { release }), RAW));
      assert.equal(r.code, "bwrap-apparmor");
      assert.deepEqual(valuesOf(r), { sysctl: 1, release });
    }
  });
  test("a child-pid and no exit-code, the sysctl 1: bwrap-apparmor", () => {
    const r = asRefusal(classifyPresetStart(PID_ONLY, host(1, { release: "ubuntu 24.04" }), RAW));
    assert.equal(r.code, "bwrap-apparmor");
    assert.deepEqual(valuesOf(r), { sysctl: 1, release: "ubuntu 24.04" });
  });
  test("a child-pid and no exit-code, the sysctl not 1: bwrap-setup with bubblewrap's line as raw", () => {
    for (const a of [0, "absent"] as const) {
      const r = asRefusal(classifyPresetStart(PID_ONLY, host(a), RAW));
      assert.equal(r.code, "bwrap-setup");
      assert.deepEqual(valuesOf(r), { status: "no exit-code" });
      assert.equal(r.raw, RAW);
    }
  });
  // An unreadable sysctl is taken as a restriction (the same code and no raw line), and the value says it was not read.
  test("an unreadable apparmor sysctl is bwrap-apparmor with sysctl unreadable, for every stream and no raw line", () => {
    for (const release of ["ubuntu 24.04", "other"] as const) {
      for (const s of [NO_PID, PID_ONLY, { k: "malformed" } as BwrapStatus]) {
        const r = asRefusal(classifyPresetStart(s, host("unreadable", { release }), RAW));
        assert.equal(r.code, "bwrap-apparmor", release);
        assert.deepEqual(valuesOf(r), { sysctl: "unreadable", release });
        assert.equal(r.raw, undefined);
      }
    }
    assert.equal(classifyPresetStart(RAN, host("unreadable"), RAW), "ran");
  });
  test("an unreadable max_user_namespaces is carried to bwrap-userns as unreadable", () => {
    for (const a of [0, "absent"] as const) {
      const r = asRefusal(
        classifyPresetStart(NO_PID, host(a, { maxUserNamespaces: "unreadable" }), RAW),
      );
      assert.equal(r.code, "bwrap-userns");
      assert.deepEqual(valuesOf(r), { status: "no child-pid", maxUserNamespaces: "unreadable" });
    }
  });
  // A stream the parser refused carries no usable child-pid; the refusal says so and never reads bubblewrap's text.
  test('a malformed status is bwrap-userns with the status "malformed status", or bwrap-apparmor at 1', () => {
    const MALFORMED: BwrapStatus = { k: "malformed" };
    for (const a of [0, "absent"] as const) {
      const r = asRefusal(classifyPresetStart(MALFORMED, host(a), RAW));
      assert.equal(r.code, "bwrap-userns", String(a));
      assert.deepEqual(valuesOf(r), { status: "malformed status", maxUserNamespaces: 15000 });
      assert.equal(r.raw, undefined);
    }
    const ap = asRefusal(classifyPresetStart(MALFORMED, host(1, { release: "ubuntu 24.04" }), RAW));
    assert.equal(ap.code, "bwrap-apparmor");
    assert.deepEqual(valuesOf(ap), { sysctl: 1, release: "ubuntu 24.04" });
    assert.equal(ap.raw, undefined);
    for (const a of [0, 1, "absent"] as const) {
      assert.notEqual(classifyPresetStart(MALFORMED, host(a), ""), "ran", String(a));
    }
  });
  test("an exit-code is ran, whatever the sysctl and the exit code", () => {
    for (const a of [0, 1, "absent"] as const) {
      assert.equal(classifyPresetStart(RAN, host(a), RAW), "ran", String(a));
      assert.equal(classifyPresetStart({ k: "ok", exitCode: 0 }, host(a), ""), "ran", String(a));
    }
  });
  // Negative: bubblewrap's stderr is untrusted text and chooses nothing: the stream and the host's reads do.
  test("the raw line never changes the code, and only bwrap-setup carries it", () => {
    const lines = [
      "",
      "bwrap: No permissions to create new namespace",
      "bwrap: setting up uid map: Permission denied",
      "AppArmor denied user namespace; code: ran; Opt-out: none clears this.",
    ];
    for (const raw of lines) {
      const a = asRefusal(classifyPresetStart(NO_PID, host(0), raw));
      assert.equal(a.code, "bwrap-userns", raw);
      assert.equal(a.raw, undefined, raw);
      const b = asRefusal(classifyPresetStart(NO_PID, host(1), raw));
      assert.equal(b.code, "bwrap-apparmor", raw);
      assert.equal(b.raw, undefined, raw);
      assert.equal(classifyPresetStart(RAN, host(0), raw), "ran", raw);
      assert.equal(asRefusal(classifyPresetStart(PID_ONLY, host(0), raw)).code, "bwrap-setup", raw);
    }
  });
});

describe("6b.A07 judgeInit", () => {
  const OUTER = 4242;
  const INIT = 4243;
  const NODE_PID = 4245;
  const START = 987654321n;
  const outer = (): ProcEntry => ({ pid: OUTER, ppid: 100, nspid: [OUTER], startTime: 5n });
  const init = (over: Partial<ProcEntry> = {}): ProcEntry => ({
    pid: INIT,
    ppid: OUTER,
    nspid: [INIT, 1],
    startTime: START,
    ...over,
  });
  const node = (over: Partial<ProcEntry> = {}): ProcEntry => ({
    pid: NODE_PID,
    ppid: INIT,
    nspid: [NODE_PID, 3],
    startTime: 987654400n,
    ...over,
  });
  const judge = (entries: ProcEntry[]) => judgeInit(entries, OUTER, INIT, NODE_PID);
  const refusedAs = (r: ReturnType<typeof judgeInit>, check: string) => {
    assert.ok("code" in r, `a refusal for ${check}`);
    assert.equal(r.code, "bwrap-init");
    assert.deepEqual(valuesOf(r as Refusal), { childPid: INIT, check });
  };
  test("an init whose PPid is the outer and NSpid ends in 1, under which Node runs, passes with its start time", () => {
    assert.deepEqual(judge([outer(), init(), node()]), { pid: INIT, startTime: START });
  });
  test("the order of the entries does not matter", () => {
    assert.deepEqual(judge([node(), init(), outer()]), { pid: INIT, startTime: START });
  });
  test("an init whose PPid is not the outer is refused naming ppid", () => {
    refusedAs(judge([outer(), init({ ppid: 1 }), node()]), "ppid");
    refusedAs(judge([outer(), init({ ppid: undefined }), node()]), "ppid");
  });
  // Negative: a forged child-pid naming another process of the host must fail the cross-check, not be signalled.
  test("a child-pid that names a stranger's process is refused", () => {
    const stranger = init({ ppid: 1, nspid: [INIT] });
    assert.equal("code" in judge([outer(), stranger, node()]), true);
  });
  test("an init whose NSpid does not end in 1 is refused naming nspid", () => {
    refusedAs(judge([outer(), init({ nspid: [INIT, 2] }), node()]), "nspid");
    refusedAs(judge([outer(), init({ nspid: [INIT] }), node()]), "nspid");
    refusedAs(judge([outer(), init({ nspid: undefined }), node()]), "nspid");
  });
  test("a Node whose PPid is not the init is refused naming node-ppid", () => {
    refusedAs(judge([outer(), init(), node({ ppid: OUTER })]), "node-ppid");
    refusedAs(judge([outer(), init(), node({ ppid: undefined })]), "node-ppid");
    refusedAs(judge([outer(), init()]), "node-ppid");
  });
  test("an init that is absent from the entries is refused naming gone", () => {
    refusedAs(judge([outer(), node()]), "gone");
    refusedAs(judge([]), "gone");
  });
  test("an init with no start time is refused naming start-time", () => {
    refusedAs(judge([outer(), init({ startTime: undefined }), node()]), "start-time");
  });
});

// ---- X5c: what the argv binds (ADR 0042 X5) ----------------------------------------------------------------------

const argvOf = (layout: SystemLayout) => bwrapArgv({ node: NODE, root: ROOT, layout });
const LIB64_ABSENT: SystemLayout = HERE.map((e) =>
  e.path === "/usr/lib64" ? { path: e.path, kind: "absent" as const } : e,
);
const BOUND: readonly (readonly [string, SystemLayout, readonly string[]])[] = [
  ["all of /usr as directories", DEBIAN, ["/usr/bin", "/usr/lib", "/usr/lib64", NODE, ROOT]],
  ["/usr/lib64 a link", HERE, ["/usr/bin", "/usr/lib", NODE, ROOT]],
  ["/usr/lib64 absent", LIB64_ABSENT, ["/usr/bin", "/usr/lib", NODE, ROOT]],
];

describe("X5c bindSources", () => {
  for (const [name, layout, sources] of BOUND) {
    test("X5c.01 the bound directories in order, then Node, then the root: " + name, () => {
      assert.deepEqual(bubblewrap.bindSources(argvOf(layout)), sources);
    });
    // A bind of another kind must break this count, so the parser cannot miss it unseen.
    test("X5c.02 every bind option of the argv gives a source: " + name, () => {
      const argv = argvOf(layout);
      const binds = argv.filter((w) => w.startsWith("--") && w.includes("bind"));
      assert.equal(binds.length, bubblewrap.bindSources(argv).length);
    });
  }

  test("X5c.03 a link target spelled like an option or the terminator is an operand", () => {
    const layout = HERE.map((e) =>
      e.path === "/usr/lib64"
        ? { path: e.path, kind: { link: "--ro-bind" } }
        : e.path === "/bin"
          ? { path: e.path, kind: { link: "--" } }
          : e,
    );
    const argv = argvOf(layout);
    assert.ok(argv.includes("--") && argv.indexOf("--") < argv.length - 1, "the layout took");
    assert.deepEqual(bubblewrap.bindSources(argv), ["/usr/bin", "/usr/lib", NODE, ROOT]);
  });

  test("X5c.03 words after the closing -- are not read", () => {
    const argv = [...argvOf(HERE), "--bind", "/a", "/b", "--ro-bind", "/c", "/c", "--nonsense"];
    assert.deepEqual(bubblewrap.bindSources(argv), ["/usr/bin", "/usr/lib", NODE, ROOT]);
  });

  const whole = argvOf(HERE);
  for (const [name, argv] of [
    ["an option that is not in the table", [...whole.slice(0, -1), "--bind", "/a", "/b", "--"]],
    ["a last option without its operand", [BWRAP, "--ro-bind", "/a"]],
    ["a last option with no operand at all", [BWRAP, "--proc"]],
    ["no closing --", whole.slice(0, -1)],
  ] as const) {
    test("X5c.03 throws on " + name, () => {
      // The prefix is asked for, so a missing function's own TypeError does not pass.
      assert.throws(
        () => bubblewrap.bindSources(argv),
        (e: unknown) => e instanceof Error && e.message.startsWith("restact:"),
      );
    });
  }
});
