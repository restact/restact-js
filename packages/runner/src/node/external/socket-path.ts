// The executor server's socket walk (ADR 0042 sections 7 and 10). A socket another user can reach or replace is a way
// around the pool's authority, so every directory on the way to it, and every link met on the way, is read and judged.
// gatherSocketWalk only reads; checkSocketWalk is pure.
// The configured paths and link targets are Unix paths even when walking recorded data on Windows.
import { basename, dirname, join } from "node:path/posix";
import type { ServerRefusal } from "./refusals.ts";

export const MAX_LINKS = 40;

export type LstatRecord = {
  path: string;
  kind: "dir" | "link" | "socket" | "file" | "other" | "missing" | "error";
  uid: number;
  gid: number;
  mode: number;
  errno?: string;
};

export type SocketWalk = {
  socketPath: string;
  dir: LstatRecord;
  real: string;
  passed: readonly LstatRecord[];
  tooManyLinks: boolean;
  at: LstatRecord;
};

export type WalkFs = {
  lstat(p: string): Promise<LstatRecord>;
  readlink(p: string): Promise<string>;
};

const parts = (p: string): string[] => p.split("/").filter((c) => c !== "" && c !== ".");
const none = (path: string): LstatRecord => ({ path, kind: "missing", uid: 0, gid: 0, mode: 0 });

export async function gatherSocketWalk(socketPath: string, fs: WalkFs): Promise<SocketWalk> {
  const passed: LstatRecord[] = [];
  const root = await fs.lstat("/");
  passed.push(root);
  let dir: LstatRecord = root;
  let cur = "/";
  let links = 0;
  let tooManyLinks = false;
  let stopped = root.kind !== "dir";
  // Each pending component remembers whether it came from the configured path, so dir is that path's own record.
  const queue = parts(dirname(socketPath)).map((name) => ({ name, orig: true }));
  while (!stopped && queue.length > 0) {
    const { name, orig } = queue.shift() as { name: string; orig: boolean };
    if (name === "..") {
      cur = dirname(cur);
      continue;
    }
    const r = await fs.lstat(join(cur, name));
    passed.push(r);
    if (orig && queue.every((q) => !q.orig)) dir = r;
    if (r.kind === "link") {
      if (++links > MAX_LINKS) {
        tooManyLinks = true;
        stopped = true;
        break;
      }
      const target = await fs.readlink(r.path);
      if (target.startsWith("/")) cur = "/";
      queue.unshift(...parts(target).map((n) => ({ name: n, orig: false })));
      // A ".." in the target is taken from the directory that holds the link.
      continue;
    }
    if (r.kind !== "dir") {
      stopped = true;
      break;
    }
    cur = r.path;
  }
  const last = passed[passed.length - 1] as LstatRecord;
  const real = stopped ? last.path : cur;
  const at = stopped
    ? none(join(real, basename(socketPath)))
    : await fs.lstat(join(real, basename(socketPath)));
  return { socketPath, dir: stopped && dir === root ? last : dir, real, passed, tooManyLinks, at };
}

export type WalkVerdict = { refusals: readonly ServerRefusal[]; existing: "none" | "own-socket" };

const mode4 = (m: number): string => (m & 0o7777).toString(8).padStart(4, "0");
const KIND_WORDS: Record<LstatRecord["kind"], string> = {
  dir: "directory",
  link: "symbolic link",
  socket: "socket",
  file: "regular file",
  other: "special file",
  missing: "missing entry",
  error: "unreadable entry",
};

export function checkSocketWalk(walk: SocketWalk, uid: number): WalkVerdict {
  const refusals: ServerRefusal[] = [];
  const ancestor = (path: string, why: string) =>
    refusals.push({ code: "socket-ancestor", values: { path, why } });
  const resolved = walk.passed.findLast((r) => r.path === walk.real);
  for (const r of walk.passed) {
    if (r === resolved && r.kind !== "error") continue;
    const owned = r.uid === 0 || r.uid === uid;
    if (r.kind === "error") ancestor(r.path, "cannot be read (" + (r.errno ?? "unknown") + ")");
    else if (r.kind === "link") {
      // A link's own mode is ignored by the kernel, so only its owner decides whether it can be swapped.
      if (!owned) ancestor(r.path, "is a symbolic link owned by uid " + r.uid);
    } else if (r.kind === "dir") {
      if (!owned) {
        ancestor(r.path, "is owned by uid " + r.uid + ", neither root nor the server's uid " + uid);
      } else if (r.mode & 0o022) {
        // The sticky bit limits deletion, not renaming a directory in, so it does not help here.
        ancestor(r.path, "is writable by its group or others (mode " + mode4(r.mode) + ")");
      }
    } else if (r.kind !== "missing") {
      ancestor(r.path, "cannot be read (ENOTDIR)");
    }
  }
  if (walk.tooManyLinks) {
    ancestor(
      dirname(walk.socketPath),
      "takes more than " + MAX_LINKS + " symbolic links to resolve",
    );
  }
  const dirRefusal = (why: string, dir: string) =>
    refusals.push({ code: "socket-dir", values: { dir, why } });
  if (walk.dir.kind === "link" && !walk.tooManyLinks)
    dirRefusal("is a symbolic link", walk.dir.path);
  if (resolved !== undefined && resolved.kind !== "error" && !walk.tooManyLinks) {
    const p = resolved.path;
    if (resolved.kind === "missing") dirRefusal("does not exist", p);
    else if (resolved.kind !== "dir") dirRefusal("is not a directory", p);
    else if (resolved.uid !== uid) {
      dirRefusal("is owned by uid " + resolved.uid + ", not the server's uid " + uid, p);
    } else if (resolved.mode & 0o022) {
      dirRefusal("is writable by its group or others (mode " + mode4(resolved.mode) + ")", p);
    } else if (resolved.mode & 0o001) {
      dirRefusal("is searchable by others (mode " + mode4(resolved.mode) + ")", p);
    }
  }
  let existing: WalkVerdict["existing"] = "none";
  const at = walk.at;
  if (at.kind === "socket" && at.uid === uid) existing = "own-socket";
  else if (at.kind === "socket") {
    refusals.push({ code: "socket-path", values: { path: at.path, owner: at.uid, uid } });
  } else if (at.kind !== "missing") {
    refusals.push({ code: "socket-path", values: { path: at.path, kind: KIND_WORDS[at.kind] } });
  }
  return { refusals, existing };
}
