// The host side of the limit shell (ADR 0024 section 2, slice 6a): the argument lists the host builds, the parse of the
// shell's lines on stderr, and their mapping to refusals. Pure: no node: import, so the file loads on any runtime. The
// child imports parseChildArgs only; Refusal is a type import, so refusals.ts never loads in a child.
import type { Refusal } from "./refusals.ts";

export const SHELL_NAME = "restact-limit";
export const SHELL_CONTRACT = 1;

// The last id a slot may hold (2^32 - 2: 2^32 - 1 is no id). It must equal MAX_SLOT_ID in uid.ts, which this file cannot
// import: the child loads this file and must not load that one.
const MAX_SLOT_ID = 4294967294;

const PREFIX = SHELL_NAME + "/" + String(SHELL_CONTRACT) + " ";

// The value keys of each id's line, in the order the shell writes them (path last). The ids are the reach spec's, in
// the order the shell makes its attempts (test/fixtures/process/reach-spec.json).
const REACH_KEYS = {
  "dev-null-write": ["path"],
  "self-signal": [],
  "self-environ": [],
  "self-proc-owner": ["path"],
  "mountinfo-read": ["path"],
  "package-read": ["file"],
  "nspid-self": [],
  "root-mount": ["path"],
  "pidns-read": ["path"],
  "limit-shell": ["path"],
  "cap-prm": ["cap"],
  "no-new-privs": [],
  "core-pattern": ["path"],
  "dev-null-owner": ["uid", "path"],
  "host-signal": ["pid"],
  "host-environ": ["pid"],
  "helper-signal": ["pid"],
  "helper-environ": ["pid"],
  "package-append": ["file"],
  "path-symlink": ["path"],
  "package-mount": ["path"],
  "path-writable": ["path"],
  "owned-mount": ["path"],
  "secret-readable": ["path"],
  socket: ["found", "path"],
} as const satisfies Record<string, readonly string[]>;

// The uid preset's check of a slot's ids is the shell's own line, in neither the reach spec nor SHELL_KEYS: its id is its code.
const IDS_KEYS = {
  "uid-slot-ids": ["want", "uid", "gid"],
} as const satisfies Record<string, readonly string[]>;

const SHELL_KEYS = {
  "shell-ulimit": ["limit", "value"],
  "shell-limits": ["limit", "want", "soft", "hard"],
  "shell-cd": [],
  "shell-unfinished": ["mode"],
  "launcher-floor": ["check", "got", "host"],
} as const satisfies Record<string, readonly string[]>;

const KEYS: Readonly<Record<string, readonly string[]>> = {
  ...REACH_KEYS,
  ...SHELL_KEYS,
  ...IDS_KEYS,
};

export const REACH_IDS: readonly string[] = Object.freeze(Object.keys(REACH_KEYS));

// The reach ids whose refusal carries the spec id as "control": the controls, and the attempts whose text names the
// control that makes them mean something.
const WITH_CONTROL: ReadonlySet<string> = new Set([
  "self-signal",
  "self-environ",
  "dev-null-write",
  "self-proc-owner",
  "mountinfo-read",
  "package-read",
  "nspid-self",
  "root-mount",
  "pidns-read",
  "host-signal",
  "host-environ",
  "helper-signal",
  "helper-environ",
]);

// The floor attempts the shell can leave out, in the order its mode argument names them.
const FLOOR_SKIPS = ["core-pattern", "dev-null-owner"] as const;
export type FloorSkip = (typeof FLOOR_SKIPS)[number];

export type ShellInput = Readonly<{
  mode: "test" | "floor" | "skip";
  // Floor mode only: the attempts that also work for the host.
  floorSkips?: readonly FloorSkip[];
  dataBytes: number | "unlimited";
  taskLimit?: number;
  hostPid: number;
  hostPidNamespace: string;
  helperPid?: number;
  slotId?: number;
  node: string;
  root: string;
  packageFiles: readonly string[];
  // Mode "test" only: directories the child must not be able to search.
  extraReachTargets?: readonly string[];
}>;

const MAX_TARGET_BYTES = 1024;

// Why a value cannot be a target, as a phrase for a message, or undefined when it can. A newline would end the shell's
// list, and past the byte limit a refusal line could be cut from the stderr the host keeps.
export function reachTargetFault(v: unknown): string | undefined {
  if (typeof v !== "string") return "is not a string";
  if (/\p{Surrogate}/u.test(v)) return "is not well-formed Unicode";
  if (new TextEncoder().encode(v).length > MAX_TARGET_BYTES) return "is over 1,024 bytes";
  if ([...v].some((c) => c < " " || c === "\x7f")) return "holds a control character";
  if (!v.startsWith("/")) return "is not an absolute path";
  if (v === "/") return "is the root directory";
  const parts = v.slice(1).split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    return "has an empty, . or .. component";
  }
  return undefined;
}

// The words between the package files and "--": none when there is no target, so that list is the one without targets.
function targetWords({ mode, extraReachTargets = [] }: ShellInput): readonly string[] {
  if (extraReachTargets.length === 0) return [];
  if (mode !== "test") {
    throw new Error("restact: internal error: only the reach test looks at a target");
  }
  for (const t of extraReachTargets) {
    const fault = reachTargetFault(t);
    if (fault !== undefined) {
      throw new Error("restact: internal error: a reach target " + fault);
    }
  }
  return ["targets", ...extraReachTargets];
}

function positive(n: number, what: string): string {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(
      "restact: internal error: the limit shell's " + what + " is not a positive integer",
    );
  }
  return String(n);
}

// The shell takes 1 to 4294967294: 0 is root and 4294967295 is no id.
function slotId(n: number): string {
  if (n > MAX_SLOT_ID) {
    throw new Error("restact: internal error: the limit shell's slot id is not a valid uid");
  }
  return positive(n, "slot id");
}

function shellMode({ mode, floorSkips }: ShellInput): string {
  if (
    floorSkips !== undefined &&
    (mode !== "floor" || floorSkips.some((s) => !FLOOR_SKIPS.includes(s)))
  ) {
    throw new Error("restact: internal error: the limit shell has no such floor skip");
  }
  switch (mode) {
    case "floor":
      return ["floor", ...FLOOR_SKIPS.filter((s) => floorSkips?.includes(s))].join("+");
    case "test":
      return "reach";
    case "skip":
      return "skip";
    default:
      // A mode added to the type must be mapped here: a silent "skip" would drop the reach test.
      throw new Error(
        `restact: internal error: the limit shell has no mapping for the mode ${String(mode)}`,
      );
  }
}

// From the shell's name through "--": the host appends the child's argv.
export function shellArgs(input: ShellInput): readonly string[] {
  // Own members only: a value on Object.prototype never changes the mode or adds a skip.
  const i = Object.assign(Object.create(null) as ShellInput, input);
  const data =
    i.dataBytes === "unlimited"
      ? "unlimited"
      : positive(Math.floor(i.dataBytes / 1024), "data limit");
  return [
    SHELL_NAME,
    String(SHELL_CONTRACT),
    shellMode(i),
    data,
    i.taskLimit === undefined ? "-" : positive(i.taskLimit, "task limit"),
    positive(i.hostPid, "host pid"),
    i.hostPidNamespace,
    i.helperPid === undefined ? "-" : positive(i.helperPid, "helper pid"),
    i.slotId === undefined ? "-" : slotId(i.slotId),
    i.node,
    i.root,
    String(i.packageFiles.length),
    ...i.packageFiles,
    ...targetWords(i),
    "--",
  ];
}

const CHILD_ID = /^[0-9a-f]{32}$/;

// What a child compiles before its hello: nothing, the JS runner, the wasm runner or the wasm compiler. A start that
// cannot compile it answers with a start error, so a bad runner is refused before any job is sent.
export type Precompile = "none" | "js" | "wasm-run" | "compile";
const PRECOMPILE: readonly string[] = ["none", "js", "wasm-run", "compile"];
const isPrecompile = (v: string): v is Precompile => PRECOMPILE.includes(v);

// Node's flags: the package tree and /proc/self/limits are the only reads the permission model grants. The shell
// appends --restact-fds, so the child's command line begins with this list.
export function childArgv(c: {
  node: string;
  root: string;
  entry: string;
  id: string;
  precompile?: Precompile;
}): readonly string[] {
  // Own members only, as in shellArgs.
  const { precompile }: { precompile?: Precompile } = Object.assign(Object.create(null), c);
  if (!CHILD_ID.test(c.id)) {
    throw new Error("restact: internal error: a child id is 32 lowercase hexadecimal characters");
  }
  if (precompile !== undefined && !isPrecompile(precompile)) {
    throw new Error(
      "restact: internal error: a child's precompile is none, js, wasm-run or compile",
    );
  }
  return [
    c.node,
    "--permission",
    "--allow-fs-read=" + c.root,
    "--allow-fs-read=/proc/self/limits",
    "--no-addons",
    "--disallow-code-generation-from-strings",
    "--max-old-space-size=128",
    "--openssl-config=/dev/null",
    c.entry,
    "--restact-id=" + c.id,
    ...(precompile === undefined ? [] : ["--restact-precompile=" + precompile]),
  ];
}

// The script is one argument, so no launcher splits or runs any part of it.
export function spawnArgv(
  prefix: readonly string[],
  script: string,
  shell: readonly string[],
  child: readonly string[],
): readonly string[] {
  return [...prefix, "/bin/sh", "-c", script, ...shell, ...child];
}

export type ShellLine = Readonly<{ id: string; values: Readonly<Record<string, string>> }>;
export type ShellReport = Readonly<{
  usage?: string;
  refused: readonly ShellLine[];
  unknown: number;
  complete: boolean;
}>;

// Reads the shell's lines from the head of a child's stderr. A child that has said hello is the verb's, and a line it
// prints is its own text, so there is no report.
export function parseShellReport(
  stderrHead: string,
  o: { helloSeen: boolean },
): ShellReport | undefined {
  if (o.helloSeen) return undefined;
  const refused: ShellLine[] = [];
  let usage: string | undefined;
  let unknown = 0;
  let complete = false;
  // A head cut inside a line would parse a partial value (pid=12 for pid=1234): the last segment counts only when
  // a newline ended it or the shell's end line shows the report was whole.
  const segments = stderrHead.split("\n");
  if (!stderrHead.endsWith("\n") && !segments.some((l) => l.startsWith(PREFIX + "end"))) {
    segments.pop();
  }
  for (const line of segments) {
    if (!line.startsWith(PREFIX)) continue;
    const body = line.slice(PREFIX.length);
    const sp = body.indexOf(" ");
    const verb = sp < 0 ? body : body.slice(0, sp);
    const rest = sp < 0 ? "" : body.slice(sp + 1);
    if (verb === "end") {
      complete = true;
    } else if (verb === "usage") {
      usage ??= rest === "" ? "unspecified" : rest;
    } else if (verb === "refuse") {
      const parsed = parseRefuse(rest);
      unknown += parsed.unknown;
      if (parsed.line !== undefined) refused.push(parsed.line);
    } else {
      unknown += 1;
    }
  }
  return usage === undefined
    ? { refused, unknown, complete }
    : { usage, refused, unknown, complete };
}

function parseRefuse(rest: string): { line?: ShellLine; unknown: number } {
  const sp = rest.indexOf(" ");
  const id = sp < 0 ? rest : rest.slice(0, sp);
  const keys = Object.hasOwn(KEYS, id) ? KEYS[id] : undefined;
  if (keys === undefined) return { unknown: 1 };
  const values: Record<string, string> = {};
  let unknown = 0;
  let tail = sp < 0 ? "" : rest.slice(sp + 1);
  while (tail !== "") {
    // path= takes the rest of the line, spaces included: it is the only value that can hold them.
    if (tail.startsWith("path=")) {
      if (keys.includes("path") && !Object.hasOwn(values, "path")) values.path = tail.slice(5);
      else unknown += 1;
      break;
    }
    const next = tail.indexOf(" ");
    const token = next < 0 ? tail : tail.slice(0, next);
    tail = next < 0 ? "" : tail.slice(next + 1);
    const eq = token.indexOf("=");
    const key = eq < 0 ? token : token.slice(0, eq);
    if (eq < 0 || !keys.includes(key) || Object.hasOwn(values, key)) unknown += 1;
    else values[key] = token.slice(eq + 1);
  }
  return { line: { id, values }, unknown };
}

const FILE_INDEX = /^(?:0|[1-9][0-9]{0,8})$/;

function usageRefusal(reason: string): Refusal {
  return { code: "shell-usage", values: { reason }, raw: PREFIX + "usage " + reason };
}

// A line as the shell wrote it, rebuilt from its parsed values, which keep the order they came in.
function rawOf(l: ShellLine): string {
  let s = PREFIX + "refuse " + l.id;
  for (const [k, v] of Object.entries(l.values)) s += " " + k + "=" + v;
  return s;
}

// The refusals of a report. A file=<index> becomes the host's own path; a path= value stays raw for escapeAndCut. A
// line the host cannot map, or a value a text needs and the line lacks, is a shell-usage refusal: never silence.
export function shellRefusals(r: ShellReport, i: ShellInput): readonly Refusal[] {
  const out: Refusal[] = [];
  if (r.usage !== undefined) out.push(usageRefusal(r.usage));
  for (const l of r.refused) {
    const keys = KEYS[l.id] ?? [];
    if (!keys.every((k) => Object.hasOwn(l.values, k))) {
      out.push(usageRefusal("missing-value"));
      continue;
    }
    const values: Record<string, string> = {};
    if (WITH_CONTROL.has(l.id)) values.control = l.id;
    let ok = true;
    for (const k of keys) {
      const v = l.values[k] ?? "";
      if (k === "file") {
        const path = FILE_INDEX.test(v) ? i.packageFiles[Number(v)] : undefined;
        if (path === undefined) ok = false;
        else values.file = path;
      } else {
        values[k] = v;
      }
    }
    if (!ok) {
      out.push(usageRefusal("bad-file-index"));
      continue;
    }
    const code = Object.hasOwn(REACH_KEYS, l.id) ? "reach-" + l.id : l.id;
    // The code and its value keys come from the tables above, which mirror refusals.ts's ValuesByCode.
    out.push({ code, values, raw: rawOf(l) } as Refusal);
  }
  if (r.unknown > 0) out.push(usageRefusal("unknown-line"));
  return out;
}

const FDS = /^(?:|[1-9][0-9]*(?:,[1-9][0-9]*)*)$/;
const MAX_FD = 2_147_483_647;

// A descriptor list by the rule above: empty, or decimal numbers from 1 with no leading zero, joined by single commas.
// Undefined for anything else, so "3,x" never reads as [3, NaN].
export function parseFdList(list: string): readonly number[] | undefined {
  if (!FDS.test(list)) return undefined;
  return list === "" ? [] : list.split(",").map(Number);
}

// The child's id, an optional precompile and the descriptor list the shell appended, from process.argv: exactly those
// arguments, in that order, and undefined for anything else. A list without a precompile has no precompile key, which
// the child reads as none. The child closes the listed descriptors before it reads a byte, so 0 to 2
// (its channel and stderr), a repeat and a number over 2^31 - 1 are never valid.
export function parseChildArgs(
  argv: readonly string[],
): { id: string; fds: readonly number[]; precompile?: Precompile } | undefined {
  const rest = argv.slice(2);
  const idArg = rest[0];
  const listArg = rest.at(-1);
  const preArg = rest.length === 3 ? rest[1] : undefined;
  if (rest.length !== 2 && rest.length !== 3) return undefined;
  if (idArg === undefined || listArg === undefined) return undefined;
  if (!idArg.startsWith("--restact-id=") || !listArg.startsWith("--restact-fds=")) return undefined;
  const id = idArg.slice("--restact-id=".length);
  const list = listArg.slice("--restact-fds=".length);
  const fds = parseFdList(list);
  if (!CHILD_ID.test(id) || fds === undefined) return undefined;
  if (fds.some((n) => n < 3 || n > MAX_FD) || new Set(fds).size !== fds.length) return undefined;
  if (rest.length === 2) return { id, fds };
  const prefix = "--restact-precompile=";
  if (preArg === undefined || !preArg.startsWith(prefix)) return undefined;
  const precompile = preArg.slice(prefix.length);
  return isPrecompile(precompile) ? { id, fds, precompile } : undefined;
}

// The files the shell tests: package.json at the root and everything under gen/ and under dist/ (or src/), sorted. A
// symbolic link under the root stays in the list so the shell refuses it; directories and other kinds do not.
export function selectPackageFiles(
  listing: readonly { path: string; kind: "file" | "dir" | "link" | "other" }[],
  o: { root: string; code: "dist" | "src" },
): readonly string[] {
  const base = o.root + "/";
  return listing
    .filter((e) => {
      if (e.kind !== "file" && e.kind !== "link") return false;
      if (!e.path.startsWith(base)) return false;
      // Every link under the root stays, a code directory that is itself a link included.
      if (e.kind === "link") return true;
      const rel = e.path.slice(base.length);
      return rel === "package.json" || rel.startsWith("gen/") || rel.startsWith(o.code + "/");
    })
    .map((e) => e.path)
    .sort();
}
