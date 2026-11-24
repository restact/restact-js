import { sha256Hex } from "./json.ts";
import { unavailable } from "./objects.ts";
import { problem } from "./problem.ts";
import type { ArtifactHash, VerbRecord } from "./types.ts";
import { replaced } from "./verbRecord.ts";
import type { VerbsCtx } from "./verbs.ts";

export type WasmCtx = VerbsCtx & { wasm: NonNullable<VerbsCtx["wasm"]> };

// ADR 0015 section 6: a record keeps the hashes of this many pins, the newest last.
export const MAX_PINS = 4;
// The longest a caller with no tree deadline waits on a build; the same number as invoke.ts's MAX_WALL_MS, kept here
// because invoke.ts imports this file.
const WAIT_MS = 30000;

type Build =
  | { art: Uint8Array; sha: string }
  | "unavailable" // the driver timed out or could not answer
  | "internal"; // any other refusal, or a throw
// A flight never rejects, so a caller that stopped waiting leaves nothing unhandled.
export type Flight = Promise<Build>;

// ADR 0015 section 4 step 1: the hash this pin's compiler produced for the record. `undefined` is unlisted. `null`
// is a list that is not of the shape the core wrote, which no pin may trust.
export function trustedHash(rec: VerbRecord, pin: string): string | undefined | null {
  const list: unknown = rec.artifactHashes;
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) return null;
  let found: string | undefined;
  for (const e of list as unknown[]) {
    if (typeof e !== "object" || e === null) return null;
    const { pin: p, sha256 } = e as Record<string, unknown>;
    if (typeof p !== "string" || typeof sha256 !== "string") return null;
    if (p === pin) found = sha256;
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
  until?: number,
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
  const left = until === undefined ? WAIT_MS : until - performance.now();
  if (left <= 0) return unavailable();
  const key = `${await sha256Hex(rec.code)}-${driver.pin}`;
  if (listed !== undefined) {
    try {
      const hit = await artifacts.get(key);
      if (hit) return { art: hit, sha: listed };
    } catch {
      return unavailable();
    }
  }
  let shared = builds.get(key);
  if (!shared) {
    const own = build(ctx, rec, key, listed);
    shared = own;
    builds.set(key, own);
    const drop = () => forget(builds, key, own);
    own.then(drop, drop);
  }
  const flight = shared;
  // Each caller stops at its own until. The bound is what removes a flight no one finishes; an until is one caller's
  // budget, so it leaves a healthy build to the others.
  const wait = Math.min(left, WAIT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const out = await Promise.race([
    flight,
    new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), wait);
    }),
  ]).finally(() => clearTimeout(timer));
  if (out === "expired") {
    if (wait >= WAIT_MS) forget(builds, key, flight);
    return unavailable();
  }
  if (out === "unavailable") return unavailable();
  if (out === "internal") return problem(500, "internal");
  // Every caller holds the build to its own record, whoever started it.
  if (listed !== undefined && out.sha !== listed) return problem(500, "internal");
  if (listed === undefined) {
    // Any failed write, a lost race included, is ignored and not retried: compiles are deterministic, so the run uses
    // the build's hash and the record lists the pin on a later call.
    const kept = (rec.artifactHashes ?? []).filter((h) => h.pin !== driver.pin);
    const next: ArtifactHash[] = [...kept, { pin: driver.pin, sha256: out.sha }].slice(-MAX_PINS);
    try {
      await ctx.verbs.put?.(replaced(rec, { artifactHashes: next }), rec.version);
    } catch {}
  }
  return out;
}

// The entry is the one this flight made: a newer flight under the same key stays.
function forget(builds: Map<string, Flight>, key: string, flight: Flight) {
  if (builds.get(key) === flight) builds.delete(key);
}

// The compile gets no deadline: it runs under the driver's own limit, so a caller with little time left cannot fail a
// build others wait on. The leader's put is part of the flight, after the leader's own hash check.
async function build(
  ctx: WasmCtx,
  rec: VerbRecord,
  key: string,
  listed: string | undefined,
): Promise<Build> {
  const { driver, artifacts } = ctx.wasm;
  try {
    const out = await driver.compile(rec.code, { recompile: true });
    if (!out.ok) {
      const c = out.error.code;
      return c === "timeout" || c === "unavailable" ? "unavailable" : "internal";
    }
    const { artifact, artifactSha256 } = out.value;
    if (listed !== undefined && artifactSha256 !== listed) return "internal";
    // The artifact is a cache of the build, so a failed put still runs.
    try {
      await artifacts.put(key, artifact);
    } catch {}
    return { art: artifact, sha: artifactSha256 };
  } catch {
    return "internal";
  }
}
