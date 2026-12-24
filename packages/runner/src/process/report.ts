// The containment report of a process pool (ADR 0024 section 1): what the proof established and what the preset does not
// contain. It holds no secret and is never put in discovery, /openapi.json or a response. Pure.
import type { Containment } from "../external/wire.ts";
import { type CheckedProcessOptions, STACK_LIMIT_BYTES } from "./options.ts";
import type { ContainmentProof } from "./proof.ts";

// ADR 0024's threat model, as the lines an operator reads. Each is printable ASCII and at most 256 bytes, and a list has
// at most 32 lines, the wire's caps.
export const NOT_CONTAINED: Readonly<Record<"bubblewrap" | "uid" | "none", readonly string[]>> =
  Object.freeze({
    none: Object.freeze([
      "An escaped verb runs as the host's user with the host's files.",
      "An escaped verb has the host's network.",
      "An escaped verb can read the host's environment, including secrets in it.",
      "An escaped verb can signal the host and the other children.",
      "At Yama scope 0 an escaped verb can read the memory of the host and the other children, with credentials and other callers' inputs.",
      "A process an escaped verb starts can outlive the call.",
      "An escaped verb can write the package's files.",
      "An escaped verb can exhaust the host's memory: each process it starts has its own data limit, no task limit applies, and shared memory is not counted.",
      "No wrapper confines the child: only the limit shell's rlimits apply.",
    ]),
    bubblewrap: Object.freeze([
      "An escaped verb can exhaust the host's memory: each process has its own data limit, and anonymous and SysV shared memory is not counted.",
      "An escaped verb can load the machine with up to taskLimit processes.",
      "No seccomp filter restricts the child's system calls: a kernel bug is open to an escaped verb.",
      "An escaped verb can read the system directories, Node and the package, read-only.",
      "A workspace checkout's .env in the package is readable inside the sandbox.",
    ]),
    uid: Object.freeze([
      "The host's network is open to a slot.",
      "A slot can write wherever its uid may outside the package, and what it leaves stays after the call.",
      "An escaped verb can exhaust the host's memory: anonymous and SysV shared memory is not counted, and SysV segments, empty files and symbolic links in /dev/shm and /tmp outlive the kill; a long link holds a page of memory.",
      "No seccomp or Landlock filter restricts a slot's system calls: a kernel bug reaches the helper, the host's equal.",
      "If the host loads code from /tmp, an escaped verb can run its code as the host, with the host's uid and capabilities.",
      "While no helper runs, a slot's processes keep the network, CPU and slot past the deadline; maxProcesses such slots leave every call unavailable.",
      "After such a loss a restarted host refuses the uid range until the container restarts.",
      "setpriv's loader and libraries, /bin/sh, env, cat and readlink are trusted to be root-owned and closed; startup does not check them.",
      "A slot that can write setpriv's loader or a library it loads runs its own code as the host, with its four capabilities, at the next start.",
      "A slot that can write /bin/sh, env, cat or readlink carries an escape into later calls: https://github.com/restact/restact-js/issues/635",
      "A slot can read every file others may read, such as 0644 configuration and secret and token mounts, and every process's command line.",
    ]),
  });

const NOT_RUN = Object.freeze([
  "The reach test did not run: what an escaped verb can reach was not tested on this host.",
]);

export type ContainmentReport = Containment &
  Readonly<{
    limits: Readonly<{ memoryLimitBytes: number; taskLimit?: number; stackBytes: 8388608 }>;
    wasmMaxMemoryBytes: number;
    uidRange?: Readonly<{ first: number; last: number; helper: number }>;
  }>;

const VERSION_BYTES = 64;
// A launcher's version line is its own text: it is cut to 64 bytes and anything outside printable ASCII is replaced.
const presetVersionOf = (v: string): string =>
  v.replace(/[^\x20-\x7e]/g, "?").slice(0, VERSION_BYTES);

export function containmentReport(
  o: CheckedProcessOptions,
  proof: ContainmentProof,
): ContainmentReport {
  const preset = proof.preset;
  const name = preset?.name ?? "none";
  const limits = Object.freeze({
    memoryLimitBytes: o.memoryLimitBytes,
    ...(o.taskLimit === undefined ? {} : { taskLimit: o.taskLimit }),
    stackBytes: STACK_LIMIT_BYTES as 8388608,
  });
  return Object.freeze({
    preset: name,
    presetVersion: preset === undefined ? "none" : presetVersionOf(preset.version),
    reach: proof.reach === "tested" ? "test" : "skip",
    uncontained: o.uncontained,
    notContained:
      preset !== undefined && proof.reach !== "tested"
        ? Object.freeze([...NOT_CONTAINED[name], ...NOT_RUN])
        : NOT_CONTAINED[name],
    limits,
    wasmMaxMemoryBytes: o.wasmMaxMemoryBytes,
    ...(preset?.name === "uid"
      ? {
          uidRange: Object.freeze({
            first: preset.uidBase,
            last: preset.uidBase + preset.slots,
            helper: preset.uidBase + preset.slots,
          }),
        }
      : {}),
  });
}
