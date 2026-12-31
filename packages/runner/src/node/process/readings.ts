// The host's own files for the static preconditions (ADR 0024 section 6): /proc/self/*, /proc/meminfo and the cgroup2
// files of the host's cgroup and each ancestor. Synchronous, once per start. Every read is bounded at MAX_FILE_BYTES and
// never throws: a file that is not there is "absent", one that cannot be read or parsed is a reading the evaluator
// refuses on. A cgroup path comes from the host's own file but is validated before it is joined to the mount point, so
// no file outside the cgroup2 mount is opened.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { CgroupLevel, Reading, StaticReadings } from "../../process/preconditions.ts";
import {
  parseCgroup,
  parseCgroupCount,
  parseCgroupLimit,
  parseFlag,
  parseMeminfo,
  parseMemoryStat,
  parseMountinfo,
  parseStatus,
} from "../../process/procfs.ts";

/** One file's bound in bytes. A file over it is refused whole. */
export const MAX_FILE_BYTES = 1_048_576;
const TOO_LARGE = "EFBIG";
const NO_ERRNO = "no-errno";
// Markers for a file that is not text the kernel writes; the reader maps them to `malformed`.
const NOT_REGULAR = "ENOTREGULAR";
const NOT_UTF8 = "EILSEQ";
const UTF8 = new TextDecoder("utf-8", { fatal: true });

export type StaticIo = Readonly<{
  platform: string;
  hostPid: number;
  /** The file's whole text, or a throw whose `code` is an errno string (ENOENT: the file is not there). */
  readText(path: string): string;
}>;

/**
 * One file's bytes, read within `max`.
 * The open does not block on a FIFO or take a controlling terminal, and only a regular file is read: a device or a socket
 * would never end or hang. procfs and cgroupfs files report size 0, so the read runs to end of file or to the bound.
 */
export function readBytes(path: string, max: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
  try {
    if (!fstatSync(fd).isFile()) {
      throw Object.assign(new Error("not a regular file"), { code: NOT_REGULAR });
    }
    // One byte over the bound: a file that fills the buffer is too large.
    const buf = Buffer.allocUnsafe(max + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
    }
    if (n > max) throw Object.assign(new Error("file over the bound"), { code: TOO_LARGE });
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** One file's text, read within MAX_FILE_BYTES. Not for use outside the package; exported for tests. */
export function readBounded(path: string): string {
  const bytes = readBytes(path, MAX_FILE_BYTES);
  try {
    return UTF8.decode(bytes);
  } catch {
    throw Object.assign(new Error("file is not UTF-8"), { code: NOT_UTF8 });
  }
}

export const realIo = (): StaticIo => ({
  platform: process.platform,
  hostPid: process.pid,
  readText: readBounded,
});

export const errnoOf = (e: unknown): string => {
  const c = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof c === "string" && c.length > 0 ? c : NO_ERRNO;
};

// The text of a file, or why there is none. The byte count is checked here as well, for a reader that returns text.
function load(io: StaticIo, path: string): { k: "text"; t: string } | Reading<never> {
  let t: string;
  try {
    t = io.readText(path);
  } catch (e) {
    const errno = errnoOf(e);
    if (errno === "ENOENT") return { k: "absent" };
    if (errno === NOT_REGULAR || errno === NOT_UTF8) return { k: "malformed", path };
    return { k: "unreadable", path, errno };
  }
  if (typeof t !== "string") return { k: "unreadable", path, errno: NO_ERRNO };
  // A string of n UTF-16 units is at most 3n bytes, so only a long one needs the exact count.
  if (t.length * 3 > MAX_FILE_BYTES && Buffer.byteLength(t, "utf8") > MAX_FILE_BYTES) {
    return { k: "unreadable", path, errno: TOO_LARGE };
  }
  return { k: "text", t };
}

/** One file read through the bounded reader and parsed; a file that is not there is `absent`. */
export function read<T>(
  io: StaticIo,
  path: string,
  parse: (s: string) => T | undefined,
): Reading<T> {
  const f = load(io, path);
  if (f.k !== "text") return f;
  const v = parse(f.t);
  return v === undefined ? { k: "malformed", path } : { k: "ok", v };
}

// "/a/b" -> ["/a/b", "/a", "/"]; undefined for a path with an empty, "." or ".." component; "outside" for a path that is
// a run of leading ".." components and then plain names (or none), which the kernel writes for a cgroup outside its
// namespace's root; no file is opened for either of those.
function chain(path: string): string[] | "outside" | undefined {
  if (!path.startsWith("/")) return undefined;
  if (path === "/") return ["/"];
  const parts = path.slice(1).split("/");
  let up = 0;
  while (up < parts.length && parts[up] === "..") up++;
  if (parts.slice(up).some((p) => p === "" || p === "." || p === "..")) return undefined;
  if (up > 0) return "outside";
  const out: string[] = [];
  for (let n = parts.length; n > 0; n--) out.push("/" + parts.slice(0, n).join("/"));
  out.push("/");
  return out;
}

function levelOf(io: StaticIo, mount: string, path: string): CgroupLevel {
  const dir = path === "/" ? mount : mount + path;
  const at = (name: string) => dir + "/" + name;
  return {
    path,
    dir,
    controllers: read(io, at("cgroup.controllers"), (): true => true),
    pidsMax: read(io, at("pids.max"), parseCgroupLimit),
    pidsCurrent: read(io, at("pids.current"), parseCgroupCount),
    memoryMax: read(io, at("memory.max"), parseCgroupLimit),
    memoryCurrent: read(io, at("memory.current"), parseCgroupCount),
    memoryStat: read(io, at("memory.stat"), parseMemoryStat),
    oomGroup: read(io, at("memory.oom.group"), parseFlag),
  };
}

function readCgroup(io: StaticIo): Reading<readonly CgroupLevel[]> {
  const self = "/proc/self/cgroup";
  const mi = "/proc/self/mountinfo";
  const m = read(io, self, parseCgroup);
  if (m.k !== "ok") return m;
  // A host on cgroup v1 alone has no unified path: nothing to read.
  if (m.v.v2 === undefined) return { k: "absent" };
  const paths = chain(m.v.v2);
  if (paths === undefined) return { k: "malformed", path: self };
  if (paths === "outside") return { k: "refused", path: self, reason: "outside-cgroup-root" };
  const mounts = read(io, mi, parseMountinfo);
  if (mounts.k === "absent") return { k: "refused", path: mi, reason: "absent" };
  if (mounts.k !== "ok") return mounts;
  const mount = mounts.v.find((x) => x.fsType === "cgroup2");
  // A cgroup2 membership with no cgroup2 mount, or a mount of a subtree (whose paths this host's would not match),
  // leaves no file that can be trusted to belong to the host's cgroup.
  if (mount?.root !== "/") return { k: "refused", path: mi, reason: "no-cgroup2-mount" };
  const base = chain(mount.point);
  if (base === undefined || base === "outside") return { k: "malformed", path: mi };
  return { k: "ok", v: paths.map((p) => levelOf(io, mount.point, p)) };
}

/** The readings the static preconditions need, from `io` (the real host by default). */
export function readStatic(io: StaticIo = realIo()): StaticReadings {
  const base = { platform: io.platform, hostPid: io.hostPid };
  // Off Linux there are no such files, and the only refusal is not-linux.
  if (io.platform !== "linux") {
    return { ...base, status: { k: "absent" }, meminfo: { k: "absent" }, cgroup: { k: "absent" } };
  }
  return {
    ...base,
    status: read(io, "/proc/self/status", parseStatus),
    meminfo: read(io, "/proc/meminfo", parseMeminfo),
    cgroup: readCgroup(io),
  };
}
