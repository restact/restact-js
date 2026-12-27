// The pure core of the bubblewrap preset (ADR 0024 sections 7 and 8): the argv, the judgement of the system layout,
// the parse of bubblewrap's status stream, the classification of a first start and the check of the sandbox's init.
// Nothing here starts a process or reads a file, and no node: module is imported, so the module loads on every runtime.
import type { ProcEntry } from "./proof.ts";
import type { Refusal } from "./refusals.ts";

export const BWRAP = "/usr/bin/bwrap";
export const STATUS_FD = 4;
export const INSIDE = { node: "/opt/restact/node", root: "/opt/restact/runner" } as const;

export type SystemLayout = readonly Readonly<{
  path: string;
  kind: "dir" | "absent" | "other" | { link: string };
}>[];

const USR_PATHS = ["/usr/bin", "/usr/lib", "/usr/lib64"] as const;
const ROOT_LINKS = ["/bin", "/lib", "/lib64"] as const;
// A link target of at most this many bytes: the kernel's PATH_MAX.
const MAX_LINK = 4096;

const restactError = (msg: string): TypeError => new TypeError("restact: " + msg);

function describe(kind: SystemLayout[number]["kind"]): string {
  return typeof kind === "string" ? kind : "link to " + kind.link;
}

// A target is text that reaches argv and a line of text: no C0 control character or DEL, at most MAX_LINK bytes.
function targetFault(link: string): string | undefined {
  if (link.length > MAX_LINK) return "link target over " + String(MAX_LINK) + " bytes";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the class is every C0 control character and DEL
  if (/[\x00-\x1f\x7f]/.test(link)) return "link target with a control character";
  if (new TextEncoder().encode(link).length > MAX_LINK) {
    return "link target over " + String(MAX_LINK) + " bytes";
  }
  return undefined;
}

// A link read from / that lands in /usr. Leading ".." segments stay at the root; one after a name is refused, since
// it could climb out of /usr.
function entersUsr(link: string): boolean {
  const segs = link.split("/").filter((s) => s !== "" && s !== ".");
  let i = 0;
  while (segs[i] === "..") i++;
  const rest = segs.slice(i);
  return rest[0] === "usr" && !rest.includes("..");
}

/** One bwrap-layout refusal for each entry at fault: a root link outside /usr, a /usr path that is a file. */
export function judgeLayout(layout: SystemLayout): readonly Refusal[] {
  const out: Refusal[] = [];
  const refuse = (path: string, found: string): void => {
    out.push({ code: "bwrap-layout", values: { path, found } });
  };
  for (const e of layout) {
    const isRoot = (ROOT_LINKS as readonly string[]).includes(e.path);
    const isUsr = (USR_PATHS as readonly string[]).includes(e.path);
    if (!isRoot && !isUsr) continue;
    if (e.kind === "absent") continue;
    if (typeof e.kind === "object") {
      const fault = targetFault(e.kind.link);
      if (fault !== undefined) refuse(e.path, fault);
      else if (isRoot && !entersUsr(e.kind.link)) refuse(e.path, describe(e.kind));
    } else if (isRoot || e.kind === "other") {
      refuse(e.path, describe(e.kind));
    }
  }
  return out;
}

/**
 * The argv through "--": the command goes after it. The /usr entries come before the root links that point into them.
 * The node and root paths are absolute: a relative one would resolve against the host's working directory.
 */
export function bwrapArgv(i: {
  node: string;
  root: string;
  layout: SystemLayout;
}): readonly string[] {
  if (!i.node.startsWith("/") || !i.root.startsWith("/")) {
    throw restactError("the node and root paths are absolute");
  }
  const argv: string[] = [
    BWRAP,
    "--unshare-user",
    "--disable-userns",
    "--unshare-all",
    "--unshare-cgroup",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--json-status-fd",
    String(STATUS_FD),
  ];
  const find = (p: string) => i.layout.find((e) => e.path === p)?.kind;
  for (const p of USR_PATHS) {
    const k = find(p);
    if (k === "dir") argv.push("--ro-bind", p, p);
    else if (typeof k === "object") argv.push("--symlink", k.link, p);
  }
  for (const p of ROOT_LINKS) {
    const k = find(p);
    if (typeof k === "object") argv.push("--symlink", k.link, p);
  }
  argv.push(
    "--ro-bind",
    i.node,
    INSIDE.node,
    "--ro-bind",
    i.root,
    INSIDE.root,
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    // --dev is a tmpfs: a file there or in /dev/shm is memory no limit counts. The device nodes are mounts of their own.
    "--remount-ro",
    "/dev",
    "--remount-ro",
    "/",
    "--chdir",
    "/",
    "--",
  );
  return argv;
}

// The operands each option of bwrapArgv takes. A Map, so an inherited name is not an option.
const OPERANDS = new Map<string, number>([
  ["--unshare-user", 0],
  ["--disable-userns", 0],
  ["--unshare-all", 0],
  ["--unshare-cgroup", 0],
  ["--die-with-parent", 0],
  ["--new-session", 0],
  ["--cap-drop", 1],
  ["--json-status-fd", 1],
  ["--proc", 1],
  ["--dev", 1],
  ["--remount-ro", 1],
  ["--chdir", 1],
  ["--ro-bind", 2],
  ["--symlink", 2],
]);

/**
 * The host paths that an argv of bwrapArgv binds into the sandbox, in order. An option that is not in the table throws,
 * so a bind of another kind cannot be read past.
 */
export function bindSources(argv: readonly string[]): readonly string[] {
  const out: string[] = [];
  // argv[0] is the program.
  for (let i = 1; i < argv.length; ) {
    const option = argv[i] as string;
    if (option === "--") return out;
    const n = OPERANDS.get(option);
    if (n === undefined) throw restactError("a bubblewrap option with no known operand count");
    if (i + n >= argv.length) throw restactError("a bubblewrap option without its operand");
    if (option === "--ro-bind") out.push(argv[i + 1] as string);
    i += n + 1;
  }
  throw restactError("a bubblewrap prefix ends in --");
}

/** The prefix with its closing "--" swapped for "--version": bubblewrap parses every option, runs no command. */
export function probeArgv(prefix: readonly string[]): readonly string[] {
  // Only the final element is the terminator: a link target of "--" sits earlier, and a command after a "--" must not run.
  if (prefix.at(-1) !== "--") throw restactError("a bubblewrap prefix ends in --");
  return [...prefix.slice(0, -1), "--version"];
}

/** The same path under the inside root. A path outside the root, or through "..", has no inside name. */
export function insidePath(hostPath: string, hostRoot: string, insideRoot: string): string {
  const base = hostRoot.endsWith("/") ? hostRoot : hostRoot + "/";
  if (!hostRoot.startsWith("/") || !hostPath.startsWith(base) || hostPath.length === base.length) {
    throw restactError("the path is not under the host root");
  }
  const rest = hostPath.slice(base.length);
  // A ".." could name a file the sandbox does not bind, or one outside the package.
  if (rest.split("/").includes("..")) throw restactError("the path holds a .. segment");
  return insideRoot + "/" + rest;
}

export type BwrapStatus = { k: "ok"; childPid?: number; exitCode?: number } | { k: "malformed" };

// What the outer writes is a few small objects; 4 KiB is the host's read bound.
const MAX_STATUS = 4096;
const MALFORMED: BwrapStatus = { k: "malformed" };

// The text of each top-level object, or undefined for a cut object or text outside an object.
// One pass over the text: a brace counter that skips strings, so the cost is linear in the 4 KiB.
function splitObjects(text: string): string[] | undefined {
  const out: string[] = [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      if (depth === 0) return undefined;
      inStr = true;
    } else if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}") {
      if (depth === 0) return undefined;
      depth--;
      if (depth === 0) out.push(text.slice(start, i + 1));
    } else if (depth === 0 && c !== " " && c !== "\n" && c !== "\t" && c !== "\r") {
      return undefined;
    }
  }
  if (depth !== 0 || inStr) return undefined;
  return out;
}

// The member names of an object's top level, as written, in order. JSON.parse keeps the last of a repeated name, so a
// repeat is only seen here.
function topKeys(obj: string): string[] | undefined {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < obj.length; i++) {
    const c = obj[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < obj.length && obj[j] !== '"') j += obj[j] === "\\" ? 2 : 1;
      if (depth === 1 && expectKey) {
        try {
          keys.push(JSON.parse(obj.slice(i, j + 1)) as string);
        } catch {
          return undefined;
        }
      }
      expectKey = false;
      i = j;
    } else if (c === "{") {
      depth++;
      expectKey = depth === 1;
    } else if (c === "}") {
      depth--;
    } else if (c === "," && depth === 1) {
      expectKey = true;
    }
  }
  return keys;
}

/**
 * The status stream: any number of objects within 4 KiB. A cut object, an exit-code with no child-pid, a repeated child-pid or exit-code, or a number
 * that cannot be what it names is malformed; an object or member bubblewrap adds is ignored, and empty text is ok with
 * no field, as when a clone failed before either object.
 */
export function parseStatusStream(text: string): BwrapStatus {
  if (text.length > MAX_STATUS) return MALFORMED;
  const objects = splitObjects(text);
  if (objects === undefined) return MALFORMED;
  let childPid: number | undefined;
  let exitCode: number | undefined;
  const seen = new Set<string>();
  for (const o of objects) {
    const keys = topKeys(o);
    if (keys === undefined) return MALFORMED;
    for (const k of keys) {
      if (k !== "child-pid" && k !== "exit-code") continue;
      if (seen.has(k)) return MALFORMED;
      seen.add(k);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(o);
    } catch {
      return MALFORMED;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return MALFORMED;
    const m = parsed as Record<string, unknown>;
    if (Object.hasOwn(m, "child-pid")) {
      const v = m["child-pid"];
      // A pid the host could signal: not 0 or 1 (a group, init) and within pid_t's range.
      if (typeof v !== "number" || !Number.isInteger(v) || v < 2 || v > 2147483647)
        return MALFORMED;
      childPid = v;
    }
    if (Object.hasOwn(m, "exit-code")) {
      const v = m["exit-code"];
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 255) return MALFORMED;
      exitCode = v;
    }
  }
  // bubblewrap writes the exit object only after the first, so an exit-code alone is a form it never writes.
  if (exitCode !== undefined && childPid === undefined) return MALFORMED;
  return {
    k: "ok",
    ...(childPid === undefined ? {} : { childPid }),
    ...(exitCode === undefined ? {} : { exitCode }),
  };
}

export type HostUserns = Readonly<{
  apparmorRestrict: 0 | 1 | "absent" | "unreadable";
  maxUserNamespaces: number | "absent" | "unreadable";
  // "ubuntu 24.04" from the os-release ID and VERSION_ID, else "other".
  release: "ubuntu 24.04" | "other";
}>;

/**
 * A first start read from the stream and the host's own sysctls, never from bubblewrap's text: that text is untrusted,
 * so it is carried only on bwrap-setup, and last. A malformed stream is read as one with no child-pid.
 */
export function classifyPresetStart(s: BwrapStatus, h: HostUserns, raw: string): Refusal | "ran" {
  const exitCode = s.k === "ok" ? s.exitCode : undefined;
  if (exitCode !== undefined) return "ran";
  const childPid = s.k === "ok" ? s.childPid : undefined;
  // With no child-pid and a limit of 0, user namespaces are off, so AppArmor is not named as the cause.
  const restricted = h.apparmorRestrict === 1 || h.apparmorRestrict === "unreadable";
  if (childPid === undefined && (h.maxUserNamespaces === 0 || !restricted)) {
    return {
      code: "bwrap-userns",
      values: {
        status: s.k === "malformed" ? "malformed status" : "no child-pid",
        maxUserNamespaces: h.maxUserNamespaces,
      },
    };
  }
  // A setting that cannot be read is taken as a restriction, so the refusal is never weaker than the host's own file.
  if (restricted) {
    return { code: "bwrap-apparmor", values: { sysctl: h.apparmorRestrict, release: h.release } };
  }
  return {
    code: "bwrap-setup",
    values: { status: "no exit-code" },
    ...(raw === "" ? {} : { raw }),
  };
}

/**
 * The init the status named, from one scan of the host's /proc: its parent is the outer, its innermost NSpid is 1, it
 * has a start time for the later kill's re-check, and Node's parent is it. A child-pid that names another process fails
 * here, so it is never signalled.
 */
export function judgeInit(
  entries: Iterable<ProcEntry>,
  outerPid: number,
  childPid: number,
  nodePid: number,
): Refusal | { pid: number; startTime: bigint } {
  let init: ProcEntry | undefined;
  let node: ProcEntry | undefined;
  for (const e of entries) {
    if (e.pid === childPid) init = e;
    if (e.pid === nodePid) node = e;
  }
  const refuse = (check: string): Refusal => ({
    code: "bwrap-init",
    values: { childPid, check },
  });
  if (init === undefined) return refuse("gone");
  if (init.ppid !== outerPid) return refuse("ppid");
  if (init.nspid?.at(-1) !== 1) return refuse("nspid");
  if (init.startTime === undefined) return refuse("start-time");
  if (node?.ppid !== childPid) return refuse("node-ppid");
  return { pid: childPid, startTime: init.startTime };
}
