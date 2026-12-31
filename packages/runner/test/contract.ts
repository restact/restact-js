// The public contract of @restact/runner's in-process driver (src/index.ts), as types the tests
// compile against. The tests reach the real module through a cast (invoke-helpers.ts), so a missing
// export fails each test at runtime with a clear message instead of breaking `pnpm typecheck`.
// Two pinned behaviours the types cannot show:
//  - `opts.deadlineMs` must be a finite number >= 0, read once. A missing, NaN or negative value is an
//    embedder bug, not malformed request input: it resolves `{ok:false, error:{code:'host-error',
//    minted:true}}` before the verb runs (fail closed). So does a missing `opts` or an `input` that is
//    not a Uint8Array. invoke never throws synchronously and never rejects.
//  - A host failure (import or onLog throw, Promise result) recorded after the deadline is `timeout`.
//  - `compose.invoke` is never called with `remainingMs` <= 0; the call is refused `timeout` instead.
//  - invoke and validate never reject. If the runner cannot be built (its bytes source rejects, or
//    making an instance fails), that call resolves `{code:'unavailable', minted:true}`, and one such
//    failure does not poison later calls: the next ones load again and succeed. The message names the
//    cause's class (`RunnerIntegrityError`, `TypeError`, ...). A RunnerIntegrityError is permanent, so it
//    resolves `host-error` (minted) instead: `unavailable` (503) invites retries.
import type { RunnerSource } from "../src/load.ts";
import type { LogEntry } from "../src/stubs.ts";

export type { LogEntry, RunnerSource };

export type RunnerError = { code: string; message: string; minted: boolean };
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: RunnerError };

export type PropertyValue = { tag: "text"; val: string } | { tag: "json"; val: string };

// Imports are supplied per invocation, keyed by WIT interface name (`rest-act:plugin/<name>`) and
// then by the jco camelCase function name. They are SYNCHRONOUS in process. To refuse, an import
// throws a plain `{code, message}` (jco's lowering of `err`); any other throw is `host-error`.
// A function left out is "unsupplied": see imports.test.ts. `host` is the runner's, never supplied.
export type Imports = {
  compose?: {
    // `call.remainingMs` is the time left on the invocation tree's deadline at the call (> 0, never
    // above the parent's deadlineMs). The embedder runs the child with min(its own wall limit, this)
    // and the runner never extends it; a call past the tree deadline is refused `timeout`
    // before this callback runs.
    invoke?(verb: string, input: Uint8Array, call: { remainingMs: number }): Uint8Array;
  };
  event?: { publish?(topic: string, name: string, data: string): void };
  llm?: { complete?(req: { connector: string; messages: unknown[] }): unknown };
  identity?: {
    subject?(): string | undefined;
    isAnonymous?(): boolean;
  };
  object?: {
    get?(name: string): PropertyValue | undefined;
    set?(name: string, value: PropertyValue): void;
    setAt?(path: string, name: string, value: PropertyValue): void;
  };
  // ADR 0011 section 1: the HTTP view of a frame (restactd T12).
  request?: { method?(): string; header?(name: string): string | undefined };
  response?: {
    setStatus?(status: number): void;
    setHeader?(name: string, value: string): void;
    setContentType?(value: string): void;
  };
};

// #21: `onLog` per call; a call's lines reach only its own sink, which replaces the runner-level one.
export type CallOpts = {
  deadlineMs: number;
  imports?: Imports;
  onLog?: (e: LogEntry) => void;
  http?: boolean; // frame mode 0x03: `handle` is looked for and its return applied
};
export type Runner = {
  validate(source: string): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, opts: CallOpts): Promise<Outcome<Uint8Array>>;
  // #20: synchronous, in-process only. Throws RunnerNotReadyError (exported from src/index.ts) until the
  // modules have loaded (after an invoke/validate that loaded them); never rejects, returns the Outcome.
  invokeSync(source: string, input: Uint8Array, opts: CallOpts): Outcome<Uint8Array>;
  readonly asyncImports: false;
  readonly httpFrames: true;
  close(): Promise<void>;
};

// Synchronous return; `wasm` is the loading half's RunnerSource ({bytes} or {modules}); Node tests
// pass {bytes} over fs because Node's fetch refuses file: URLs.
export type CreateRunner = (opts?: {
  wasm?: RunnerSource;
  onLog?: (e: LogEntry) => void;
  asyncImports?: boolean;
}) => Runner;
