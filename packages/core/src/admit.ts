// Admission wired into the core (ADR 0036): the createCore option, the per-tree cell, a frame's slot, and the refusals.
import {
  type Admission,
  callerKey,
  createAdmission,
  type Frame,
  type Tree,
  webhookKey,
} from "./admission.ts";
import { problem } from "./problem.ts";
import {
  CALLER_FULL,
  CHILD_QUOTA,
  childQuotaAnswer,
  HOST_FULL,
  NOTHING_RAN,
  retryAfterSeconds,
  TOO_LARGE,
  WEBHOOK_FULL,
  withClause,
} from "./texts.ts";
import type { Principal } from "./types.ts";

const MiB = 1024 * 1024;
// How long past a tree's deadline a driver that never settles may keep its frames counted (ADR 0036 section 7).
const GRACE_MS = 2000;
const FLOOR = 16 * MiB;

export type AdmissionOptions = {
  maxBytes?: number;
  caller?: { calls?: number; bytes?: number };
  anonymous?: { calls?: number; bytes?: number };
};
const DEFAULTS = {
  maxBytes: 256 * MiB,
  caller: { calls: 8, bytes: 64 * MiB },
  anonymous: { calls: 8, bytes: 128 * MiB },
};

export type AdmissionCtx = {
  ledger: Admission;
  // Whether a principal provider is configured: an open host has no callers to tell apart (ADR 0036 R2).
  configured: boolean;
};

function whole(name: string, v: unknown, min: number): number {
  if (typeof v !== "number") throw new TypeError(`createCore: admission.${name} must be a number`);
  if (!Number.isSafeInteger(v)) {
    throw new RangeError(`createCore: admission.${name} must be a whole number`);
  }
  if (v < min) throw new RangeError(`createCore: admission.${name} must be at least ${min}`);
  return v;
}

function plain(name: string, v: unknown, keys: readonly string[]): Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    throw new TypeError(`createCore: ${name} must be an object`);
  }
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new TypeError(`createCore: ${name}.${k} is not an option`);
  }
  return v as Record<string, unknown>;
}

function share(name: string, v: unknown, d: { calls: number; bytes: number }) {
  if (v === undefined) return d;
  const o = plain(`admission.${name}`, v, ["calls", "bytes"]);
  return {
    calls: o.calls === undefined ? d.calls : whole(`${name}.calls`, o.calls, 1),
    bytes: o.bytes === undefined ? d.bytes : whole(`${name}.bytes`, o.bytes, FLOOR),
  };
}

// ADR 0036 R1 and R12: on by default, `false` turns it off; whole numbers, byte figures from 16 MiB, and a share
// that fits the server's total.
export function checkAdmission(
  opt: unknown,
  configured: boolean,
  now: () => number,
): AdmissionCtx | undefined {
  if (opt === false) return undefined;
  const o = opt === undefined ? {} : plain("admission", opt, ["maxBytes", "caller", "anonymous"]);
  const maxBytes =
    o.maxBytes === undefined ? DEFAULTS.maxBytes : whole("maxBytes", o.maxBytes, FLOOR);
  const caller = share("caller", o.caller, DEFAULTS.caller);
  const anonymous = share("anonymous", o.anonymous, DEFAULTS.anonymous);
  for (const [name, s] of [
    ["caller", caller],
    ["anonymous", anonymous],
  ] as const) {
    if (s.bytes > maxBytes) {
      throw new RangeError(
        `createCore: admission.${name}.bytes must not exceed admission.maxBytes`,
      );
    }
  }
  return {
    ledger: createAdmission({ maxBytes, caller, anonymous, graceMs: GRACE_MS, now }),
    configured,
  };
}

// A verified delivery's run is charged to the verb owner's webhook account, a key apart from the owner's own and from
// its request's (ADR 0036 section 17).
export function openOwnerCell(
  a: AdmissionCtx | undefined,
  owner: string,
  deadlineAt: number,
): Cell | undefined {
  if (!a) return undefined;
  const key = webhookKey(owner, a.configured);
  return { tree: a.ledger.tree(key, deadlineAt), cap: a.ledger.capacity(key), webhook: true };
}

// One invocation tree's admission: the ledger's tree, and the most one frame of it can ever hold. `webhook` marks a
// delivery's account, whose refusal names that account instead of the caller.
export type Cell = { tree: Tree; cap: number; webhook?: true };

export function openCell(
  a: AdmissionCtx | undefined,
  p: Principal,
  deadlineAt: number,
): Cell | undefined {
  if (!a) return undefined;
  const key = callerKey(p, a.configured);
  return { tree: a.ledger.tree(key, deadlineAt), cap: a.ledger.capacity(key) };
}

// "size" is a call that can never fit, even on an idle server (ADR 0036 R12).
export type Refusal = "caller" | "host" | "size";

export class Slot {
  /** Bytes charged for the input so far; the rest of `held` is a component's artifact. */
  input: number;
  held: number;
  readonly cell: Cell;
  readonly #frame: Frame;
  constructor(cell: Cell, frame: Frame, declared: number) {
    this.cell = cell;
    this.#frame = frame;
    this.input = declared;
    this.held = declared;
  }

  charge(more: number): Refusal | undefined {
    if (this.held + more > this.cell.cap) return "size";
    const r = this.#frame.charge(more);
    if (r) return r.by;
    this.held += more;
    return undefined;
  }

  // Charges the input up to `total` bytes; what a declared length or an earlier chunk charged is not charged again.
  need(total: number): Refusal | undefined {
    if (total <= this.input) return undefined;
    const r = this.charge(total - this.input);
    if (!r) this.input = total;
    return r;
  }

  // Gives back bytes a charge took for a shorter time than the frame lives.
  give(bytes: number): void {
    if (this.#frame.refund(bytes)) this.held -= bytes;
  }

  release(): void {
    this.#frame.release();
  }
}

export function enter(cell: Cell, declared: number): Slot | Refusal {
  if (declared > cell.cap) return "size";
  const f = cell.tree.enter(declared);
  return "by" in f ? f.by : new Slot(cell, f, declared);
}

// A deploy's or request's root frame, entered before its body is read; `undefined` when admission is off.
export function enterBody(
  a: AdmissionCtx | undefined,
  p: Principal,
  deadlineAt: number,
  length: string | null,
): Slot | Response | undefined {
  const cell = openCell(a, p, deadlineAt);
  if (!cell) return undefined;
  const s = enter(cell, length !== null && /^\d{1,15}$/.test(length) ? Number(length) : 0);
  return typeof s === "string" ? refusalResponse(s, true, cell) : s;
}

// A driver refused a deploy or a cold build before dispatch. Only a root can say nothing ran.
export function childQuotaResponse(retryAfterMs: unknown, root: boolean): Response {
  if (!root) return problem(429, "quota", {}, { detail: CHILD_QUOTA });
  const { headers, detail } = childQuotaAnswer(retryAfterMs);
  return problem(429, "quota", headers, { detail });
}

// A root's refusal runs nothing: it says so, and a retry-able one carries Retry-After (R5, R12). A child's goes to its
// parent plain; the root labels it if the parent passes it up.
export function refusalResponse(r: Refusal, root: boolean, cell?: Cell): Response {
  const [status, code, cause] =
    r === "caller"
      ? ([429, "quota", cell?.webhook ? WEBHOOK_FULL : CALLER_FULL] as const)
      : r === "host"
        ? ([503, "unavailable", HOST_FULL] as const)
        : ([413, "payload-too-large", TOO_LARGE] as const);
  if (!root) return problem(status, code, {}, { detail: cause });
  return problem(
    status,
    code,
    r === "size" ? {} : { "retry-after": retryAfterSeconds(undefined) },
    { detail: withClause(cause, NOTHING_RAN) },
  );
}

// The answers chargedRead made, so a caller can tell a refusal that already says "nothing ran" from a read's own failure.
export const chargedRefusals = new WeakSet<Response>();

// A body read charged chunk by chunk: the read stops at the first chunk that does not fit.
export function chargedRead(slot: Slot | undefined) {
  if (!slot) return undefined;
  let read = 0;
  return (chunk: Uint8Array): Response | undefined => {
    read += chunk.byteLength;
    const r = slot.need(read);
    if (!r) return undefined;
    const res = refusalResponse(r, true, slot.cell);
    chargedRefusals.add(res);
    return res;
  };
}
