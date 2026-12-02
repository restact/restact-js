// The process executor's option rules (ADR 0024 sections 1, 4 and 5). Pure: no `node:` import, so the module loads on
// every runtime. Slice 7's options (size, maxProcesses, ...) are not read here.

export const MIB = 1_048_576;
export const MEMORY_LIMIT = { min: 384 * MIB, max: 2176 * MIB, default: 512 * MIB } as const;
export const TASK_LIMIT = { min: 16, max: 1024, default: 32 } as const;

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
}>;

type Problem = { option: string; kind: "type" | "range"; message: string };

// The one place that turns the problems found into an error. Every bad option is named, in the order the options
// were checked; any type error makes the whole a TypeError, else a RangeError.
function assemble(problems: readonly Problem[]): TypeError | RangeError {
  const text = `restact: invalid process options: ${problems.map((p) => `${p.option}: ${p.message}`).join("; ")}.`;
  return problems.some((p) => p.kind === "type") ? new TypeError(text) : new RangeError(text);
}

type Read = { present: false } | { present: true; value: unknown };
const MISSING: Read = { present: false };

// Own properties only, each read once: a polluted Object.prototype must not set an option, an opt-out least of all.
function readOwn(o: object, key: string, problems: Problem[]): Read {
  try {
    if (!Object.hasOwn(o, key)) return MISSING;
    return { present: true, value: (o as Record<string, unknown>)[key] };
  } catch {
    problems.push({ option: key, kind: "type", message: "reading it threw" });
    return { present: true, value: undefined };
  }
}

const kindOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;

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
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    let argv: unknown;
    try {
      argv = Object.hasOwn(v, "argv") ? (v as Record<string, unknown>).argv : undefined;
    } catch {
      argv = undefined;
    }
    if (Array.isArray(argv) && argv.length > 0) {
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
    message: `must be "bubblewrap", "uid" or an object with a non-empty argv array, not ${kindOf(v)}`,
  });
  return "invalid";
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
      message: `must be a whole number from ${show(min)} to ${show(max)}, not ${String(v)}`,
    });
    return undefined;
  }
  return v;
}

export function checkProcessOptions(o: unknown): CheckedProcessOptions {
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    throw new TypeError(`restact: process options must be an object, not ${kindOf(o)}.`);
  }
  const problems: Problem[] = [];
  // The order here is the order problems are named in: section 4's columns, then memoryLimitBytes.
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
    memoryLimitBytes: memoryLimitBytes ?? MEMORY_LIMIT.default,
    ...(preset ? { taskLimit: taskLimit ?? TASK_LIMIT.default } : {}),
  });
}

const ORDER = [
  "launcher",
  "uidBase",
  "trustedLauncher",
  "uncontained",
  "taskLimit",
  "memoryLimitBytes",
];
function sortByOption(problems: readonly Problem[]): Problem[] {
  return [...problems].sort((a, b) => ORDER.indexOf(a.option) - ORDER.indexOf(b.option));
}
