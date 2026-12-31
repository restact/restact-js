// The executor server's options (ADR 0042 section 10). Read as process/options.ts reads them: own data properties
// only, each once, so a getter, a prototype or a Proxy trap cannot change an answer between the check and the use.
// The unsafe shape, loopback, refuses unless the operator names the opt-out. The connection limits are a second step:
// their floor is the started pool's, so checkServerOptions never reads maxProcesses or maxQueue from the pool option.
import type { ExecutorEvent } from "../../events.ts";
import type { ProcessPoolOptions } from "../../process/options.ts";

export const SERVER_LIMITS = {
  slack: 64,
  maxConnections: 4_096,
  defaultBufferedBytes: 268_435_456,
  minBufferedBytes: 16_777_216,
} as const;

export type ServerOptions = {
  socketPath?: string;
  loopback?: { host: "127.0.0.1" | "::1"; port: number };
  trustedLocalUsers?: boolean;
  /**
   * The process pool's options, without onLog and onEvent: log lines go to the front, and the server's onEvent receives
   * the pool's events. See https://github.com/restact/restact-js/blob/main/docs/process-executor.md.
   */
  pool?: Omit<ProcessPoolOptions, "onLog" | "onEvent">;
  maxConnections?: number;
  maxBufferedBytes?: number;
  onEvent?: (e: ExecutorEvent) => unknown;
};
export type Listen =
  | { k: "unix"; path: string }
  | { k: "loopback"; host: "127.0.0.1" | "::1"; port: number };
export type CheckedServerOptions = Readonly<{
  listen: Listen;
  trustedLocalUsers: boolean;
  pool: object;
  maxConnections?: number;
  maxBufferedBytes: number;
  onEvent?: (e: ExecutorEvent) => unknown;
}>;

type Problem = { option: string; kind: "type" | "range"; message: string };
const ABSENT = Symbol("absent");
const SUN_PATH_MAX = 107;
const ORDER = [
  "socketPath",
  "loopback",
  "trustedLocalUsers",
  "pool",
  "maxConnections",
  "maxBufferedBytes",
  "onEvent",
];

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null;
const invalid = (text: string): string => "restact: invalid executor server options: " + text + ".";

export function checkServerOptions(o: unknown): CheckedServerOptions {
  if (!isObject(o)) {
    throw new TypeError(invalid("the options must be an object"));
  }
  const problems: Problem[] = [];
  const bad = (option: string, kind: Problem["kind"], message: string): void => {
    problems.push({ option, kind, message });
  };
  // A read that throws is a problem of the named option, reported once.
  const readFrom = (src: object, key: string, name: string): unknown => {
    try {
      if (!Object.hasOwn(src, key)) return ABSENT;
      const v = (src as Record<string, unknown>)[key];
      return v === undefined ? ABSENT : v;
    } catch {
      bad(name, "type", "reading it threw");
      return ABSENT;
    }
  };
  const read = (key: string): unknown => readFrom(o, key, key);

  const socketPath = read("socketPath");
  const loopback = read("loopback");
  const trustedRaw = read("trustedLocalUsers");
  const poolRaw = read("pool");
  const connRaw = read("maxConnections");
  const bufRaw = read("maxBufferedBytes");
  const evRaw = read("onEvent");

  let listen: Listen | undefined;
  if ((socketPath === ABSENT) === (loopback === ABSENT)) {
    bad("socketPath", "type", "set exactly one of socketPath and loopback");
  }
  if (socketPath !== ABSENT) {
    if (typeof socketPath !== "string") {
      bad("socketPath", "type", "must be a string");
    } else if (!socketPath.startsWith("/")) {
      bad("socketPath", "type", "must be an absolute path; an abstract name has no permissions");
    } else {
      const n = Buffer.byteLength(socketPath);
      if (n > SUN_PATH_MAX) {
        bad("socketPath", "range", "must be at most " + SUN_PATH_MAX + " bytes (it is " + n + ")");
      } else listen = { k: "unix", path: socketPath };
    }
  }

  let trusted = false;
  if (trustedRaw !== ABSENT) {
    // A truthy string must never turn a check off, so only a boolean counts.
    if (typeof trustedRaw === "boolean") trusted = trustedRaw;
    else bad("trustedLocalUsers", "type", "must be a boolean");
  }
  if (loopback !== ABSENT) {
    if (!isObject(loopback)) {
      bad("loopback", "type", "must be an object with host and port");
    } else {
      const host = readFrom(loopback, "host", "loopback");
      const port = readFrom(loopback, "port", "loopback");
      let hostOk = false;
      if (host === "127.0.0.1" || host === "::1") hostOk = true;
      else if (host !== ABSENT || !problems.some((p) => p.option === "loopback")) {
        bad("loopback", "type", 'host must be "127.0.0.1" or "::1"');
      }
      let portOk = false;
      if (typeof port !== "number") {
        if (port !== ABSENT || !problems.some((p) => p.option === "loopback")) {
          bad("loopback", "type", "port must be a number");
        }
      } else if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        bad("loopback", "range", "port must be an integer from 0 to 65535");
      } else portOk = true;
      if (hostOk && portOk) {
        listen = { k: "loopback", host: host as "127.0.0.1" | "::1", port: port as number };
      }
    }
    if (trustedRaw === true) {
      /* the statement is made */
    } else if (typeof trustedRaw === "boolean" || trustedRaw === ABSENT) {
      bad("loopback", "type", "needs trustedLocalUsers: true; loopback is for development only");
    }
  } else if (trusted) {
    bad("trustedLocalUsers", "type", "true is for loopback only");
  }

  let pool: object = {};
  if (poolRaw !== ABSENT) {
    if (!isObject(poolRaw)) {
      bad("pool", "type", "must be an object");
    } else {
      pool = poolRaw;
      if (readFrom(poolRaw, "onLog", "pool") !== ABSENT) {
        bad("pool.onLog", "type", "log lines go to the front, so the server takes none");
      }
      if (readFrom(poolRaw, "onEvent", "pool") !== ABSENT) {
        bad("pool.onEvent", "type", "set the server's onEvent, which receives the pool's events");
      }
    }
  }

  let maxConnections: number | undefined;
  if (connRaw !== ABSENT) {
    const { maxConnections: cap } = SERVER_LIMITS;
    if (typeof connRaw !== "number") bad("maxConnections", "type", "must be a number");
    else if (!Number.isInteger(connRaw)) bad("maxConnections", "range", "must be an integer");
    else if (connRaw > cap) bad("maxConnections", "range", "must be at most " + cap);
    else maxConnections = connRaw;
  }

  let maxBufferedBytes: number = SERVER_LIMITS.defaultBufferedBytes;
  if (bufRaw !== ABSENT) {
    if (typeof bufRaw !== "number") bad("maxBufferedBytes", "type", "must be a number");
    else if (
      !Number.isInteger(bufRaw) ||
      bufRaw < SERVER_LIMITS.minBufferedBytes ||
      bufRaw > Number.MAX_SAFE_INTEGER
    ) {
      bad(
        "maxBufferedBytes",
        "range",
        "must be a whole number from " +
          SERVER_LIMITS.minBufferedBytes +
          " to " +
          Number.MAX_SAFE_INTEGER +
          ", not " +
          String(bufRaw),
      );
    } else maxBufferedBytes = bufRaw;
  }

  let onEvent: ((e: ExecutorEvent) => unknown) | undefined;
  if (evRaw !== ABSENT) {
    if (typeof evRaw === "function") onEvent = evRaw as (e: ExecutorEvent) => unknown;
    else bad("onEvent", "type", "must be a function");
  }

  if (problems.length > 0 || listen === undefined) {
    const rank = (p: Problem): number => ORDER.indexOf(p.option.split(".")[0] ?? "");
    const sorted = [...problems].sort((a, b) => rank(a) - rank(b));
    const text = invalid(sorted.map((p) => p.option + ": " + p.message).join("; "));
    throw sorted.some((p) => p.kind === "type") ? new TypeError(text) : new RangeError(text);
  }
  return Object.freeze({
    listen,
    trustedLocalUsers: trusted,
    pool,
    ...(maxConnections === undefined ? {} : { maxConnections }),
    maxBufferedBytes,
    ...(onEvent === undefined ? {} : { onEvent }),
  });
}

// The connection floor is what the pool can hold at once, running and queued. It comes from the started pool, so no
// second read of the caller's pool options can give a different floor.
export function connectionLimits(
  given: number | undefined,
  pool: { readonly maxProcesses: number; readonly maxQueue: number },
): Readonly<{ maxConnections: number; acceptCap: number }> {
  const { maxProcesses, maxQueue } = pool;
  const floor = maxProcesses + maxQueue;
  const { maxConnections: cap, slack } = SERVER_LIMITS;
  const refuse = (problem: string): never => {
    throw new RangeError(invalid("maxConnections: " + problem));
  };
  if (floor > cap) refuse("maxProcesses + maxQueue (" + floor + ") passes " + cap);
  const maxConnections = given ?? floor + slack;
  if (given === undefined && maxConnections > cap) {
    refuse(
      "its default maxProcesses + maxQueue + " +
        slack +
        " (" +
        maxConnections +
        ") passes " +
        cap +
        ": set maxConnections, maxProcesses or maxQueue",
    );
  }
  if (maxConnections < floor) {
    refuse(
      "must be at least maxProcesses + maxQueue (" +
        maxProcesses +
        " + " +
        maxQueue +
        " = " +
        floor +
        ")",
    );
  }
  return Object.freeze({ maxConnections, acceptCap: 2 * maxConnections });
}
