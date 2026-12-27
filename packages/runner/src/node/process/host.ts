// The host's own facts for a spawn (ADR 0024 sections 2 and 4, slice 6a): its pid and pid namespace, the pinned runner's
// pin and integrityDigest from gen/integrity.js, the real paths of Node and the package, and the package files the limit shell
// tests. Read once per pool start from the host's own /proc and package tree, never from a child.
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { integrityDigest, pin } from "../../../gen/integrity.js";
import { selectPackageFiles } from "../../process/shell.ts";

export type HostFacts = Readonly<{
  pid: number;
  pidNamespace: string; // readlink /proc/self/ns/pid
  pin: string; // gen/integrity.js's pin
  integrity: string; // gen/integrity.js's integrityDigest (lowercase hex SHA-256 of its other exports)
  node: string; // realpath of process.execPath
  root: string; // realpath of the package root
  entry: string; // the child entry under root
  code: "dist" | "src"; // child.js under dist/, or child.ts under src/ in a source checkout
  packageFiles: readonly string[]; // selectPackageFiles over a walk of the root
  userNamespace: boolean; // /proc/self/uid_map is not the identity map
}>;

// The tree is a package of a few hundred files; a count past this is not that package, and the shell's argument list
// must stay well under the kernel's limit.
const MAX_FILES = 4096;

type Entry = { path: string; kind: "file" | "dir" | "link" | "other" };

// The root's own entries, then everything under gen/ and the code directory. node_modules and the rest are not walked:
// the shell tests the files the child loads, and a link directly under the root is kept so the shell refuses it.
function walk(root: string, code: "dist" | "src"): Entry[] {
  const out: Entry[] = [];
  const visit = (dir: string, recurse: boolean): void => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, d.name);
      const kind = d.isSymbolicLink()
        ? "link"
        : d.isDirectory()
          ? "dir"
          : d.isFile()
            ? "file"
            : "other";
      out.push({ path, kind });
      if (out.length > MAX_FILES) {
        throw new Error("restact: the package tree under " + root + " has too many entries");
      }
      if (kind === "dir" && recurse) visit(path, true);
    }
  };
  visit(root, false);
  for (const sub of ["gen", code]) {
    try {
      visit(join(root, sub), true);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return out;
}

// Absent on a kernel without Yama. The caller judges the text and the error.
export function readPtraceScope(): string {
  return readFileSync("/proc/sys/kernel/yama/ptrace_scope", "utf8");
}

// The real paths of Node and the package, the two that a preset puts into a child's view.
export function hostPaths(): Readonly<{ node: string; root: string }> {
  return {
    node: realpathSync(process.execPath),
    root: realpathSync(fileURLToPath(new URL("../../..", import.meta.url))),
  };
}

export function readHostFacts(): HostFacts {
  const { node, root } = hostPaths();
  const code = import.meta.url.endsWith(".ts") ? "src" : "dist";
  const ext = code === "src" ? ".ts" : ".js";
  const map = readFileSync("/proc/self/uid_map", "utf8").trim().split(/\s+/);
  const identity = map.length === 3 && map[0] === "0" && map[1] === "0" && map[2] === "4294967295";
  return {
    pid: process.pid,
    pidNamespace: readlinkSync("/proc/self/ns/pid"),
    pin,
    integrity: integrityDigest,
    node,
    root,
    entry: join(root, code, "node", "process", "child" + ext),
    code,
    packageFiles: selectPackageFiles(walk(root, code), { root, code }),
    userNamespace: !identity,
  };
}
