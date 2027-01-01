import type { AdmissionOptions } from "./admit.ts";
import type { DriverTree } from "./callTree.ts";
import type { ExecutorContext } from "./executors.ts";
import type { VerbError } from "./native.ts";

export type { ExecutorContext };
// Seam types from ADRs 0004-0006.
export type Json = unknown;
export type MaybePromise<T> = T | Promise<T>;
export type ObjectPolicy = Record<string, Json>;
export type Page<T> = { items: T[]; next?: string };
export type Access = { owner: string | null; policy?: ObjectPolicy; version: string };
export type Stored = Access & { members: Record<string, Json> };
// The request's cancellation (#240): a store may stop early when it aborts, and one that ignores it stays correct.
type CallOpts = { signal?: AbortSignal };
// `descending` walks a scan from the top of its range down (#395).
export type ScanOpts = CallOpts & { descending?: boolean };

export interface ObjectStore {
  readonly sync?: true;
  readonly consistency: "eventual" | "conditional";
  readonly atomicConditional: boolean;
  getObject(path: string, opts?: CallOpts): MaybePromise<Stored | undefined>;
  getAccess?(path: string, opts?: CallOpts): MaybePromise<Access | undefined>;
  putObject?(
    path: string,
    next: Omit<Stored, "version">,
    ifVersion: string | null,
    opts?: CallOpts,
  ): MaybePromise<string | false>;
  deleteObject?(path: string, ifVersion: string, opts?: CallOpts): MaybePromise<boolean>;
  // Direct children of `path` (one segment deeper, keys of the form `/a/b`; the root is never a parent) that have
  // stored data, each once across pages, in an order stable across pages; `next` is set while more remain, and a page
  // is never empty while it is. Optional: only a store with it can serve `shape`, and a writable store without it gets
  // the read tier of the object import alone (ADR 0025).
  children?(path: string, cursor?: string, opts?: CallOpts): MaybePromise<Page<string>>;
  // Whether an object strictly below `path` has an owner other than `owner` (null counts as other), reading at most
  // `limit` + 1 records: "bound" when the read stopped there with none found. Required for the ancestor-creation guard
  // under strict object binding with authentication (ADR 0027 section 8). A path that merely shares a prefix (`/ab`
  // for `/a`) is not below it.
  foreignBelow?(
    path: string,
    owner: string,
    limit: number,
    opts?: CallOpts,
  ): MaybePromise<"none" | "found" | "bound">;
  // Every stored object whose key begins with `prefix` (a key form that always ends in "/") and sorts after `after`
  // (exclusive; undefined starts at the prefix), in ascending code-point order of the key (equal to UTF-8 byte order),
  // at most `limit` of them. `more` is true while further items may remain, and a page with `more` true is never
  // empty, but the next page may be. No snapshot: a key present and unchanged for a whole walk by the last key appears
  // exactly once. Each item is a copy. A malformed prefix, `after` or `limit` (text with U+0000 or a lone surrogate, a
  // limit that is not a positive integer) throws a TypeError. Optional: a host store without it does not get
  // `verb-object-query` (ADR 0031).
  //
  // `opts.descending` (only a store that sets `scanDescending` is ever passed it) reverses the walk: the keys below
  // `after` (undefined starts at the top of the prefix), in descending code-point order, at most `limit`; `more`
  // says whether further, lower keys may remain. A store that ignores the option would answer ascending rows, so it
  // must not set the flag.
  scan?(
    prefix: string,
    after: string | undefined,
    limit: number,
    opts?: ScanOpts,
  ): MaybePromise<{ items: { path: string; object: Stored }[]; more: boolean }>;
  // Declares that `scan` honours `opts.descending`. Without it the core never passes the option and answers a
  // descending path order by bounded selection (ADR 0031 section 6).
  readonly scanDescending?: true;
  // What `owner` holds: its objects, and the UTF-8 bytes of their data as `JSON.stringify(members)`. `null` is the
  // anonymous owner, and the core's `/@shared` records are not counted. Optional: without it `ownerQuota` cannot cap
  // objects (ADR 0033).
  usage?(owner: string | null, opts?: CallOpts): MaybePromise<{ objects: number; bytes: number }>;
}

export type VerbHeader = {
  pattern: string;
  name: string;
  declarations: Record<string, Json>;
  owner: string | null;
  // Who may `read`, `execute` and `write`. A rule that is absent, or the whole policy, admits the owner alone.
  policy?: ObjectPolicy;
  // The principals that last wrote the code and the declarations. Absent when unrecorded, which reads as not owned.
  codeBy?: string;
  declBy?: string;
  // True when a principal with ADR 0027's full-authority mark wrote the current code. Rides with codeBy in the same
  // write; absent for a delegated writer. Typed unknown because a record this core did not write may carry anything;
  // only true counts, and a missing mark refuses, so a store that drops it fails closed.
  codeFullAuthority?: unknown;
  version: string;
};
// The hash one runner pin's compiler produced for a component (ADR 0015 section 6).
export type ArtifactHash = { pin: string; sha256: string };
export type VerbRecord = VerbHeader & {
  lang: string;
  code: Uint8Array;
  // ADR 0043: the owner each callGraph edge reached at the last save, by edge key. Typed unknown (a foreign record may
  // carry anything); a missing or malformed one pins no one.
  callOwners?: unknown;
  // application/wasm only, oldest first; at most one entry per pin.
  artifactHashes?: readonly ArtifactHash[];
};
export interface VerbStore {
  readonly sync?: true;
  readonly atomicConditional: boolean;
  // A store may return everything in one page. `next` is set while more remain, and a page is never empty while it is.
  // Every header present for the whole walk appears exactly once across the pages, in an order stable across pages.
  // `cursor` is opaque: pass back the `next` a call returned, unchanged, and only with the `verb` it came from. It
  // names a position by key, never an offset, so a header deleted or created between page reads cannot make the walk
  // skip or repeat another.
  list(verb?: string, cursor?: string, opts?: CallOpts): MaybePromise<Page<VerbHeader>>;
  // The headers an invocation at `path` can match: `path` is concrete, in pattern form (no leading slash, "" is the root).
  // Every stored header whose pattern matches (no deeper than `path`, each segment equal or exactly `{id}`, the root
  // pattern matching every path) and has `name` when one is given must be present. Extra headers are allowed, so a
  // small store may answer with everything from `list`; the core filters and picks. Any order, no paging, one array
  // of copies without code. A path segment that is the text `{id}` matches a `{id}` pattern segment once. A sync store
  // answers with a value. It takes no principal: choosing a definition is not an authority decision.
  candidates(path: string, name?: string, opts?: CallOpts): MaybePromise<VerbHeader[]>;
  get(pattern: string, verb: string, opts?: CallOpts): MaybePromise<VerbRecord | undefined>;
  put?(
    rec: Omit<VerbRecord, "version">,
    ifVersion: string | null,
    opts?: CallOpts,
  ): MaybePromise<string | false>;
  delete?(pattern: string, verb: string, ifVersion: string, opts?: CallOpts): MaybePromise<boolean>;
  // The ObjectStore whose records `putBound` reads and versions, and `deleteBound` deletes; strict object binding needs it to be the very
  // store the core is given (ADR 0027 section 6), so a pair from two backends cannot pass.
  readonly anchors?: ObjectStore;
  // In one atomic step: writes `rec` when the stored verb has `ifVersion` (null: none stored) and the object at
  // `anchor.path` has `anchor.version`, and gives that object a new version, changing nothing else about it.
  // false when either check fails or the object is absent: it writes nothing and changes no version, in either
  // record. Required under strict object binding.
  putBound?(
    rec: Omit<VerbRecord, "version">,
    ifVersion: string | null,
    anchor: { path: string; version: string },
    opts?: CallOpts,
  ): MaybePromise<string | false>;
  // In one atomic step: deletes the object at `anchor.path` when it has `anchor.version`, with every verb `anchored`
  // lists there, whatever version each verb has. false when the object is absent or has another version: it removes
  // nothing. Optional: without it a cascading delete removes the verbs one by one and the object last, so a deploy
  // that lands in between can leave fewer verbs behind a refused DELETE (ADR 0027 section 7).
  deleteBound?(anchor: { path: string; version: string }, opts?: CallOpts): MaybePromise<boolean>;
  // The headers whose pattern's deepest concrete ancestor is `path` (pattern form, no leading slash): the patterns
  // `path` and `path/{id}...`. Paged and headers-only like `list`. Required for a writable ObjectStore under strict
  // object binding (the cascading delete, ADR 0027 section 7).
  anchored?(path: string, cursor?: string, opts?: CallOpts): MaybePromise<Page<VerbHeader>>;
  // What `owner` holds: its verb records, and the bytes of their stored `code`. `null` is the anonymous owner.
  // Optional: without it `ownerQuota` cannot cap verbs (ADR 0033).
  usage?(owner: string | null, opts?: CallOpts): MaybePromise<{ verbs: number; bytes: number }>;
}
export interface ArtifactStore {
  readonly sync?: true;
  get(key: string, opts?: CallOpts): MaybePromise<Uint8Array | undefined>;
  // Must not mutate or transfer `bytes`: the same buffer is returned to the caller that runs it.
  put(key: string, bytes: Uint8Array, opts?: CallOpts): MaybePromise<void>;
}

// ADR 0032: the options of webhook verification and the record the audit hook gets.
export type WebhookAudit = { route: string; scheme: string; reason: string };
export type WebhooksOptions = {
  ledger: RequestLedger;
  maxBytes?: number;
  deliveriesPerDay?: number;
  caps?: Partial<LedgerCaps>;
  audit?: (record: WebhookAudit) => void;
};
// ADR 0029: the request ledger, shared by Idempotency-Key and the webhook replay guard. The core passes every time, so a
// ledger reads no clock.
export type LedgerKind = "idempotency" | "webhook";
export type LedgerReplay = { status: number; headers: [string, string][]; body: Uint8Array };
export type IdempotencyOptions = {
  ledger: RequestLedger;
  retentionMs?: number;
  maxResultBytes?: number;
  caps?: Partial<LedgerCaps>;
};
export type LedgerCaps = {
  ownerCount: number;
  ownerBytes: number;
  totalCount: number;
  totalBytes: number;
};
export type LedgerClaim = {
  kind: LedgerKind;
  scope: string;
  owner: string;
  holder: string;
  now: number;
  leaseUntil: number;
  retainUntil: number;
  fingerprint?: string;
  reserveBytes: number;
  caps: LedgerCaps;
};
export type LedgerAnswer =
  | { state: "claimed" }
  | { state: "in-flight" }
  | { state: "done"; result?: LedgerReplay }
  | { state: "mismatch" }
  | { state: "full" };
export interface RequestLedger {
  // Keeps its entries across a restart of every process that uses it.
  readonly durable: boolean;
  // The largest result, counted as maxResultBytes counts it, that one entry can store; createCore refuses a larger
  // maxResultBytes. Absent: the ledger sets no bound of its own.
  readonly maxResultBytes?: number;
  // One atomic step per (kind, scope). An entry past retainUntil, or a claim past leaseUntil, is absent. A claim with
  // reserveBytes 0 is decided by the count caps alone, so a caller that stores a result must reserve for it.
  claim(c: LedgerClaim, opts?: CallOpts): MaybePromise<LedgerAnswer>;
  // Act only on a live claim held by `holder` (unexpired, `leaseUntil` after `now`), and answer false
  // otherwise. A result larger than the claim's reserveBytes can take the owner past its byte cap;
  // the caller bounds it. A result that would take the stored total past caps.totalBytes is not
  // stored: accept removes the claim and answers false (ADR 0029 section 5). A result-less accept
  // stores nothing and is not judged by the total.
  accept(
    kind: LedgerKind,
    scope: string,
    holder: string,
    now: number,
    retainUntil: number,
    caps: LedgerCaps,
    result?: LedgerReplay,
    opts?: CallOpts,
  ): MaybePromise<boolean>;
  release(
    kind: LedgerKind,
    scope: string,
    holder: string,
    now: number,
    opts?: CallOpts,
  ): MaybePromise<boolean>;
  // Counts one against (owner, window) and answers true while the count is below `bound`; otherwise counts nothing.
  charge(owner: string, window: number, bound: number, opts?: CallOpts): MaybePromise<boolean>;
  // Deletes at most `limit` expired entries and older windows. Correctness never depends on it.
  sweep?(now: number, limit: number, opts?: CallOpts): MaybePromise<number>;
}

export type Principal = Readonly<{
  sub: string | null;
  roles: readonly string[];
  groups: readonly string[];
  scopes: readonly string[];
  claims: ReadonlyMap<string, string>;
}>;
// ADR 0049: the kinds a check may skip, what a hook is given and the two registrations.
export type SiteCheckKind = "errors" | "objects" | "listings" | "responses" | "actions" | "events";
export type SiteResult = {
  readonly kind: "function" | "object" | "response" | "action" | "error";
  // The called route, not the definition that answered it; `<path>:get` for a stored object.
  readonly route: string;
  // A copy of the request's principal, whatever the verb or a parent ran as.
  readonly caller: Principal;
  readonly signal: AbortSignal;
  // This hook's own copy.
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  // Decoded JSON strings and member names, or the text; null where the bytes are not UTF-8 text. A response's header
  // values and decoded file name follow. Where this is null they are only in `headers`.
  readonly strings: readonly string[] | null;
  // Frozen; present for a JSON type.
  readonly value?: unknown;
  readonly code?: string;
  readonly message?: string;
  // A response's alone. Frozen, lower-case names to the verb's values as the server's rules left them, `attachment` where
  // the server forces it; the content type is in `mediaType`.
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
};
export type SitePrepareCall = {
  readonly route: string;
  readonly caller: Principal;
  readonly signal: AbortSignal;
  read(ref: { path: string; member: string; owner: string }): Promise<unknown>;
};
export type SitePreparation = {
  // `signal` is judging's; the one given to `prepare` ends with preparation.
  accept(value: unknown, call: { signal: AbortSignal }): boolean | Promise<boolean>;
  input?: unknown;
  maxBytes?: number;
} | null;
type SiteScope = { route: string; under?: never } | { under: string; route?: never };
export type SiteCheck =
  | (SiteScope & {
      check: (result: SiteResult) => boolean | Promise<boolean>;
      skip?: readonly SiteCheckKind[];
      prepare?: never;
    })
  | {
      route: string;
      prepare: (call: SitePrepareCall) => SitePreparation | Promise<SitePreparation>;
      under?: never;
      check?: never;
      skip?: never;
    };
export interface PrincipalProvider<H = unknown> {
  authenticate(
    request: Request,
    host: H,
  ): Promise<{ principal: Principal } | { refuse: "unauthorized"; challenge?: string }>;
  readonly configured: boolean;
  readonly identityFields: readonly string[];
  readonly challenge: string;
  // The challenge of a credential that fails verification, which a refused person's gets too (ADR 0051). Default: `challenge`.
  readonly invalidChallenge?: string;
}
// ADR 0007 and 0009: the runner's entry, with the frame's route and depth bound by the core.
export type VerbLogEntry = {
  // "dropped" is the core's own marker at the end of a tree that spent its log budget; a verb never produces it.
  stream: "log" | "stderr" | "dropped";
  level?: string;
  line: string;
  truncated: boolean;
  // Set only on the "dropped" marker: what the tree's budget refused (ADR 0007).
  dropped?: { lines: number; bytes: number };
};
// What a runner hands the frame's sink; the core makes the "dropped" marker after the root frame settles.
export type RunnerLogEntry = Omit<VerbLogEntry, "stream" | "dropped"> & {
  stream: "log" | "stderr";
};
export type VerbLog = (entry: VerbLogEntry, frame: { route: string; depth: number }) => void;
// ADR 0040 section 1: a verb whose code is a host function. The core reads the list once and freezes a copy.
export type NativeVerb = {
  // Discovery form; `{id}` segments allowed: "users/{id}/timeline:rank", ":search".
  route: string;
  kind: "function" | "action";
  // The subject recorded as the verb's owner.
  owner: string;
  policy: { execute: string | readonly string[]; read?: string | readonly string[] };
  produces?: string;
  description?: string;
  // Clamped to 30000.
  wallMs?: number;
  calls?: readonly { route: string; kind: "function" | "action" }[];
  shadow?: "deny" | "allow";
  // Handlers that have not settled, a late one included; 1 to 4096, default 64.
  maxConcurrent?: number;
  handler: (ctx: NativeContext) => Uint8Array | Promise<Uint8Array>;
};
// The frame's object import with values as JSON values and a string as text. Every call runs through the frame's
// queue, one at a time, in the order the handler made them.
export type NativeObjects = {
  get(name: string): Promise<Json | undefined>;
  getAt(at: string, name: string): Promise<Json | undefined>;
  set(name: string, value: Json): Promise<void>;
  setAt(at: string, name: string, value: Json): Promise<void>;
  setAtIf(at: string, name: string, value: Json, expected?: Json | null): Promise<void>;
  remove(name: string): Promise<void>;
  removeAt(at: string, name: string): Promise<void>;
  delete(): Promise<void>;
  deleteAt(at: string): Promise<void>;
  shape(): Promise<{ properties: string[]; children: string[]; verbs: string[] }>;
  shapeAt(at: string): Promise<{ properties: string[]; children: string[]; verbs: string[] }>;
  // The import's positional call (ADR 0031); the page's values are converted as get converts them.
  query(
    prefix: string,
    orderBy?: string | null,
    descending?: boolean | null,
    predicate?: [string, string] | null,
    limit?: number | null,
    cursor?: { orderValue: string; path: string } | null,
  ): Promise<NativeQueryPage>;
  // Present while identity is configured (ADR 0028).
  setSubject?(name: string): Promise<void>;
  setSubjectAt?(at: string, name: string): Promise<void>;
};
// The cursor is the import's own and opaque: a handler passes it back unchanged.
export type NativeQueryPage = {
  objects: {
    path: string;
    properties: [string, Json | undefined][];
    orderValue: Json | undefined;
  }[];
  cursor?: { orderValue: string; path: string };
};
export type NativeContext = {
  readonly principal: Principal;
  readonly input: Uint8Array;
  readonly path: readonly string[];
  readonly ids: readonly string[];
  readonly signal: AbortSignal;
  compose(route: string, input?: Uint8Array): Promise<Uint8Array>;
  readonly objects: NativeObjects;
  log(line: string, level?: string): void;
  // The error to throw when a backend the verb needs cannot serve; `retryAfterSeconds` is an integer from 1 to 30.
  unavailable(retryAfterSeconds?: number): VerbError;
};
export type InvokeResult =
  | { ok: true; output: Uint8Array; contentType: string; status?: number }
  | {
      ok: false;
      status: number;
      code: string;
      detail?: string;
      // The runtime's message, only for a principal who may replace the failed verb's code (ADR 0045).
      failure?: { message: string; source?: { name: string }; line?: number; column?: number };
    };

// What a driver reports for a failed call. `retryAfterMs` is the driver's own remaining backoff on a refusal it minted;
// the core reads it only from a minted `unavailable` or child-time `quota`.
export type DriverError = { code: string; message: string; minted: boolean; retryAfterMs?: number };
export type WasmOutcome<T> = { ok: true; value: T } | { ok: false; error: DriverError };
// The wasm verb driver the core deploys through (ADR 0015); the package runner satisfies it structurally, so the
// core takes no runtime dependency on it.
export type WasmVerbDriver = {
  /** Keep a shared compile and its writes alive across the leader's response, for at most 30 s. */
  hold?(build: Promise<unknown>): void;
  readonly pin: string;
  readonly maxComponentBytes: number;
  readonly maxMemoryBytes: number;
  compile(
    component: Uint8Array,
    opts: {
      recompile: boolean;
      signal?: AbortSignal;
      correlationId?: string;
      // Who the call is for, so a runner can share its places between callers.
      tree?: DriverTree;
    },
  ): Promise<
    WasmOutcome<{
      artifactSha256: string;
      imports: string[];
      functions: string[];
      artifact: Uint8Array;
    }>
  >;
  // Must not mutate or transfer `artifact`: it is shared with the artifact store and other callers.
  invoke(
    artifact: Uint8Array,
    input: Uint8Array,
    opts: {
      expectedSha256: string;
      fuel: number;
      memoryBytes: number;
      deadlineMs: number;
      imports?: unknown;
      onLog?: (e: RunnerLogEntry) => void;
      http?: boolean; // run as an HTTP verb (RUN mode 0x03), decided by the record
      // The request deadline's signal (#240), or for a composed call one that also aborts when its composer ends; the
      // call resolves `timeout` when it aborts.
      signal?: AbortSignal;
      // Names this call in a driver's operator events; `Core.executorContext` maps it back.
      correlationId?: string;
      tree?: DriverTree;
    },
  ): Promise<WasmOutcome<Uint8Array>>;
};

// The runner entry the core calls (ADR 0009 section 3); the package runner satisfies it structurally.
export type VerbRunner = {
  // A successful script can report its own measured units, excluding every composed call.
  readonly computeUnits?: boolean;
  // Composition is advertised only when both are true (ADR 0010 section 7); a runner without them gets none.
  // `createCore` refuses a runner whose `preempts` is not true unless the host sets `trustedVerbs` (ADR 0019).
  readonly asyncImports?: boolean;
  readonly preempts?: boolean;
  // True when `preempts` holds but the deadline cannot end a wasm loop: the core then holds a frame's fuel to the
  // verb's own wall, as for a runner that cannot preempt (ADR 0015 section 5).
  readonly fuelClamp?: boolean;
  // Why a driver holds back `preempts`; the refusal appends it (ADR 0019).
  readonly preemptsReason?: string;
  // `false` withholds composition from a runner that has both. The shipped pool reports `true` on every runtime
  // (ADR 0010, amendment of 2026-12-15).
  readonly composes?: boolean;
  // ADR 0011 section 2: the runner carries the `request` and `response` interfaces and frame mode 0x03.
  readonly httpFrames?: boolean;
  // The runner honours `heapBytes`. Without it a script's `mem_mb` below the 24 MiB heap is refused 501, since
  // nothing would hold it.
  readonly heapCap?: boolean;
  // The largest output the driver returns, advertised in a component verb's `capabilities`.
  readonly maxOutputBytes?: number;
  readonly wasmVerbs?: WasmVerbDriver;
  // Optional: a deploy is parsed when present (422 invalid-source on a syntax error), and stored unparsed otherwise.
  validate?(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string; tree?: DriverTree },
  ): Promise<{ ok: true } | { ok: false; error: DriverError }>;
  invoke(
    source: string,
    input: Uint8Array,
    opts: {
      deadlineMs: number;
      imports?: unknown;
      // ADR 0011 section 4: frame mode 0x03, set for an HTTP verb's frame only.
      http?: boolean;
      onLog?: (e: RunnerLogEntry) => void;
      // The verb's memory limit in bytes, from its stored `mem_mb`; passed only to a runner with `heapCap`.
      heapBytes?: number;
      // The request deadline's signal (#240), or for a composed call one that also aborts when its composer ends:
      // resolve `timeout` when it aborts. A rejection after the deadline is still answered 504.
      signal?: AbortSignal;
      // Names this call in a driver's operator events; `Core.executorContext` maps it back.
      correlationId?: string;
      tree?: DriverTree;
    },
  ): Promise<
    { ok: true; value: Uint8Array; computeUnits?: number } | { ok: false; error: DriverError }
  >;
};

// ADR 0018 section 1: a host-configured declaration of a data property under a verb pattern.
export type DataProperty = {
  pattern: string;
  name: string;
  scope?: "instance" | "shared";
  final?: boolean;
  inherit?: boolean;
  default?: Json;
  // Advisory; not checked.
  type?: string;
  acl?: { read?: string | readonly string[]; write?: string | readonly string[] };
};

// ADR 0028: what verbs may read of the caller. Absent, no identity import is supplied.
export type IdentityOptions = {
  // At least 32 bytes; required unless discloseRealIdentity is true. Never generated, since identifiers must survive
  // restarts and match across instances. Replacing it changes every identifier a verb reads.
  pairwiseKey?: Uint8Array;
  // Give verbs the real subject and every claim, and advertise identity-real. Default false.
  discloseRealIdentity?: boolean;
  // Claim names verbs may read in pairwise mode; default none. Never `sub` or `act`.
  claims?: readonly string[];
};
// A value's key: the secret's name with a leading slash, and the version the core minted for one write.
export type SecretRef = { path: string; version: string };
// The host's secrets store (ADR 0030), behind `<base>/secrets`. No route reads a value back.
export interface SecretsBackend {
  put(ref: SecretRef, value: string, opts?: { signal?: AbortSignal }): Promise<void>;
  // Core-internal consumers only; no route and no import reaches it.
  resolve(ref: SecretRef, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  // Idempotent: an absent ref counts as deleted.
  delete(ref: SecretRef, opts?: { signal?: AbortSignal }): Promise<void>;
}
// What a secret is wanted for. For a webhook: the verb's route, as discovery writes it, and the verb's owner. A later
// version can add a kind, so a resolver refuses one it does not know.
export type SecretUse = {
  readonly kind: "webhook";
  readonly route: string;
  readonly owner: string;
};
// One question to the host's resolver. `name` is as the deployer wrote it, less one leading slash. At a deploy the
// principal is the deployer; at a delivery it is the verb's owner with the subject alone.
export type SecretLookup = {
  readonly name: string;
  readonly principal: Principal;
  readonly use: SecretUse;
};
// "denied" also covers a secret that does not exist, and a host that does not say which reason applied. A value the
// host cannot fetch is a throw.
export type SecretAnswer =
  | { readonly value: string; readonly refuse?: undefined }
  | { readonly refuse: "denied" | "not-bound"; readonly value?: undefined };
// ADR 0030, amendment of 2026-12-27: the host's own lookup. It decides both who may use a secret and what for, and is
// asked at every deploy and every delivery. What it throws is dropped unread.
export type SecretResolver = (
  lookup: SecretLookup,
  opts: { signal: AbortSignal },
) => MaybePromise<SecretAnswer>;
// One of two forms. With `backend` the core manages secrets at `<base>/secrets`; it needs a writable object store with
// `scan`. With `resolve` the host manages them, and `<base>/secrets` is 404.
export type SecretsOptions =
  | { backend: SecretsBackend; resolve?: undefined }
  | { resolve: SecretResolver; backend?: undefined };

export type CoreOptions<H = unknown> = {
  // The prefix the server is mounted at, as the core receives it: empty, or `/segment`s. Routes requests, discovery and /mcp.
  basePath: string;
  // The prefix clients use, for every URI reference the core writes (today the Content-Location of a verb property, the
  // uri of an MCP binary resource, the resolved form of an HTTP verb's relative Location and apiRoot()).
  // Same grammar as basePath; defaults to basePath. Set it when a proxy strips the prefix before the request arrives.
  // Configuration only, never read from a request header field.
  publicBasePath?: string;
  // The scheme and authority clients use, written before publicBasePath in each absolute URI the core emits.
  // Defaults to the request URL's origin. Set it when a proxy rewrites Host or ends TLS. An http or https origin;
  // configuration only, never read from a request header field, and not counted as same-origin by the cross-site check.
  publicOrigin?: string;
  runner: VerbRunner;
  objects: ObjectStore;
  verbs: VerbStore;
  // The host asserts that every verb the VerbStore can return, and everyone policy lets deploy, is trusted, so a
  // runner that cannot preempt is accepted (ADR 0019). Default false.
  trustedVerbs?: boolean;
  // The embedding site's rules on what a covered address returns (ADR 0049). Read once by createCore.
  siteChecks?: readonly SiteCheck[];
  // Milliseconds a site check may take past the verb's limit, never past the request deadline or what a parent has
  // left. An integer from 0 to 30000; default 0.
  siteCheckTimeMs?: number;
  // Host-registered verbs (ADR 0040). They still need a `runner`: uploaded verbs run on it.
  nativeVerbs?: readonly NativeVerb[];
  artifacts?: ArtifactStore;
  principal: PrincipalProvider<H>;
  hosts?: readonly string[];
  // Origins whose unsafe cross-origin requests are allowed, and the only ones `Core.cors` names; empty by default.
  origins?: readonly string[];
  log?: VerbLog;
  // Cap in bytes on one object's data, a verb's code or a policy body (the request body); larger is 413. Default 1 MiB.
  maxObjectBytes?: number;
  // Most log lines and UTF-8 bytes of them one invocation tree delivers to the sink, composed frames included.
  // Defaults 256 lines and 262144 bytes (ADR 0007).
  maxTreeLogLines?: number;
  maxTreeLogBytes?: number;
  // Cap in UTF-8 bytes on an object path or verb pattern, measured without its leading slash; longer is 400.
  // Default 1024, restactd's cap. A verb name is capped at 256 bytes, not configurable. Raising this past what a
  // store can index makes longer keys a store failure (503).
  maxPathBytes?: number;
  // Most child keys one `shape` call examines. Default 1000.
  maxShapeChildren?: number;
  // Most records (objects scanned, reserved keys and ancestors read for inheritance included) one verb `query` call
  // examines; a call past it ends the invocation 501 (ADR 0031 section 6). Default and minimum 10,000.
  queryExaminedLimit?: number;
  // #240: one deadline per request, in milliseconds from `fetch` entry, over lookup, body, build and commit. An
  // integer from 1 to 2147483647. Default 45000.
  requestTimeoutMs?: number;
  // Secret for object ETags (HMAC key; a string is its UTF-8 bytes). Instances sharing a store must share it.
  // Absent, a random key per core is used and tags change on restart.
  etagKey?: string | Uint8Array;
  // ADR 0018: declared data properties (scope, final, inherit, default, per-property ACL). Validated at construction.
  dataProperties?: readonly DataProperty[];
  // ADR 0017: absent or false, `mcp-facet` is neither advertised nor served. maxRequestBytes defaults to 4 MiB.
  mcp?: boolean | { maxRequestBytes?: number };
  // ADR 0036: how many verb calls and bytes each caller, the anonymous bucket and the server may hold at once. On by
  // default; `false` turns it off. A member left out takes its default.
  admission?: AdmissionOptions | false;
  // ADR 0011 section 2: absent, `verb-http-handler` is neither advertised nor accepted (N5).
  httpVerbs?: { requestHeaders?: readonly string[]; redirectOrigins?: readonly string[] };
  // ADR 0025: the operator's ceiling over what a verb may be granted. A member is "allow", the default, or "deny", which
  // withholds the kind from every verb. It only withholds: the runner and the stores still decide what exists.
  grants?: { compose?: "allow" | "deny"; object?: "allow" | "deny" };
  // ADR 0028: caller identity for verbs; see IdentityOptions.
  identity?: IdentityOptions;
  // ADR 0029: absent, an Idempotency-Key header is ignored. retentionMs is an integer from 1000 to 604800000 (default 24
  // hours); maxResultBytes from 1 to the input cap (default 1 MiB); caps default to 1024 entries and 16 MiB per owner and
  // 65536 entries and 256 MiB in total.
  idempotency?: IdempotencyOptions;
  // ADR 0038: true advertises `runs-as-owner` and recognizes the `runs_as` deploy parameter, so any principal that may
  // deploy may lend its own authority to its code and to every caller that code's `execute` policy admits. Absent or
  // false, a stored record that carries the opt-in is held (501). Anything other than a boolean throws.
  runsAsOwner?: boolean;
  // ADR 0052: whose verbs may run with somebody else's authority. Asked with a verb's owner, or with `null` for a verb that
  // has no owner and no recorded writer. Synchronous; only `true` trusts. Needs a configured provider. Absent: everybody.
  trustedAuthor?: (sub: string | null) => boolean;
  // ADR 0051: asked with the subject of each signed-in request, and with the owner's before a verb runs as that owner.
  // `true` refuses: a 401 for the request, a 503 for the verb. A throw, a rejection, another value or no answer in time is
  // a 503. Needs a configured provider. Absent: nobody is refused.
  refuseSubject?: (sub: string) => boolean | Promise<boolean>;
  // ADR 0039: absent or false, the six accessor names stay reserved and `active-properties` is not advertised. `true`
  // lets a verb be deployed, declared in `calls` and invoked under an accessor name. With a configured provider and
  // implicit binding, construction throws unless the object form names the opt-out. Any other value throws.
  accessors?: boolean | { implicitBinding: "allow" };
  // ADR 0032: absent, `webhook-verification` is neither advertised nor served and `verify` is an unrecognized deploy
  // parameter. Needs `httpVerbs`, `secrets` and a durable ledger. maxBytes is an integer from 1 to the input cap (the
  // default); deliveriesPerDay a safe integer from 1 (default 65536).
  webhooks?: WebhooksOptions;
  // ADR 0027: whether a verb definition needs an existing object it is bound to. Absent: "strict" when the provider is
  // configured, "implicit" otherwise. "strict" needs a store pair with putBound, anchors, anchored and (with
  // authentication) foreignBelow; "implicit" with authentication lets any deployer bind a verb above another
  // principal's objects.
  objectBinding?: "implicit" | "strict";
  // ADR 0027 section 2: who may define or replace a verb at root scope under authentication. It receives a copy of the
  // principal with its subject alone, and only `true` counts. Absent: nobody may.
  operator?: (principal: Principal) => boolean;
  // ADR 0050: asked before an object is created, by any write, with a copy of the principal the write runs as and the
  // object's path ("/a/b"). Only `true` admits; a promise or a throw refuses. Needs a configured provider. Absent: any
  // signed-in caller may create at a free path.
  mayCreate?: (principal: Principal, path: string) => boolean;
  // ADR 0030: with `backend`, `secrets-management` is advertised and served. With `resolve`, or absent, it is not, and
  // every request on `<base>/secrets` is 404.
  secrets?: SecretsOptions;
  // ADR 0033: a soft cap on what one owner holds, the owner being the one recorded when the object or verb was
  // created. Each member is a whole number from 0 (a cap of zero); an absent member is no cap. A write that would
  // grow a capped dimension past its cap is 429 `quota`. `objects` and `objectBytes` need `ObjectStore.usage`,
  // `verbs` and `verbBytes` need `VerbStore.usage`.
  ownerQuota?: { objects?: number; objectBytes?: number; verbs?: number; verbBytes?: number };
};
// What an application needs to allow cross-origin calls (ADR 0048). `fetch` sends none of it.
export interface CoreCors {
  readonly origins: readonly string[]; // the `origins` option
  readonly allowMethods: readonly string[];
  // The CORS Header Fields registry rows that bind the advertised features.
  readonly allowHeaders: readonly string[];
  readonly exposeHeaders: readonly string[];
  // The 204 for a preflight from a listed origin under an accepted Host; null for any other request, which goes on to
  // `fetch`.
  readonly preflight: (request: Request) => Response | null;
}
export interface Core<H = unknown> {
  readonly cors: CoreCors;
  // `target` is the raw request-target before URL parsing (ADR 0004), or null where the runtime only hands over a
  // parsed Request. Required, so every caller decides: a parsed Request has lost its dot segments and any `\`.
  fetch(request: Request, host: H, target: string | null): Promise<Response>;
  // Runs a verb as `principal`, with the authority HTTP gives it (ADR 0009). `route` is `a/b:v` or `:v`, undecoded.
  // `onLog` replaces the core's `log` for this call. The core keeps no reference to `input` while a component runs, so a
  // caller that keeps its own reference to it adds a copy to the call's memory.
  invoke(
    route: string,
    input: Uint8Array,
    opts: { principal: Principal; onLog?: VerbLog },
  ): Promise<InvokeResult>;
  // What a driver call's `correlationId` stands for: the frame's route, its depth in the composition tree, the verb's
  // owner and the caller's subject. Live frames and the last 256 settled ones are known; any other id is undefined.
  // It carries no credential and no request body.
  executorContext(id: string): ExecutorContext | undefined;
}
