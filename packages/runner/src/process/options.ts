// The process executor's option rules (ADR 0024 sections 1, 4 and 5). Pure: no `node:` import, so the module loads on
// every runtime.
import type { ExecutorEvent } from "../events.ts";
import { MIN_QUEUED_BYTES } from "../limits.ts";
import type { LogEntry } from "../stubs.ts";
import { MAX_MEMORY, MIN_MEMORY } from "../wasmFrame.ts";
import type { Precompile } from "./shell.ts";
import { MAX_PROCESSES } from "./uid.ts";

export { MAX_PROCESSES };

export const MIB = 1_048_576;
export const MEMORY_LIMIT = { min: 896 * MIB, max: 2688 * MIB, default: 1024 * MIB } as const;
// The stack limit the limit shell sets, soft and hard (limit.sh sets `ulimit -s 8192`, in KiB): a thread stack
// follows it and counts in a canary's data size, so the proof compares it as it compares the data limit.
export const STACK_LIMIT_BYTES = 8 * 1024 * 1024;
export const TASK_LIMIT = { min: 16, max: 1024, default: 32 } as const;
// ADR 0024's pool defaults, read by the executor server's connection floor and by the pool's options below.
export const POOL_DEFAULTS = { maxProcesses: 9, maxQueue: 64 } as const;
// maxProcesses and the uid range's slot bound are one number (#555). It lives in uid.ts, which imports nothing at run time: the uid
// helper loads uid.ts under a read allowlist and must not pull this module's imports in.
const POOL_RANGES = {
  size: { min: 1 },
  maxProcesses: { min: 1, max: MAX_PROCESSES },
  maxQueue: { min: 0, max: 4096 },
} as const;
export const UID_MIN_PROCESSES = 2;
const DEFAULT_SIZE = 2;
const DEFAULT_QUEUED_BYTES = 256 * MIB;
// The code range (512 MiB) and the share of one child's own memory (128 MiB) that the wasm limit does not cover.
export const CHILD_BASE_BYTES = 640 * MIB;
// A runner holds just under four times a verb's wasm memory while it grows (ADR 0015 and ADR 0024 section 5), so the
// clamp leaves a quarter of what is above the base, in whole wasm pages.
export function wasmClamp(memoryLimitBytes: number): number {
  const room = Math.floor((memoryLimitBytes - CHILD_BASE_BYTES) / (4 * MIN_MEMORY)) * MIN_MEMORY;
  return Math.min(MAX_MEMORY, room);
}

export type Wrapper =
  | { k: "bubblewrap" }
  | { k: "uid"; uidBase: number }
  | { k: "operator"; launcher: object } // its content is checked in 6d
  | { k: "none" };
export type Reach = "test" | "floor" | "skip";
export type CheckedProcessOptions = Readonly<{
  wrapper: Wrapper;
  reach: Reach;
  uncontained: boolean;
  trustedLauncher: boolean;
  memoryLimitBytes: number;
  taskLimit?: number; // present exactly when a preset applies
  size: number;
  maxProcesses: number;
  maxQueue: number;
  maxQueuedBytes: number;
  maxRunningPerKey: number;
  maxTicks?: number;
  wasmMaxMemoryBytes: number;
  precompile: Precompile;
  onLog?: (e: LogEntry) => void;
  onEvent?: (e: ExecutorEvent) => unknown;
}>;

type Problem = { option: string; kind: "type" | "range"; message: string };

// The one place that turns the problems found into an error. Every bad option is named, in ORDER (ADR 0024 section 4's
// columns, memoryLimitBytes, then the pool's options), whatever order the keys were written or read in; any type
// error makes the whole a TypeError, else a RangeError.
function assemble(problems: readonly Problem[]): TypeError | RangeError {
  const text = `restact: invalid process options: ${problems.map((p) => `${p.option}: ${p.message}`).join("; ")}.`;
  return problems.some((p) => p.kind === "type") ? new TypeError(text) : new RangeError(text);
}

type Read = { present: false } | { present: true; value: unknown };
const MISSING: Read = { present: false };

// Own properties only, each read once: a polluted Object.prototype must not set an option, an opt-out least of all.
// An option inherited from a prototype, a class accessor included, is not read.
function readOwn(o: object, key: string, problems: Problem[]): Read {
  try {
    if (!Object.hasOwn(o, key)) return MISSING;
    return { present: true, value: (o as Record<string, unknown>)[key] };
  } catch {
    problems.push({ option: key, kind: "type", message: "reading it threw" });
    return { present: true, value: undefined };
  }
}

// Array.isArray throws on a revoked Proxy; such a value is not an array here, and its reads fail inside the guard.
const isArr = (v: unknown): v is unknown[] => {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
};
const kindOf = (v: unknown): string => (v === null ? "null" : isArr(v) ? "array" : typeof v);

function readBoolean(o: object, key: string, problems: Problem[]): boolean {
  const r = readOwn(o, key, problems);
  if (!r.present || r.value === undefined) return false;
  if (typeof r.value === "boolean") return r.value;
  // A truthy string or number must never turn a check off, so only a boolean counts (ADR 0019).
  problems.push({
    option: key,
    kind: "type",
    message: `must be a boolean or undefined, not ${kindOf(r.value)}`,
  });
  return false;
}

type Launcher = "absent" | "bubblewrap" | "uid" | { operator: object } | "invalid";

function readLauncher(o: object, trusted: boolean, problems: Problem[]): Launcher {
  const r = readOwn(o, "launcher", problems);
  if (!r.present || r.value === undefined) {
    if (trusted)
      problems.push({
        option: "trustedLauncher",
        kind: "type",
        message: "needs a launcher that is an { argv } object",
      });
    return "absent";
  }
  const v = r.value;
  if (v === "bubblewrap" || v === "uid") {
    if (trusted)
      problems.push({
        option: "trustedLauncher",
        kind: "type",
        message: `applies to an operator's launcher, not "${v}"`,
      });
    return v;
  }
  if (typeof v === "object" && v !== null && !isArr(v)) {
    if (argvShape(v)) {
      if (!trusted) {
        problems.push({
          option: "launcher",
          kind: "type",
          message: "an operator's { argv } launcher needs trustedLauncher: true",
        });
        return "invalid";
      }
      return { operator: v };
    }
  }
  problems.push({
    option: "launcher",
    kind: "type",
    message: `must be "bubblewrap", "uid" or an object with a non-empty argv array of strings, not ${kindOf(v)}`,
  });
  return "invalid";
}

// The basic shape of an operator's argv: a non-empty array whose every entry is a string. What an argv may contain
// is slice 6d's. Every read, the length and the entries included, is guarded: a hostile object fails closed.
function argvShape(launcher: object): boolean {
  try {
    if (!Object.hasOwn(launcher, "argv")) return false;
    const argv = (launcher as Record<string, unknown>).argv;
    if (!isArr(argv)) return false;
    const n = argv.length;
    if (n === 0) return false;
    for (let i = 0; i < n; i++) {
      if (!Object.hasOwn(argv, i) || typeof argv[i] !== "string") return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readUidBase(o: object, launcher: Launcher, problems: Problem[]): number {
  const r = readOwn(o, "uidBase", problems);
  const given = r.present && r.value !== undefined;
  if (launcher !== "uid") {
    if (given)
      problems.push({ option: "uidBase", kind: "type", message: 'applies only to launcher "uid"' });
    return 0;
  }
  if (!given) {
    problems.push({ option: "uidBase", kind: "type", message: 'is required with launcher "uid"' });
    return 0;
  }
  const v = (r as { value: unknown }).value;
  if (typeof v !== "number") {
    problems.push({
      option: "uidBase",
      kind: "type",
      message: `must be a number, not ${kindOf(v)}`,
    });
    return 0;
  }
  if (!Number.isInteger(v) || v < 1) {
    problems.push({
      option: "uidBase",
      kind: "range",
      message: `must be a whole number from 1, not ${String(v)}`,
    });
    return 0;
  }
  return v;
}

function readWhole(
  o: object,
  key: string,
  min: number,
  max: number,
  show: (n: number) => string,
  problems: Problem[],
  span = `from ${show(min)} to ${show(max)}`,
): number | undefined {
  const r = readOwn(o, key, problems);
  if (!r.present || r.value === undefined) return undefined;
  const v = r.value;
  if (typeof v !== "number") {
    problems.push({ option: key, kind: "type", message: `must be a number, not ${kindOf(v)}` });
    return undefined;
  }
  if (!Number.isInteger(v) || v < min || v > max) {
    problems.push({
      option: key,
      kind: "range",
      message: `must be a whole number ${span}, not ${String(v)}`,
    });
    return undefined;
  }
  return v;
}

const PRECOMPILE_VALUES = ["none", "js", "wasm-run", "compile"] as const;
const DEFAULT_PRECOMPILE: Precompile = "js";

// What each spare compiles before its hello. A string outside the list is a range error, any other type a type error.
function readPrecompile(o: object, problems: Problem[]): Precompile {
  const r = readOwn(o, "precompile", problems);
  if (!r.present || r.value === undefined) return DEFAULT_PRECOMPILE;
  const v = r.value;
  if (typeof v !== "string") {
    problems.push({
      option: "precompile",
      kind: "type",
      message: `must be a string, not ${kindOf(v)}`,
    });
    return DEFAULT_PRECOMPILE;
  }
  if (!(PRECOMPILE_VALUES as readonly string[]).includes(v)) {
    problems.push({
      option: "precompile",
      kind: "range",
      message: `must be one of ${PRECOMPILE_VALUES.map((x) => `"${x}"`).join(", ")}, not ${JSON.stringify(v)}`,
    });
    return DEFAULT_PRECOMPILE;
  }
  return v as Precompile;
}

function readFunction<F>(o: object, key: string, problems: Problem[]): F | undefined {
  const r = readOwn(o, key, problems);
  if (!r.present || r.value === undefined) return undefined;
  if (typeof r.value === "function") return r.value as F;
  problems.push({
    option: key,
    kind: "type",
    message: `must be a function, not ${kindOf(r.value)}`,
  });
  return undefined;
}

export function checkProcessOptions(o: unknown): CheckedProcessOptions {
  if (typeof o !== "object" || o === null || isArr(o)) {
    throw new TypeError(`restact: process options must be an object, not ${kindOf(o)}.`);
  }
  const problems: Problem[] = [];
  // Read order: trustedLauncher, uncontained, launcher (which needs trustedLauncher), uidBase, taskLimit,
  // memoryLimitBytes, maxProcesses, size (which needs maxProcesses), maxQueue, maxQueuedBytes, maxRunningPerKey (which
  // needs size), maxTicks, wasmMaxMemoryBytes (which needs memoryLimitBytes), precompile, onLog, onEvent; the problems are named in ORDER.
  const trusted = readBoolean(o, "trustedLauncher", problems);
  const uncontained = readBoolean(o, "uncontained", problems);
  const launcher = readLauncher(o, trusted, problems);
  const uidBase = readUidBase(o, launcher, problems);

  const bare = launcher === "absent" && uncontained;
  const operator = typeof launcher === "object";
  const preset = !(bare || operator);
  let taskLimit: number | undefined;
  if (preset) {
    taskLimit = readWhole(o, "taskLimit", TASK_LIMIT.min, TASK_LIMIT.max, String, problems);
  } else {
    const r = readOwn(o, "taskLimit", problems);
    if (r.present && r.value !== undefined) {
      problems.push({
        option: "taskLimit",
        kind: "type",
        message: "applies only with a preset, and none runs here",
      });
    }
  }
  const memoryLimitBytes = readWhole(
    o,
    "memoryLimitBytes",
    MEMORY_LIMIT.min,
    MEMORY_LIMIT.max,
    (n) => `${n / MIB} MiB`,
    problems,
  );

  // A bound that is itself bad gives its default to the checks that depend on it. The default can fail a second check,
  // so one mistake can be named twice (size 12 with maxProcesses 0 names both).
  const mp = POOL_RANGES.maxProcesses;
  // Under uid the proof's two growers are up together and each claims a slot, so one slot cannot start (#857).
  const least = launcher === "uid" ? UID_MIN_PROCESSES : mp.min;
  const range = `from ${least} to ${mp.max}`;
  let givenProcesses = readWhole(o, "maxProcesses", mp.min, mp.max, String, problems, range);
  if (givenProcesses !== undefined && givenProcesses < least) {
    problems.push({
      option: "maxProcesses",
      kind: "range",
      message: `must be a whole number ${range} with the uid preset, not ${givenProcesses}: the startup proof runs two processes at once, each under its own uid`,
    });
    givenProcesses = undefined;
  }
  const maxProcesses = givenProcesses ?? POOL_DEFAULTS.maxProcesses;
  const size =
    readWhole(
      o,
      "size",
      POOL_RANGES.size.min,
      maxProcesses,
      String,
      problems,
      `from ${POOL_RANGES.size.min} to maxProcesses (${maxProcesses})`,
    ) ?? Math.min(DEFAULT_SIZE, maxProcesses);
  const mq = POOL_RANGES.maxQueue;
  const maxQueue =
    readWhole(o, "maxQueue", mq.min, mq.max, String, problems) ?? POOL_DEFAULTS.maxQueue;
  const maxQueuedBytes =
    readWhole(o, "maxQueuedBytes", MIN_QUEUED_BYTES, Number.MAX_SAFE_INTEGER, String, problems) ??
    DEFAULT_QUEUED_BYTES;
  const maxRunningPerKey =
    readWhole(o, "maxRunningPerKey", 1, size, String, problems, `from 1 to size (${size})`) ??
    Math.max(1, size - 1);
  const maxTicks = readWhole(o, "maxTicks", 1, Number.MAX_SAFE_INTEGER, String, problems);
  const limit = memoryLimitBytes ?? MEMORY_LIMIT.default;
  const clamp = wasmClamp(limit);
  let wasmMaxMemoryBytes = readWhole(
    o,
    "wasmMaxMemoryBytes",
    MIN_MEMORY,
    MAX_MEMORY,
    String,
    problems,
  );
  if (wasmMaxMemoryBytes !== undefined && wasmMaxMemoryBytes > clamp) {
    const shown = limit % MIB === 0 ? `${limit / MIB} MiB` : `${limit} bytes`;
    const need = Math.ceil((CHILD_BASE_BYTES + 4 * wasmMaxMemoryBytes) / MIB);
    problems.push({
      option: "wasmMaxMemoryBytes",
      kind: "range",
      message: `${wasmMaxMemoryBytes} needs a memoryLimitBytes of at least ${need} MiB (640 MiB plus four times it); at ${shown} it can be at most ${clamp}`,
    });
    wasmMaxMemoryBytes = undefined;
  }
  const precompile = readPrecompile(o, problems);
  const onLog = readFunction<(e: LogEntry) => void>(o, "onLog", problems);
  const onEvent = readFunction<(e: ExecutorEvent) => unknown>(o, "onEvent", problems);

  if (problems.length > 0) throw assemble(sortByOption(problems));

  const wrapper: Wrapper = operator
    ? { k: "operator", launcher: (launcher as { operator: object }).operator }
    : bare
      ? { k: "none" }
      : launcher === "uid"
        ? { k: "uid", uidBase }
        : { k: "bubblewrap" };
  const reach: Reach = uncontained ? (operator ? "floor" : "skip") : "test";
  return Object.freeze({
    wrapper: Object.freeze(wrapper),
    reach,
    uncontained,
    trustedLauncher: trusted,
    memoryLimitBytes: limit,
    ...(preset ? { taskLimit: taskLimit ?? TASK_LIMIT.default } : {}),
    size,
    maxProcesses,
    maxQueue,
    maxQueuedBytes,
    maxRunningPerKey,
    ...(maxTicks === undefined ? {} : { maxTicks }),
    wasmMaxMemoryBytes: wasmMaxMemoryBytes ?? clamp,
    precompile,
    ...(onLog === undefined ? {} : { onLog }),
    ...(onEvent === undefined ? {} : { onEvent }),
  });
}

const ORDER = [
  "launcher",
  "trustedLauncher",
  "uncontained",
  "taskLimit",
  "uidBase",
  "memoryLimitBytes",
  "size",
  "maxProcesses",
  "maxQueue",
  "maxQueuedBytes",
  "maxRunningPerKey",
  "maxTicks",
  "wasmMaxMemoryBytes",
  "precompile",
  "onLog",
  "onEvent",
];
function sortByOption(problems: readonly Problem[]): Problem[] {
  return [...problems].sort((a, b) => ORDER.indexOf(a.option) - ORDER.indexOf(b.option));
}
