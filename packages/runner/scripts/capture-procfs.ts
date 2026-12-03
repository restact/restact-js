// Records /proc and cgroup text as parser fixtures (ADR 0024, slice 6a). Usage:
//   node packages/runner/scripts/capture-procfs.ts <out-dir> <image-label>
// Read-only: a fixed list of files, no process spawned, no network, nothing written outside <out-dir>. It never reads
// environ, cmdline, another process's files beyond /proc/1/status, a home directory or the hostname. Every text has the
// home directory and the user name replaced before it is written, so a fixture carries nothing personal.
import { closeSync, mkdirSync, openSync, readlinkSync, readSync, writeFileSync } from "node:fs";
import { release, userInfo } from "node:os";
import { join, posix } from "node:path";

const MAX_BYTES = 1024 * 1024;
const MAX_CGROUP_LEVELS = 32;

const [out, label] = process.argv.slice(2);
if (
  out === undefined ||
  label === undefined ||
  process.argv.length !== 4 ||
  !/^[A-Za-z0-9._-]{1,64}$/.test(label)
) {
  console.error("usage: capture-procfs.ts <out-dir> <image-label>");
  process.exit(2);
}

const user = userInfo();
const homes = [
  ...new Set([user.homedir, process.env.HOME].filter((h): h is string => !!h && h !== "/")),
];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const homeRes = homes.map((h) => new RegExp(escapeRe(h), "g"));
// Word boundaries keep a short name from rewriting the middle of an unrelated word.
const userRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRe(user.username)}(?![A-Za-z0-9_])`, "g");
const scrub = (text: string): string => {
  let t = text;
  for (const re of homeRes) t = t.replace(re, "/home/user");
  return t.replace(userRe, "user");
};

type Outcome = "ok" | "absent" | "truncated" | string; // anything else is an errno name
const files: Record<string, Outcome> = {};

const errnoOf = (e: unknown): string => {
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" ? code : "UNKNOWN";
};

/** Reads at most MAX_BYTES of a regular or proc file; returns the text, or records why not. */
const readBounded = (path: string): { text: string; truncated: boolean } | string => {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    return errnoOf(e) === "ENOENT" ? "absent" : errnoOf(e);
  }
  try {
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let n = 0;
    while (n < buf.length) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
    }
    const truncated = n > MAX_BYTES;
    return { text: buf.subarray(0, Math.min(n, MAX_BYTES)).toString("utf8"), truncated };
  } catch (e) {
    return errnoOf(e);
  } finally {
    closeSync(fd);
  }
};

mkdirSync(out, { recursive: true });

const save = (name: string, outcome: Outcome, text?: string): void => {
  files[name] = outcome;
  if (text !== undefined) writeFileSync(join(out, `${name}.txt`), scrub(text));
};

const capture = (name: string, path: string): string | undefined => {
  const r = readBounded(path);
  if (typeof r === "string") {
    save(name, r);
    return undefined;
  }
  save(name, r.truncated ? "truncated" : "ok", r.text);
  return r.text;
};

// The path list is fixed: these are the only /proc and /etc files the script opens.
const own = ["status", "stat", "limits", "cgroup", "mountinfo", "uid_map", "gid_map"] as const;
const texts: Record<string, string | undefined> = {};
for (const f of own) texts[f] = capture(`self-${f}`, `/proc/self/${f}`);

try {
  save("self-ns-pid", "ok", `${readlinkSync("/proc/self/ns/pid")}\n`);
} catch (e) {
  save("self-ns-pid", errnoOf(e) === "ENOENT" ? "absent" : errnoOf(e));
}

capture("meminfo", "/proc/meminfo");
capture("pid1-status", "/proc/1/status");
for (const k of [
  "overflowuid",
  "pid_max",
  "core_pattern",
  "yama/ptrace_scope",
  "apparmor_restrict_unprivileged_userns",
]) {
  capture(`sys-kernel-${k.replace("/", "-")}`, `/proc/sys/kernel/${k}`);
}
capture("sys-user-max_user_namespaces", "/proc/sys/user/max_user_namespaces");
capture("os-release", "/etc/os-release");

// The own cgroup and each ancestor up to the cgroup2 mount.
const octal = (s: string) =>
  s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8)));
const cgroupLevels: { level: number; path: string }[] = [];
let cgroupNote: string | undefined;
const v2 = (texts.cgroup ?? "").split("\n").find((l) => l.startsWith("0::"));
const mount = (texts.mountinfo ?? "")
  .split("\n")
  .map((l) => l.split(" "))
  .map((f) => ({ root: octal(f[3] ?? ""), point: octal(f[4] ?? ""), sep: f.indexOf("-") }))
  .find(
    (m, i, all) =>
      m.sep > 0 &&
      (texts.mountinfo ?? "").split("\n")[i]?.split(" ")[m.sep + 1] === "cgroup2" &&
      all[i] === m,
  );
if (v2 === undefined || mount === undefined) {
  cgroupNote = "no cgroup2 membership or mount; no cgroup files read";
} else {
  let rel = v2.slice(3);
  if (mount.root !== "/" && rel.startsWith(mount.root)) rel = rel.slice(mount.root.length) || "/";
  for (let level = 0; level < MAX_CGROUP_LEVELS; level++) {
    cgroupLevels.push({ level, path: rel });
    for (const f of [
      "pids.max",
      "pids.current",
      "memory.max",
      "memory.current",
      "memory.stat",
      "memory.oom.group",
      "cgroup.controllers",
    ]) {
      capture(`cgroup-${level}-${f}`, join(mount.point, rel, f));
    }
    if (rel === "/" || rel === "") break;
    rel = posix.dirname(rel);
    if (level === MAX_CGROUP_LEVELS - 1) cgroupNote = "cgroup walk stopped at the level cap";
  }
}

let shTarget: string;
try {
  shTarget = readlinkSync("/bin/sh");
} catch (e) {
  shTarget = `(${errnoOf(e)})`;
}

const manifest = {
  image: label,
  kernelRelease: release(),
  binShTarget: scrub(shTarget),
  uid: process.getuid?.() ?? null,
  date: new Date().toISOString(),
  maxBytesPerFile: MAX_BYTES,
  cgroupLevels: cgroupLevels.map((l) => ({ level: l.level, path: scrub(l.path) })),
  cgroupNote,
  files,
};
writeFileSync(join(out, "manifest.json"), `${scrub(JSON.stringify(manifest, null, 2))}\n`);
