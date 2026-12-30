// The transport-neutral frame host (ADR 0042 X2a), shared by the workerd fronts. It checks every
// message of one frame through dispatch.ts, serves imports, and re-derives the outcome from the executor's claim,
// which is hostile input. The caller supplies request ids and the clock. Runtime-neutral: no node: or cloudflare:
// import, so both workerd fronts and the external front share it.
import { aborted, failed, isRefusal, isU8, validateOverflow } from "./call.ts";
import { type Breach, createDispatch, type Expect, type Reply, WORKER_FAILED } from "./dispatch.ts";
import { isObj, member } from "./own.ts";
import type { Outcome } from "./runner.ts";
import type { LogEntry } from "./stubs.ts";
import { decodeEnvelope } from "./wasmFrame.ts";
import { sha256Hex } from "./workerd/digest.ts";

export type FrameKind = "js" | "wr" | "cc";

export type HostBreachEvent = {
  kind: "protocol-breach";
  slot: null;
  correlationId: string | null;
  classification: string;
  security: true;
};

export type FrameHostOptions = {
  kind: FrameKind;
  // A js validate frame: it succeeds with no value.
  validate?: boolean;
  // What a successful done carries: "bytes" for the Dynamic Workers bridge, the op's own for the external front.
  expect: Expect;
  imports?: Record<string, Record<string, unknown> | undefined>;
  onLog?: (e: LogEntry) => unknown;
  deadlineAt: number;
  now: () => number;
  emit: (e: HostBreachEvent) => void;
  correlationId?: string;
  // Runs once, when the frame settles by any route: the front clears its timer and signal listener here.
  onSettle?: () => void;
  // Called with true just before a compose import runs and with false when it returns, whether or not the frame has
  // settled: the front holds a composed frame's outcome until its own import is done.
  onCompose?: (open: boolean) => void;
};

export type FrameHost = {
  readonly outcome: Promise<Outcome<unknown>>;
  readonly settled: boolean;
  // A call, a log line or a poll was accepted.
  readonly ran: boolean;
  // An import closure was invoked.
  readonly served: boolean;
  // An import is outstanding.
  readonly pending: boolean;
  allowed(op: "call" | "log" | "poll"): boolean;
  call(id: number, iface: unknown, fn: unknown, args: unknown): Promise<Reply>;
  log(line: unknown): void;
  markRan(): void;
  // Emits once and settles host-error.
  breach(why: string): void;
  settle(out: Outcome<unknown>): void;
  // Settles aborted.
  expire(): void;
  deriveDone(claim: unknown): Promise<Outcome<unknown> | Breach>;
  // Dropped when settled; a Breach becomes breach(r).
  finishWith(r: Outcome<unknown> | Breach): void;
};

const HOST: Reply = { k: "host" };
const LOG_FAILED = "onLog failed in the host";

// The four fields dispatch rebuilt for a compile's envelope (its value type is the run's, so it is read back here).
const fromFields = (v: unknown) => {
  const f = v as {
    artifactSha256: string;
    imports: string[];
    functions: string[];
    artifact: Uint8Array;
  };
  return {
    hash: f.artifactSha256,
    imports: f.imports,
    functions: f.functions,
    artifact: f.artifact,
  };
};

export function createFrameHost(given: FrameHostOptions): FrameHost {
  // Callers leave absent options off. With no prototype, the reads below find nothing on Object.prototype.
  const o: FrameHostOptions = Object.assign(Object.create(null), given);
  const d = createDispatch();
  d.begin(o.expect);
  let settled = false;
  let ran = false;
  let served = false;
  let logFailed = false;
  let pending: ((r: Reply) => void) | undefined;
  let composeCtl: AbortController | undefined; // the open compose import's
  let final: Outcome<unknown> | undefined;
  let resolveOutcome!: (v: Outcome<unknown>) => void;
  const outcome = new Promise<Outcome<unknown>>((r) => {
    resolveOutcome = r;
  });

  // Runs once. A pending import is answered at once so the child unwinds now; the core's closure runs on and its
  // result is dropped (ADR 0023 section 5).
  const settle = (out: Outcome<unknown>) => {
    if (settled) return;
    settled = true;
    final = out;
    const p = pending;
    pending = undefined;
    p?.(HOST);
    try {
      o.onSettle?.();
    } catch {
      // the front's cleanup must not stop the frame from settling
    }
    // After onSettle, where a front ends the frame's descendants, and before the outcome goes out.
    composeCtl?.abort();
    resolveOutcome(out);
  };
  const hostFailed = () => failed("host-error", WORKER_FAILED);
  const breach = (why: string) => {
    if (settled) return;
    try {
      o.emit({
        kind: "protocol-breach",
        slot: null,
        correlationId: o.correlationId ?? null,
        classification: why,
        security: true,
      });
    } catch {
      // an event sink that throws must not keep the frame open
    }
    settle(hostFailed());
  };

  // Which messages a kind may send: js takes call, log and poll; wr call and log (the wasm runner reads no clock);
  // cc nothing.
  const allowed = (op: "call" | "log" | "poll") =>
    o.kind === "js" || (o.kind === "wr" && op !== "poll");

  // Own data properties only, on the interface object and on the function: an inherited member or an accessor is
  // unsupported, so an imports object cannot expose inherited members to a child or run a getter.
  const serve = async (iface: string, fn: string, args: unknown[]): Promise<Reply> => {
    const left = o.deadlineAt - o.now();
    if (left <= 0) {
      settle(aborted());
      return HOST;
    }
    if (logFailed) return HOST;
    try {
      const target = o.imports && member(o.imports, iface);
      const f = isObj(target) ? member(target, fn) : undefined;
      if (typeof f !== "function") return { k: "unsupported" };
      served = true;
      // compose gets the tree's time left; dispatch.ts allows the child no extra argument.
      const comp = iface === "compose";
      // Its own signal, for the core to end the child with.
      const ctl = comp ? new AbortController() : undefined;
      if (comp) {
        composeCtl = ctl;
        o.onCompose?.(true);
      }
      let v: unknown;
      try {
        const given = ctl ? [...args, { remainingMs: left, signal: ctl.signal }] : args;
        v = await f.apply(target, given);
      } finally {
        if (comp) {
          composeCtl = undefined;
          o.onCompose?.(false);
        }
      }
      // Only the view's own bytes cross, never its parent buffer. Anything else is copied so a function, a getter or a
      // shared reference never reaches the child; a value that cannot be cloned is answered host.
      return { k: "ok", v: isU8(v) ? new Uint8Array(v) : structuredClone(v) };
    } catch (e) {
      try {
        return isRefusal(e) ? { k: "refuse", code: e.code, message: e.message } : HOST; // never the host's own text
      } catch {
        return HOST;
      }
    }
  };

  const call = (id: number, iface: unknown, fn: unknown, args: unknown): Promise<Reply> => {
    if (settled) return Promise.resolve(HOST);
    if (!allowed("call")) {
      breach("malformed");
      return Promise.resolve(HOST);
    }
    // The child supplies the name and arguments only; the type and id are the host's own.
    const v = d.accept({ t: "bridge", id, iface, fn, args }, true);
    if (v.k === "breach") {
      breach(v.why);
      return Promise.resolve(HOST);
    }
    if (v.k !== "bridge") {
      breach("malformed");
      return Promise.resolve(HOST);
    }
    ran = true;
    return new Promise<Reply>((resolve) => {
      pending = resolve;
      void serve(v.iface, v.fn, v.args).then((r) => {
        // Settled meanwhile: the pending import was already answered host, and this result is dropped.
        if (pending !== resolve) return;
        pending = undefined;
        d.replied(r, v.iface, v.fn);
        resolve(r);
      });
    });
  };

  const log = (line: unknown): void => {
    if (settled) return;
    if (!allowed("log")) {
      breach("malformed");
      return;
    }
    const v = d.accept({ t: "log", e: line }, true);
    if (v.k !== "log") {
      breach(v.k === "breach" ? v.why : "malformed");
      return;
    }
    ran = true;
    if (logFailed) return;
    try {
      const r: unknown = o.onLog?.(v.entry);
      // An async sink's rejection must not crash the host.
      if (r && typeof (r as PromiseLike<unknown>).then === "function")
        (r as PromiseLike<unknown>).then(undefined, () => {});
    } catch {
      logFailed = true; // fail closed, as the scheduler does
    }
  };

  const deriveDone = async (claim: unknown): Promise<Outcome<unknown> | Breach> => {
    // Settled already: the claim is never read.
    if (final) return final;
    const v = d.accept({ t: "done", outcome: claim, stray: false }, true);
    if (v.k === "breach") return v.why;
    if (v.k !== "done") return "bad-outcome";
    if (logFailed) return failed("host-error", LOG_FAILED);
    const out = v.outcome;
    if (!out.ok) return o.kind === "js" && o.validate ? validateOverflow(out) : out;
    if (o.kind === "js") return o.validate ? { ok: true, value: undefined } : out;
    if (o.kind === "wr") return out;
    // cc: the host hashes the artifact itself; the core's checks take the four fields. Dispatch rebuilt them from the
    // claim for "envelope"; for "bytes" the envelope is decoded here.
    const e =
      o.expect === "envelope" ? fromFields(out.value) : decodeEnvelope(out.value as Uint8Array);
    if ((await sha256Hex(e.artifact)) !== e.hash) return "bad-outcome";
    return {
      ok: true,
      value: {
        artifactSha256: e.hash,
        imports: e.imports,
        functions: e.functions,
        artifact: new Uint8Array(e.artifact),
      },
    };
  };

  return {
    outcome,
    get settled() {
      return settled;
    },
    get ran() {
      return ran;
    },
    get served() {
      return served;
    },
    get pending() {
      return pending !== undefined;
    },
    allowed,
    call,
    log,
    markRan() {
      ran = true;
    },
    breach,
    settle,
    expire() {
      settle(aborted());
    },
    deriveDone,
    finishWith(r) {
      if (settled) return;
      if (typeof r === "string") breach(r);
      else settle(r);
    },
  };
}
