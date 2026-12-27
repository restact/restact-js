// The open-file check of the executor server's start (ADR 0042, amendment of 2026-12-23). Past the soft limit accept
// fails for every client and a spawn for every call, so a limit below the need refuses the start.
import type { ServerRefusal } from "./refusals.ts";

// Each child holds stdin, stdout, stderr and bubblewrap's status stream.
export const FILES_PER_CHILD = 4;
// A margin for the process itself, the uid helper and a spawn in progress.
export const OWN_FILES = 64;

export type FileNeed = Readonly<{ acceptCap: number; maxProcesses: number }>;

// The soft column of /proc/self/limits; undefined for anything that is not one readable limit.
export function softOpenFiles(limits: string): number | "unlimited" | undefined {
  const lines = limits.split("\n").filter((l) => l.startsWith("Max open files"));
  const [line] = lines;
  if (lines.length !== 1 || line === undefined) return undefined;
  const value = /^Max open files[ \t]+(\S+)/.exec(line)?.[1];
  if (value === "unlimited") return value;
  return value !== undefined && /^[0-9]+$/.test(value) ? Number(value) : undefined;
}

export function neededFiles(n: FileNeed): number {
  return n.acceptCap + n.maxProcesses * FILES_PER_CHILD + OWN_FILES;
}

// A limit that cannot be read is not a pass.
export function checkOpenFiles(limits: string | undefined, n: FileNeed): ServerRefusal | undefined {
  const soft = limits === undefined ? undefined : softOpenFiles(limits);
  if (soft === undefined) return { code: "open-files", values: { why: "unreadable" } };
  const need = neededFiles(n);
  if (soft === "unlimited" || soft >= need) return undefined;
  return {
    code: "open-files",
    values: {
      soft,
      need,
      acceptCap: n.acceptCap,
      children: n.maxProcesses * FILES_PER_CHILD,
      own: OWN_FILES,
    },
  };
}
