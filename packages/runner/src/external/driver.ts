// createExternalDriver (ADR 0042 sections 3, 6 and 10): the front's handshake with the executor server and the calls it
// makes afterwards. The hello is hostile input: every field is checked against what this front is, no server string is
// kept unescaped, and the pinned facts are compared again on every call. No node: or cloudflare: import.
import * as gen from "../../gen/integrity.js";
import { runnerVersion as ownRunnerVersion } from "../../gen/version.js";
import { aborted, checkCallOptions, failed, frameFailure, isU8 } from "../call.ts";
import { createEmitter } from "../events.ts";
import { heapCapToSend } from "../frame.ts";
import { MAX_OUTPUT_BYTES } from "../process/frames.ts";
import { MEMORY_LIMIT } from "../process/options.ts";
import type { Outcome } from "../runner.ts";
import { isAborted, notSignal } from "../signal.ts";
import type { LogEntry } from "../stubs.ts";
import { checkRun, checkValidate, MAX_MEMORY, MIN_MEMORY } from "../wasmFrame.ts";
import { integrityDigestOf } from "../workerd/digest.ts";
import { ANON, isId, parseTree, readOptions, type Tree, tenantNamer } from "../workerd/slots.ts";
import { createConnectBackoff } from "./backoff.ts";
import {
  type CallSpec,
  type ConnectBackoff,
  type HelloRead,
  openAndReadHello,
  runCall,
} from "./call.ts";
import type { CallClock } from "./carrier.ts";
import { checkExternalOptions, type ExternalDriverOptions } from "./options.ts";
import {
  type ExternalCode,
  type ExternalExecutorRefusedError,
  type ExternalRefusal,
  OWN_DIGEST,
  refuseExternal,
} from "./refusals.ts";
import { CLOSED } from "./texts.ts";
import { type Containment, type ExecutorHello, pinnedOf, printableAscii, WIRE } from "./wire.ts";

type Compiled = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};
type CallOpts = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: unknown;
  onLog?: (e: LogEntry) => unknown;
  heapBytes?: number;
  correlationId?: string;
  tree?: unknown;
  http?: boolean;
};
type WasmCallOpts = CallOpts & { expectedSha256: string; fuel: number; memoryBytes: number };

export type ExternalDriver = {
  readonly asyncImports: true;
  readonly httpFrames: true;
  readonly heapCap: true;
  readonly preempts: true;
  readonly preemptsReason: undefined;
  readonly memoryLimitBytes: number;
  readonly maxOutputBytes: number;
  readonly containment: Containment;
  validate(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string; tree?: unknown },
  ): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, opts: CallOpts): Promise<Outcome<Uint8Array>>;
  readonly wasmVerbs: {
    hold(build: Promise<unknown>): void;
    readonly pin: string;
    readonly maxComponentBytes: number;
    readonly maxMemoryBytes: number;
    compile(
      component: Uint8Array,
      opts: { recompile: boolean; signal?: AbortSignal; correlationId?: string; tree?: unknown },
    ): Promise<Outcome<Compiled>>;
    invoke(
      artifact: Uint8Array,
      input: Uint8Array,
      opts: WasmCallOpts,
    ): Promise<Outcome<Uint8Array>>;
  };
  close(): Promise<void>;
};

export type FrontDeps = {
  clock: CallClock;
  inRequest(): { ok: true } | { ok: false; message: string };
  own: {
    pin: string;
    integrityDigest: string;
    runnerVersion: string;
    recomputed(): Promise<string>;
  };
};

const HANDSHAKE_MS = 10_000;
const VALIDATE_MS = 10_000;
const COMPONENT_RANGE = { min: 1, max: 2_097_152 } as const;
const TREE_BAD = "tree must be { token, tenant?, nested? }";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const refusal = (
  code: ExternalCode,
  values: ExternalRefusal["values"],
): ExternalExecutorRefusedError => refuseExternal({ code, values });
const helloBad = (why: string): ExternalExecutorRefusedError => refusal("external-hello", { why });
const within = (v: number, r: { min: number; max: number }): boolean => v >= r.min && v <= r.max;

// A failed handshake as the refusal it is. The values the catalogue's texts read are all supplied here.
function refusalOf(
  read: Exclude<HelloRead, { k: "hello" }>,
  where: string,
  frontVersion: string,
): ExternalExecutorRefusedError {
  switch (read.k) {
    case "connect-failed": {
      if (read.classification === "unreachable") {
        return refusal("external-unreachable", {
          where,
          ...(read.message === undefined ? {} : { message: read.message }),
          ...(read.reference === undefined ? {} : { reference: read.reference }),
        });
      }
      if (read.classification === "upgrade") {
        // A status-less failure (a non-object answer, say) carries no status value.
        const status =
          read.status ?? (read.why === "no-socket" || read.why === "extension" ? 101 : undefined);
        return refusal("external-upgrade", {
          where,
          ...(status === undefined ? {} : { status }),
          ...(read.why === "extension" ? { why: "extension" } : {}),
        });
      }
      return helloBad("no frame");
    }
    case "server-full":
      return refusal("external-upgrade", { where, status: 503 });
    case "bad-hello":
      return helloBad(read.why);
    case "refused":
      return helloBad("the server refused: " + read.reason);
    case "deadline":
      return helloBad("no frame");
    case "wire":
      // Only the wire number was decoded, so there is no server version to name.
      return refusal("external-wire", { serverWire: read.wire, frontVersion });
  }
}

// Section 6's checks 3 to 7, in order. Returns the refusal, or undefined when the hello is acceptable.
function checkHello(
  h: ExecutorHello,
  own: FrontDeps["own"],
  o: { trustedLocalUsers: boolean; uncontained: boolean },
): ExternalExecutorRefusedError | undefined {
  if (h.wire !== WIRE || h.runnerVersion !== own.runnerVersion) {
    return refusal("external-wire", {
      serverWire: h.wire,
      serverVersion: h.runnerVersion,
      frontVersion: own.runnerVersion,
    });
  }
  if (h.pin !== own.pin) return refusal("external-pin", { field: "pin" });
  if (h.integrityDigest !== own.integrityDigest)
    return refusal("external-pin", { field: "integrityDigest" });
  if (h.transport !== "unix" && !o.trustedLocalUsers) return refusal("external-loopback", {});
  const c = h.containment;
  if (c.uncontained && !o.uncontained)
    return refusal("external-uncontained", { preset: c.preset, reach: c.reach });
  const range = (name: string, v: number, r: { min: number; max: number }) =>
    within(v, r) ? undefined : helloBad(`${name} ${v} is outside ${r.min} to ${r.max}`);
  const bad =
    range("memoryLimitBytes", h.memoryLimitBytes, MEMORY_LIMIT) ??
    (h.maxOutputBytes === MAX_OUTPUT_BYTES
      ? undefined
      : helloBad(`maxOutputBytes ${h.maxOutputBytes} is not ${MAX_OUTPUT_BYTES}`)) ??
    range("maxComponentBytes", h.maxComponentBytes, COMPONENT_RANGE) ??
    range("maxMemoryBytes", h.maxMemoryBytes, { min: MIN_MEMORY, max: MAX_MEMORY });
  if (bad) return bad;
  if (c.uncontained !== !(c.reach === "test" && c.preset !== "none"))
    return helloBad(
      `containment is incoherent: preset ${c.preset}, reach ${c.reach}, uncontained ${c.uncontained}`,
    );
  return undefined;
}

const defaultClock: CallClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (t) => globalThis.clearTimeout(t as number),
};

// workerd refuses random-number work at global scope; any such refusal says the call is outside a request.
function defaultInRequest(): { ok: true } | { ok: false; message: string } {
  try {
    crypto.getRandomValues(new Uint8Array(1));
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "no message" };
  }
}

const defaultDeps = (): FrontDeps => ({
  clock: defaultClock,
  inRequest: defaultInRequest,
  own: {
    pin: gen.pin,
    integrityDigest: gen.integrityDigest,
    runnerVersion: ownRunnerVersion,
    recomputed: () => integrityDigestOf(gen),
  },
});

export async function createDriverWith(options: unknown, deps: FrontDeps): Promise<ExternalDriver> {
  const opts = checkExternalOptions(options);
  const { clock, own } = deps;
  const scope = deps.inRequest();
  if (!scope.ok) throw refusal("external-global-scope", { message: scope.message });
  // An unbound ctx.waitUntil passes the shape check but throws when called.
  const { waitUntil } = opts;
  try {
    waitUntil(Promise.resolve());
  } catch {
    throw new TypeError(
      "createExternalDriver: waitUntil threw. Pass the waitUntil export from cloudflare:workers.",
    );
  }
  if ((await own.recomputed()) !== own.integrityDigest)
    throw refusal("external-pin", { field: OWN_DIGEST });

  const read = await openAndReadHello(opts.open, { deadlineAt: clock.now() + HANDSHAKE_MS, clock });
  if (read.k !== "hello") throw refusalOf(read, opts.where, own.runnerVersion);
  let hello: ExecutorHello;
  try {
    const bad = checkHello(read.hello, own, opts);
    if (bad) throw bad;
    hello = read.hello;
  } finally {
    // The handshake's connection is not a call's; every call opens its own.
    read.conn.close();
  }

  const c = hello.containment;
  const containment: Containment = Object.freeze({
    preset: c.preset,
    presetVersion: printableAscii(c.presetVersion),
    reach: c.reach,
    uncontained: c.uncontained,
    notContained: Object.freeze(c.notContained.map(printableAscii)),
  });
  const pinned = pinnedOf(hello);
  const emitter = createEmitter({
    now: clock.now,
    onEvent: opts.onEvent,
  });
  const emit = (e: Parameters<typeof emitter.emit>[0]): void => emitter.emit(e);
  const backoff: ConnectBackoff = createConnectBackoff({ now: clock.now, emit });
  const nameOf = tenantNamer(opts.tenantKey);
  const ctx = { open: opts.open, clock, pinned, emit, backoff };
  let closed = false;

  const bad = (m: string): Promise<Outcome<never>> => Promise.resolve(failed("host-error", m));
  // The checks every call makes before it opens a connection. undefined means go on.
  const common = (signal: unknown, correlationId: unknown): Promise<Outcome<never>> | undefined => {
    if (correlationId !== undefined && !isId(correlationId))
      return bad("correlationId must be 1 to 128 printable ASCII characters");
    if (isAborted(signal as AbortSignal | undefined)) return Promise.resolve(aborted());
    return undefined;
  };
  // The core's tenant is replaced by the keyed name, so the server never sees a name that is the core's own. The copy
  // has no prototype, like parseTree's result, so an inherited field never reaches the job.
  const keyed = async (tree: Tree | undefined): Promise<Tree | undefined> => {
    if (tree === undefined || tree.tenant === undefined || tree.tenant === ANON) return tree;
    return Object.assign(Object.create(null) as Tree, tree, { tenant: await nameOf(tree.tenant) });
  };
  async function run(f: () => Promise<Outcome<unknown>>): Promise<Outcome<never>> {
    try {
      return (await f()) as Outcome<never>;
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  }
  const closedOutcome = (): Promise<Outcome<never>> =>
    Promise.resolve(failed("unavailable", CLOSED));
  const go = (spec: CallSpec): Promise<Outcome<unknown>> => runCall(spec, ctx);

  function invoke(source: string, input: Uint8Array, o: CallOpts) {
    return run(async () => {
      if (closed) return closedOutcome();
      if (!isObj(o)) return bad("invoke needs an options object");
      const {
        deadlineMs,
        onLog,
        signal,
        imports,
        heapBytes,
        correlationId,
        http,
        tree: treeIn,
      } = readOptions(
        o,
        "deadlineMs",
        "onLog",
        "signal",
        "imports",
        "heapBytes",
        "correlationId",
        "http",
        "tree",
      );
      // The signal is named before checkCallOptions lumps it with the other arguments.
      if (notSignal(signal)) return bad("signal must be an AbortSignal");
      const badOpts = checkCallOptions(input, deadlineMs, onLog, signal);
      if (badOpts) return badOpts;
      const tree = parseTree(treeIn);
      if (tree === null) return bad(TREE_BAD);
      const early = common(signal, correlationId);
      if (early) return early;
      let heap: number | undefined;
      try {
        if (typeof source !== "string") return bad("the source must be a string");
        heap = heapCapToSend(heapBytes);
      } catch (e) {
        return frameFailure(e);
      }
      const named = await keyed(tree);
      return go({
        op: { k: "invoke", source, input },
        limitMs: deadlineMs,
        http: http === true,
        ...(heap === undefined ? {} : { heapBytes: heap }),
        ...(named === undefined ? {} : { tree: named }),
        ...(correlationId === undefined ? {} : { correlationId }),
        ...(isObj(imports) ? { imports: imports as NonNullable<CallSpec["imports"]> } : {}),
        ...(onLog === undefined ? {} : { onLog }),
        ...(signal === undefined ? {} : { signal }),
      });
    });
  }

  function validate(
    source: string,
    o?: { signal?: AbortSignal; correlationId?: string; tree?: unknown },
  ) {
    return run(async () => {
      if (closed) return closedOutcome();
      const {
        signal,
        correlationId,
        tree: treeIn,
      } = readOptions(
        isObj(o) ? o : ({} as NonNullable<typeof o>),
        "signal",
        "correlationId",
        "tree",
      );
      if (notSignal(signal)) return bad("signal must be an AbortSignal");
      const tree = parseTree(treeIn);
      if (tree === null) return bad(TREE_BAD);
      const early = common(signal, correlationId);
      if (early) return early;
      if (typeof source !== "string") return bad("the source must be a string");
      const named = await keyed(tree);
      return go({
        op: { k: "validate", source },
        limitMs: VALIDATE_MS,
        http: false,
        ...(named === undefined ? {} : { tree: named }),
        ...(correlationId === undefined ? {} : { correlationId }),
        ...(signal === undefined ? {} : { signal }),
      });
    });
  }

  const wasmVerbs: ExternalDriver["wasmVerbs"] = {
    hold: (build) => waitUntil(build),
    pin: hello.pin,
    maxComponentBytes: hello.maxComponentBytes,
    maxMemoryBytes: hello.maxMemoryBytes,
    invoke(artifact, input, o) {
      return run(async () => {
        if (closed) return closedOutcome();
        if (!isObj(o)) return bad("invoke needs an options object");
        const {
          deadlineMs,
          onLog,
          signal,
          imports,
          correlationId,
          http,
          expectedSha256,
          fuel,
          memoryBytes,
          tree: treeIn,
        } = readOptions(
          o,
          "deadlineMs",
          "onLog",
          "signal",
          "imports",
          "correlationId",
          "http",
          "expectedSha256",
          "fuel",
          "memoryBytes",
          "tree",
        );
        if (notSignal(signal)) return bad("signal must be an AbortSignal");
        const badOpts = checkCallOptions(input, deadlineMs, onLog, signal);
        if (badOpts) return badOpts;
        const tree = parseTree(treeIn);
        if (tree === null) return bad(TREE_BAD);
        const early = common(signal, correlationId);
        if (early) return early;
        if (!isU8(artifact)) return bad("the artifact must be a Uint8Array");
        let memory: number;
        try {
          // An out-of-range ask stays out of range so checkRun still refuses it; only a valid one is clamped.
          memory =
            Number.isInteger(memoryBytes) && memoryBytes <= MAX_MEMORY
              ? Math.min(memoryBytes, hello.maxMemoryBytes)
              : memoryBytes;
          checkRun({ hash: expectedSha256, fuel, memory, input });
        } catch (e) {
          return frameFailure(e);
        }
        const named = await keyed(tree);
        return go({
          op: { k: "wasm-invoke", artifact, expectedSha256, fuel, memoryBytes: memory, input },
          limitMs: deadlineMs,
          http: http === true,
          ...(named === undefined ? {} : { tree: named }),
          ...(correlationId === undefined ? {} : { correlationId }),
          ...(isObj(imports) ? { imports: imports as NonNullable<CallSpec["imports"]> } : {}),
          ...(onLog === undefined ? {} : { onLog }),
          ...(signal === undefined ? {} : { signal }),
        });
      }) as Promise<Outcome<Uint8Array>>;
    },
    compile(component, o) {
      return run(async () => {
        if (closed) return closedOutcome();
        if (!isObj(o)) return bad("compile needs an options object");
        const {
          signal,
          correlationId,
          recompile,
          tree: treeIn,
        } = readOptions(o, "signal", "correlationId", "recompile", "tree");
        if (notSignal(signal)) return bad("signal must be an AbortSignal");
        const tree = parseTree(treeIn);
        if (tree === null) return bad(TREE_BAD);
        const early = common(signal, correlationId);
        if (early) return early;
        if (!isU8(component)) return bad("the component must be a Uint8Array");
        try {
          checkValidate(component, hello.maxComponentBytes);
        } catch (e) {
          return frameFailure(e);
        }
        const named = await keyed(tree);
        return go({
          op: { k: "compile", component, recompile: recompile === true },
          limitMs: VALIDATE_MS,
          http: false,
          ...(named === undefined ? {} : { tree: named }),
          ...(correlationId === undefined ? {} : { correlationId }),
          ...(signal === undefined ? {} : { signal }),
        });
      }) as Promise<Outcome<Compiled>>;
    },
  };

  return {
    asyncImports: true,
    httpFrames: true,
    heapCap: true,
    preempts: true,
    preemptsReason: undefined,
    memoryLimitBytes: hello.memoryLimitBytes,
    maxOutputBytes: hello.maxOutputBytes,
    containment,
    validate: validate as ExternalDriver["validate"],
    invoke: invoke as ExternalDriver["invoke"],
    wasmVerbs,
    // Calls in flight settle by their own path; later ones are refused.
    async close() {
      closed = true;
      emitter.close();
    },
  };
}

export function createExternalDriver(options: ExternalDriverOptions): Promise<ExternalDriver> {
  return createDriverWith(options, defaultDeps());
}
