import { type Deadline, RequestTimeout } from "./deadline.ts";
import { framed, sha256Hex } from "./json.ts";
import { problem } from "./problem.ts";
import { retryAfterSeconds } from "./texts.ts";
import type {
  IdempotencyOptions,
  LedgerCaps,
  LedgerKind,
  LedgerReplay,
  RequestLedger,
} from "./types.ts";
import { MAX_WALL_MS } from "./verbRecord.ts";

// ADR 0029: Idempotency-Key over HTTP. The ledger is the host's; the core owns the clock, the scope and the order.
export type IdemCtx = {
  ledger: RequestLedger;
  retentionMs: number;
  maxResultBytes: number;
  caps: LedgerCaps;
  leaseMs: number;
  // Shared by every request of one core: the time of the last sweep started (#368).
  sweep: { last: number };
};
// retainFloorMs: a claim whose window runs from its acceptance (GitHub signs no timestamp) is kept at least this long from it.
export type Held = { scope: string; holder: string; retainUntil: number; retainFloorMs?: number };
export type Claim = { held: Held } | { answer: Response; replay: boolean };

const MIN_RETENTION = 1000;
const MAX_RETENTION = 604_800_000;
const SWEEP_EVERY_MS = 60_000;
const SWEEP_LIMIT = 1000;
// accept and release are bookkeeping writes: the request's signal may already be gone, so they carry a bound of their own.
const SETTLE_MS = 5000;

const DEFAULT_CAPS: LedgerCaps = {
  ownerCount: 1024,
  ownerBytes: 16 * 1024 * 1024,
  totalCount: 65_536,
  totalBytes: 256 * 1024 * 1024,
};

// A caps option over its defaults: a plain object of known members, each a positive safe integer. `label` names the
// option in the TypeError.
export function checkCaps(raw: unknown, defaults: LedgerCaps, label: string): LedgerCaps {
  const caps = { ...defaults };
  const given = (raw ?? {}) as Record<string, unknown>;
  const proto = Object.getPrototypeOf(given);
  if (
    typeof given !== "object" ||
    given === null ||
    (proto !== Object.prototype && proto !== null)
  ) {
    throw new TypeError(`createCore: ${label} must be an object`);
  }
  for (const k of Object.keys(given)) {
    if (!Object.hasOwn(defaults, k))
      throw new TypeError(`createCore: ${label}.${k} is not a known member`);
  }
  for (const k of Object.keys(defaults) as (keyof LedgerCaps)[]) {
    const v = given[k];
    if (v === undefined) continue;
    if (!Number.isSafeInteger(v) || (v as number) < 1) {
      throw new TypeError(`createCore: ${label}.${k} must be a positive integer`);
    }
    caps[k] = v as number;
  }
  return caps;
}

export function checkIdempotency(
  o: IdempotencyOptions | undefined,
  requestTimeoutMs: number,
  maxInput: number,
): IdemCtx | undefined {
  if (o === undefined) return undefined;
  if (typeof o !== "object" || o === null) {
    throw new TypeError("createCore: idempotency must be an object");
  }
  const l = o.ledger as unknown as Record<string, unknown> | undefined;
  if (typeof l !== "object" || l === null) {
    throw new TypeError("createCore: idempotency.ledger must be a RequestLedger");
  }
  for (const m of ["claim", "accept", "release", "charge"]) {
    if (typeof l[m] !== "function") {
      throw new TypeError(`createCore: idempotency.ledger.${m} must be a function`);
    }
  }
  if (l.sweep !== undefined && typeof l.sweep !== "function") {
    throw new TypeError("createCore: idempotency.ledger.sweep must be a function");
  }
  const most = l.maxResultBytes;
  if (most !== undefined && (!Number.isSafeInteger(most) || (most as number) < 1)) {
    throw new TypeError("createCore: idempotency.ledger.maxResultBytes must be a positive integer");
  }
  const retentionMs = o.retentionMs === undefined ? 86_400_000 : o.retentionMs;
  if (
    !Number.isSafeInteger(retentionMs) ||
    retentionMs < MIN_RETENTION ||
    retentionMs > MAX_RETENTION
  ) {
    throw new TypeError(
      `createCore: idempotency.retentionMs must be an integer from ${MIN_RETENTION} to ${MAX_RETENTION}`,
    );
  }
  const maxResultBytes = o.maxResultBytes === undefined ? 1_048_576 : o.maxResultBytes;
  if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes < 1 || maxResultBytes > maxInput) {
    throw new TypeError(
      `createCore: idempotency.maxResultBytes must be an integer from 1 to ${maxInput}`,
    );
  }
  // A result the ledger cannot store would fail at accept and hold its key until the lease ends (#369).
  if (most !== undefined && maxResultBytes > (most as number)) {
    throw new TypeError(
      `createCore: idempotency.maxResultBytes is ${maxResultBytes}, above the ledger's maxResultBytes of ${most}`,
    );
  }
  const caps = checkCaps(o.caps, DEFAULT_CAPS, "idempotency.caps");
  // No frame of the request runs past the lease, so a claim lapses only after its holder has stopped.
  const leaseMs = requestTimeoutMs + MAX_WALL_MS + 60_000;
  return {
    ledger: o.ledger,
    retentionMs,
    maxResultBytes,
    caps,
    leaseMs,
    sweep: { last: -Infinity },
  };
}

const KEY = /^[\x20-\x7e]{1,256}$/;
export const hex128 = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const enc = new TextEncoder();
// The headers count as the JSON text a store keeps them in, escapes included (#369).
const sizeOf = (r: LedgerReplay) => r.body.length + enc.encode(JSON.stringify(r.headers)).length;

// Starts the ledger's sweep at most once a minute and never waits for it (ADR 0029 section 1; ADR 0032 section 6: a delivery
// starts it too, so a core with only webhooks sweeps).
export function sweepOnce(c: { ledger: RequestLedger; sweep: { last: number } }, now: number) {
  const sweep = c.ledger.sweep;
  if (sweep === undefined || now - c.sweep.last < SWEEP_EVERY_MS) return;
  c.sweep.last = now;
  // Never awaited and never allowed to change an answer; a ledger that throws, rejects or hangs only misses a sweep.
  void Promise.resolve()
    .then(() => sweep.call(c.ledger, now, SWEEP_LIMIT, { signal: AbortSignal.timeout(SETTLE_MS) }))
    .catch(() => {});
}

// The claim step of ADR 0029 section 3, after the input is read. An absent key is no claim. Throws RequestTimeout when the
// request deadline ends the ledger call.
export async function claimKey(
  c: IdemCtx,
  dl: Deadline,
  sub: string,
  route: string,
  req: { method: string; headers: Headers },
  input: Uint8Array,
  // The declared query parameters the request carries. With none the fingerprint covers no query.
  query: readonly (readonly [string, string])[],
): Promise<Claim | undefined> {
  let key: string | null;
  try {
    key = req.headers.get("idempotency-key");
  } catch {
    return { answer: problem(503, "unavailable"), replay: false };
  }
  if (key === null) return undefined;
  if (!KEY.test(key) || key.includes(", ")) {
    return {
      answer: problem(
        400,
        "invalid-input",
        {},
        { detail: "Idempotency-Key must be 1 to 256 visible ASCII characters" },
      ),
      replay: false,
    };
  }
  const scope = await sha256Hex(framed(["idempotency", sub, route, key], new Uint8Array()));
  const fingerprint = await sha256Hex(
    framed([req.method, req.headers.get("content-type") ?? "", ...query.flat()], input),
  );
  const now = Date.now();
  sweepOnce(c, now);
  const holder = hex128();
  const retainUntil = now + c.retentionMs;
  const held: Held = { scope, holder, retainUntil };
  let a: Awaited<ReturnType<RequestLedger["claim"]>>;
  // Set only if the gate reached the store, so a gate that threw first releases nothing.
  let pending: unknown;
  try {
    a = await dl.gate(
      (o) =>
        (pending = c.ledger.claim(
          {
            kind: "idempotency",
            scope,
            owner: sub,
            holder,
            now,
            leaseUntil: now + c.leaseMs,
            retainUntil,
            fingerprint,
            reserveBytes: c.maxResultBytes,
            caps: c.caps,
          },
          o,
        )),
    );
  } catch (e) {
    // The claim may land after the deadline; release acts only on this holder's claim, so it is harmless if not, and a
    // release that frees nothing waits for the pending claim and tries once more.
    if (e instanceof RequestTimeout) {
      if (pending !== undefined) await releaseClaim(c, held, pending);
      throw e;
    }
    // Falls to the default case below, which releases.
    a = undefined as never;
  }
  const state = (a as { state?: unknown } | undefined)?.state;
  switch (state) {
    case "claimed":
      return { held };
    case "in-flight":
      return {
        answer: problem(
          409,
          "request-in-flight",
          { "retry-after": retryAfterSeconds(undefined) },
          { detail: "a request with this Idempotency-Key is still in flight" },
        ),
        replay: false,
      };
    case "mismatch":
      return {
        answer: problem(
          422,
          "invalid-input",
          {},
          { detail: "this Idempotency-Key was used with a different request" },
        ),
        replay: false,
      };
    case "done": {
      const r = (a as { result?: LedgerReplay }).result;
      // A done entry with no stored result is a store fault: nothing runs, so a verb never repeats on a broken store.
      if (r === undefined) {
        await releaseClaim(c, held);
        return { answer: problem(503, "unavailable"), replay: false };
      }
      return {
        answer: new Response(r.status === 204 || r.status === 304 ? null : new Uint8Array(r.body), {
          status: r.status,
          headers: r.headers,
        }),
        replay: true,
      };
    }
    default:
      // "full", an unknown answer and a store failure all mean nothing ran.
      // The caller's runVerb adds the "nothing ran" text and Retry-After to a 503 raised before the driver call.
      await releaseClaim(c, held);
      return { answer: problem(503, "unavailable"), replay: false };
  }
}

// Bounded by SETTLE_MS whether or not the store honours the signal; a failure leaves the claim to lapse at its lease.
async function bounded(call: (signal: AbortSignal) => unknown): Promise<void> {
  const signal = AbortSignal.timeout(SETTLE_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => call(signal)),
      new Promise<void>((res) => {
        timer = setTimeout(res, SETTLE_MS);
      }),
    ]);
  } catch {
  } finally {
    clearTimeout(timer);
  }
}

// A committed success: its result is stored. Larger than maxResultBytes is not stored, and the claim is released so the
// key is free at once (an eviction the draft allows; the contract has no way to remove a done entry).
export function commitClaim(
  c: IdemCtx,
  h: Held,
  res: { status: number; headers: Headers; body: Uint8Array },
): Promise<void> {
  const result: LedgerReplay = {
    status: res.status,
    headers: [...res.headers],
    body: new Uint8Array(res.body),
  };
  if (sizeOf(result) > c.maxResultBytes) return releaseClaim(c, h);
  return bounded((signal) =>
    c.ledger.accept("idempotency", h.scope, h.holder, Date.now(), h.retainUntil, c.caps, result, {
      signal,
    }),
  );
}

const retainAtAccept = (h: Held, now = Date.now()) =>
  Math.max(h.retainUntil, now + (h.retainFloorMs ?? 0));

// A webhook delivery's claim keeps no result (ADR 0032 section 6).
export function acceptClaim(
  c: { ledger: RequestLedger; caps: LedgerCaps },
  h: Held,
  kind: LedgerKind,
): Promise<void> {
  return bounded((signal) =>
    c.ledger.accept(kind, h.scope, h.holder, Date.now(), retainAtAccept(h), c.caps, undefined, {
      signal,
    }),
  );
}

export function releaseClaim(
  c: { ledger: RequestLedger },
  h: Held,
  after?: unknown,
  kind: LedgerKind = "idempotency",
): Promise<void> {
  return bounded(async (signal) => {
    const rel = () => c.ledger.release(kind, h.scope, h.holder, Date.now(), { signal });
    const done = await rel();
    if (after === undefined || done === true) return;
    await Promise.resolve(after).catch(() => {});
    await rel();
  });
}
