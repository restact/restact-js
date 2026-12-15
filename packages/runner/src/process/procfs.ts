// Parsers for the text the process executor reads from /proc and cgroupfs (ADR 0024 sections 4 to 7).
// Pure: no node: import. The host reads the files; a wrong mount can put any bytes there, so every parser returns
// undefined for text that is not exactly what the kernel writes for the fields it reads, and never throws.
// Numbers are decimal only: no sign, no plus, no hex, no space, no leading zero, at most 15 digits for a number and
// 20 digits within 2^64 - 1 for a bigint. Text is refused whole when it lacks a final newline or holds a NUL. A line is
// not capped here: the reader bounds the whole text, every loop below is linear in it, and a field a parser reads keeps
// its strict grammar (so a CR in a number fails). No object is keyed by a name from the text.

const MAX_SAFE_DIGITS = 15;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_ID = 4294967295;
const MAX_EXTENTS = 340;

export type Status = {
  pid: number;
  ppid: number;
  threads: number;
  uid: readonly [number, number, number, number];
  gid: readonly [number, number, number, number];
  capInh: bigint;
  capPrm: bigint;
  capEff: bigint;
  capBnd: bigint;
  capAmb: bigint;
  noNewPrivs: 0 | 1;
  nspid: readonly number[];
  groups: readonly number[];
};
export type Stat = {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  pgrp: number;
  startTime: bigint;
};
export type ProcLimit = { soft: bigint | "unlimited"; hard: bigint | "unlimited" };
export type ProcLimits = {
  cpu: ProcLimit;
  data: ProcLimit;
  processes: ProcLimit;
  core: ProcLimit;
  stack: ProcLimit;
  fileSize: ProcLimit;
};
export type CgroupMembership = {
  v2?: string;
  v1: readonly { id: number; controllers: string; path: string }[];
};
export type Mount = {
  id: number;
  parent: number;
  device: string;
  root: string;
  point: string;
  options: readonly string[];
  fsType: string;
  source: string;
};
// A mount with its superblock options (the line's last field): hidepid is one of these, not a per-mount option.
export type SuperMount = Mount & { superOptions: readonly string[] };
export type IdRange = { inside: number; outside: number; count: number };

// ---- helpers ------------------------------------------------------------------------------------------------------

const isDigits = (s: string): boolean => {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
};

/** A decimal with no sign, no leading zero and at most 15 digits, so the number is exact. */
const dec = (s: string): number | undefined => {
  if (s.length > MAX_SAFE_DIGITS || !isDigits(s)) return undefined;
  if (s.length > 1 && s.charCodeAt(0) === 48) return undefined;
  return Number(s);
};

const decMin = (s: string, min: number): number | undefined => {
  const n = dec(s);
  return n !== undefined && n >= min ? n : undefined;
};

const decId = (s: string): number | undefined => {
  const n = dec(s);
  return n !== undefined && n <= MAX_ID ? n : undefined;
};

/** A decimal of at most 20 digits within 2^64 - 1. */
const big = (s: string): bigint | undefined => {
  if (s.length > 20 || !isDigits(s)) return undefined;
  if (s.length > 1 && s.charCodeAt(0) === 48) return undefined;
  const n = BigInt(s);
  return n <= MAX_U64 ? n : undefined;
};

/** A whole kernel text without its final newline, or undefined when the text is not one. */
const bodyOf = (text: string): string | undefined => {
  if (text.length === 0 || text.charCodeAt(text.length - 1) !== 10) return undefined;
  if (text.includes("\0")) return undefined;
  return text.slice(0, -1);
};

/** The lines of a whole kernel text, or undefined when the text is not one. */
const linesOf = (text: string): string[] | undefined => bodyOf(text)?.split("\n");

const words = (line: string): string[] => line.split(" ").filter((w) => w.length > 0);

/** The one line of a single-value file. */
const oneLine = (text: string): string | undefined => {
  const l = linesOf(text);
  return l?.length === 1 ? l[0] : undefined;
};

const hex16 = (s: string): bigint | undefined => {
  if (s.length !== 16) return undefined;
  for (let i = 0; i < 16; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return undefined;
  }
  return BigInt(`0x${s}`);
};

const quad = (v: string): [number, number, number, number] | undefined => {
  const p = v.split("\t");
  if (p.length !== 4) return undefined;
  const a = decId(p[0] ?? "");
  const b = decId(p[1] ?? "");
  const c = decId(p[2] ?? "");
  const d = decId(p[3] ?? "");
  return a === undefined || b === undefined || c === undefined || d === undefined
    ? undefined
    : [a, b, c, d];
};

// ---- status -------------------------------------------------------------------------------------------------------

export function parseStatus(text: string): Status | undefined {
  const ls = linesOf(text);
  if (!ls) return undefined;
  const seen = new Set<string>();
  let pid: number | undefined;
  let ppid: number | undefined;
  let threads: number | undefined;
  let uid: [number, number, number, number] | undefined;
  let gid: [number, number, number, number] | undefined;
  let capInh: bigint | undefined;
  let capPrm: bigint | undefined;
  let capEff: bigint | undefined;
  let capBnd: bigint | undefined;
  let capAmb: bigint | undefined;
  let groups: number[] | undefined;
  let noNewPrivs: 0 | 1 | undefined;
  let nspid: number[] | undefined;
  for (const line of ls) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon);
    switch (key) {
      case "Pid":
      case "PPid":
      case "Uid":
      case "Gid":
      case "Threads":
      case "CapInh":
      case "CapPrm":
      case "CapEff":
      case "CapBnd":
      case "CapAmb":
      case "Groups":
      case "NSpid":
      case "NoNewPrivs":
        break;
      default:
        continue;
    }
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (line.charCodeAt(colon + 1) !== 9) return undefined;
    const v = line.slice(colon + 2);
    switch (key) {
      case "Pid":
        pid = decMin(v, 1);
        if (pid === undefined) return undefined;
        break;
      case "PPid":
        ppid = dec(v);
        if (ppid === undefined) return undefined;
        break;
      case "Threads":
        threads = decMin(v, 1);
        if (threads === undefined) return undefined;
        break;
      case "Uid":
        uid = quad(v);
        if (!uid) return undefined;
        break;
      case "Gid":
        gid = quad(v);
        if (!gid) return undefined;
        break;
      case "CapInh":
        capInh = hex16(v);
        if (capInh === undefined) return undefined;
        break;
      case "CapBnd":
        capBnd = hex16(v);
        if (capBnd === undefined) return undefined;
        break;
      case "CapAmb":
        capAmb = hex16(v);
        if (capAmb === undefined) return undefined;
        break;
      case "Groups": {
        // The kernel writes each id followed by one space, and an empty list as one space or nothing.
        if (v.length > 0 && v.charCodeAt(v.length - 1) !== 32) return undefined;
        const list: number[] = [];
        if (v.length > 1) {
          for (const e of v.slice(0, -1).split(" ")) {
            const n = decId(e);
            if (n === undefined) return undefined;
            list.push(n);
          }
        }
        groups = list;
        break;
      }
      case "CapPrm":
        capPrm = hex16(v);
        if (capPrm === undefined) return undefined;
        break;
      case "CapEff":
        capEff = hex16(v);
        if (capEff === undefined) return undefined;
        break;
      case "NoNewPrivs":
        if (v === "0") noNewPrivs = 0;
        else if (v === "1") noNewPrivs = 1;
        else return undefined;
        break;
      default: {
        const list: number[] = [];
        for (const e of v.split("\t")) {
          const n = decMin(e, 1);
          if (n === undefined) return undefined;
          list.push(n);
        }
        nspid = list;
      }
    }
  }
  if (
    pid === undefined ||
    ppid === undefined ||
    threads === undefined ||
    !uid ||
    !gid ||
    capInh === undefined ||
    capPrm === undefined ||
    capEff === undefined ||
    capBnd === undefined ||
    capAmb === undefined ||
    noNewPrivs === undefined ||
    !nspid ||
    !groups
  )
    return undefined;
  return {
    pid,
    ppid,
    threads,
    uid,
    gid,
    capInh,
    capPrm,
    capEff,
    capBnd,
    capAmb,
    noNewPrivs,
    nspid,
    groups,
  };
}

// ---- stat ---------------------------------------------------------------------------------------------------------

/** The comm runs from the first "(" to the last ")" of the whole text: a process can put a newline in its own comm. */
export function parseStat(text: string): Stat | undefined {
  const line = bodyOf(text);
  if (line === undefined) return undefined;
  const open = line.indexOf("(");
  const close = line.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  if (line.charCodeAt(open - 1) !== 32 || line.charCodeAt(close + 1) !== 32) return undefined;
  const pid = decMin(line.slice(0, open - 1), 1);
  if (pid === undefined) return undefined;
  const rest = line.slice(close + 2);
  // The fields after the comm are on one line.
  if (rest.includes("\n")) return undefined;
  const f = rest.split(" ");
  // Start time (field 22 of proc(5)) is f[19] and is reached by 20 fields; the parser requires 22, as the tests pin.
  if (f.length < 22 || f.some((x) => x.length === 0)) return undefined;
  const state = f[0] ?? "";
  if (!/^[A-Za-z]$/.test(state)) return undefined;
  const ppid = dec(f[1] ?? "");
  const pgrp = dec(f[2] ?? "");
  const startTime = big(f[19] ?? "");
  if (ppid === undefined || pgrp === undefined || startTime === undefined) return undefined;
  return { pid, comm: line.slice(open + 1, close), state, ppid, pgrp, startTime };
}

// ---- cmdline ------------------------------------------------------------------------------------------------------

export function parseCmdline(bytes: Uint8Array): readonly string[] | undefined {
  if (bytes.length === 0) return [];
  const dec8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const out: string[] = [];
  let start = 0;
  try {
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0) {
        out.push(dec8.decode(bytes.subarray(start, i)));
        start = i + 1;
      }
    }
    if (start < bytes.length) out.push(dec8.decode(bytes.subarray(start)));
  } catch {
    return undefined;
  }
  return out;
}

// ---- limits -------------------------------------------------------------------------------------------------------

const limitValue = (s: string): bigint | "unlimited" | undefined =>
  s === "unlimited" ? "unlimited" : big(s);

export function parseLimits(text: string): ProcLimits | undefined {
  const ls = linesOf(text);
  if (!ls) return undefined;
  const out: Partial<ProcLimits> = {};
  for (const line of ls) {
    let slot: keyof ProcLimits;
    let unit: string;
    let name: string;
    if (line.startsWith("Max cpu time ")) [slot, unit, name] = ["cpu", "seconds", "Max cpu time"];
    else if (line.startsWith("Max file size "))
      [slot, unit, name] = ["fileSize", "bytes", "Max file size"];
    else if (line.startsWith("Max data size "))
      [slot, unit, name] = ["data", "bytes", "Max data size"];
    else if (line.startsWith("Max core file size "))
      [slot, unit, name] = ["core", "bytes", "Max core file size"];
    else if (line.startsWith("Max stack size "))
      [slot, unit, name] = ["stack", "bytes", "Max stack size"];
    else if (line.startsWith("Max processes "))
      [slot, unit, name] = ["processes", "processes", "Max processes"];
    else continue;
    if (out[slot]) return undefined;
    const w = words(line.slice(name.length));
    if (w.length !== 3 || w[2] !== unit) return undefined;
    const soft = limitValue(w[0] ?? "");
    const hard = limitValue(w[1] ?? "");
    if (soft === undefined || hard === undefined) return undefined;
    out[slot] = { soft, hard };
  }
  const { cpu, data, processes, core, stack, fileSize } = out;
  return cpu && data && processes && core && stack && fileSize
    ? { cpu, data, processes, core, stack, fileSize }
    : undefined;
}

// ---- meminfo ------------------------------------------------------------------------------------------------------

export function parseMeminfo(text: string): { memAvailable: number } | undefined {
  const ls = linesOf(text);
  if (!ls) return undefined;
  let kb: number | undefined;
  let found = false;
  for (const line of ls) {
    if (!line.startsWith("MemAvailable:")) continue;
    if (found) return undefined;
    found = true;
    const rest = line.slice(13);
    if (!rest.startsWith(" ")) return undefined;
    const w = words(rest);
    if (w.length !== 2 || w[1] !== "kB") return undefined;
    kb = dec(w[0] ?? "");
  }
  if (kb === undefined) return undefined;
  const bytes = kb * 1024;
  return Number.isSafeInteger(bytes) ? { memAvailable: bytes } : undefined;
}

// ---- cgroup membership --------------------------------------------------------------------------------------------

export function parseCgroup(text: string): CgroupMembership | undefined {
  const ls = linesOf(text);
  if (!ls) return undefined;
  const v1: { id: number; controllers: string; path: string }[] = [];
  let v2: string | undefined;
  for (const line of ls) {
    const a = line.indexOf(":");
    const b = a < 0 ? -1 : line.indexOf(":", a + 1);
    if (a < 0 || b < 0) return undefined;
    const id = dec(line.slice(0, a));
    const controllers = line.slice(a + 1, b);
    const path = line.slice(b + 1);
    if (id === undefined || !path.startsWith("/")) return undefined;
    if (id === 0) {
      if (controllers !== "" || v2 !== undefined) return undefined;
      v2 = path;
    } else {
      // A v1 row with no controllers carries nothing the pool reads.
      if (controllers !== "") v1.push({ id, controllers, path });
    }
  }
  return v2 === undefined ? { v1 } : { v1, v2 };
}

// ---- mountinfo ----------------------------------------------------------------------------------------------------

/** Decodes the kernel's \ooo escapes once: "\134040" is a backslash and "040". */
const unescapeMount = (s: string): string | undefined => {
  if (!s.includes("\\")) return s;
  const raw = new TextEncoder().encode(s);
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] ?? 0;
    if (c !== 92) {
      bytes.push(c);
      continue;
    }
    const d0 = (raw[i + 1] ?? 0) - 48;
    const d1 = (raw[i + 2] ?? 0) - 48;
    const d2 = (raw[i + 3] ?? 0) - 48;
    if (d0 < 0 || d0 > 3 || d1 < 0 || d1 > 7 || d2 < 0 || d2 > 7) return undefined;
    bytes.push(d0 * 64 + d1 * 8 + d2);
    i += 3;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Uint8Array.from(bytes),
    );
  } catch {
    return undefined;
  }
};

const mountLine = (line: string): SuperMount | undefined => {
  const t = line.split(" ");
  // Only the source may be empty (`mount -t tmpfs "" dir`); that is checked once the separator is found.
  // The optional fields run from the seventh field up to a lone "-".
  let sep = -1;
  for (let i = 6; i < t.length; i++) {
    if (t[i] === "-") {
      sep = i;
      break;
    }
  }
  if (sep < 0 || t.length !== sep + 4) return undefined;
  for (let i = 0; i < t.length; i++) if (t[i] === "" && i !== sep + 2) return undefined;
  const id = dec(t[0] ?? "");
  const parent = dec(t[1] ?? "");
  const dev = (t[2] ?? "").split(":");
  if (id === undefined || parent === undefined) return undefined;
  if (dev.length !== 2 || dec(dev[0] ?? "") === undefined || dec(dev[1] ?? "") === undefined)
    return undefined;
  const root = unescapeMount(t[3] ?? "");
  const point = unescapeMount(t[4] ?? "");
  const fsType = unescapeMount(t[sep + 1] ?? "");
  const source = unescapeMount(t[sep + 2] ?? "");
  if (root === undefined || point === undefined || fsType === undefined || source === undefined)
    return undefined;
  // The root of an nsfs bind mount is "net:[4026531833]", not a path.
  if (!point.startsWith("/")) return undefined;
  const options: string[] = [];
  for (const o of (t[5] ?? "").split(",")) {
    const d = o.length === 0 ? undefined : unescapeMount(o);
    if (d === undefined) return undefined;
    options.push(d);
  }
  const superOptions = (t[sep + 3] ?? "").split(",");
  return { id, parent, device: t[2] ?? "", root, point, options, fsType, source, superOptions };
};

export function parseMountinfoSuper(text: string): readonly SuperMount[] | undefined {
  const ls = linesOf(text);
  if (!ls) return undefined;
  const out: SuperMount[] = [];
  for (const line of ls) {
    const m = mountLine(line);
    if (!m) return undefined;
    out.push(m);
  }
  return out;
}

export function parseMountinfo(text: string): readonly Mount[] | undefined {
  // The same line parser, with the superblock options left out of the result.
  return parseMountinfoSuper(text)?.map(({ superOptions: _s, ...m }) => m);
}

// ---- id maps ------------------------------------------------------------------------------------------------------

export function parseIdMap(text: string): readonly IdRange[] | undefined {
  const ls = linesOf(text);
  if (!ls || ls.length > MAX_EXTENTS) return undefined;
  const out: IdRange[] = [];
  for (const line of ls) {
    const w = words(line);
    if (w.length !== 3) return undefined;
    const inside = decId(w[0] ?? "");
    const outside = decId(w[1] ?? "");
    const count = decId(w[2] ?? "");
    if (inside === undefined || outside === undefined || count === undefined || count < 1)
      return undefined;
    // The last id of an extent stays below 2^32 - 1, the kernel's "no id" value.
    if (inside + count > MAX_ID || outside + count > MAX_ID) return undefined;
    for (const p of out) {
      if (inside < p.inside + p.count && p.inside < inside + count) return undefined;
      if (outside < p.outside + p.count && p.outside < outside + count) return undefined;
    }
    out.push({ inside, outside, count });
  }
  return out;
}

export function toParent(id: number, map: readonly IdRange[]): number | undefined {
  if (!Number.isSafeInteger(id) || id < 0) return undefined;
  for (const r of map) {
    if (id >= r.inside && id < r.inside + r.count) return r.outside + (id - r.inside);
  }
  return undefined;
}

// ---- cgroup files -------------------------------------------------------------------------------------------------

export function parseCgroupLimit(text: string): number | "max" | undefined {
  const l = oneLine(text);
  if (l === undefined) return undefined;
  return l === "max" ? "max" : dec(l);
}

export function parseCgroupCount(text: string): number | undefined {
  const l = oneLine(text);
  return l === undefined ? undefined : dec(l);
}

export function parseMemoryStat(text: string): { inactiveFile: number } | undefined {
  const ls = linesOf(text);
  if (!ls) return undefined;
  let inactiveFile: number | undefined;
  let found = false;
  for (const line of ls) {
    if (line !== "inactive_file" && !line.startsWith("inactive_file ")) continue;
    if (found) return undefined;
    found = true;
    const n = line.length > 14 ? dec(line.slice(14)) : undefined;
    if (n === undefined) return undefined;
    inactiveFile = n;
  }
  return inactiveFile === undefined ? undefined : { inactiveFile };
}

export function parseFlag(text: string): 0 | 1 | undefined {
  const l = oneLine(text);
  return l === "0" ? 0 : l === "1" ? 1 : undefined;
}

/** The text of the link /proc/self/ns/pid: "pid:[4026531836]", with no newline. */
export function parsePidNamespace(text: string): string | undefined {
  if (!text.startsWith("pid:[") || !text.endsWith("]")) return undefined;
  return dec(text.slice(5, -1)) === undefined ? undefined : text;
}
