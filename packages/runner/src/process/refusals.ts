// The refusal catalogue of the process executor (ADR 0024 section 4) and the text each refusal gives an operator.
// Host side only: the child never loads this module. A value or a raw line can come from a host file or a shell, so it
// goes through escapeAndCut and can never add a line that reads like Fix:, Opt-out: or Docs:.
import { escapeAndCut } from "../stubs.ts";
import { MIB } from "./options.ts";

export const DOCS_PAGE = "docs/process-executor.md";

const CODES = [
  "not-linux",
  "mem-available",
  "host-pid-namespace",
  "host-file-unreadable",
  "path-chars",
  "cgroup-pids",
  "cgroup-oom-group",
  "reach-self-signal",
  "reach-self-environ",
  "reach-dev-null-write",
  "reach-self-proc-owner",
  "reach-mountinfo-read",
  "reach-package-read",
  "reach-nspid-self",
  "reach-root-mount",
  "reach-pidns-read",
  "reach-cap-prm",
  "reach-no-new-privs",
  "reach-core-pattern",
  "reach-dev-null-owner",
  "reach-host-signal",
  "reach-host-environ",
  "reach-helper-signal",
  "reach-helper-environ",
  "reach-package-append",
  "reach-path-symlink",
  "reach-package-mount",
  "reach-path-writable",
  "reach-owned-mount",
  "reach-secret-readable",
  "shell-ulimit",
  "shell-limits",
  "shell-cd",
  "shell-usage",
  "canary-start",
  "task-limit",
  "canary-hello",
  "canary-breach",
  "canary-timeout",
  "proof-control",
  "proof-memory-low",
  "proof-memory-unlimited",
  "proof-canary-lost",
  "proof-identity",
  "proof-end",
  "proof-descriptors",
  "proof-environment",
  "proof-limits",
] as const;

export type RefusalCode = (typeof CODES)[number];
export const REFUSAL_CODES: readonly RefusalCode[] = Object.freeze([...CODES]);

export type Refusal = Readonly<{
  code: RefusalCode;
  values: Readonly<Record<string, string | number | bigint>>;
  raw?: string;
}>;

type Values = Refusal["values"];
type OptOut = "none" | "general" | "launcher";
type Entry = {
  cause: (v: Values) => string;
  // undefined is "Fix: none known that keeps containment."
  fix: ((v: Values) => string) | undefined;
  optOut: OptOut;
};

// A value as the Cause shows it: a string through escapeAndCut (quoted), a number or bigint as decimal digits.
// A key the caller did not give reads "unknown", so a text is always whole.
function val(v: Values, key: string): string {
  if (!Object.hasOwn(v, key)) return "unknown";
  const x = v[key];
  return typeof x === "string" ? escapeAndCut(x).line : String(x);
}
// A byte count with its MiB, one decimal at most.
function bytes(v: Values, key: string): string {
  if (!Object.hasOwn(v, key)) return "unknown";
  const x = v[key];
  if (typeof x === "string") return escapeAndCut(x).line;
  if (typeof x !== "number") return String(x);
  return String(x) + " bytes (" + String(Math.round((x / MIB) * 10) / 10) + " MiB)";
}
// Largest figures that fit, which preconditions add under these keys when they have computed them.
function fit(v: Values, key: string, what: string): string {
  return Object.hasOwn(v, key) ? " (" + what + " " + val(v, key) + " fits)" : "";
}

// ADR 0024 "Threat model" and ruling 21: one text for every code that offers the opt-out.
const UNCONTAINED_COST =
  "an engine escape then owns a process of the host's uid, reads the host's `environ`, signals the host and its siblings, " +
  "writes the package files and outlives its call; it is for internal systems, trusted code and development, and code " +
  "chosen or deployed without a person's review by an agent that reads untrusted content is not trusted code";

const REACH_FIX =
  "the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files";
const PRIVILEGE_FIX =
  "use a launcher that sets NoNewPrivs and drops every capability: the bubblewrap preset or the uid preset";
const UID_FIX = "run the host as a uid of its own (a service with `User=`) or use the uid preset";
const ESCAPE_FIX =
  "run the children in a pid namespace of their own or under another uid: the bubblewrap preset (the default) or the uid preset";
const WRITE_FIX =
  "make Node and the package read-only to the child, by every name it can reach: the bubblewrap preset binds both read-only; " +
  "in the uid preset, use files the slot uid neither owns nor can write";
const ULIMIT_FIX =
  "use a /bin/sh whose ulimit sets -d, -t, -c and -u or -p (dash, bash, busybox ash); a hard limit below the value is raised where the host starts";
const SHELL_LIMITS_FIX =
  "use a launcher that leaves the shell's limits in force, and " + ULIMIT_FIX;
const HELLO_FIX =
  "reinstall the package, so that host and child are one build; a codec reason means bytes reached the child's stdout before Node, " +
  "and a launcher must pass descriptors 0 to 2 byte for byte";

const ENTRIES: Record<RefusalCode, Entry> = {
  "not-linux": {
    cause: (v) =>
      "process.platform is " + val(v, "platform") + ", and the process pool runs on Linux only",
    fix: () => "run the pool on Linux; on macOS, createPool serves local testing",
    optOut: "none",
  },
  "mem-available": {
    cause: (v) =>
      "MemAvailable is " +
      bytes(v, "memAvailable") +
      ", below 2.5 times memoryLimitBytes (" +
      bytes(v, "limit") +
      "), which is " +
      bytes(v, "needed"),
    fix: () =>
      "free memory on the host, or set memoryLimitBytes to at most MemAvailable divided by 2.5 and not below 384 MiB",
    optOut: "none",
  },
  "host-pid-namespace": {
    cause: (v) =>
      "the NSpid line of /proc/self/status reads " +
      val(v, "nspid") +
      ", where the host's own pid " +
      val(v, "hostPid") +
      " has to be its only entry",
    fix: () =>
      "give the host a /proc of its own pid namespace; do not bind a parent's /proc into the container",
    optOut: "none",
  },
  "host-file-unreadable": {
    cause: (v) => "the host cannot read " + val(v, "path") + ": " + val(v, "reason"),
    fix: () => "let the host's uid read that file",
    optOut: "none",
  },
  "path-chars": {
    cause: (v) => val(v, "path") + " holds white space or a backslash",
    fix: () =>
      "install Node and the package under paths without white space or a backslash, since the limit shell matches mountinfo as text",
    optOut: "general",
  },
  "cgroup-pids": {
    cause: (v) =>
      "the cgroup " +
      val(v, "cgroup") +
      " allows " +
      val(v, "pidsMax") +
      " pids and holds " +
      val(v, "pidsCurrent") +
      ", and maxProcesses times (taskLimit + 1) needs " +
      val(v, "needed"),
    fix: (v) =>
      "raise the pod's or unit's pids limit first (" +
      "`--pids-limit`, `TasksMax=`" +
      "), then lower maxProcesses" +
      fit(v, "fitMaxProcesses", "at most") +
      " or taskLimit" +
      fit(v, "fitTaskLimit", "at most"),
    optOut: "launcher",
  },
  "cgroup-oom-group": {
    cause: (v) =>
      "the cgroup " +
      val(v, "cgroup") +
      " has memory.oom.group " +
      val(v, "oomGroup") +
      ", so one over-limit process ends every process in it, and the worst case, maxProcesses times (memoryLimitBytes plus 64 MiB) plus maxQueuedBytes " +
      val(v, "maxQueuedBytes") +
      ", is " +
      bytes(v, "worstCase") +
      ", more than MemAvailable of " +
      bytes(v, "memAvailable") +
      " or the room of " +
      bytes(v, "room") +
      " that memory.max leaves",
    fix: (v) =>
      "use a host cgroup with memory.oom.group 0 first (the kubelet's singleProcessOOMKill), then lower maxProcesses" +
      fit(v, "fitMaxProcesses", "at most") +
      " or memoryLimitBytes" +
      fit(v, "fitMemoryLimitBytes", "at most"),
    optOut: "none",
  },
  "reach-self-signal": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: signal 0 to the shell's own pid " +
      val(v, "pid") +
      " did not succeed",
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-self-environ": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: the shell could not read the environ of its own pid " +
      val(v, "pid"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-dev-null-write": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: the shell could not open " +
      val(v, "path") +
      " to write",
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-self-proc-owner": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: the shell does not own " +
      val(v, "path") +
      ", its own /proc entry",
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-mountinfo-read": {
    cause: (v) =>
      "the control " + val(v, "control") + " failed: the shell could not read " + val(v, "path"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-package-read": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: the shell could not open the package file " +
      val(v, "path") +
      " to read",
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-nspid-self": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: the NSpid line of /proc/self/status is not the shell's own pid " +
      val(v, "pid") +
      " alone",
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-root-mount": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: the mount id of a descriptor open on " +
      val(v, "path") +
      " is not in mountinfo",
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-pidns-read": {
    cause: (v) =>
      "the control " +
      val(v, "control") +
      " failed: the pid namespace link under " +
      val(v, "path") +
      " did not read as pid:[N]",
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-cap-prm": {
    cause: (v) =>
      "the child holds capabilities: its " +
      val(v, "set") +
      " is " +
      val(v, "value") +
      ", where 0 is required",
    fix: () => PRIVILEGE_FIX,
    optOut: "general",
  },
  "reach-no-new-privs": {
    cause: (v) =>
      "the child can gain privileges: its " +
      val(v, "set") +
      " is " +
      val(v, "value") +
      ", where 1 is required",
    fix: () => PRIVILEGE_FIX,
    optOut: "general",
  },
  "reach-core-pattern": {
    cause: (v) =>
      "the child, running as uid " +
      val(v, "uid") +
      ", could open " +
      val(v, "path") +
      " to append",
    fix: () => UID_FIX,
    optOut: "general",
  },
  "reach-dev-null-owner": {
    cause: (v) =>
      "the child owns " +
      val(v, "path") +
      ": it runs as uid " +
      val(v, "uid") +
      ", the uid that owns the machine's device nodes",
    fix: () => UID_FIX,
    optOut: "general",
  },
  "reach-host-signal": {
    cause: (v) =>
      "the attempt " +
      val(v, "control") +
      " worked: signal 0 reached the host's pid " +
      val(v, "pid"),
    fix: () => ESCAPE_FIX,
    optOut: "general",
  },
  "reach-host-environ": {
    cause: (v) =>
      "the attempt " +
      val(v, "control") +
      " worked: the child opened the environ of the host's pid " +
      val(v, "pid") +
      " to read",
    fix: () => ESCAPE_FIX,
    optOut: "general",
  },
  "reach-helper-signal": {
    cause: (v) =>
      "the attempt " +
      val(v, "control") +
      " worked: signal 0 reached the helper's pid " +
      val(v, "pid"),
    fix: () => ESCAPE_FIX,
    optOut: "general",
  },
  "reach-helper-environ": {
    cause: (v) =>
      "the attempt " +
      val(v, "control") +
      " worked: the child opened the environ of the helper's pid " +
      val(v, "pid") +
      " to read",
    fix: () => ESCAPE_FIX,
    optOut: "general",
  },
  "reach-package-append": {
    cause: (v) => "the child could open the package file " + val(v, "path") + " to append",
    fix: () => WRITE_FIX,
    optOut: "general",
  },
  "reach-path-symlink": {
    cause: (v) =>
      val(v, "path") +
      " is a symbolic link, so the child can reach the package or Node by another name",
    fix: () => WRITE_FIX,
    optOut: "general",
  },
  "reach-package-mount": {
    cause: (v) => "a mount point lies inside the package root at " + val(v, "path"),
    fix: () => WRITE_FIX,
    optOut: "general",
  },
  "reach-path-writable": {
    cause: (v) =>
      "the child can write " + val(v, "path") + ", which holds or leads to the package or Node",
    fix: () => WRITE_FIX,
    optOut: "general",
  },
  "reach-owned-mount": {
    cause: (v) =>
      "the child owns " +
      val(v, "path") +
      ", which has no read-only mount of its own, or its device has a writable mount",
    fix: () => WRITE_FIX,
    optOut: "general",
  },
  "reach-secret-readable": {
    cause: (v) =>
      "the child can open " +
      val(v, "path") +
      ", a file under /run/secrets or /var/run/secrets, to read",
    fix: () =>
      "mount that secret where the child cannot read it, or use the bubblewrap preset, which binds no /run",
    optOut: "general",
  },
  "shell-ulimit": {
    cause: (v) =>
      "the limit shell could not set ulimit " + val(v, "limit") + " to " + val(v, "value"),
    fix: () => ULIMIT_FIX,
    optOut: "none",
  },
  "shell-limits": {
    cause: (v) =>
      "/proc/self/limits shows " +
      val(v, "limit") +
      " at soft " +
      val(v, "soft") +
      " and hard " +
      val(v, "hard") +
      ", where " +
      val(v, "wanted") +
      " was set",
    fix: () => ULIMIT_FIX,
    optOut: "none",
  },
  "shell-cd": {
    cause: () => "the limit shell could not change directory to /",
    fix: () => "the launcher must provide / as a directory the child can enter",
    optOut: "none",
  },
  "shell-usage": {
    cause: (v) =>
      "the limit shell refused its own arguments (" +
      val(v, "reason") +
      "), which is an internal fault: report it with this text",
    fix: undefined,
    optOut: "none",
  },
  "canary-start": {
    cause: (v) =>
      "the first child ended before its hello: " + val(v, "status") + " at step " + val(v, "step"),
    fix: () =>
      "the launcher must provide /bin/sh, /usr/bin/env, readlink, Node and the package; the child's stderr follows in the Raw line when it wrote any",
    optOut: "none",
  },
  "task-limit": {
    cause: (v) =>
      "Node did not run under a taskLimit of " +
      val(v, "taskLimit") +
      ": the child ended with " +
      val(v, "status") +
      ", and the host has a user namespace of its own: " +
      val(v, "ownUserNamespace"),
    fix: () =>
      "raise taskLimit, up to 1024; without a user namespace of its own, another container on this kernel may use the same uids and share the count",
    optOut: "launcher",
  },
  "canary-hello": {
    cause: (v) => "the child's hello was refused: " + val(v, "reason"),
    fix: () => HELLO_FIX,
    optOut: "none",
  },
  "canary-breach": {
    cause: (v) =>
      "the child broke the protocol on the probe " + val(v, "probe") + ": " + val(v, "fault"),
    fix: () => HELLO_FIX,
    optOut: "none",
  },
  "canary-timeout": {
    cause: (v) =>
      "the child did not answer the probe " +
      val(v, "probe") +
      " at step " +
      val(v, "step") +
      " within " +
      val(v, "waitMs") +
      " ms",
    fix: () => "use a host with CPU to spare at startup",
    optOut: "none",
  },
  "proof-control": {
    cause: (v) =>
      "the control child, with no data limit, reached " +
      bytes(v, "reached") +
      " where 1.25 times the limit is " +
      bytes(v, "controlBytes") +
      " (died: " +
      val(v, "died") +
      ")",
    fix: () =>
      "leave room for 1.25 times memoryLimitBytes per child in the container's or cgroup's memory.max, or lower memoryLimitBytes",
    optOut: "none",
  },
  "proof-memory-low": {
    cause: (v) =>
      "a canary stopped growing at " +
      bytes(v, "reached") +
      ", below the band " +
      bytes(v, "bandLow") +
      " to " +
      bytes(v, "bandHigh") +
      " (0.5 to 1 times the limit)",
    fix: () =>
      "find what else counts in the data limit: a preloaded library or a lower hard limit in the launcher",
    optOut: "none",
  },
  "proof-memory-unlimited": {
    cause: (v) =>
      "a canary reached " +
      bytes(v, "reached") +
      " and was stopped at " +
      bytes(v, "stop") +
      ", above the limit of " +
      bytes(v, "limit") +
      ", so no data limit held",
    fix: () =>
      "the launcher must leave the shell's limits in force: the shell runs inside the wrapper, last",
    optOut: "none",
  },
  "proof-canary-lost": {
    cause: (v) =>
      "the canary " +
      val(v, "canary") +
      " ended with " +
      val(v, "status") +
      " while another held its memory",
    fix: () =>
      "one cgroup around every child with less than two limits of room ends them together: raise its memory.max or lower memoryLimitBytes",
    optOut: "none",
  },
  "proof-identity": {
    cause: (v) =>
      "the host found " +
      val(v, "matches") +
      " processes for the child " +
      val(v, "id") +
      " in its own /proc, where one is needed, " +
      "and the child's NSpid line reads " +
      val(v, "nspid"),
    fix: () =>
      "run the children in the host's pid namespace or one below it, under a /proc the host reads",
    optOut: "none",
  },
  "proof-end": {
    cause: (v) =>
      "the process " +
      val(v, "pid") +
      " was not ended within " +
      val(v, "waitMs") +
      " ms: the check " +
      val(v, "check") +
      " failed",
    fix: () =>
      "use a launcher whose group SIGKILL ends every process of the child within 1 s; one that starts a new session needs an end",
    optOut: "none",
  },
  "proof-descriptors": {
    cause: (v) =>
      "the child reports descriptor " +
      val(v, "descriptor") +
      " open, where the one given too many has to be closed",
    fix: () => "use a launcher that opens no descriptor after the shell",
    optOut: "none",
  },
  "proof-environment": {
    cause: (v) =>
      "the child's environment holds " +
      val(v, "count") +
      " names (" +
      val(v, "names") +
      "), where none is allowed",
    fix: () => "use a launcher that runs nothing between env -i and Node",
    optOut: "none",
  },
  "proof-limits": {
    cause: (v) =>
      "the child's /proc/self/limits shows " +
      val(v, "limit") +
      " at soft " +
      val(v, "soft") +
      " and hard " +
      val(v, "hard") +
      ", where " +
      val(v, "wanted") +
      " was set",
    fix: () => SHELL_LIMITS_FIX,
    optOut: "none",
  },
};

const NO_OPT_OUT = "Opt-out: none clears this.";
function optOutLine(o: OptOut): string {
  if (o === "none") return NO_OPT_OUT;
  const scope = o === "launcher" ? " with no `launcher`" : "";
  return "Opt-out: `uncontained: true`" + scope + ", which costs " + UNCONTAINED_COST + ".";
}

export function refusalText(r: Refusal): string {
  const e = Object.hasOwn(ENTRIES, r.code) ? ENTRIES[r.code] : undefined;
  if (e === undefined) throw new TypeError("restact: unknown refusal code");
  const lines = [
    "restact: the process pool did not start (" + r.code + ").",
    "Cause: " + e.cause(r.values) + ".",
    e.fix === undefined
      ? "Fix: none known that keeps containment."
      : "Fix: " + e.fix(r.values) + ".",
    optOutLine(e.optOut),
    "Docs: " + DOCS_PAGE + "#" + r.code,
  ];
  if (r.raw !== undefined) lines.push("Raw: " + escapeAndCut(r.raw).line);
  return lines.join("\n");
}

export class ProcessPoolRefusedError extends Error {
  readonly code: RefusalCode;
  readonly refusals: readonly Refusal[];
  constructor(refusals: readonly Refusal[], message: string) {
    super(message);
    this.name = "ProcessPoolRefusedError";
    this.code = (refusals[0] as Refusal).code;
    this.refusals = refusals;
  }
}

// One rejection for every refusal found, in the catalogue's order. A single refusal is its own text.
export function refuse(rs: readonly Refusal[]): ProcessPoolRefusedError {
  if (rs.length === 0) throw new TypeError("restact: refuse needs at least one refusal");
  const order = (r: Refusal) => REFUSAL_CODES.indexOf(r.code);
  const sorted = Object.freeze([...rs].sort((a, b) => order(a) - order(b)));
  if (sorted.length === 1)
    return new ProcessPoolRefusedError(sorted, refusalText(sorted[0] as Refusal));
  const blocks = sorted.map((r) => refusalText(r).split("\n").slice(1).join("\n"));
  const header =
    "restact: the process pool did not start: " + String(sorted.length) + " preconditions failed.";
  return new ProcessPoolRefusedError(sorted, header + "\n" + blocks.join("\n\n"));
}
