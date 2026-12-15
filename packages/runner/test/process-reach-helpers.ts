// Shared by the limit-shell test (6a.L16 and the reach tests) and the spawn test (6a.C11): what the shell has to refuse
// for a host of the test's own uid, computed in JavaScript from the test's own state, and the shell's lines read back.
import assert from "node:assert/strict";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const UID = process.getuid?.() ?? -1;
export type Tree = { base: string; root: string; node: string; files: string[] };

export const shellLines = (stderr: string): string[] =>
  stderr.split("\n").filter((l) => l.startsWith("restact-limit/1 "));

export const status = (key: string): string => {
  const m = new RegExp("^" + key + ":\\s*(\\S+)", "m").exec(
    readFileSync("/proc/self/status", "utf8"),
  );
  return m?.[1] ?? "";
};
export const can = (p: string, mode: number): boolean => {
  try {
    accessSync(p, mode);
    return true;
  } catch {
    return false;
  }
};
export const above = (p: string): string[] => {
  const out: string[] = [];
  for (let d = dirname(p); ; d = dirname(d)) {
    out.push(d);
    if (d === dirname(d)) return out;
  }
};

// Every directory from a package file up to the root, the ones that hold only a subdirectory included.
export function dirsUnder(file: string, root: string): string[] {
  const out: string[] = [];
  for (let d = dirname(file); d.startsWith(root + "/"); d = dirname(d)) out.push(d);
  return out;
}

// The regular files, to a depth of 4, that open to read under the two secret roots, hidden ones included.
export function secretFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isFile() && can(p, constants.R_OK)) out.push(p);
      if (st.isDirectory() && depth < 4) walk(p, depth + 1);
    }
  };
  for (const sr of ["/run/secrets", "/var/run/secrets"]) walk(sr, 1);
  return out;
}

export type Pair = [string, string];
export const byPair = (a: Pair, b: Pair): number =>
  a[0] + "\0" + a[1] < b[0] + "\0" + b[1] ? -1 : 1;

// The shell's owned-mount rule for a path the uid owns (ADR 0024): it passes only when the mount holding the path is
// read-only and no writable mount of the same device is listed. A mount id that cannot be read or found is a refusal.
export function ownedMountRefused(p: string): boolean {
  if (statSync(p).uid !== UID) return false;
  let id: string | undefined;
  let fd: number | undefined;
  try {
    fd = openSync(p, "r");
    id = /^mnt_id:[ \t]*(\S+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  // mountinfo fields: id, parent, major:minor, root, mount point, per-mount options.
  const rows = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((l) => l.split(" "));
  const mine = rows.find((f) => f[0] === id);
  if (!mine) return true;
  const mode = (f: string[]): string => (f[5] ?? "").split(",")[0] ?? "";
  const writableTwin = rows.some((f) => f[2] === mine[2] && mode(f) === "rw");
  return mode(mine) !== "ro" || writableTwin;
}

// What the shell has to refuse for a same-uid host, computed in JavaScript from the test's own state: the id and
// its detail (a path, a file index or a pid; "*" where only presence is pinned).
export function expected(t: Tree, o: { nnp: boolean; host?: number; helper?: number }): Pair[] {
  const out: Pair[] = [];
  if (o.nnp) out.push(["no-new-privs", ""]);
  if (/[^0]/.test(status("CapPrm"))) out.push(["cap-prm", "*"]);
  const overflow = Number(readFileSync("/proc/sys/kernel/overflowuid", "utf8").trim());
  if (statSync("/dev/null").uid === UID && UID !== overflow) out.push(["dev-null-owner", "*"]);
  for (const [who, pid] of [
    ["host", o.host],
    ["helper", o.helper],
  ] as const) {
    if (pid === undefined) continue;
    out.push([who + "-signal", String(pid)], [who + "-environ", String(pid)]);
  }
  t.files.forEach((f, i) => {
    if (can(f, constants.W_OK)) out.push(["package-append", String(i)]);
  });
  const holders = t.files.flatMap((f) => dirsUnder(f, t.root));
  const others = [...new Set([t.root, t.node, ...holders, ...above(t.root), ...above(t.node)])];
  for (const p of [...t.files, ...others]) {
    if (lstatSync(p).isSymbolicLink()) out.push(["path-symlink", p]);
    if (ownedMountRefused(p)) out.push(["owned-mount", p]);
  }
  for (const p of others) if (can(p, constants.W_OK)) out.push(["path-writable", p]);
  for (const p of secretFiles()) out.push(["secret-readable", p]);
  return out.sort(byPair);
}

export function observed(stderr: string): Pair[] {
  const out: Pair[] = [];
  for (const l of shellLines(stderr)) {
    const m = /^restact-limit\/1 refuse (\S+)(.*)$/.exec(l);
    if (!m?.[1]) continue;
    const rest = m[2] ?? "";
    const path = /(?:^| )path=(.*)$/.exec(rest)?.[1];
    const file = /(?:^| )file=(\d+)(?: |$)/.exec(rest)?.[1];
    const pid = /(?:^| )pid=(\d+)(?: |$)/.exec(rest)?.[1];
    out.push([
      m[1],
      m[1] === "cap-prm" || m[1] === "dev-null-owner" ? "*" : (path ?? file ?? pid ?? ""),
    ]);
  }
  return out.sort(byPair);
}

// The host's walk stops at this many entries (src/node/process/host.ts), so a package list is at most this long.
const MAX_FILES = 4096;

// Size and mtime, to the nanosecond, of each file and link as it is (no link is followed).
export function snapshot(files: readonly string[]): Map<string, string> {
  assert.ok(files.length <= MAX_FILES, "the package list has " + String(files.length) + " entries");
  const out = new Map<string, string>();
  for (const f of files) {
    const st = lstatSync(f, { bigint: true });
    out.set(f, String(st.size) + ":" + String(st.mtimeNs));
  }
  return out;
}

// Swaps a run of argv elements that occurs exactly once, so a rename in the argv breaks the test loudly.
export function swap(
  argv: readonly string[],
  find: readonly string[],
  put: readonly string[],
): readonly string[] {
  const at: number[] = [];
  for (let i = 0; i + find.length <= argv.length; i++) {
    if (find.every((x, j) => argv[i + j] === x)) at.push(i);
  }
  assert.equal(
    at.length,
    1,
    "the argv holds " +
      JSON.stringify(find) +
      " once, not " +
      String(at.length) +
      ": " +
      JSON.stringify(argv),
  );
  const i = at[0] as number;
  return [...argv.slice(0, i), ...put, ...argv.slice(i + find.length)];
}
