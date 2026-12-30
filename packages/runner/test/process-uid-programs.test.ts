// What setpriv, /bin/sh, env, cat and readlink load is checked before anything runs with the host's capabilities (ADR
// 0024). The file system and the runs are fakes, but for the tests of this machine at the end, which read it as an ordinary user.
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { describe, test } from "node:test";
import { realProbeIo } from "../src/node/process/bubblewrap.ts";
import { MAX_FILE_BYTES } from "../src/node/process/readings.ts";
import { type ProgramIo, type ProgramReading, readProgramPaths } from "../src/node/process/uid.ts";
import {
  judgeProgramPaths,
  type ProgramPath,
  parseLoadList,
  parseNsswitch,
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
  "/etc/nsswitch.conf": f(),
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
  [`${GNU}/libnss_files.so.2`]: f(),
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
  // Replaces the listing of one account module, the run with LD_PRELOAD.
  module?: (service: string, maxBytes: number) => Partial<RunResult> | string | undefined;
  readdirErrno?: Record<string, string>;
  // process.arch as the reader sees it.
  arch?: string;
};
const NSSWITCH = "/etc/nsswitch.conf";
const CACHE = "/etc/ld.so.cache";
const moduleOf = (service: string): string => `libnss_${service}.so.2`;
const moduleLine = (service: string): string =>
  `\t${moduleOf(service)} => /lib/x86_64-linux-gnu/${moduleOf(service)} (0x00007f6001200000)\n`;
const moduleList = (service: string): string => GLIBC_SETPRIV + moduleLine(service);
const nss = (...services: string[]): Record<string, string> => ({
  [NSSWITCH]: `passwd: ${services.join(" ")}\ngroup: ${services.join(" ")}\n`,
});
const errno = (code: string): Error => Object.assign(new Error(code), { code });
const MAPS = {
  glibc: "7f6001057000-7f600125c000 r-xp 00000000 fd:00 1 /usr/lib/x86_64-linux-gnu/libc.so.6\n",
  musl: `7f4cafb85000-7f4cafbd0000 r-xp 00000000 fd:00 1 ${MUSL_LOADER}\n`,
};

function fake(o: Fake): { io: ProgramIo; runs: Run[] } {
  const runs: Run[] = [];
  // The file system follows the links on the way to a path, so this does too.
  const real = (path: string): string => {
    const todo = path.split("/").slice(1).reverse();
    let dir = "";
    for (let links = 0; todo.length > 0; ) {
      const name = todo.pop();
      if (name === "..") {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        continue;
      }
      const next = `${dir}/${name}`;
      const target = o.fs[next]?.target;
      if (target !== undefined && todo.length > 0 && links++ < 40) {
        if (target.startsWith("/")) dir = "";
        todo.push(
          ...target
            .split("/")
            .filter((p) => p !== "")
            .reverse(),
        );
      } else dir = next;
    }
    return dir || "/";
  };
  const at = (asked: string): Entry => {
    const path = real(asked);
    const code = o.lstatErrno?.[path];
    if (code !== undefined) throw errno(code);
    const e = o.fs[path];
    if (e !== undefined) return e;
    // Below a regular file the kernel gives ENOTDIR.
    for (let up = path; up.lastIndexOf("/") > 0; ) {
      up = up.slice(0, up.lastIndexOf("/"));
      const above = o.fs[up];
      if (above === undefined) continue;
      if ((above.mode & 0o170000) === 0o100000) throw errno("ENOTDIR");
      break;
    }
    throw errno("ENOENT");
  };
  const io: ProgramIo = {
    arch: o.arch ?? "x64",
    readdir: (asked) => {
      // The directory itself is opened, so a link as the last name is followed too.
      let path = real(asked);
      const target = o.fs[path]?.target;
      if (target !== undefined) path = real(new URL(target, `file://${path}`).pathname);
      const code = o.readdirErrno?.[path];
      if (code !== undefined) throw errno(code);
      if ((at(path).mode & 0o170000) !== 0o040000) throw errno("ENOTDIR");
      return Object.keys(o.fs)
        .filter((p) => p !== path && p.slice(0, p.lastIndexOf("/")) === path)
        .map((p) => p.slice(path.length + 1));
    },
    lstat: (path) => {
      const { uid, mode } = at(path);
      return { uid, mode };
    },
    readlink: (path) => {
      const { target } = at(path);
      if (target === undefined) throw errno("EINVAL");
      return target;
    },
    readFile: (path, maxBytes) => {
      if (path === "/proc/self/maps") {
        if (o.mapsErrno !== undefined) throw errno(o.mapsErrno);
        return o.maps ?? MAPS[o.libc];
      }
      const code = o.readErrno?.[path];
      if (code !== undefined) throw errno(code);
      const text =
        o.texts?.[path] ??
        (path === NSSWITCH && o.fs[path] !== undefined ? nss("files")[path] : undefined);
      if (text === undefined) throw errno("ENOENT");
      // The real reader refuses a file over its bound: the default one, or the caller's in bytes.
      const bytes = Buffer.byteLength(text, maxBytes === undefined ? "utf8" : "latin1");
      if (bytes > (maxBytes ?? MAX_FILE_BYTES)) throw errno("EFBIG");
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
      const preload = limits.env.LD_PRELOAD;
      const base = { status: 0, signal: null, timedOut: false, stderr: "" };
      if (preload !== undefined) {
        const service = /^libnss_(.*)\.so\.2$/.exec(preload)?.[1] ?? "";
        const over = o.module?.(service, limits.maxBytes);
        const stdout = moduleList(service);
        return typeof over === "string" ? { ...base, stdout: over } : { ...base, stdout, ...over };
      }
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
      return typeof over === "string"
        ? { ...base, stdout: over }
        : { ...base, stdout: list, ...over };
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
  "/etc/nsswitch.conf",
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
  `${GNU}/libnss_files.so.2`,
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
      `${NSSWITCH} ${NSSWITCH}`,
      `libnss_files.so.2 ${GNU}/libnss_files.so.2`,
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
      { argv: [SETPRIV, "--version"], env: { ...env, LD_PRELOAD: "libnss_files.so.2" } },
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
  // A search directory is read before the programs, so it is named for one of them.
  const SEARCH = /^(?:\/usr)?\/lib(?:64)?(?:\/x86_64-linux-gnu)?$/;
  // The path, the program named for it, and how many listings ran before it was found.
  const glibc: [string, boolean, string | RegExp, number][] = [
    ["/etc/ld.so.cache", false, "/etc/ld.so.cache", 0],
    ["/etc", true, "/etc/ld.so.cache", 0],
    ["/", true, "/etc/ld.so.cache", 0],
    ["/usr", true, SEARCH, 0],
    ["/usr/bin", true, SETPRIV, 0],
    [SETPRIV, false, SETPRIV, 0],
    ["/usr/lib", true, SEARCH, 0],
    [GNU, true, SEARCH, 0],
    [`${GNU}/libcap-ng.so.0.0.0`, false, SETPRIV, 1],
    [`${GNU}/libc.so.6`, false, SETPRIV, 1],
    [`${GNU}/ld-linux-x86-64.so.2`, false, SETPRIV, 1],
    // It holds nothing but the loader's link.
    ["/usr/lib64", true, SEARCH, 0],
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
      if (typeof program === "string") assertOpen(r, path, dir, program);
      else {
        assertOpen(r, path, dir, undefined);
        const found = judgeProgramPaths(entriesOf(r))?.values as { program: string };
        assert.match(found.program, program);
      }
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

// A position-independent static program gets such a list from the loader.
test("musl: a list that is the loader alone passes", async () => {
  const { r, runs } = await readOver({
    fs: muslFs(),
    libc: "musl",
    run: (p) => (p === "/usr/bin/env" ? `\t${MUSL_LOADER} (0x7f4cafb85000)\n` : undefined),
  });
  assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  assert.equal(runs.length, 5);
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
    "ld-2.31.so",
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
    assert.equal(runs.length, 6);
  });
  test("a library with a like name is not taken for the loader", async () => {
    const maps = mapped("/usr/lib/libld.so.1") + mapped("/opt/ld.so.d/x.so");
    // Open, so that one taken for the loader is refused.
    const open: Entry = { uid: 0, mode: 0o100775 };
    const fs = {
      ...glibcFs(),
      "/usr/lib/libld.so.1": open,
      "/opt": d(),
      "/opt/ld.so.d": d(),
      "/opt/ld.so.d/x.so": open,
    };
    const { r, runs } = await readOver({ fs, libc: "glibc", maps });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.equal(runs.length, 6);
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

// ---- the account modules (glibc) -------------------------------------------------------------------------------------

describe("parseNsswitch", () => {
  const same: [string, string, string[]][] = [
    ["a Debian file", "passwd: files\ngroup: files\nhosts: files dns\n", ["files"]],
    [
      "each service once, over all four databases, in order",
      "passwd: compat sss\ngroup: sss ldap\npasswd_compat: nis\ngroup_compat: nisplus nis\n",
      ["compat", "sss", "ldap", "nis", "nisplus"],
    ],
    [
      "comments: the words after # count too",
      "# passwd: a\npasswd: files # sss\ngroup: files#ldap\n",
      ["files", "sss"],
    ],
    [
      "a bracket of another kind after #",
      "passwd: files # (old) sss\ngroup: files\n",
      ["files", "sss"],
    ],
    [
      "an unclosed [ after # ends the reading of that line",
      "passwd: files # sss [ ldap\ngroup: files\n",
      ["files", "sss"],
    ],
    [
      "action lists, with spaces in them",
      "passwd: files [NOTFOUND=return] sss\ngroup: files [ !UNAVAIL = return SUCCESS=merge ] ldap\n",
      ["files", "sss", "ldap"],
    ],
    [
      "an action list that touches its service",
      "passwd: a[SUCCESS=merge]b\ngroup: a\n",
      ["a", "b"],
    ],
    ["tabs and a leading space", " \tpasswd:\tfiles\tsss\n  group: files\n", ["files", "sss"]],
    ["every plain character", "passwd: A-z_0-9\ngroup: A-z_0-9\n", ["A-z_0-9"]],
    [
      "other databases, however they read",
      "passwd: files\ngroup: files\nshadow: nis\nPasswd: a\npasswd_x: b\nmypasswd: c\nhosts: a/b [\n",
      ["files"],
    ],
    ["CRLF line ends", "passwd: files\r\ngroup: files\r\n", ["files"]],
    [
      "any white space between services",
      "passwd: files\rsss\vldap\fsystemd\ngroup:\vfiles\n",
      ["files", "sss", "ldap", "systemd"],
    ],
  ];
  for (const [what, text, want] of same) {
    test(what, () => {
      assert.deepEqual(parseNsswitch(text), want);
    });
  }
  // Where an added service comes in the order is not fixed, so these compare sorted.
  const added: [string, string, string[]][] = [
    [
      "a closed action list before a comment hides no service after it",
      "passwd: files [NOTFOUND=return] # sss\ngroup: files\n",
      ["files", "sss"],
    ],
    [
      "passwd: compat with no passwd_compat line adds nis",
      "passwd: compat\ngroup: files\n",
      ["compat", "files", "nis"],
    ],
    [
      "group: compat with no group_compat line adds nis",
      "passwd: files\ngroup: compat\n",
      ["compat", "files", "nis"],
    ],
    [
      "a passwd_compat line names the source in place of nis",
      "passwd: compat\ngroup: files\npasswd_compat: sss\n",
      ["compat", "files", "sss"],
    ],
    [
      "a group_compat line names the source in place of nis",
      "passwd: files\ngroup: compat\ngroup_compat: sss\n",
      ["compat", "files", "sss"],
    ],
    [
      "a group_compat line says nothing of passwd",
      "passwd: compat\ngroup: files\ngroup_compat: sss\n",
      ["compat", "files", "nis", "sss"],
    ],
    [
      "a passwd_compat line says nothing of group",
      "passwd: files\ngroup: compat\npasswd_compat: sss\n",
      ["compat", "files", "nis", "sss"],
    ],
    [
      "no passwd line adds files, compat and nis",
      "group: sss\n",
      ["compat", "files", "nis", "sss"],
    ],
    [
      "no group line adds files, compat and nis",
      "passwd: sss\n",
      ["compat", "files", "nis", "sss"],
    ],
    ["neither line adds files, compat and nis", "hosts: dns\n", ["compat", "files", "nis"]],
    [
      "no passwd line but a passwd_compat line adds no nis",
      "group: sss\npasswd_compat: ldap\n",
      ["compat", "files", "ldap", "sss"],
    ],
    [
      "only the compat lines",
      "passwd_compat: sss\ngroup_compat: sss\n",
      ["compat", "files", "sss"],
    ],
    [
      "compat named only after # adds nis",
      "passwd: files # compat\ngroup: files\n",
      ["compat", "files", "nis"],
    ],
    [
      "a passwd_compat line with no service is no line",
      "passwd: compat\ngroup: files\npasswd_compat:\n",
      ["compat", "files", "nis"],
    ],
    [
      "a passwd_compat line with a service only after # is no line, and the service counts",
      "passwd: compat\ngroup: files\npasswd_compat: # sss\n",
      ["compat", "files", "nis", "sss"],
    ],
    ["an empty passwd line is no line", "passwd:\ngroup: files\n", ["compat", "files", "nis"]],
    [
      "a passwd_compat line with no newline at its end is read and is not",
      "passwd: compat\ngroup: files\npasswd_compat: sss",
      ["compat", "files", "nis", "sss"],
    ],
    [
      "a passwd line with no newline at its end is read and is not",
      "group: files\npasswd: sss",
      ["compat", "files", "nis", "sss"],
    ],
    [
      "tabs, a leading space and a group line with no newline at its end",
      " \tpasswd:\tfiles\tsss\n  group: files",
      ["compat", "files", "nis", "sss"],
    ],
  ];
  for (const [what, text, want] of added) {
    test(what, () => {
      const got = parseNsswitch(text);
      assert.ok(Array.isArray(got), JSON.stringify(got));
      assert.deepEqual([...got].sort(), want);
    });
  }
  test("lines that both exist and name no compat add nothing", () => {
    assert.deepEqual(parseNsswitch("passwd: sss\ngroup: sss\n"), ["sss"]);
  });
});

describe("an nsswitch.conf that cannot be read as plain words is unlisted", () => {
  const NOT_PLAIN = "a service name is not a plain word";
  const OPEN_LIST = "an action list does not end";
  const bad: [string, string, string][] = [
    ["a path", "passwd: files ../x\ngroup: files\n", NOT_PLAIN],
    ["a slash", "passwd: files\ngroup: a/b\n", NOT_PLAIN],
    ["a dot", "passwd: files\ngroup: files\npasswd_compat: a.so\n", NOT_PLAIN],
    ["a stray ]", "passwd: files]\ngroup: files\n", NOT_PLAIN],
    ["an open action list", "passwd: files [NOTFOUND=return\ngroup: files\n", OPEN_LIST],
    ["a list closed only on the next line", "passwd: files\ngroup: files [a\n=b]\n", OPEN_LIST],
    ["a last line with no newline", "passwd: files\ngroup: a/b", NOT_PLAIN],
  ];
  for (const [what, text, status] of bad) {
    test(`${what}: the parser gives no list, and the reading none of the text`, async () => {
      assert.equal(Array.isArray(parseNsswitch(text)), false);
      const { r } = await readOver({ fs: glibcFs(), libc: "glibc", texts: { [NSSWITCH]: text } });
      assert.deepEqual(r, { k: "unlisted", program: NSSWITCH, status });
    });
  }
});

const preloads = (runs: Run[]): string[] =>
  runs.flatMap((x) => (x.env.LD_PRELOAD === undefined ? [] : [x.env.LD_PRELOAD]));

describe("glibc: /etc/nsswitch.conf is absent or closed", () => {
  test("open to its group: nothing runs", async () => {
    const fs = spoil(glibcFs(), NSSWITCH, GROUP_WRITE(false));
    const { r, runs } = await readOver({ fs, libc: "glibc" });
    assertOpen(r, NSSWITCH, false, NSSWITCH);
    assert.deepEqual(runs, []);
  });
  test("a link to an open file is followed", async () => {
    const fs = {
      ...glibcFs(),
      [NSSWITCH]: l("/opt/nss"),
      "/opt": d(),
      "/opt/nss": { uid: 0, mode: 0o100775 },
    };
    const { r, runs } = await readOver({ fs, libc: "glibc", texts: nss("files") });
    assertOpen(r, "/opt/nss", false, NSSWITCH);
    assert.deepEqual(runs, []);
  });
  const compatFs = (): Record<string, Entry> => ({
    ...glibcFs(),
    [`${GNU}/libnss_compat.so.2`]: f(),
    [`${GNU}/libnss_nis.so.2`]: f(),
  });
  const ASKED = ["compat", "files", "nis"].map(moduleOf);
  test("a missing file means files, compat and nis", async () => {
    const fs = compatFs();
    delete fs[NSSWITCH];
    const { r, runs } = await readOver({ fs, libc: "glibc" });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.equal(pathsOf(r).includes(NSSWITCH), false);
    assert.deepEqual(preloads(runs).sort(), ASKED);
  });
  const COMPAT = { [NSSWITCH]: "passwd: compat\ngroup: files\n" };
  test("compat asks for its module and for nis's", async () => {
    const { r, runs } = await readOver({ fs: compatFs(), libc: "glibc", texts: COMPAT });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.deepEqual(preloads(runs).sort(), ASKED);
  });
  test("compat's default source, open to its group, is refused", async () => {
    const path = `${GNU}/libnss_nis.so.2`;
    const fs = spoil(compatFs(), path, GROUP_WRITE(false));
    const { r } = await readOver({ fs, libc: "glibc", texts: COMPAT });
    assertOpen(r, path, false, moduleOf("nis"));
  });
  test("a file that cannot be read is unreadable", async () => {
    const { r } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      readErrno: { [NSSWITCH]: "EACCES" },
    });
    assert.deepEqual(r, { k: "unreadable", path: NSSWITCH, errno: "EACCES" });
  });
  test("one run for each service, after the programs, in the file's order", async () => {
    const fs = { ...glibcFs(), [`${GNU}/libnss_systemd.so.2`]: f() };
    const { r, runs } = await readOver({ fs, libc: "glibc", texts: nss("files", "systemd") });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    const env = (s: string) => ({ LD_TRACE_LOADED_OBJECTS: "1", LD_PRELOAD: moduleOf(s) });
    assert.deepEqual(runs.slice(5), [
      { argv: [SETPRIV, "--version"], env: env("files") },
      { argv: [SETPRIV, "--version"], env: env("systemd") },
    ]);
    const keys = entriesOf(r).map((e) => `${e.program} ${e.path}`);
    assert.ok(keys.includes(`libnss_systemd.so.2 ${GNU}/libnss_systemd.so.2`));
  });
  test("an open program is named before any module is listed", async () => {
    const fs = spoil(glibcFs(), "/usr/bin/readlink", GROUP_WRITE(false));
    const { r, runs } = await readOver({ fs, libc: "glibc" });
    assertOpen(r, "/usr/bin/readlink", false, "/usr/bin/readlink");
    assert.deepEqual(preloads(runs), []);
    // The same host with the program closed does list one.
    const healthy = await readOver({ fs: glibcFs(), libc: "glibc" });
    assert.deepEqual(preloads(healthy.runs), ["libnss_files.so.2"]);
  });
});

test("musl reads no nsswitch.conf and lists no module", async () => {
  const fs = { ...muslFs(), [NSSWITCH]: { uid: 0, mode: 0o100777 } };
  const { r, runs } = await readOver({ fs, libc: "musl", texts: { [NSSWITCH]: "passwd: ../x\n" } });
  assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  assert.equal(pathsOf(r).includes(NSSWITCH), false);
  assert.deepEqual(preloads(runs), []);
  assert.equal(runs.length, 5);
});

describe("glibc: what a module loads is judged", () => {
  const systemdFs = (): Record<string, Entry> => ({
    ...glibcFs(),
    [`${GNU}/libnss_systemd.so.2`]: f(),
    [`${GNU}/libgcc_s.so.1`]: f(),
  });
  const systemd = (fs: Record<string, Entry>): Fake => ({
    fs,
    libc: "glibc",
    texts: nss("files", "systemd"),
    module: (s) =>
      s === "systemd"
        ? `${moduleList(s)}\tlibgcc_s.so.1 => /lib/x86_64-linux-gnu/libgcc_s.so.1 (0x1)\n`
        : undefined,
  });
  for (const [path, service] of [
    [`${GNU}/libnss_files.so.2`, "files"],
    [`${GNU}/libnss_systemd.so.2`, "systemd"],
    [`${GNU}/libgcc_s.so.1`, "systemd"],
  ] as const) {
    test(`${path} open to its group is named for ${moduleOf(service)}`, async () => {
      const { r, runs } = await readOver(systemd(spoil(systemdFs(), path, GROUP_WRITE(false))));
      assertOpen(r, path, false, moduleOf(service));
      assert.equal(runs.length, service === "files" ? 6 : 7);
    });
  }
  test("a module named only after #, open to its group, is refused", async () => {
    const path = `${GNU}/libnss_sss.so.2`;
    const fs = spoil({ ...glibcFs(), [path]: f() }, path, GROUP_WRITE(false));
    const texts = { [NSSWITCH]: "passwd: files # sss\ngroup: files\n" };
    const { r } = await readOver({ fs, libc: "glibc", texts });
    assertOpen(r, path, false, moduleOf("sss"));
  });
  test("a directory on the way to a module", async () => {
    const fs = {
      ...glibcFs(),
      "/opt": d(),
      "/opt/sss": { uid: 0, mode: 0o040775 },
      "/opt/sss/libnss_sss.so.2": f(),
    };
    const { r } = await readOver({
      fs,
      libc: "glibc",
      texts: nss("sss"),
      module: () => `${GLIBC_SETPRIV}\tlibnss_sss.so.2 => /opt/sss/libnss_sss.so.2 (0x1)\n`,
    });
    assertOpen(r, "/opt/sss", true, "libnss_sss.so.2");
  });
  test("a listed file that is not there", async () => {
    const { r } = await readOver({ fs: glibcFs(), libc: "glibc", texts: nss("sss") });
    assert.deepEqual(r, {
      k: "unreadable",
      path: "/lib/x86_64-linux-gnu/libnss_sss.so.2",
      errno: "ENOENT",
    });
  });

  const sssFs = (): Record<string, Entry> => ({
    ...glibcFs(),
    [`${GNU}/libnss_sss.so.2`]: f(),
    [`${GNU}/other.so`]: f(),
    [`${GNU}/libnss_sss.so.20`]: f(),
  });
  const counts: [string, string][] = [
    ["the name alone", `\tlibnss_sss.so.2 => /lib/x86_64-linux-gnu/other.so (0x1)\n`],
    ["the file name of a bare path", `\t${GNU}/libnss_sss.so.2 (0x1)\n`],
    ["the file name after another name", `\tx.so => ${GNU}/libnss_sss.so.2 (0x1)\n`],
  ];
  for (const [what, line] of counts) {
    test(`the module is in the list by ${what}`, async () => {
      const { r, runs } = await readOver({
        fs: sssFs(),
        libc: "glibc",
        texts: nss("sss"),
        module: () => GLIBC_SETPRIV + line,
      });
      assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
      assert.ok(entriesOf(r).some((e) => e.program === "libnss_sss.so.2"));
      assert.equal(runs.length, 6);
    });
  }
  const faults: [string, Partial<RunResult> | string, string][] = [
    ["a non-zero exit", { status: 1 }, "exit 1"],
    ["a signal", { status: null, signal: "SIGSEGV" }, "signal SIGSEGV"],
    ["a timeout", { status: null, signal: "SIGKILL", timedOut: true }, "timed out"],
    ["a version text", "setpriv from util-linux 2.42\n", "the output is not a list"],
    ["a list without the module", GLIBC_SETPRIV, "the module is not in the list"],
    [
      "a list with only a like name",
      `${GLIBC_SETPRIV}\t${GNU}/libnss_sss.so.20 (0x1)\n`,
      "the module is not in the list",
    ],
    ["another complaint", { stderr: "something\n" }, "the loader reported a problem"],
  ];
  for (const [what, result, status] of faults) {
    test(`${what} is unlisted under the module's name`, async () => {
      const { r, runs } = await readOver({
        fs: sssFs(),
        libc: "glibc",
        texts: nss("sss", "files"),
        module: () => result,
      });
      assert.deepEqual(r, { k: "unlisted", program: "libnss_sss.so.2", status });
      assert.equal(runs.length, 6, "no later module is listed");
    });
  }
  test("a module run that cannot be spawned", async () => {
    const { r } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      module: () => {
        throw errno("ENOMEM");
      },
    });
    assert.deepEqual(r, {
      k: "unlisted",
      program: "libnss_files.so.2",
      status: "spawn failed ENOMEM",
    });
  });
  test("a module list that fills the bound is too long", async () => {
    const { r } = await readOver({
      fs: glibcFs(),
      libc: "glibc",
      module: (s, max) => {
        const head = moduleLine(s);
        return head + "\t/lib64/ld-linux-x86-64.so.2 (0x1)\n".repeat(Math.ceil(max / 30));
      },
    });
    assert.deepEqual(r, {
      k: "unlisted",
      program: "libnss_files.so.2",
      status: "the output is too long",
    });
  });
});

// ---- a module that is not installed ----------------------------------------------------------------------------------

const SSS = "libnss_sss.so.2";
// glibc's one line for a preload that is not there, measured on glibc 2.44.
const cannotOpen = (name: string): string =>
  `ERROR: ld.so: object '${name}' from LD_PRELOAD cannot be preloaded (cannot open shared object file): ignored.\n`;
const notInstalled = (over: Partial<Fake> = {}, fs = glibcFs()): Fake => ({
  fs,
  libc: "glibc",
  texts: { ...nss("sss", "files"), ...over.texts },
  module: (s) => (s === "sss" ? { stdout: GLIBC_SETPRIV, stderr: cannotOpen(SSS) } : undefined),
  ...(over.readErrno ? { readErrno: over.readErrno } : {}),
  ...(over.lstatErrno ? { lstatErrno: over.lstatErrno } : {}),
});
const NAMED = { k: "unlisted", program: SSS, status: "the module is named but cannot be opened" };

async function assertSkipped(o: Fake): Promise<void> {
  const { r, runs } = await readOver(o);
  assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  assert.equal(
    entriesOf(r).some((e) => e.program === SSS),
    false,
  );
  assert.deepEqual(preloads(runs), [SSS, "libnss_files.so.2"], "the next module is still listed");
}

// A host with /lib and /lib64 as their own directories.
const unmergedFs = (): Record<string, Entry> => ({
  ...glibcFs(),
  "/lib": d(),
  "/lib/x86_64-linux-gnu": d(),
  "/lib/x86_64-linux-gnu/libc.so.6": f(),
  "/lib/x86_64-linux-gnu/libcap-ng.so.0": f(),
  "/lib/x86_64-linux-gnu/libselinux.so.1": f(),
  "/lib/x86_64-linux-gnu/libnss_files.so.2": f(),
  "/lib64": d(),
  "/lib64/ld-linux-x86-64.so.2": f(),
});
const SEARCHED = ["/lib", "/usr/lib", "/lib64", "/usr/lib64", "/lib/x86_64-linux-gnu", GNU];

describe("glibc: a module that is not installed", () => {
  test("is skipped when neither the cache nor a search directory has it", async () => {
    await assertSkipped(notInstalled());
  });
  test("is skipped when the cache holds only other names", async () => {
    await assertSkipped(notInstalled({ texts: { [CACHE]: "\0libnss_ssd.so.2\0libnss_sss.so\0" } }));
  });
  test("is skipped with no cache at all", async () => {
    const fs = glibcFs();
    delete fs[CACHE];
    await assertSkipped(notInstalled({}, fs));
  });
  test("in the cache is refused, however far into it", async () => {
    const cache = `${"\0\xff".repeat(1_000_000)}/opt/x/${SSS}\0`;
    assert.ok(cache.length > MAX_FILE_BYTES, "the cache is over the other files' bound");
    const { r, runs } = await readOver(notInstalled({ texts: { [CACHE]: cache } }));
    assert.deepEqual(r, NAMED);
    assert.equal(runs.length, 6);
  });
  for (const code of ["EFBIG", "EACCES"]) {
    test(`a cache read that fails with ${code} is unreadable`, async () => {
      const { r } = await readOver(notInstalled({ readErrno: { [CACHE]: code } }));
      assert.deepEqual(r, { k: "unreadable", path: CACHE, errno: code });
    });
  }
  for (const dir of SEARCHED) {
    test(`with an entry in ${dir} is refused`, async () => {
      const fs = { ...unmergedFs(), [`${dir}/${SSS}`]: f() };
      assert.deepEqual((await readOver(notInstalled({}, fs))).r, NAMED);
    });
    test(`with an entry under ${dir}/glibc-hwcaps is refused`, async () => {
      const fs = {
        ...unmergedFs(),
        [`${dir}/glibc-hwcaps`]: d(),
        [`${dir}/glibc-hwcaps/x86-64-v3`]: d(),
        [`${dir}/glibc-hwcaps/x86-64-v3/${SSS}`]: f(),
      };
      assert.deepEqual((await readOver(notInstalled({}, fs))).r, NAMED);
    });
  }
  test("with an entry in a legacy subdirectory is refused", async () => {
    const fs = {
      ...glibcFs(),
      "/usr/lib/tls": d(),
      "/usr/lib/tls/x86_64": d(),
      [`/usr/lib/tls/x86_64/${SSS}`]: f(),
    };
    assert.deepEqual((await readOver(notInstalled({}, fs))).r, NAMED);
  });
  test("an entry that is a dangling link is an entry", async () => {
    const fs = { ...glibcFs(), [`/usr/lib/${SSS}`]: l("/nowhere") };
    assert.deepEqual((await readOver(notInstalled({}, fs))).r, NAMED);
  });
  test("an entry that cannot be looked at counts as present", async () => {
    const o = notInstalled({ lstatErrno: { [`/usr/lib64/${SSS}`]: "EACCES" } });
    assert.deepEqual((await readOver(o)).r, NAMED);
  });
  test("ENOTDIR for an entry is no entry", async () => {
    await assertSkipped(notInstalled({ lstatErrno: { [`/usr/lib64/${SSS}`]: "ENOTDIR" } }));
  });
  const others: [string, Partial<RunResult>, string][] = [
    [
      "the line for another object",
      { stderr: cannotOpen("libnss_ldap.so.2") },
      "the loader reported a problem",
    ],
    ["the line twice", { stderr: cannotOpen(SSS).repeat(2) }, "the loader reported a problem"],
    ["more after the line", { stderr: `${cannotOpen(SSS)}x\n` }, "the loader reported a problem"],
    [
      "another reason",
      { stderr: cannotOpen(SSS).replace("cannot open shared object file", "wrong ELF class") },
      "the loader reported a problem",
    ],
    ["the line with exit 1", { stderr: cannotOpen(SSS), status: 1 }, "exit 1"],
  ];
  for (const [what, result, status] of others) {
    test(`${what} skips nothing`, async () => {
      const { r } = await readOver({
        fs: glibcFs(),
        libc: "glibc",
        texts: nss("sss"),
        module: () => ({ stdout: GLIBC_SETPRIV, ...result }),
      });
      assert.deepEqual(r, { k: "unlisted", program: SSS, status });
    });
  }
});

// ---- the loader's search directories ---------------------------------------------------------------------------------

async function assertRefusedUnrun(o: Fake, path: string): Promise<void> {
  const { r, runs } = await readOver(o);
  assertOpen(r, path, true, undefined);
  assert.deepEqual(runs, []);
}
const OPEN_DIR: Entry = { uid: 0, mode: 0o040775 };
const libcAt = (dir: string): string => mapped(`${dir}/libc.so.6`);

describe("glibc: the loader's search directories are judged before any run", () => {
  test("a host with /lib and /lib64 of their own passes, and they are entered", async () => {
    const { r } = await readOver({ fs: unmergedFs(), libc: "glibc" });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    for (const dir of SEARCHED) assert.ok(pathsOf(r).includes(dir), dir);
  });
  for (const dir of SEARCHED) {
    test(`${dir} open to its group`, async () => {
      await assertRefusedUnrun(
        { fs: spoil(unmergedFs(), dir, GROUP_WRITE(true)), libc: "glibc" },
        dir,
      );
    });
  }
  for (const [mappedDir, open] of [
    ["/opt/libc", "/opt/libc"],
    ["/opt/libc", "/usr/opt/libc"],
    ["/usr/opt/libc", "/opt/libc"],
  ] as const) {
    test(`libc mapped from ${mappedDir}: ${open} is searched`, async () => {
      const fs = {
        ...glibcFs(),
        "/opt": d(),
        "/opt/libc": d(),
        "/usr/opt": d(),
        "/usr/opt/libc": d(),
      };
      await assertRefusedUnrun(
        { fs: { ...fs, [open]: OPEN_DIR }, libc: "glibc", maps: libcAt(mappedDir) },
        open,
      );
    });
  }
  test("with no libc mapped there is no such directory", async () => {
    const fs = { ...glibcFs(), "/opt": d(), "/opt/libc": OPEN_DIR };
    const { r } = await readOver({ fs, libc: "glibc", maps: mapped("/opt/libc/libother.so") });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  });
  test("an absent search directory still has the directories passed judged", async () => {
    const fs = { ...glibcFs(), "/opt": OPEN_DIR };
    await assertRefusedUnrun({ fs, libc: "glibc", maps: libcAt("/opt/gone") }, "/opt");
  });
  const hwcaps = (): Record<string, Entry> => ({
    ...glibcFs(),
    "/usr/lib/glibc-hwcaps": d(),
    "/usr/lib/glibc-hwcaps/x86-64-v2": d(),
    "/usr/lib/glibc-hwcaps/x86-64-v3": d(),
  });
  test("closed glibc-hwcaps directories pass and are entered", async () => {
    const { r } = await readOver({ fs: hwcaps(), libc: "glibc" });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.ok(pathsOf(r).includes("/usr/lib/glibc-hwcaps/x86-64-v3"));
  });
  for (const dir of [
    "/usr/lib/glibc-hwcaps",
    "/usr/lib/glibc-hwcaps/x86-64-v2",
    "/usr/lib/glibc-hwcaps/x86-64-v3",
  ]) {
    test(`${dir} open to its group`, async () => {
      await assertRefusedUnrun({ fs: spoil(hwcaps(), dir, GROUP_WRITE(true)), libc: "glibc" }, dir);
    });
  }
  test("a hwcaps directory that is a link is followed", async () => {
    const fs = {
      ...hwcaps(),
      "/usr/lib/glibc-hwcaps/x86-64-v3": l("/opt/hw"),
      "/opt": d(),
      "/opt/hw": OPEN_DIR,
    };
    await assertRefusedUnrun({ fs, libc: "glibc" }, "/opt/hw");
  });
  // Older glibc, 2.36 among them, searches these too.
  const legacy = (): Record<string, Entry> => ({
    ...glibcFs(),
    "/usr/lib/tls": d(),
    "/usr/lib/tls/haswell": d(),
    "/usr/lib/tls/haswell/x86_64": d(),
    "/usr/lib/x86_64": d(),
    "/usr/lib/x86_64/x86_64": d(),
  });
  test("closed legacy subdirectories pass and are entered", async () => {
    const { r } = await readOver({ fs: legacy(), libc: "glibc" });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.ok(pathsOf(r).includes("/usr/lib/tls/haswell/x86_64"));
  });
  for (const dir of [
    "/usr/lib/tls",
    "/usr/lib/tls/haswell",
    "/usr/lib/tls/haswell/x86_64",
    "/usr/lib/x86_64",
    "/usr/lib/x86_64/x86_64",
  ]) {
    test(`an open ${dir} is refused before any run`, async () => {
      await assertRefusedUnrun({ fs: spoil(legacy(), dir, GROUP_WRITE(true)), libc: "glibc" }, dir);
    });
  }
  const LEVELS = ["tls", "x86_64", "haswell", "xeon_phi", "avx512_1", "aarch64", "atomics"];
  for (const name of LEVELS) {
    test(`an open legacy /usr/lib/${name} is refused before any run`, async () => {
      const dir = `/usr/lib/${name}`;
      await assertRefusedUnrun({ fs: { ...glibcFs(), [dir]: OPEN_DIR }, libc: "glibc" }, dir);
    });
  }
  // /usr/lib and closed legacy directories in it, one in another, then `last` in the deepest.
  const nested = (closed: number, last: Entry) => {
    const fs = glibcFs();
    let dir = "/usr/lib";
    for (const name of LEVELS.slice(0, closed)) {
      dir += `/${name}`;
      fs[dir] = d();
    }
    dir += "/atomics";
    fs[dir] = last;
    return { fs, dir };
  };
  test("a legacy directory four levels down is searched", async () => {
    const { fs, dir } = nested(3, OPEN_DIR);
    await assertRefusedUnrun({ fs, libc: "glibc" }, dir);
  });
  test("a fifth legacy level is not entered", async () => {
    const { fs, dir } = nested(4, OPEN_DIR);
    const { r } = await readOver({ fs, libc: "glibc" });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.ok(pathsOf(r).includes(dir.slice(0, dir.lastIndexOf("/"))), "the control: the fourth");
    assert.equal(pathsOf(r).includes(dir), false);
  });
  const notDirectories: [string, Record<string, Entry>][] = [
    ["a file", { "/usr/lib/tls": f() }],
    ["a file open to its group", { "/usr/lib/tls": { uid: 0, mode: 0o100775 } }],
    ["a file below a legacy directory", { "/usr/lib/x86_64": d(), "/usr/lib/x86_64/tls": f() }],
    ["a link to a file", { "/usr/lib/tls": l("/opt/x"), "/opt": d(), "/opt/x": f() }],
  ];
  for (const [what, extra] of notDirectories) {
    test(`${what} with a legacy level's name is not entered or searched`, async () => {
      const { r, runs } = await readOver({ fs: { ...glibcFs(), ...extra }, libc: "glibc" });
      assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
      const files = ["/usr/lib/tls", "/usr/lib/x86_64/tls", "/opt/x"];
      assert.deepEqual(
        pathsOf(r).filter((p) => files.includes(p)),
        [],
      );
      assert.equal(runs.length, 6);
    });
  }
  test("a link to a directory with a legacy level's name is searched", async () => {
    const fs = {
      ...glibcFs(),
      "/usr/lib/tls": l("/opt/tls"),
      "/opt": d(),
      "/opt/tls": d(),
      "/opt/tls/haswell": OPEN_DIR,
    };
    await assertRefusedUnrun({ fs, libc: "glibc" }, "/opt/tls/haswell");
  });
  test("a file in glibc-hwcaps is not a search directory", async () => {
    const fs = { ...hwcaps(), "/usr/lib/glibc-hwcaps/README": { uid: 0, mode: 0o100666 } };
    const { r } = await readOver({ fs, libc: "glibc" });
    assert.ok(pathsOf(r).includes("/usr/lib/glibc-hwcaps"));
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  });
  test("a glibc-hwcaps that cannot be listed is unreadable", async () => {
    const path = "/usr/lib/glibc-hwcaps";
    const o: Fake = { fs: hwcaps(), libc: "glibc", readdirErrno: { [path]: "EACCES" } };
    const { r, runs } = await readOver(o);
    assert.equal(r.k, "unreadable", JSON.stringify(r).slice(0, 200));
    const u = r as Extract<ProgramReading, { k: "unreadable" }>;
    assert.equal(u.errno, "EACCES");
    assert.match(u.path, /^(\/usr)?\/lib\/glibc-hwcaps$/);
    assert.deepEqual(runs, []);
  });
  test("the loader's files come first, then the directories, then nsswitch.conf", async () => {
    const all = spoil(
      spoil(spoil(glibcFs(), CACHE, GROUP_WRITE(false)), "/usr/lib", GROUP_WRITE(true)),
      NSSWITCH,
      GROUP_WRITE(false),
    );
    assertOpen((await readOver({ fs: all, libc: "glibc" })).r, CACHE, false, CACHE);
    const two = spoil(
      spoil(glibcFs(), "/usr/lib", GROUP_WRITE(true)),
      NSSWITCH,
      GROUP_WRITE(false),
    );
    await assertRefusedUnrun({ fs: two, libc: "glibc" }, "/usr/lib");
  });
});

// ---- openSUSE's second nsswitch.conf ---------------------------------------------------------------------------------

const USR_NSSWITCH = "/usr/etc/nsswitch.conf";
describe("glibc: /usr/etc/nsswitch.conf is read where /etc/nsswitch.conf is absent", () => {
  // No /etc/nsswitch.conf; the defaults' modules and sss's are installed.
  const usrFs = (file: Entry = f()): Record<string, Entry> => {
    const fs: Record<string, Entry> = {
      ...glibcFs(),
      "/usr/etc": d(),
      [USR_NSSWITCH]: file,
      [`${GNU}/libnss_compat.so.2`]: f(),
      [`${GNU}/libnss_nis.so.2`]: f(),
      [`${GNU}/libnss_sss.so.2`]: f(),
    };
    delete fs[NSSWITCH];
    return fs;
  };
  const texts = { [USR_NSSWITCH]: "passwd: files sss\ngroup: files\n" };
  const WITH_DEFAULTS = ["compat", "files", "nis", "sss"].map(moduleOf);
  test("its services are asked for beside the defaults, each once", async () => {
    const { r, runs } = await readOver({ fs: usrFs(), libc: "glibc", texts });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.ok(pathsOf(r).includes(USR_NSSWITCH));
    assert.deepEqual(preloads(runs).sort(), WITH_DEFAULTS);
  });
  test("a module that it alone names, open to its group, is refused", async () => {
    const path = `${GNU}/libnss_sss.so.2`;
    const fs = spoil(usrFs(), path, GROUP_WRITE(false));
    const { r } = await readOver({ fs, libc: "glibc", texts });
    assertOpen(r, path, false, moduleOf("sss"));
  });
  test("open to its group: nothing runs", async () => {
    const fs = usrFs({ uid: 0, mode: 0o100775 });
    const { r, runs } = await readOver({ fs, libc: "glibc", texts });
    assertOpen(r, USR_NSSWITCH, false, USR_NSSWITCH);
    assert.deepEqual(runs, []);
  });
  test("one that cannot be read as plain words is unlisted under its own path", async () => {
    const bad = { [USR_NSSWITCH]: "passwd: ../x\n" };
    const { r } = await readOver({ fs: usrFs(), libc: "glibc", texts: bad });
    assert.deepEqual(r, {
      k: "unlisted",
      program: USR_NSSWITCH,
      status: "a service name is not a plain word",
    });
  });
  test("one that cannot be read is unreadable", async () => {
    const readErrno = { [USR_NSSWITCH]: "EACCES" };
    const { r } = await readOver({ fs: usrFs(), libc: "glibc", readErrno });
    assert.deepEqual(r, { k: "unreadable", path: USR_NSSWITCH, errno: "EACCES" });
  });
  for (const [what, text, want] of [
    ["a", "passwd: files\ngroup: files\n", ["files"]],
    ["an empty", "", ["compat", "files", "nis"]],
  ] as const) {
    test(`${what} /etc/nsswitch.conf leaves it unread`, async () => {
      // Open, so that a read of it is refused.
      const fs = { ...usrFs({ uid: 0, mode: 0o100775 }), [NSSWITCH]: f() };
      const o: Fake = { fs, libc: "glibc", texts: { ...texts, [NSSWITCH]: text } };
      const { r, runs } = await readOver(o);
      assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
      assert.equal(pathsOf(r).includes(USR_NSSWITCH), false);
      assert.deepEqual(preloads(runs).sort(), want.map(moduleOf));
    });
  }
});

// ---- musl mapped as libc.so ------------------------------------------------------------------------------------------

describe("musl whose loader is the file named libc.so", () => {
  const LIBC_SO = "/usr/lib/libc.so";
  const libcSo = (over: Partial<Fake> = {}): Fake => ({
    fs: { ...muslFs(), [LIBC_SO]: f() },
    libc: "musl",
    maps: mapped(LIBC_SO),
    ...over,
  });
  test("that file lists every program, with an empty environment", async () => {
    const { r, runs } = await readOver(libcSo());
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.deepEqual(
      runs,
      [SETPRIV_BIN, "/bin/sh", "/usr/bin/env", "/bin/cat", "/usr/bin/readlink"].map((p) => ({
        argv: [LIBC_SO, "--list", p],
        env: {},
      })),
    );
  });
  test("an open one: no run at all", async () => {
    const fs = { ...muslFs(), [LIBC_SO]: { uid: 0, mode: 0o100775 } };
    const { r, runs } = await readOver(libcSo({ fs }));
    assertOpen(r, LIBC_SO, false, LIBC_SO);
    assert.deepEqual(runs, []);
  });
  for (const [arch, name] of [
    ["x64", "x86_64"],
    ["arm64", "aarch64"],
  ] as const) {
    test(`on ${arch} the path file is ld-musl-${name}.path`, async () => {
      const path = `/etc/ld-musl-${name}.path`;
      const fs = { ...muslFs(), [LIBC_SO]: f(), [path]: { uid: 0, mode: 0o100775 } };
      const { r, runs } = await readOver(libcSo({ fs, arch }));
      assertOpen(r, path, false, path);
      assert.deepEqual(runs, []);
    });
  }
  test("another architecture is not known", async () => {
    const { r, runs } = await readOver(libcSo({ arch: "riscv64" }));
    assert.deepEqual(r, {
      k: "unlisted",
      program: LIBC_SO,
      status: "the architecture is not known",
    });
    assert.deepEqual(runs, []);
  });
  test("the usual loader name needs no known architecture", async () => {
    const { r, runs } = await readOver({ fs: muslFs(), libc: "musl", arch: "riscv64" });
    assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
    assert.equal(runs.length, 5);
  });
});

// ---- this machine ----------------------------------------------------------------------------------------------------

const GLIBC_HOST =
  ORDINARY ||
  (/\/libc\.so\.6$/m.test(readFileSync("/proc/self/maps", "utf8")) ? false : "not a glibc host");

test("this machine: the account modules are listed and closed", { skip: GLIBC_HOST }, async () => {
  const setpriv = existsSync(SETPRIV) ? SETPRIV : SETPRIV_BIN;
  const r = await readProgramPaths(setpriv);
  const entries = entriesOf(r);
  const modules = new Set(entries.map((e) => e.program).filter((p) => p.startsWith("libnss_")));
  assert.ok(modules.has("libnss_files.so.2"), `files: ${[...modules].join()}`);
  const text = readFileSync(NSSWITCH, "utf8");
  const installed = (name: string): boolean =>
    [
      "/usr/lib",
      "/usr/lib64",
      `/usr/lib/${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-gnu`,
    ].some((dir) => existsSync(`${dir}/${name}`));
  for (const service of parseNsswitch(text) as string[]) {
    const name = moduleOf(service);
    if (installed(name)) assert.ok(modules.has(name), name);
  }
  assert.equal(judgeProgramPaths(entries), undefined);
});

test("this machine: glibc's own words for a module that is not there", {
  skip: GLIBC_HOST,
}, async () => {
  // The real files and loader, but for a service that nobody provides.
  const io: ProgramIo = {
    arch: process.arch,
    lstat: lstatSync,
    readlink: (path) => readlinkSync(path),
    readdir: (path) => readdirSync(path),
    readFile: (path) =>
      path === NSSWITCH
        ? "passwd: files restactnone\ngroup: files\n"
        : readFileSync(path, path === CACHE ? "latin1" : "utf8"),
    readHead: (path) => readFileSync(path).subarray(0, 4),
    run: realProbeIo.run,
  };
  const asked: string[] = [];
  const r = await readProgramPaths(existsSync(SETPRIV) ? SETPRIV : SETPRIV_BIN, {
    ...io,
    run: (argv, limits) => {
      if (limits.env.LD_PRELOAD !== undefined) asked.push(limits.env.LD_PRELOAD);
      return io.run(argv, limits);
    },
  });
  assert.equal(judgeProgramPaths(entriesOf(r)), undefined);
  assert.deepEqual(asked, ["libnss_files.so.2", "libnss_restactnone.so.2"]);
});
