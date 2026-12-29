import type { AccessorName } from "./accessors.ts";
import {
  type Cell,
  chargedRead,
  chargedRefusals,
  enter,
  openCell,
  openOwnerCell,
  refusalResponse,
  type Slot,
} from "./admit.ts";
import { artifactOf, ranOrNot, type WasmCtx } from "./artifact.ts";
import { type DriverTree, optionOf, tenantOf, treeOf } from "./callTree.ts";
import { requestTimeout, TIMEOUT_DETAIL } from "./deadline.ts";
import { type Failure, failureMember } from "./failure.ts";
import { answered, entryView, type HttpOutcome, httpFrame, type View } from "./frame.ts";
import { type EffectiveGrants, effectiveGrants, isHttpVerb, verifyGated } from "./grants.ts";
import { encodePath } from "./http.ts";
import { acceptClaim, claimKey, commitClaim, type Held, releaseClaim } from "./idempotency.ts";
import { frameView, identityImport, type PairwiseCache } from "./identity.ts";
import { framed, sha256Hex } from "./json.ts";
import { startNative } from "./native.ts";
import { objectImport, startDirect } from "./objectImport.ts";
import {
  essence,
  legalHeader,
  MEDIA_TYPE,
  notFound,
  PRIVATE,
  readBytes,
  refuseAnon,
  tagsOf,
  unavailable,
  utf8,
  weak,
} from "./objects.ts";
import {
  ACCESSOR_KIND,
  bestHead,
  checkedHeaders,
  concreteRoute,
  logSafe,
  routeKey,
} from "./path.ts";
import { admits, parseVerbStored } from "./policy.ts";
import { problem } from "./problem.ts";
import { declaredPairs, refuseReserved, refuseUnknown } from "./queryParams.ts";
import { SEAL, SEAL_CALL_DETAIL, sealServed } from "./secrets.ts";
import { type Settled, settle } from "./settle.ts";
import {
  hooksFor,
  judge,
  type Prepared,
  preparable,
  prepare,
  preparedError,
  resultRefused,
} from "./siteChecks.ts";
import {
  CREATE_OR_EDIT,
  clientAnswer,
  LENT_CHILD_DELEGATED,
  LENT_CHILD_NOT_OWNER,
  LENT_REACH,
  MAY_HAVE_WRITTEN,
  NATIVE_FULL,
  NOT_STARTED,
  NOTHING_RAN,
  OWNER_REFUSED,
  OWNER_RUN_OUTSIDE_SCOPE,
  RUNS_AS_CANNOT,
  RUNS_AS_HELD,
  RUNS_AS_TOKEN,
  retryAfterSeconds,
  UNTRUSTED_AUTHOR,
  withClause,
} from "./texts.ts";
import { mayBorrow } from "./trustedAuthor.ts";
import type {
  InvokeResult,
  Principal,
  VerbHeader,
  VerbLog,
  VerbLogEntry,
  VerbRecord,
} from "./types.ts";
import {
  HEAP,
  MAX_FUEL,
  MAX_MEMORY,
  MAX_WALL_MS,
  MIN_HEAP,
  MIN_MEMORY,
  WASM,
} from "./verbRecord.ts";
import type { VerbsCtx } from "./verbs.ts";
import { SCHEME_FIELDS } from "./webhook.ts";
import { WRONG_ROUTE } from "./webhookDelivery.ts";
import { ANONYMOUS, storedVerify } from "./webhookDeploy.ts";
import { admitDelivery, type Hook } from "./webhookRun.ts";
import { applyScope, WRITE_SCOPE_HEADER } from "./writeScope.ts";

// The runner's MAX_INPUT_BYTES, and restactd's default wall limit and ceiling (ADR 0009 section 4): the core
// imports nothing from the runner, so it keeps the numbers.
export const MAX_INPUT = 12 * 1024 * 1024;
// The runner's MAX_SOURCE_BYTES and its fixed QuickJS heap.
export const MAX_SOURCE = 256 * 1024;

export const DEFAULT_WALL_MS = 2000;
// ADR 0015 section 5: the default memory; in process one second of wall time buys at most 1e8 fuel, since the
// driver cannot end a run at the deadline and the fuel must.
const WASM_MEMORY = 32 * 1024 * 1024;
const FUEL_PER_SECOND = 1e8;

// What a component's frame is given and what discovery shows: one formula, so they cannot disagree. Nothing on the
// request reaches it.
export function wasmLimits(
  ctx: WasmCtx,
  stored: { maxComputeUnits?: unknown; maxMemoryBytes?: unknown; maxDurationSeconds?: unknown },
) {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const wall = num(stored.maxDurationSeconds);
  const ownMs = wall === undefined ? DEFAULT_WALL_MS : Math.min(wall * 1000, MAX_WALL_MS);
  let fuel = Math.min(num(stored.maxComputeUnits) ?? MAX_FUEL, MAX_FUEL);
  if (ctx.fuelClamped !== false) fuel = Math.min(fuel, (ownMs / 1000) * FUEL_PER_SECOND);
  // A stored value can come from another writer: the header takes an integer in its range, so clamp to it.
  const memoryBytes = Math.floor(
    Math.max(
      MIN_MEMORY,
      Math.min(
        num(stored.maxMemoryBytes) ?? WASM_MEMORY,
        ctx.wasm.driver.maxMemoryBytes,
        MAX_MEMORY,
      ),
    ),
  );
  return { maxComputeUnits: Math.max(1, Math.floor(fuel)), maxMemoryBytes: memoryBytes };
}

// The draft's example policy (l.2001-2002): no script, no frames from elsewhere, no forms.
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src http: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const SCRIPT_CAPABLE =
  /^(?:text\/(?:html|xml|xsl)|application\/(?:xhtml\+xml|xml)|image\/svg\+xml|multipart\/x-mixed-replace|[^/]+\/.+\+xml)$/;

// Header fields for a body the core serves but a client or verb wrote (draft l.1996-2023). Anything that is not
// exactly one media type fails closed as script-capable.
export function outputHeaders(contentType: string): Record<string, string> {
  // A stored value can predate the deploy check or come from another writer, so an illegal one is never sent.
  const legal = legalHeader(contentType);
  const t = essence(contentType);
  const single = legal && MEDIA_TYPE.test(contentType);
  const attach = !single || (SCRIPT_CAPABLE.test(t) && t !== "text/html");
  return {
    "content-type": legal ? contentType : "application/octet-stream",
    "x-content-type-options": "nosniff",
    "content-security-policy": CSP,
    ...(attach ? { "content-disposition": "attachment" } : {}),
  };
}

// A frame's end is the request deadline for a root and its parent's wall end for a child: only the first is the
// request running out of time (#240).
const treeTimeout = (ctx: VerbsCtx) =>
  ctx.dl.expired() ? requestTimeout() : problem(504, "timeout");

// `head` is a definition the caller already resolved by header, so the frame does not read the index again.
type Route = { pattern: string; name: string; head?: VerbHeader };
type Ran = {
  rec: VerbRecord;
  output: Uint8Array;
  http?: HttpOutcome;
  requestHeaders?: readonly string[];
};
type Done = Ran | Response;

// The definition that answers a route, by header alone: one indexed read, no record fetch.
export async function resolveHead(
  ctx: VerbsCtx,
  pattern: string,
  name: string,
): Promise<VerbHeader | undefined | Response> {
  // Reserved by a secrets mount, so no stored or native verb of the name is run or read by any route to it. A call of
  // the name is answered in frameBody and never gets here.
  if (ctx.secrets && name === SEAL) return undefined;
  try {
    // One indexed read of the definitions that can match, before any authority check. A store may answer with extras.
    // A malformed entry of any name throws in checkedHeaders and ends as 503.
    const stored = checkedHeaders(await ctx.dl.gate((o) => ctx.verbs.candidates(pattern, name, o)));
    const native = ctx.native;
    // A native verb joins the same walk (ADR 0040 section 3). The store is read even where one matches, since a deeper
    // definition wins over it; a stored header at a native key is never resolved.
    return bestHead(
      native
        ? [...stored.filter((h) => !native.has(h.pattern, h.name)), ...native.named(name)]
        : stored,
      pattern,
      name,
    );
  } catch {
    return unavailable(ctx.dl);
  }
}

export async function resolve(
  ctx: VerbsCtx,
  pattern: string,
  name: string,
  head?: VerbHeader,
): Promise<VerbRecord | undefined | Response> {
  const best = head ?? (await resolveHead(ctx, pattern, name));
  if (best instanceof Response || !best) return best;
  // The registry's own frozen record: no stored field marks a native verb, so no store record reaches a handler.
  if (ctx.native?.entryOf(best)) return best as VerbRecord;
  try {
    // A miss here is a delete that raced the call.
    const found = best;
    return await ctx.dl.gate((o) => ctx.verbs.get(found.pattern, name, o));
  } catch {
    return unavailable(ctx.dl);
  }
}

// Where an invocation sits in its tree: its depth and the routes from the root to it (ADR 0010 section 3).
// `ids` is the tree's cache of pairwise subjects by verb owner (ADR 0028 section 4). `own` is true while every verb
// from the root down to the frame that made this place ran as its own owner (section 8); the root's empty chain is own.
type Place = {
  depth: number;
  ancestors: readonly string[];
  ids: PairwiseCache;
  own: boolean;
  // True when this frame's verb or any ancestor's switched to its owner. Set only by the host from the record's
  // opt-in, so no verb can set it; a composed child that does not switch itself is checked against it.
  lent: boolean;
  // The request's principal, which no switch changes: the executor context names its subject at every frame
  // (ADR 0038 section 10), and a site check is given a copy (ADR 0049 section 5).
  by: Principal;
  // Store writes started in the tree, and native actions called (ADR 0040 section 6): the root sends a handler's
  // Retry-After only while it is 0.
  writes: { n: number };
  // The tree's admission, absent when the host turned it off (ADR 0036).
  cell?: Cell;
  // The caller tree of the highest uploaded frame above this place, unmarked: set once that frame's call id is minted.
  // Absent while only native frames sit above, so the place's `nested` mark is exactly "an uploaded frame is above".
  tree?: DriverTree;
  // The root's tenant, carried through native frames for the uploaded child that opens a tree below them (ADR 0040
  // section 7). Absent on a host with no principal provider and on a root that cannot compose.
  tenant?: string;
};
// The owners a verb's record pinned for its exact edges, by edge key. A record that is not a plain object of strings, one
// this core did not write, pins no one (ADR 0043).
const NO_PINS: ReadonlyMap<string, string> = new Map();
function pinsOf(raw: unknown): ReadonlyMap<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return NO_PINS;
  const entries = Object.entries(raw);
  return entries.every(([, v]) => typeof v === "string")
    ? new Map(entries as [string, string][])
    : NO_PINS;
}
// Tree limits are constants with no option (ADR 0010 section 3).
const MAX_DEPTH = 8;
const MAX_FANOUT = 16;

// The compose import of one invocation (ADR 0010 section 4). Every refusal it throws is recorded as the answer the
// frame's boundary gives it: the runner marks the pair `minted`, and `settle` alone would make it `500`.
function composeImport(
  ctx: VerbsCtx,
  rec: VerbRecord,
  eff: EffectiveGrants,
  record: Map<string, Settled>,
  at: Place,
  p: Principal,
  sink: VerbLog | undefined,
  stop: () => void,
  pins: ReadonlyMap<string, string>,
) {
  const refuse = (
    status: number,
    code: string,
    message: string,
    errors?: { detail: string }[],
    retryAfter?: number,
    failure?: Failure,
    own?: boolean,
  ) => {
    record.set(JSON.stringify([code, message]), {
      status,
      code,
      detail: message,
      ...(errors === undefined ? {} : { errors }),
      ...(retryAfter === undefined ? {} : { retryAfter }),
      ...(failure === undefined ? {} : { failure }),
      ...(own ? { own } : {}),
    });
    return { code, message };
  };
  // Built on the first call, so a verb that never composes pays nothing for its edges.
  let edges: Map<string, string> | undefined;
  const edgesOf = () => {
    const graph = rec.declarations.callGraph;
    // An edge kind other than `action` counts as `function` (ADR 0010 section 1).
    edges ??= new Map(
      Array.isArray(graph)
        ? graph.flatMap((e: { verb?: unknown; kind?: unknown }) =>
            typeof e?.verb === "string"
              ? [[e.verb, e.kind === "action" ? "action" : "function"] as const]
              : [],
          )
        : [],
    );
    return edges;
  };
  // Withheld before the declared edge: a verb denied compose learns nothing of which routes it declared.
  const check = (target: unknown) => {
    if (eff.withheld.compose) throw refuse(403, "forbidden", "the verb is not granted compose");
    // The target is parsed as an edge is, and never decoded; anything else cannot equal one (l.1182-1183).
    const t =
      typeof target === "string"
        ? concreteRoute(target, ctx.maxPathBytes, ctx.accessors)
        : undefined;
    const key = t && routeKey(t);
    const kind = key && edgesOf().get(key);
    if (!t || !key || !kind) {
      throw refuse(403, "not-declared", "the call is not a declared edge of this verb");
    }
    return { t, key, kind };
  };
  const unsupported = () => refuse(501, "unsupported-feature", "composition is not available here");
  // A component that imports compose on a host that does not grant it gets a synchronous import that never runs a child
  // (ADR 0010 section 6, ADR 0025 section 3); a script on such a host gets none.
  if (eff.compose === "stub") {
    return {
      invoke(target: unknown, ..._rest: unknown[]): Uint8Array {
        check(target);
        throw unsupported();
      },
    };
  }
  let admitted = 0;
  // An HTTP verb composes functions only, whatever its own kind (ADR 0011 section 9).
  const parentIsFn = rec.declarations.kind === "function" || eff.httpVerb !== undefined;
  return {
    async invoke(target: unknown, input: unknown, call: unknown): Promise<Uint8Array> {
      const { t, key, kind } = check(target);
      stop();
      const entry = performance.now();
      if (++admitted > MAX_FANOUT) {
        throw refuse(508, "composition-cycle", "the frame made too many composed calls");
      }
      const bytes = input instanceof Uint8Array ? input : new Uint8Array();
      if (bytes.length > MAX_INPUT) {
        throw refuse(413, "payload-too-large", "the composed call's input is too large");
      }
      // The import carries the time left on the parent's own deadline; anything else is no time at all.
      const left = (call as { remainingMs?: unknown } | null)?.remainingMs;
      // Never past the request deadline, whatever time the runner says the parent has left.
      const end = Math.min(
        entry + (typeof left === "number" && Number.isFinite(left) ? left : 0),
        ctx.dl.at,
      );
      const pinned = pins.get(key);
      const d = await runVerb(ctx, t, p, {
        ...(pinned === undefined ? {} : { pinned }),
        check: (c) =>
          // Optional for the same reason as the route's check: it runs before authority.
          c.declarations?.kind !== "function" && (parentIsFn || kind !== "action")
            ? problem(403, "forbidden-side-effect")
            : undefined,
        input: () => Promise.resolve(bytes),
        ...(sink ? { onLog: sink } : {}),
        at: {
          depth: at.depth + 1,
          ancestors: [...at.ancestors, key],
          ids: at.ids,
          own: at.own,
          lent: at.lent,
          by: at.by,
          writes: at.writes,
          ...(at.cell ? { cell: at.cell } : {}),
          ...(at.tree ? { tree: at.tree } : {}),
          ...(at.tenant === undefined ? {} : { tenant: at.tenant }),
        },
        admit: () =>
          at.ancestors.includes(key) || at.depth + 1 >= MAX_DEPTH
            ? problem(508, "composition-cycle")
            : end <= performance.now()
              ? treeTimeout(ctx)
              : undefined,
        until: end,
      });
      if (!(d instanceof Response)) {
        // A child's own 4xx is a refusal to its parent; its fields and type are dropped (ADR 0011 section 9).
        if (d.http && d.http.status >= 400) {
          const a = answered(d.http.status);
          throw refuse(a.status, a.code, `the verb answered ${d.http.status}`);
        }
        return d.output;
      }
      const b = (await d.json()) as {
        restact_code: string;
        detail?: string;
        errors?: unknown;
      };
      // Only the host's own quota refusal carries its dimensions up (ADR 0033 section 6); a verb cannot mint one, since
      // `settle` never gives a verb's code or detail an `errors`.
      const dims =
        d.status === 429 && b.restact_code === "quota" && Array.isArray(b.errors)
          ? b.errors.flatMap((e: unknown) =>
              typeof (e as { detail?: unknown })?.detail === "string"
                ? [{ detail: (e as { detail: string }).detail }]
                : [],
            )
          : undefined;
      // The child's own hint travels beside its answer, never in what it returned (ADR 0040 section 6), and its
      // runtime message stays with the host (ADR 0045): the calling verb gets the code and the fixed text.
      throw refuse(
        d.status,
        b.restact_code,
        b.detail ?? b.restact_code,
        dims,
        hints.get(d),
        failures.get(d),
        verbCodes.has(d),
      );
    },
  };
}

// What a root frame's 5xx says to the client (ADR 0023 section 5): whether the verb ran. `called` is whether the
// frame's driver call was made. An answer of the driver's own is built where its outcome is read, and is `done`.
type Progress = { called: boolean; done: boolean };

const INCOMPLETE = "the verb could not complete";

// A child's answer to its parent is a problem built from status, code, detail and errors alone; a native handler's
// retry hint crosses beside it, set by the core and read by the parent's compose import (ADR 0040 section 6).
const hints = new WeakMap<Response, number>();
// The failed verb behind an answer (ADR 0045 section 3), beside it as the hint is.
const failures = new WeakMap<Response, Failure>();
// An answer whose code a verb chose (ADR 0049 section 8): a composed parent cannot tell it from the host's refusal.
const verbCodes = new WeakSet<Response>();

// ADR 0045 section 4: the one place `restact_failure` is written, against the request's principal.
async function disclose(ctx: VerbsCtx, p: Principal, d: Response, f: Failure): Promise<Response> {
  const member = await failureMember(ctx, p, f);
  if (!member) return d;
  const body = (await d.json()) as object;
  return new Response(JSON.stringify({ ...body, restact_failure: member }), d);
}

async function withKind(d: Response, called: boolean): Promise<Response> {
  if (d.status !== 503 && d.status !== 504) return d;
  const b = (await d.clone().json()) as { detail?: unknown };
  const own = typeof b.detail === "string" ? b.detail : undefined;
  // The request deadline's own text already says writes may have landed, so it stays as it is.
  if (d.status === 504 && own === TIMEOUT_DETAIL) return d;
  const nothingRan = d.status === 503 && !called;
  const cause =
    own ??
    (d.status === 504 ? "the verb exceeded its time limit" : nothingRan ? NOT_STARTED : INCOMPLETE);
  const headers = new Headers(d.headers);
  // Only a 503 raised before the driver call is a retry the client may make as it is.
  if (nothingRan) headers.set("retry-after", retryAfterSeconds(undefined));
  return new Response(
    JSON.stringify({
      ...b,
      detail: withClause(cause, nothingRan ? NOTHING_RAN : MAY_HAVE_WRITTEN),
    }),
    { status: d.status, headers },
  );
}

// Steps 2, 5, 6, 7 and 8 of ADR 0009 section 2, shared by HTTP and core.invoke so they refuse alike. A composed frame
// answers its parent as it always has; the client's texts belong to the root.
async function runVerb(
  ctx: VerbsCtx,
  route: Route,
  p: Principal,
  o: Parameters<typeof runFrame>[3],
): Promise<Done> {
  const st: Progress = { called: false, done: false };
  if (o.at !== undefined) return runFrame(ctx, route, p, o, st);
  // The tree is the caller's, keyed by the root's verified principal alone (ADR 0036 section 2).
  const cell = o.slot?.cell ?? openCell(ctx.admission, p, ctx.dl.at);
  if (cell) o = { ...o, cell };
  // The root opens the tree's one log budget; composed frames draw on it through the sink composeImport hands them.
  const raw = o.onLog ?? ctx.log;
  const budget = raw ? logBudget(raw, ctx.maxTreeLogLines, ctx.maxTreeLogBytes) : undefined;
  let d: Done;
  try {
    d = await runFrame(ctx, route, p, budget ? { ...o, onLog: budget.sink } : o, st);
  } finally {
    // Before the caller sees the outcome, so the sink has the marker when invoke or the response resolves.
    budget?.finish({ route: logSafe(routeKey(route)), depth: 0 });
  }
  if (!(d instanceof Response)) return d;
  const failure = failures.get(d);
  // A failure is a 422 or a 500, which `withKind` leaves as it is.
  if (failure) return disclose(ctx, p, d, failure);
  return st.done ? d : withKind(d, st.called);
}

// One budget per invocation tree (ADR 0007); the first entry that does not fit closes it. Only "log" and "stderr"
// pass, rebuilt field by field, so a runner can neither forge the marker nor carry extra fields to the sink.
function logBudget(sink: VerbLog, maxLines: number, maxBytes: number) {
  let lines = 0;
  let bytes = 0;
  let closed = false;
  let settled = false;
  let lostLines = 0;
  let lostBytes = 0;
  const budgeted: VerbLog = (e, f) => {
    if (settled || (e.stream !== "log" && e.stream !== "stderr")) return;
    // UTF-8 length without a copy; a lone surrogate counts as U+FFFD, as it is sent.
    const n = utf8Length(e.line);
    if (!closed && lines + 1 <= maxLines && bytes + n <= maxBytes) {
      lines++;
      bytes += n;
      sink(
        {
          stream: e.stream,
          ...(typeof e.level === "string" ? { level: e.level } : {}),
          line: e.line,
          truncated: e.truncated,
        },
        f,
      );
      return;
    }
    closed = true;
    lostLines++;
    lostBytes += n;
  };
  return {
    sink: budgeted,
    finish(frame: { route: string; depth: number }) {
      // A line that arrives after the root settled is dropped and never reported.
      settled = true;
      if (lostLines === 0) return;
      try {
        sink(
          {
            stream: "dropped",
            line: `tree log budget exhausted: ${lostLines} lines (${lostBytes} bytes) dropped`,
            truncated: false,
            dropped: { lines: lostLines, bytes: lostBytes },
          },
          frame,
        );
      } catch {}
    },
  };
}

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (
      c >= 0xd800 &&
      c < 0xdc00 &&
      i + 1 < s.length &&
      (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

type FrameOpts = {
  // HTTP only: the method and request checks that sit between resolution and authority.
  check?: (rec: Pick<VerbRecord, "declarations">) => Response | undefined;
  // `refuse` charges each chunk of a body being read (ADR 0036 R6); a known input is charged after it is returned.
  input: (
    refuse?: (chunk: Uint8Array) => Response | undefined,
  ) => Promise<Uint8Array | Response | null>;
  // A root's declared Content-Length: checked and charged before any byte is read.
  declared?: number;
  // The root's tree admission, from runVerb; a child's is on its place.
  cell?: Cell;
  // A frame the caller already entered, which it also releases: the /mcp request's (ADR 0036 R10).
  slot?: Slot;
  onLog?: VerbLog;
  // A composed call: its place in the tree, and the step after `requires` that refuses a cycle, depth or an
  // exhausted tree and otherwise gives the wall limit to run under.
  at?: Place;
  admit?: () => Response | undefined;
  // The tree's deadline on the `performance.now()` clock; the child's limit is measured from it at the runner call.
  until?: number;
  // The root of an HTTP request only: every other frame sees the synthetic request.
  request?: { method: string; headers: Headers; url: URL };
  // The root of an HTTP action only (ADR 0029): where the claim it makes is left for the caller to settle.
  idem?: { held?: Held };
  // The root of a request or the MCP facet's call, the only entries a verify-gated verb takes (ADR 0032 section 8).
  hook?: Hook;
  // HTTP only: the refusal of a query parameter the verb does not take. Asked once the request is authorized and
  // admitted, and before a claim, so a caller who may not run the verb learns nothing of it.
  query?: (declared: readonly string[]) => Response | undefined;
  // Set when a bare object path dispatched to an accessor (ADR 0039): site checks then look up `:get` too.
  accessor?: AccessorName;
  // A composed call only: the owner the calling verb's record pinned for the edge that admitted it (ADR 0043). No root
  // entry sets it, so nothing a client sends can name one.
  pinned?: string;
};

// The frame's admission slot is released on every way the frame ends (ADR 0036 R3), by the core's own lifecycle and
// never on a driver's word.
async function runFrame(
  ctx: VerbsCtx,
  route: Route,
  caller: Principal,
  o: FrameOpts,
  st: Progress,
): Promise<Done> {
  const hold: { slot?: Slot } = {};
  try {
    return await frameBody(ctx, route, caller, o, st, hold);
  } finally {
    hold.slot?.release();
  }
}

// The attenuated principal a verb that runs as its owner holds (ADR 0038 section 5). It carries no full-authority mark.
const ownerPrincipal = (sub: string): Principal =>
  Object.freeze({
    sub,
    roles: Object.freeze([]),
    groups: Object.freeze([]),
    scopes: Object.freeze([]),
    claims: new Map<string, string>(),
  });

// What `check` reads of the server's `seal`, which has no stored record.
const SEAL_DECLARES = { declarations: { kind: "action" } } as const;

async function frameBody(
  ctx: VerbsCtx,
  route: Route,
  caller: Principal,
  o: FrameOpts,
  st: Progress,
  hold: { slot?: Slot },
): Promise<Done> {
  // `seal`'s input is a secret, so only its own HTTP request reaches it. Every other call is answered here, before
  // anything stored is read: the answer depends on the configuration alone, and no verb of the name runs.
  if (ctx.secrets && route.name === SEAL) {
    if (!sealServed(ctx.secrets, `/${route.pattern}`)) return notFound(ctx);
    // A composed call keeps Composition's side-effect refusal. MCP's kind check must not run.
    const early = o.at === undefined ? undefined : o.check?.(SEAL_DECLARES);
    return early ?? problem(403, "forbidden", PRIVATE(ctx), { detail: SEAL_CALL_DETAIL });
  }
  // The caller; the owner's attenuated principal for an opted-in verb; the anonymous principal for a verified delivery.
  let p = caller;
  // True while the frame runs as its owner, so the executor context records runsAs only for a frame that does.
  let asOwner = false;
  const rec = await resolve(ctx, route.pattern, route.name, route.head);
  if (rec instanceof Response) return rec;
  if (!rec) return notFound(ctx);
  // By the called address, not the definition's, so an inherited verb is covered too (ADR 0049 section 3).
  const covered = ctx.site?.covering(route.pattern, route.name, o.accessor);
  // Set only for a record the registry built (section 3); an uploaded verb takes none of the native branches.
  const nat = ctx.native?.entryOf(rec);
  let early: Response | undefined;
  try {
    early = o.check?.(rec);
  } catch {
    // A header getter that throws is a failed store read, and nothing runs.
    return unavailable(ctx.dl);
  }
  if (early) return early;
  // Steps 1 and 2 of a delivery come before the execute check, so a body over the bound is refused first and the
  // request is judged by size and route alone (ADR 0032 section 5). Without the option a gated verb stays held below.
  const wh = ctx.webhooks;
  const gated = wh !== undefined && verifyGated(rec);
  const root = o.at === undefined;
  let cell = o.at?.cell ?? o.cell;
  let slot = o.slot;
  let pre: Uint8Array | undefined;
  if (wh && gated && o.hook) {
    // A delivery's read is admitted after step 1's declared-length check and before its first byte, and charged
    // to the sender's key as the request's body is (ADR 0036 section 17).
    let charge: ((chunk: Uint8Array) => Response | undefined) | undefined;
    const readCell = cell;
    const admitRead =
      o.hook.req && readCell
        ? () => {
            const s = enter(readCell, o.declared ?? 0);
            if (typeof s === "string") {
              st.done = true;
              return refusalResponse(s, true);
            }
            slot = hold.slot = s;
            charge = chargedRead(s);
            return undefined;
          }
        : undefined;
    const r = await wh.verifier.preflight({
      request: o.hook.req ?? new Request("http://localhost/", { method: "POST" }),
      record: rec,
      path: route.pattern,
      dl: ctx.dl,
      ...(admitRead ? { admit: admitRead, refuse: (c: Uint8Array) => charge?.(c) } : {}),
    });
    if (r instanceof Response) {
      if (chargedRefusals.has(r)) st.done = true;
      return r;
    }
    pre = r.body;
  }
  const rules = parseVerbStored(rec.policy);
  if (!rules) return unavailable(ctx.dl);
  // A more specific definition the caller may not run is refused, never passed over for another (l.767-769).
  if (!admits(rules.execute, p, rec.owner)) {
    return refuseAnon(ctx, p) ?? problem(403, "forbidden", PRIVATE(ctx));
  }
  // A record whose declarations are not an object was not written by this core, so nothing of it runs (ADR 0025 section 7).
  // The first reads of the declarations, httpVerb included, sit in the try: a getter that throws is a failed store read
  // and is classified before the HTTP and verify holds, which would otherwise read a throw as gated.
  let decls: Record<string, unknown>;
  let optedIn: boolean;
  let runsAs: unknown;
  let runsAsBy: unknown;
  let codeBy: unknown;
  let codeFullAuthority: unknown;
  let pins = NO_PINS;
  // A composed child below a switch that does not switch itself runs with the owner's lent authority, so it must be
  // code that owner wrote with full authority (ADR 0038 section 6).
  const lentBelow = o.at?.lent === true;
  try {
    const d: unknown = rec.declarations;
    if (typeof d !== "object" || d === null || Array.isArray(d)) return problem(500, "internal");
    decls = d as Record<string, unknown>;
    void decls.httpVerb;
    runsAs = decls.runsAs;
    optedIn = runsAs !== undefined;
    if (optedIn) runsAsBy = decls.runsAsBy;
    if (optedIn || lentBelow) {
      codeBy = rec.codeBy;
      codeFullAuthority = rec.codeFullAuthority;
      // Only a frame whose children run on lent authority consults its pins.
      pins = pinsOf(rec.callOwners);
    }
  } catch {
    return unavailable(ctx.dl);
  }
  // Where the token is not advertised, as in a store shared with another host, the verb is held (H§http-features).
  if (isHttpVerb(rec) && !ctx.http) {
    return problem(
      501,
      "unsupported-feature",
      {},
      { detail: "the verb needs verb-http-handler, which this server does not run" },
    );
  }
  // Without the token a verify-gated verb is held as an HTTP verb on a host without the token is (ADR 0025 section 7).
  if (!wh && verifyGated(rec)) {
    return problem(
      501,
      "unsupported-feature",
      {},
      { detail: "the verb needs webhook-verification, which this server does not run" },
    );
  }
  // A record that carries the opt-in is held where the token is not advertised, after the execute check so a caller who
  // may not run the verb learns nothing of it (ADR 0038 section 1).
  if (optedIn && !ctx.features.includes(RUNS_AS_TOKEN)) {
    return problem(501, "unsupported-feature", {}, { detail: RUNS_AS_HELD });
  }
  // A record this core did not write, or one another writer changed so its owner is not who opted in or who wrote its
  // current code, never runs as that owner (ADR 0038 section 3).
  if (optedIn) {
    if (runsAs !== "owner") return problem(500, "internal");
    if (typeof rec.owner !== "string" || runsAsBy !== rec.owner || codeBy !== rec.owner) {
      return problem(503, "unavailable", {}, { detail: RUNS_AS_CANNOT });
    }
  }
  // After the execute check and before anything of the child runs. A child that switches to its owner is held to
  // section 3's rule above instead. A native verb is exempt because its registry is frozen at construction; the
  // registry decides this, never a stored field, so an upload shadowing a native verb is still checked.
  if (lentBelow && !optedIn && !nat) {
    // Before the writer check, so a delegated write to a shadow answers the refusal only the calling verb's owner can end
    // (ADR 0043). The lender's own verb, or the owner the calling verb's last save found at this edge, is the only reach.
    if (typeof rec.owner !== "string" || (rec.owner !== caller.sub && rec.owner !== o.pinned)) {
      return problem(503, "unavailable", {}, { detail: LENT_REACH });
    }
    if (typeof rec.owner !== "string" || codeBy !== rec.owner) {
      return problem(503, "unavailable", {}, { detail: LENT_CHILD_NOT_OWNER });
    }
    if (codeFullAuthority !== true) {
      return problem(403, "delegation-bound", {}, { detail: LENT_CHILD_DELEGATED });
    }
  }
  // After every check on lent authority, so a chain those refuse answers as it does without the option (ADR 0052).
  // The grants are read once per frame: every import below is built from them (ADR 0025).
  let eff: EffectiveGrants;
  try {
    eff = effectiveGrants(rec, ctx.grants);
    const read = { borrowsNothing: optedIn || gated, grants: eff };
    if (!mayBorrow(ctx, rec, p, nat !== undefined, read)) {
      return problem(403, "forbidden", PRIVATE(ctx), { detail: UNTRUSTED_AUTHOR });
    }
  } catch {
    return unavailable(ctx.dl);
  }
  // Before admission, the identity computation and the body read, and reading nothing at a write target: under a
  // scope a verb that runs as another principal may not write for the caller who bound itself to it (ADR 0038
  // section 7). A verify-gated root's delivery preflight (413, route 403, body read) has already run.
  if (optedIn && ctx.writeScope && rec.owner !== ctx.writeScope.by) {
    return problem(403, "forbidden", {}, { detail: OWNER_RUN_OUTSIDE_SCOPE });
  }
  // The entry gate: a composed call and core.invoke are no delivery (ADR 0032 section 8).
  if (gated && !o.hook) return problem(403, "forbidden", {}, { detail: WRONG_ROUTE });
  // After authority, the declarations 500, the 405 and the 400, and after both holds (H l.231-237).
  // Each member is read once; a getter that throws is a failed store read (503), never a rejection or a run.
  let declaredImports: unknown;
  let required: unknown;
  let declaredKind: unknown;
  let declaredCaps: unknown;
  try {
    declaredImports = decls.imports;
    required = decls.requiresFeatures;
    declaredKind = decls.kind;
    declaredCaps = decls.capabilities;
  } catch {
    return unavailable(ctx.dl);
  }
  if ((rec.lang === WASM) !== Array.isArray(declaredImports)) return problem(500, "internal");
  // After authority, so a caller who may not run the verb learns nothing of what it requires.
  if (Array.isArray(required) && required.some((t) => !ctx.features.includes(t as string))) {
    return problem(501, "unsupported-feature");
  }
  // After authority, so a caller who may not run the verb learns nothing of the names it declared (ADR 0011 section 5).
  // The synthetic request's URL is that of this frame's own route, with no query.
  let view: View = {
    method: declaredKind === "function" ? "GET" : "POST",
    fields: null,
    query: new Map(),
    base: `${ctx.publicBase}/act/${encodePath(`${route.pattern}:${route.name}`)}`,
  };
  // A component needs the driver and the store.
  const wasm = rec.lang === WASM ? ctx.wasm : undefined;
  if (rec.lang === WASM && !wasm) return problem(501, "unsupported-feature");
  const caps = declaredCaps as Parameters<typeof wasmLimits>[1] | undefined;
  // A script's memory limit is the runner's heap cap. Below the heap it holds only on a runner with heapCap, and only
  // as a whole number of bytes from 1 MiB, so any other record is refused rather than run on the full heap.
  const mem = wasm ? undefined : caps?.maxMemoryBytes;
  const capped = ctx.runner.heapCap === true;
  if (
    typeof mem === "number" &&
    !(mem >= HEAP) &&
    !(capped && Number.isInteger(mem) && mem >= MIN_HEAP)
  ) {
    return problem(
      501,
      "unsupported-feature",
      {},
      { detail: "the verb's memory limit is below what this server's runner can hold" },
    );
  }
  const heapBytes = capped && typeof mem === "number" ? Math.min(mem, HEAP) : undefined;
  const queryNames = eff.httpVerb?.requestQuery ?? [];
  // Only an HTTP verb reads the request (N11), so only its root frame takes the request's view.
  if (o.request && eff.httpVerb) {
    const sv = gated ? storedVerify(decls) : undefined;
    const v = entryView(
      ctx,
      eff.httpVerb,
      o.request.method,
      o.request.headers,
      typeof sv === "object" ? SCHEME_FIELDS[sv.scheme] : [],
    );
    if (v instanceof Response) return v;
    const { url } = o.request;
    const query = new Map<string, string[]>();
    for (const [name, value] of declaredPairs(url, queryNames)) {
      const all = query.get(name);
      if (all) all.push(value);
      else query.set(name, [value]);
    }
    view = { ...v, query, base: ctx.publicBase + url.pathname.slice(ctx.base.length) + url.search };
  }
  const wall = caps?.maxDurationSeconds;
  // A native verb's limit is the registered wallMs, exactly, and not the stored seconds it is shown as.
  const own = nat
    ? (nat.wallMs ?? DEFAULT_WALL_MS)
    : typeof wall === "number"
      ? Math.min(wall * 1000, MAX_WALL_MS)
      : DEFAULT_WALL_MS;
  const refused = o.admit?.();
  if (refused) return refused;
  // The target of a `prepare`, after every refusal that runs nothing and before the body is read (ADR 0049 section 7).
  const preparing = covered !== undefined && covered.prepares.length > 0;
  if (
    preparing &&
    (nat ||
      declaredKind !== "function" ||
      isHttpVerb(rec) ||
      optedIn ||
      !preparable(outputHeaders(contentTypeOf(rec))["content-type"] as string))
  ) {
    return resultRefused();
  }
  // After every refusal that runs nothing and before the body is read (ADR 0036 R8).
  if (o.declared !== undefined && o.declared > MAX_INPUT) return problem(413, "payload-too-large");
  if (!slot && cell) {
    const s = enter(cell, o.declared ?? 0);
    if (typeof s === "string") {
      if (root) st.done = true;
      return refusalResponse(s, root, cell);
    }
    slot = hold.slot = s;
  }
  // The execute check above already ran against the incoming principal. A verified delivery switches at step 9 below,
  // after its signature and claim.
  const delivery = wh !== undefined && gated && o.hook !== undefined && pre !== undefined;
  // A delivery's waits for its signature, which authorizes it.
  const stray = delivery ? undefined : o.query?.(queryNames);
  if (stray) return stray;
  // Before anything of an owner's authority is used, the authority an outer verb lent included; a delivery's waits for
  // its signature.
  const ownerStopped = async () => {
    const lender = optedIn ? (rec.owner as string) : lentBelow ? caller.sub : null;
    if (lender === null || !ctx.refuseSubject) return undefined;
    const a = await ctx.refuseSubject(lender, ctx.dl, o.until);
    return a === "no" ? undefined : problem(503, "unavailable", {}, { detail: OWNER_REFUSED });
  };
  // The owner's principal has nothing but the subject: no roles, groups, scopes or claims (P l.1757-1758).
  if (!delivery) {
    const stopped = await ownerStopped();
    if (stopped) return stopped;
  }
  if (optedIn && !delivery) {
    p = ownerPrincipal(rec.owner as string);
    asOwner = true;
  }
  // Steps 4 to 9 of a delivery: the signature, then the claim and the charge, then the run on the
  // verified bytes. The MCP facet carries no request, so its call stops at step 4 with the fields it lacks.
  let verified: Uint8Array | undefined;
  if (wh && gated && o.hook && pre) {
    const v = await wh.verifier.authenticate({
      request: o.hook.req ?? new Request("http://localhost/", { method: "POST" }),
      record: rec,
      path: route.pattern,
      dl: ctx.dl,
      body: pre,
    });
    if (v instanceof Response) return v;
    if (!o.hook.req) return problem(403, "forbidden", {}, { detail: WRONG_ROUTE });
    // The run is charged to the verb owner's webhook account now, after step 6 and before step 7's claim, in a tree of
    // its own that the verified bytes enter; the read's tree is released once the run's is held (ADR 0036 section 17).
    if (rec.owner === null) return problem(503, "unavailable");
    const ownerCell = openOwnerCell(ctx.admission, rec.owner, ctx.dl.at);
    if (ownerCell) {
      const s = enter(ownerCell, v.body.length);
      if (typeof s === "string") {
        st.done = true;
        return refusalResponse(s, true, ownerCell);
      }
      hold.slot?.release();
      slot = hold.slot = s;
      cell = ownerCell;
    }
    // No scheme signs the query, so a parameter is nothing the sender vouched for. Before the claim, so the same
    // delivery without it still runs.
    const unsigned = o.query?.(queryNames);
    if (unsigned) return unsigned;
    // Before the claim, so the sender's next try is judged again.
    const stopped = await ownerStopped();
    if (stopped) return stopped;
    const answer = await admitDelivery(wh, ctx.dl, rec, v, o.hook);
    if (answer) return answer;
    // The verb's owner when it opted in, else anonymous. The caller-tree tenant stays anonymous either way.
    if (optedIn) {
      p = ownerPrincipal(rec.owner as string);
      asOwner = true;
    } else {
      p = ANONYMOUS;
      asOwner = false;
    }
    verified = v.body;
  }
  const key = routeKey(route);
  const at = o.at ?? {
    depth: 0,
    ancestors: [key],
    ids: new Map(),
    own: true,
    lent: false,
    by: caller,
    writes: { n: 0 },
    ...(cell ? { cell } : {}),
  };
  // The frame's principal is the caller, the owner for an opted-in verb, or anonymous for a delivery. The chain stays
  // own only while that principal is its verb's owner; a child of another owner breaks it for itself and below.
  // A native frame never counts as owned, whatever its owner, so the chain breaks at it (ADR 0040 section 12).
  const ownChain = !nat && at.own && p.sub !== null && p.sub === rec.owner;
  // Never for a native frame: its handler holds the real principal, so a view would be work with no reader.
  // After admit, so a refused frame pays no HMAC, and before the deadline is measured, so the computation counts
  // against the tree. A record or key this core cannot use is a host fault and nothing runs.
  let identity: ReturnType<typeof identityImport> | undefined;
  if (!nat && eff.identity === "full" && ctx.identity) {
    try {
      identity = identityImport(await frameView(ctx.identity, p, rec.owner, at.ids));
    } catch {
      return problem(500, "internal");
    }
  }
  // A root takes the request's deadline as its tree deadline (#240); a child's is set by its parent.
  const until = o.until ?? ctx.dl.at;
  // Not a const: a component's call lets go of it (below), so the frame the driver builds is the only copy it holds.
  // An adopted slot's bytes are the request's, already counted.
  const owned = slot !== undefined && slot === hold.slot;
  let input = verified ?? (await o.input(owned ? chargedRead(slot) : undefined));
  if (input instanceof Response) {
    // A charged read's refusal already says nothing ran; a root labels no answer twice.
    if (root && chargedRefusals.has(input)) st.done = true;
    return input;
  }
  if (input === null) return problem(413, "payload-too-large");
  if (owned && slot) {
    const r = slot.need(input.length);
    if (r) {
      if (root) st.done = true;
      return refusalResponse(r, root, slot?.cell);
    }
  }
  // After every refusal that does not run and before the driver call (ADR 0029 section 3). The anonymous principal and
  // every frame but the HTTP root never reach it, so a key there is ignored.
  // Scoped to the request's principal: the owner's subject would replay one caller's result to another (P l.809-821).
  if (o.idem && ctx.idempotency && o.request && !gated && caller.sub !== null) {
    const c = await claimKey(
      ctx.idempotency,
      ctx.dl,
      caller.sub,
      routeKey(route),
      o.request,
      input,
      declaredPairs(o.request.url, queryNames),
    );
    if (c !== undefined) {
      if ("held" in c) o.idem.held = c.held;
      else {
        // A stored answer is the verb's own and goes out as it was sent.
        if (c.replay) {
          verbOwn.add(c.answer);
          // The replay carries the original's scope, whatever this request sent (P l.1844-1845, ADR 0035 section 6); a record without the field
          // reads as unscoped.
          if (ctx.applied) ctx.applied.text = c.answer.headers.get(WRITE_SCOPE_HEADER);
        }
        return c.answer;
      }
    }
  }
  // Preparation takes from the same wall limit as the guest and the checks (ADR 0049 section 6).
  let prepared: Prepared | undefined;
  let limit = own;
  if (preparing) {
    const began = performance.now();
    const made = await prepare(ctx, covered, {
      route: key,
      caller: at.by,
      ms: Math.min(own, until - began),
      cap: MAX_INPUT,
      late: () => treeTimeout(ctx),
    });
    if (made instanceof Response) return made;
    prepared = made;
    if (made.input) {
      const r = slot?.need(made.input.length);
      if (r) {
        if (root) st.done = true;
        return refusalResponse(r, root, slot?.cell);
      }
      input = made.input;
    }
    limit = own - (performance.now() - began);
  }
  const source = wasm ? "" : utf8(rec.code);
  if (source === undefined) return problem(500, "internal");
  // A root's tenant, before the deadline is measured: its digest may await, and the deadline must be the last thing taken.
  // A failed digest is held until the try below, where it ends as host-error like any other driver-side fault.
  let tenant: string | undefined;
  let tenantFailed = false;
  // A native root computes it only when a child can run: composition is granted and an edge is declared (ADR 0040
  // section 7). Any other native root makes no driver call below it, so the digest would be work with no reader.
  const canCompose =
    nat !== undefined &&
    eff.compose === "full" &&
    Array.isArray(decls.callGraph) &&
    decls.callGraph.length > 0;
  if (!o.at && (!nat || canCompose)) {
    try {
      // The request's principal, not the run-as one: authority switches to the owner, cost does not (ADR 0038). A verified
      // delivery has no requester left, so it takes the anonymous bucket whoever sent it.
      tenant = await tenantOf(ctx.keyed, verified !== undefined ? null : caller.sub);
    } catch {
      tenantFailed = true;
    }
  }
  // Measured last, so no frame outlives the tree (ADR 0010 section 3).
  const deadlineMs = Math.min(limit, until - performance.now());
  if (deadlineMs <= 0) return treeTimeout(ctx);

  const sink = o.onLog ?? ctx.log;
  const frame = { route: logSafe(key), depth: at.depth };
  const record = new Map<string, Settled>();
  const place: Place = {
    ...at,
    own: ownChain,
    lent: at.lent || asOwner,
    ...(tenant === undefined ? {} : { tenant }),
  };
  // A result is judged before any commit (ADR 0049 sections 4 and 6). Judging may run past the frame's limit by the
  // site's extra time, never past the tree; a frame that was judged commits on the same bound.
  let extra = 0;
  const judgingEnd = (end: number) => Math.min(end + extra, until);
  const judging = (end: number) => {
    extra = ctx.siteCheckTimeMs;
    return {
      route: key,
      caller: at.by,
      signal: ctx.dl.signal,
      cap: MAX_INPUT,
      end: judgingEnd(end),
      late: () => treeTimeout(ctx),
    };
  };
  // An HTTP verb's answer is a response, whatever the verb's kind. A result no hook judges gets no extra time.
  const judged = (output: Uint8Array, end: number, h?: HttpOutcome) => {
    const plainKind = declaredKind === "action" ? ("action" as const) : ("function" as const);
    if (!covered || hooksFor(covered, h ? "response" : plainKind).length === 0) return undefined;
    const sent = outputHeaders(h?.contentType ?? contentTypeOf(rec));
    const kind = h
      ? { kind: "response" as const, status: h.status, headers: verbHeaders(h, sent) }
      : { kind: plainKind };
    const mediaType = sent["content-type"] as string;
    return judge(covered, { ...judging(end), ...kind, mediaType, output }, prepared);
  };
  // What an error the verb raised or let out, or a refused setter, is answered as: a check's answer in its place, else
  // the error itself, with fixed text on a `prepare` route (section 8). A refusal in its place keeps the failure, and
  // `disclose` decides who reads it.
  const judgedError = async (s: Settled, end: number): Promise<Settled | Response> => {
    if (!covered) return s;
    const r = await judge(covered, {
      ...judging(end),
      kind: "error",
      code: s.code,
      message: s.detail,
    });
    if (!r) return preparing ? preparedError(s) : s;
    if (r.status === 422 && s.failure) failures.set(r, s.failure);
    return r;
  };
  if (nat) {
    // A failed digest ends like a driver-side fault, before the cap is taken or the handler called.
    if (tenantFailed) {
      return settledAnswer(
        ctx,
        o,
        p,
        st,
        settle({ code: "host-error", message: "", minted: true }, false),
        {},
        at.writes.n,
      );
    }
    let end = 0;
    const objects = objectImport(
      ctx,
      rec,
      eff,
      record,
      route.pattern,
      p,
      () => judgingEnd(end),
      false,
      at.writes,
    );
    // The handler holds the only reference to the input once it is called.
    const given = input;
    input = null;
    const composer =
      eff.compose === "full"
        ? composeImport(ctx, rec, eff, record, place, p, sink, objects.stop, NO_PINS)
        : undefined;
    let actionSettled: (() => void) | undefined;
    const run = startNative({
      entry: nat,
      dl: ctx.dl,
      principal: p,
      input: given,
      path: route.pattern === "" ? [] : route.pattern.split("/"),
      imports: objects.imports as Record<string, unknown>,
      record,
      identity: ctx.identity !== undefined,
      webhooks: ctx.webhooks !== undefined,
      checked: ctx.site !== undefined,
      own,
      until,
      root,
      maxOutput: MAX_INPUT,
      ...(composer
        ? {
            compose: (route: string, bytes: Uint8Array | undefined, remainingMs: number) =>
              Promise.resolve(composer.invoke(route, bytes, { remainingMs })),
          }
        : {}),
      ...(sink
        ? {
            sink: (e: VerbLogEntry) => {
              sink(e, frame);
            },
          }
        : {}),
      onCall(frameEnd) {
        end = frameEnd;
        // Set with the call: a refusal after this point may have run the verb.
        st.called = true;
        // The core cannot see what an action writes to the host's state, so its call counts as a write.
        if (decls.kind === "action") {
          at.writes.n++;
          // A composed action may write through the host's store while its parent holds a usage reading.
          if (!root) actionSettled = startDirect(at.writes);
        }
      },
      onSettle: () => actionSettled?.(),
    });
    if (run.kind === "full") {
      // The cap's refusal runs nothing: a root says so, a parent that passes it up labels it itself.
      if (root) st.done = true;
      return problem(
        503,
        "unavailable",
        {},
        { detail: root ? withClause(NATIVE_FULL, NOTHING_RAN) : NATIVE_FULL },
      );
    }
    if (run.kind === "expired") return treeTimeout(ctx);
    const r = await run.result;
    // Section 6: a lost read or an ended frame outranks every outcome, then the handler's.
    const lost = objects.lostAnswer();
    if (lost) return lost;
    if (r.kind === "timeout") {
      return r.request
        ? requestTimeout()
        : settledAnswer(
            ctx,
            o,
            p,
            st,
            { status: 504, code: "timeout", detail: "the verb exceeded its time limit" },
            undefined,
            at.writes.n,
          );
    }
    if (r.kind === "settled") {
      const s = r.raised && covered ? await judgedError(r.s, end) : r.s;
      return s instanceof Response ? s : settledAnswer(ctx, o, p, st, s, undefined, at.writes.n);
    }
    const rejected = covered ? await judged(r.value, end) : undefined;
    if (rejected) return rejected;
    if (objects.pending() && performance.now() >= until) return treeTimeout(ctx);
    const refusedCommit = await objects.commit();
    if (refusedCommit) return refusedCommit;
    return { rec, output: r.value };
  }
  const fr = httpFrame(ctx, rec, eff, view, record);
  // The frame's deadline starts at the runner call, so a component's build does not use it up.
  let frameEnd = performance.now() + deadlineMs;
  const objects = objectImport(
    ctx,
    rec,
    eff,
    record,
    route.pattern,
    p,
    () => judgingEnd(frameEnd),
    ownChain,
    at.writes,
  );
  // One id for the frame's driver call, so an operator's executor event names this route, owner and caller.
  let exec: ReturnType<typeof ctx.executors.begin> | undefined;
  let out: Awaited<ReturnType<typeof ctx.runner.invoke>>;
  let threw = false;
  // A throwing log sink must not fail the verb; the budget's wrapper sits in front of it and may throw too.
  const onLog = sink
    ? {
        onLog: (e: VerbLogEntry) => {
          try {
            sink(e, frame);
          } catch {}
        },
      }
    : {};
  // Its tree is filled in once the frame's call id exists; the compose import reads it when a call is made.
  const compose = composeImport(ctx, rec, eff, record, place, p, sink, objects.stop, pins);
  // Each `none` binding is left out, so the runner's stand-in refuses the call (ADR 0025 section 3).
  const imports = {
    ...(eff.compose === "none" ? {} : { compose }),
    ...(eff.object === "none" ? {} : { object: objects.imports }),
    ...(identity ? { identity } : {}),
    ...fr.imports,
  };
  try {
    if (tenantFailed) throw new Error("tenant digest failed");
    exec = ctx.executors.begin({
      route: frame.route,
      depth: at.depth,
      owner: rec.owner,
      caller: at.by.sub,
      ...(asOwner ? { runsAs: "owner" as const } : {}),
    });
    // A frame with no uploaded frame above it opens a driver tree: its token is its own call id and its tenant the
    // root's. A webhook run is anonymous once verified, so its tenant is the anonymous bucket (admission still charges
    // the owner's webhook account). Below an uploaded frame the call joins that frame's tree, marked nested.
    const below = place.tree !== undefined;
    place.tree ??= treeOf(exec.id, place.tenant);
    const tree = optionOf(place.tree, below);
    if (wasm) {
      let built: Awaited<ReturnType<typeof artifactOf>> | undefined = await artifactOf(
        { ...ctx, wasm },
        rec,
        until,
        o.at === undefined,
        slot,
        tree,
      );
      if (built instanceof Response) {
        if (ranOrNot.has(built)) st.done = true;
        return built;
      }
      // A component's artifact is held for the call's life beside its input (ADR 0036 R6).
      const over = slot?.charge(built.art.length);
      if (over) {
        if (root) st.done = true;
        return refusalResponse(over, root, slot?.cell);
      }
      const sha = built.sha;
      // The artifact read, rebuild and put count against the tree: measured again so no frame outlives it.
      const left = Math.min(limit, until - performance.now());
      if (left <= 0) return treeTimeout(ctx);
      frameEnd = performance.now() + left;
      const lim = wasmLimits({ ...ctx, wasm }, caps ?? {});
      // The driver builds its frame from these two and keeps neither (#195). They go through an array that is emptied
      // at the call, so no register or variable of this frame holds the input or the artifact while the run is on.
      const args: Parameters<typeof wasm.driver.invoke>[number][] = [
        built.art,
        input,
        {
          expectedSha256: sha,
          fuel: lim.maxComputeUnits,
          memoryBytes: lim.maxMemoryBytes,
          deadlineMs: left,
          signal: ctx.dl.signal,
          correlationId: exec.id,
          ...tree,
          imports,
          ...(fr.isHttp ? { http: true } : {}),
          ...onLog,
        },
      ];
      built = undefined;
      input = null;
      // Set just before the call: a refusal after this point may have run the verb.
      st.called = true;
      const pending = Reflect.apply(wasm.driver.invoke, wasm.driver, args) as ReturnType<
        typeof wasm.driver.invoke
      >;
      args.length = 0;
      out = await pending;
    } else {
      st.called = true;
      out = await ctx.runner.invoke(source, input, {
        deadlineMs,
        signal: ctx.dl.signal,
        correlationId: exec.id,
        ...tree,
        ...(fr.isHttp ? { http: true } : {}),
        ...(heapBytes === undefined ? {} : { heapBytes }),
        imports,
        ...onLog,
      });
    }
  } catch {
    threw = true;
    out = { ok: false, error: { code: "host-error", message: "", minted: true } };
  } finally {
    exec?.end();
  }
  // The runner is host-supplied: an outcome of the wrong shape is a host fault, never a throw.
  const e = out.ok
    ? undefined
    : (out.error as
        | { code?: unknown; message?: unknown; minted?: unknown; retryAfterMs?: unknown }
        | undefined);
  // A failed read (ADR 0013 section 5) or an ended frame (ADR 0018 section 9) outranks every other outcome.
  const lost = objects.lostAnswer();
  if (lost) return lost;
  // A runner that rejects when the signal aborts, as fetch does, is the deadline's answer too.
  if (threw && ctx.dl.expired()) return requestTimeout();
  // ADR 0011 section 4: a trap, a limit or a runner failure outranks a refused setter; otherwise the first refusal
  // is the answer, whatever the verb returned.
  const hard =
    !out.ok &&
    (typeof e?.code !== "string" ||
      typeof e.message !== "string" ||
      (e.minted === true &&
        HARD.has(e.code) &&
        // A child's failure passed up is the verb's own outcome, not the frame's.
        !record.has(JSON.stringify([e.code, e.message]))));
  // A trap the verb's own call recorded decides first, whatever it returned; it is set before the deadline.
  if (fr.st.trap !== undefined) {
    return problem(500, "trap", {}, { detail: fr.st.trap });
  }
  // A setter or response the host refused is an error like a raised one.
  const unsendable = async (detail: string) => {
    const x = await judgedError({ status: 500, code: "invalid-verb-response", detail }, frameEnd);
    return x instanceof Response
      ? x
      : problem(500, "invalid-verb-response", {}, { detail: x.detail });
  };
  if (fr.st.refused !== undefined && !hard) return unsendable(fr.st.refused);
  if (out.ok) {
    // An HTTP verb commits only below 400, and a Response drops the buffer (H§http-commit).
    const h = fr.isHttp ? fr.outcome(out.value.length) : undefined;
    if (h !== undefined && "refused" in h) return unsendable(h.refused);
    // Judged once, before the return at 400 or more and before the commit (ADR 0049 sections 4 and 12).
    const rejected = covered ? await judged(out.value, frameEnd, h) : undefined;
    if (rejected) return rejected;
    if (h !== undefined && h.status >= 400)
      return {
        rec,
        output: out.value,
        http: h,
        requestHeaders: eff.httpVerb?.requestHeaders ?? [],
      };
    // Before the output goes anywhere: a refused commit is the frame's answer and the output is dropped.
    // A frame past the tree's deadline, a root included, commits nothing (#240).
    if (objects.pending() && performance.now() >= until) return treeTimeout(ctx);
    // A delivery's claim settles on what the commit reports (ADR 0032 section 6): complete is accept; refused or cut
    // short is accept only where a write it issued may have landed.
    let refusedCommit: Response | undefined;
    let complete = false;
    try {
      refusedCommit = await objects.commit();
      complete = refusedCommit === undefined;
    } finally {
      if (o.hook) o.hook.accept = complete || objects.mayHaveLanded();
    }
    if (refusedCommit) return refusedCommit;
    return h === undefined
      ? { rec, output: out.value }
      : { rec, output: out.value, http: h, requestHeaders: eff.httpVerb?.requestHeaders ?? [] };
  }
  const shaped = typeof e?.code === "string" && typeof e.message === "string";
  // The root's own recorded refusals: a child's refusal passed up is not the driver's word about this frame.
  const recorded =
    shaped && e.minted === true ? record.get(JSON.stringify([e.code, e.message])) : undefined;
  const s =
    recorded ||
    (shaped
      ? settle(
          { code: e.code as string, message: e.message as string, minted: e.minted === true },
          !wasm,
          ctx.webhooks !== undefined,
          ctx.site !== undefined,
        )
      : settle({ code: "host-error", message: "", minted: true }, false));
  if (s.raised !== undefined) s.failure = failureOf(rec, s.raised, place.lent);
  // A failure of the frame itself skips the checks, as does any other code the driver minted and no import recorded,
  // but for the two that name what the verb did (ADR 0049 section 8).
  const ofFrame =
    !shaped ||
    (e.minted === true &&
      !recorded &&
      e.code !== "invalid-verb-response" &&
      e.code !== "unsupported-feature");
  const answerAs = ofFrame || !covered ? s : await judgedError(s, frameEnd);
  if (answerAs instanceof Response) return answerAs;
  // Only an outcome the driver minted, and not a recorded child refusal, may claim that nothing ran.
  return settledAnswer(
    ctx,
    o,
    p,
    st,
    answerAs,
    shaped && e.minted === true && !recorded ? e : undefined,
    at.writes.n,
  );
}

// The failed verb's header fields, or nothing where one cannot be read: no member is then sent.
function failureOf(rec: VerbRecord, message: string, lent: boolean): Failure | undefined {
  try {
    const { pattern, name, owner, policy, declarations } = rec;
    const verb = { pattern, name, owner, declarations, ...(policy ? { policy } : {}) };
    return { message, lent, verb };
  } catch {
    return undefined;
  }
}

// What a root or a child answers for a settled failure (ADR 0009 section 5, ADR 0023 section 5), shared by a driver's
// outcome and a native handler's.
function settledAnswer(
  ctx: VerbsCtx,
  o: FrameOpts,
  p: Principal,
  st: Progress,
  s: Settled,
  fresh: { retryAfterMs?: unknown } | undefined,
  writes: number,
): Response {
  // A runner that stopped at the request deadline (a queued or running call its signal ended) is the deadline's 504.
  if (s.code === "timeout" && ctx.dl.expired()) return requestTimeout();
  // Only a child refusing the anonymous principal reaches a root as 401, and it carries the challenge.
  if (s.status === 401) return refuseAnon(ctx, p) ?? problem(401, s.code, {}, { detail: s.detail });
  if (o.at === undefined) {
    const a = clientAnswer(s, fresh, writes);
    if (a) {
      st.done = true;
      return problem(s.status, s.code, a.headers, { detail: a.detail });
    }
  }
  const answer = problem(
    s.status,
    s.code,
    {},
    { detail: s.detail, ...(s.errors === undefined ? {} : { errors: s.errors }) },
  );
  if (s.retryAfter !== undefined) hints.set(answer, s.retryAfter);
  if (s.failure) failures.set(answer, s.failure);
  if (s.own) verbCodes.add(answer);
  return answer;
}

const HARD = new Set([
  "trap",
  "timeout",
  "cpu-budget",
  "memory-limit",
  "unavailable",
  "host-error",
  "internal",
]);

export const contentTypeOf = (rec: VerbRecord) =>
  typeof rec.declarations.produces === "string"
    ? rec.declarations.produces
    : "application/octet-stream";

// The input leaves its holder with the one call to the returned function, so a component's call is the only owner of
// it while the run is on (#195). The caller's own argument is the one reference this cannot clear.
export type Input = () => Promise<Uint8Array | null>;
export function handOver(held: Uint8Array | null): Input {
  return () => {
    const i = held;
    held = null;
    return Promise.resolve(i === null || i.length > MAX_INPUT ? null : i);
  };
}

export async function invokeRoute(
  ctx: VerbsCtx,
  route: Route,
  input: Input,
  p: Principal,
  onLog?: VerbLog,
): Promise<InvokeResult> {
  const d = await runVerb(ctx, route, p, {
    input,
    ...(onLog ? { onLog } : {}),
  });
  if (!(d instanceof Response)) {
    if (d.http && d.http.status >= 400) {
      return {
        ok: false,
        status: d.http.status,
        code: answered(d.http.status).code,
        detail: `the verb answered ${d.http.status}`,
      };
    }
    return {
      ok: true,
      output: d.output,
      contentType: d.http?.contentType ?? contentTypeOf(d.rec),
      ...(d.http ? { status: d.http.status } : {}),
    };
  }
  const b = (await d.json()) as {
    restact_code: string;
    detail?: string;
    restact_failure?: Extract<InvokeResult, { ok: false }>["failure"];
  };
  return {
    ok: false,
    status: d.status,
    code: b.restact_code,
    ...(b.detail === undefined ? {} : { detail: b.detail }),
    ...(b.restact_failure === undefined ? {} : { failure: b.restact_failure }),
  };
}

// The MCP facet's entry: the inner invoke path with no HTTP request, so every frame sees the synthetic one. The kind
// the tool calls stands where HTTP has the method. A refusal carries the verb as it does on `serveVerb`.
export async function facetInvoke(
  ctx: VerbsCtx,
  route: Route,
  kind: "function" | "action",
  input: Input,
  p: Principal,
  slot?: Slot,
): Promise<Response | Ran> {
  // The facet's call carries no request, so a verify-gated verb meets steps 1 to 4 and no more (ADR 0032 section 8).
  const d = await runVerb(ctx, route, p, {
    input,
    hook: {},
    ...(slot ? { slot } : {}),
    check(rec) {
      // Read as HTTP's method check reads it, and decided at the same step: before authority.
      const fn = rec.declarations?.kind === "function";
      if (fn === (kind === "function")) return;
      const detail = fn
        ? "this verb is a function; call it with call_function"
        : "this verb is an action; call it with call_action";
      return problem(405, "method-not-allowed", {}, { detail });
    },
  });
  return d instanceof Response ? tagged(d, `:${route.name}`) : d;
}

// Every problem the core builds on a verb path names the verb, and the property on a property path (draft
// l.1658-1660). A 2xx is the verb's own output, which may be problem+json and is never parsed.
export const verbTag = (r: { name: string; prop?: string }) =>
  r.prop === undefined ? `:${r.name}` : `:${r.name}/${r.prop}`;

// The Responses that are an HTTP verb's own answer. ADR 0011 section 7: it is never Problem Details, so `tagged`
// leaves it alone, whatever its status and body.
const verbOwn = new WeakSet<Response>();

export async function tagged(res: Response, tag: string): Promise<Response> {
  if (
    verbOwn.has(res) ||
    res.ok ||
    !res.headers.get("content-type")?.startsWith("application/problem+json")
  )
    return res;
  const body = (await res.json()) as object;
  return new Response(JSON.stringify({ ...body, restact_verb: tag }), res);
}

const bad = (detail: string) => problem(400, "invalid-input", {}, { detail });

// The `input` parameter as bytes, form-decoded; a Response when it is not usable (draft l.689-698).
// application/x-www-form-urlencoded percent-decoding to bytes: `%XX` with two hex digits is a byte, anything else,
// a bare `%` included, stays as written (WHATWG URL, urlencoded parsing). `+` was already turned into a space.
function formBytes(s: string): Uint8Array {
  const raw = new TextEncoder().encode(s);
  const out: number[] = [];
  const hex = (b: number | undefined) =>
    b !== undefined &&
    ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66));
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i] as number;
    if (b === 0x25 && hex(raw[i + 1]) && hex(raw[i + 2])) {
      out.push(
        Number.parseInt(String.fromCharCode(raw[i + 1] as number, raw[i + 2] as number), 16),
      );
      i += 2;
    } else out.push(b);
  }
  return new Uint8Array(out);
}

function queryInput(url: URL): Uint8Array | Response {
  const vals = url.search
    .slice(1)
    .split("&")
    .map((kv) => kv.replace(/\+/g, " ").split(/=(.*)/s))
    .filter(([k]) => {
      try {
        return decodeURIComponent(k ?? "") === "input";
      } catch {
        return false;
      }
    })
    .map(([, v]) => v ?? "");
  if (vals.length > 1) return bad("parameter input is repeated");
  const bytes = formBytes(vals[0] ?? "");
  return utf8(bytes) === undefined ? bad("parameter input is not UTF-8") : bytes;
}

// Every answer to a GET or HEAD on a verb path is private to the caller, a refusal included (l.671-676), and so is
// every answer of an address a site check covers (ADR 0049 section 4).
// `accessor` is set when a bare object path dispatched here (ADR 0039): the method rule is the accessor's, and the
// request is no delivery and takes no idempotency key.
export async function serveInvoke(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  route: Route,
  accessor?: AccessorName,
): Promise<Response> {
  const res = await answer(ctx, req, p, route, accessor);
  const read = req.method === "GET" || req.method === "HEAD";
  if (
    res.headers.has("cache-control") ||
    (!read && !ctx.site?.covering(route.pattern, route.name, accessor))
  )
    return res;
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "private");
  if (read) out.headers.set("vary", ctx.vary);
  return out;
}

async function answer(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  route: Route,
  accessor?: AccessorName,
): Promise<Response> {
  const idem: { held?: Held; settled?: true } = {};
  const hook: Hook = { req };
  try {
    return await answerInner(ctx, req, p, route, idem, hook, accessor);
  } finally {
    // Every outcome but a committed success gives the claim back (ADR 0029 section 4).
    if (idem.held && !idem.settled && ctx.idempotency)
      await releaseClaim(ctx.idempotency, idem.held);
    // A delivery's claim is accepted only where the verb committed or a write may have landed (ADR 0032 section 6).
    if (hook.held && ctx.webhooks) {
      await (hook.accept
        ? acceptClaim(ctx.webhooks, hook.held, "webhook")
        : releaseClaim(ctx.webhooks, hook.held, undefined, "webhook"));
    }
  }
}

async function answerInner(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  route: Route,
  idem: { held?: Held; settled?: true },
  hook: Hook,
  accessor?: AccessorName,
): Promise<Response> {
  const m = req.method;
  const get = m === "GET" || m === "HEAD";
  const url = new URL(req.url);
  // The other methods run nothing here, so they keep their 405 and OPTIONS reads no query.
  const reserved = get || m === "POST" ? refuseReserved(url) : undefined;
  if (reserved) return reserved;
  let query: Uint8Array = new Uint8Array();
  if (get) {
    const q = queryInput(url);
    if (q instanceof Response) return q;
    query = q;
    // The Fetch standard gives a GET no body, so only the header fields that announce one can be seen; running
    // without it would drop input the client sent (l.693-697).
    const len = req.headers.get("content-length");
    if ((len !== null && len.trim() !== "0") || req.headers.has("transfer-encoding")) {
      return bad("a GET or HEAD carries no content; send the input as ?input=");
    }
  }
  const len = req.headers.get("content-length")?.trim();
  const declared = !get && len !== undefined && /^\d{1,15}$/.test(len) ? Number(len) : undefined;
  // Fixed, so it says nothing of the verb; a read-only store serves neither request it names.
  const signpost = m === "PUT" && !accessor && ctx.verbsWritable;
  const putHint = signpost ? { detail: CREATE_OR_EDIT } : {};
  const d = await runVerb(ctx, route, p, {
    request: { method: m, headers: req.headers, url },
    ...(declared === undefined ? {} : { declared }),
    // POST only: GET and HEAD ignore the key (ADR 0029 section 2).
    ...(get || accessor ? {} : { idem, hook }),
    ...(accessor ? { accessor } : {}),
    // By the method, which `check` holds to the verb's kind.
    query: (declared) => refuseUnknown(url, get ? "function" : "action", declared),
    check(rec) {
      // Before authority, so a record stored with null declarations reads as an action and meets the authority refusal.
      const fn = rec.declarations?.kind === "function";
      // A record another writer stored under an accessor name with the other kind never runs, and no other accessor
      // runs in its place (ADR 0039 section 5).
      if (accessor && fn !== (ACCESSOR_KIND[accessor] === "function"))
        return problem(500, "internal");
      const allow = fn ? "GET, HEAD, OPTIONS" : "POST, OPTIONS";
      if (!accessor) {
        if (m === "OPTIONS") return new Response(null, { status: 204, headers: { allow } });
        if (get !== fn || (!get && m !== "POST"))
          return problem(405, "method-not-allowed", { allow }, putHint);
      }
      if (!get && (req.headers.has("if-match") || req.headers.has("if-none-match"))) {
        return bad("an action takes no If-Match or If-None-Match");
      }
    },
    input: (refuse) =>
      get
        ? Promise.resolve(query.length > MAX_INPUT ? null : query)
        : readBytes(req, MAX_INPUT, ctx.dl, refuse),
  });
  // A PUT runs nothing, so its 404 is a route that selects no verb.
  if (d instanceof Response) {
    return signpost && d.status === 404 ? notFound(ctx, CREATE_OR_EDIT) : d;
  }
  // Only a committed success is stored: a plain action's output, or an HTTP verb's status below 400 (its writes committed
  // before the frame returned).
  const keep = async (res: Response, bytes: Uint8Array) => {
    if (!idem.held || !ctx.idempotency) return res;
    idem.settled = true;
    // Stored as the client sees it, so a replay can read the original's scope back from the record.
    applyScope(res, ctx.writeScope?.echo ?? null);
    await commitClaim(ctx.idempotency, idem.held, {
      status: res.status,
      headers: res.headers,
      body: res.status === 204 ? new Uint8Array() : bytes,
    });
    return res;
  };
  if (d.http) {
    const res = await httpAnswer(ctx, req, d.rec, d.http, d.output, d.requestHeaders ?? []);
    return d.http.status < 400 ? keep(res, d.output) : res;
  }
  const headers = outputHeaders(contentTypeOf(d.rec));
  if (!get) return keep(new Response(new Uint8Array(d.output), { headers }), d.output);

  const etag = `W/"${await sha256Hex(new Uint8Array(d.output))}"`;
  const im = req.headers.get("if-match");
  // A weak tag never matches strongly, so only `*` passes (RFC 9110 13.1.1).
  if (im !== null && !tagsOf(im)?.includes("*"))
    return problem(412, "precondition-failed", PRIVATE(ctx));
  const inm = req.headers.get("if-none-match");
  const hit = !!tagsOf(inm)?.some((t) => t === "*" || weak(t) === weak(etag));
  const fields = { ...headers, ...PRIVATE(ctx), "cache-control": "private, no-cache", etag };
  return hit
    ? new Response(null, {
        status: 304,
        headers: { ...PRIVATE(ctx), "cache-control": "private, no-cache", etag },
      })
    : new Response(new Uint8Array(d.output), { headers: fields });
}

// A script-capable type is an attachment whatever the verb asked, with the file name it chose.
const sentDisposition = (asked: string, attach: boolean) =>
  attach ? `attachment${asked.slice(asked.search(/;|$/))}` : asked;

// The verb's own fields as a check sees them, in the order set: its values as the server's rules left them, `attachment`
// where the server forces it. `server` is what `outputHeaders` gives for the answer's type.
function verbHeaders(o: HttpOutcome, server: Record<string, string>) {
  const attach = server["content-disposition"] !== undefined;
  return Object.freeze(
    Object.fromEntries(
      o.fields.map(([n, v]) => {
        const name = n.toLowerCase();
        return [name, name === "content-disposition" ? sentDisposition(v, attach) : v];
      }),
    ),
  );
}

// ADR 0011 section 7: the root's answer to an HTTP verb. The verb's body goes out at every status, with the server's
// hardening after the verb's own fields.
async function httpAnswer(
  ctx: VerbsCtx,
  req: Request,
  rec: VerbRecord,
  o: HttpOutcome,
  body: Uint8Array,
  requestHeaders: readonly string[],
): Promise<Response> {
  const fn = rec.declarations.kind === "function";
  const h = new Headers(outputHeaders(o.contentType ?? contentTypeOf(rec)));
  const own = new Map(o.fields.map(([n, v]) => [n.toLowerCase(), v]));
  for (const [n, v] of o.fields)
    if (n !== "Cache-Control" && n !== "Content-Disposition") h.set(n, v);
  const disp = own.get("content-disposition");
  if (disp !== undefined) {
    h.set("content-disposition", sentDisposition(disp, h.has("content-disposition")));
  }
  const send = (status: number, headers: Headers) => {
    const res = new Response(status === 204 ? null : new Uint8Array(body), { status, headers });
    verbOwn.add(res);
    return res;
  };
  if (!fn) {
    h.set("cache-control", "no-store");
    return send(o.status, h);
  }
  const seen = new Set<string>();
  h.set(
    "vary",
    [ctx.vary, ...requestHeaders]
      .flatMap((x) => x.split(",").map((t) => t.trim()))
      .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
      .join(", "),
  );
  const dirs = own.get("cache-control");
  h.set("cache-control", dirs ? `private, no-cache, ${dirs}` : "private, no-cache");
  // Only a 200 carries a tag or meets a precondition; any other status is sent as the verb made it.
  if (o.status !== 200) return send(o.status, h);
  const etag = `W/"${await sha256Hex(
    framed(
      [h.get("content-type"), own.get("content-language"), h.get("content-disposition")],
      body,
    ),
  )}"`;
  const im = req.headers.get("if-match");
  // A weak tag never matches strongly, so only `*` passes (RFC 9110 13.1.1).
  if (im !== null && !tagsOf(im)?.includes("*")) {
    const res = problem(412, "precondition-failed", PRIVATE(ctx));
    res.headers.set("vary", h.get("vary") as string);
    return res;
  }
  h.set("etag", etag);
  const hit = !!tagsOf(req.headers.get("if-none-match"))?.some(
    (t) => t === "*" || weak(t) === weak(etag),
  );
  return hit
    ? new Response(null, {
        status: 304,
        headers: {
          etag,
          "cache-control": h.get("cache-control") as string,
          vary: h.get("vary") as string,
        },
      })
    : send(200, h);
}
