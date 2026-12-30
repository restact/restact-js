// What setpriv, /bin/sh, env, cat and readlink load is checked before anything runs with the host's capabilities (ADR
// 0024). The file system and the runs are fakes, but for the last test, which reads this machine as an ordinary user.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { type ProgramIo, type ProgramReading, readProgramPaths } from "../src/node/process/uid.ts";
import {
  judgeProgramPaths,
  type ProgramPath,
  parseLoadList,
  SETPRIV,
  SETPRIV_BIN,
  type SetprivPath,
} from "../src/process/uid.ts";
import { LINUX } from "./process-proof-helpers.ts";

const FILE = 0o100755;
const DIR = 0o040755;
const LINK = 0o120777;

// ---- the fixtures, as measured on Debian and node:22-alpine ---------------------------------------------------------

const VDSO = "\tlinux-vdso.so.1 (0x00007f600125c000)\n";
const CAPNG = "\tlibcap-ng.so.0 => /lib/x86_64-linux-gnu/libcap-ng.so.0 (0x00007f600124b000)\n";
const LIBC = "\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f6001057000)\n";
const LOADER = "\t/lib64/ld-linux-x86-64.so.2 (0x00007f600125e000)\n";
const SELINUX = "\tlibselinux.so.1 => /lib/x86_64-linux-gnu/libselinux.so.1 (0x00007f6001000000)\n";
const GLIBC_SETPRIV = VDSO + CAPNG + LIBC + LOADER;
const GLIBC_PLAIN = VDSO + LIBC + LOADER;
const GNU = "/usr/lib/x86_64-linux-gnu";

const MUSL_LOADER = "/lib/ld-musl-x86_64.so.1";
const MUSL_LIST =
  "\t/lib/ld-musl-x86_64.so.1 (0x7f4cafb85000)\n" +
  "\tlibcap-ng.so.0 => /usr/lib/libcap-ng.so.0 (0x7f4cafb6b000)\n" +
  "\tlibeconf.so.0 => /usr/lib/libeconf.so.0 (0x7f4cafb60000)\n" +
  "\tlibc.musl-x86_64.so.1 => /lib/ld-musl-x86_64.so.1 (0x7f4cafb85000)\n";

type Entry = { uid: number; mode: number; target?: string };
const d = (): Entry => ({ uid: 0, mode: DIR });
const f = (): Entry => ({ uid: 0, mode: FILE });
const l = (target: string): Entry => ({ uid: 0, mode: LINK, target });

const glibcFs = (): Record<string, Entry> => ({
  "/": d(),
  "/bin": l("usr/bin"),
  "/lib": l("usr/lib"),
  "/lib64": l("usr/lib64"),
  "/etc": d(),
  "/etc/ld.so.cache": f(),
  "/usr": d(),
  "/usr/bin": d(),
  "/usr/bin/setpriv": f(),
  "/usr/bin/sh": l("dash"),
  "/usr/bin/dash": f(),
  "/usr/bin/env": f(),
  "/usr/bin/cat": f(),
  "/usr/bin/readlink": f(),
  "/usr/lib": d(),
  "/usr/lib64": d(),
  "/usr/lib64/ld-linux-x86-64.so.2": l("../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2"),
  [GNU]: d(),
  [`${GNU}/ld-linux-x86-64.so.2`]: f(),
  [`${GNU}/libc.so.6`]: f(),
  [`${GNU}/libcap-ng.so.0`]: l("libcap-ng.so.0.0.0"),
  [`${GNU}/libcap-ng.so.0.0.0`]: f(),
  [`${GNU}/libselinux.so.1`]: f(),
});
const muslFs = (): Record<string, Entry> => ({
  "/": d(),
  "/bin": d(),
  "/bin/setpriv": f(),
  "/bin/sh": l("/usr/bin/dash"),
  "/bin/cat": l("/bin/busybox"),
  "/bin/busybox": f(),
  "/etc": d(),
  "/lib": d(),
  [MUSL_LOADER]: f(),
  "/usr": d(),
  "/usr/bin": d(),
  "/usr/bin/dash": f(),
  "/usr/bin/env": l("/bin/busybox"),
  "/usr/bin/readlink": l("/bin/busybox"),
  "/usr/lib": d(),
  "/usr/lib/libcap-ng.so.0": f(),
  "/usr/lib/libeconf.so.0": f(),
  "/usr/local": d(),
  "/usr/local/lib": d(),
});

type RunResult = Awaited<ReturnType<ProgramIo["run"]>>;
type Run = { argv: readonly string[]; env: Record<string, string> };
type Fake = {
  fs: Record<string, Entry>;
  libc: "glibc" | "musl";
  // Contents of files other than /proc/self/maps.
  texts?: Record<string, string>;
  // The errno that a read of /proc/self/maps throws.
  mapsErrno?: string;
  // Replaces the text of /proc/self/maps.
  maps?: string;
  lstatErrno?: Record<string, string>;
  readErrno?: Record<string, string>;
  // The first bytes of a file; any other file starts as an ELF file does.
  heads?: Record<string, string>;
  headErrno?: Record<string, string>;
  // Replaces the listing of one program.
  run?: (program: string, maxBytes: number) => Partial<RunResult> | string | undefined;
};
const errno = (code: string): Error => Object.assign(new Error(code), { code });
const MAPS = {
  glibc: "7f6001057000-7f600125c000 r-xp 00000000 fd:00 1 /usr/lib/x86_64-linux-gnu/libc.so.6\n",
  musl: `7f4cafb85000-7f4cafbd0000 r-xp 00000000 fd:00 1 ${MUSL_LOADER}\n`,
};

function fake(o: Fake): { io: ProgramIo; runs: Run[] } {
  const runs: Run[] = [];
  const at = (path: string): Entry => {
    const code = o.lstatErrno?.[path];
    if (code !== undefined) throw errno(code);
    const e = o.fs[path];
    if (e === undefined) throw errno("ENOENT");
    return e;
  };
  const io: ProgramIo = {
    lstat: (path) => {
      const { uid, mode } = at(path);
      return { uid, mode };
    },
    readlink: (path) => {
      const { target } = at(path);
      if (target === undefined) throw errno("EINVAL");
      return target;
    },
    readFile: (path) => {
      if (path === "/proc/self/maps") {
        if (o.mapsErrno !== undefined) throw errno(o.mapsErrno);
        return o.maps ?? MAPS[o.libc];
      }
      const code = o.readErrno?.[path];
      if (code !== undefined) throw errno(code);
      const text = o.texts?.[path];
      if (text === undefined) throw errno("ENOENT");
      return text;
    },
    readHead: (path) => {
      const code = o.headErrno?.[path];
      if (code !== undefined) throw errno(code);
      return Buffer.from(o.heads?.[path] ?? "\x7fELF", "latin1");
    },
    run: async (argv, limits) => {
      runs.push({ argv: [...argv], env: { ...limits.env } });
      assert.ok(limits.timeoutMs > 0 && limits.maxBytes > 0, "the run is bounded");
      const program = (o.libc === "musl" ? argv[2] : argv[0]) as string;
      const list =
        o.libc === "musl"
          ? MUSL_LIST
          : program === SETPRIV
            ? GLIBC_SETPRIV
            : program === "/usr/bin/cat"
              ? GLIBC_PLAIN + SELINUX
              : GLIBC_PLAIN;
      const over = o.run?.(program, limits.maxBytes);
      const base = { status: 0, signal: null, timedOut: false, stdout: list, stderr: "" };
      return typeof over === "string" ? { ...base, stdout: over } : { ...base, ...over };
    },
  };
  return { io, runs };
}

const setprivOf = (libc: Fake["libc"]): SetprivPath => (libc === "musl" ? SETPRIV_BIN : SETPRIV);
async function readOver(o: Fake): Promise<{ r: ProgramReading; runs: Run[] }> {
  const { io, runs } = fake(o);
  return { r: await readProgramPaths(setprivOf(o.libc), io), runs };
}
function entriesOf(r: ProgramReading): readonly ProgramPath[] {
  assert.equal(r.k, "ok", JSON.stringify(r));
  return (r as Extract<ProgramReading, { k: "ok" }>).v;
}
const pathsOf = (r: ProgramReading): string[] =>
  [...new Set(entriesOf(r).map((e) => e.path))].sort();

// ---- the list -------------------------------------------------------------------------------------------------------

describe("parseLoadList", () => {
  test("glibc's list gives its paths in order, and the kernel's object adds nothing", () => {
    assert.deepEqual(parseLoadList(GLIBC_SETPRIV), [
      "/lib/x86_64-linux-gnu/libcap-ng.so.0",
      "/lib/x86_64-linux-gnu/libc.so.6",
      "/lib64/ld-linux-x86-64.so.2",
    ]);
  });
  test("musl's list keeps a path that is listed twice", () => {
    assert.deepEqual(parseLoadList(MUSL_LIST), [
      MUSL_LOADER,
      "/usr/lib/libcap-ng.so.0",
      "/usr/lib/libeconf.so.0",
      MUSL_LOADER,
    ]);
  });
  test("a list with no trailing newline is read", () => {
    assert.deepEqual(parseLoadList(LOADER.slice(0, -1)), ["/lib64/ld-linux-x86-64.so.2"]);
  });
  for (const name of [
    "linux-vdso.so.1",
    "linux-vdso32.so.1",
    "linux-vdso64.so.1",
    "linux-gate.so.1",
  ]) {
    for (const [form, line] of [
      ["bare", `\t${name} (0x00007f600125c000)\n`],
      ["with =>", `\t${name} =>  (0x00007f600125c000)\n`],
    ]) {
      test(`the kernel's ${name} ${form} adds nothing`, () => {
        assert.deepEqual(parseLoadList(line + LOADER), ["/lib64/ld-linux-x86-64.so.2"]);
      });
    }
  }
  const bad: [string, string][] = [
    ["a library that is not found", `${LOADER}\tlibx.so.1 => not found\n`],
    ["a static program", "\tstatically linked\n"],
    ["a version text", "setpriv from util-linux 2.42.4\n"],
    ["a version text after a list", `${LOADER}cat (GNU coreutils) 9.1\n`],
    ["a blank line inside", `${LIBC}\n${LOADER}`],
    ["a relative path after =>", `${LOADER}\tlibx.so.1 => lib/libx.so.1 (0x00007f6001057000)\n`],
    ["a relative bare path", `${LOADER}\tlib/ld.so (0x00007f6001057000)\n`],
    ["a control character in a path", `${LOADER}\t/lib/a\x01b (0x00007f6001057000)\n`],
    ["a line with no address", `${LOADER}\t/lib/libx.so.1\n`],
    ["a line with no tab", "/lib64/ld-linux-x86-64.so.2 (0x00007f600125e000)\n"],
    ["nothing", ""],
    ["no path at all", VDSO],
  ];
  for (const [what, text] of bad) {
    test(`${what} gives undefined`, () => {
      assert.equal(parseLoadList(text), undefined);
    });
  }
});

// ---- the judge ------------------------------------------------------------------------------------------------------

const entry = (path: string, mode: number, uid = 0): ProgramPath => ({
  program: "/usr/bin/cat",
  path,
  uid,
  mode,
});

describe("judgeProgramPaths", () => {
  test("paths owned by root and closed to group and others pass", () => {
    assert.equal(judgeProgramPaths([entry("/usr/bin/cat", FILE), entry("/usr", DIR)]), undefined);
  });
  const open: [string, ProgramPath, string, number, string][] = [
    ["another owner", entry("/a", FILE, 1000), "file", 1000, "755"],
    ["a group write bit", entry("/a", 0o100775), "file", 0, "775"],
    ["an other write bit", entry("/a", 0o040757), "directory", 0, "757"],
    ["a sticky directory open to all", entry("/a", 0o041777), "directory", 0, "1777"],
    ["an overflow owner", entry("/a", DIR, 65534), "directory", 65534, "755"],
  ];
  for (const [what, e, kind, owner, mode] of open) {
    test(`${what} is uid-program-writable`, () => {
      assert.deepEqual(judgeProgramPaths([e]), {
        code: "uid-program-writable",
        values: { program: "/usr/bin/cat", path: "/a", kind, owner, mode },
      });
    });
  }
  test("the first path that is not closed is the one named", () => {
    const r = judgeProgramPaths([entry("/ok", FILE), entry("/b", 0o100777), entry("/c", 0o100777)]);
    assert.equal((r?.values as { path?: string } | undefined)?.path, "/b");
  });
  test("a symbolic link in the input throws: the reader follows links", () => {
    assert.throws(
      () => judgeProgramPaths([entry("/bin", LINK)]),
      (e: unknown) => e instanceof TypeError && e.message.startsWith("restact:"),
    );
  });
  test("an empty input throws: nothing checked is no pass", () => {
    assert.throws(
      () => judgeProgramPaths([]),
      (e: unknown) => e instanceof TypeError && e.message.startsWith("restact:"),
    );
  });
});

// ---- the reader -----------------------------------------------------------------------------------------------------

const GLIBC_PATHS = [
  "/",
  "/etc",
  "/etc/ld.so.cache",
  "/usr",
  "/usr/bin",
  "/usr/bin/cat",
  "/usr/bin/dash",
  "/usr/bin/env",
  "/usr/bin/readlink",
  "/usr/bin/setpriv",
  "/usr/lib",
  "/usr/lib64",
  GNU,
  `${GNU}/ld-linux-x86-64.so.2`,
  `${GNU}/libc.so.6`,
  `${GNU}/libcap-ng.so.0.0.0`,
  `${GNU}/libselinux.so.1`,
].sort();
const MUSL_PATHS = [
  "/",
  "/bin",
  "/bin/busybox",
  "/bin/setpriv",
  "/lib",
  MUSL_LOADER,
  "/usr",
  "/usr/bin",
  "/usr/bin/dash",
  "/usr/lib",
  "/usr/lib/libcap-ng.so.0",
  "/usr/lib/libeconf.so.0",
  "/usr/local",
  "/usr/local/lib",
].sort();

describe("readProgramPaths on a healthy host", () => {
  test("glibc: every file and every directory passed is entered, and no link is", async () => {
    const { r } = await readOver({ fs: glibcFs(), libc: "glibc" });
    assert.deepEqual(pathsOf(r), GLIBC_PATHS);
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  });
  test("glibc: each program has its own entries, each path once", async () => {
    const { r } = await readOver({ fs: glibcFs(), libc: "glibc" });
    const keys = entriesOf(r).map((e) => `${e.program} ${e.path}`);
    assert.equal(new Set(keys).size, keys.length, "a path entered twice for one program");
    for (const k of [
      "/etc/ld.so.cache /etc/ld.so.cache",
      `${SETPRIV} ${GNU}/libcap-ng.so.0.0.0`,
      "/bin/sh /usr/bin/dash",
      "/usr/bin/env /usr/bin/env",
      `/usr/bin/cat ${GNU}/libselinux.so.1`,
      "/usr/bin/readlink /usr/bin/readlink",
    ]) {
      assert.ok(keys.includes(k), k);
    }
  });
  test("glibc: the exact argv and environment of every run", async () => {
    const { runs } = await readOver({ fs: glibcFs(), libc: "glibc" });
    const env = { LD_TRACE_LOADED_OBJECTS: "1" };
    assert.deepEqual(runs, [
      { argv: [SETPRIV, "--version"], env },
      { argv: ["/bin/sh", "-c", ":"], env },
      { argv: ["/usr/bin/env", "--version"], env },
      { argv: ["/usr/bin/cat", "--version"], env },
      { argv: ["/usr/bin/readlink", "--version"], env },
    ]);
  });
  test("musl: every file, directory and search directory is entered", async () => {
    const { r } = await readOver({ fs: muslFs(), libc: "musl" });
    // /etc holds only absent files, so whether it is entered is left open.
    assert.deepEqual(
      pathsOf(r).filter((p) => p !== "/etc"),
      MUSL_PATHS,
    );
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  });
  test("musl: the loader lists every program, with an empty environment", async () => {
    const { runs } = await readOver({ fs: muslFs(), libc: "musl" });
    assert.deepEqual(
      runs,
      [SETPRIV_BIN, "/bin/sh", "/usr/bin/env", "/bin/cat", "/usr/bin/readlink"].map((p) => ({
        argv: [MUSL_LOADER, "--list", p],
        env: {},
      })),
    );
  });
  test("a search directory that is not there is skipped", async () => {
    const fs = muslFs();
    delete fs["/usr/local/lib"];
    const { r } = await readOver({ fs, libc: "musl" });
    assert.equal(pathsOf(r).includes("/usr/local/lib"), false);
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  });
});

type Spoil = { uid?: number; mode?: number };
const spoil = (fs: Record<string, Entry>, path: string, over: Spoil): Record<string, Entry> => {
  const e = fs[path];
  assert.ok(
    e !== undefined && e.target === undefined,
    `the fixture has a file or directory ${path}`,
  );
  return { ...fs, [path]: { ...e, ...over } };
};
const GROUP_WRITE = (dir: boolean): Spoil => ({ mode: dir ? 0o040775 : 0o100775 });

function assertOpen(
  r: ProgramReading,
  path: string,
  dir: boolean,
  program: string | undefined,
): void {
  const found = judgeProgramPaths(entriesOf(r));
  assert.equal(found?.code, "uid-program-writable", path);
  const v = found?.values as Record<string, unknown>;
  assert.deepEqual(
    { path: v.path, kind: v.kind, owner: v.owner, mode: v.mode },
    { path, kind: dir ? "directory" : "file", owner: 0, mode: "775" },
  );
  if (program !== undefined) assert.equal(v.program, program, path);
}

describe("readProgramPaths stops at an open path, and no loader runs after it", () => {
  // The path, the program named for it, and how many listings ran before it was found.
  const glibc: [string, boolean, string, number][] = [
    ["/etc/ld.so.cache", false, "/etc/ld.so.cache", 0],
    ["/etc", true, "/etc/ld.so.cache", 0],
    ["/", true, "/etc/ld.so.cache", 0],
    ["/usr", true, SETPRIV, 0],
    ["/usr/bin", true, SETPRIV, 0],
    [SETPRIV, false, SETPRIV, 0],
    ["/usr/lib", true, SETPRIV, 1],
    [GNU, true, SETPRIV, 1],
    [`${GNU}/libcap-ng.so.0.0.0`, false, SETPRIV, 1],
    [`${GNU}/libc.so.6`, false, SETPRIV, 1],
    [`${GNU}/ld-linux-x86-64.so.2`, false, SETPRIV, 1],
    // It holds nothing but the loader's link.
    ["/usr/lib64", true, SETPRIV, 1],
    ["/usr/bin/dash", false, "/bin/sh", 1],
    ["/usr/bin/env", false, "/usr/bin/env", 2],
    ["/usr/bin/cat", false, "/usr/bin/cat", 3],
    [`${GNU}/libselinux.so.1`, false, "/usr/bin/cat", 4],
    ["/usr/bin/readlink", false, "/usr/bin/readlink", 4],
  ];
  for (const [path, dir, program, ran] of glibc) {
    test(`glibc: ${path} open to its group`, async () => {
      const fs = spoil(glibcFs(), path, GROUP_WRITE(dir));
      const { r, runs } = await readOver({ fs, libc: "glibc" });
      assertOpen(r, path, dir, program);
      assert.equal(runs.length, ran, JSON.stringify(runs.map((x) => x.argv)));
    });
  }
  test("glibc: /etc/ld.so.preload open to its group", async () => {
    const fs = { ...glibcFs(), "/etc/ld.so.preload": { uid: 0, mode: 0o100775 } };
    const { r, runs } = await readOver({ fs, libc: "glibc" });
    assertOpen(r, "/etc/ld.so.preload", false, "/etc/ld.so.preload");
    assert.equal(runs.length, 0);
  });
  test("glibc: a closed /etc/ld.so.preload is entered and passes", async () => {
    const fs = { ...glibcFs(), "/etc/ld.so.preload": f() };
    const { r } = await readOver({ fs, libc: "glibc" });
    assert.ok(pathsOf(r).includes("/etc/ld.so.preload"));
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  });
  test("a library owned by another uid is named with that owner", async () => {
    const fs = spoil(glibcFs(), `${GNU}/libc.so.6`, { uid: 1000 });
    const { r } = await readOver({ fs, libc: "glibc" });
    assert.deepEqual(judgeProgramPaths(entriesOf(r))?.values, {
      program: SETPRIV,
      path: `${GNU}/libc.so.6`,
      kind: "file",
      owner: 1000,
      mode: "755",
    });
  });

  // The loader's own files and search directories come before any run.
  const musl: [string, boolean, string | undefined, number][] = [
    ["/lib", true, undefined, 0],
    ["/usr/local/lib", true, undefined, 0],
    ["/usr/local", true, undefined, 0],
    ["/usr/lib", true, undefined, 0],
    ["/bin", true, SETPRIV_BIN, 0],
    [SETPRIV_BIN, false, SETPRIV_BIN, 0],
    [MUSL_LOADER, false, MUSL_LOADER, 0],
    ["/usr/lib/libcap-ng.so.0", false, SETPRIV_BIN, 1],
    ["/usr/lib/libeconf.so.0", false, SETPRIV_BIN, 1],
    ["/usr/bin/dash", false, "/bin/sh", 1],
    ["/bin/busybox", false, "/usr/bin/env", 2],
  ];
  for (const [path, dir, program, ran] of musl) {
    test(`musl: ${path} open to its group`, async () => {
      const fs = spoil(muslFs(), path, GROUP_WRITE(dir));
      const { r, runs } = await readOver({ fs, libc: "musl" });
      assertOpen(r, path, dir, program);
      assert.equal(runs.length, ran, JSON.stringify(runs.map((x) => x.argv)));
    });
  }

  test("an open musl loader: no run at all", async () => {
    const fs = spoil(muslFs(), MUSL_LOADER, { mode: 0o100757 });
    const { r, runs } = await readOver({ fs, libc: "musl" });
    assert.equal(judgeProgramPaths(entriesOf(r))?.code, "uid-program-writable");
    assert.deepEqual(runs, []);
  });

  const PATH_FILE = "/etc/ld-musl-x86_64.path";
  const withPathFile = (over: Spoil = {}): Fake => ({
    libc: "musl",
    fs: {
      ...muslFs(),
      [PATH_FILE]: { ...f(), ...over },
      "/opt": d(),
      "/opt/a": d(),
      "/opt/b": d(),
      "/opt/c": d(),
      "/usr/local/lib": { uid: 0, mode: 0o040777 },
    },
    texts: { [PATH_FILE]: "/opt/a:/opt/b\n/opt/missing\n/opt/c\n/lib:/usr/lib\n" },
  });
  test("musl: the path file is open to its group", async () => {
    const { r, runs } = await readOver(withPathFile(GROUP_WRITE(false)));
    assertOpen(r, PATH_FILE, false, PATH_FILE);
    assert.equal(runs.length, 0);
  });
  test("musl: with a path file its directories are checked and the defaults it omits are not", async () => {
    const { r } = await readOver(withPathFile());
    const paths = pathsOf(r);
    for (const p of [PATH_FILE, "/opt/a", "/opt/b", "/opt/c"]) assert.ok(paths.includes(p), p);
    assert.equal(paths.includes("/usr/local/lib"), false);
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  });
  for (const dir of ["/opt/a", "/opt/b", "/opt/c"]) {
    test(`musl: ${dir} from the path file is open to its group`, async () => {
      const o = withPathFile();
      const { r, runs } = await readOver({ ...o, fs: spoil(o.fs, dir, GROUP_WRITE(true)) });
      assertOpen(r, dir, true, undefined);
      assert.equal(runs.length, 0);
    });
  }
});

describe("readProgramPaths gives unlisted when a list cannot be had", () => {
  const results: [string, Partial<RunResult> | string, string][] = [
    ["a non-zero exit", { status: 1 }, "exit 1"],
    ["a signal", { status: null, signal: "SIGSEGV" }, "signal SIGSEGV"],
    ["a timeout", { status: null, signal: "SIGKILL", timedOut: true }, "timed out"],
    ["a program that ran and printed its version", "env 9.1\n", "the output is not a list"],
    ["no output", "", "the output is not a list"],
  ];
  for (const [what, result, status] of results) {
    test(`${what}: the status, never the output, and no further run`, async () => {
      const { r, runs } = await readOver({
        fs: glibcFs(),
        libc: "glibc",
        run: (p) => (p === "/usr/bin/env" ? result : undefined),
      });
      assert.deepEqual(r, { k: "unlisted", program: "/usr/bin/env", status });
      assert.equal(runs.length, 3);
    });
  }
  test("a run that cannot be spawned", async () => {
    const { r } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      run: () => {
        throw errno("ENOEXEC");
      },
    });
    assert.deepEqual(r, { k: "unlisted", program: SETPRIV, status: "spawn failed ENOEXEC" });
  });
  test("output that fills the bound is no list: it may be cut", async () => {
    const line = "\t/lib64/ld-linux-x86-64.so.2 (0x1)\n";
    const { r } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      run: (_, max) => {
        const before = line.repeat(Math.floor(max / line.length) - 1);
        // The last address is padded so the text is whole lines of exactly max bytes.
        const last = line.replace("0x1", `0x${"1".repeat(max - before.length - line.length + 1)}`);
        assert.equal((before + last).length, max);
        return before + last;
      },
    });
    assert.equal(r.k, "unlisted", JSON.stringify(r).slice(0, 200));
  });
  test("a list cut at the end of a line is too long, though what was kept parses", async () => {
    const line = "\t/lib64/ld-linux-x86-64.so.2 (0x1)\n";
    let kept = "";
    const { r } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      run: (_, max) => {
        const n = Math.floor(max / line.length);
        // What a bounded reader keeps of a longer list: max bytes, ending with a whole line.
        kept =
          line.replace("0x1", `0x${"1".repeat(max - n * line.length + 1)}`) + line.repeat(n - 1);
        return kept;
      },
    });
    assert.notEqual(parseLoadList(kept), undefined, "the control: what was kept parses");
    assert.deepEqual(r, { k: "unlisted", program: SETPRIV, status: "the output is too long" });
  });
  test("a program that is not there is absent, and is not run", async () => {
    const fs = glibcFs();
    delete fs["/usr/bin/env"];
    const { r, runs } = await readOver({ fs, libc: "glibc" });
    assert.deepEqual(r, { k: "unlisted", program: "/usr/bin/env", status: "absent" });
    assert.equal(runs.length, 2);
  });
  test("cat in neither directory is absent", async () => {
    const fs = glibcFs();
    delete fs["/usr/bin/cat"];
    const { r } = await readOver({ fs, libc: "glibc" });
    assert.equal(r.k, "unlisted", JSON.stringify(r));
    const u = r as Extract<ProgramReading, { k: "unlisted" }>;
    assert.match(u.program, /\/cat$/);
    assert.equal(u.status, "absent");
  });
});

describe("readProgramPaths follows links and reports what it cannot read", () => {
  // chain0 -> chain1 -> ... -> a file, listed by setpriv; no other link is on the way.
  const chained = (links: number): Fake => {
    const fs = glibcFs();
    for (let n = 0; n < links; n++) fs[`${GNU}/chain${String(n)}`] = l(`chain${String(n + 1)}`);
    fs[`${GNU}/chain${String(links)}`] = f();
    return {
      fs,
      libc: "glibc",
      run: (p) => (p === SETPRIV ? `\t${GNU}/chain0 (0x1)\n` : undefined),
    };
  };
  test("40 links are followed", async () => {
    const { r } = await readOver(chained(40));
    assert.ok(pathsOf(r).includes(`${GNU}/chain40`));
  });
  test("41 links are unreadable with ELOOP", async () => {
    const { r } = await readOver(chained(41));
    assert.equal(r.k, "unreadable", JSON.stringify(r).slice(0, 200));
    assert.equal((r as Extract<ProgramReading, { k: "unreadable" }>).errno, "ELOOP");
  });
  test("an absolute link restarts at / and the directories of its target are checked", async () => {
    const fs: Record<string, Entry> = {
      ...glibcFs(),
      "/usr/bin/env": l("/opt/x/env"),
      "/opt": d(),
      "/opt/x": { uid: 0, mode: 0o040775 },
      "/opt/x/env": f(),
    };
    const { r, runs } = await readOver({ fs, libc: "glibc" });
    assertOpen(r, "/opt/x", true, "/usr/bin/env");
    assert.equal(runs.length, 2, "env's own listing never ran");
  });
  test("an lstat that fails is unreadable at that path", async () => {
    const { r, runs } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      lstatErrno: { "/etc/ld.so.cache": "EACCES" },
    });
    assert.deepEqual(r, { k: "unreadable", path: "/etc/ld.so.cache", errno: "EACCES" });
    assert.equal(runs.length, 0);
  });
  test("an unreadable /proc/self/maps runs nothing: which loader lists is not known", async () => {
    const { r, runs } = await readOver({ fs: glibcFs(), libc: "glibc", mapsErrno: "EACCES" });
    assert.deepEqual(r, { k: "unreadable", path: "/proc/self/maps", errno: "EACCES" });
    assert.equal(runs.length, 0);
  });
});

// ---- what is no list, no loader or no program ------------------------------------------------------------------------

const mapped = (path: string, tail = ""): string =>
  `7f4cafb85000-7f4cafbd0000 r-xp 00000000 fd:00 1                          ${path}${tail}\n`;
const GLIBC_LOADER = `${GNU}/ld-linux-x86-64.so.2`;

test("a listing with anything on stderr is no list, and the refusal has none of it", async () => {
  const { r, runs } = await readOver({
    fs: glibcFs(),
    libc: "glibc",
    run: (p) =>
      p === "/usr/bin/env"
        ? { stderr: "ERROR: ld.so: object '/x.so' cannot be preloaded: ignored.\n" }
        : undefined,
  });
  assert.deepEqual(r, {
    k: "unlisted",
    program: "/usr/bin/env",
    status: "the loader reported a problem",
  });
  assert.equal(runs.length, 3);
});

describe("glibc: the mapped loader is judged before any program runs", () => {
  for (const name of [
    "ld-linux-x86-64.so.2",
    "ld-linux.so.2",
    "ld-linux-aarch64.so.1",
    "ld-linux-riscv64-lp64d.so.1",
    "ld64.so.2",
    "ld.so.1",
  ]) {
    test(`an open ${name}: no run at all`, async () => {
      const path = `/usr/lib/${name}`;
      const fs = { ...glibcFs(), [path]: { uid: 0, mode: 0o100775 } };
      const { r, runs } = await readOver({ fs, libc: "glibc", maps: mapped(path) });
      assertOpen(r, path, false, path);
      assert.deepEqual(runs, []);
    });
  }
  test("a closed one is entered and passes", async () => {
    const { r, runs } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      maps: mapped(GLIBC_LOADER),
    });
    assert.ok(entriesOf(r).some((e) => e.program === GLIBC_LOADER && e.path === GLIBC_LOADER));
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.equal(runs.length, 5);
  });
  test("a library with a like name is not taken for the loader", async () => {
    const maps = mapped("/usr/lib/libld.so.1") + mapped("/opt/ld.so.d/x.so");
    const { r, runs } = await readOver({ fs: glibcFs(), libc: "glibc", maps });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.equal(runs.length, 5);
  });
});

describe("a loader that maps cannot vouch for", () => {
  const replaced: [Fake["libc"], () => Record<string, Entry>, string][] = [
    ["glibc", glibcFs, GLIBC_LOADER],
    ["musl", muslFs, MUSL_LOADER],
  ];
  for (const [libc, fs, path] of replaced) {
    test(`${libc}: a replaced loader file is unlisted, and nothing runs`, async () => {
      const maps = mapped(path, " (deleted)");
      const { r, runs } = await readOver({ fs: fs(), libc, maps });
      assert.deepEqual(r, { k: "unlisted", program: path, status: "the loader file was replaced" });
      assert.deepEqual(runs, []);
    });
  }
  test("musl under another file name never passes: its programs print no list", async () => {
    const { io, runs } = fake({ fs: muslFs(), libc: "musl", maps: mapped("/usr/lib/libc.so") });
    // Such a loader ignores the variable, so the program runs and prints what it prints.
    const r = await readProgramPaths(SETPRIV_BIN, {
      ...io,
      run: async (argv, limits) => ({
        ...(await io.run(argv, limits)),
        stdout: "setpriv from util-linux 2.42\n",
      }),
    });
    assert.deepEqual(r, {
      k: "unlisted",
      program: SETPRIV_BIN,
      status: "the output is not a list",
    });
    assert.equal(runs.length, 1);
  });
});

describe("each program is an ELF file", () => {
  const programs: [string, string, number][] = [
    [SETPRIV, SETPRIV, 0],
    ["/bin/sh", "/bin/sh", 1],
    ["/usr/bin/env", "/usr/bin/env", 2],
    ["/usr/bin/cat", "/usr/bin/cat", 3],
    ["/usr/bin/readlink", "/usr/bin/readlink", 4],
  ];
  for (const [path, program, ran] of programs) {
    test(`${program} that is a script is unlisted and not run`, async () => {
      const { r, runs } = await readOver({
        fs: glibcFs(),
        libc: "glibc",
        heads: { [path]: "#!/b" },
      });
      assert.deepEqual(r, { k: "unlisted", program, status: "not an ELF program" });
      assert.equal(runs.length, ran);
    });
  }
  test("a file shorter than the magic number is not an ELF program", async () => {
    const { r } = await readOver({ fs: glibcFs(), libc: "glibc", heads: { [SETPRIV]: "\x7fEL" } });
    assert.deepEqual(r, { k: "unlisted", program: SETPRIV, status: "not an ELF program" });
  });
  test("a read that fails is unreadable, and nothing runs", async () => {
    const { r, runs } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      headErrno: { [SETPRIV]: "EACCES" },
    });
    assert.deepEqual(r, { k: "unreadable", path: SETPRIV, errno: "EACCES" });
    assert.equal(runs.length, 0);
  });
  test("an open program is named before it is read", async () => {
    const { r } = await readOver({
      fs: spoil(glibcFs(), SETPRIV, GROUP_WRITE(false)),
      libc: "glibc",
      headErrno: { [SETPRIV]: "EACCES" },
    });
    assertOpen(r, SETPRIV, false, SETPRIV);
  });
});

test("a list line that names an absolute path twice over gives both", () => {
  assert.deepEqual(parseLoadList("\t/a => /b (0x1)\n"), ["/a", "/b"]);
});
test("only the kernel's own objects are skipped, not any linux- line", () => {
  for (const line of ["\tlinux-other.so.1 (0x1)\n", "\tlinux-vdso.so.2 => (0x1)\n"]) {
    assert.equal(parseLoadList(line + LOADER), undefined, line);
  }
});

describe("what cannot be judged is refused", () => {
  test("a listed file that is not there", async () => {
    const { r } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      run: (p) => (p === SETPRIV ? "\t/usr/lib/gone.so (0x1)\n" : undefined),
    });
    assert.deepEqual(r, { k: "unreadable", path: "/usr/lib/gone.so", errno: "ENOENT" });
  });
  test("a musl path file that is there and cannot be read", async () => {
    const path = "/etc/ld-musl-x86_64.path";
    const { r, runs } = await readOver({
      fs: { ...muslFs(), [path]: f() },
      libc: "musl",
      readErrno: { [path]: "EACCES" },
    });
    assert.deepEqual(r, { k: "unreadable", path, errno: "EACCES" });
    assert.equal(runs.length, 0);
  });
  test("a musl search directory that is not absolute", async () => {
    const path = "/etc/ld-musl-x86_64.path";
    const { r, runs } = await readOver({
      fs: { ...muslFs(), [path]: f() },
      libc: "musl",
      texts: { [path]: "/lib\nlib\n" },
    });
    assert.deepEqual(r, {
      k: "unlisted",
      program: path,
      status: "a search directory is not an absolute path",
    });
    assert.equal(runs.length, 0);
  });
  test("ENOTDIR is not absent", async () => {
    const { r, runs } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      lstatErrno: { "/etc/ld.so.preload": "ENOTDIR" },
    });
    assert.deepEqual(r, { k: "unreadable", path: "/etc/ld.so.preload", errno: "ENOTDIR" });
    assert.equal(runs.length, 0);
  });
  test("a /usr/bin/cat that cannot be read is not passed over for /bin/cat", async () => {
    const { r } = await readOver({
      fs: muslFs(),
      libc: "musl",
      lstatErrno: { "/usr/bin/cat": "EACCES" },
    });
    assert.deepEqual(r, { k: "unreadable", path: "/usr/bin/cat", errno: "EACCES" });
  });
});

const ORDINARY =
  LINUX || (process.getuid?.() === 0 ? "the test is uid 0; it reads as an ordinary user" : false);

test("this machine: the real io reads all five programs", { skip: ORDINARY }, async () => {
  const setpriv = existsSync(SETPRIV) ? SETPRIV : SETPRIV_BIN;
  const r = await readProgramPaths(setpriv);
  const programs = new Set(entriesOf(r).map((e) => e.program));
  // An early stop at an open path is "ok" too, so every program must have been reached.
  for (const name of ["setpriv", "sh", "env", "cat", "readlink"]) {
    assert.ok(
      [...programs].some((p) => p.endsWith(`/${name}`)),
      `${name}: ${[...programs].join()}`,
    );
  }
});
