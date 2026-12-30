// The host side of the uid preset (ADR 0024 sections 7 and 8, slice 6c): the account, id-map, mount and tmp readings the
// pure judges take, the setpriv binary's kind and the option probe. Node-only, so it lives under src/node/ (ADR 0001).
import { type ChildProcess, spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
// The default import: Deno cannot load a module that names getCompileCacheDir.
import nodeModule from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Reading, UidStatics } from "../../process/preconditions.ts";
import {
  parseIdMap,
  parseMountinfoSuper,
  parseStat,
  parseStatus,
  type Status,
} from "../../process/procfs.ts";
import { END_EXIT_GRACE_MS, END_POLL_MS, END_WAIT_MS, judgeEnd } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import {
  type ChainLink,
  HELPER_CAPS,
  helperArgv,
  isClosed,
  judgeIdState,
  LOADER_REPLACED,
  MAX_PROCESSES,
  NSS_PREFIX,
  NSSWITCH,
  type ProgramPath,
  type ProgramReading,
  parseHelperLine,
  parseIdFile,
  parseLoadList,
  parseNsswitch,
  RELATIVE_SEARCH_DIR,
  S_IFDIR,
  S_IFLNK,
  S_IFMT,
  type ScanEntry,
  SETPRIV,
  SETPRIV_BIN,
  type SetprivPath,
  USR_NSSWITCH,
} from "../../process/uid.ts";
import { childEnv, ownMembers } from "../childEnv.ts";
import {
  type BinaryIo,
  type ProbeIo,
  type ProbeRun,
  probeRun,
  readBinaryKind,
  realProbeIo,
} from "./bubblewrap.ts";
import { goneBy, readStatFile, sleepMs, TIMED_OUT, within, withinOrUndefined } from "./end.ts";
import { errnoOf, read, readBounded, readBytes, realIo, type StaticIo } from "./readings.ts";
import type { Spawned } from "./spawn.ts";

/** The files, the directories' owners and modes, and the two directories the readings start from. */
export type UidIo = StaticIo &
  Readonly<{
    /** The canonical path, or a throw whose `code` is an errno string. */
    realpath(path: string): string;
    /** The owner and mode of the path itself (a link is not followed), or a throw as above. */
    lstat(path: string): { uid: number; mode: number };
    tmpdir(): string;
    compileCacheDir(): string | undefined;
  }>;

const realUidIo = (): UidIo => ({
  ...realIo(),
  realpath: realpathSync,
  lstat: lstatSync,
  tmpdir,
  compileCacheDir: nodeModule.getCompileCacheDir,
});

// Each link is the parent of the one before it: the realpath of the directory, then every ancestor up to "/". The path of
// a link is the dirname of the one below, so no ancestor is skipped. The loop stops at "/" and runs at most MAX_DEPTH times.
const MAX_DEPTH = 4096;
// A chain is read by realpath and lstat, so it is never "absent".
type ChainReading = Exclude<Reading<readonly ChainLink[]>, { k: "absent" }>;
// The walk from a first path up to "/" by lstat; a failed read is unreadable at the link that failed when byLink, else at the
// path the caller started from.
function readLinks(
  lstat: UidIo["lstat"],
  first: string,
  origin: string,
  byLink: boolean,
): ChainReading {
  const out: ChainLink[] = [];
  let p = first;
  try {
    if (!p.startsWith("/")) return { k: "malformed", path: origin };
    for (let n = 0; n < MAX_DEPTH; n++) {
      const s = lstat(p);
      out.push({ path: p, uid: s.uid, mode: s.mode });
      if (p === "/") return { k: "ok", v: out };
      p = p.slice(0, p.lastIndexOf("/")) || "/";
    }
    return { k: "malformed", path: origin };
  } catch (e) {
    return { k: "unreadable", path: byLink ? p : origin, errno: errnoOf(e) };
  }
}

function readChain(io: UidIo, dir: string): ChainReading {
  let real: string;
  try {
    real = io.realpath(dir);
  } catch (e) {
    return { k: "unreadable", path: dir, errno: errnoOf(e) };
  }
  return readLinks(io.lstat, real, dir, false);
}

/**
 * The host's readings for the uid preset's judges. Synchronous, once per start. A file that cannot be read or parsed is a
 * reading the evaluator refuses on; an account file that is not there is "absent" and no refusal.
 */
export function readUidStatics(
  range: { uidBase: number; slots: number },
  io: UidIo = realUidIo(),
): UidStatics {
  const cache = io.compileCacheDir();
  return {
    range,
    uidMap: read(io, "/proc/self/uid_map", parseIdMap),
    gidMap: read(io, "/proc/self/gid_map", parseIdMap),
    files: {
      passwd: read(io, "/etc/passwd", (t) => parseIdFile(t, "passwd")),
      group: read(io, "/etc/group", (t) => parseIdFile(t, "group")),
      subuid: read(io, "/etc/subuid", (t) => parseIdFile(t, "subid")),
      subgid: read(io, "/etc/subgid", (t) => parseIdFile(t, "subid")),
    },
    // Every mount at /proc reaches the judge: the list's order does not say which one is on top.
    procMounts: read(io, "/proc/self/mountinfo", (t) =>
      parseMountinfoSuper(t)
        ?.filter((m) => m.point === "/proc")
        .map((m) => ({ point: m.point, fsType: m.fsType, superOptions: m.superOptions })),
    ),
    tmpdir: readChain(io, io.tmpdir()),
    compileCache: cache === undefined ? undefined : readChain(io, cache),
  };
}

/**
 * The path, then each directory above it up to "/", by lstat alone: a link is read as a link and never followed. The
 * proof passes the preset's chosen path; no option reaches it. A failed lstat ends the read there.
 */
export function readSetprivChain(
  io: Pick<UidIo, "lstat"> = realUidIo(),
  path: string = SETPRIV,
): ChainReading {
  return readLinks(io.lstat, path, path, true);
}

/** The kind of setpriv, read as the bubblewrap binary's is, less its set-uid refusal. */
export function readSetprivBinary(
  io: BinaryIo = setprivBinaryIo(SETPRIV),
): Reading<"executable" | "not-regular" | "not-executable"> {
  return readBinaryKind(io);
}

/** readSetprivBinary's real reading of the chosen path. */
export const setprivBinaryIo = (path: SetprivPath): BinaryIo => ({
  path,
  stat: statSync,
  access: accessSync,
});

/**
 * Runs the argv (setpriv's options with --version, so setpriv checks them and exits before any id changes) once.
 * Exit 0 gives the version; any other end is setpriv-options. Never rejects, except for an argv that is not SETPRIV or SETPRIV_BIN,
 * options that start with "--" (none of them a bare "--") and a final "--version" (a TypeError).
 */
export async function probeSetpriv(
  argv: readonly string[],
  io: ProbeIo = realProbeIo,
): Promise<{ ok: true; version: string } | Refusal> {
  // The probe runs with the host's four capabilities. Setpriv runs the command after its options, so an argv that ends in
  // anything but --version, or holds a word that is not an option, would run that command with the ids the options set.
  const last = argv.length - 1;
  const program = argv[0];
  if (
    (program !== SETPRIV && program !== SETPRIV_BIN) ||
    argv[last] !== "--version" ||
    !argv.slice(1, last).every((a) => a.startsWith("--") && a !== "--")
  ) {
    throw new TypeError(
      "restact: the setpriv argv is SETPRIV or SETPRIV_BIN, options that start with --, and --version",
    );
  }
  return probeRun(argv, program, "setpriv-options", io);
}

// ---- what the programs load ---------------------------------------------------------------------------------------

export type { ProgramReading };

export type ProgramIo = Readonly<{
  lstat: UidIo["lstat"];
  readlink(path: string): string;
  /**
   * The file's whole text, or a throw whose `code` is an errno string. With `maxBytes`, that bound and each byte as one
   * latin1 character, for a binary file.
   */
  readFile(path: string, maxBytes?: number): string;
  /** The names in the directory, or a throw as above. */
  readdir(path: string): readonly string[];
  /** Node's name for the architecture. */
  arch: string;
  /** The file's first four bytes, fewer for a shorter file, or a throw as above. */
  readHead(path: string): Uint8Array;
  run: ProbeIo["run"];
}>;

// The open does not block on a FIFO or take a controlling terminal.
function readHead(path: string): Uint8Array {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
  try {
    const head = Buffer.alloc(4);
    let n = 0;
    while (n < head.length) {
      const got = readSync(fd, head, n, head.length - n, null);
      if (got === 0) break;
      n += got;
    }
    return head.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

const realProgramIo = (): ProgramIo => ({
  lstat: lstatSync,
  readlink: (path) => readlinkSync(path),
  readFile: (path, maxBytes) =>
    maxBytes === undefined ? readBounded(path) : readBytes(path, maxBytes).toString("latin1"),
  readdir: (path) => readdirSync(path),
  arch: process.arch,
  readHead,
  run: realProbeIo.run,
});

const LIST_TIMEOUT_MS = 5000;
// A list that reaches this may be cut, so it is no list.
const LIST_MAX_BYTES = 65_536;
// The loader's cache holds every library's name and path, far past the bound of the other files.
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
// The kernel's own bound on the links of one path.
const MAX_LINKS = 40;
// The mapped loader as /proc/self/maps names it; the kernel marks a file that is gone " (deleted)".
const MUSL_LOADER = /^[^/\n]*(\/(?:[^\n]*\/)?ld-musl-([^/\n]+)\.so\.1)( \(deleted\))?$/m;
// A musl installed under its library's name is its own loader; glibc maps libc.so.6, never this.
const MUSL_LIBC_SO = /^[^/\n]*(\/(?:[^\n]*\/)?libc\.so)( \(deleted\))?$/m;
const GLIBC_LOADER =
  /^[^/\n]*(\/(?:[^\n]*\/)?(?:(?:ld-linux[-\w]*|ld64|ld)\.so\.\d+|ld-\d+\.\d+\.so))( \(deleted\))?$/m;
const GLIBC_LIBC = /^[^/\n]*(\/(?:[^\n]*\/)?)libc\.so\.6(?: \(deleted\))?$/m;
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const MUSL_DIRS = ["/lib", "/usr/local/lib", "/usr/lib"];
const GLIBC_DIRS = ["/lib", "/usr/lib", "/lib64", "/usr/lib64"];
// Older glibc, 2.36 among them, also searches directories of these names, one in another, at most this deep.
const LEGACY_LEVELS = ["tls", "x86_64", "haswell", "xeon_phi", "avx512_1", "aarch64", "atomics"];
const LEGACY_DEPTH = 4;
// The names musl gives its path file, by Node's name for the architecture.
const MUSL_ARCH: Partial<Record<string, string>> = { x64: "x86_64", arm64: "aarch64" };
const CACHE = "/etc/ld.so.cache";

// Why a reading ends early: a path to judge is open ("ok", with what was entered), or there is no reading.
type Stop = ProgramReading;
type Unreadable = Extract<ProgramReading, { k: "unreadable" }>;
type Walked = "closed" | "absent" | Stop;

const isStop = (w: unknown): w is Stop => typeof w === "object" && w !== null && "k" in w;
const unlisted = (program: string, status: string): Stop => ({ k: "unlisted", program, status });
const unreadable = (path: string, e: unknown): Unreadable => ({
  k: "unreadable",
  path,
  errno: errnoOf(e),
});

// The entries read so far, and the walk that adds to them.
function walker(io: ProgramIo) {
  const out: ProgramPath[] = [];
  const open: Stop = { k: "ok", v: out };
  // Enters each directory passed and the file the links lead to, once per `seen`. "absent" keeps the directories
  // passed: a file that is not there is closed only where they are. With `dirsOnly`, anything but a directory at the
  // end is not judged and is "absent".
  const walk = (
    program: string,
    path: string,
    seen: Set<string> = new Set(),
    dirsOnly = false,
  ): Walked => {
    const enter = (p: string, s: { uid: number; mode: number }): boolean => {
      if (!seen.has(p)) {
        seen.add(p);
        out.push({ program, path: p, uid: s.uid, mode: s.mode });
      }
      return isClosed(s);
    };
    const todo = path.split("/").reverse();
    let dir = "/";
    let at = "/";
    let links = 0;
    try {
      if (!enter(dir, io.lstat(dir))) return open;
      while (todo.length > 0) {
        const name = todo.pop();
        if (name === undefined || name === "" || name === ".") continue;
        if (name === "..") {
          dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
          continue;
        }
        at = (dir === "/" ? "" : dir) + "/" + name;
        const s = io.lstat(at);
        if ((s.mode & S_IFMT) === S_IFLNK) {
          if (++links > MAX_LINKS) return { k: "unreadable", path: at, errno: "ELOOP" };
          const target = io.readlink(at);
          if (target.startsWith("/")) dir = "/";
          todo.push(...target.split("/").reverse());
          continue;
        }
        if (dirsOnly && todo.length === 0 && (s.mode & S_IFMT) !== S_IFDIR) return "absent";
        if (!enter(at, s)) return open;
        dir = at;
      }
      return "closed";
    } catch (e) {
      return errnoOf(e) === "ENOENT" ? "absent" : unreadable(at, e);
    }
  };
  return { walk, open };
}
type Walk = ReturnType<typeof walker>["walk"];

type Loader = Readonly<{
  musl: boolean;
  /** The mapped loader, where maps names one. */
  path: string | undefined;
  /** musl's name for the architecture, where it is known. */
  arch: string | undefined;
  replaced: boolean;
}>;

function mappedLoader(maps: string, nodeArch: string): Loader {
  const musl = MUSL_LOADER.exec(maps);
  if (musl !== null) {
    return { musl: true, path: musl[1], arch: musl[2], replaced: musl[3] !== undefined };
  }
  const libcSo = MUSL_LIBC_SO.exec(maps);
  if (libcSo !== null) {
    const arch = MUSL_ARCH[nodeArch];
    return { musl: true, path: libcSo[1], arch, replaced: libcSo[2] !== undefined };
  }
  const glibc = GLIBC_LOADER.exec(maps);
  return { musl: false, path: glibc?.[1], arch: undefined, replaced: glibc?.[2] !== undefined };
}

// musl takes a library from the first of these directories that has it, so each one is judged.
function muslSearch(io: ProgramIo, walk: Walk, loader: string, arch: string | undefined) {
  if (arch === undefined) return unlisted(loader, "the architecture is not known");
  const pathFile = "/etc/ld-musl-" + arch + ".path";
  const found = walk(pathFile, pathFile);
  if (isStop(found)) return found;
  let dirs: readonly string[] = MUSL_DIRS;
  if (found === "closed") {
    try {
      dirs = io
        .readFile(pathFile)
        .split(/[\n:]/)
        .filter((d) => d !== "");
    } catch (e) {
      return unreadable(pathFile, e);
    }
    // A relative entry is searched from the working directory, which is not checked.
    if (!dirs.every((d) => d.startsWith("/"))) {
      return unlisted(pathFile, RELATIVE_SEARCH_DIR);
    }
  }
  for (const dir of dirs) {
    const d = walk(dir, dir);
    if (isStop(d)) return d;
  }
  return undefined;
}

// glibc's default directories: the fixed ones and the one libc was loaded from, with and without /usr.
function glibcDirs(maps: string): readonly string[] {
  const libc = GLIBC_LIBC.exec(maps)?.[1]?.slice(0, -1);
  if (libc === undefined) return GLIBC_DIRS;
  const other = libc.startsWith("/usr/") ? libc.slice("/usr".length) : "/usr" + libc;
  return [...new Set([...GLIBC_DIRS, libc || "/", other])];
}

// Judges the legacy directories below one that is searched, adding each to `searched`.
function legacySearch(walk: Walk, dir: string, searched: string[], depth = 1): Stop | undefined {
  for (const name of LEGACY_LEVELS) {
    const level = dir + "/" + name;
    // glibc passes over a file of this name, and below one a lookup is ENOTDIR.
    const w = walk(level, level, new Set(), true);
    if (isStop(w)) return w;
    if (w === "absent") continue;
    searched.push(level);
    if (depth === LEGACY_DEPTH) continue;
    const stop = legacySearch(walk, level, searched, depth + 1);
    if (stop !== undefined) return stop;
  }
  return undefined;
}

// Judges each default directory with its legacy and glibc-hwcaps directories, and gives every directory a library is
// searched in.
function glibcSearch(io: ProgramIo, walk: Walk, maps: string): readonly string[] | Stop {
  const searched: string[] = [];
  for (const dir of glibcDirs(maps)) {
    searched.push(dir);
    const d = walk(dir, dir);
    if (isStop(d)) return d;
    if (d === "absent") continue;
    const legacy = legacySearch(walk, dir, searched);
    if (legacy !== undefined) return legacy;
    const hwcaps = dir + "/glibc-hwcaps";
    const h = walk(hwcaps, hwcaps);
    if (isStop(h)) return h;
    if (h === "absent") continue;
    let names: readonly string[];
    try {
      names = io.readdir(hwcaps);
    } catch (e) {
      if (errnoOf(e) === "ENOENT") continue;
      return unreadable(hwcaps, e);
    }
    for (const name of names) {
      const level = hwcaps + "/" + name;
      const w = walk(level, level, new Set(), true);
      if (isStop(w)) return w;
      searched.push(level);
    }
  }
  return searched;
}

// The services one nsswitch.conf names, why there is no list of them, or undefined where there is no file.
function readNsswitch(
  io: ProgramIo,
  walk: Walk,
  path: string,
): readonly string[] | Stop | undefined {
  const w = walk(path, path);
  if (w === "absent") return undefined;
  if (isStop(w)) return w;
  let text: string;
  try {
    text = io.readFile(path);
  } catch (e) {
    return errnoOf(e) === "ENOENT" ? undefined : unreadable(path, e);
  }
  const services = parseNsswitch(text);
  return typeof services === "string" ? unlisted(path, services) : services;
}

// The account modules setpriv loads to look the ids up as names, or why there is no list of them.
function nsswitchServices(io: ProgramIo, walk: Walk): readonly string[] | Stop {
  const etc = readNsswitch(io, walk, NSSWITCH);
  if (etc !== undefined) return etc;
  // Not for an empty file. A build that does not read the second one takes the defaults, so both are listed.
  const usr = readNsswitch(io, walk, USR_NSSWITCH);
  const defaults = parseNsswitch("") as readonly string[];
  if (usr === undefined) return defaults;
  return isStop(usr) ? usr : [...new Set([...usr, ...defaults])];
}

type Listing = Readonly<{ stdout: string; stderr: string }>;

// One run of a listing: its output where it ended with exit 0, else why there is none.
async function runListing(
  io: ProgramIo,
  program: string,
  argv: readonly string[],
  env: Record<string, string>,
): Promise<Listing | Stop> {
  let r: ProbeRun;
  try {
    r = await io.run(argv, { env, timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES });
  } catch (e) {
    return unlisted(program, "spawn failed " + errnoOf(e));
  }
  if (r.timedOut) return unlisted(program, "timed out");
  if (r.signal !== null) return unlisted(program, "signal " + r.signal);
  if (r.status !== 0) return unlisted(program, "exit " + String(r.status));
  return r;
}

// The paths of a listing that is whole and that the loader made no complaint about.
function listedPaths(program: string, r: Listing): readonly string[] | Stop {
  // glibc reports a preload that failed to load there alone, and exits 0.
  if (r.stderr !== "") return unlisted(program, "the loader reported a problem");
  if (Buffer.byteLength(r.stdout) >= LIST_MAX_BYTES) {
    return unlisted(program, "the output is too long");
  }
  return parseLoadList(r.stdout) ?? unlisted(program, "the output is not a list");
}

function walkListed(
  walk: Walk,
  program: string,
  listed: readonly string[],
  seen: Set<string>,
): Stop | undefined {
  for (const path of listed) {
    const w = walk(program, path, seen);
    // A listed file that is not there cannot be judged.
    if (w === "absent") return { k: "unreadable", path, errno: "ENOENT" };
    if (isStop(w)) return w;
  }
  return undefined;
}

// limit.sh finds cat and readlink on PATH=/usr/bin:/bin.
function onPath(io: ProgramIo, name: string): string {
  const exists = (path: string): boolean => {
    try {
      io.lstat(path);
      return true;
    } catch (e) {
      // Any other failure is the walk's to report.
      return errnoOf(e) !== "ENOENT";
    }
  };
  const usr = "/usr/bin/" + name;
  // Where neither is there, the walk of the first says so.
  return !exists(usr) && exists("/bin/" + name) ? "/bin/" + name : usr;
}

// Judges one program's path, then what its loader lists for it.
async function readProgram(
  io: ProgramIo,
  walk: Walk,
  musl: string | undefined,
  program: string,
  harmless: readonly string[],
): Promise<Stop | undefined> {
  const seen = new Set<string>();
  const w = walk(program, program, seen);
  if (w === "absent") return unlisted(program, "absent");
  if (isStop(w)) return w;
  // A script would run an interpreter that nothing here judged.
  try {
    const head = io.readHead(program);
    if (!ELF_MAGIC.every((byte, i) => head[i] === byte)) {
      return unlisted(program, "not an ELF program");
    }
  } catch (e) {
    return unreadable(program, e);
  }
  const r = await runListing(
    io,
    program,
    musl === undefined ? [program, ...harmless] : [musl, "--list", program],
    musl === undefined ? { LD_TRACE_LOADED_OBJECTS: "1" } : {},
  );
  if (isStop(r)) return r;
  const listed = listedPaths(program, r);
  return isStop(listed) ? listed : walkListed(walk, program, listed, seen);
}

// Whether the loader could find the module after all: its name in the cache, or an entry in a searched directory.
function isNamed(io: ProgramIo, module: string, searched: readonly string[]): boolean | Stop {
  try {
    if (io.readFile(CACHE, CACHE_MAX_BYTES).includes(module)) return true;
  } catch (e) {
    if (errnoOf(e) !== "ENOENT") return unreadable(CACHE, e);
  }
  return searched.some((dir) => {
    try {
      io.lstat(dir + "/" + module);
      return true;
    } catch (e) {
      const errno = errnoOf(e);
      return errno !== "ENOENT" && errno !== "ENOTDIR";
    }
  });
}

// Lists and judges what one account module loads, by preloading it into setpriv.
async function readModule(
  io: ProgramIo,
  walk: Walk,
  setpriv: SetprivPath,
  service: string,
  searched: readonly string[],
): Promise<Stop | undefined> {
  const module = NSS_PREFIX + service + ".so.2";
  const env = { LD_TRACE_LOADED_OBJECTS: "1", LD_PRELOAD: module };
  const r = await runListing(io, module, [setpriv, "--version"], env);
  if (isStop(r)) return r;
  const notOpened =
    "ERROR: ld.so: object '" +
    module +
    "' from LD_PRELOAD cannot be preloaded (cannot open shared object file): ignored.\n";
  if (r.stderr === notOpened) {
    const named = isNamed(io, module, searched);
    if (isStop(named)) return named;
    // A module that is not installed loads nothing.
    return named ? unlisted(module, "the module is named but cannot be opened") : undefined;
  }
  const listed = listedPaths(module, r);
  if (isStop(listed)) return listed;
  const named =
    r.stdout.split("\n").some((line) => line.startsWith("\t" + module + " ")) ||
    listed.some((path) => path.endsWith("/" + module));
  if (!named) return unlisted(module, "the module is not in the list");
  return walkListed(walk, module, listed, new Set());
}

/**
 * The owner and mode of everything setpriv, /bin/sh, env, cat and readlink load, on glibc the account modules too, and
 * of every directory passed or searched. It ends at the first path that is not closed, so no loader runs for a program
 * whose files are open.
 */
export async function readProgramPaths(
  setpriv: SetprivPath,
  io: ProgramIo = realProgramIo(),
): Promise<ProgramReading> {
  const { walk, open } = walker(io);
  let maps: string;
  try {
    maps = io.readFile("/proc/self/maps");
  } catch (e) {
    return unreadable("/proc/self/maps", e);
  }
  const loader = mappedLoader(maps, io.arch);
  // The file at that path now is not the one that lists.
  if (loader.path !== undefined && loader.replaced) {
    return unlisted(loader.path, LOADER_REPLACED);
  }
  const musl = loader.musl ? loader.path : undefined;

  for (const path of [CACHE, "/etc/ld.so.preload", ...(loader.path ? [loader.path] : [])]) {
    const w = walk(path, path);
    if (isStop(w)) return w;
  }
  // musl has no account modules, so none is searched for or listed there.
  let searched: readonly string[] = [];
  let services: readonly string[] = [];
  if (musl !== undefined) {
    const stop = muslSearch(io, walk, musl, loader.arch);
    if (stop !== undefined) return stop;
  } else {
    const dirs = glibcSearch(io, walk, maps);
    if (isStop(dirs)) return dirs;
    searched = dirs;
    const named = nsswitchServices(io, walk);
    if (isStop(named)) return named;
    services = named;
  }

  // The arguments are for a loader that ignores the variable, so the program runs: it then does nothing.
  const programs: readonly (readonly [string, readonly string[]])[] = [
    [setpriv, ["--version"]],
    ["/bin/sh", ["-c", ":"]],
    ["/usr/bin/env", ["--version"]],
    [onPath(io, "cat"), ["--version"]],
    [onPath(io, "readlink"), ["--version"]],
  ];
  for (const [program, harmless] of programs) {
    const stop = await readProgram(io, walk, musl, program, harmless);
    if (stop !== undefined) return stop;
  }
  for (const service of services) {
    const stop = await readModule(io, walk, setpriv, service, searched);
    if (stop !== undefined) return stop;
  }
  return open;
}

// ---- the helper --------------------------------------------------------------------------------------------------

export type HelperExit = { code: number | null; signal: string | null };

/** The helper once it has said hello and its ids and capability sets have been read. */
export type Helper = Readonly<{
  pid: number;
  /** The kernel's start time of the helper's process, as /proc/<pid>/stat gives it. */
  startTime: bigint;
  /**
   * Writes the slot as a line and waits for "killed <slot>"; any other reply ends the helper and is a refusal. A slot that
   * is not a whole number from 0 is a TypeError and nothing is written; whether it is below the range is the helper's check.
   */
  kill(slot: number): Promise<{ ok: true } | Refusal>;
  /** Ends the helper's input and waits for its "end" and exit 0; any other end is a SIGKILL to its group and a refusal. */
  close(): Promise<{ ok: true } | Refusal>;
  /**
   * Ends the helper by a SIGKILL to its own group (by its pid, while unreaped) with no kill line and no end of file: the
   * helper's sweep of every slot, and its kill(-1) as the spare, would reach processes it did not start. A kill or a close
   * after it is a refusal that writes nothing; a second abandon signals nothing.
   */
  abandon(): Promise<void>;
  exited: Promise<HelperExit>;
}>;

export type HelperChild = Readonly<{
  pid: number;
  stdin: { write(text: string): void; end(): void };
  /** One value a line without its "\n". */
  lines: AsyncIterable<string>;
  exited: Promise<HelperExit>;
  /** Signals the child's process group. */
  kill(signal: string): void;
  /** The first line of the child's stderr read so far, at most STDERR_BYTES bytes, or undefined when there is none. */
  stderrLine?(): string | undefined;
}>;

export type HelperIo = Readonly<{
  spawn(argv: readonly string[], env: Record<string, string>): HelperChild;
  status(pid: number): Status | undefined;
  startTime(pid: number): bigint | undefined;
}>;

export type StartHelperOptions = Readonly<{
  node: string;
  root: string;
  range: { uidBase: number; slots: number };
  id: string;
  /** The preset's chosen setpriv. */
  setpriv: SetprivPath;
  helloMs?: number;
  /** The wait for one reply, and the base of the close's bound (CLOSE_SLOT_MS more for each slot), in ms. */
  replyMs?: number;
}>;

const HELLO_MS = 10_000;
// A reply to one kill line.
const REPLY_MS = 10_000;
/**
 * The close's wait adds this much for each slot: the helper sweeps every slot with one kill, and one kill measured 5 to
 * 6 ms (#247), doubled. A close that reaches the bound ends the helper's group; the slots not yet swept keep their
 * processes until a new helper clears the range or the container ends.
 */
export const CLOSE_SLOT_MS = 10;
// The first line of the helper's stderr is kept to this many bytes.
const STDERR_BYTES = 256;
// The helper's lines are at most a few words; a reader holds this many bytes of one line and this many lines.
const LINE_BYTES = 129;
const QUEUE_LINES = 64;

const helperStart = (status: string, step: string, raw?: string): Refusal => ({
  code: "helper-start",
  values: { status, step },
  ...(raw === undefined || raw === "" ? {} : { raw }),
});

const exitStatus = (x: HelperExit): string =>
  x.signal !== null ? "signal " + x.signal : "exit " + String(x.code);

/**
 * A bounded line queue over a pipe's chunks. When more than QUEUE_LINES lines wait, `overflow` is called once, the queue
 * is emptied and ended, and later chunks are dropped, so no queued "killed N" answers a later call.
 */
export function lineQueue(overflow: () => void): {
  push(chunk: Buffer): void;
  end(): void;
  lines: AsyncIterable<string>;
} {
  const queue: string[] = [];
  let partial = "";
  let ended = false;
  let wake: (() => void) | undefined;
  const signal = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  return {
    push(chunk) {
      if (ended) return;
      partial += chunk.toString("latin1");
      for (;;) {
        const at = partial.indexOf("\n");
        if (at < 0) break;
        queue.push(partial.slice(0, at).slice(0, LINE_BYTES));
        partial = partial.slice(at + 1);
      }
      // A line with no end past the bound is kept cut, so the parse refuses it; later bytes are dropped.
      if (partial.length > LINE_BYTES) partial = partial.slice(0, LINE_BYTES);
      if (queue.length > QUEUE_LINES) {
        queue.length = 0;
        partial = "";
        ended = true;
        overflow();
      }
      signal();
    },
    end() {
      if (ended) return;
      if (partial !== "") queue.push(partial);
      partial = "";
      ended = true;
      signal();
    },
    lines: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const line = queue.shift();
          if (line !== undefined) {
            yield line;
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
  };
}

/**
 * The helper's child over a spawned process. `kill` is the one system call, given by the caller, so a test passes a
 * counting function; there is no default.
 */
export function helperChild(
  proc: ChildProcess,
  kill: (pid: number, signal: string) => void,
): HelperChild {
  const { pid, stdin, stdout, stderr } = proc;
  // A write to an ended or destroyed stdin does not throw: Node emits 'error' on the stream, and with no listener that is an
  // uncaught exception in the host. The kill's reply wait then ends with the helper's exit and becomes the kill's refusal.
  // The listener comes before the start check, so a helper that did not start leaves none unhandled.
  stdin?.on("error", () => {});
  if (pid === undefined || stdin === null || stdout === null || stderr === null) {
    throw new Error("restact: the helper did not start");
  }
  const group: number = pid;
  // The first line only, cut at the bound; stderr is still drained after it so the child never blocks on a full pipe.
  let errLine = "";
  let errDone = false;
  stderr.on("data", (chunk: Buffer) => {
    if (errDone) return;
    errLine += chunk.subarray(0, STDERR_BYTES + 1 - errLine.length).toString("latin1");
    const at = errLine.indexOf("\n");
    if (at >= 0) errLine = errLine.slice(0, at);
    if (at >= 0 || errLine.length >= STDERR_BYTES) {
      errLine = errLine.slice(0, STDERR_BYTES);
      errDone = true;
    }
  });
  let gone = false;
  const queue = lineQueue(() => {
    signalGroup("SIGKILL");
  });
  stdout.on("data", (chunk: Buffer) => {
    queue.push(chunk);
  });
  stdout.on("end", () => {
    queue.end();
  });
  // Only the pid spawned here and only before its exit has been seen: a pid can be reused after the reap, and 'exit' is
  // the event that says the reap has happened.
  function signalGroup(signal: string): void {
    if (gone || !Number.isInteger(group) || group <= 1) return;
    try {
      kill(-group, signal);
    } catch {
      // already gone
    }
  }
  proc.once("exit", () => {
    gone = true;
  });
  const exited = new Promise<HelperExit>((resolve) => {
    proc.once("close", (code, signal) => {
      gone = true;
      queue.end();
      resolve({ code, signal });
    });
  });
  return {
    pid,
    stdin: {
      write: (text) => {
        stdin.write(text);
      },
      end: () => {
        stdin.end();
      },
    },
    lines: queue.lines,
    exited,
    kill: signalGroup,
    stderrLine: () => (errLine === "" ? undefined : errLine),
  };
}

/** The real spawn: setpriv's argv, no shell, a group of its own, the status and start time read from /proc. */
export function realHelperIo(): HelperIo {
  return {
    spawn(argv, env) {
      const [file, ...args] = argv;
      if (file === undefined) throw new Error("restact: internal error: an empty helper argv");
      // An argv array, no shell, a group of its own; NODE_V8_COVERAGE undefined keeps Node from adding it.
      const proc = spawn(file, args, {
        cwd: "/",
        env: childEnv(env, { NODE_V8_COVERAGE: undefined }),
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      });
      // A failed spawn (ENOENT, EACCES, EAGAIN, EMFILE) emits 'error' on the next tick; with no listener that is an
      // uncaught exception in the host. The listeners come before anything that can throw.
      proc.on("error", () => {});
      for (const stream of [proc.stdout, proc.stderr]) stream.on("error", () => {});
      return helperChild(proc, (pid, signal) => {
        process.kill(pid, signal);
      });
    },
    status(pid) {
      try {
        return parseStatus(readFileSync("/proc/" + pid + "/status", "utf8"));
      } catch {
        return undefined;
      }
    },
    startTime(pid) {
      try {
        return parseStat(readFileSync("/proc/" + pid + "/stat", "utf8"))?.startTime;
      } catch {
        return undefined;
      }
    },
  };
}

// The helper's program ships beside this module (src/ or dist/); it needs its own file and the pure module it imports.
// Undefined in a CJS bundle, where loading must not throw: the entry's file check names the cause.
const OWN_URL = import.meta.url as string | undefined;
const CODE = OWN_URL?.replace(/[?#].*$/, "").endsWith(".ts") ? "src" : "dist";
const EXT = CODE === "src" ? ".ts" : ".js";

/** Setpriv's options, then Node with the child's flags and the helper's entry, then the program's words. */
function helperCommand(o: StartHelperOptions, spare: number): readonly string[] {
  const entry = join(o.root, CODE, "node", "process", "helper" + EXT);
  const pure = join(o.root, CODE, "process", "uid" + EXT);
  return [
    ...helperArgv(spare, o.setpriv),
    o.node,
    "--permission",
    "--allow-fs-read=" + entry,
    "--allow-fs-read=" + pure,
    "--no-addons",
    "--disallow-code-generation-from-strings",
    "--openssl-config=/dev/null",
    "--max-old-space-size=32",
    entry,
    "restact-helper",
    "1",
    String(o.range.uidBase),
    String(o.range.slots),
    o.id,
  ];
}

/**
 * Starts the helper as the spare uid (uidBase + slots) and returns it after hello and a read of its own ids and
 * capability sets, or a refusal with the helper ended by SIGKILL to its group. setpriv ignores a failure of its
 * ambient-capability step, so the host reads the status itself before it sends the first line. A range of more than
 * MAX_PROCESSES slots is a TypeError before anything spawns.
 */
export async function startHelper(
  options: StartHelperOptions,
  io: HelperIo = realHelperIo(),
): Promise<Helper | Refusal> {
  // Own members only: a value on Object.prototype never sets one of the two waits.
  const o = ownMembers(options);
  const { slots } = o.range;
  if (!Number.isSafeInteger(slots) || slots < 1 || slots > MAX_PROCESSES) {
    throw new TypeError("restact: slots is a whole number from 1 to " + MAX_PROCESSES);
  }
  const spare = o.range.uidBase + slots;
  const replyMs = o.replyMs ?? REPLY_MS;
  const argv = helperCommand(o, spare);
  let child: HelperChild;
  try {
    child = io.spawn(argv, {});
  } catch {
    return helperStart("not started", "spawn");
  }
  const it = child.lines[Symbol.asyncIterator]();
  const next = async (ms: number): Promise<string | undefined | typeof TIMED_OUT> => {
    // A child that exits ends its line stream, so a wait for a line ends with the exit and needs no race against it.
    const r = await within(it.next(), ms);
    return r === TIMED_OUT ? r : r.done === true ? undefined : (r.value as string);
  };
  // The group is signalled once: a later end (a pending call settling after the abandon) finds it gone.
  let signalled = false;
  const sigkill = (): void => {
    if (signalled) return;
    signalled = true;
    child.kill("SIGKILL");
  };
  const ended = async (r: Refusal): Promise<Refusal> => {
    sigkill();
    await within(child.exited, 1000);
    return r;
  };
  const exitedWith = async (step: string): Promise<Refusal> => {
    const x = await within(child.exited, 1000);
    return ended(
      helperStart(x === TIMED_OUT ? "no exit" : exitStatus(x), step, child.stderrLine?.()),
    );
  };

  const first = await next(o.helloMs ?? HELLO_MS);
  if (first === TIMED_OUT) return ended(helperStart("timeout", "hello", child.stderrLine?.()));
  if (first === undefined) return exitedWith("hello");
  const said = parseHelperLine(first);
  // The helper's own reason (a refuse says why) is the status; any other first line is not a hello.
  if (said?.k === "refuse") {
    return ended(helperStart("refuse " + said.why, "hello", child.stderrLine?.()));
  }
  if (said?.k !== "hello") return ended(helperStart("not hello", "hello", child.stderrLine?.()));

  // The start time is read on both sides of the status: a pid that was reused between the two reads is not the helper
  // whose ids were judged, and no kill line goes to it.
  const startTime = io.startTime(child.pid);
  if (startTime === undefined) return ended(helperStart("unreadable", "start-time"));
  const status = io.status(child.pid);
  if (status === undefined) return ended(helperStart("unreadable", "status"));
  const bad = judgeIdState(status, { id: spare, caps: HELPER_CAPS, ppid: process.pid }, "helper");
  if (bad !== undefined) return ended(bad);
  const again = io.startTime(child.pid);
  if (again === undefined) return ended(helperStart("unreadable", "start-time"));
  if (again !== startTime) return ended(helperStart("changed", "start-time"));

  // Replies come in the order the lines went out, so calls are served one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  let broken: Refusal | undefined;
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = queue.then(f, f);
    queue = run.catch(() => {});
    return run;
  };
  // Any fault but a refuse line is an immediate SIGKILL to the group.
  const fail = async (r: Refusal): Promise<Refusal> => {
    broken ??= r;
    return ended(r);
  };
  // A refuse line is followed by the helper's own exit 2; a signal sent first would replace that exit with SIGKILL, so
  // the group is signalled only when no exit comes within a second. Broken is set first, so no later call writes.
  const refused = async (r: Refusal): Promise<Refusal> => {
    broken ??= r;
    const x = await within(child.exited, 1000);
    return x === TIMED_OUT ? ended(r) : r;
  };
  let closing: Promise<{ ok: true } | Refusal> | undefined;
  let closed = false;
  let abandoned = false;
  const closeMs = replyMs + slots * CLOSE_SLOT_MS;

  return {
    pid: child.pid,
    startTime,
    exited: child.exited,
    kill: async (slot) => {
      // A line is one decimal and its "\n": a string, a fraction or a sign would write another line or none.
      if (!Number.isSafeInteger(slot) || slot < 0) {
        throw new TypeError("restact: the slot is a whole number from 0");
      }
      return serial(async () => {
        if (abandoned && broken !== undefined) return broken;
        if (broken !== undefined || closed) return helperStart("ended", "kill");
        child.stdin.write(String(slot) + "\n");
        const reply = await next(replyMs);
        if (reply === TIMED_OUT) return fail(helperStart("timeout", "kill"));
        if (reply === undefined) {
          const x = await within(child.exited, 1000);
          return fail(helperStart(x === TIMED_OUT ? "no exit" : exitStatus(x), "kill"));
        }
        const line = parseHelperLine(reply);
        if (line?.k === "killed" && line.slot === slot) return { ok: true } as const;
        if (line?.k === "refuse") return refused(helperStart("refuse " + line.why, "kill"));
        return fail(helperStart("bad reply", "kill"));
      });
    },
    // Outside serial: a kill that waits for its reply must not hold the abandon back.
    abandon: async () => {
      abandoned = true;
      broken ??= helperStart("abandoned", "close");
      sigkill();
      await within(child.exited, 1000);
    },
    close: () => {
      closing ??= serial(async (): Promise<{ ok: true } | Refusal> => {
        if (broken !== undefined) return broken;
        child.stdin.end();
        // One bound for the end line and the exit together.
        const until = Date.now() + closeMs;
        const reply = await next(closeMs);
        const line = typeof reply === "string" ? parseHelperLine(reply) : undefined;
        // A refuse line is followed by the helper's own exit 2: its reason is kept, as at a kill.
        if (line?.k === "refuse") return refused(helperStart("refuse " + line.why, "close"));
        const x =
          line?.k === "end"
            ? await within(child.exited, Math.max(0, until - Date.now()))
            : TIMED_OUT;
        if (x !== TIMED_OUT && x.code === 0 && x.signal === null) {
          closed = true;
          return { ok: true } as const;
        }
        const status =
          line?.k === "end"
            ? x === TIMED_OUT
              ? "no exit"
              : exitStatus(x)
            : reply === TIMED_OUT
              ? "timeout"
              : reply === undefined
                ? "no end"
                : "bad reply";
        return fail(helperStart(status, "close"));
      });
      return closing;
    },
  };
}

// ---- the end by the helper ----------------------------------------------------------------------------------------

// The pids in /proc holding an id from lo to hi in any of the eight uid and gid fields, zombies included. The host's own
// reads decide absence, so a status that cannot be read and is not gone counts as a holder, and a /proc that cannot be
// listed gives pid 0: both fail closed. The listing and the reads are seams for the tests.
export type HoldersIo = Readonly<{
  list?: () => readonly string[];
  read?: (name: string) => string;
}>;

const STATUS_READS = 3;

// Threads is 0 for a task being released and, for a read or two, for a live process whose non-leader thread calls exec,
// so 0 never means gone. A status that fails or does not parse is read again at once, with no wait that could stretch
// END_WAIT_MS. Undefined: the process is gone.
export function scanEntry(pid: number, read: () => Status | undefined): ScanEntry | undefined {
  let unreadable = "malformed";
  for (let n = 0; n < STATUS_READS; n++) {
    try {
      const s = read();
      if (s !== undefined) return { pid, uid: s.uid, gid: s.gid };
      unreadable = "malformed";
    } catch (e) {
      const code = errnoOf(e);
      if (code === "ENOENT" || code === "ESRCH") return undefined;
      unreadable = code ?? "EIO";
    }
  }
  return { pid, unreadable };
}

// pid 0 stands for a /proc that could not be listed: it has no status, and its ENOENT must not read as gone.
export const UNLISTED: ScanEntry = { pid: 0, unreadable: "unlisted" };

// A list of pids carries no reading, so each is taken as a holder of the one id that was asked for.
export const pidEntries = (pids: readonly number[], id: number): readonly ScanEntry[] =>
  pids.map((pid) => (pid === 0 ? UNLISTED : { pid, uid: [id], gid: [] }));

export function scanIds(lo: number, hi: number, io: HoldersIo = {}): readonly ScanEntry[] {
  const list = io.list ?? (() => readdirSync("/proc"));
  const readStatus =
    io.read ?? ((name: string) => readFileSync("/proc/" + name + "/status", "utf8"));
  let names: readonly string[];
  try {
    names = list();
  } catch {
    return [UNLISTED];
  }
  const out: ScanEntry[] = [];
  for (const name of names) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const e = scanEntry(Number(name), () => parseStatus(readStatus(name)));
    if (e === undefined) continue;
    if ("unreadable" in e || [...e.uid, ...e.gid].some((id) => id >= lo && id <= hi)) out.push(e);
  }
  return out;
}

export const holdersOfIds = (lo: number, hi: number, io: HoldersIo = {}): readonly number[] =>
  scanIds(lo, hi, io).map((e) => e.pid);

// A /proc that cannot be read counts as a holder (pid 0), so the check fails closed.
export const holdersNow = (read: () => readonly number[]): readonly number[] => {
  try {
    return read();
  } catch {
    return [0];
  }
};

export type UidEndIo = Readonly<{
  readStat?: (pid: number) => string;
  holders?: (uid: number) => readonly number[];
}>;

/**
 * Ends one slot by the helper: the helper is asked to kill the slot's uid, and the host reads the result itself. The
 * helper's answer is not the verdict. Within END_WAIT_MS of the request the spawned process must have exited, the process
 * found for it must be gone by start time, and no process in /proc may hold the slot's id; past it the group SIGKILL of
 * the spawned process goes out (ruling 7 of ADR 0024) and the end fails proof-end. The helper is never closed here: one
 * helper ends every slot of a pool, and the proof's reapUid closes its own (the run-time helper closes at the pool's close).
 */
export async function endUid(
  c: { spawned: Pick<Spawned, "exited" | "killGroup"> },
  f: Readonly<{
    node: { pid: number; startTime: bigint };
    slot: number;
    uid: number;
    helper: Pick<Helper, "kill">;
  }>,
  io: UidEndIo = {},
): Promise<{ refusal?: Refusal; ms: number; fallback: boolean }> {
  // A uid canary reaching its end without its helper is the proof's own fault, as one without its init is under 6b.
  if ((f.helper as Pick<Helper, "kill"> | undefined) === undefined) {
    throw new Error("restact: internal error: a uid canary reached its end without its helper");
  }
  const read = io.readStat ?? readStatFile;
  const holders = io.holders ?? ((uid: number) => holdersOfIds(uid, uid));
  const killedAtMs = Date.now();
  const deadline = killedAtMs + END_WAIT_MS;
  // The request goes out first and is not awaited here: a slow or refusing helper must not move the window. It settles on
  // its own bound inside the helper.
  const answered = f.helper.kill(f.slot).then(
    (r) => !("code" in r),
    () => false,
  );
  const exitSeen = c.spawned.exited.then(
    (x) => x.atMs,
    () => undefined,
  );
  let left: number | undefined;
  let fellBack: boolean | undefined;
  // The id counts as clear only from a scan begun after the kill answered ok: a fork chain can outrun a scan taken before
  // the helper's kill(-1) runs, and none outruns one taken after it. A refusal, a throw or no answer by the deadline leaves
  // it unset, so the end fails after the group SIGKILL, whatever /proc shows; the answer alone passes nothing, the scan does.
  const clearBy = async (): Promise<number | undefined> => {
    const ok = await withinOrUndefined(answered, deadline - Date.now());
    // A refusal or a rejected kill means the helper's sweep did not run: the group SIGKILL goes at once (ADR 0024 section 8).
    // No answer by the deadline keeps the 1 s path.
    if (ok === false) {
      fellBack = c.spawned.killGroup();
      return undefined;
    }
    if (ok !== true) {
      await sleepMs(Math.max(0, deadline - Date.now()));
      return undefined;
    }
    for (;;) {
      const now = holdersNow(() => holders(f.uid));
      if (now.length === 0) return Date.now();
      left = now[0];
      if (Date.now() >= deadline) return undefined;
      await sleepMs(END_POLL_MS);
    }
  };
  const [exitedByDeadline, goneAtMs, uidClearAtMs] = await Promise.all([
    withinOrUndefined(exitSeen, deadline - Date.now()),
    goneBy(f.node, deadline, read),
    clearBy(),
  ]);
  const late =
    exitedByDeadline === undefined || goneAtMs === undefined || uidClearAtMs === undefined;
  // True only when the group SIGKILL was sent: a canary already reaped is not signalled.
  const fallback = fellBack ?? (late ? c.spawned.killGroup() : false);
  const exitedAtMs = exitedByDeadline ?? (await withinOrUndefined(exitSeen, END_EXIT_GRACE_MS));
  const refusal = judgeEnd({
    killedAtMs,
    ...(exitedAtMs === undefined ? {} : { exitedAtMs }),
    ...(goneAtMs === undefined ? {} : { goneAtMs }),
    pid: f.node.pid,
    uid: true,
    ...(uidClearAtMs === undefined ? {} : { uidClearAtMs }),
    ...(left === undefined ? {} : { uidPid: left }),
  });
  const taken = [exitedAtMs, goneAtMs, uidClearAtMs].map((t) =>
    t === undefined ? END_WAIT_MS : Math.max(0, t - killedAtMs),
  );
  const ms = Math.max(0, ...taken);
  return refusal === undefined ? { ms, fallback: false } : { refusal, ms, fallback };
}

/**
 * Ends a pool's range: the helper kills each slot in the order given and is closed, then each spawned process still
 * unreaped gets its group SIGKILL, then the range (the slots and the spare) is read for holders for at most END_WAIT_MS.
 * No kill is asked after the first refusal, whose reason, or the close's, is reported as the helper gave it; with none, a
 * holder left after the wait is proof-end naming its pid. The close's own bound (the reply wait plus 10 ms a slot) is
 * the only time limit on end of file to exit: a close that had to fall back to SIGKILL is refused by the close itself as
 * helper-start (step close), and the proof adds no limit of its own.
 *
 * With end "abandon" (a proof that found another pool's processes in its range) no kill line is sent: a helper kill
 * reaches every process of the slot's uid and of the spare, which may be another pool's. The helper is abandoned instead
 * of closed (no end of file, so no sweep), the host SIGKILLs only its own unreaped groups, and only the ids of the
 * slots given (the ones this proof used) are read back; a survivor is proof-end.
 */
export async function reapUid(
  o: Readonly<{
    helper: Helper;
    slots: readonly number[];
    range: { uidBase: number; slots: number };
    spawned: readonly Spawned[];
    end?: "close" | "abandon";
  }>,
  io: Readonly<{ holders?: (base: number, count: number) => readonly number[] }> = {},
): Promise<{ refusal?: Refusal; holders: readonly number[] }> {
  const holders =
    io.holders ?? ((base: number, count: number) => holdersOfIds(base, base + count - 1));
  let refusal: Refusal | undefined;
  let thrown: unknown;
  const abandon = o.end === "abandon";
  try {
    if (!abandon) {
      for (const slot of o.slots) {
        const r = await o.helper.kill(slot);
        if ("code" in r) {
          refusal = r;
          break;
        }
      }
    }
  } catch (e) {
    // A slot the helper cannot be asked for: the close and the group kills below still run.
    thrown = e;
  }
  if (abandon) {
    await o.helper.abandon();
  } else {
    const closed = await o.helper.close();
    if ("code" in closed) refusal ??= closed;
  }
  for (const s of o.spawned) if (!s.reaped()) s.killGroup();
  // The whole range after a close; after an abandon only the ids this proof used.
  const spans: [number, number][] = abandon
    ? o.slots.map((s) => [o.range.uidBase + s, 1])
    : [[o.range.uidBase, o.range.slots + 1]];
  const read = (): readonly number[] =>
    spans.flatMap(([base, count]) => holdersNow(() => holders(base, count)));
  const deadline = Date.now() + END_WAIT_MS;
  let last = read();
  while (last.length > 0 && Date.now() < deadline) {
    await sleepMs(END_POLL_MS);
    last = read();
  }
  if (thrown !== undefined) throw thrown;
  if (refusal === undefined && last.length > 0) {
    refusal = {
      code: "proof-end",
      values: { pid: last[0] ?? 0, waitMs: END_WAIT_MS, check: "uid" },
    };
  }
  return refusal === undefined ? { holders: last } : { refusal, holders: last };
}
