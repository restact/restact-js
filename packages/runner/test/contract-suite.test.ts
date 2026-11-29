// The driver contract suite (ADR 0023 sections 1 and 2): @restact/runner/contract. The suite is black-box, so these
// tests drive it with the real pool and with hand-written fake drivers that need no worker and no wasm. The module is
// reached through a dynamic import and a cast, so a missing one fails each test with a clear message and does not
// break `pnpm typecheck`. The fakes tell the checks' guests apart by their source text and use timers only.
// Substrings every guest of ts-engineer's checks must contain (the note's table fixes each): "for (;;)" (loops),
// "compose(" (import calls), "console.log(" (log guest), "(a+)+" (builtin guest), "return 'b'" (isolation guest B),
// "return 1" (warm calls), "return +;" (the syntax-error source). Whitespace inside "for (;;)" may vary. Counts are fixed and small: at most 9 warm calls, one pool per pool test.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { LogEntry, Outcome } from "./contract.ts";
import { PKG } from "./helpers.ts";
import { makeRunner } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture } from "./wasm-contract.ts";

const MiB = 1024 * 1024;
const R1 = "§limits wall clock; §composition rule 3, termination at the tree deadline";
const R4 = "§security, isolation between tenants";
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
];
const IDS = TABLE.map(([id]) => id);
const SLOW = ["p1-validate-queued", "p1-compile-queued"];
const WASM = [
  "p1-compile-settles",
  "p1-wasm-invoke-loop",
  "p1-wasm-invoke-hung-import",
  "p1-compile-queued",
];
const NEEDS_IMPORTS = [
  "p1-invoke-hung-import",
  "p1-wasm-invoke-hung-import",
  "p3-late-reply-dropped",
];
// The script checks that finish in a few seconds: what a driver without wasmVerbs or slow checks still runs.
const FAST_SCRIPT = IDS.filter((id) => !SLOW.includes(id) && !WASM.includes(id));

type Call = {
  deadlineMs: number;
  imports?: {
    compose?: { invoke?(v: string, i: Uint8Array, c: { remainingMs: number }): unknown };
  };
  onLog?: (e: LogEntry) => void;
  signal?: AbortSignal;
};
type WasmCall = Call & { expectedSha256: string; fuel: number; memoryBytes: number };
type Envelope = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};
type ContractDriver = {
  readonly preempts?: boolean;
  readonly asyncImports?: boolean;
  validate(source: string, opts?: { signal?: AbortSignal }): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, opts: Call): Promise<Outcome<Uint8Array>>;
  readonly wasmVerbs?: {
    readonly maxMemoryBytes: number;
    compile(
      c: Uint8Array,
      o: { recompile: boolean; signal?: AbortSignal },
    ): Promise<Outcome<Envelope>>;
    invoke(a: Uint8Array, i: Uint8Array, o: WasmCall): Promise<Outcome<Uint8Array>>;
  };
  close(): Promise<void>;
};
type MakeDriver = () => ContractDriver | Promise<ContractDriver>;
type Status = "pass" | "fail" | "not-applicable" | "skipped";
type CheckResult = { id: string; status: Status; message: string; ms: number };
type Check = {
  id: string;
  promises: number[];
  rule: string;
  title: string;
  run(make: MakeDriver, opts?: { concurrency?: number; slow?: boolean }): Promise<CheckResult>;
};
type Report = { ok: boolean; results: CheckResult[]; lines: string[] };
type Suite = {
  contractChecks: Check[];
  runContract(make: MakeDriver, opts?: { concurrency?: number; slow?: boolean }): Promise<Report>;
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
const run = async (id: string, make: MakeDriver, opts?: { concurrency?: number; slow?: boolean }) =>
  (await check(id)).run(make, opts);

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
  | "wasm-hung-hang";
type FakeOpts = {
  flaw?: Flaw;
  wasm?: boolean;
  maxMemoryBytes?: number;
  warmMs?: number;
  preempts?: boolean;
  asyncImports?: boolean;
  close?: "hang" | "reject";
};
type Rec = {
  made: number;
  closed: number;
  fired: number; // times a flawed branch ran: proves the check drove the fake the way the test expects
  calls: {
    kind: "invoke" | "validate" | "compile" | "wasm";
    source?: string;
    input?: unknown;
    opts?: unknown;
    artifact?: unknown;
    inFlight: number;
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
const SHA = "ab".repeat(32);
const ARTIFACT = Uint8Array.of(1, 2, 3, 4);

function makeFake(o: FakeOpts = {}) {
  const rec: Rec = { made: 0, closed: 0, fired: 0, calls: [] };
  const make = (): ContractDriver => {
    rec.made++;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = (ms: number) =>
      new Promise<void>((res) => {
        const t = setTimeout(() => {
          timers.delete(t);
          res();
        }, ms);
        timers.add(t);
      });
    const every = (fn: () => void, ms: number) => {
      const t = setInterval(fn, ms);
      timers.add(t);
      return () => {
        clearInterval(t);
        timers.delete(t);
      };
    };
    let inFlight = 0;
    const running = new Set<(x: Outcome<Uint8Array>) => void>();
    let mailbox: string | undefined; // the broken fake's one reply slot, shared by every call
    const fire = () => void rec.fired++;
    const importOnce = (opts: Call, ms: number) => {
      try {
        void Promise.resolve(
          opts.imports?.compose?.invoke?.("v", new Uint8Array(), { remainingMs: ms }),
        ).catch(() => {});
      } catch {}
    };
    // Races the call's compose.invoke against the deadline; the reply that arrives later is the caller's to drop.
    const composeRace = async (opts: Call) => {
      const pending = Promise.resolve().then(() =>
        opts.imports?.compose?.invoke?.("v", new Uint8Array(), { remainingMs: opts.deadlineMs }),
      );
      const first = await Promise.race([
        pending.then(
          (v) => ({ v }),
          () => ({ failed: true }),
        ),
        later(opts.deadlineMs).then(() => "deadline" as const),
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

    const guest = async (source: string, opts: Call): Promise<Outcome<Uint8Array>> => {
      const d = opts.deadlineMs;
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
        const { pending, first } = await composeRace(opts);
        if (first === "deadline") {
          // The good driver ignores this reply; the broken one keeps it for whichever call runs next.
          if (o.flaw === "late-reply")
            void pending.then(
              (v) => {
                mailbox = text(v);
              },
              () => {},
            );
          return timeout();
        }
        if ("failed" in first) return hostErr("import failed");
        if (o.flaw === "late-reply") {
          const end = performance.now() + 1_200;
          while (mailbox === undefined && performance.now() < end) await later(20);
          if (mailbox !== undefined) fire();
          return okOut(mailbox ?? text(first.v));
        }
        return okOut(text(first.v));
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
        await later(d);
        if (o.flaw === "end-other") {
          fire();
          for (const other of running) other(timeout());
        }
        return timeout();
      }
      if (/return\s*['"]b['"]/.test(source)) {
        return new Promise((res) => {
          running.add(res);
          void later(1_500).then(() => res(okOut("b")));
        });
      }
      await later(o.warmMs ?? 0);
      return okOut("1");
    };

    const driver: ContractDriver = {
      preempts: o.preempts ?? true,
      asyncImports: o.asyncImports ?? true,
      async validate(source) {
        rec.calls.push({ kind: "validate", source, inFlight });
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
        return { ok: true, value: undefined };
      },
      async invoke(source, input, opts) {
        rec.calls.push({ kind: "invoke", source, input, opts, inFlight });
        inFlight++;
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
          return await guest(source, opts);
        } finally {
          inFlight--;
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
          rec.calls.push({ kind: "compile", input: component, opts: copts, inFlight });
          if (o.flaw === "compile-reject") {
            fire();
            throw new Error("driver bug");
          }
          return {
            ok: true,
            value: { artifactSha256: SHA, imports: [], functions: [], artifact: ARTIFACT },
          };
        },
        async invoke(artifact, input, opts) {
          rec.calls.push({ kind: "wasm", input, opts, artifact, inFlight });
          if (!header(artifact, opts, max)) {
            return { ok: false, error: { code: "internal", message: "bad header", minted: true } };
          }
          if (input[0] === 1) {
            if (o.flaw === "wasm-loop-ok") {
              fire();
              return okOut("");
            }
            await later(opts.deadlineMs);
            return timeout();
          }
          if (input[0] === 5) {
            if (o.flaw === "wasm-hung-hang") {
              fire();
              return new Promise(() => {});
            }
            const { first } = await composeRace(opts);
            return first === "deadline" ? timeout() : hostErr("import failed");
          }
          return okOut(text(input.slice(1)));
        },
      };
    }
    return driver;
  };
  return { make, rec };
}

// ---------------------------------------------------------------------------------------------------- shape

describe("the exported shape", () => {
  test("contractChecks has the fourteen ids of the note, in its order, with their promises and rules", async () => {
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
});

// ------------------------------------------------------------------ a driver that breaks one promise fails it

const BROKEN: [string, Flaw, boolean][] = [
  ["p1-invoke-loop", "loop-late", false],
  ["p1-invoke-builtin", "builtin-ok", false],
  ["p1-invoke-hung-import", "hung-import-reject", false],
  ["p1-invoke-never-rejects", "no-opts-reject", false],
  ["p3-no-import-after-settle", "import-after", false],
  ["p3-no-log-after-settle", "log-after", false],
  ["p3-late-reply-dropped", "late-reply", false],
  ["p4-end-one-not-other", "end-other", false],
  ["p1-validate-settles", "validate-hang", false], // never settles: the 17 s backstop turns it into a fail
  ["p1-compile-settles", "compile-reject", true],
  ["p1-wasm-invoke-loop", "wasm-loop-ok", true],
  ["p1-wasm-invoke-hung-import", "wasm-hung-hang", true], // never settles: the 6.5 s backstop
];

// The sleeps are in parallel; the longest is the 17 s validate backstop.
describe("a driver that breaks a promise fails that check", { concurrency: 12 }, () => {
  for (const [id, flaw, wasm] of BROKEN) {
    test(`${id} fails when the driver does: ${flaw}`, { timeout: 60_000 }, async () => {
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
      if (flaw === "loop-late")
        assert.ok(r.ms >= 1_700, `ms is the measured elapsed time: ${r.ms}`);
      if (flaw === "builtin-ok") assert.match(r.message, /"ok":\s*true/);
      // The backstop is limit + 1 s + 5 s: 6.5 s for an invoke, 17 s for a validate.
      if (flaw === "wasm-hung-hang") assert.ok(wall < 8_000, `backstop took ${wall}`);
      if (flaw === "validate-hang") assert.ok(wall < 19_000, `backstop took ${wall}`);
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
    assert.ok((m[1] as string).length <= 520, `observed is ${(m[1] as string).length} characters`);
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

  test("a close that never settles fails the check instead of hanging the host", {
    timeout: 40_000,
  }, async () => {
    const f = makeFake({ close: "hang" });
    const r = await run("p1-invoke-never-rejects", f.make);
    assert.equal(r.status, "fail", r.message);
    assert.equal(f.rec.closed, 1);
  });

  test("a close that rejects does not reject the check", async () => {
    const f = makeFake({ close: "reject" });
    const r = await run("p1-invoke-never-rejects", f.make);
    assert.equal(r.id, "p1-invoke-never-rejects");
    assert.ok(["pass", "fail"].includes(r.status), r.status);
    assert.equal(f.rec.closed, 1, "close ran");
  });
});

// -------------------------------------------- a driver that keeps the promises with timers alone passes (black box)

describe("a hand-written driver that keeps the promises passes the script checks", () => {
  test("every fast script id passes, with no pool and no wasm", { timeout: 60_000 }, async () => {
    const results = await Promise.all(
      FAST_SCRIPT.map((id) => {
        const f = makeFake();
        return run(id, f.make).then((r) => ({ r, f }));
      }),
    );
    for (const { r, f } of results) {
      assert.equal(r.status, "pass", `${r.id}: ${r.message}`);
      assert.equal(f.rec.fired, 0);
      assert.equal(f.rec.made, 1);
      assert.equal(f.rec.closed, 1);
    }
  });

  test("runContract with slow: false reports pass, not-applicable and skipped, and is not ok", {
    timeout: 90_000,
  }, async () => {
    const { runContract } = await suite();
    const report = await runContract(makeFake().make, { slow: false });
    const by = new Map(report.results.map((r) => [r.id, r.status]));
    assert.deepEqual(
      report.results.map((r) => r.id),
      IDS,
      "list order",
    );
    for (const id of FAST_SCRIPT) assert.equal(by.get(id), "pass", id);
    assert.equal(by.get("p1-validate-queued"), "skipped");
    // p1-compile-queued is slow and needs wasmVerbs; the note does not say which wins (skipped or not-applicable).
    assert.ok(["skipped", "not-applicable"].includes(by.get("p1-compile-queued") as string));
    for (const id of WASM.filter((x) => x !== "p1-compile-queued")) {
      assert.equal(by.get(id), "not-applicable", id);
    }
    assert.equal(report.ok, false, "a skipped check means the driver is not shown to pass");
    assert.equal(report.lines.length, report.results.length);
    for (const [i, line] of report.lines.entries()) {
      assert.ok(line.includes((report.results[i] as CheckResult).id), line);
    }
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
      assert.equal((timed?.opts as Call | undefined)?.deadlineMs, 500);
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
    const report = await runContract(f.make);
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
    const report = await runContract(async () => (await makeRunner()) as unknown as ContractDriver);
    assert.deepEqual(
      report.results.map((r) => [r.id, r.status]),
      IDS.map((id) => [id, "not-applicable"]),
    );
    for (const r of report.results) assert.ok(r.message.includes(PREEMPT_MSG), r.message);
    assert.equal(report.ok, false);
  });

  test("a driver whose asyncImports is not true gets the three never-answering-import checks not-applicable", async () => {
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
      const r = await run(id, f.make);
      assert.equal(r.status, "not-applicable", `${id}: ${r.message}`);
      assert.ok(r.message.includes("the driver has no wasmVerbs"), r.message);
    }
  });
});

// ------------------------------------------------------------------------------------------ the real pool

type PoolMake = () => Promise<ContractDriver>;
const pool: PoolMake = async () =>
  (await makePool({ size: 2, maxWorkers: 4 })) as unknown as ContractDriver;

describe("the Node pool", () => {
  // A pool with wasmVerbs hidden: what a driver without wasm looks like to the suite.
  const hidden: PoolMake = async () => {
    const p = await pool();
    return {
      preempts: p.preempts,
      asyncImports: p.asyncImports,
      validate: (s, o) => p.validate(s, o),
      invoke: (s, i, o) => p.invoke(s, i, o),
      close: () => p.close(),
    };
  };

  test("without wasmVerbs the wasm ids are not-applicable and the script checks it ran pass", {
    timeout: 90_000,
  }, async () => {
    for (const id of WASM) {
      const r = await run(id, hidden);
      assert.equal(r.status, "not-applicable", `${id}: ${r.message}`);
    }
    // Three of the nine: the full set runs against the pool in the next test.
    for (const id of ["p1-invoke-loop", "p1-invoke-never-rejects", "p1-validate-settles"]) {
      const r = await run(id, hidden);
      assert.equal(r.status, "pass", `${id}: ${r.message}`);
    }
  });

  // About 63 s by the note's estimate: both slow checks wait out the 10 s validate limit.
  test("createPool passes all fourteen checks, and the suite is ok", {
    timeout: 150_000,
  }, async () => {
    const { runContract } = await suite();
    const report = await runContract(pool);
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
