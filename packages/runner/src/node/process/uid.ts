// The host side of the uid preset (ADR 0024 sections 7 and 8, slice 6c): the account, id-map, mount and tmp readings the
// pure judges take, the setpriv binary's kind and the option probe. Node-only, so it lives under src/node/ (ADR 0001).
import { accessSync, lstatSync, realpathSync, statSync } from "node:fs";
import { getCompileCacheDir } from "node:module";
import { tmpdir } from "node:os";
import type { Reading, UidStatics } from "../../process/preconditions.ts";
import { parseIdMap, parseMountinfoSuper } from "../../process/procfs.ts";
import type { Refusal } from "../../process/refusals.ts";
import { type ChainLink, parseIdFile, SETPRIV } from "../../process/uid.ts";
import {
  type BinaryIo,
  type ProbeIo,
  probeRun,
  readBwrapBinary,
  realProbeIo,
} from "./bubblewrap.ts";
import { errnoOf, read, realIo, type StaticIo } from "./readings.ts";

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
  compileCacheDir: getCompileCacheDir,
});

// Each link is the parent of the one before it: the realpath of the directory, then every ancestor up to "/". The path of
// a link is the dirname of the one below, so no ancestor is skipped. The loop stops at "/" and runs at most MAX_DEPTH times.
const MAX_DEPTH = 4096;
// A chain is read by realpath and lstat, so it is never "absent".
type ChainReading = Exclude<Reading<readonly ChainLink[]>, { k: "absent" }>;
function readChain(io: UidIo, dir: string): ChainReading {
  const out: ChainLink[] = [];
  try {
    let path = io.realpath(dir);
    if (!path.startsWith("/")) return { k: "malformed", path: dir };
    for (let n = 0; n < MAX_DEPTH; n++) {
      const s = io.lstat(path);
      out.push({ path, uid: s.uid, mode: s.mode });
      if (path === "/") return { k: "ok", v: out };
      path = path.slice(0, path.lastIndexOf("/")) || "/";
    }
    return { k: "malformed", path: dir };
  } catch (e) {
    return { k: "unreadable", path: dir, errno: errnoOf(e) };
  }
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

/** The kind of /usr/bin/setpriv, read as the bubblewrap binary's is. */
export function readSetprivBinary(
  io: BinaryIo = { path: SETPRIV, stat: statSync, access: accessSync },
): Reading<"executable" | "not-regular" | "not-executable"> {
  return readBwrapBinary(io);
}

/**
 * Runs the argv (setpriv's options with --version, so setpriv checks them and exits before any id changes) once.
 * Exit 0 gives the version; any other end is setpriv-options. Never rejects, except for an argv that is not SETPRIV,
 * options that start with "--" (none of them a bare "--") and a final "--version" (a TypeError).
 */
export async function probeSetpriv(
  argv: readonly string[],
  io: ProbeIo = realProbeIo,
): Promise<{ ok: true; version: string } | Refusal> {
  // The probe runs as root. Setpriv runs the command after its options, so an argv that ends in anything but
  // --version, or holds a word that is not an option, would run that command with the ids the options set.
  const last = argv.length - 1;
  if (
    argv[0] !== SETPRIV ||
    argv[last] !== "--version" ||
    !argv.slice(1, last).every((a) => a.startsWith("--") && a !== "--")
  ) {
    throw new TypeError(
      "restact: the setpriv argv is SETPRIV, options that start with --, and --version",
    );
  }
  return probeRun(argv, SETPRIV, "setpriv-options", io);
}
