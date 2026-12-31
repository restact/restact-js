// The pure core of the uid preset (ADR 0024 sections 7 and 8): setpriv's argv, the parse of the account files, and the
// judgements of the host, the id range, /proc's mount options, the tmp chains, the processes of the range and a
// process's ids. Nothing here starts a process or reads a file, and no node: module is imported, so the module loads on
// every runtime. No argv names uid 0, and the range check also refuses an id that an account is named by (setpriv
// reads --reuid as an account name before a number).
import type { IdRange, Mount, Status } from "./procfs.ts";
import type { Refusal } from "./refusals.ts";

export const SETPRIV = "/usr/bin/setpriv";
// Alpine's path. launcherFor chooses it only where SETPRIV does not exist.
export const SETPRIV_BIN = "/bin/setpriv";
export type SetprivPath = typeof SETPRIV | typeof SETPRIV_BIN;
// CAP_KILL (5), CAP_SETGID (6), CAP_SETUID (7) and CAP_SETPCAP (8): 0x20 + 0x40 + 0x80 + 0x100.
export const UID_CAPS = 0x1e0n;
// The helper keeps CAP_SETUID and nothing else.
export const HELPER_CAPS = 0x80n;

const MAX_ID = 4294967295;
// The kernel's invalid id is 2^32 - 1, so the last id a slot or the helper may hold is one below it. The helper loads
// this file alone under --permission, so it imports nothing; shell.ts keeps its own copy, which must equal this one.
const MAX_SLOT_ID = MAX_ID - 1;

const restactError = (msg: string): TypeError => new TypeError("restact: " + msg);

// A uid is a whole number from 1 to 4294967294, so that no argv names root or the invalid id; judgeRange refuses an id
// that an account is named by.
function checkUid(uid: unknown): number {
  if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 1 || uid > MAX_SLOT_ID) {
    throw restactError("a slot or helper uid is a whole number from 1 to 4294967294");
  }
  return uid;
}

// Setpriv's options only: the caller appends the command, with no "--" (setpriv's option string is "+dhV").
function idOptions(
  program: SetprivPath,
  uid: number,
  bounding: string,
  extra: readonly string[],
): readonly string[] {
  const id = String(checkUid(uid));
  return Object.freeze([
    program,
    "--reuid=" + id,
    "--regid=" + id,
    "--clear-groups",
    "--no-new-privs",
    "--bounding-set=" + bounding,
    "--inh-caps=" + bounding,
    ...extra,
  ]);
}

export function slotArgv(uid: number, program: SetprivPath = SETPRIV): readonly string[] {
  return idOptions(program, uid, "-all", []);
}

export function helperArgv(spare: number, program: SetprivPath = SETPRIV): readonly string[] {
  return idOptions(program, spare, "-all,+setuid", ["--ambient-caps=-all,+setuid"]);
}

// The helper's options and --version: setpriv checks the options and exits before any id changes.
export function setprivProbeArgv(spare: number, program: SetprivPath = SETPRIV): readonly string[] {
  return Object.freeze([...helperArgv(spare, program), "--version"]);
}

// ---- account files ------------------------------------------------------------------------------------------------

export type IdSpan = { first: number; count: number };

// A decimal of at most 10 digits within 2^32 - 1: no sign, no space, no non-ASCII digit.
function idOf(s: string): number | undefined {
  if (s.length === 0 || s.length > 10) return undefined;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
  }
  const n = Number(s);
  return n <= MAX_ID ? n : undefined;
}

// An account name that setpriv reads as that id: the canonical decimal, with no leading zero.
function nameAsId(name: string): number | undefined {
  const n = idOf(name);
  return n !== undefined && String(n) === name ? n : undefined;
}

// A passwd line gives its uid and primary gid, a group line its gid; a name that is a decimal id gives that id too.
// One bad line makes the whole file undefined, so a half-read file never passes for a shorter list that hides an id.
// Linear: one split of the text, one split of each line.
export function parseIdFile(
  text: string,
  kind: "passwd" | "group" | "subid",
): IdSpan[] | undefined {
  const out: IdSpan[] = [];
  for (const raw of text.split("\n")) {
    // glibc's line reader drops a line's leading whitespace before it parses, so getpwnam("2001") finds " 2001:...".
    const line = raw.replace(/^[ \t\n\v\f\r]+/, "");
    if (line.length === 0 || line.charCodeAt(0) === 35) continue;
    const f = line.split(":");
    if (kind === "subid") {
      if (f.length !== 3) return undefined;
      const first = idOf(f[1] ?? "");
      const count = idOf(f[2] ?? "");
      if (first === undefined || count === undefined || count < 1) return undefined;
      if (first + count - 1 > MAX_ID) return undefined;
      out.push({ first, count });
      continue;
    }
    if (f.length < (kind === "passwd" ? 7 : 4)) return undefined;
    const ids = [idOf(f[2] ?? "")];
    if (kind === "passwd") ids.push(idOf(f[3] ?? ""));
    const named = nameAsId(f[0] ?? "");
    if (named !== undefined) ids.push(named);
    for (const first of ids) {
      if (first === undefined) return undefined;
      out.push({ first, count: 1 });
    }
  }
  return out;
}

// ---- judgements ---------------------------------------------------------------------------------------------------

const hex16 = (x: bigint): string => x.toString(16).padStart(16, "0");

const CAP_NAMES: readonly (readonly [string, bigint])[] = [
  ["CAP_KILL", 0x20n],
  ["CAP_SETGID", 0x40n],
  ["CAP_SETUID", 0x80n],
  ["CAP_SETPCAP", 0x100n],
];

// The host holds the four capabilities in its effective set. Where the host's effective uid is 0 that set is exact for a
// host started by an exec: the kernel rule that will give setpriv its set (the root rule over the bounding and
// inheritable sets, or the ambient set alone under SECBIT_NOROOT) gave the host its own. Only a process that cuts its own
// bounding set later differs, which Node cannot do without a native add-on: setpriv then fails (helper-start), or, for
// CAP_KILL, never needed it. Where the effective uid is not 0, setpriv gets the ambient set alone (capabilities(7)), so
// the four must be there too. A host with real uid 0 and another effective uid is judged by the stricter reading: the
// ambient set is required.
export function judgeUidHost(status: Status): Refusal | undefined {
  const ambient = status.uid[1] !== 0;
  const missing = CAP_NAMES.filter(
    ([, bit]) => (status.capEff & bit) === 0n || (ambient && (status.capAmb & bit) === 0n),
  ).map(([n]) => n);
  if (missing.length === 0) return undefined;
  return {
    code: "uid-capabilities",
    values: {
      uid: status.uid[1],
      missing: missing.join(","),
      capEff: hex16(status.capEff),
      capAmb: hex16(status.capAmb),
    },
  };
}

export type IdFiles = {
  passwd: readonly IdSpan[];
  group: readonly IdSpan[];
  subuid: readonly IdSpan[];
  subgid: readonly IdSpan[];
};
export type IdMaps = { uid: readonly IdRange[]; gid: readonly IdRange[] };

const inMap = (maps: readonly IdRange[], id: number): boolean =>
  maps.some((r) => id >= r.inside && id < r.inside + r.count);
const inSpans = (spans: readonly IdSpan[], id: number): boolean =>
  spans.some((s) => id >= s.first && id < s.first + s.count);

// slots is maxProcesses: the range is uidBase to uidBase + slots, the last the spare. Every id must be mapped in both
// maps, be none of the host's own ids (a slot holding the host's uid could signal it, and the helper's kill(-1) for that
// slot would reach it; one holding its gid or a supplementary group gets that group's files, and /etc/group need not name
// a group a container runtime added), and be named by no account file and no subordinate span. The loop runs slots + 1
// times; 1024 bounds it.
export const MAX_PROCESSES = 1024;

export function judgeRange(
  range: { uidBase: number; slots: number },
  maps: IdMaps,
  files: IdFiles,
  host: { uid: readonly number[]; gid: readonly number[]; groups: readonly number[] },
): readonly Refusal[] {
  const { uidBase, slots } = range;
  if (!Number.isSafeInteger(uidBase) || uidBase < 1 || !Number.isSafeInteger(slots) || slots < 0) {
    throw restactError(
      "uidBase is a whole number from 1 below 2^53 and slots a whole number from 0",
    );
  }
  if (slots > MAX_PROCESSES) throw restactError("slots is at most " + MAX_PROCESSES);
  if (uidBase + slots > MAX_SLOT_ID) {
    const id = Math.max(uidBase, MAX_SLOT_ID + 1);
    return [{ code: "uid-range", values: { id, place: "past 4294967294" } }];
  }
  const out: Refusal[] = [];
  for (let id = uidBase; id <= uidBase + slots; id++) {
    const place = !inMap(maps.uid, id)
      ? "uid_map"
      : !inMap(maps.gid, id)
        ? "gid_map"
        : host.uid.includes(id)
          ? "the host's own uid"
          : host.gid.includes(id)
            ? "the host's own gid"
            : host.groups.includes(id)
              ? "one of the host's supplementary groups"
              : inSpans(files.passwd, id)
                ? "/etc/passwd"
                : inSpans(files.group, id)
                  ? "/etc/group"
                  : inSpans(files.subuid, id)
                    ? "/etc/subuid"
                    : inSpans(files.subgid, id)
                      ? "/etc/subgid"
                      : undefined;
    if (place !== undefined) out.push({ code: "uid-range", values: { id, place } });
  }
  return out;
}

// Where a free base is looked for, in order. The 98304 group lies above regular users (to 60000) and systemd's own
// ranges, and below subordinate ids (from 100000), sssd's default mapping (from 200000) and systemd's container ids
// (from 524288). 60928, unassigned on systemd's list, fits a namespace of 65,536 ids.
export const BASE_CANDIDATES = [98304, 98560, 98816, 99072, 99328, 99584, 60928] as const;

// The last id a candidate's range may reach: subordinate ids start at 100000, and systemd's dynamic service users at
// 61184, which no account file names, so judgeRange cannot see them.
const lastAllowed = (uidBase: number): number => (uidBase === 60928 ? 61183 : 99999);

// The first candidate whose range stays within its bound and passes judgeRange with no id in held.
export function freeBase(
  slots: number,
  maps: IdMaps,
  files: IdFiles,
  host: Parameters<typeof judgeRange>[3],
  held: ReadonlySet<number>,
): number | undefined {
  return BASE_CANDIDATES.find((uidBase) => {
    if (uidBase + slots > lastAllowed(uidBase)) return false;
    for (let id = uidBase; id <= uidBase + slots; id++) if (held.has(id)) return false;
    return judgeRange({ uidBase, slots }, maps, files, host).length === 0;
  });
}

export type ProcMount = Pick<Mount, "point" | "fsType"> & { superOptions: readonly string[] };

// hidepid is a superblock option. Any value but 0 or off hides processes of other uids from the host. Every mount at
// /proc is a proc file system, because the list's order does not say which one is on top; with none, there is nothing
// to read the range's processes from, and that refuses too. The option names what is wrong: "no /proc mount" when
// nothing is at /proc, "<fsType> at /proc" for the first entry that is not proc. Every proc entry at /proc is checked
// for hidepid.
export function judgeProcMount(mounts: readonly ProcMount[]): Refusal | undefined {
  const at = mounts.filter((m) => m.point === "/proc");
  if (at.length === 0) return { code: "uid-proc-hidden", values: { option: "no /proc mount" } };
  const other = at.find((m) => m.fsType !== "proc");
  if (other !== undefined) {
    return { code: "uid-proc-hidden", values: { option: other.fsType + " at /proc" } };
  }
  for (const m of at) {
    if (m.fsType !== "proc") continue;
    for (const o of m.superOptions) {
      if (o.startsWith("hidepid=") && o !== "hidepid=0" && o !== "hidepid=off") {
        return { code: "uid-proc-hidden", values: { option: o } };
      }
    }
  }
  return undefined;
}

export type ChainLink = { path: string; uid: number; mode: number };

// The chain runs from the directory up to "/", each entry the parent of the one before, and one that is empty, stops
// short of "/", starts at a relative path or has a gap throws: an unchecked ancestor would pass. A slot uid must not be
// able to write the directory or replace any directory above it: the owner must be the host or root (an overflow owner
// is neither), and no group or other write bit.
export function judgeSlotWritable(
  kind: "tmpdir" | "compile-cache",
  chain: readonly ChainLink[],
  hostUid: number,
): Refusal | undefined {
  return judgeChain(chain, "the chain of " + kind, "directory", (l) =>
    (l.uid !== hostUid && l.uid !== 0) || (l.mode & 0o022) !== 0
      ? {
          code: "uid-tmp-writable",
          values: { kind, path: l.path, owner: l.uid, mode: (l.mode & 0o7777).toString(8) },
        }
      : undefined,
  );
}

// The shape checks of both chain judges: each entry is the parent of the one before, the first is absolute and the last
// is "/". The first fault ends the walk; a chain that is not whole throws, as an unchecked ancestor would pass.
function judgeChain(
  chain: readonly ChainLink[],
  what: string,
  noun: string,
  fault: (l: ChainLink) => Refusal | undefined,
): Refusal | undefined {
  const names = what + " names each " + noun + " up to /";
  if (chain[0] !== undefined && !chain[0].path.startsWith("/")) throw restactError(names);
  for (const [i, l] of chain.entries()) {
    const below = chain[i - 1];
    if (
      below !== undefined &&
      l.path !== (below.path.slice(0, below.path.lastIndexOf("/")) || "/")
    ) {
      throw restactError(names);
    }
    const r = fault(l);
    if (r !== undefined) return r;
  }
  if (chain.at(-1)?.path !== "/") throw restactError(what + " runs up to /");
  return undefined;
}

export const S_IFMT = 0o170000;
export const S_IFDIR = 0o040000;
export const S_IFLNK = 0o120000;

// A link at setpriv's own path is judged even where the path is not one to run, so a dangling one is named as a link.
export const isSetprivLink = (chain: readonly ChainLink[]): boolean =>
  chain[0] !== undefined && (chain[0].mode & S_IFMT) === S_IFLNK;

// The host runs setpriv with its four capabilities for every start, so a slot that could replace it or a directory above
// it would run its own code as any uid: each link must be no symbolic link (a link's target is not judged), owned by
// uid 0 alone (an overflow owner is not root), and have no group or other write bit. The chain is read as
// judgeSlotWritable's is; the first fault ends the walk, and a chain that is not whole up to / throws.
export function judgeSetprivChain(chain: readonly ChainLink[]): Refusal | undefined {
  // The chain starts at the program that runs; the refusal's text names it.
  const program = chain[0]?.path === SETPRIV_BIN ? { program: SETPRIV_BIN } : {};
  return judgeChain(chain, "the chain of setpriv", "link", (l) => {
    const type = l.mode & S_IFMT;
    if (type !== S_IFLNK && l.uid === 0 && (l.mode & 0o022) === 0) return undefined;
    return {
      code: "setpriv-writable",
      values: {
        path: l.path,
        kind: type === S_IFLNK ? "link" : type === S_IFDIR ? "directory" : "file",
        owner: l.uid,
        mode: (l.mode & 0o7777).toString(8),
        ...program,
      },
    };
  });
}

export type ScanEntry =
  | { pid: number; uid: readonly number[]; gid: readonly number[] }
  | { pid: number; unreadable: string };

// A process of the range holds one of its ids in any of the eight fields; an unreadable entry counts as one. The
// helper's pid may hold the spare (the last id) and nothing else.
export function judgeRangeBusy(
  entries: readonly ScanEntry[],
  ids: readonly number[],
  helperPid?: number,
): Refusal | undefined {
  if (ids.length === 0) throw restactError("the range has ids");
  const range = new Set(ids);
  const spare = ids.at(-1);
  const heldIds = new Set<number>();
  const pids = new Set<number>();
  let unreadable = false;
  for (const e of entries) {
    if ("unreadable" in e) {
      unreadable = true;
      pids.add(e.pid);
      continue;
    }
    for (const id of [...e.uid, ...e.gid]) {
      if (!range.has(id) || (e.pid === helperPid && id === spare)) continue;
      heldIds.add(id);
      pids.add(e.pid);
    }
  }
  if (pids.size === 0) return undefined;
  const idList = [...heldIds].sort((a, b) => a - b).map(String);
  if (unreadable) idList.push("unreadable");
  const pidList = [...pids].sort((a, b) => a - b).map(String);
  return { code: "uid-range-busy", values: { ids: idList.join(","), pids: pidList.join(",") } };
}

// A canary's or the helper's status must show the slot's id in all eight fields, no group, the wanted capability sets
// and NoNewPrivs. The first failing check, in this order, is the refusal.
export function judgeIdState(
  status: Status,
  want: { id: number; caps: bigint; ppid: number },
  who: string,
): Refusal | undefined {
  const bad = (check: string, w: string, got: string): Refusal => ({
    code: "uid-state",
    values: { process: who, pid: status.pid, check, want: w, got },
  });
  const id = String(want.id);
  const kinds = ["real", "effective", "saved", "fs"] as const;
  for (let i = 0; i < 4; i++) {
    const u = status.uid[i];
    if (u !== want.id) return bad("uid-" + kinds[i], id, String(u));
  }
  for (let i = 0; i < 4; i++) {
    const g = status.gid[i];
    if (g !== want.id) return bad("gid-" + kinds[i], id, String(g));
  }
  if (status.groups.length > 0) return bad("groups", "none", status.groups.join(","));
  const sets = [
    ["cap-inh", status.capInh],
    ["cap-prm", status.capPrm],
    ["cap-eff", status.capEff],
    ["cap-bnd", status.capBnd],
    ["cap-amb", status.capAmb],
  ] as const;
  for (const [check, got] of sets) {
    if (got !== want.caps) return bad(check, hex16(want.caps), hex16(got));
  }
  if (status.noNewPrivs !== 1) return bad("no-new-privs", "1", String(status.noNewPrivs));
  if (status.ppid !== want.ppid) return bad("ppid", String(want.ppid), String(status.ppid));
  return undefined;
}

// ---- what the programs load (ADR 0024) ----------------------------------------------------------------------------

export type ProgramPath = { program: string; path: string; uid: number; mode: number };

export type ProgramReading =
  | { k: "ok"; v: readonly ProgramPath[] }
  | { k: "unlisted"; program: string; status: string }
  | { k: "unreadable"; path: string; errno: string };

/** Only root can write it: owned by uid 0, with no group or other write bit. */
export const isClosed = (s: { uid: number; mode: number }): boolean =>
  s.uid === 0 && (s.mode & 0o022) === 0;

// A library's line, or the loader's own: an optional name, an absolute path and the address. The classes leave out
// control characters, and the name a space too, so a line is matched in one pass.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the classes exclude every C0 control character and DEL
const LOADED = /^\t(?:([^\x00-\x20\x7f]+) => )?(\/[^\x00-\x1f\x7f]*) \(0x[0-9a-f]+\)$/;
// The object the kernel maps, which has no file.
const KERNEL_OBJECT = /^\tlinux-(?:vdso(?:32|64)?|gate)\.so\.1(?: => )? \(0x[0-9a-f]+\)$/;

/**
 * The paths of a loader's list, in order. Any other line, or a list with no path, gives undefined: a list that is read in
 * part would leave a loaded file unchecked.
 */
export function parseLoadList(text: string): readonly string[] | undefined {
  const out: string[] = [];
  for (const line of (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n")) {
    if (KERNEL_OBJECT.test(line)) continue;
    const [, name, path] = LOADED.exec(line) ?? [];
    if (path === undefined) return undefined;
    // A name that is a path is what the program asks for, and may be a link to the other.
    if (name?.startsWith("/")) out.push(name);
    out.push(path);
  }
  return out.length === 0 ? undefined : out;
}

export const NSSWITCH = "/etc/nsswitch.conf";
/** openSUSE's glibc reads this one where the file in /etc cannot be opened. */
export const USR_NSSWITCH = "/usr/etc/nsswitch.conf";
/** An account module's file is this, its service and ".so.2". */
export const NSS_PREFIX = "libnss_";
// Statuses of a list that cannot be had, shared with the refusal that names a Fix for each.
export const RELATIVE_SEARCH_DIR = "a search directory is not an absolute path";
export const LOADER_REPLACED = "the loader file was replaced";
export const UNKNOWN_ARCH = "the architecture is not known";

const NSS_LINE = /^[ \t\r\v\f]*(passwd|group|passwd_compat|group_compat)[ \t\r\v\f:]/;
const NSS_SPACE = /[ \t\r\v\f]+/;
const NSS_WORD = /^[A-Za-z0-9_-]+$/;
// A closed action list names no service.
const withoutActions = (words: string): string => words.replace(/\[[^\]]*\]/g, " ");

/**
 * The services nsswitch.conf names for accounts and groups, each once, or why there is no list. A service name becomes
 * a library's file name, so only a plain word is taken, and no status holds the text.
 */
export function parseNsswitch(text: string): readonly string[] | string {
  const all = readNssLines(text);
  if (typeof all === "string" || text.endsWith("\n")) return all;
  // glibc 2.36 and 2.41 ignore a last line with no newline at its end, so both readings count.
  const cut = readNssLines(text.slice(0, text.lastIndexOf("\n") + 1));
  return typeof cut === "string" ? cut : [...new Set([...all, ...cut])];
}

function readNssLines(text: string): readonly string[] | string {
  const services = new Set<string>();
  // Each database's services, and the databases with a line that names one before any "#".
  const named = new Map<string, Set<string>>();
  const lines = new Set<string>();
  for (const whole of text.split("\n")) {
    const line = whole.split("#", 1)[0] ?? "";
    const [head, database] = NSS_LINE.exec(line) ?? [];
    if (head === undefined || database === undefined) continue;
    const own = named.get(database) ?? new Set<string>();
    named.set(database, own);
    const words = withoutActions(line.slice(head.length));
    if (words.includes("[")) return "an action list does not end";
    for (const word of words.split(NSS_SPACE)) {
      if (word === "") continue;
      if (!NSS_WORD.test(word)) return "a service name is not a plain word";
      lines.add(database);
      services.add(word);
      own.add(word);
    }
    // glibc 2.33 and later reads past a "#", up to 2.32 does not: both count, and nothing past it refuses.
    const past = withoutActions(whole.slice(head.length)).split("[", 1)[0] ?? "";
    for (const word of past.split(NSS_SPACE)) {
      if (!NSS_WORD.test(word)) continue;
      services.add(word);
      own.add(word);
    }
  }
  for (const database of ["passwd", "group"]) {
    const missing = !lines.has(database);
    // With no line, glibc reads the files; some builds read compat and then the files.
    if (missing) services.add("files").add("compat");
    // compat takes its source from the _compat line, and nis where there is none.
    if ((missing || named.get(database)?.has("compat")) && !lines.has(database + "_compat")) {
      services.add("nis");
    }
  }
  return [...services];
}

/** The first path that a slot could write is the refusal. Links are followed by the reader and never judged. */
export function judgeProgramPaths(paths: readonly ProgramPath[]): Refusal | undefined {
  if (paths.length === 0) throw restactError("no path of the programs was checked");
  for (const p of paths) {
    const type = p.mode & S_IFMT;
    if (type === S_IFLNK) throw restactError("a program's path is judged after its links");
    if (isClosed(p)) continue;
    return {
      code: "uid-program-writable",
      values: {
        program: p.program,
        path: p.path,
        kind: type === S_IFDIR ? "directory" : "file",
        owner: p.uid,
        mode: (p.mode & 0o7777).toString(8),
      },
    };
  }
  return undefined;
}

/** An unreadable path is the host-file refusal of the evaluator, not one of these. */
export function judgeProgramReading(r: ProgramReading): Refusal | undefined {
  if (r.k === "ok") return judgeProgramPaths(r.v);
  if (r.k === "unreadable") return undefined;
  return { code: "uid-program-unlisted", values: { program: r.program, status: r.status } };
}

// ---- the helper's wire (ADR 0024 section 8) ---------------------------------------------------------------------------
// Each line is at most 128 bytes of 0x20 to 0x7e. A number is a canonical decimal below 2^31.

export type HelperLine =
  | { k: "hello" }
  | { k: "killed"; slot: number }
  | { k: "refuse"; why: string }
  | { k: "end" };

const MAX_LINE_BYTES = 128;
const MAX_SLOT = 2 ** 31 - 1;
const PRINTABLE = /^[\x20-\x7e]*$/;
const CANONICAL = /^(?:0|[1-9][0-9]{0,9})$/;

function canonicalSlot(text: string): number | undefined {
  if (!CANONICAL.test(text)) return undefined;
  const n = Number(text);
  return n <= MAX_SLOT ? n : undefined;
}

/** The helper's one input: a slot as a canonical decimal below 2^31, else undefined. */
export function parseSlotLine(line: string): number | undefined {
  if (line.length > MAX_LINE_BYTES || !PRINTABLE.test(line)) return undefined;
  return canonicalSlot(line);
}

/** One line the helper wrote, without its "\n"; undefined is malformed. */
export function parseHelperLine(line: string): HelperLine | undefined {
  if (line.length > MAX_LINE_BYTES || !PRINTABLE.test(line)) return undefined;
  if (line === "hello") return { k: "hello" };
  if (line === "end") return { k: "end" };
  const words = line.split(" ");
  const [head, ...rest] = words;
  if (head === "killed" && rest.length === 1) {
    const slot = canonicalSlot(rest[0] ?? "");
    return slot === undefined ? undefined : { k: "killed", slot };
  }
  if (head === "refuse" && rest.length >= 1 && rest.length <= 3 && rest.every((w) => w !== "")) {
    return { k: "refuse", why: rest.join(" ") };
  }
  return undefined;
}

export type KillPlan =
  | { k: "kill"; target: number }
  | { k: "refuse"; why: "slot" | "root" | "real" | "euid" };

/**
 * Whether the helper may call kill(-1) now: the slot is below slots, the target (uidBase + slot) is not root and not the
 * helper's own real uid, and the effective uid read back after seteuid is the target. kill(-1) reaches every process the
 * euid may signal, so it must never run under any other euid.
 */
export function planKill(o: {
  slot: number;
  slots: number;
  uidBase: number;
  real: number;
  euid: number;
}): KillPlan {
  if (!Number.isInteger(o.slot) || o.slot < 0 || o.slot >= o.slots)
    return { k: "refuse", why: "slot" };
  const target = o.uidBase + o.slot;
  if (target === 0) return { k: "refuse", why: "root" };
  if (target === o.real) return { k: "refuse", why: "real" };
  if (o.euid !== target) return { k: "refuse", why: "euid" };
  return { k: "kill", target };
}
