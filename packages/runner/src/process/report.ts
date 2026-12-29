// The containment report of a process pool (ADR 0024 section 1): what the proof established and what the preset does not
// contain. It holds no secret and is never put in discovery, /openapi.json or a response. Pure.
import type { Containment } from "../external/wire.ts";
import { type CheckedProcessOptions, STACK_LIMIT_BYTES } from "./options.ts";
import type { ContainmentProof } from "./proof.ts";

// ADR 0024's threat model, as the lines an operator reads. Each is printable ASCII and at most 256 bytes, and a list has
// at most 32 lines, the wire's caps.
export const NOT_CONTAINED: Readonly<
  Record<"bubblewrap" | "uid" | "operator" | "none", readonly string[]>
> = Object.freeze({
  operator: Object.freeze([
    "The network is not tested: an escaped verb has what the launcher leaves open.",
    "The child's groups are not compared with the host's: a group that the launcher adds, such as docker, gives an escaped verb its files and sockets.",
    "Other children, processes that outlive the call, and the host's other files and processes are not tested.",
    "An escaped verb can exhaust the host's memory: each process has its own data limit, no task limit applies, and shared memory is not counted.",
    "An escaped verb may read the launcher's env, in /proc/1/environ for one: put no secret in it.",
    "Cgroup files that the child can write are not tested.",
    "The launcher's programs, and the /bin/sh, env, cat, readlink and libraries inside it, are trusted; startup does not check who can write them.",
    "Where end exits 0 while a process of the child runs, that process keeps running after the call.",
    "No filter on system calls is tested: a kernel bug is open to an escaped verb.",
  ]),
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

const SOCKET_NOT_TESTED =
  "The executor server's socket directory was not tested: an escaped verb may connect to the server and submit jobs as a client.";

export type YamaWarning = "yama-scope-0" | "yama-absent" | "yama-unreadable";

const SURVIVOR = Object.freeze({
  line: "At Yama scope 0 or with no Yama, an escaped verb can keep its sandbox's processes past the call by tracing the sandbox's init; by the kernel's documentation kernel.yama.ptrace_scope 1 prevents the attach.",
  attach:
    "which by the kernel's documentation prevents an escaped verb from tracing its sandbox's init",
});

// What the bubblewrap preset says at scope 0: the report's line and the host-setting event's fix.
export const YAMA_WARNINGS: Readonly<Record<YamaWarning, Readonly<{ line: string; fix: string }>>> =
  Object.freeze({
    "yama-scope-0": Object.freeze({
      line: SURVIVOR.line,
      fix: "set kernel.yama.ptrace_scope to 1, " + SURVIVOR.attach,
    }),
    "yama-absent": Object.freeze({
      line: SURVIVOR.line,
      fix: "use a kernel with Yama and set kernel.yama.ptrace_scope to 1, " + SURVIVOR.attach,
    }),
    "yama-unreadable": Object.freeze({
      line: "kernel.yama.ptrace_scope could not be read: at scope 0 an escaped verb can keep its sandbox's processes past the call by tracing the sandbox's init.",
      fix:
        "let the host read /proc/sys/kernel/yama/ptrace_scope and set kernel.yama.ptrace_scope to 1, " +
        SURVIVOR.attach,
    }),
  });

// Only 1, 2 and 3 are quiet. Anything else warns, and a failed read never throws.
export function yamaWarning(read: () => string): YamaWarning | undefined {
  try {
    const text = read();
    if (/^[123]\n?$/.test(text)) return undefined;
    return /^0\n?$/.test(text) ? "yama-scope-0" : "yama-unreadable";
  } catch (e) {
    return (e as { code?: unknown } | null | undefined)?.code === "ENOENT"
      ? "yama-absent"
      : "yama-unreadable";
  }
}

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
  yama?: YamaWarning,
  extraReachTargets?: boolean, // whether the pool was given any
): ContainmentReport {
  // Own member only: a proof with no preset launcher has none.
  const preset = Object.hasOwn(proof, "preset") ? proof.preset : undefined;
  // An operator's launcher has no preset of its own in the proof: the options say it.
  const operator = o.wrapper.k === "operator";
  const name = operator ? "operator" : (preset?.name ?? "none");
  const limits = Object.freeze({
    memoryLimitBytes: o.memoryLimitBytes,
    ...(o.taskLimit === undefined ? {} : { taskLimit: o.taskLimit }),
    stackBytes: STACK_LIMIT_BYTES as 8388608,
  });
  const added = [
    ...(name !== "none" && proof.reach !== "tested" ? NOT_RUN : []),
    ...(yama === undefined ? [] : [YAMA_WARNINGS[yama].line]),
    ...(extraReachTargets === true && proof.reach !== "tested" ? [SOCKET_NOT_TESTED] : []),
  ];
  return Object.freeze({
    preset: name,
    presetVersion: preset === undefined ? "none" : presetVersionOf(preset.version),
    reach: proof.reach === "tested" ? "test" : proof.reach === "floor" ? "floor" : "skip",
    uncontained: o.uncontained,
    notContained:
      added.length === 0 ? NOT_CONTAINED[name] : Object.freeze([...NOT_CONTAINED[name], ...added]),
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
