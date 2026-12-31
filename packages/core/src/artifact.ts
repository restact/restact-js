import { childQuotaResponse, refusalResponse, type Slot } from "./admit.ts";
import type { DriverTree } from "./callTree.ts";
import { requestTimeout } from "./deadline.ts";
import { sha256Hex } from "./json.ts";
import { unavailable } from "./objects.ts";
import { routeKey } from "./path.ts";
import { problem } from "./problem.ts";
import { clientAnswer, isOperator, OPERATOR, UNAVAILABLE } from "./texts.ts";
import type { ArtifactHash, VerbRecord } from "./types.ts";
import { MAX_WALL_MS, replaced } from "./verbRecord.ts";
import type { VerbsCtx } from "./verbs.ts";

export type WasmCtx = VerbsCtx & { wasm: NonNullable<VerbsCtx["wasm"]> };
// What a shared build keeps: no request's deadline or write scope, so its writes cannot be cut off by whoever led it (#240).
type FlightCtx = Omit<WasmCtx, "dl" | "writeScope">;

// ADR 0015 section 6: a record keeps the hashes of this many pins, the newest last.
export const MAX_PINS = 4;

// What the driver's own refusal carries to the client: the operator case, and the seconds of its backoff.
type Refusal = { refusal: { operator: boolean; retryAfterMs?: unknown } };
type Built = { art: Uint8Array; sha: string };
type Build =
  | Built
  | { quota: true; tenant: string | undefined; retryAfterMs: unknown }
  | Refusal // the driver minted `unavailable`
  | "unavailable" // the driver timed out or could not answer
  | "internal"; // any other refusal, or a throw
const built = (b: Build): b is Built => typeof b === "object" && "art" in b;

// The answers of this module that already say whether the verb ran, so the root does not label them again.
export const ranOrNot = new WeakSet<Response>();

// The root's answer is the one the driver's own invoke refusal gets (ADR 0023 section 5): the operator text with no
// header, or "nothing ran" with the driver's seconds. A child frame's refusal goes to a parent that has run, so it
// is the plain cause and the root labels it.
function refused(r: Refusal["refusal"], root: boolean): Response {
  const cause = r.operator ? OPERATOR : UNAVAILABLE;
  if (!root) return problem(503, "unavailable", {}, { detail: cause });
  const a = clientAnswer(
    { status: 503, code: "unavailable", detail: cause },
    { retryAfterMs: r.retryAfterMs },
  );
  const res = problem(503, "unavailable", a?.headers ?? {}, { detail: a?.detail ?? UNAVAILABLE });
  ranOrNot.add(res);
  return res;
}
const answer = (ctx: Pick<WasmCtx, "dl">, b: Build, root: boolean): Response =>
  typeof b === "object" && "refusal" in b && !ctx.dl.expired()
    ? refused(b.refusal, root)
    : unavailable(ctx.dl);
// `out` never rejects, so a caller that stopped waiting leaves nothing unhandled; `at` is when it started.
export type Flight = { out: Promise<Build>; at: number };

// ADR 0015 section 4 step 2: the hash this pin's compiler produced for the record. `undefined` is unlisted. `null`
// is a list that is not of the shape the core wrote, which no pin may trust.
function trustedHash(rec: VerbRecord, pin: string): string | undefined | null {
  const list: unknown = rec.artifactHashes;
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) return null;
  let found: string | undefined;
  for (const e of list as unknown[]) {
    if (typeof e !== "object" || e === null) return null;
    const { pin: p, sha256 } = e as Record<string, unknown>;
    if (typeof p !== "string" || typeof sha256 !== "string") return null;
    // Two entries for one pin cannot come from the core, so neither is trusted.
    if (p === pin) {
      if (found !== undefined) return null;
      found = sha256;
    }
  }
  return found;
}

// ADR 0015 section 4 steps 2 to 4: the artifact under the component's own hash and the pin, else a build that must
// reproduce the hash this record lists for the pin before anything is stored or run. A record that does not list the
// pin takes the build's hash and gains an entry for it (section 6). Nothing read from the artifact store is trusted:
// the hash comes only from this pin's own compiler, and the run frame checks the artifact against it.
export async function artifactOf(
  ctx: WasmCtx,
  rec: VerbRecord,
  until: number | undefined, // undefined: the 30 s bound alone
  root: boolean, // false in a composed child's frame, whose parent may have written already
  slot?: Slot, // the frame's admission slot: a build it leads is charged to it
  tree: { tree?: DriverTree } = {}, // the call's tree option: a build it leads runs under it
  tenantOnly = false, // retry after a shared build was refused on another caller's quota
): Promise<{ art: Uint8Array; sha: string } | Response> {
  const { driver, artifacts, builds } = ctx.wasm;
  const listed = trustedHash(rec, driver.pin);
  if (listed === null) return problem(500, "internal");
  // A store served read-only has nothing to list the pin with (ADR 0005). Its methods are called on the store, not
  // detached, so a class-based store keeps its receiver.
  if (listed === undefined && !ctx.verbsWritable)
    return problem(
      500,
      "internal",
      {},
      { detail: "the verb was compiled for another runner and the verb store is read-only" },
    );
  const left = () =>
    until === undefined ? MAX_WALL_MS : Math.min(until - performance.now(), MAX_WALL_MS);
  if (left() <= 0) return unavailable(ctx.dl);
  const key = `${await sha256Hex(rec.code)}-${driver.pin}`;
  if (listed !== undefined) {
    try {
      const hit = await ctx.dl.gate((o) => artifacts.get(key, o));
      if (hit) return { art: hit, sha: listed };
    } catch {
      return unavailable(ctx.dl);
    }
  }
  // Measured again, since the store read counts against the caller's time.
  const wait = left();
  if (wait <= 0) return unavailable(ctx.dl);
  const { dl: _dl, writeScope: _scope, ...held } = ctx;
  // Keep sharing successful builds and stored artifacts across tenants. Only a retry after another
  // tenant's refusal needs a separate flight, so that it runs against the waiter's own quota.
  const flightKey = tenantOnly ? JSON.stringify([key, tree.tree?.tenant]) : key;
  let flight = builds.get(flightKey);
  let led: Promise<Build> | undefined;
  // No caller joins a flight older than the bound, so one that never ends strands nobody.
  if (!flight || performance.now() - flight.at >= MAX_WALL_MS) {
    // The leader holds the component while the build runs; a waiter holds nothing (ADR 0036 R6, R7).
    const size = rec.code.length;
    const over = slot?.charge(size);
    if (over) {
      const res = refusalResponse(over, root, slot?.cell);
      if (root) ranOrNot.add(res);
      return res;
    }
    // Always nested: the build is counted and ordered under the leader's key but never capped, so a same-caller child
    // does not wait on its leader's cap and a leader's cold build does not hold others' places behind it.
    const nested = tree.tree ? { tree: { ...tree.tree, nested: true } } : {};
    const at = performance.now();
    const own: Flight = { out: build(held, rec, nested), at };
    flight = own;
    builds.set(flightKey, own);
    // The leader's writes hold only the leader: a waiter needs the build alone, so a hung or cancelled put strands
    // nobody. They run even if the leader stops waiting, so a build no caller outlasts still counts.
    // The run frame then charges the artifact itself, so the build's charge ends with the compile.
    own.out.then(() => slot?.give(size));
    led = own.out.then((b) => store(held, rec, key, listed, b));
    const done = led.then(() => forget(builds, flightKey, own));
    // A workerd request can end before its writes. Bound the hold from the start of the
    // compile, even if the store never answers. A waiter still waits only for own.out.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      driver.hold?.(
        new Promise<void>((resolve) => {
          const remaining = Math.max(0, MAX_WALL_MS - (performance.now() - at));
          timer = setTimeout(resolve, remaining);
          done.then(() => {
            clearTimeout(timer);
            resolve();
          });
        }),
      );
    } catch {
      clearTimeout(timer);
      console.warn(
        "restact: wasmVerbs.hold threw. Shared build writes may stop when the request ends.",
      );
    }
  }
  // A caller's own record write counts against its wait, as the leader's does.
  const mine =
    led ??
    flight.out.then(async (b) => {
      if (listed === undefined && built(b)) await enlist(held, rec, b.sha);
      return b;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A composed child stops waiting when its composer ends; the build runs on for the others.
  let remove: (() => void) | undefined;
  const out = await Promise.race([
    mine,
    new Promise<"expired" | "ended">((resolve) => {
      timer = setTimeout(() => resolve("expired"), wait);
      if (root) return;
      if (ctx.dl.stopped()) resolve("ended");
      else remove = ctx.dl.onAbort(() => resolve("ended"));
    }),
  ]).finally(() => {
    clearTimeout(timer);
    remove?.();
  });
  if (out === "ended") return requestTimeout();
  if (out === "expired") {
    if (wait >= MAX_WALL_MS) forget(builds, flightKey, flight);
    // A wait the request's own deadline bounded is the deadline's 504 even if its timer fired a millisecond before the
    // clock reads `at`; one the 30 s bound ended with time left is a 503.
    return wait < MAX_WALL_MS && until !== undefined && until >= ctx.dl.at
      ? requestTimeout()
      : unavailable(ctx.dl);
  }
  if (out === "unavailable" || (typeof out === "object" && "refusal" in out))
    return answer(ctx, out, root);
  if (out === "internal") return problem(500, "internal");
  if (!built(out)) {
    if (ctx.dl.expired()) return requestTimeout();
    if (!tenantOnly && out.tenant !== tree.tree?.tenant)
      return artifactOf(ctx, rec, until, root, slot, tree, true);
    return childQuotaResponse(out.retryAfterMs, root);
  }
  // Every caller holds the build to its own record, whoever started it.
  if (listed !== undefined && out.sha !== listed) return problem(500, "internal");
  return out;
}

// Any failed write, a lost race included, is ignored and not retried.
async function enlist(ctx: FlightCtx, rec: VerbRecord, sha256: string): Promise<void> {
  const next: ArtifactHash[] = [
    ...(rec.artifactHashes ?? []),
    { pin: ctx.wasm.driver.pin, sha256 },
  ];
  try {
    await ctx.verbs.put?.(replaced(rec, { artifactHashes: next.slice(-MAX_PINS) }), rec.version);
  } catch {}
}

// The artifact is a cache of the build, so a failed put still runs; one the leader's record refuses is not stored.
async function store(
  ctx: FlightCtx,
  rec: VerbRecord,
  key: string,
  listed: string | undefined,
  b: Build,
): Promise<Build> {
  if (!built(b) || (listed !== undefined && b.sha !== listed)) return b;
  try {
    await ctx.wasm.artifacts.put(key, b.art);
  } catch {}
  if (listed === undefined) await enlist(ctx, rec, b.sha);
  return b;
}

// The entry is the one this flight made: a newer flight under the same key stays.
function forget(builds: Map<string, Flight>, key: string, flight: Flight) {
  if (builds.get(key) === flight) builds.delete(key);
}

// The compile gets no deadline: it runs under the driver's own limit, so a caller with little time left cannot fail a
// build others wait on. The flight is the compile alone; the leader's writes follow it in store().
// Its correlation id is its own and names the record, not the caller that led it: later callers wait on the same
// compile, so no one caller is the one an operator's event concerns.
async function build(ctx: FlightCtx, rec: VerbRecord, tree: { tree?: DriverTree }): Promise<Build> {
  let call: ReturnType<typeof ctx.executors.begin> | undefined;
  try {
    call = ctx.executors.begin({
      route: routeKey(rec),
      depth: 0,
      owner: rec.owner,
      caller: null,
    });
    const out = await ctx.wasm.driver.compile(rec.code, {
      recompile: true,
      correlationId: call.id,
      ...tree,
    });
    if (!out.ok) {
      const { code: c, message, minted, retryAfterMs } = out.error;
      if (c === "quota" && minted === true)
        return { quota: true, tenant: tree.tree?.tenant, retryAfterMs };
      if (c === "unavailable" && minted === true) {
        // The operator case carries no retry hint; a backoff refusal carries the driver's remaining time.
        const operator = typeof message === "string" && isOperator(message);
        return { refusal: operator ? { operator } : { operator, retryAfterMs } };
      }
      return c === "timeout" || c === "unavailable" ? "unavailable" : "internal";
    }
    const { artifact, artifactSha256 } = out.value;
    if (typeof artifactSha256 !== "string") return "internal";
    return { art: artifact, sha: artifactSha256 };
  } catch {
    return "internal";
  } finally {
    call?.end();
  }
}
