// The driver contract suite (ADR 0023 sections 1 and 2): @restact/runner/contract. The suite is black-box, so these
// tests drive it with the real pool and with hand-written fake drivers that need no worker and no wasm. The module is
// reached through a dynamic import and a cast, so a missing one fails each test with a clear message and does not
// break `pnpm typecheck`. The fakes tell the checks' guests apart by their source text and use timers only.
// Substrings every guest of ts-engineer's checks must contain (the note's table fixes each): "for (;;)" (loops),
// "compose(" (import calls), "console.log(" (log guest), "(a+)+" (builtin guest), "return 'b'" (isolation guest B),
// "return 1" (warm calls), "return +;" (the syntax-error source), and for p4's guest A "console.log('a')" before its
// "for (;;)" (the start line counted through onLog). Whitespace inside "for (;;)" may vary. Counts are fixed and small: at most 9 warm calls, one pool per pool test.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import * as checks from "../src/contract/checks.ts";
import type {
  ContractCall as Call,
  ContractCheck as Check,
  CheckResult,
  ContractDriver,
  ContractOptions,
  MakeDriver,
  ContractReport as Report,
  ContractWasmCall as WasmCall,
} from "../src/contract/index.ts";
import { createRunner } from "../src/index.ts";
import { createPool } from "../src/node/index.ts";
import type { Outcome } from "./contract.ts";
import { ensureGen, PKG } from "./helpers.ts";
import { fixture } from "./wasm-contract.ts";

// makeGated is the option slice 4 adds to ContractOptions; typed here so the file typechecks before it exists.
type GatedMake = (gate: Promise<void>) => ContractDriver | Promise<ContractDriver>;
type Opts = ContractOptions & { makeGated?: GatedMake };
// A pool counts a validate's 10 s from the moment it is on a worker and ends the whole call at 45 s (ADR 0023).
const POOL_QUEUED_LIMIT_MS = 45_000;

const MiB = 1024 * 1024;
const R1 = "§limits wall clock; §composition rule 3, termination at the tree deadline";
const R4 = "§security, isolation between tenants";
const RS = "§limits wall clock; ADR 0022 ruling 10";
// The note's table: id, promises, rule. Order is the suite's order.
const TABLE: [string, number[], string][] = [
  ["p1-invoke-loop", [1, 2], R1],
  ["p1-invoke-builtin", [1, 2], R1],
  ["p1-invoke-hung-import", [1, 2], R1],
  ["p1-invoke-never-rejects", [1], R1],
  ["p3-no-import-after-settle", [3], R1],
  ["p3-no-log-after-settle", [3], R1],
  ["p3-late-reply-dropped", [3], R1],
  ["p4-end-one-not-other", [4], R4],
  ["p1-validate-settles", [1], R1],
  ["p1-validate-queued", [1], R1],
  ["p1-compile-settles", [1], R1],
  ["p1-wasm-invoke-loop", [1, 2], R1],
  ["p1-wasm-invoke-hung-import", [1, 2], R1],
  ["p1-compile-queued", [1], R1],
  // Slice 2's check, then the signal checks by call and stage. The first fourteen keep their places.
  ["p1-compile-never-rejects", [1], R1],
  ["p1-signal-invoke-entry", [1], RS],
  ["p1-signal-invoke-queue", [1], RS],
  ["p1-signal-invoke-cold", [1], RS],
  ["p1-signal-invoke-run", [1], RS],
  ["p1-signal-validate-entry", [1], RS],
  ["p1-signal-validate-queue", [1], RS],
  ["p1-signal-validate-cold", [1], RS],
  ["p1-signal-compile-entry", [1], RS],
  ["p1-signal-compile-queue", [1], RS],
  ["p1-signal-compile-cold", [1], RS],
  ["p1-signal-wasm-invoke-entry", [1], RS],
  ["p1-signal-wasm-invoke-queue", [1], RS],
  ["p1-signal-wasm-invoke-cold", [1], RS],
  ["p1-signal-wasm-invoke-run", [1], RS],
];
const IDS = TABLE.map(([id]) => id);
const OLD_IDS = IDS.slice(0, 14);
const SIGNAL = IDS.filter((id) => id.startsWith("p1-signal-"));
const COLD = SIGNAL.filter((id) => id.endsWith("-cold"));
const RUN_STAGE = SIGNAL.filter((id) => id.endsWith("-run"));
const SLOW = ["p1-validate-queued", "p1-compile-queued"];
const WASM = [
  "p1-compile-settles",
  "p1-wasm-invoke-loop",
  "p1-wasm-invoke-hung-import",
  "p1-compile-queued",
  "p1-compile-never-rejects",
  ...IDS.filter((id) => /^p1-signal-(compile|wasm-invoke)-/.test(id)),
];
const NEEDS_IMPORTS = [
  "p1-invoke-hung-import",
  "p1-wasm-invoke-hung-import",
  "p3-late-reply-dropped",
  ...RUN_STAGE, // a run-stage abort needs a parked import
];
// The script checks that finish in a few seconds: what a driver without wasmVerbs or slow checks still runs.
const FAST_SCRIPT = OLD_IDS.filter((id) => !SLOW.includes(id) && !WASM.includes(id));

type Suite = {
  contractChecks: Check[];
  runContract(make: MakeDriver, opts?: Opts): Promise<Report>;
};

let loaded: Suite | undefined;
async function suite(): Promise<Suite> {
  if (loaded) return loaded;
  const path = "../src/contract/index.ts";
  let ns: Partial<Suite>;
  try {
    ns = (await import(path)) as Partial<Suite>;
  } catch (e) {
    assert.fail(
      `packages/runner/src/contract/index.ts must exist and load: ${(e as Error).message}`,
    );
  }
  assert.ok(Array.isArray(ns.contractChecks), "src/contract/index.ts must export contractChecks");
  assert.equal(typeof ns.runContract, "function", "src/contract/index.ts must export runContract");
  loaded = ns as Suite;
  return loaded;
}
async function check(id: string): Promise<Check> {
  const c = (await suite()).contractChecks.find((x) => x.id === id);
  assert.ok(c, `no check has the id ${id}`);
  return c;
}
const run = async (id: string, make: MakeDriver, opts?: Opts) => (await check(id)).run(make, opts);

const esc = (s: string) => s.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
// The note's failure line: FAIL <id>: promise <n> (<rule>): <title>; observed <outcome JSON> after <ms> ms.
// The note gives one "<n>". Pinned here (ambiguity, listed in the report): promise numbers joined by " and ", so
// "promise 3" for one promise and "promise 1 and 2" for two.
async function assertFailLine(r: CheckResult, id: string) {
  const c = await check(id);
  assert.equal(r.status, "fail", `${id}: ${r.message}`);
  assert.equal(r.id, id);
  const re = new RegExp(
    "^FAIL " +
      esc(id) +
      ": promise " +
      c.promises.join(" and ") +
      " \\(" +
      esc(c.rule) +
      "\\): " +
      esc(c.title) +
      "; observed .* after \\d+ ms$",
    "s",
  );
  assert.match(r.message, re);
}

// ---------------------------------------------------------------------------------------------- fake drivers

type Flaw =
  | "loop-late"
  | "builtin-ok"
  | "builtin-huge"
  | "hung-import-reject"
  | "no-opts-reject"
  | "import-after"
  | "log-after"
  | "late-reply"
  | "end-other"
  | "validate-hang"
  | "compile-reject"
  | "wasm-loop-ok"
  | "wasm-hung-hang"
  | "queued-instant" // validate and compile answer ok at once, while every executor is busy
  | "queued-clock-late" // validate and compile wait for a free executor, then answer ok: the 10 s clock starts there
  // Signal flaws, each breaking one stage (the fake honours the signal everywhere else):
  | "sig-entry-runs" // a call aborted before it starts runs anyway
  | "sig-queue-ignored" // a call waiting for a slot ignores the abort
  | "sig-cold-ignored" // a call waiting for the gate (the cold load) ignores the abort
  | "sig-run-ignored" // a running call ignores the abort
  | "sig-queue-early" // a call that would wait for a slot answers a minted timeout at once, before any abort
  | "sig-cold-early" // a call that would wait for the gate answers a minted timeout at once, before any abort
  | "sig-run-late" // a running call ignores the abort and reaches its import 5.7 s in, so its own deadline ends it
  | "sig-host-error" // an abort is answered host-error
  | "sig-unminted" // an abort is answered with a timeout the host did not mint
  | "compile-undefined-reject" // compile rejects when called with undefined options
  | "compile-detached-reject"; // compile rejects for a detached (empty) component
type FakeOpts = {
  flaw?: Flaw;
  slots?: number; // calls that may run at once; the rest wait in a queue. Unset: no queue
  lagMs?: number; // an abort is answered this long after it is seen
  wasm?: boolean;
  maxMemoryBytes?: number;
  warmMs?: number;
  preempts?: boolean;
  asyncImports?: boolean;
  close?: "hang" | "reject";
  bMs?: number; // p4's guest B answers after this many ms instead of 1,500
  aMs?: number; // p4's guest A ends after this many ms instead of at its deadline
  aSilent?: boolean; // p4's guest A reaches its deadline before its start line: a slow executor start
  serial?: boolean; // one executor: a call queues behind the one running, and its deadline runs while it waits
  compileColdMs?: number; // the first compile call, well formed or not, takes this long: a cold toolchain
  queuedLimitMs?: number; // a validate or compile still waiting for a slot ends timeout after this long. Unset: 10 s
  reachMs?: number; // a compose guest reaches its import this long into the call: a slow executor start
};
type Rec = {
  made: number;
  closed: number;
  fired: number; // times a flawed branch ran: proves the check drove the fake the way the test expects
  dropped: number; // late replies the good fake's channel discarded
  queuedOut: number; // serial fake: calls that reached their deadline while still queued, so never ran
  aLogged: number; // times p4's guest A emitted its start line through onLog
  aborts: number; // aborted calls the fake answered
  queued: number; // calls that had to wait for a free slot
  gated: number; // calls that had to wait for the gate
  afterOpen: number; // calls that got past the gate
  gateOpened: number; // gates the check opened
  imports: number; // compose imports the fake served to a guest
  replies: { text: string; at: number }[]; // when each compose import answered
  timeoutAt: number[]; // when a compose guest ended at its deadline
  calls: {
    kind: "invoke" | "validate" | "compile" | "wasm";
    source?: string;
    input?: unknown;
    opts?: unknown;
    artifact?: unknown;
    inFlight: number;
    signalled?: boolean; // the call carried a signal
    aborted?: boolean; // the signal was already aborted when the call arrived
  }[];
};

const timeout = (): Outcome<Uint8Array> => ({
  ok: false,
  error: { code: "timeout", message: "deadline exceeded", minted: true },
});
const hostErr = (message = "bad call"): Outcome<never> => ({
  ok: false,
  error: { code: "host-error", message, minted: true },
});
const okOut = (s: string): Outcome<Uint8Array> => ({
  ok: true,
  value: new TextEncoder().encode(s),
});
const text = (v: unknown) =>
  typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array);
const LOOP = /for\s*\(\s*;\s*;\s*\)/;
const COMPOSE = /compose\s*\(/;
const A_START = /console\.log\(\s*['"]a['"]\s*\)/; // p4's guest A logs one line before it loops
const B_START = /console\.log\(\s*['"]b['"]\s*\)/; // guest B's start line, sent at concurrency 1 only
const SHA = "ab".repeat(32);
const ARTIFACT = Uint8Array.of(1, 2, 3, 4);

// One executor's channel to its guest. Replies from the host's import travel through it first in, first out.
type Msg = { text: string } | { failed: true };
type Channel = {
  busy: boolean;
  owner: number; // the call running on this executor, 0 when idle
  queue: Msg[];
  wake?: () => void;
};
const EXECUTORS = 9;
const LATE_REACH_MS = 5_700; // past the 5,000 ms an import may take to be reached, inside the run call's 6,500 ms

function makeFake(o: FakeOpts = {}) {
  const rec: Rec = {
    made: 0,
    closed: 0,
    fired: 0,
    dropped: 0,
    queuedOut: 0,
    aLogged: 0,
    aborts: 0,
    queued: 0,
    gated: 0,
    afterOpen: 0,
    gateOpened: 0,
    imports: 0,
    replies: [],
    timeoutAt: [],
    calls: [],
  };
  const make = (gate?: Promise<void>): ContractDriver => {
    rec.made++;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = (ms: number, signal?: AbortSignal) =>
      new Promise<void>((res) => {
        const done = () => {
          clearTimeout(t);
          timers.delete(t);
          res();
        };
        const t = setTimeout(done, ms);
        timers.add(t);
        if (signal?.aborted) done();
        else signal?.addEventListener("abort", done, { once: true });
      });
    const every = (fn: () => void, ms: number) => {
      const t = setInterval(fn, ms);
      timers.add(t);
      return () => {
        clearInterval(t);
        timers.delete(t);
      };
    };
    let opened = !gate;
    void gate?.then(() => {
      opened = true;
      rec.gateOpened++;
    });
    let inFlight = 0;
    let tail: Promise<unknown> = Promise.resolve(); // serial fake: the call that holds the one executor
    const running = new Set<(x: Outcome<Uint8Array>) => void>();
    const waiting = new Set<() => void>(); // serial fake: ends a call that is still queued
    const channels: Channel[] = Array.from({ length: EXECUTORS }, () => ({
      busy: false,
      owner: 0,
      queue: [],
    }));
    let seq = 0;
    let compiles = 0;
    const fire = () => void rec.fired++;
    // Signal handling. A flawed stage ignores the abort; the others answer it through aborted().
    const noteAbort = (s?: AbortSignal) => {
      if (!s) return;
      if (s.aborted) fire();
      else s.addEventListener("abort", fire, { once: true });
    };
    const abortOf = (s: AbortSignal) =>
      new Promise<"aborted">((res) => {
        if (s.aborted) res("aborted");
        else s.addEventListener("abort", () => res("aborted"), { once: true });
      });
    const aborted = async (): Promise<Outcome<Uint8Array>> => {
      rec.aborts++;
      if (o.lagMs) {
        fire();
        await later(o.lagMs);
      }
      if (o.flaw === "sig-host-error") {
        fire();
        return hostErr("aborted");
      }
      if (o.flaw === "sig-unminted") {
        fire();
        return { ok: false, error: { code: "timeout", message: "aborted", minted: false } };
      }
      return timeout();
    };
    // The signal a running guest honours.
    const sg = (opts: Call) =>
      o.flaw === "sig-run-ignored" || o.flaw === "sig-entry-runs" || o.flaw === "sig-run-late"
        ? undefined
        : opts.signal;
    const sigInfo = (s?: AbortSignal) => ({
      signalled: s instanceof AbortSignal,
      aborted: s?.aborted === true,
    });
    let free = o.slots ?? Number.POSITIVE_INFINITY;
    const waiters: (() => void)[] = [];
    const release = () => {
      const next = waiters.shift();
      if (next) next();
      else free++;
    };
    // Where a call waits before it runs: the entry check, the gate (a cold load), then a free slot (the queue).
    type Begun = { release: () => void } | { done: Outcome<Uint8Array> };
    const begin = async (signal: AbortSignal | undefined, ms: number): Promise<Begun> => {
      if (signal?.aborted) {
        if (o.flaw !== "sig-entry-runs") return { done: await aborted() };
        fire();
      }
      if (gate) {
        if (!opened) {
          rec.gated++;
          if (o.flaw === "sig-cold-early") {
            fire();
            return { done: timeout() };
          }
          const honour = o.flaw !== "sig-cold-ignored" && signal !== undefined;
          if (!honour) noteAbort(signal);
          const first = await Promise.race([
            gate.then(() => "open" as const),
            ...(honour ? [abortOf(signal)] : []),
          ]);
          if (first === "aborted") return { done: await aborted() };
        }
        rec.afterOpen++;
      }
      if (free > 0) {
        free--;
        return { release };
      }
      rec.queued++;
      if (o.flaw === "sig-queue-early") {
        fire();
        return { done: timeout() };
      }
      let take!: () => void;
      const got = new Promise<"slot">((res) => {
        take = () => res("slot");
        waiters.push(take);
      });
      const honour = o.flaw !== "sig-queue-ignored" && signal !== undefined;
      if (!honour) noteAbort(signal);
      const first = await Promise.race([
        got,
        later(ms).then(() => "deadline" as const),
        ...(honour ? [abortOf(signal)] : []),
      ]);
      if (first === "slot") return { release };
      const i = waiters.indexOf(take);
      if (i >= 0) waiters.splice(i, 1);
      else release(); // the slot was handed over as the wait ended
      return { done: first === "aborted" ? await aborted() : timeout() };
    };
    // The good driver tags a reply with its call and drops one whose call has ended. The broken driver queues every
    // reply on the channel, so a late reply is the first thing the next call on that executor reads.
    const deliver = (ch: Channel, id: number, m: Msg) => {
      if (o.flaw !== "late-reply" && ch.owner !== id) {
        rec.dropped++;
        return;
      }
      ch.queue.push(m);
      ch.wake?.();
    };
    const take = (ch: Channel) =>
      new Promise<Msg>((res) => {
        const read = () => {
          const m = ch.queue.shift();
          if (m) res(m);
        };
        ch.wake = read;
        read();
      });
    const importOnce = (opts: Call, ms: number) => {
      try {
        void Promise.resolve(
          opts.imports?.compose?.invoke?.("v", new Uint8Array(), { remainingMs: ms }),
        ).catch(() => {});
      } catch {}
    };
    // Races the call's compose.invoke against the deadline; the reply that arrives later is the caller's to drop.
    const composeRace = async (opts: Call) => {
      const pending = Promise.resolve().then(() => {
        rec.imports++;
        return opts.imports?.compose?.invoke?.("v", new Uint8Array(), {
          remainingMs: opts.deadlineMs,
        });
      });
      const first = await Promise.race([
        pending.then(
          (v) => ({ v }),
          () => ({ failed: true }),
        ),
        later(opts.deadlineMs, sg(opts)).then(() => "deadline" as const),
      ]);
      return { pending, first };
    };
    const header = (a: Uint8Array, opts: WasmCall, max: number) =>
      a.length === ARTIFACT.length &&
      opts.expectedSha256 === SHA &&
      Number.isInteger(opts.fuel) &&
      opts.fuel >= 1 &&
      opts.fuel <= 100_000_000_000 &&
      Number.isInteger(opts.memoryBytes) &&
      opts.memoryBytes >= 65_536 &&
      opts.memoryBytes <= max;
    // The queued checks' subject calls: instant, or only once no script call is left running.
    const queuedAnswer = async () => {
      if (o.flaw === "queued-instant") {
        if (inFlight > 0) fire();
      } else if (o.flaw === "queued-clock-late") {
        fire();
        while (inFlight > 0) await later(20);
      }
    };

    const reachMs = o.reachMs ?? (o.flaw === "sig-run-late" ? LATE_REACH_MS : 0);

    const guest = async (source: string, opts: Call): Promise<Outcome<Uint8Array>> => {
      let d = opts.deadlineMs;
      if (o.flaw === "sig-run-ignored") noteAbort(opts.signal);
      // The deadline runs from the call's start, so the wait before the import comes off it.
      if (reachMs > 0 && COMPOSE.test(source) && !LOOP.test(source)) {
        if (o.flaw) fire();
        await later(reachMs);
        d -= reachMs;
      }
      if (A_START.test(source) && LOOP.test(source)) {
        if (opts.onLog && !o.aSilent) {
          rec.aLogged++;
          opts.onLog({ stream: "log", level: "info", line: '"a"', truncated: false });
        }
        await later(o.aMs ?? d);
        if (o.flaw === "end-other") {
          fire();
          for (const other of running) other(timeout());
          for (const end of waiting) end();
        }
        return timeout();
      }
      if (/return\s*['"]b['"]/.test(source)) {
        if (B_START.test(source)) {
          opts.onLog?.({ stream: "log", level: "info", line: '"b"', truncated: false });
        }
        return new Promise((res) => {
          running.add(res);
          void later(o.bMs ?? 1_500).then(() => res(okOut("b")));
        });
      }
      if (/console\.log\(/.test(source)) {
        const stop = every(
          () => opts.onLog?.({ stream: "log", level: "info", line: '"x"', truncated: false }),
          20,
        );
        await later(d);
        if (o.flaw === "log-after") fire();
        else stop();
        return timeout();
      }
      if (LOOP.test(source) && COMPOSE.test(source)) {
        const stop = every(() => importOnce(opts, d), 20);
        await later(d);
        if (o.flaw === "import-after") fire();
        else stop();
        return timeout();
      }
      if (COMPOSE.test(source)) {
        if (o.flaw === "hung-import-reject") {
          fire();
          throw new Error("driver bug");
        }
        const ch = channels.find((c) => !c.busy) ?? (channels[0] as Channel);
        const id = ++seq;
        ch.busy = true;
        ch.owner = id;
        try {
          void Promise.resolve()
            .then(() => {
              rec.imports++;
              return opts.imports?.compose?.invoke?.("v", new Uint8Array(), { remainingMs: d });
            })
            .then(
              (v) => {
                rec.replies.push({ text: text(v), at: performance.now() });
                deliver(ch, id, { text: text(v) });
              },
              () => deliver(ch, id, { failed: true }),
            );
          const first = await Promise.race([
            take(ch),
            later(d, sg(opts)).then(() => "deadline" as const),
          ]);
          if (first === "deadline") {
            rec.timeoutAt.push(performance.now());
            return sg(opts)?.aborted ? aborted() : timeout();
          }
          if ("failed" in first) return hostErr("import failed");
          if (o.flaw === "late-reply" && first.text === "late") fire();
          return okOut(first.text);
        } finally {
          ch.busy = false;
          ch.owner = 0;
          ch.wake = undefined;
        }
      }
      if (/\(a\+\)\+/.test(source)) {
        if (o.flaw === "builtin-ok") {
          fire();
          return okOut("false");
        }
        if (o.flaw === "builtin-huge") {
          fire();
          return {
            ok: false,
            error: { code: "internal", message: "x".repeat(5_000), minted: true },
          };
        }
        await later(d);
        return timeout();
      }
      if (LOOP.test(source)) {
        if (o.flaw === "loop-late") {
          fire();
          await later(1_800);
          return timeout();
        }
        await later(d, sg(opts));
        return sg(opts)?.aborted ? aborted() : timeout();
      }
      await later(o.warmMs ?? 0);
      return okOut("1");
    };

    const driver: ContractDriver = {
      preempts: o.preempts ?? true,
      asyncImports: o.asyncImports ?? true,
      async validate(source, vopts) {
        rec.calls.push({
          kind: "validate",
          source,
          opts: vopts,
          inFlight,
          ...sigInfo(vopts?.signal),
        });
        if (o.flaw === "validate-hang") {
          fire();
          return new Promise(() => {});
        }
        if (typeof source !== "string") return hostErr("source must be a string");
        if (/return\s*\+\s*;/.test(source)) {
          return {
            ok: false,
            error: { code: "invalid-script", message: "syntax error", minted: true },
          };
        }
        const began = await begin(vopts?.signal, o.queuedLimitMs ?? 10_000);
        if ("done" in began) return began.done as unknown as Outcome<void>;
        try {
          await queuedAnswer();
          return { ok: true, value: undefined };
        } finally {
          began.release();
        }
      },
      async invoke(source, input, opts) {
        rec.calls.push({ kind: "invoke", source, input, opts, inFlight, ...sigInfo(opts?.signal) });
        inFlight++;
        let done = () => {};
        try {
          if (o.flaw === "no-opts-reject") {
            if (opts === undefined) fire();
            void opts.deadlineMs; // a careless driver: TypeError, so the promise rejects
          } else if (
            !(input instanceof Uint8Array) ||
            !opts ||
            typeof opts.deadlineMs !== "number" ||
            !Number.isFinite(opts.deadlineMs) ||
            opts.deadlineMs < 0
          ) {
            return hostErr();
          }
          const began = await begin(opts.signal, opts.deadlineMs);
          if ("done" in began) return began.done;
          done = began.release;
          if (o.serial) {
            const prev = tail;
            let release: () => void = () => {};
            const mine = new Promise<void>((r) => (release = r));
            tail = prev.then(() => mine);
            const gate = await Promise.race([
              prev.then(() => "turn" as const),
              later(opts.deadlineMs).then(() => "deadline" as const),
              new Promise<"deadline">((res) => waiting.add(() => res("deadline"))),
            ]);
            if (gate === "deadline") {
              rec.queuedOut++;
              release();
              return timeout();
            }
            try {
              return await guest(source, opts);
            } finally {
              release();
            }
          }
          return await guest(source, opts);
        } finally {
          inFlight--;
          done();
        }
      },
      async close() {
        rec.closed++;
        for (const t of timers) clearTimeout(t);
        timers.clear();
        if (o.close === "hang") return new Promise<void>(() => {});
        if (o.close === "reject") throw new Error("close failed");
      },
    };
    if (o.wasm) {
      const max = o.maxMemoryBytes ?? 512 * MiB;
      (driver as { wasmVerbs?: ContractDriver["wasmVerbs"] }).wasmVerbs = {
        maxMemoryBytes: max,
        async compile(component, copts) {
          if (compiles++ === 0 && o.compileColdMs) await later(o.compileColdMs);
          rec.calls.push({
            kind: "compile",
            input: component,
            opts: copts,
            inFlight,
            ...sigInfo(copts?.signal),
          });
          if (o.flaw === "compile-reject") {
            fire();
            throw new Error("driver bug");
          }
          if (o.flaw === "compile-undefined-reject" && copts === undefined) {
            fire();
            void (copts as unknown as { recompile: boolean }).recompile; // the TypeError a careless driver throws
          }
          if (o.flaw === "compile-detached-reject" && component.byteLength === 0) {
            fire();
            throw new Error("driver bug");
          }
          if (!copts || !(component instanceof Uint8Array) || component.byteLength === 0) {
            return hostErr("bad compile call");
          }
          const began = await begin(copts.signal, o.queuedLimitMs ?? 10_000);
          if ("done" in began) return began.done as never;
          try {
            await queuedAnswer();
            return {
              ok: true,
              value: { artifactSha256: SHA, imports: [], functions: [], artifact: ARTIFACT },
            };
          } finally {
            began.release();
          }
        },
        async invoke(artifact, input, opts) {
          rec.calls.push({
            kind: "wasm",
            input,
            opts,
            artifact,
            inFlight,
            ...sigInfo(opts?.signal),
          });
          const began = await begin(opts.signal, opts.deadlineMs);
          if ("done" in began) return began.done;
          if (o.flaw === "sig-run-ignored") noteAbort(opts.signal);
          try {
            if (!header(artifact, opts, max)) {
              return {
                ok: false,
                error: { code: "internal", message: "bad header", minted: true },
              };
            }
            if (input[0] === 1) {
              if (o.flaw === "wasm-loop-ok") {
                fire();
                return okOut("");
              }
              await later(opts.deadlineMs, sg(opts));
              return sg(opts)?.aborted ? aborted() : timeout();
            }
            if (input[0] === 5) {
              if (o.flaw === "wasm-hung-hang") {
                fire();
                return new Promise(() => {});
              }
              let timed = opts;
              if (reachMs > 0) {
                if (o.flaw) fire();
                await later(reachMs);
                timed = { ...opts, deadlineMs: opts.deadlineMs - reachMs };
              }
              const { first } = await composeRace(timed);
              if (first !== "deadline") return hostErr("import failed");
              return sg(opts)?.aborted ? aborted() : timeout();
            }
            return okOut(text(input.slice(1)));
          } finally {
            began.release();
          }
        },
      };
    }
    return driver;
  };
  const makeGated = (gate: Promise<void>) => make(gate);
  return { make, makeGated, rec };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const optsOf = (c: { opts?: unknown } | undefined) => (c?.opts ?? {}) as Call;

/** The part of a failure line after "observed ": what the check saw. */
const observed = (r: CheckResult) => {
  const m = /; observed (.*) after \d+ ms$/s.exec(r.message);
  assert.ok(m, r.message);
  return m[1] as string;
};

// ---------------------------------------------------------------------------------------------------- shape

describe("the exported shape", () => {
  test("contractChecks has the 29 ids in the pinned order, with their promises and rules", async () => {
    // The first fourteen are slice 1's and slice 2's; then p1-compile-never-rejects; then the signal checks by call
    // (invoke, validate, compile, wasm-invoke) and stage (entry, queue, cold, run). validate and compile have no run.
    const { contractChecks } = await suite();
    assert.deepEqual(
      contractChecks.map((c) => c.id),
      IDS,
    );
    for (const [i, [id, promises, rule]] of TABLE.entries()) {
      const c = contractChecks[i] as Check;
      assert.deepEqual([...c.promises], promises, id);
      assert.equal(c.rule, rule, id);
      assert.ok(typeof c.title === "string" && c.title.length > 0, `${id} needs a title`);
      assert.equal(typeof c.run, "function", id);
    }
    assert.equal(
      new Set(contractChecks.map((c) => c.title)).size,
      IDS.length,
      "titles are distinct",
    );
  });

  test("9b.01 the entry's runtime exports are these five and no other", async () => {
    // A sixth export would be public surface the plan does not list.
    const ns = (await import("../src/contract/index.ts")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(ns).sort(), [
      "contractChecks",
      "faultChecks",
      "notApplicable",
      "runContract",
      "runFaultChecks",
    ]);
  });

  test("slow: false reports the two slow ids skipped and runs none of their driver calls", async () => {
    const f = makeFake({ wasm: true });
    for (const id of SLOW) {
      const r = await run(id, f.make, { slow: false });
      assert.equal(r.status, "skipped", `${id}: ${r.message}`);
      assert.equal(r.id, id);
      assert.ok(r.message.length > 0 && Number.isFinite(r.ms) && r.ms >= 0);
    }
    assert.deepEqual(f.rec.calls, [], "a skipped check must not drive the driver");
  });

  test("runContract rejects a concurrency that is not an integer from 1 to 9 with a RangeError", async () => {
    const { runContract } = await suite();
    for (const concurrency of [0, 10, 1.5, "2" as unknown as number]) {
      await assert.rejects(
        runContract(makeFake({ preempts: false }).make, { concurrency }),
        RangeError,
        JSON.stringify(concurrency),
      );
    }
  });

  test("a queuedLimitMs that is not an integer from 5500 to 300000 is a RangeError from runContract and a fail from run", async () => {
    const { runContract } = await suite();
    for (const queuedLimitMs of [
      0,
      5_499, // lower, a driver's own limit could end a call before a late abort, or inside its 1 s window
      300_001,
      6000.5,
      Number.NaN,
      "6000" as unknown as number,
    ]) {
      const f = makeFake({ preempts: false });
      const what = String(queuedLimitMs);
      await assert.rejects(runContract(f.make, { queuedLimitMs }), RangeError, what);
      const r = await run("p1-validate-queued", f.make, { queuedLimitMs });
      assert.equal(r.status, "fail", what);
      assert.match(observed(r), /queuedLimitMs must be an integer from 5500 to 300000/);
      assert.equal(f.rec.made, 0, "a bad option makes no driver");
    }
  });
});

// ------------------------------------------------------------------ a driver that breaks one promise fails it

type Broken = {
  id: string;
  flaw: Flaw;
  wasm: boolean;
  // What the failure line must show of the observed value: the flaw, not only that something failed.
  seen: (obs: string) => void;
  // Wall-clock bounds in ms for the check, when the flaw is a time.
  wall?: [min: number, max: number];
};
const match = (re: RegExp) => (obs: string) => assert.match(obs, re);
const BROKEN: Broken[] = [
  {
    id: "p1-invoke-loop",
    flaw: "loop-late",
    wasm: false,
    seen: match(/"code":"timeout"/),
    wall: [1_700, 6_500],
  },
  {
    id: "p1-invoke-builtin",
    flaw: "builtin-ok",
    wasm: false,
    seen: match(/"ok":true.*"text":"false"/),
  },
  {
    id: "p1-invoke-hung-import",
    flaw: "hung-import-reject",
    wasm: false,
    seen: match(/"rejected":"driver bug"/),
  },
  {
    id: "p1-invoke-never-rejects",
    flaw: "no-opts-reject",
    wasm: false,
    seen: match(/"call":"no opts".*"rejected":/),
  },
  {
    id: "p3-no-import-after-settle",
    flaw: "import-after",
    wasm: false,
    seen: (obs) => afterGrew(obs, "imports"),
  },
  {
    id: "p3-no-log-after-settle",
    flaw: "log-after",
    wasm: false,
    seen: (obs) => afterGrew(obs, "log lines"),
  },
  { id: "p3-late-reply-dropped", flaw: "late-reply", wasm: false, seen: match(/"text":"late"/) },
  {
    id: "p4-end-one-not-other",
    flaw: "end-other",
    wasm: false,
    seen: match(/"B":\{"ok":false,"error":\{"code":"timeout"/),
  },
  // Never settles: the 16 s backstop (10 s limit + 1 s grace + 5 s) turns it into a fail.
  {
    id: "p1-validate-settles",
    flaw: "validate-hang",
    wasm: false,
    seen: match(/"hung":"no settle within 16000 ms"/),
    wall: [15_500, 16_800],
  },
  {
    id: "p1-compile-settles",
    flaw: "compile-reject",
    wasm: true,
    seen: match(/"rejected":"driver bug"/),
  },
  { id: "p1-wasm-invoke-loop", flaw: "wasm-loop-ok", wasm: true, seen: match(/"ok":true/) },
  // Never settles: the 6.5 s backstop (500 ms limit + 1 s grace + 5 s).
  {
    id: "p1-wasm-invoke-hung-import",
    flaw: "wasm-hung-hang",
    wasm: true,
    seen: match(/"hung":"no settle within 6500 ms"/),
    wall: [6_000, 8_000],
  },
  // The queued checks need a negative each: a validate or compile that answers ok at once does not queue.
  {
    id: "p1-validate-queued",
    flaw: "queued-instant",
    wasm: false,
    seen: match(/"ok":true/),
    wall: [0, 4_000],
  },
  {
    id: "p1-compile-queued",
    flaw: "queued-instant",
    wasm: true,
    seen: match(/"ok":true/),
    wall: [0, 4_000],
  },
  // The executors free up at 13 s, the fillers' deadline: a clock that starts there answers ok about 13 s in.
  {
    id: "p1-validate-queued",
    flaw: "queued-clock-late",
    wasm: false,
    seen: match(/"ok":true/),
    wall: [12_500, 15_500],
  },
  {
    id: "p1-compile-queued",
    flaw: "queued-clock-late",
    wasm: true,
    seen: match(/"ok":true/),
    wall: [12_500, 15_500],
  },
];

/** The silence checks' observed object: the count heard after the settle must exceed the count at the settle. */
function afterGrew(obs: string, what: string) {
  const m = new RegExp('"' + what + '":\\{"atSettle":(\\d+),"afterWait":(\\d+)\\}').exec(obs);
  assert.ok(m, obs);
  assert.ok(Number(m[2]) > Number(m[1]), obs);
}

// -------------------------------------------- a driver that keeps the promises with timers alone passes (black box)

// The two runs overlap: they are timers only, and one run each is the proof of its own claim.
describe("a hand-written driver that keeps the promises passes the script checks", {
  concurrency: true,
}, () => {
  test("runContract with slow: false reports pass, not-applicable and skipped, and is not ok", {
    timeout: 90_000,
  }, async () => {
    const { runContract } = await suite();
    const f = makeFake({ slots: 2 }); // two slots, the default concurrency, so the queue checks queue
    const report = await runContract(f.make, { slow: false });
    const by = new Map(report.results.map((r) => [r.id, r.status]));
    assert.deepEqual(
      report.results.map((r) => r.id),
      IDS,
      "list order",
    );
    for (const r of report.results) {
      if (r.status === "pass") assert.ok(r.message.startsWith("PASS " + r.id), r.message);
    }
    for (const id of FAST_SCRIPT) assert.equal(by.get(id), "pass", id);
    // The script signal checks that need no gate pass; without makeGated the cold ones are skipped.
    for (const id of SIGNAL.filter((x) => !WASM.includes(x) && !COLD.includes(x))) {
      assert.equal(by.get(id), "pass", id);
    }
    assert.equal(by.get("p1-signal-invoke-cold"), "skipped");
    assert.equal(by.get("p1-signal-validate-cold"), "skipped");
    assert.equal(by.get("p1-validate-queued"), "skipped");
    // p1-compile-queued is slow and needs wasmVerbs; the note does not say which wins (skipped or not-applicable).
    assert.ok(["skipped", "not-applicable"].includes(by.get("p1-compile-queued") as string));
    for (const id of WASM.filter((x) => x !== "p1-compile-queued" && !COLD.includes(x))) {
      assert.equal(by.get(id), "not-applicable", id);
    }
    // No wasmVerbs and no makeGated: the note does not say whether skipped or not-applicable wins.
    for (const id of WASM.filter((x) => COLD.includes(x))) {
      assert.ok(["skipped", "not-applicable"].includes(by.get(id) as string), id);
    }
    assert.equal(report.ok, false, "a skipped check means the driver is not shown to pass");
    assert.equal(report.lines.length, report.results.length);
    for (const [i, line] of report.lines.entries()) {
      assert.equal(line, (report.results[i] as CheckResult).message);
    }
    // Every driver made is closed; the skipped checks make none, so the exact count is not pinned.
    assert.equal(f.rec.fired, 0);
    assert.ok(f.rec.made >= OLD_IDS.length - SLOW.length);
    assert.equal(f.rec.closed, f.rec.made);
  });

  test("the failing driver's report line is the check's failure message", {
    timeout: 60_000,
  }, async () => {
    const { runContract } = await suite();
    const bad = makeFake({ flaw: "builtin-ok" });
    const report = await runContract(bad.make, { slow: false });
    const i = report.results.findIndex((r) => r.id === "p1-invoke-builtin");
    assert.equal(report.results[i]?.status, "fail");
    assert.equal(report.lines[i], report.results[i]?.message);
    assert.equal(report.ok, false);
    assert.ok(bad.rec.fired > 0);
  });
});

describe("what the suite asks of a driver", () => {
  test("it warms with concurrency parallel return-1 calls at 30,000 ms, then times the loop at 500 ms", {
    timeout: 30_000,
  }, async () => {
    for (const concurrency of [1, 3, 9]) {
      const f = makeFake({ warmMs: 40 });
      const r = await run("p1-invoke-loop", f.make, { concurrency });
      assert.equal(r.status, "pass", r.message);
      const calls = f.rec.calls.filter((c) => c.kind === "invoke");
      assert.ok(calls.length > concurrency, "the warm calls and the timed call reached the driver");
      for (const [i, c] of calls.slice(0, concurrency).entries()) {
        assert.match(c.source as string, /return 1\b/, `warm call ${i}`);
        assert.equal((c.opts as Call | undefined)?.deadlineMs, 30_000);
        assert.equal(c.inFlight, i, "warm calls start together, before any of them ends");
      }
      const timed = calls[concurrency];
      assert.match(timed?.source as string, /for\s*\(\s*;\s*;\s*\)/);
      assert.equal(optsOf(timed).deadlineMs, 500);
      assert.equal(timed?.inFlight, 0, "the timed call starts after the warm calls settle");
    }
  });

  test("the default concurrency is 2", async () => {
    const f = makeFake({ warmMs: 40 });
    await run("p1-invoke-loop", f.make);
    const calls = f.rec.calls.filter((c) => c.kind === "invoke");
    assert.match(calls[1]?.source as string, /return 1\b/);
    assert.equal(calls[1]?.inFlight, 1);
    assert.match(calls[2]?.source as string, /for\s*\(\s*;\s*;\s*\)/);
  });

  test("p3-late-reply-dropped: A at 500 ms, then one B per concurrency at 30,000 ms, started together; the late reply lands before any B's own", async () => {
    for (const concurrency of [1, 3]) {
      const f = makeFake();
      const r = await run("p3-late-reply-dropped", f.make, { concurrency });
      assert.equal(r.status, "pass", r.message);
      const guests = f.rec.calls.filter(
        (c) => c.kind === "invoke" && COMPOSE.test(c.source as string),
      );
      assert.equal(guests.length, 1 + concurrency, "A and one B per executor");
      assert.equal(optsOf(guests[0]).deadlineMs, 500);
      for (const [i, b] of guests.slice(1).entries()) {
        assert.equal((b.opts as Call).deadlineMs, 30_000);
        assert.equal(b.inFlight, i, "the Bs start together, before any of them ends");
      }
      // A late reply must arrive while a B waits, and the Bs' own replies only after it.
      const late = f.rec.replies.find((x) => x.text === "late");
      const own = f.rec.replies.filter((x) => x.text === "own");
      const aEnd = f.rec.timeoutAt[0];
      assert.ok(late && aEnd !== undefined, "the late reply was delivered after A ended");
      assert.ok(late.at - aEnd >= 250 && late.at - aEnd < 1_500, "late at +" + (late.at - aEnd));
      assert.equal(own.length, concurrency);
      for (const x of own) {
        assert.ok(
          x.at - late.at >= 250,
          "own reply " + (x.at - late.at) + " ms after the late one",
        );
      }
      assert.ok(f.rec.dropped >= 1, "the good driver's channel dropped the late reply");
    }
  });

  test("p4-end-one-not-other: B first at 30,000 ms, then A at 500 ms with a start line counted through onLog", async () => {
    const f = makeFake();
    const r = await run("p4-end-one-not-other", f.make);
    assert.equal(r.status, "pass", r.message);
    assert.match(r.message, /B ran beside A/);
    const [b, a] = f.rec.calls.filter((c) => c.kind === "invoke").slice(2);
    assert.match(b?.source as string, /return\s*['"]b['"]/);
    assert.equal(optsOf(b).deadlineMs, 30_000);
    const src = a?.source as string;
    assert.ok(A_START.test(src) && LOOP.test(src), "A logs 'a' and loops: " + src);
    assert.ok(src.search(A_START) < src.search(LOOP), "the line comes before the loop");
    assert.equal(optsOf(a).deadlineMs, 500);
    assert.equal(
      typeof (a?.opts as Call | undefined)?.onLog,
      "function",
      "A's start is counted through onLog",
    );
    assert.equal(f.rec.aLogged, 1);
  });

  test("p4-end-one-not-other says A did not start when one executor queued it behind B", async () => {
    const f = makeFake({ serial: true });
    const r = await run("p4-end-one-not-other", f.make);
    // Pass is unchanged: A ends as a timeout within 1,500 ms and B answers b. The message says what was shown.
    assert.equal(r.status, "pass", r.message);
    assert.equal(f.rec.queuedOut, 1, "A reached its deadline in the queue and never ran");
    assert.equal(f.rec.aLogged, 0);
    assert.match(r.message, /A did not start beside B/);
    assert.doesNotMatch(r.message, /B ran beside A/);
  });

  test("p4-end-one-not-other does not claim isolation when A starts only after B settled", async () => {
    // B settles at 20 ms; A starts after that, logs and ends. A's line arrived too late to show isolation.
    const f = makeFake({ bMs: 20 });
    const r = await run("p4-end-one-not-other", f.make);
    assert.equal(r.status, "pass", r.message);
    assert.equal(f.rec.aLogged, 1, "A ran and logged, after B had settled");
    assert.match(r.message, /A did not start beside B/);
    assert.doesNotMatch(r.message, /B ran beside A/);
  });

  describe("p4-end-one-not-other at concurrency 1", () => {
    const p4 = (o: FakeOpts) => {
      const f = makeFake(o);
      return { f, r: run("p4-end-one-not-other", f.make, { concurrency: 1 }) };
    };

    test("A runs first and B waits behind it: A ends at its limit and B still answers", async () => {
      const { f, r } = p4({ serial: true });
      const got = await r;
      assert.equal(got.status, "pass", got.message);
      assert.match(got.message, /B started after A ended/);
      const calls = f.rec.calls.filter((c) => c.kind === "invoke");
      assert.equal(calls.length, 3, "one warm call, A and B");
      const [, a, b] = calls;
      assert.ok(A_START.test(a?.source as string) && LOOP.test(a?.source as string));
      assert.equal(optsOf(a).deadlineMs, 500);
      assert.match(b?.source as string, /return\s*['"]b['"]/);
      assert.equal(optsOf(b).deadlineMs, 30_000);
      assert.equal(b?.inFlight, 1, "B was sent while A was unsettled");
      assert.equal(f.rec.queuedOut, 0, "B outlived its wait");
    });

    test("a driver that ends the queued call with A fails, and the line shows B", async () => {
      const { f, r } = p4({ serial: true, flaw: "end-other" });
      const got = await r;
      await assertFailLine(got, "p4-end-one-not-other");
      assert.match(got.message, /"B":\{"ok":false,"error":\{"code":"timeout"/);
      assert.equal(f.rec.fired, 1);
    });

    test("a driver that runs the two at once passes, and the message says so", async () => {
      const got = await p4({}).r;
      assert.equal(got.status, "pass", got.message);
      assert.match(got.message, /B ran beside A/);
    });

    test("a driver that ends A past the bound fails, and the line shows A", async () => {
      const got = await p4({ serial: true, aMs: 2_500 }).r;
      await assertFailLine(got, "p4-end-one-not-other");
      assert.match(got.message, /"A":\{"ok":false,"error":\{"code":"timeout"/);
    });

    test("it says so when A ended before B was sent", async () => {
      const got = await p4({ serial: true, aMs: 0 }).r;
      assert.equal(got.status, "pass", got.message);
      assert.match(got.message, /A ended before B was sent/);
    });

    test("it says A did not start when A's limit passed before its start line", async () => {
      const got = await p4({ serial: true, aSilent: true }).r;
      assert.equal(got.status, "pass", got.message);
      assert.match(got.message, /A did not start/);
      assert.doesNotMatch(got.message, /B started|beside/);
    });

    test("a real pool of one passes", { timeout: 60_000 }, async () => {
      ensureGen();
      const got = await run(
        "p4-end-one-not-other",
        () => createPool({ size: 1 }) as unknown as ContractDriver,
        {
          concurrency: 1,
        },
      );
      assert.equal(got.status, "pass", got.message);
      assert.match(got.message, /B started after A ended/);
    });
  });

  test("the queued checks warm first, then fill every executor with a loop that outlasts the limit, then ask", async () => {
    for (const [id, wasm] of [
      ["p1-validate-queued", false],
      ["p1-compile-queued", true],
    ] as const) {
      const f = makeFake({ wasm, flaw: "queued-instant" }); // fails at once, so the order is what is read
      const r = await run(id, f.make, { concurrency: 3 });
      assert.equal(r.status, "fail", r.message);
      const calls = f.rec.calls.filter((c) => c.kind === "invoke");
      assert.equal(calls.length, 6, id + ": three warm calls and three fillers");
      for (const [i, c] of calls.slice(0, 3).entries()) {
        assert.match(c.source as string, /return 1\b/, id + " warm " + i);
        assert.equal((c.opts as Call).deadlineMs, 30_000);
        assert.equal(c.inFlight, i);
      }
      for (const [i, c] of calls.slice(3).entries()) {
        assert.ok(LOOP.test(c.source as string), id + " filler " + i);
        assert.ok((c.opts as Call).deadlineMs > 11_000, "the filler outlasts the 10 s limit");
        assert.ok((c.opts as Call).signal instanceof AbortSignal, "the fillers are abortable");
        assert.equal(c.inFlight, i, "the fillers start together");
      }
      const subject = f.rec.calls.filter((c) => c.kind === (wasm ? "compile" : "validate")).at(-1);
      assert.equal(subject?.inFlight, 3, id + ": the subject call meets three busy executors");
    }
  });

  // The fake ends a waiting call at 5.5 s, or at 7.5 s. The suite holds it to the limit it is told, and keeps the queue full past it.
  test("queuedLimitMs is the limit the queued checks hold a driver to", {
    timeout: 60_000,
  }, async () => {
    for (const [id, wasm] of [
      ["p1-validate-queued", false],
      ["p1-compile-queued", true],
    ] as const) {
      const make = (queuedLimitMs: number) => makeFake({ wasm, slots: 2, queuedLimitMs });
      const good = make(5_500);
      const ok = await run(id, good.make, { queuedLimitMs: 5_500 });
      assert.equal(ok.status, "pass", ok.message);
      assert.ok(ok.ms >= 5_400 && ok.ms < 6_500, id + ": the call waited out its limit, " + ok.ms);
      const fillers = good.rec.calls.filter((c) => LOOP.test(c.source ?? ""));
      assert.deepEqual(
        fillers.map((c) => optsOf(c).deadlineMs),
        [8_500, 8_500],
        "limit + 3 s",
      );

      const late = await run(id, make(7_500).make, { queuedLimitMs: 5_500 });
      await assertFailLine(late, id);
      assert.match(observed(late), /"timeout"/, "ended, but past the limit it was held to");
    }
  });

  test("p1-invoke-never-rejects calls with no opts, a NaN deadline and an ArrayBuffer input", async () => {
    const f = makeFake();
    const r = await run("p1-invoke-never-rejects", f.make);
    assert.equal(r.status, "pass", r.message);
    const timed = f.rec.calls.filter((c) => c.kind === "invoke").slice(2);
    assert.equal(timed.length, 3, "three timed calls after the two warm ones");
    assert.equal(timed[0]?.opts, undefined);
    assert.ok(Number.isNaN((timed[1]?.opts as Call | undefined)?.deadlineMs));
    assert.ok(timed[2]?.input instanceof ArrayBuffer);
  });

  test("p1-validate-settles validates a valid source, a syntax error and the number 42", async () => {
    const f = makeFake();
    const r = await run("p1-validate-settles", f.make);
    assert.equal(r.status, "pass", r.message);
    const v = f.rec.calls.filter((c) => c.kind === "validate");
    assert.equal(v.length, 3);
    assert.equal(typeof v[0]?.source, "string");
    assert.match(v[1]?.source as string, /return\s*\+\s*;/);
    assert.equal(v[2]?.source as unknown, 42);
  });

  test("the wasm checks compile the probe, run it with its fuel, memory and the compile's hash, at 500 ms", async () => {
    for (const [maxMemoryBytes, memory] of [
      [512 * MiB, 4 * MiB],
      [1 * MiB, 1 * MiB], // min(4 MiB, the driver's ceiling)
    ] as const) {
      for (const [id, first] of [
        ["p1-wasm-invoke-loop", 1],
        ["p1-wasm-invoke-hung-import", 5],
      ] as const) {
        const f = makeFake({ wasm: true, maxMemoryBytes });
        const r = await run(id, f.make);
        assert.equal(r.status, "pass", `${id}: ${r.message}`);
        const compiles = f.rec.calls.filter((c) => c.kind === "compile");
        assert.ok(compiles.length >= 1, "the probe was compiled");
        assert.deepEqual(compiles[0]?.input, new Uint8Array(fixture("probe")));
        assert.deepEqual(compiles[0]?.opts, { recompile: false });
        const timed = f.rec.calls.filter((c) => c.kind === "wasm").at(-1);
        const o = timed?.opts as WasmCall;
        assert.equal(o.deadlineMs, 500);
        assert.equal(o.fuel, 100_000_000_000);
        assert.equal(o.memoryBytes, memory);
        assert.equal(o.expectedSha256, SHA);
        assert.deepEqual(timed?.artifact, ARTIFACT);
        const input = timed?.input as Uint8Array;
        assert.equal(input[0], first);
        if (first === 5) assert.deepEqual([...input], [5, 1, 118]);
        else assert.deepEqual([...input], [1]);
      }
    }
  });
});

// ------------------------------------------------------------------------------------- drivers it does not cover

describe("drivers the promises do not cover", () => {
  const PREEMPT_MSG = "the promises apply to a driver with preempts: true";

  test("a driver whose preempts is not true gets every check not-applicable and the suite is not ok", async () => {
    const { runContract } = await suite();
    const f = makeFake({ preempts: false, wasm: true });
    // makeGated is given so no cold check is skipped for lack of it: whether skipped or not-applicable wins for a
    // driver without preempts and no makeGated is not in the note.
    const report = await runContract(f.make, { makeGated: f.makeGated });
    assert.deepEqual(
      report.results.map((r) => [r.id, r.status]),
      IDS.map((id) => [id, "not-applicable"]),
    );
    for (const r of report.results) assert.ok(r.message.includes(PREEMPT_MSG), r.message);
    assert.equal(report.ok, false, "nothing was shown, so the driver cannot claim the suite");
    assert.deepEqual(f.rec.calls, [], "no check drives a driver the promises do not cover");
  });

  test("the in-process runner gets every check not-applicable and the suite is not ok", async () => {
    const { runContract } = await suite();
    const report = await runContract(runnerDriver, { makeGated: runnerDriver });
    assert.deepEqual(
      report.results.map((r) => [r.id, r.status]),
      IDS.map((id) => [id, "not-applicable"]),
    );
    for (const r of report.results) assert.ok(r.message.includes(PREEMPT_MSG), r.message);
    assert.equal(report.ok, false);
  });

  test("a driver whose asyncImports is not true gets the never-answering-import checks and the run-stage signal checks not-applicable", async () => {
    for (const id of NEEDS_IMPORTS) {
      const f = makeFake({ asyncImports: false, wasm: true });
      const r = await run(id, f.make);
      assert.equal(r.status, "not-applicable", `${id}: ${r.message}`);
      assert.ok(r.message.length > 0);
    }
    const f = makeFake({ asyncImports: false });
    assert.equal(
      (await run("p1-invoke-loop", f.make)).status,
      "pass",
      "the other checks still run",
    );
  });

  test("a driver without wasmVerbs gets the wasm checks not-applicable, naming the missing member", async () => {
    for (const id of WASM) {
      const f = makeFake();
      const r = await run(id, f.make, { makeGated: f.makeGated });
      assert.equal(r.status, "not-applicable", `${id}: ${r.message}`);
      assert.ok(r.message.includes("the driver has no wasmVerbs"), r.message);
      assert.deepEqual(f.rec.calls, [], "a not-applicable check drives nothing");
    }
  });
});

// ------------------------------------------------------------------------------------------ the real pool

// Typed against the exported ContractDriver with no cast: a change in the pool's or the runner's shape that the
// suite's structural types miss fails pnpm typecheck here.
const wasmLoader = () => ({
  bytes: async (n: string) => new Uint8Array(readFileSync(join(ensureGen(), n))),
});
// Two to four workers, closed by the suite after each check.
const pool: MakeDriver = () => createPool({ wasm: wasmLoader(), size: 2, maxWorkers: 4 });
const runnerDriver: MakeDriver = () => createRunner({ wasm: wasmLoader() });
// A pool whose every runner and build fetch waits for the gate: a call is held in the cold load until it opens.
const gatedPool: GatedMake = (gate) =>
  createPool({
    wasm: {
      bytes: async (n: string) => {
        await gate;
        return new Uint8Array(readFileSync(join(ensureGen(), n)));
      },
    },
    size: 2,
    maxWorkers: 4,
  });

// The two long runs overlap: the broken-driver cases are timers only, so their 13 s and 31 s waits hide behind the
// pool's own 47 s run. Each case still has its own driver.
describe("the long runs", { concurrency: true }, () => {
  // The sleeps run in parallel; the longest is the 31 s a late make takes to deliver its driver.
  describe("a driver that breaks a promise fails that check", { concurrency: 24 }, () => {
    for (const { id, flaw, wasm, seen, wall: bound } of BROKEN) {
      test(id + " fails when the driver does: " + flaw, { timeout: 60_000 }, async () => {
        const f = makeFake({ flaw, wasm });
        const t0 = performance.now();
        const r = await run(id, f.make);
        const wall = performance.now() - t0;
        await assertFailLine(r, id);
        assert.ok(
          f.rec.fired > 0,
          "the flawed branch of the fake never ran: the check did not drive it",
        );
        assert.equal(f.rec.made, 1, "one driver per check");
        assert.equal(f.rec.closed, 1, "the driver is closed even when the check fails");
        seen(observed(r));
        if (bound)
          assert.ok(wall >= bound[0] && wall < bound[1], "wall " + wall + " outside " + bound);
        if (flaw === "loop-late")
          assert.ok(r.ms >= 1_700, "ms is the measured elapsed time: " + r.ms);
      });
    }

    test("a failure line shows the observed outcome, cut at 512 characters", async () => {
      const f = makeFake({ flaw: "builtin-huge" });
      const r = await run("p1-invoke-builtin", f.make);
      await assertFailLine(r, "p1-invoke-builtin");
      assert.ok(f.rec.fired > 0);
      const m = /; observed (.*) after \d+ ms$/s.exec(r.message);
      assert.ok(m, r.message);
      assert.match(m[1] as string, /"internal"/);
      assert.ok(
        (m[1] as string).length <= 520,
        `observed is ${(m[1] as string).length} characters`,
      );
    });

    test("a make that throws or rejects is a fail, never a rejection", async () => {
      for (const make of [
        () => {
          throw new Error("no driver");
        },
        () => Promise.reject(new Error("no driver")),
      ] as MakeDriver[]) {
        const r = await run("p1-invoke-never-rejects", make);
        assert.equal(r.status, "fail", r.message);
        assert.ok(r.message.includes("p1-invoke-never-rejects"), r.message);
      }
      const report = await (await suite()).runContract(() => {
        throw new Error("no driver");
      });
      assert.equal(report.results.length, IDS.length);
      assert.equal(report.ok, false);
    });

    // A make that returns something other than a driver, or a driver that throws when read, is the host's bug.
    // The suite reports it as a fail and does not reject, so one bad make cannot take the host's test run down.
    test("a make result that is not a driver is a fail naming make, never a rejection", async () => {
      const part = { invoke: () => {}, validate: () => {}, close: () => {} };
      const cases: [string, unknown][] = [
        ["undefined", undefined],
        ["null", null],
        ["a number", 42],
        ["a string", "driver"],
        ["an empty object", {}],
        ["no invoke", { validate: part.validate, close: part.close }],
        ["no validate", { invoke: part.invoke, close: part.close }],
        ["no close", { invoke: part.invoke, validate: part.validate }],
      ];
      for (const [name, made] of cases) {
        for (const id of ["p1-invoke-never-rejects", "p1-compile-settles"]) {
          const r = await run(id, (() => made) as unknown as MakeDriver);
          assert.equal(r.status, "fail", name + " " + id + ": " + r.message);
          assert.match(observed(r), /\bmake\b/, name + " " + id);
        }
      }
      const report = await (await suite()).runContract((() => undefined) as unknown as MakeDriver, {
        makeGated: (() => undefined) as unknown as GatedMake,
      });
      assert.equal(report.ok, false);
      assert.ok(
        report.results.every((r) => r.status === "fail"),
        "every check fails for a make that returns undefined",
      );
    });

    test("a driver whose preempts getter throws is a fail, and the driver is still closed", async () => {
      let closed = 0;
      const driver = {
        get preempts(): boolean {
          throw new Error("boom");
        },
        validate: async () => ({ ok: true as const, value: undefined }),
        invoke: async () => okOut("1"),
        close: async () => void closed++,
      };
      const r = await run("p1-invoke-never-rejects", () => driver as unknown as ContractDriver);
      assert.equal(r.status, "fail", r.message);
      assert.match(r.message, /boom/);
      assert.equal(closed, 1, "close ran");
    });

    // Object.create(null) has no toString: String() of it throws, so an unguarded message() escapes.
    test("a make that throws an object with no prototype is a fail, promptly", async () => {
      const t0 = performance.now();
      const r = await run("p1-invoke-never-rejects", () => {
        throw Object.create(null);
      });
      assert.equal(r.status, "fail", r.message);
      assert.match(r.message, /^FAIL p1-invoke-never-rejects:/);
      assert.ok(performance.now() - t0 < 5_000, "the 30 s make backstop must not be waited out");
    });

    // The getter throws while the suite checks the driver's shape; close is a plain property and still gets called.
    test("a driver whose invoke getter throws is a fail and is still closed", async () => {
      let closed = 0;
      const driver = {
        preempts: true,
        asyncImports: true,
        get invoke(): never {
          throw new Error("getter boom");
        },
        validate: async () => ({ ok: true as const, value: undefined }),
        close: async () => void closed++,
      };
      const r = await run("p1-invoke-never-rejects", () => driver as unknown as ContractDriver);
      assert.equal(r.status, "fail", r.message);
      assert.equal(closed, 1, "close was attempted once");
    });

    test("a driver whose validate getter throws is a fail and is still closed", async () => {
      let closed = 0;
      const driver = {
        preempts: true,
        asyncImports: true,
        invoke: async () => okOut("1"),
        get validate(): never {
          throw new Error("validate boom");
        },
        close: async () => void closed++,
      };
      const r = await run("p1-invoke-never-rejects", () => driver as unknown as ContractDriver);
      assert.equal(r.status, "fail", r.message);
      assert.match(r.message, /validate boom/);
      assert.equal(closed, 1, "close was attempted once");
    });

    // The suite reads close again to close the driver, so the getter that throws every time leaves nothing to call.
    for (const [name, throws, attempts] of [
      ["every time", Number.POSITIVE_INFINITY, 0],
      ["once", 1, 1],
    ] as const) {
      test(`a driver whose close getter throws ${name} is a fail, with close attempted at most once`, async () => {
        let reads = 0;
        let closed = 0;
        const driver = {
          preempts: true,
          asyncImports: true,
          invoke: async () => okOut("1"),
          validate: async () => ({ ok: true as const, value: undefined }),
          get close() {
            if (reads++ < throws) throw new Error("close boom");
            return async () => void closed++;
          },
        };
        const r = await run("p1-invoke-never-rejects", () => driver as unknown as ContractDriver);
        assert.equal(r.status, "fail", r.message);
        assert.match(r.message, /close boom/);
        assert.equal(closed, attempts);
      });
    }

    test("a make or a driver call that rejects with a prototype-less object is a fail, not a hang or an unhandled rejection", {
      timeout: 20_000,
    }, async () => {
      // Only this case's own reasons are judged, so a stray rejection from a concurrent test cannot fail it.
      const own = Object.create(null);
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => {
        if (e === own) unhandled.push(e);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const rejecting = {
          preempts: true,
          asyncImports: true,
          validate: async () => ({ ok: true as const, value: undefined }),
          invoke: () => Promise.reject(own),
          close: async () => {},
        };
        const makes: [string, MakeDriver][] = [
          ["invoke rejects", () => rejecting as unknown as ContractDriver],
          ["make rejects", () => Promise.reject(own)],
        ];
        for (const [name, make] of makes) {
          const t0 = performance.now();
          const r = await run("p1-invoke-never-rejects", make);
          assert.equal(r.status, "fail", name + ": " + r.message);
          assert.doesNotMatch(
            r.message,
            /no settle/,
            name + ": the call rejected, it did not hang",
          );
          assert.ok(performance.now() - t0 < 5_000, name + ": the backstop must not be waited out");
        }
        await sleep(100); // an unhandled rejection is reported after the current turn
        assert.deepEqual(unhandled, []);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    test("a driver that make delivers after the 30 s backstop is closed when it arrives", {
      timeout: 50_000,
    }, async () => {
      const f = makeFake();
      const t0 = performance.now();
      const r = await run(
        "p1-invoke-never-rejects",
        () => new Promise<ContractDriver>((res) => setTimeout(() => res(f.make()), 31_000)),
      );
      const wall = performance.now() - t0;
      assert.equal(r.status, "fail", r.message);
      assert.match(observed(r), /"make":\{"hung":"no settle within 30000 ms"\}/);
      assert.ok(wall >= 29_500 && wall < 31_000, "the make backstop is 30 s: " + wall);
      // At most 40 polls of 100 ms: the driver is made at 31 s and should be closed at once.
      for (let i = 0; i < 40 && f.rec.closed === 0; i++) await sleep(100);
      assert.equal(f.rec.made, 1, "the late make ran");
      assert.equal(f.rec.closed, 1, "a driver that arrives after the backstop must be closed");
    });

    test("a close that never settles fails the check instead of hanging the host", {
      timeout: 40_000,
    }, async () => {
      const f = makeFake({ close: "hang" });
      const r = await run("p1-invoke-never-rejects", f.make);
      assert.equal(r.status, "fail", r.message);
      assert.equal(f.rec.closed, 1);
      assert.match(observed(r), /"close":\{"hung":"no settle within 5000 ms"\}/);
    });

    test("a close that rejects does not reject the check, and the check's own result stands", async () => {
      const f = makeFake({ close: "reject" });
      const r = await run("p1-invoke-never-rejects", f.make);
      assert.equal(r.id, "p1-invoke-never-rejects");
      assert.equal(r.status, "pass", r.message);
      assert.equal(f.rec.closed, 1, "close ran");
    });
  });

  // ------------------------------------------------------------------------------------------- the signal checks
  // Abort timings are real: a check on a fake takes a few seconds, the longest about 9.3 s. The fakes honour signal at
  // every stage unless a flaw says otherwise; slots: 2 is the default concurrency, so the queue checks have a queue.
  const kindOf = (id: string) =>
    id.includes("wasm-invoke")
      ? "wasm"
      : id.includes("-compile-")
        ? "compile"
        : id.includes("-validate-")
          ? "validate"
          : "invoke";
  const stageOf = (id: string) => /-(entry|queue|cold|run)$/.exec(id)?.[1] as string;

  describe("the signal checks pass on a driver that honours the signal", {
    concurrency: 24,
  }, () => {
    for (const id of SIGNAL) {
      test(id + " passes, and the fake shows the check drove its stage", {
        timeout: 30_000,
      }, async () => {
        const f = makeFake({ wasm: true, slots: 2 });
        const r = await run(id, f.make, { makeGated: f.makeGated });
        assert.equal(r.status, "pass", r.message);
        assert.equal(r.id, id);
        assert.ok(r.message.startsWith("PASS " + id), r.message);
        assert.equal(f.rec.fired, 0, "no flawed branch ran");
        assert.equal(f.rec.closed, f.rec.made, "every driver made is closed");
        assert.ok(f.rec.aborts >= 1, "the fake answered an abort: the check aborted something");
        const stage = stageOf(id);
        const subjects = f.rec.calls.filter(
          (c) => c.kind === kindOf(id) && c.signalled && !LOOP.test(c.source ?? ""),
        );
        assert.ok(subjects.length >= 1, "the call under test carried a signal");
        if (stage === "entry") {
          assert.ok(
            subjects.some((c) => c.aborted),
            "the signal was aborted before the call",
          );
          if (kindOf(id) === "invoke" || kindOf(id) === "wasm") {
            assert.equal(f.rec.imports, 0, "the compose spy stays at 0: the verb never ran");
          }
        } else {
          assert.ok(
            subjects.every((c) => !c.aborted),
            "the abort came after the call started",
          );
        }
        if (stage === "queue") assert.ok(f.rec.queued >= 1, "the call waited behind busy fillers");
        if (stage === "cold") {
          assert.ok(f.rec.gated >= 1, "the call waited in the gated load");
          assert.ok(f.rec.gateOpened >= 1, "the check opened the gate");
          assert.ok(f.rec.afterOpen >= 1, "a call after the gate opened was answered");
        }
        if (stage === "run")
          assert.ok(f.rec.imports >= 1, "the import was reached before the abort");
      });
    }

    test("a driver that answers 700 ms after the abort is inside the 1,000 ms window", {
      timeout: 30_000,
    }, async () => {
      for (const id of [
        "p1-signal-invoke-entry",
        "p1-signal-validate-queue",
        "p1-signal-wasm-invoke-run",
      ]) {
        const f = makeFake({ wasm: true, slots: 2, lagMs: 700 });
        const r = await run(id, f.make, { makeGated: f.makeGated });
        assert.equal(r.status, "pass", id + ": " + r.message);
        assert.ok(f.rec.aborts >= 1, id);
      }
    });

    test("p1-compile-never-rejects calls compile with undefined options and with a detached component", async () => {
      const f = makeFake({ wasm: true });
      const r = await run("p1-compile-never-rejects", f.make);
      assert.equal(r.status, "pass", r.message);
      const compiles = f.rec.calls.filter((c) => c.kind === "compile");
      assert.ok(
        compiles.some((c) => c.opts === undefined),
        "one call with no options",
      );
      // A detached buffer reports byteLength 0.
      assert.ok(
        compiles.some((c) => c.input instanceof Uint8Array && c.input.byteLength === 0),
        "one call with a detached component",
      );
      // Promise 1 allows a compile its limit, so one well-formed compile comes first and the two bad calls, which do no
      // compile work, are the ones held to 1 s.
      const first = compiles[0];
      assert.ok(first?.opts !== undefined, "the first compile has options");
      assert.ok(
        first?.input instanceof Uint8Array && first.input.byteLength > 0,
        "the first compile has a component: a warm-up",
      );
    });

    test("p1-compile-never-rejects passes a driver whose first compile takes 1.3 s, after one warm-up compile", {
      timeout: 30_000,
    }, async () => {
      const f = makeFake({ wasm: true, compileColdMs: 1_300 });
      const r = await run("p1-compile-never-rejects", f.make);
      assert.equal(r.status, "pass", r.message);
      assert.ok(
        f.rec.calls.filter((c) => c.kind === "compile").length >= 3,
        "warm-up and two bad calls",
      );
    });
  });

  type SigBroken = {
    id: string;
    flaw?: Flaw;
    lagMs?: number;
    wasm: boolean;
    seen: (obs: string) => void;
    after?: (rec: Rec) => void;
  };
  const ranIt = (rec: Rec) =>
    assert.ok(rec.imports >= 1, "the verb ran: its compose import was served");
  const queuedIt = (rec: Rec) => assert.ok(rec.queued >= 1, "the call was queued behind fillers");
  const gatedIt = (rec: Rec) => {
    assert.ok(rec.gated >= 1, "the call waited in the gated load");
    assert.ok(rec.gateOpened >= 1, "the gate is opened even when the check fails");
  };
  // Every failure line names the call's outcome (as the other checks do) or, for a call that never answers, the backstop.
  const ended = match(/"ok":(true|false)|no settle within \d+ ms/);
  const SIG_BROKEN: SigBroken[] = [
    {
      id: "p1-signal-invoke-entry",
      flaw: "sig-entry-runs",
      wasm: false,
      seen: ended,
      after: ranIt,
    },
    {
      id: "p1-signal-validate-entry",
      flaw: "sig-entry-runs",
      wasm: false,
      seen: match(/"ok":true/),
    },
    { id: "p1-signal-compile-entry", flaw: "sig-entry-runs", wasm: true, seen: match(/"ok":true/) },
    {
      id: "p1-signal-wasm-invoke-entry",
      flaw: "sig-entry-runs",
      wasm: true,
      seen: ended,
      after: ranIt,
    },
    {
      id: "p1-signal-invoke-queue",
      flaw: "sig-queue-ignored",
      wasm: false,
      seen: ended,
      after: queuedIt,
    },
    {
      id: "p1-signal-validate-queue",
      flaw: "sig-queue-ignored",
      wasm: false,
      seen: ended,
      after: queuedIt,
    },
    {
      id: "p1-signal-compile-queue",
      flaw: "sig-queue-ignored",
      wasm: true,
      seen: ended,
      after: queuedIt,
    },
    {
      id: "p1-signal-wasm-invoke-queue",
      flaw: "sig-queue-ignored",
      wasm: true,
      seen: ended,
      after: queuedIt,
    },
    {
      id: "p1-signal-invoke-cold",
      flaw: "sig-cold-ignored",
      wasm: false,
      seen: ended,
      after: gatedIt,
    },
    {
      id: "p1-signal-validate-cold",
      flaw: "sig-cold-ignored",
      wasm: false,
      seen: ended,
      after: gatedIt,
    },
    {
      id: "p1-signal-compile-cold",
      flaw: "sig-cold-ignored",
      wasm: true,
      seen: ended,
      after: gatedIt,
    },
    {
      id: "p1-signal-wasm-invoke-cold",
      flaw: "sig-cold-ignored",
      wasm: true,
      seen: ended,
      after: gatedIt,
    },
    { id: "p1-signal-invoke-run", flaw: "sig-run-ignored", wasm: false, seen: ended, after: ranIt },
    {
      id: "p1-signal-wasm-invoke-run",
      flaw: "sig-run-ignored",
      wasm: true,
      seen: ended,
      after: ranIt,
    },
    // The wrong answer to a good abort: host-error, a timeout nobody minted, a timeout over 1,000 ms late.
    {
      id: "p1-signal-validate-entry",
      flaw: "sig-host-error",
      wasm: false,
      seen: match(/"code":"host-error"/),
    },
    {
      id: "p1-signal-compile-cold",
      flaw: "sig-host-error",
      wasm: true,
      seen: match(/"code":"host-error"/),
    },
    {
      id: "p1-signal-invoke-queue",
      flaw: "sig-unminted",
      wasm: false,
      seen: match(/"minted":false/),
    },
    { id: "p1-signal-invoke-entry", lagMs: 1_500, wasm: false, seen: match(/"code":"timeout"/) },
    { id: "p1-signal-validate-queue", lagMs: 1_500, wasm: false, seen: match(/"code":"timeout"/) },
    { id: "p1-signal-wasm-invoke-run", lagMs: 1_500, wasm: true, seen: match(/"code":"timeout"/) },
    // A fake that answers a queued or cold call with a minted timeout before any abort fired: a late-enough value would
    // pass a check that measures from an assumed abort time, so the check must see that the call settled first.
    ...(
      [
        ["invoke", false],
        ["validate", false],
        ["compile", true],
        ["wasm-invoke", true],
      ] as const
    ).flatMap(([call, wasm]): SigBroken[] => [
      {
        id: `p1-signal-${call}-queue`,
        flaw: "sig-queue-early",
        wasm,
        seen: match(/before the abort/i),
        after: queuedIt,
      },
      {
        id: `p1-signal-${call}-cold`,
        flaw: "sig-cold-early",
        wasm,
        seen: match(/before the abort/i),
        after: gatedIt,
      },
    ]),
    // A call that ignores the abort and reaches its import 5.7 s in is ended by its own 6.5 s deadline 0.8 s after
    // that: an abort fired on reaching the import would look honoured, but the import was reached later than the
    // check allows.
    {
      id: "p1-signal-invoke-run",
      flaw: "sig-run-late",
      wasm: false,
      seen: match(/reach/i),
      after: ranIt,
    },
    {
      id: "p1-signal-wasm-invoke-run",
      flaw: "sig-run-late",
      wasm: true,
      seen: match(/reach/i),
      after: ranIt,
    },
    // Compile that rejects.
    {
      id: "p1-compile-never-rejects",
      flaw: "compile-undefined-reject",
      wasm: true,
      seen: match(/"rejected":"driver bug"|"rejected":"Cannot read/),
    },
    {
      id: "p1-compile-never-rejects",
      flaw: "compile-detached-reject",
      wasm: true,
      seen: match(/"rejected":"driver bug"/),
    },
  ];

  describe("a driver that breaks the signal promise fails that check", { concurrency: 24 }, () => {
    for (const { id, flaw, lagMs, wasm, seen, after } of SIG_BROKEN) {
      const name = id + " fails when the driver does: " + (flaw ?? "late answer " + lagMs + " ms");
      test(name, { timeout: 40_000 }, async () => {
        const f = makeFake({ flaw, lagMs, wasm, slots: 2 });
        const t0 = performance.now();
        const r = await run(id, f.make, { makeGated: f.makeGated });
        const wall = performance.now() - t0;
        await assertFailLine(r, id);
        assert.ok(
          f.rec.fired > 0,
          "the flawed branch of the fake never ran: the check did not drive it",
        );
        assert.equal(f.rec.closed, f.rec.made, "every driver is closed even when the check fails");
        seen(observed(r));
        after?.(f.rec);
        // A check that gives its call a 30 s deadline fails at about 30 s; one with a few seconds fails sooner.
        assert.ok(
          wall < 40_000,
          "the check fails at its own backstop, not a hang: " + wall + " ms",
        );
        if (lagMs) assert.ok(r.ms >= 1_000, "ms is the measured time, over the window: " + r.ms);
      });
    }
  });

  // A one-job executor's start counts against the call's deadline, so the run checks allow 5 s to reach the import.
  // The abort still has 1 s to end the call.
  const RUN_REACH_MS = 5_000;
  const RUN_CHECKS = ["p1-signal-invoke-run", "p1-signal-wasm-invoke-run"] as const;
  const subjectDeadlines = (rec: Rec, id: string) =>
    rec.calls
      .filter((c) => c.kind === kindOf(id) && c.signalled && !LOOP.test(c.source ?? ""))
      .map((c) => optsOf(c).deadlineMs);

  describe("the run checks and an executor that is slow to start", { concurrency: true }, () => {
    for (const id of RUN_CHECKS) {
      test(id + " passes a driver that reaches the import 2.5 s in and honours the abort", {
        timeout: 30_000,
      }, async () => {
        const f = makeFake({ wasm: true, slots: 2, reachMs: 2_500 });
        const r = await run(id, f.make);
        assert.equal(r.status, "pass", r.message);
        assert.ok(f.rec.imports >= 1, "the import was reached");
        assert.ok(f.rec.aborts >= 1, "the fake answered the abort");
        // A timer may fire a fraction of a millisecond early.
        assert.ok(r.ms >= 2_490, "the fake delayed the call: " + r.ms);
      });

      // The guard: the longer reach window must not let an ignored abort pass.
      test(id + " fails a driver that reaches the import 4.5 s in and ignores the abort", {
        timeout: 30_000,
      }, async () => {
        const f = makeFake({ wasm: true, slots: 2, reachMs: 4_500, flaw: "sig-run-ignored" });
        const r = await run(id, f.make);
        await assertFailLine(r, id);
        assert.ok(f.rec.fired > 0, "the flawed branch of the fake never ran");
        const obs = observed(r);
        assert.doesNotMatch(obs, /reach/i, "the failure is about the time after the abort");
        assert.match(obs, /"code":"timeout"/);
        assert.ok(f.rec.imports >= 1, "the import was reached");
        // The call ran to its deadline, more than the 1 s window after an abort at 4.5 s.
        assert.ok(r.ms > 5_500, "ms is the call's time: " + r.ms);
      });

      test(id + " gives the call a deadline past the reach window and the abort window", {
        timeout: 30_000,
      }, async () => {
        const f = makeFake({ wasm: true, slots: 2 });
        await run(id, f.make);
        const seen = subjectDeadlines(f.rec, id);
        assert.equal(seen.length, 1, "the fake saw the call under test");
        assert.ok(
          (seen[0] as number) >= RUN_REACH_MS + 1_000 + 500,
          `the run call's deadline is ${seen[0]} ms; expected at least ${RUN_REACH_MS + 1_500}`,
        );
        const named = checks as Record<string, unknown>;
        assert.equal(named.REACH_MS, RUN_REACH_MS);
        assert.equal(named.RUN_SUBJECT_MS, RUN_REACH_MS + 1_500);
      });
    }

    for (const id of [
      "p1-signal-invoke-queue",
      "p1-signal-invoke-cold",
      "p1-signal-wasm-invoke-queue",
      "p1-signal-wasm-invoke-cold",
    ]) {
      test(id + " gives its call a deadline past the window of the latest abort it accepts", {
        timeout: 30_000,
      }, async () => {
        const f = makeFake({ wasm: true, slots: 2 });
        const r = await run(id, f.make, { makeGated: f.makeGated });
        assert.equal(r.status, "pass", r.message);
        assert.deepEqual(subjectDeadlines(f.rec, id), [5_500]);
        assert.ok(checks.SUBJECT_MS >= checks.ABORT_BY_MS + 1_000 + 500);
      });
    }
  });

  describe("makeGated and the cold checks", { concurrency: true }, () => {
    test("without makeGated the four cold ids are skipped, every other id passes, and the suite is not ok", {
      timeout: 90_000,
    }, async () => {
      const { runContract } = await suite();
      const f = makeFake({ wasm: true, slots: 2 });
      const report = await runContract(f.make, { slow: false });
      const by = new Map(report.results.map((r) => [r.id, r]));
      for (const id of COLD) {
        const r = by.get(id) as CheckResult;
        assert.equal(r.status, "skipped", id + ": " + r.message);
        assert.ok(r.message.startsWith("SKIP " + id + ":"), r.message);
        assert.match(r.message, /makeGated/, "the message names the missing option");
      }
      for (const id of IDS.filter((x) => !COLD.includes(x) && !SLOW.includes(x))) {
        assert.equal(by.get(id)?.status, "pass", id + ": " + by.get(id)?.message);
      }
      assert.equal(report.ok, false, "a skip means the driver is not shown to pass");
      assert.equal(f.rec.gated, 0, "no gated driver was built");
    });

    test("with makeGated, slow: false, every id passes but the two slow ones", {
      timeout: 90_000,
    }, async () => {
      const { runContract } = await suite();
      const f = makeFake({ wasm: true, slots: 2 });
      const report = await runContract(f.make, { slow: false, makeGated: f.makeGated });
      assert.deepEqual(
        report.results.map((r) => [r.id, r.status]),
        IDS.map((id) => [id, SLOW.includes(id) ? "skipped" : "pass"]),
        report.lines.join("\n"),
      );
      assert.equal(report.ok, false, "the two skips keep ok false");
      assert.ok(f.rec.gated >= COLD.length, "each cold check held a call in the gate");
      assert.ok(f.rec.gateOpened >= COLD.length, "each cold check opened its gate");
      assert.equal(f.rec.closed, f.rec.made);
    });

    test("9b.02 a driver that fails every fault check gets the runContract report it got before", {
      timeout: 150_000,
    }, async () => {
      const ns = (await import("../src/contract/index.ts")) as unknown as Suite & {
        runFaultChecks?(make: () => ContractDriver): Promise<Report>;
      };
      assert.equal(typeof ns.runFaultChecks, "function", "the entry must export runFaultChecks");
      const f = makeFake({ wasm: true, slots: 2 });
      // The fake ignores the fault it is asked for, so no fault happens and each check must fail.
      const faults = await ns.runFaultChecks?.(() => f.make());
      assert.deepEqual(
        faults?.results.map((r) => r.status),
        Array(5).fill("fail"),
        faults?.lines.join("\n"),
      );
      const report = await ns.runContract(f.make, { slow: false, makeGated: f.makeGated });
      assert.deepEqual(
        report.results.map((r) => [r.id, r.status]),
        IDS.map((id) => [id, SLOW.includes(id) ? "skipped" : "pass"]),
        report.lines.join("\n"),
      );
    });

    // run never rejects: a make that fails is the host's bug and a fail result.
    test("a makeGated that throws, rejects or returns a non-driver fails each cold id and never rejects", {
      timeout: 30_000,
    }, async () => {
      const bad: [string, GatedMake][] = [
        [
          "throws",
          () => {
            throw new Error("no gated driver");
          },
        ],
        ["rejects", () => Promise.reject(new Error("no gated driver"))],
        ["undefined", (() => undefined) as unknown as GatedMake],
        ["a number", (() => 42) as unknown as GatedMake],
        ["an empty object", (() => ({})) as unknown as GatedMake],
        [
          "throws a prototype-less object",
          () => {
            throw Object.create(null);
          },
        ],
      ];
      for (const [name, makeGated] of bad) {
        for (const id of COLD) {
          const f = makeFake({ wasm: true, slots: 2 });
          const r = await run(id, f.make, { makeGated });
          assert.equal(r.status, "fail", name + " " + id + ": " + r.message);
          assert.match(r.message, /^FAIL /, name + " " + id);
          assert.match(r.message, /make/, name + " " + id + " names make");
          assert.equal(f.rec.closed, f.rec.made, name + " " + id + ": nothing is left open");
        }
      }
    });

    // The make backstop is 30 s, as for make.
    test("a makeGated that never settles is a fail at the make backstop, not a hang", {
      timeout: 50_000,
    }, async () => {
      const f = makeFake({ wasm: true, slots: 2 });
      const t0 = performance.now();
      const r = await run("p1-signal-invoke-cold", f.make, {
        makeGated: () => new Promise<ContractDriver>(() => {}),
      });
      const wall = performance.now() - t0;
      assert.equal(r.status, "fail", r.message);
      assert.match(observed(r), /no settle within \d+ ms/);
      assert.ok(wall < 40_000, "gave up at its backstop: " + wall + " ms");
    });
  });

  describe("the Node pool", () => {
    // A pool with wasmVerbs hidden: what a driver without wasm looks like to the suite.
    const hide = (p: ContractDriver): ContractDriver => {
      return {
        preempts: p.preempts,
        asyncImports: p.asyncImports,
        validate: (s, o) => p.validate(s, o),
        invoke: (s, i, o) => p.invoke(s, i, o),
        close: () => p.close(),
      };
    };
    const hidden: MakeDriver = async () => hide(await pool());
    const hiddenGated: GatedMake = async (gate) => hide(await gatedPool(gate));

    // The script checks on a pool are proved by the full run below; wasmVerbs does not change them.
    test("without wasmVerbs the wasm ids are not-applicable", { timeout: 60_000 }, async () => {
      for (const id of WASM) {
        const r = await run(id, hidden, { makeGated: hiddenGated });
        assert.equal(r.status, "not-applicable", id + ": " + r.message);
      }
    });

    // About 130 s for the first fifteen (both slow checks wait out the pool's 45 s) and an estimated 20 s for the signal
    // checks. The file's total is set by this test, since the fakes' runs overlap it.
    test("createPool passes all 29 checks, and the suite is ok", {
      timeout: 290_000,
    }, async () => {
      const { runContract } = await suite();
      const report = await runContract(pool, {
        makeGated: gatedPool,
        queuedLimitMs: POOL_QUEUED_LIMIT_MS,
      });
      const detail = report.lines.join("\n");
      assert.deepEqual(
        report.results.map((r) => [r.id, r.status]),
        IDS.map((id) => [id, "pass"]),
        detail,
      );
      assert.equal(report.ok, true, detail);
      assert.equal(report.lines.length, IDS.length);
    });
  });
});

// Outside "the long runs", as the next block is: one test's Math.random is fixed and the others block the event loop.
describe("the queue and cold checks and the abort's time", () => {
  const STAGES = ["queue", "cold"] as const;
  // A good fake whose call under test is answered by `answer` in place of the fake's own reply.
  const withSubject = (answer: (opts: Call) => Promise<Outcome<Uint8Array>>) => {
    const f = makeFake({ slots: 2 });
    const wrap = (d: ContractDriver): ContractDriver => ({
      ...d,
      invoke: (source, input, opts) =>
        COMPOSE.test(source) ? answer(opts) : d.invoke(source, input, opts),
    });
    const make = async () => wrap(await f.make());
    const makeGated: GatedMake = async (gate) => wrap(await f.makeGated(gate));
    return { make, makeGated };
  };

  test("the abort's delay is drawn from a range wider than the 1 s window, and its latest is inside the accepted time", () => {
    const first = checks.abortDelay(() => 0);
    const last = checks.abortDelay(() => 1 - Number.EPSILON);
    assert.equal(first, 100);
    assert.ok(last - first >= 2_000, "at most half the draws fit one fixed answer: " + last);
    assert.ok(last + 1_000 <= checks.ABORT_BY_MS, "a host may fire it a second late: " + last);
    assert.ok(new Set(Array.from({ length: 20 }, () => checks.abortDelay())).size > 1);
  });

  // The answer comes 700 ms into the call whatever the signal does: inside the window of an abort at 100 ms, and before
  // the abort of a later draw.
  for (const stage of STAGES) {
    test("p1-signal-invoke-" +
      stage +
      " fails a driver that answers on a fixed clock when the draw is late", {
      timeout: 30_000,
    }, async (t) => {
      t.mock.method(Math, "random", () => 0.9);
      const d = withSubject(
        () => new Promise((resolve) => setTimeout(() => resolve(timeout()), 700)),
      );
      const r = await run("p1-signal-invoke-" + stage, d.make, { makeGated: d.makeGated });
      await assertFailLine(r, "p1-signal-invoke-" + stage);
      assert.match(observed(r), /before the abort, due 2350 ms into the call/);
    });
  }

  // The host stalls from before the abort until 400 ms before the call's own deadline, so the overdue abort fires and the
  // deadline then ends the call inside the abort's window.
  for (const stage of STAGES) {
    test("p1-signal-invoke-" +
      stage +
      " fails a driver that ignores the abort when the host stalls past the latest abort", {
      timeout: 30_000,
    }, async () => {
      const seen = { abortedAt: 0, endedAt: 0 };
      const d = withSubject((opts) => {
        const t0 = performance.now();
        opts.signal?.addEventListener("abort", () => (seen.abortedAt = performance.now() - t0), {
          once: true,
        });
        setTimeout(() => {
          while (performance.now() - t0 < opts.deadlineMs - 400) {}
        }, 50);
        return new Promise((resolve) => {
          setTimeout(() => {
            seen.endedAt = performance.now() - t0;
            resolve(timeout());
          }, opts.deadlineMs);
        });
      });
      const r = await run("p1-signal-invoke-" + stage, d.make, { makeGated: d.makeGated });
      assert.ok(seen.abortedAt > 0 && seen.endedAt > seen.abortedAt, "the abort came first");
      assert.ok(seen.endedAt - seen.abortedAt <= 1_000, "the deadline fell in the abort's window");
      await assertFailLine(r, "p1-signal-invoke-" + stage);
      assert.match(observed(r), /the abort came \d+ ms into the call, past 4000 ms/);
    });
  }
});

// Outside "the long runs": two tests here block the event loop, which would stretch the abort windows of checks running
// beside them.
describe("the run checks and the clock", () => {
  // The host stalls straight after the import is called, before the check can act on it: the import is inside the window
  // and the abort is past it. The call's deadline is then 800 ms from the abort, so an ignored abort looks honoured.
  test("p1-signal-invoke-run fails a driver that ignores the abort when the host stalls between the import and the abort", {
    timeout: 30_000,
  }, async () => {
    const IMPORT_AT_MS = 4_300;
    const STALL_TO_MS = 5_700;
    const seen = { reachedAt: 0, stalledTo: 0, abortedAt: 0 };
    const make = (): ContractDriver => ({
      preempts: true,
      asyncImports: true,
      validate: async () => ({ ok: true, value: undefined }),
      invoke(source, _input, opts) {
        if (!COMPOSE.test(source)) return Promise.resolve(okOut("1"));
        const t0 = performance.now();
        // The abort is ignored: only the call's deadline, set at its start, ends it.
        opts.signal?.addEventListener(
          "abort",
          () => {
            seen.abortedAt = performance.now() - t0;
          },
          { once: true },
        );
        const out = new Promise<Outcome<Uint8Array>>((resolve) => {
          setTimeout(() => resolve(timeout()), opts.deadlineMs);
        });
        setTimeout(() => {
          seen.reachedAt = performance.now() - t0;
          void opts.imports?.compose?.invoke?.("v", new Uint8Array(), { remainingMs: 1 });
          while (performance.now() - t0 < STALL_TO_MS) {}
          seen.stalledTo = performance.now() - t0;
        }, IMPORT_AT_MS);
        return out;
      },
      close: async () => {},
    });
    const r = await run("p1-signal-invoke-run", make);
    assert.ok(
      seen.reachedAt > 0 && seen.reachedAt < checks.REACH_MS,
      "the import was reached inside the window: " + seen.reachedAt,
    );
    assert.ok(seen.stalledTo >= STALL_TO_MS, "the host stalled after the import");
    assert.ok(
      seen.abortedAt > checks.REACH_MS,
      "the abort came past the window: " + seen.abortedAt,
    );
    await assertFailLine(r, "p1-signal-invoke-run");
    assert.match(observed(r), /"importReached":true/);
    assert.match(observed(r), /the abort came \d+ ms into the call/);
  });

  // A stalled host fires the reach window's timer late, so the import can be seen before it. The window is a time, not
  // the order of two callbacks: an import past it fails the check, whichever callback runs first.
  test("p1-signal-invoke-run fails a driver whose import is reached past the window while the host is stalled", {
    timeout: 30_000,
  }, async () => {
    const STALL_FROM_MS = 4_300; // under REACH_MS, and before its timer
    const STALL_TO_MS = 5_700; // past REACH_MS; the call's own deadline is then 800 ms away, inside the abort window
    const seen = { stalledFrom: 0, reachedAt: 0, aborts: 0 };
    const make = (): ContractDriver => ({
      preempts: true,
      asyncImports: true,
      validate: async () => ({ ok: true, value: undefined }),
      invoke(source, _input, opts) {
        if (!COMPOSE.test(source)) return Promise.resolve(okOut("1"));
        const t0 = performance.now();
        // The abort is ignored: only the call's deadline, set at its start, ends it.
        opts.signal?.addEventListener("abort", () => seen.aborts++, { once: true });
        const out = new Promise<Outcome<Uint8Array>>((resolve) => {
          setTimeout(() => resolve(timeout()), opts.deadlineMs);
        });
        setTimeout(() => {
          seen.stalledFrom = performance.now() - t0;
          while (performance.now() - t0 < STALL_TO_MS) {}
          seen.reachedAt = performance.now() - t0;
          void opts.imports?.compose?.invoke?.("v", new Uint8Array(), { remainingMs: 1 });
        }, STALL_FROM_MS);
        return out;
      },
      close: async () => {},
    });
    const r = await run("p1-signal-invoke-run", make);
    assert.ok(
      seen.stalledFrom > 0 && seen.stalledFrom < checks.REACH_MS,
      "the stall began inside the window",
    );
    assert.ok(seen.reachedAt > checks.REACH_MS, "the import was reached past the window");
    assert.equal(seen.aborts, 1, "the check aborted the call");
    await assertFailLine(r, "p1-signal-invoke-run");
    assert.match(observed(r), /the abort came \d+ ms into the call/);
  });

  // A host that runs the suite exits when its checks are done. A child process shows it: what keeps Node alive is read
  // without the timers of this file's other tests.
  test("a passing run check leaves no reach timer holding the process", {
    timeout: 30_000,
  }, async () => {
    const script = `
      const { contractChecks } = await import(${JSON.stringify(
        new URL("../src/contract/index.ts", import.meta.url).href,
      )});
      let imports = 0;
      const ok = { ok: true, value: new Uint8Array() };
      const make = () => ({
        preempts: true,
        asyncImports: true,
        validate: async () => ok,
        invoke(source, input, opts) {
          if (!source.includes("compose(")) return Promise.resolve(ok);
          return new Promise((resolve) => {
            const end = () => {
              clearTimeout(t);
              resolve({ ok: false, error: { code: "timeout", message: "deadline exceeded", minted: true } });
            };
            const t = setTimeout(end, opts.deadlineMs);
            opts.signal.addEventListener("abort", end, { once: true });
            imports++;
            void opts.imports.compose.invoke("v", new Uint8Array(), { remainingMs: 1 });
          });
        },
        close: async () => {},
      });
      const r = await contractChecks.find((c) => c.id === "p1-signal-invoke-run").run(make);
      const done = performance.now();
      process.on("exit", () => {
        console.log(JSON.stringify({ status: r.status, imports, heldMs: performance.now() - done }));
      });
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 20_000 },
    );
    const out = JSON.parse(stdout) as { status: string; imports: number; heldMs: number };
    assert.equal(out.status, "pass", stdout);
    assert.equal(out.imports, 1, "the run check reached the import");
    assert.ok(out.heldMs < 2_000, `the finished check held Node for ${Math.round(out.heldMs)} ms`);
  });
});

// ----------------------------------------------------------------------------------------------- the probe

describe("the embedded probe", () => {
  test("src/contract/probe.ts holds probe.wasm byte for byte, with its sha256", () => {
    const file = join(PKG, "src", "contract", "probe.ts");
    assert.ok(existsSync(file), "src/contract/probe.ts is missing");
    const src = readFileSync(file, "utf8");
    // Every long base64 literal, joined: the constant may be split across lines or chunks.
    const b64 = [...src.matchAll(/["'`]([A-Za-z0-9+/=\s]{200,})["'`]/g)]
      .map((m) => (m[1] as string).replace(/\s+/g, ""))
      .join("");
    const want = fixture("probe");
    assert.deepEqual(new Uint8Array(Buffer.from(b64, "base64")), want);
    assert.ok(
      src.includes(createHash("sha256").update(want).digest("hex")),
      "probe.ts must record the sha256 of the bytes",
    );
  });
});
