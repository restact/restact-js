// The refusal catalogue of the process executor (ADR 0024 section 4) and the text each refusal gives an operator.
// Host side only: the child never loads this module. A value or a raw line can come from a host file or a shell, so it
// goes through escapeAndCut and can never add a line that reads like Fix:, Opt-out: or Docs:.
import { escapeAndCut } from "../stubs.ts";
import { COST_BASE } from "./cost.ts";
import { MIB, UID_MIN_PROCESSES } from "./options.ts";
import {
  LOADER_REPLACED,
  NSS_PREFIX,
  NSSWITCH,
  RELATIVE_SEARCH_DIR,
  SETPRIV,
  SETPRIV_BIN,
  UNKNOWN_ARCH,
  USR_NSSWITCH,
} from "./uid.ts";

// A full URL: an installed package has no docs directory to open.
export const DOCS_PAGE = "https://github.com/restact/restact-js/blob/main/docs/process-executor.md";

const CODES = [
  "not-linux",
  "not-node",
  "mem-available",
  "host-pid-namespace",
  "host-file-unreadable",
  "host-pid-one",
  "path-chars",
  "cgroup-pids",
  "cgroup-oom-group",
  "bwrap-absent",
  "bwrap-setuid",
  "bwrap-options",
  "bwrap-layout",
  "uid-capabilities",
  "setpriv-absent",
  "setpriv-writable",
  "uid-program-writable",
  "uid-program-unlisted",
  "setpriv-options",
  "uid-range",
  "uid-proc-hidden",
  "uid-tmp-writable",
  "launcher-absent",
  "bwrap-userns",
  "bwrap-apparmor",
  "bwrap-setup",
  "helper-start",
  "uid-range-busy",
  "uid-slot-ids",
  "reach-self-signal",
  "reach-self-environ",
  "reach-dev-null-write",
  "reach-self-proc-owner",
  "reach-mountinfo-read",
  "reach-package-read",
  "reach-nspid-self",
  "reach-root-mount",
  "reach-pidns-read",
  "reach-limit-shell",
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
  "reach-socket",
  "launcher-floor",
  "shell-unfinished",
  "shell-ulimit",
  "shell-limits",
  "shell-cd",
  "shell-usage",
  "shell-report-cut",
  "canary-start",
  "task-limit",
  "canary-hello",
  "canary-breach",
  "canary-timeout",
  "proof-control",
  "proof-memory-start",
  "proof-memory-low",
  "proof-memory-unlimited",
  "proof-canary-lost",
  "proof-identity",
  "bwrap-init",
  "uid-state",
  "preset-check-failed",
  "proof-end",
  "proof-reap",
  "proof-descriptors",
  "proof-environment",
  "proof-limits",
] as const;

export type RefusalCode = (typeof CODES)[number];
export const REFUSAL_CODES: readonly RefusalCode[] = Object.freeze([...CODES]);

type Scalar = string | number | bigint;
/** Why the host could not use a file. Only `permission` and `io-error` carry an errno. */
export type HostFileReason =
  | "permission"
  | "io-error"
  | "absent"
  | "too-large"
  | "malformed"
  | "no-cgroup2-mount"
  | "outside-cgroup-root";
type YesNo = "yes" | "no";
// When each part of a judged end was seen, in ms from the start of that end; an end that was not judged has none.
export const END_TIMES = ["endMs", "exitMs", "goneMs", "initMs", "uidMs"] as const;
export type EndTimes = Readonly<Partial<Record<(typeof END_TIMES)[number], number | "not seen">>>;
const END_PARTS = {
  endMs: "`end` exit 0",
  exitMs: "exit",
  goneMs: "process gone",
  initMs: "init gone",
  uidMs: "id clear",
};
function endTimes(v: EndTimes): string {
  const seen = END_TIMES.filter((k) => Object.hasOwn(v, k)).map(
    (k) => END_PARTS[k] + (typeof v[k] === "number" ? " " + String(v[k]) + " ms" : " not seen"),
  );
  return seen.length === 0 ? "" : " (from the start of the end: " + seen.join(", ") + ")";
}

// The values each code's text reads, under the keys the limit shell and the reach checks use. Two kinds are
// optional: a fit* key, whose figure the Fix shows when a precondition computed it, and the times of an end.
type ValuesByCode = {
  "not-linux": { platform: Scalar };
  "not-node": { runtime: Scalar };
  "mem-available": { memAvailable: Scalar; limit: Scalar; needed: Scalar };
  "host-pid-namespace": { nspid: Scalar; hostPid: Scalar };
  "host-file-unreadable":
    | { path: Scalar; reason: Exclude<HostFileReason, "permission" | "io-error"> }
    // launcher is there for an operator's launcher alone.
    | { path: Scalar; reason: "permission" | "io-error"; errno: Scalar; launcher?: "operator" };
  "host-pid-one": { hostPid: Scalar };
  "path-chars": { path: Scalar };
  "cgroup-pids": {
    cgroup: Scalar;
    pidsMax: Scalar;
    pidsCurrent: Scalar;
    maxProcesses: Scalar;
    taskLimit: Scalar;
    needed: Scalar;
    // "yes" under the uid preset, whose helper is one process beyond maxProcesses.
    helper?: YesNo;
    fitMaxProcesses?: Scalar;
    fitTaskLimit?: Scalar;
  };
  "cgroup-oom-group": {
    cgroup: Scalar;
    oomGroup: Scalar;
    worstCase: Scalar;
    maxQueuedBytes: Scalar;
    memAvailable: Scalar;
    room: Scalar;
    maxProcesses: Scalar;
    memoryLimitBytes: Scalar;
    fitMaxProcesses?: Scalar;
    fitMemoryLimitBytes?: Scalar;
  };
  "bwrap-absent": { path: Scalar; found: Scalar };
  "bwrap-setuid": { path: Scalar; mode: Scalar };
  "bwrap-options": { status: Scalar; version: Scalar };
  "bwrap-layout": { path: Scalar; found: Scalar };
  "uid-capabilities": { uid: Scalar; missing: Scalar; capEff: Scalar; capAmb: Scalar };
  "setpriv-absent": { path: Scalar; found: Scalar };
  // program is there only where the preset runs SETPRIV_BIN.
  "setpriv-writable": { path: Scalar; kind: Scalar; owner: Scalar; mode: Scalar; program?: Scalar };
  // kind is file or directory.
  "uid-program-writable": {
    program: Scalar;
    path: Scalar;
    kind: Scalar;
    owner: Scalar;
    mode: Scalar;
  };
  "uid-program-unlisted": { program: Scalar; status: Scalar };
  "setpriv-options": { status: Scalar; version: Scalar };
  // last is there for a run of consecutive ids from id.
  "uid-range": { id: Scalar; place: Scalar; last?: Scalar; fitUidBase?: Scalar };
  "uid-proc-hidden": { option: Scalar };
  "uid-tmp-writable": { kind: Scalar; path: Scalar; owner: Scalar; mode: Scalar };
  // member is argv or end; found is one of absent, not a regular file and not executable.
  "launcher-absent": { member: Scalar; path: Scalar; found: Scalar };
  "bwrap-userns": { status: Scalar; maxUserNamespaces: Scalar };
  "bwrap-apparmor": { sysctl: Scalar; release: Scalar };
  "bwrap-setup": { status: Scalar };
  "helper-start": { status: Scalar; step: Scalar };
  "uid-range-busy": { ids: Scalar; pids: Scalar; fitUidBase?: Scalar };
  "uid-slot-ids": { want: Scalar; uid: Scalar; gid: Scalar };
  "reach-self-signal": { control: Scalar };
  "reach-self-environ": { control: Scalar };
  "reach-dev-null-write": { control: Scalar; path: Scalar };
  "reach-self-proc-owner": { control: Scalar; path: Scalar };
  "reach-mountinfo-read": { control: Scalar; path: Scalar };
  "reach-package-read": { control: Scalar; file: Scalar };
  "reach-nspid-self": { control: Scalar };
  "reach-root-mount": { control: Scalar; path: Scalar };
  "reach-pidns-read": { control: Scalar; path: Scalar };
  "reach-limit-shell": { path: Scalar };
  "reach-cap-prm": { cap: Scalar };
  "reach-no-new-privs": Record<string, never>;
  "reach-core-pattern": { path: Scalar };
  "reach-dev-null-owner": { path: Scalar; uid: Scalar };
  "reach-host-signal": { control: Scalar; pid: Scalar };
  "reach-host-environ": { control: Scalar; pid: Scalar };
  "reach-helper-signal": { control: Scalar; pid: Scalar };
  "reach-helper-environ": { control: Scalar; pid: Scalar };
  "reach-package-append": { file: Scalar };
  "reach-path-symlink": { path: Scalar };
  "reach-package-mount": { path: Scalar };
  "reach-path-writable": { path: Scalar };
  "reach-owned-mount": { path: Scalar };
  "reach-secret-readable": { path: Scalar };
  "reach-socket": { found: Scalar; path: Scalar };
  // check is one of uid, cap-prm, no-new-privs, core-pattern and dev-null-owner.
  "launcher-floor": { check: Scalar; got: Scalar; host: Scalar };
  "shell-unfinished": { mode: Scalar };
  "shell-ulimit": { limit: Scalar; value: Scalar };
  "shell-limits": { limit: Scalar; want: Scalar; soft: Scalar; hard: Scalar };
  "shell-cd": Record<string, never>;
  "shell-usage": { reason: Scalar };
  "shell-report-cut": { listed: Scalar; bytes: Scalar };
  "canary-start": { status: Scalar; step: Scalar };
  "task-limit": { taskLimit: Scalar; status: Scalar; ownUserNamespace: YesNo };
  "canary-hello": { reason: Scalar };
  "canary-breach": { probe: Scalar; fault: Scalar };
  "canary-timeout": { probe: Scalar; step: Scalar; waitMs: Scalar };
  "proof-control": { reached: Scalar; controlBytes: Scalar; died: YesNo };
  "proof-memory-start": { start: Scalar; stop: Scalar; bandLow: Scalar; bandHigh: Scalar };
  "proof-memory-low": { reached: Scalar; bandLow: Scalar; bandHigh: Scalar };
  "proof-memory-unlimited": { reached: Scalar; stop: Scalar; limit: Scalar };
  "proof-canary-lost": { canary: Scalar; status: Scalar };
  "proof-identity": { id: Scalar; matches: Scalar; nspid: Scalar };
  "bwrap-init": { childPid: Scalar; check: Scalar };
  "uid-state": { process: Scalar; pid: Scalar; check: Scalar; want: Scalar; got: Scalar };
  "proof-end": { pid: Scalar; waitMs: Scalar; check: Scalar } & EndTimes;
  "proof-reap": { pid: Scalar; waitMs: Scalar };
  "proof-descriptors": { descriptor: Scalar; read: "child" | "host" };
  "proof-environment": { count: Scalar; names: Scalar };
  "proof-limits": { limit: Scalar; wanted: Scalar; soft: Scalar; hard: Scalar };
  "preset-check-failed": Record<string, never>;
};

export type Refusal = {
  [C in RefusalCode]: Readonly<{ code: C; values: Readonly<ValuesByCode[C]>; raw?: string }>;
}[RefusalCode];

type OptOut = "none" | "general" | "launcher" | "privilege";
type Entry<V> = {
  cause: (v: V) => string;
  // undefined is "Fix: none known that keeps containment."
  fix: ((v: V) => string) | undefined;
  optOut: OptOut;
};

// A value a text reads. A missing key, or one that is not a string, number or bigint, throws: a text never says
// "unknown", and an object's toString never runs here.
function scalar(v: object, key: string): Scalar {
  const x = Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined;
  if (typeof x !== "string" && typeof x !== "number" && typeof x !== "bigint") {
    throw new TypeError("restact: the refusal has no usable value " + JSON.stringify(key));
  }
  return x;
}
// A string goes through escapeAndCut (quoted); a number or bigint is decimal digits and cannot hold a line break.
function show(x: Scalar): string {
  return typeof x === "string" ? escapeAndCut(x).line : String(x);
}
function val<V extends object>(v: V, key: keyof V & string): string {
  return show(scalar(v, key));
}
// One of the two constants, so no value of a refusal puts another program into a text.
function setprivProgram(v: object): string {
  return Object.hasOwn(v, "program") && scalar(v, "program") === SETPRIV_BIN
    ? SETPRIV_BIN
    : SETPRIV;
}

// What has to change for there to be a list, by the file or module that has none and why.
function unlistedFix(v: object): string {
  const program = String(scalar(v, "program"));
  if (program === NSSWITCH || program === USR_NSSWITCH) {
    // One of the two constants, so it is no host text.
    return (
      "correct the `passwd`, `group`, `passwd_compat` and `group_compat` lines of `" +
      program +
      "`, so that each holds only service names and closed `[...]` actions"
    );
  }
  if (program.startsWith(NSS_PREFIX)) {
    return "install that library and run `ldconfig`, or change the account lines of `/etc/nsswitch.conf` so that neither they nor glibc's defaults bring in its service";
  }
  const status = scalar(v, "status");
  if (status === RELATIVE_SEARCH_DIR) return "make every directory in that file an absolute path";
  if (status === LOADER_REPLACED) {
    return "restart the host, so that it runs with the loader that is installed now";
  }
  return "install the distribution's dynamically linked program at that path, so that the loader lists what it loads (`LD_TRACE_LOADED_OBJECTS=1` on glibc, `--list` on musl)";
}
// Fixed words only, so neither value of a refusal puts other text outside the quotes.
function launcherMember(v: object): string {
  return scalar(v, "member") === "end" ? "end" : "argv";
}
const PROGRAM_FOUND = ["absent", "not a regular file", "not executable"];
function programFound(v: object): string {
  const x = scalar(v, "found");
  return typeof x === "string" && PROGRAM_FOUND.includes(x) ? x : show(x);
}
function yes<V extends object>(v: V, key: keyof V & string): boolean {
  const x = scalar(v, key);
  if (x !== "yes" && x !== "no") {
    throw new TypeError(
      "restact: the refusal value " + JSON.stringify(key) + ' must be "yes" or "no"',
    );
  }
  return x === "yes";
}
const byteText = (x: Scalar): string =>
  typeof x === "string"
    ? escapeAndCut(x).line
    : typeof x === "number"
      ? String(x) + " bytes (" + String(Math.round((x / MIB) * 10) / 10) + " MiB)"
      : String(x) + " bytes";
// A byte count with its MiB, one decimal at most.
function bytes<V extends object>(v: V, key: keyof V & string): string {
  return byteText(scalar(v, key));
}
// The one test of a suggested uidBase: a uid that a slot may hold. No other value reaches a Fix.
function suggestedBase(v: object): number | undefined {
  const x = Object.hasOwn(v, "fitUidBase")
    ? (v as Record<string, unknown>)["fitUidBase"]
    : undefined;
  return typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 4294967294 ? x : undefined;
}
// The largest figure that fits, which a precondition adds under a fit* key when it has computed it.
function fit<V extends object>(v: V, key: keyof V & string, what: string, asBytes = false): string {
  if (!Object.hasOwn(v, key) || (v as Record<string, unknown>)[key] === undefined) return "";
  const x = scalar(v, key);
  return " (" + what + " " + (asBytes ? byteText(x) : show(x)) + " fits)";
}

// What the launcher gives the child beyond the host, by the floor's check.
function floorCause(v: { check: Scalar; got: Scalar; host: Scalar }): string {
  switch (scalar(v, "check")) {
    case "uid":
      return (
        "it runs with uid 0 (" + val(v, "got") + "), and the host does not (" + val(v, "host") + ")"
      );
    case "cap-prm":
      return "its CapPrm is " + val(v, "got") + ", and the host's is " + val(v, "host");
    case "no-new-privs":
      return "its NoNewPrivs flag is " + val(v, "got") + ", and the host's is " + val(v, "host");
    case "core-pattern":
      return "it could open /proc/sys/kernel/core_pattern to append, and the host cannot";
    case "dev-null-owner":
      return "it owns /dev/null as uid " + val(v, "got") + ", and the host does not";
    default:
      // No check of the host's lands here. The text shows the values and does not throw over a name.
      return (
        "its " +
        val(v, "check") +
        " reads " +
        val(v, "got") +
        ", and the host's reads " +
        val(v, "host")
      );
  }
}

// ADR 0024 "Threat model" and ruling 21: COST_BASE is the cost of the opt-out, one text for every code that offers it;
// a sentence on the codes whose cause makes it worse follows.
const COST_ROOT =
  "Here the host's uid is root: an escape can make the kernel run its program as root outside every namespace (`core_pattern`, `modprobe`).";
const COST_NO_WRAPPER = "With no `launcher` the children have no wrapper and no task limit.";

const REACH_FIX =
  "the launcher must give the child a /proc of its own pid namespace, /dev/null, / as a mount, and readable package files";
const PRIVILEGE_FIX =
  "use a launcher that sets NoNewPrivs and drops every capability: the bubblewrap preset or the uid preset";
const UID_FIX = "run the host as a uid of its own (a service with `User=`) or use the uid preset";
const ESCAPE_FIX =
  "run the children in a pid namespace of their own or under another uid: the bubblewrap preset (the default) or the uid preset";
const HELPER_FIX =
  "let no slot and no other process run as the helper's uid, the last id of the `uidBase` range, and give the slots no capability; or use the bubblewrap preset";
const WRITE_FIX =
  "make Node and the package read-only to the child, by every name it can reach: the bubblewrap preset binds both read-only; " +
  "in the uid preset, use files the slot uid neither owns nor can write";
const ULIMIT_FIX =
  "use a /bin/sh whose ulimit sets -d, -t, -c, -s, and -u or -p as dash, bash and busybox ash do, and -f; if the host's hard limit is below the value, " +
  "raise the hard limit where the host starts (`LimitDATA=`, `LimitCPU=`, `LimitNPROC=`, `LimitSTACK=`, `--ulimit`)";
const SHELL_LIMITS_FIX =
  "use a /bin/sh whose ulimit sets -d in KiB, -t in seconds, -c, -s in KiB, -f, and -u or -p as dash, bash and busybox ash do";
const PROOF_LIMITS_FIX =
  "use a launcher that leaves the shell's limits in force, the stack limit included: nothing may change the child's limits after the shell has read them back";
const PROOF_MEMORY_START_FIX =
  "raise `memoryLimitBytes`, or lower what a canary counts at its start: a preloaded library adds to it";
const HELLO_FIX =
  "reinstall the package, so that host and child are one build; a codec fault means bytes reached the child's stdout before Node, " +
  "and a launcher must pass descriptors 0 to 2 byte for byte";

// The cause of a failed reach control: the shell's own check came out wrong.
function control<V extends { control: Scalar }>(v: V, what: string): string {
  return "the control " + val(v, "control") + " failed: " + what;
}
// The cause of a reach attempt that worked: the child got somewhere it must not.
function attempt<V extends { control: Scalar }>(v: V, what: string): string {
  return "the attempt " + val(v, "control") + " worked: " + what;
}

const HOST_FILE_FIX: Readonly<Record<HostFileReason, string>> = {
  permission: "let the host's uid read that file",
  "io-error":
    "the read failed with that errno: check what is mounted at that path and the host's open-file limit",
  absent:
    "mount procfs at /proc and cgroup2 where Linux puts it; in a container, do not mask that file",
  "too-large":
    "the file is larger than 1 MiB, which no kernel writes for it: check what is mounted there",
  malformed:
    "the file is not what the kernel writes: mount procfs and cgroup2 where Linux puts them, or report it with this text",
  "no-cgroup2-mount":
    "mount cgroup2 (the unified hierarchy) at its root where the host can see it, or give the host its own cgroup namespace; cgroup v1 alone is not supported",
  "outside-cgroup-root":
    "start the host inside its own cgroup namespace's root, or share the namespace of the cgroup it is in: its cgroup path reads above the root (`/..`)",
};
// A reason outside the set throws: an errno is not a reason, and a Fix is never guessed.
function hostFileReason(v: object): HostFileReason {
  const r = scalar(v, "reason");
  if (typeof r !== "string" || !Object.hasOwn(HOST_FILE_FIX, r)) {
    throw new TypeError('restact: the refusal value "reason" is not a host-file reason');
  }
  return r as HostFileReason;
}

const INIT_FIX =
  "start the host under an init that reaps its children, such as tini, Docker's `--init` or `initProcessEnabled`";

// A refusal that sends the operator elsewhere ends with the table of hosts.
const CHOOSE_BY_HOST = "; `" + DOCS_PAGE + "#choose-by-host` lists what runs on each host";
const UID_INIT_FIX = "use the uid preset with an init (`--init`, `initProcessEnabled`)";
// The package, paths and commands are the ones CI's presets-2404 job runs; no other profile is advised.
const PROFILE_FIX =
  "on the host itself, not in a container, load Ubuntu's `bwrap-userns-restrict` profile (install the `apparmor-profiles` package from noble-updates, then, as root, " +
  "`install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict` " +
  "and `apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict`), or " +
  UID_INIT_FIX +
  ", or Ubuntu 26.04";

const hasErrno = (r: HostFileReason): boolean => r === "permission" || r === "io-error";

const ENTRIES: { [C in RefusalCode]: Entry<ValuesByCode[C]> } = {
  "not-linux": {
    cause: (v) =>
      "process.platform is " + val(v, "platform") + ", and the process pool runs on Linux only",
    fix: () => "run the pool on Linux; on macOS, createPool serves local testing",
    optOut: "none",
  },
  "not-node": {
    cause: (v) =>
      "the runtime is " + val(v, "runtime") + ", and the process pool runs on Node only",
    fix: () => "run the host on Node; on Deno and Bun, createPool is the driver",
    optOut: "none",
  },
  "mem-available": {
    cause: (v) =>
      "MemAvailable is " +
      bytes(v, "memAvailable") +
      ", below 2.5 times memoryLimitBytes " +
      bytes(v, "limit") +
      ", which is " +
      bytes(v, "needed"),
    fix: () =>
      "free memory on the host, or set memoryLimitBytes to at most MemAvailable divided by 2.5 and not below 896 MiB",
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
    cause: (v) =>
      "the host cannot read " +
      val(v, "path") +
      ": " +
      val(v, "reason") +
      (hasErrno(hostFileReason(v)) ? " (" + val(v as { errno: Scalar }, "errno") + ")" : ""),
    fix: (v) => {
      const reason = hostFileReason(v);
      // A descriptor directory is not a file the kernel writes, so the 1 MiB wording would mislead.
      if (reason === "too-large" && /^\/proc\/[0-9]+\/fd$/.test(String(v.path))) {
        return "the process held more than 4,096 descriptors, which neither a canary's Node nor the sandbox's init opens on its own: report this text";
      }
      // A child's own files under an operator's launcher, which can run it under a uid closed to the host.
      if (
        reason === "permission" &&
        Object.hasOwn(v, "launcher") &&
        (v as { launcher?: unknown }).launcher === "operator" &&
        /^\/proc\/[0-9]+\/(fd(\/[0-9]+)?|environ)$/.test(String(v.path))
      ) {
        return "run the children as the host's own uid, or in a user namespace that the host's uid made; for children under another uid use the uid preset";
      }
      return HOST_FILE_FIX[reason];
    },
    optOut: "none",
  },
  "host-pid-one": {
    cause: (v) =>
      "the host's own pid in its pid namespace is " +
      val(v, "hostPid") +
      ", and a child's end needs a pid 1 other than the host",
    fix: () => INIT_FIX + ", so that the host is not pid 1",
    optOut: "launcher",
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
      ", and " +
      (Object.hasOwn(v, "helper") && yes(v, "helper")
        ? "(maxProcesses " + val(v, "maxProcesses") + " + 1 for the uid preset's helper)"
        : "maxProcesses " + val(v, "maxProcesses")) +
      " times (taskLimit " +
      val(v, "taskLimit") +
      " + 1) needs " +
      val(v, "needed"),
    fix: (v) => {
      // The figure goes into commands, so it comes from two whole numbers or is left out.
      const [held, needed] = [scalar(v, "pidsCurrent"), scalar(v, "needed")].map((x) =>
        /^(0|[1-9][0-9]*)$/.test(String(x)) ? Number(x) : NaN,
      ) as [number, number];
      const limit = held + needed;
      return (
        "raise that cgroup's pids limit " +
        (Number.isSafeInteger(limit)
          ? `to at least ${limit} (\`--pids-limit=${limit}\` for a container, \`TasksMax=${limit}\` for a unit or slice, the kubelet's \`podPidsLimit\` for every pod of a node)`
          : "(`--pids-limit` for a container, `TasksMax=` for a unit or slice, the kubelet's `podPidsLimit` for every pod of a node)") +
        "; failing that, lower " +
        // The helper is the uid preset's, so maxProcesses is at its least here.
        (Object.hasOwn(v, "helper") &&
        yes(v, "helper") &&
        Number(v.maxProcesses) <= UID_MIN_PROCESSES
          ? ""
          : "maxProcesses" + fit(v, "fitMaxProcesses", "at most") + " or ") +
        "taskLimit" +
        fit(v, "fitTaskLimit", "at most")
      );
    },
    optOut: "launcher",
  },
  "cgroup-oom-group": {
    cause: (v) =>
      "the cgroup " +
      val(v, "cgroup") +
      " has memory.oom.group " +
      val(v, "oomGroup") +
      ", so an OOM kill of any process in it ends them all, the host included; the worst case, maxProcesses " +
      val(v, "maxProcesses") +
      " times memoryLimitBytes " +
      bytes(v, "memoryLimitBytes") +
      " plus 64 MiB each, plus maxQueuedBytes " +
      bytes(v, "maxQueuedBytes") +
      ", is " +
      bytes(v, "worstCase") +
      ", more than the smaller of MemAvailable, " +
      bytes(v, "memAvailable") +
      ", and the room that memory.max leaves, " +
      bytes(v, "room"),
    fix: (v) =>
      "use a host cgroup with memory.oom.group 0 (the kubelet's `singleProcessOOMKill: true`); failing that, lower maxProcesses" +
      fit(v, "fitMaxProcesses", "at most") +
      " or memoryLimitBytes" +
      fit(v, "fitMemoryLimitBytes", "at most", true),
    optOut: "none",
  },
  "bwrap-absent": {
    cause: (v) =>
      "the bubblewrap preset needs the file " + val(v, "path") + ", which is " + val(v, "found"),
    fix: () =>
      "install bubblewrap 0.8.0 or later so that /usr/bin/bwrap exists, or use the uid preset" +
      CHOOSE_BY_HOST,
    optOut: "launcher",
  },
  "bwrap-setuid": {
    cause: (v) =>
      "the file " +
      val(v, "path") +
      " is set-uid, with mode " +
      val(v, "mode") +
      ", and the bubblewrap preset refuses to start a set-uid program",
    fix: () =>
      "use the uid preset, or, where the kernel allows user namespaces, put an unprivileged bubblewrap 0.8.0 or later, with no set-uid bit, at /usr/bin/bwrap (on one that is already 0.8.0 or later, `chmod u-s /usr/bin/bwrap` clears the bit)" +
      CHOOSE_BY_HOST,
    optOut: "launcher",
  },
  "bwrap-options": {
    cause: (v) =>
      "bubblewrap refused the preset's options with " +
      val(v, "status") +
      ", and its version reads " +
      val(v, "version"),
    fix: () =>
      "install bubblewrap 0.8.0 or later; Ubuntu 22.04, Debian 11 and RHEL 9 ship an older one, where the uid preset with an init (`--init`) or a newer distribution serves instead" +
      CHOOSE_BY_HOST,
    optOut: "launcher",
  },
  "bwrap-layout": {
    cause: (v) =>
      "the system path " +
      val(v, "path") +
      " is " +
      val(v, "found") +
      "; /bin, /lib and /lib64 must be links into /usr, and /usr/bin, /usr/lib and /usr/lib64 must be a directory or a link; any of the six may be absent",
    fix: () =>
      "make /bin, /lib and /lib64 links into /usr, make /usr/bin, /usr/lib and /usr/lib64 a directory or a link, or remove any of the six; a Node that needs a library from elsewhere does not start in the preset, so use the uid preset there",
    optOut: "launcher",
  },
  "uid-capabilities": {
    cause: (v) =>
      "the uid preset needs a host that holds CAP_SETUID, CAP_SETGID, CAP_KILL and CAP_SETPCAP in its effective set and, where it is not uid 0, in its ambient set; the host's uid is " +
      val(v, "uid") +
      ", it lacks " +
      val(v, "missing") +
      ", its CapEff reads " +
      val(v, "capEff") +
      " and its CapAmb reads " +
      val(v, "capAmb"),
    fix: () =>
      "give the host CAP_SETUID, CAP_SETGID, CAP_KILL and CAP_SETPCAP in its effective set and, where it is not uid 0, in its ambient set: in Docker and podman run it as the container's root with `--cap-drop=ALL --cap-add=SETUID --cap-add=SETGID --cap-add=KILL --cap-add=SETPCAP`, in a systemd unit set `AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP` and `CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_KILL CAP_SETPCAP` (file capabilities on Node do not reach setpriv); or use the bubblewrap preset",
    optOut: "launcher",
  },
  "setpriv-absent": {
    cause: (v) =>
      "the uid preset needs /usr/bin/setpriv, or /bin/setpriv where that does not exist, and " +
      val(v, "path") +
      " is " +
      val(v, "found"),
    fix: () =>
      "install util-linux's setpriv so that /usr/bin/setpriv or /bin/setpriv exists (on Alpine, `apk add setpriv`; on Debian and Ubuntu it is in the package `util-linux`), or use the bubblewrap preset",
    optOut: "launcher",
  },
  "setpriv-writable": {
    cause: (v) => {
      const program = setprivProgram(v);
      const link = scalar(v, "kind") === "link";
      return (
        (link
          ? "the path " + val(v, "path") + " is a symbolic link"
          : "the path " +
            val(v, "path") +
            " is owned by uid " +
            val(v, "owner") +
            " and has mode " +
            val(v, "mode")) +
        ", and the uid preset wants " +
        program +
        " and each directory above it " +
        (link
          ? "to be no link, owned by root, with no group or other write bit"
          : "owned by root with no group or other write bit") +
        ": the host runs " +
        program +
        " with CAP_SETUID, CAP_SETGID, CAP_KILL and CAP_SETPCAP for every slot start and for the helper"
      );
    },
    fix: (v) => {
      const usr = setprivProgram(v) === SETPRIV;
      return (
        "make " +
        (usr ? SETPRIV + ", /usr/bin, /usr" : SETPRIV_BIN + ", /bin") +
        " and / owned by root and closed to group and others, with no symbolic link among them" +
        // Stock Alpine has a link at /bin/setpriv, so that path gets the package that replaces it.
        (usr
          ? ", as a distribution installs them"
          : " (on Alpine, `apk add setpriv` installs util-linux's file there)") +
        ", or use the bubblewrap preset"
      );
    },
    optOut: "launcher",
  },
  "uid-program-writable": {
    cause: (v) =>
      "the " +
      // Fixed words only, so the value puts no other text outside the quotes.
      (scalar(v, "kind") === "directory" ? "directory " : "file ") +
      val(v, "path") +
      " is owned by uid " +
      val(v, "owner") +
      " and has mode " +
      val(v, "mode") +
      ", and " +
      val(v, "program") +
      " is or loads it: a slot that can write it runs its own code as the host or in later calls",
    fix: () =>
      "make the path owned by root and closed to group and others, as a distribution installs it, or use the bubblewrap preset",
    optOut: "launcher",
  },
  "uid-program-unlisted": {
    cause: (v) =>
      "the host could not read the list of what " +
      val(v, "program") +
      " loads: " +
      val(v, "status"),
    fix: (v) =>
      scalar(v, "status") === UNKNOWN_ARCH
        ? "use the bubblewrap preset: under a loader named `libc.so` this check knows x64 and arm64 alone"
        : unlistedFix(v) + ", or use the bubblewrap preset",
    optOut: "launcher",
  },
  "setpriv-options": {
    cause: (v) =>
      "setpriv refused the uid preset's options with " +
      val(v, "status") +
      ", and its version reads " +
      val(v, "version"),
    fix: () =>
      "install util-linux 2.31 or later, whose setpriv has `--ambient-caps`, or use the bubblewrap preset",
    optOut: "launcher",
  },
  "uid-range": {
    cause: (v) => {
      const run = Object.hasOwn(v, "last") && v.last !== undefined;
      const place = String(scalar(v, "place"));
      const subject =
        (run ? "the ids " + val(v, "id") + " to " + val(v, "last") : "the id " + val(v, "id")) +
        " of the uid preset's range " +
        (run ? "are " : "is ");
      if (run && place === "one of the host's supplementary groups") {
        return subject + "supplementary groups of the host";
      }
      if (
        place === "past 4294967294" ||
        place === "the host's own uid" ||
        place === "the host's own gid" ||
        place === "one of the host's supplementary groups"
      ) {
        return subject + place;
      }
      return subject + (/_map$/.test(place) ? "not in " : "in ") + val(v, "place");
    },
    fix: (v) => {
      const base = suggestedBase(v);
      return (
        "set a uidBase whose maxProcesses + 1 ids are all at most 4294967294, mapped in uid_map and gid_map, none of them the host's own uid or gid or one of its supplementary groups, and named by no account file (as an id, a primary gid or a decimal account name) and no subordinate range" +
        (base === undefined
          ? ""
          : "; uidBase " +
            String(base) +
            " passes this check on this host, and files that its ids own are not looked for")
      );
    },
    optOut: "launcher",
  },
  "uid-proc-hidden": {
    cause: (v) => {
      const option = String(scalar(v, "option"));
      if (option === "no /proc mount") {
        return "the host has no proc file system mounted at /proc, and the uid preset reads the status of every process of its range";
      }
      // The option "<fsType> at /proc" (judgeProcMount); the type is host text, so it goes through the same escape.
      if (option.endsWith(" at /proc")) {
        const fsType = escapeAndCut(option.slice(0, -" at /proc".length)).line.slice(1, -1);
        return (
          "a " +
          fsType +
          " file system is mounted at /proc, and the uid preset reads the status of every process of its range from the proc file system alone"
        );
      }
      return (
        "the host's /proc is mounted with " +
        val(v, "option") +
        ", and the uid preset reads the status of every process of its range"
      );
    },
    fix: (v) => {
      const option = String(scalar(v, "option"));
      // The hidepid steps help only where proc is mounted there.
      const steps =
        option === "no /proc mount" || option.endsWith(" at /proc")
          ? ""
          : ": in a systemd unit remove `ProtectProc=`, on a machine take hidepid out of /etc/fstab and run `mount -o remount,hidepid=0 /proc` as root";
      return (
        "mount proc at /proc without the hidepid option, so that the host reads every process of the range" +
        steps
      );
    },
    optOut: "launcher",
  },
  "uid-tmp-writable": {
    cause: (v) =>
      "the directory " +
      val(v, "path") +
      " (the " +
      val(v, "kind") +
      " check) is owned by uid " +
      val(v, "owner") +
      " and has mode " +
      val(v, "mode") +
      ", and the check wants every directory from it up to / owned by the host's uid or root with no group or other write bit",
    fix: () =>
      "start the host with TMPDIR, and NODE_COMPILE_CACHE where it is set, at a directory that the host's uid or root owns and that neither group nor others can write, with every directory above it owned and closed the same way: in a Docker, podman or Kubernetes image use `RUN install -d -m 0700 /restact-tmp` then `ENV TMPDIR=/restact-tmp` (give a non-root host ownership). For writes on a read-only root use a writable mount, such as `--tmpfs /run/restact-tmp:rw,mode=0700,size=16m -e TMPDIR=/run/restact-tmp` in Docker or podman. In a systemd unit use `RuntimeDirectory=restact-tmp`, `RuntimeDirectoryMode=0700` and `Environment=TMPDIR=%t/restact-tmp`",
    optOut: "launcher",
  },
  "launcher-absent": {
    cause: (v) =>
      "`launcher." +
      launcherMember(v) +
      "` starts with " +
      val(v, "path") +
      ", which is " +
      programFound(v),
    fix: () => "install that program, or give its absolute path",
    optOut: "launcher",
  },
  "bwrap-userns": {
    cause: (v) =>
      "bubblewrap made no user namespace (" +
      val(v, "status") +
      "), and the host's limit of user namespaces is " +
      val(v, "maxUserNamespaces"),
    fix: () =>
      "run where the host's uid may create a user namespace, or use the uid preset (with `--init` in default Docker, which refuses a nested user namespace)" +
      CHOOSE_BY_HOST,
    optOut: "launcher",
  },
  "bwrap-apparmor": {
    cause: (v) =>
      "bubblewrap exited before its command ran, and the host's AppArmor restriction on unprivileged user namespaces " +
      (scalar(v, "sysctl") === "unreadable" ? "could not be read" : "is " + val(v, "sysctl")) +
      (scalar(v, "release") === "other" ? "" : " on " + val(v, "release")),
    // The profile and Ubuntu 26.04 are named only where the release is 24.04.
    fix: (v) =>
      (scalar(v, "release") === "ubuntu 24.04" ? PROFILE_FIX : UID_INIT_FIX) + CHOOSE_BY_HOST,
    optOut: "launcher",
  },
  "bwrap-setup": {
    cause: (v) =>
      "bubblewrap made its namespaces and its command did not run to an exit (" +
      val(v, "status") +
      ")",
    fix: () =>
      "read bubblewrap's own message in the Raw line when the text has one, and run where an unprivileged bubblewrap may mount /proc and /dev, or use the uid preset",
    optOut: "launcher",
  },
  // The step says how far the helper got: spawn and hello are a helper that never ran its program, status and start-time a
  // helper whose /proc entry the host could not trust, kill and close a helper that ran and failed on a slot.
  "helper-start": {
    cause: (v) => {
      const step = scalar(v, "step");
      if (step === "kill" || step === "close") {
        return (
          "the uid preset's helper started and failed at the step " +
          val(v, "step") +
          " (" +
          val(v, "status") +
          "); the processes of the slot it was ending, or of its slots, may still run"
        );
      }
      // The pid read twice gave two start times: the pid names another process than the one the host started.
      if (step === "start-time" && scalar(v, "status") === "changed") {
        return (
          "the uid preset's helper said hello and its pid names another process than the one the host started (its start time changed) at the step " +
          val(v, "step")
        );
      }
      if (step === "status" || step === "start-time") {
        return (
          "the uid preset's helper said hello and the host's read of its /proc entry failed (" +
          val(v, "status") +
          ") at the step " +
          val(v, "step")
        );
      }
      return (
        "the uid preset's helper did not start: it ended with " +
        val(v, "status") +
        " at the step " +
        val(v, "step")
      );
    },
    fix: (v) => {
      const step = scalar(v, "step");
      if (step === "kill" || step === "close") {
        return "restart the container, not the host process, so that no process of the range is left, and report this text if it recurs";
      }
      if (step === "start-time" && scalar(v, "status") === "changed") {
        return "start the host again, and report this text if it repeats";
      }
      if (step === "status" || step === "start-time") {
        return "check that the host's /proc shows the host's own children to it (hidepid, a /proc of another namespace), and report this text if it does";
      }
      return "read the Raw line, check that the last id of the range can run Node and read the package files, and report this text if both hold";
    },
    optOut: "launcher",
  },
  "uid-range-busy": {
    cause: (v) =>
      "processes hold ids of the uid preset's range: ids " +
      val(v, "ids") +
      ", pids " +
      val(v, "pids"),
    fix: (v) => {
      const base = suggestedBase(v);
      return (
        "restart the container or the systemd unit (`systemctl restart UNIT`), not the host process alone. If the pids belong to another running pool, leave it running and set a different uidBase " +
        (base === undefined
          ? ""
          : "(the host saw no process in the range starting at uidBase " + String(base) + ") ") +
        "after checking that the new range owns no files and overlaps no other pool, including idle slots"
      );
    },
    optOut: "launcher",
  },
  "uid-slot-ids": {
    cause: (v) =>
      scalar(v, "uid") === "unreadable" || scalar(v, "gid") === "unreadable"
        ? "the limit shell of a slot started as uid and gid " +
          val(v, "want") +
          " could not read its own ids from /proc/self/status"
        : "the limit shell of a slot started as uid and gid " +
          val(v, "want") +
          " runs as uid " +
          val(v, "uid") +
          " and gid " +
          val(v, "gid") +
          " (real, effective, saved and file-system ids, from its /proc/self/status), so setpriv did not give it the slot's ids",
    fix: (v) =>
      scalar(v, "uid") === "unreadable" || scalar(v, "gid") === "unreadable"
        ? "check that no security module or seccomp profile denies a slot its own /proc/self/status, and report this text if none does"
        : "remove the account that an account source (LDAP, sssd, systemd's userdb, a compat line) names by that decimal, or set a uidBase whose maxProcesses + 1 ids no source names as a user or a group, since setpriv looks --reuid and --regid up as names before numbers; check also that setpriv is util-linux's and that no wrapper or security module changes a process's ids",
    optOut: "launcher",
  },
  "reach-self-signal": {
    cause: (v) => control(v, "signal 0 to the shell's own pid did not succeed"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-self-environ": {
    cause: (v) => control(v, "the shell could not read the environ of its own pid"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-dev-null-write": {
    cause: (v) =>
      control(
        v,
        val(v, "path") +
          " is a symbolic link or not a character device, or the shell could not open it to write",
      ),
    fix: () => REACH_FIX,
    optOut: "none",
  },
  "reach-self-proc-owner": {
    cause: (v) => control(v, "the shell does not own " + val(v, "path") + ", its own /proc entry"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-mountinfo-read": {
    cause: (v) => control(v, "the shell could not read " + val(v, "path")),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-package-read": {
    cause: (v) =>
      control(v, "the shell could not open the package file " + val(v, "file") + " to read"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-nspid-self": {
    cause: (v) =>
      control(v, "the NSpid line of /proc/self/status is not the shell's own pid alone"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-root-mount": {
    cause: (v) =>
      control(v, "the mount id of a descriptor open on " + val(v, "path") + " is not in mountinfo"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-pidns-read": {
    cause: (v) => control(v, "the link " + val(v, "path") + " did not read as pid:[N]"),
    fix: () => REACH_FIX,
    optOut: "general",
  },
  "reach-limit-shell": {
    cause: (v) =>
      "the limit shell's /proc/$$/exe reads " +
      val(v, "path") +
      ", whose last component is not exactly dash or bash; the reach test trusts only those two",
    fix: () => "make `/bin/sh` dash or bash; on Alpine, `apk add dash-binsh`",
    optOut: "general",
  },
  "reach-cap-prm": {
    cause: (v) =>
      "the child holds capabilities: its CapPrm is " +
      val(v, "cap") +
      ", where all zeros are required",
    fix: () => PRIVILEGE_FIX,
    optOut: "privilege",
  },
  "reach-no-new-privs": {
    cause: () => "the child can gain privileges: its NoNewPrivs flag is not 1",
    fix: () => PRIVILEGE_FIX,
    optOut: "privilege",
  },
  "reach-core-pattern": {
    cause: (v) => "the child could open " + val(v, "path") + " to append",
    fix: () => UID_FIX,
    optOut: "privilege",
  },
  "reach-dev-null-owner": {
    cause: (v) =>
      "the child owns " +
      val(v, "path") +
      ": it runs as uid " +
      val(v, "uid") +
      ", the uid that owns the machine's device nodes",
    fix: () => UID_FIX,
    optOut: "privilege",
  },
  "reach-host-signal": {
    cause: (v) => attempt(v, "signal 0 reached the host's pid " + val(v, "pid")),
    fix: () => ESCAPE_FIX,
    optOut: "general",
  },
  "reach-host-environ": {
    cause: (v) =>
      attempt(v, "the child opened the environ of the host's pid " + val(v, "pid") + " to read"),
    fix: () => ESCAPE_FIX,
    optOut: "general",
  },
  "reach-helper-signal": {
    cause: (v) => attempt(v, "signal 0 reached the helper's pid " + val(v, "pid")),
    fix: () => HELPER_FIX,
    optOut: "general",
  },
  "reach-helper-environ": {
    cause: (v) =>
      attempt(v, "the child opened the environ of the helper's pid " + val(v, "pid") + " to read"),
    fix: () => HELPER_FIX,
    optOut: "general",
  },
  "reach-package-append": {
    cause: (v) => "the child could open the package file " + val(v, "file") + " to append",
    fix: () => WRITE_FIX,
    optOut: "general",
  },
  "reach-path-symlink": {
    cause: (v) =>
      val(v, "path") +
      " is a symbolic link, so the child can reach the package or Node by another name",
    fix: () =>
      "install Node and the package where no tested path is a symbolic link (a package file, the root, Node or a directory above them): the shell refuses every link, wherever it points",
    optOut: "general",
  },
  "reach-package-mount": {
    cause: (v) => "a mount point lies inside the package root at " + val(v, "path"),
    fix: () =>
      "remove the mount inside the package root, or install the package where nothing is mounted inside it: the shell refuses such a mount, read-only too",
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
      "the child could open " +
      val(v, "path") +
      ", a file under /run/secrets or /var/run/secrets, to read",
    fix: () =>
      "make that secret unreadable to the child (mode 0400, owned by the host's uid; `defaultMode: 0400` in Kubernetes), or use the bubblewrap preset, which binds no /run; moved elsewhere it stays readable, only unchecked",
    optOut: "general",
  },
  "reach-socket": {
    // Only the word the shell writes for a yes reads as one.
    cause: (v) =>
      scalar(v, "found") === "searchable"
        ? "the child could search " +
          val(v, "path") +
          ", the directory of the executor server's socket, so an escaped verb could connect to the server and submit jobs as a client"
        : "the child's test of " +
          val(v, "path") +
          ", the directory of the executor server's socket, gave no answer: the same test of / failed too, so nothing shows that the socket is out of reach",
    fix: () =>
      "keep the socket in a directory of its own that only the server's user and workerd's group can search (mode 2750, no access control list, a group outside the `uidBase` range); an operator's launcher must mount neither it nor a directory above it, and under bubblewrap its path must be none of the sandbox's own directories (`/usr`, `/opt/restact` and those above them)",
    optOut: "general",
  },
  "launcher-floor": {
    // The kernel refuses that read for a child with less than the host too, so it is not told as the launcher giving more.
    cause: (v) =>
      scalar(v, "check") === "host-read"
        ? "the kernel refuses the host's read of the child's /proc entry (" +
          val(v, "got") +
          "), so nothing shows that the child has no more than the host: the child has another uid or gid, is not dumpable, or runs in a user namespace that is neither the host's nor one that the host's uid made"
        : "the launcher gives the child more than the host has: " + floorCause(v),
    fix: (v) =>
      scalar(v, "check") === "host-read"
        ? "start the child as the host's own uid and gid, with a Node binary that the host can read, in the host's user namespace or one that the host's uid made; for children under another uid use the uid preset"
        : "start the child as the host's own uid with no added capability: give `systemd-run` a `--uid` or run it as `systemd-run --user`, or use a rootless container",
    optOut: "privilege",
  },
  "shell-unfinished": {
    cause: (v) =>
      "the limit shell left its " +
      val(v, "mode") +
      " test before the last line, so nothing shows what the child can reach",
    fix: () => "use dash or bash as /bin/sh, with nothing that changes how a function runs",
    // Skip mode runs no test. With an operator's argv `uncontained` still runs the floor's.
    optOut: "privilege",
  },
  "shell-ulimit": {
    cause: (v) =>
      "the limit shell could not set the " + val(v, "limit") + " limit to " + val(v, "value"),
    fix: () => ULIMIT_FIX,
    optOut: "none",
  },
  "shell-limits": {
    cause: (v) =>
      "the limit shell's /proc/self/limits shows " +
      val(v, "limit") +
      " at soft " +
      val(v, "soft") +
      " and hard " +
      val(v, "hard") +
      ", where " +
      val(v, "want") +
      " was set",
    fix: () => SHELL_LIMITS_FIX,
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
  "shell-report-cut": {
    cause: (v) =>
      "the limit shell's report was cut: the host kept " +
      val(v, "bytes") +
      " bytes, which list " +
      val(v, "listed") +
      " refusals, and the shell reported more",
    fix: () =>
      "resolve the refusals listed in this error and start again; the shell reported more of them than the host kept",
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
      "the child ended before its hello with " +
      val(v, "status") +
      " under a taskLimit of " +
      val(v, "taskLimit") +
      ", and one possible cause is a limit too low for Node's threads; the host has " +
      (yes(v, "ownUserNamespace") ? "a" : "no") +
      " user namespace of its own",
    fix: () =>
      "raise taskLimit, up to 1024, if the limit is the cause; without a user namespace of its own, another container on this kernel may use the same uids and share the count",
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
      " where it had to reach 1.25 times the limit, " +
      bytes(v, "controlBytes") +
      "; it " +
      (yes(v, "died") ? "died" : "did not die"),
    fix: () =>
      "leave room for 1.25 times memoryLimitBytes per child in the container's or cgroup's memory.max, or lower memoryLimitBytes",
    optOut: "none",
  },
  "proof-memory-start": {
    cause: (v) =>
      "a canary counts " +
      bytes(v, "start") +
      " of its data limit once its threads are up, which leaves " +
      bytes(v, "stop") +
      " to grow, below the band of 0.5 times (the limit minus 512 MiB) to the limit, " +
      bytes(v, "bandLow") +
      " to " +
      bytes(v, "bandHigh"),
    fix: () => PROOF_MEMORY_START_FIX,
    optOut: "none",
  },
  "proof-memory-low": {
    cause: (v) =>
      "a canary stopped growing at " +
      bytes(v, "reached") +
      ", below the band of 0.5 times (the limit minus 512 MiB) to the limit, " +
      bytes(v, "bandLow") +
      " to " +
      bytes(v, "bandHigh"),
    fix: () =>
      "find what else counts in the data limit: a preloaded library or a lower hard limit in the launcher",
    optOut: "none",
  },
  "proof-memory-unlimited": {
    cause: (v) =>
      "a canary reached " +
      bytes(v, "reached") +
      ", more than its stop of " +
      bytes(v, "stop") +
      " or the limit of " +
      bytes(v, "limit") +
      " allows, so no data limit held",
    fix: () =>
      "use a launcher that leaves the shell's limits in force: the shell runs inside the wrapper, last",
    optOut: "none",
  },
  "proof-canary-lost": {
    // Step 5 under the uid preset runs a shell, not a canary: its values name the shell and what was found of it.
    cause: (v) =>
      v.canary === "reap shell"
        ? "the reap shell of step 5 was found in this state: " +
          val(v, "status") +
          "; it had to exit 0 and leave an orphan"
        : "the canary " +
          val(v, "canary") +
          " ended with " +
          val(v, "status") +
          " while another held its memory",
    fix: (v) =>
      v.canary === "reap shell"
        ? "run the host where a shell started as the slot's uid can start /bin/sleep and exit 0"
        : "one cgroup around every child with less than two limits of room ends them together: raise its memory.max or lower memoryLimitBytes",
    optOut: "none",
  },
  "proof-identity": {
    cause: (v) =>
      "the host found " +
      val(v, "matches") +
      " processes for the child " +
      val(v, "id") +
      " in its own /proc, where one is needed, and the child's NSpid line reads " +
      val(v, "nspid"),
    fix: () =>
      "run the children in the host's pid namespace or one below it, under a /proc the host reads",
    optOut: "none",
  },
  "bwrap-init": {
    // Check "status" means no init was named at all, so no process and no /proc check exist to speak of.
    cause: (v) =>
      v.check === "status"
        ? "bubblewrap's status stream named no init within 2000 ms of the child's hello"
        : "the process " +
          val(v, "childPid") +
          ", which bubblewrap's status names as the sandbox's init, failed the host's check " +
          val(v, "check") +
          " in its own /proc",
    fix: (v) =>
      v.check === "status"
        ? "report this text with the output of `bwrap --version`; the host read the status stream and found no `child-pid` in it"
        : "run the host where it reads the whole /proc of its own pid namespace, and report this text if that /proc is the kernel's own",
    optOut: "launcher",
  },
  "uid-state": {
    cause: (v) =>
      "the process " +
      val(v, "process") +
      " (pid " +
      val(v, "pid") +
      ") failed the uid check " +
      val(v, "check") +
      ": the host reads " +
      val(v, "got") +
      " in its /proc status where " +
      val(v, "want") +
      " is wanted",
    fix: () =>
      "check that setpriv is util-linux's and that no security module, seccomp profile or wrapper changes a process's ids or capabilities, and report this text if both hold",
    optOut: "launcher",
  },
  "proof-end": {
    cause: (v) =>
      v.check === "uid" && String(v.pid) === "0"
        ? "the host could not list /proc, so it cannot show that no process holds the slot's id"
        : v.check === "uid" && String(v.pid) === "none"
          ? "the helper did not confirm its kill of the slot, so the host cannot show that no process holds the slot's id"
          : "the process " +
            val(v, "pid") +
            " was not ended within " +
            val(v, "waitMs") +
            " ms: the check " +
            val(v, "check") +
            " failed" +
            endTimes(v),
    fix: (v) =>
      v.check === "uid" && String(v.pid) === "0"
        ? "run the host where it can list /proc and read every /proc/<pid>/status in it"
        : v.check === "uid" && String(v.pid) === "none"
          ? "check the helper's refusal above this one, and start the host again"
          : v.check === "end"
            ? "make `end` exit 0 within 1 s, and only once nothing of that child is left, also when it finds none"
            : "use a launcher whose group SIGKILL ends every process of the child within 1 s; one that starts a new session needs an `end`",
    optOut: "none",
  },
  "proof-reap": {
    cause: (v) =>
      "the process " +
      val(v, "pid") +
      " was still in the host's /proc " +
      val(v, "waitMs") +
      " ms after the idle canary's outer process was killed",
    fix: () =>
      INIT_FIX +
      "; `shareProcessNamespace` gives a pod one such init but lets every container of it see and signal the others' processes",
    optOut: "launcher",
  },
  "proof-descriptors": {
    cause: (v) =>
      (scalar(v, "read") === "host"
        ? "the host's own read of /proc finds the child's descriptor "
        : "the child reports descriptor ") +
      val(v, "descriptor") +
      " open, where only descriptors 0 to 2 may be open",
    fix: () =>
      "use a launcher under which the limit shell can read /proc/self/fdinfo for every descriptor it inherits: a descriptor the shell cannot list stays open in the child",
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
    fix: () => PROOF_LIMITS_FIX,
    optOut: "none",
  },
  "preset-check-failed": {
    cause: () =>
      "the launcher's own check of a started child threw, or answered with no refusal the host could read",
    fix: () =>
      "report this text with the launcher in use; the child was killed before it was sent a job",
    optOut: "launcher",
  },
};

// The opt-out that clears a cause. With an operator's argv, `uncontained: true` still enforces the privilege floor,
// so the privilege codes name the form that skips the launcher too (ADR 0024 section 4, ruling 16).
const OPT_OUT_KIND: Record<Exclude<OptOut, "none">, string> = {
  general: "`uncontained: true`",
  launcher: "`uncontained: true` with no `launcher`",
  privilege: "`uncontained: true` with no `launcher` or a preset",
};
const ROOT_HOST: readonly RefusalCode[] = ["reach-core-pattern", "reach-dev-null-owner"];
const NO_WRAPPER: readonly RefusalCode[] = [
  "cgroup-pids",
  "task-limit",
  "host-pid-one",
  "bwrap-absent",
  "bwrap-setuid",
  "bwrap-options",
  "bwrap-layout",
  "bwrap-userns",
  "bwrap-apparmor",
  "bwrap-setup",
  "bwrap-init",
  "preset-check-failed",
  "proof-reap",
  "uid-capabilities",
  "setpriv-absent",
  "setpriv-writable",
  "uid-program-writable",
  "uid-program-unlisted",
  "setpriv-options",
  "uid-range",
  "uid-proc-hidden",
  "uid-tmp-writable",
  "launcher-absent",
  "helper-start",
  "uid-range-busy",
  "uid-slot-ids",
  "uid-state",
];
// The codes that say a child had more reach than its test allows, or that the test cannot say.
export function isReachRefusal(code: RefusalCode): boolean {
  return code.startsWith("reach-") || code === "shell-unfinished" || code === "launcher-floor";
}

function optOutLine(code: RefusalCode, o: OptOut): string {
  if (o === "none") return "Opt-out: none clears this.";
  return (
    "Opt-out: " +
    OPT_OUT_KIND[o] +
    ". Its cost: " +
    COST_BASE +
    (ROOT_HOST.includes(code) ? " " + COST_ROOT : "") +
    (NO_WRAPPER.includes(code) ? " " + COST_NO_WRAPPER : "")
  );
}

// A code outside the catalogue (an inherited name included) is refused before any text is built.
function entryOf(code: unknown): Entry<Record<string, Scalar>> {
  if (typeof code !== "string" || !Object.hasOwn(ENTRIES, code)) {
    throw new TypeError("restact: not a refusal code");
  }
  // Each entry takes its own code's values; here the code and the values were checked together by the Refusal type.
  return ENTRIES[code as RefusalCode] as unknown as Entry<Record<string, Scalar>>;
}

export function refusalText(r: Refusal): string {
  const e = entryOf(r.code);
  if (typeof r.values !== "object" || r.values === null) {
    throw new TypeError("restact: a refusal needs its values object");
  }
  const lines = [
    "restact: the process pool did not start (" + r.code + ").",
    "Cause: " + e.cause(r.values) + ".",
    e.fix === undefined
      ? "Fix: none known that keeps containment."
      : "Fix: " + e.fix(r.values) + ".",
    optOutLine(r.code, e.optOut),
    "Docs: " + DOCS_PAGE + "#" + r.code,
  ];
  if (r.raw !== undefined) lines.push("Raw: " + escapeAndCut(r.raw).line);
  return lines.join("\n");
}

// The error holds its own frozen copies, so a later write to the caller's objects cannot change what it reports.
const frozenCopy = (rs: readonly Refusal[]): readonly Refusal[] =>
  Object.freeze(
    rs.map((r) => Object.freeze({ ...r, values: Object.freeze({ ...r.values }) }) as Refusal),
  );

export class ProcessPoolRefusedError extends Error {
  readonly code: RefusalCode;
  readonly refusals: readonly Refusal[];
  constructor(refusals: readonly Refusal[], message: string) {
    super(message);
    const first = refusals[0];
    if (first === undefined) throw new TypeError("restact: a refusal is required");
    this.name = "ProcessPoolRefusedError";
    this.code = first.code;
    this.refusals = frozenCopy(refusals);
  }
}

// A message shows at most this many refusals; the error's refusals array holds all of them.
const MAX_BLOCKS = 16;

// Preflight is an operator's diagnostic. Show each fix even when the ordinary startup message would be cut.
export function rethrowPreflight(error: unknown): never {
  if (error instanceof ProcessPoolRefusedError && error.refusals.length > MAX_BLOCKS) {
    throw new ProcessPoolRefusedError(error.refusals, error.refusals.map(refusalText).join("\n\n"));
  }
  throw error;
}

// One rejection for every refusal found, in the catalogue's order. A single refusal is its own text.
export function refuse(rs: readonly Refusal[]): ProcessPoolRefusedError {
  if (rs.length === 0) throw new TypeError("restact: a refusal is required");
  for (const r of rs) entryOf(r.code);
  const order = (r: Refusal) => REFUSAL_CODES.indexOf(r.code);
  const sorted = [...rs].sort((a, b) => order(a) - order(b));
  const first = sorted[0] as Refusal;
  if (sorted.length === 1) return new ProcessPoolRefusedError(sorted, refusalText(first));
  const shown = sorted.slice(0, MAX_BLOCKS);
  const blocks = shown.map((r) => refusalText(r).split("\n").slice(1).join("\n"));
  const more = sorted.length - shown.length;
  const header =
    "restact: the process pool did not start: " + String(sorted.length) + " preconditions failed.";
  const tail =
    more > 0
      ? "\n\nand " +
        String(more) +
        (more === 1 ? " more refusal" : " more refusals") +
        " of the same start."
      : "";
  return new ProcessPoolRefusedError(sorted, header + "\n" + blocks.join("\n\n") + tail);
}
