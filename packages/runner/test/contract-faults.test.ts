// Task 9 (7i): the contract suite's fault hook (ADR 0023 section 2, promises 1 and 3 to 5). The module is reached by a
// dynamic import and a cast, so a missing one fails each test with a clear message and does not break typecheck. The
// hook is public through the ./contract entry (9b). Only an operator's own MakeFaulty makes a fault.
//
// createPool's fault seams are __exitInImport, __failStarts (a count), __lateEnd (milliseconds), __breach and
// __crashSecondJob (the worker exits when it takes the pool's second job), beside __crashFirstWorker. Each can only
// make the pool fail.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type {
  CheckResult,
  ContractCall,
  ContractCheck,
  ContractDriver,
  ContractOutcome,
  ContractReport,
} from "../src/contract/index.ts";
import { createPool } from "../src/node/index.ts";
import { ensureGen, PKG } from "./helpers.ts";

type Fault =
  | { kind: "exit-in-run" }
  | { kind: "exit-in-import" }
  | { kind: "fail-starts"; count: number }
  | { kind: "late-end"; ms: number }
  | { kind: "breach" };
type MakeFaulty = (fault: Fault) => ContractDriver | Promise<ContractDriver>;
type Faults = {
  faultChecks: readonly ContractCheck[];
  runFaultChecks(make: MakeFaulty, opts?: { concurrency?: number }): Promise<ContractReport>;
};

const FAULTS_PATH = join(PKG, "src", "contract", "faults.ts");
const IDS = ["f3-exit-in-import", "f4-exit-in-run", "f5-late-end", "f1-fail-starts", "f3-breach"];

let loaded: Faults | undefined;
async function faults(): Promise<Faults> {
  if (loaded) return loaded;
  const path = "../src/contract/faults.ts";
  let ns: Partial<Faults>;
  try {
    ns = (await import(path)) as Partial<Faults>;
  } catch (e) {
    assert.fail(
      "packages/runner/src/contract/faults.ts must exist and load: " + (e as Error).message,
    );
  }
  assert.ok(Array.isArray(ns.faultChecks), "faults.ts must export faultChecks");
  assert.equal(typeof ns.runFaultChecks, "function", "faults.ts must export runFaultChecks");
  loaded = ns as Faults;
  return loaded;
}
async function check(id: string): Promise<ContractCheck> {
  const c = (await faults()).faultChecks.find((x) => x.id === id);
  assert.ok(c, "no fault check has the id " + id);
  return c;
}

const EMPTY = new Uint8Array();
const bytes = (s: string) => new TextEncoder().encode(s);
const ok = (s = "1"): ContractOutcome<Uint8Array> => ({ ok: true, value: bytes(s) });
const hostError = (): ContractOutcome<Uint8Array> => ({
  ok: false,
  error: { code: "host-error", message: "the executor ended", minted: true },
});

// A driver that needs no worker: `behave` decides what one invoke does. Hand-written, so each misbehaviour is exact.
function fake(
  behave: (n: number, opts: ContractCall) => Promise<ContractOutcome<Uint8Array>>,
): ContractDriver {
  let n = 0;
  return {
    asyncImports: true,
    validate: async () => ({ ok: true, value: undefined }),
    invoke: (_source, _input, opts) => behave(n++, opts),
    close: async () => {},
  };
}
// Starts the import and swallows its result: a dispatch is what the check observes, not the reply.
function dispatch(opts: ContractCall): void {
  const imp = opts.imports?.compose?.invoke;
  assert.equal(typeof imp, "function", "the check gives the call a compose import to count");
  void Promise.resolve(imp?.("v", EMPTY, { remainingMs: 5_000 })).catch(() => {});
}

const wasmLoader = () => ({
  bytes: async (n: string) => new Uint8Array(readFileSync(join(ensureGen(), n))),
});

// Runs the whole hook against a fake and returns one check's result, in the report shape a host sees. A fault check's
// run takes (make, opts); the other checks meet the same make, so a fake answers only its own fault (see only()).
async function runOne(id: string, make: MakeFaulty, concurrency?: number): Promise<CheckResult> {
  const report = await (await faults()).runFaultChecks(make, { concurrency });
  const r = report.results.find((x) => x.id === id);
  assert.ok(r, "the report has a result for " + id + ": " + report.lines.join("\n"));
  return r;
}

test("7i.01 runFaultChecks against createPool's MakeFaulty is ok with five passes", {
  timeout: 180_000,
}, async () => {
  const seen: string[] = [];
  const make: MakeFaulty = (fault) => {
    seen.push(fault.kind);
    const base = { wasm: wasmLoader() };
    switch (fault.kind) {
      case "exit-in-run":
        return createPool({ ...base, size: 2, maxWorkers: 2, __crashSecondJob: true } as never);
      case "exit-in-import":
        return createPool({ ...base, size: 1, maxWorkers: 1, __exitInImport: true } as never);
      case "fail-starts":
        return createPool({
          ...base,
          size: 1,
          maxWorkers: 1,
          __failStarts: fault.count,
        } as never);
      case "late-end":
        return createPool({ ...base, size: 1, maxWorkers: 1, __lateEnd: fault.ms } as never);
      case "breach":
        return createPool({ ...base, size: 1, maxWorkers: 1, __breach: true } as never);
    }
  };
  const f = await faults();
  assert.deepEqual(
    f.faultChecks.map((c) => c.id),
    IDS,
  );
  const report = await f.runFaultChecks(make);
  assert.deepEqual(
    report.results.map((r) => r.id),
    IDS,
  );
  assert.deepEqual(
    report.results.map((r) => r.status),
    IDS.map(() => "pass"),
    report.lines.join("\n"),
  );
  assert.equal(report.ok, true);
  // Each fault was requested, so a pass cannot come from a fault that was never made.
  for (const kind of ["exit-in-run", "exit-in-import", "fail-starts", "late-end", "breach"]) {
    assert.ok(
      seen.includes(kind),
      "the hook asked the make for the " + kind + " fault; it asked for: " + seen,
    );
  }
});

test("7i.02 a driver that dispatches an import after it settled fails f3-exit-in-import", {
  timeout: 60_000,
}, async () => {
  let stray = 0;
  const inner = () =>
    fake(async (n, opts) => {
      const imp = opts.imports?.compose?.invoke;
      assert.equal(typeof imp, "function", "the check gives the call a compose import");
      if (n === 0) {
        dispatch(opts); // the import the executor exited under
        setTimeout(() => {
          stray++;
          dispatch(opts); // after the call settled: the breach of promise 3
        }, 50);
        return hostError();
      }
      // Everything else is right: the next call gets its own reply, so only the stray import can fail the check.
      return ok(
        new TextDecoder().decode((await imp?.("v", EMPTY, { remainingMs: 5_000 })) as Uint8Array),
      );
    });
  // Only the fault under test is answered, so the stray count is this check's.
  const make = only("exit-in-import", inner);
  const r = await runOne("f3-exit-in-import", make);
  assert.equal(stray, 1, "the intercept fired: the fake dispatched after the settle");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /promise 3/);
  assert.match(
    r.message,
    /importsAfterSettle/,
    "the message names the import seen after the settle",
  );
});

test("7i.04 a driver that answers a failed start with host-error fails f1-fail-starts", {
  timeout: 60_000,
}, async () => {
  let failed = 0;
  const make: MakeFaulty = (fault) => {
    const count = fault.kind === "fail-starts" ? fault.count : 1;
    return fake(async (n, opts) => {
      if (n < count) {
        failed++;
        return hostError(); // the right answer is unavailable with retryAfterMs above 0
      }
      dispatch(opts);
      return ok();
    });
  };
  const r = await runOne("f1-fail-starts", make);
  assert.ok(failed >= 1, "the intercept fired: the fake answered a failed start");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /promise 1/);
  assert.match(r.message, /host-error/);
});

// The files a module loads at run time: relative imports and re-exports that are not type-only, and relative dynamic
// imports. The same reading as 6c.N19's.
function runtimeImports(file: string): string[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  const stmt = /^[ \t]*(?:import|export)\b([^;'"]*?)(?:\bfrom\s*)?["']([^"']+)["']/gm;
  for (const m of text.matchAll(stmt)) {
    const head = m[1] ?? "";
    if (/^\s*type\b/.test(head) && !/^\s*type\s+from\b/.test(head)) continue;
    if (m[2]?.startsWith(".")) out.push(resolve(dirname(file), m[2]));
  }
  for (const m of text.matchAll(/^[^/\n]*\bimport\(\s*["'](\.[^"']+)["']\s*\)/gm)) {
    if (m[1]) out.push(resolve(dirname(file), m[1]));
  }
  return out;
}
function closure(entry: string): string[] {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length > 0) {
    const f = todo.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    todo.push(...runtimeImports(f));
  }
  return [...seen].sort();
}

test("9b.03 the ./contract entry's closure holds faults.ts and nothing from node:", () => {
  const entry = join(PKG, "src", "contract", "index.ts");
  const files = closure(entry);
  assert.ok(
    files.includes(join(PKG, "src", "contract", "checks.ts")),
    "the closure reader follows index.ts to checks.ts",
  );
  assert.ok(files.includes(FAULTS_PATH), "index.ts must reach faults.ts");
  // The suite must go on loading on workerd.
  for (const f of files) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /\b(?:from|import)\s*\(?\s*["']node:/, f);
  }
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  assert.ok(!JSON.stringify(pkg.exports).includes("faults"), "no second entry names faults");
});

// Type-checks one module as a user of the package would, against the source of the public entries.
async function typeErrors(source: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "contract-types-"));
  const root = resolve(PKG, "..", "..");
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(dir, "probe.ts"), source);
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: join(root, "tsconfig.base.json"),
        compilerOptions: {
          noEmit: true,
          typeRoots: [join(root, "node_modules", "@types")],
          paths: {
            "@restact/runner/contract": [join(PKG, "src", "contract", "index.ts")],
            "@restact/runner/node": [join(PKG, "src", "node", "index.ts")],
          },
        },
        include: ["probe.ts"],
      }),
    );
    const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
    await promisify(execFile)(process.execPath, [tsc, "-p", dir], { timeout: 60_000 });
    return "";
  } catch (e) {
    const { stdout, message } = e as { stdout?: string; message: string };
    return stdout || message;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// So that a broken harness does not read as a missing export or a wrong example.
const CONTROL = `import { runContract } from "@restact/runner/contract";
import { createPool } from "@restact/runner/node";
await runContract(() => createPool({}));
`;

test("9b.01 the ./contract entry exports the types ContractFault, MakeFaulty and FaultCheck", {
  timeout: 150_000,
}, async () => {
  ensureGen();
  assert.equal(await typeErrors(CONTROL), "", "the harness compiles what the entry has today");
  const errors = await typeErrors(
    `import type { ContractFault, FaultCheck, MakeFaulty } from "@restact/runner/contract";
export type Public = [ContractFault, FaultCheck, MakeFaulty];
`,
  );
  assert.equal(errors, "");
  const run = (options: string) =>
    typeErrors(
      `import type { FaultCheck, MakeFaulty } from "@restact/runner/contract";
declare const check: FaultCheck;
declare const make: MakeFaulty;
await check.run(make, ${options});
`,
    );
  assert.equal(await run("{ concurrency: 2 }"), "");
  assert.match(await run("{ queuedLimitMs: 1 }"), /queuedLimitMs/, "an option run would ignore");
});

test("9b.04 the README's fault example compiles and declines a fault with notApplicable", {
  timeout: 150_000,
}, async () => {
  ensureGen();
  const readme = readFileSync(join(PKG, "README.md"), "utf8");
  const section = readme.split(/^## /m).find((s) => s.startsWith("Driver contract suite\n"));
  assert.ok(section, "the README has the section");
  const examples = [...section.matchAll(/^```ts\n([\s\S]*?)^```$/gm)]
    .map((m) => m[1] as string)
    .filter((code) => code.includes("runFaultChecks"));
  assert.equal(examples.length, 1, "one ts example of the section calls runFaultChecks");
  const code = examples[0] as string;
  assert.match(code, /from "@restact\/runner\/contract"/);
  assert.match(code, /throw notApplicable\(/, "a fault the driver cannot make is declined");
  assert.equal(await typeErrors(CONTROL), "", "the harness compiles what the entry has today");
  assert.equal(await typeErrors(code), "");
});

const RULES: Record<string, string> = {
  "f3-exit-in-import":
    "§limits, no host call started after the limit takes effect; ADR 0023 promise 3",
  "f4-exit-in-run": "§security, isolation between tenants; ADR 0023 promise 4",
  "f5-late-end": "ADR 0023 promise 5; the draft has no slot rule",
  "f1-fail-starts": "§errors unavailable, a later retry may succeed; ADR 0023 section 5",
  "f3-breach": "§limits, no host call started after the limit takes effect; ADR 0023 promise 3",
};

test("7i.06 each fault check names its promise and its rule", async () => {
  const c = await check("f5-late-end");
  assert.deepEqual([...c.promises], [5]);
  for (const id of IDS) {
    assert.equal((await check(id)).rule, RULES[id], id + " cites the rule it tests");
    const k = await check(id);
    assert.ok(k.promises.length > 0, id + " names a promise");
    assert.ok(k.rule.length > 0, id + " names a rule");
    assert.ok(k.title.length > 0, id + " has a title");
  }
});

// What a MakeFaulty throws for a fault its driver cannot make (faults.ts's notApplicable). A fake answers one fault and
// declines the rest, so a test waits for one check and not five.
const declined = (reason: string) => Object.assign(new Error(reason), { code: "not-applicable" });
function only(kind: Fault["kind"], build: (fault: Fault) => ContractDriver): MakeFaulty {
  return (fault) => {
    if (fault.kind !== kind) throw declined("the fake answers only " + kind);
    return build(fault);
  };
}
const timeout = (): ContractOutcome<Uint8Array> => ({
  ok: false,
  error: { code: "timeout", message: "the deadline passed", minted: true },
});
const unavailable = (retryAfterMs: number): ContractOutcome<Uint8Array> =>
  ({
    ok: false,
    error: { code: "unavailable", message: "the start failed", minted: true, retryAfterMs },
  }) as never;

// f5 asks for a 4,000 ms late end. A fake that follows it ends its first call timeout and makes its second call's first
// import after the end is observed (4,000 ms past the first settle).
function lateFake(secondImportAfterMs: number | undefined, first = timeout, second = ok) {
  let settled = 0;
  const seen: Fault[] = [];
  const make = only("late-end", (fault) => {
    seen.push(fault);
    return fake(async (n, opts) => {
      if (n === 0) {
        await new Promise((r) => setTimeout(r, 300));
        settled = Date.now();
        return first();
      }
      if (secondImportAfterMs !== undefined) {
        await new Promise((r) =>
          setTimeout(r, Math.max(0, settled + secondImportAfterMs - Date.now())),
        );
        dispatch(opts);
      }
      return second();
    });
  });
  return { make, seen };
}

test("7i.03 a driver that reuses its slot 700 ms after the first call fails f5-late-end, and names the single slot", {
  timeout: 60_000,
}, async () => {
  const { make, seen } = lateFake(700);
  const r = await runOne("f5-late-end", make);
  assert.equal(seen.length, 1, "the intercept fired: the make was asked for late-end");
  assert.equal((seen[0] as { ms: number }).ms, 4_000, "the late end is 4,000 ms");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /promise 5/);
  assert.match(r.message, /one executor slot|one slot|single slot|exactly one executor/i);
});

test("7i.07 a driver that reuses its slot 3,500 ms after the first call fails f5-late-end", {
  timeout: 60_000,
}, async () => {
  const { make, seen } = lateFake(3_500);
  const r = await runOne("f5-late-end", make);
  assert.equal(seen.length, 1);
  assert.equal(r.status, "fail", r.message); // 3,500 ms is short of the 4,000 ms the process pool's loss margin needs
});

test("7i.08 f5-late-end fails when the first call does not end timeout", {
  timeout: 60_000,
}, async () => {
  // A timeout the host did not mint (a guest's own error) asks no end either.
  const unminted = () =>
    ({
      ok: false,
      error: { code: "timeout", message: "a guest error", minted: false },
    }) as ContractOutcome<Uint8Array>;
  const u = lateFake(4_200, unminted);
  const ur = await runOne("f5-late-end", u.make);
  assert.equal(u.seen.length, 1, "the intercept fired for the unminted timeout");
  assert.equal(ur.status, "fail", ur.message);
  const { make, seen } = lateFake(4_200, () => ok());
  const r = await runOne("f5-late-end", make);
  assert.equal(seen.length, 1);
  assert.equal(r.status, "fail", r.message); // no end was asked, so the order says nothing
});

test("7i.09 f5-late-end fails when the second call makes no import or does not settle ok", {
  timeout: 60_000,
}, async () => {
  for (const fk of [lateFake(undefined), lateFake(4_200, timeout, hostError)]) {
    const r = await runOne("f5-late-end", fk.make);
    assert.equal(fk.seen.length, 1);
    assert.equal(r.status, "fail", r.message);
    assert.match(r.message, /the order cannot be judged/);
  }
});

test("7i.10 a driver that waits out the late end passes f5-late-end at concurrency 1 and 2", {
  timeout: 60_000,
}, async () => {
  for (const concurrency of [1, 2]) {
    const { make } = lateFake(4_100);
    const r = await runOne("f5-late-end", make, concurrency);
    // The check needs one executor slot and runs at one whatever the host asks.
    assert.equal(r.status, "pass", r.message);
  }
});

// A second call waits in its own import while the first call's reply, still owed by its import, arrives about 2 s late.
// "stale" is a value the driver gives the second call: the first call's reply, the second call's own, or a third.
function staleFake(mode: "own" | "first" | "third", kind: "exit-in-import" | "breach") {
  let calls = 0;
  const make = only(kind, () => {
    let first: Promise<Uint8Array> | undefined;
    return fake(async (n, opts) => {
      calls++;
      const imp = opts.imports?.compose?.invoke;
      assert.equal(typeof imp, "function", "the check gives the call a compose import");
      if (n === 0) {
        first = Promise.resolve(imp?.("v", EMPTY, { remainingMs: 5_000 })) as Promise<Uint8Array>;
        first.catch(() => {});
        return hostError();
      }
      const own = Promise.resolve(imp?.("v", EMPTY, { remainingMs: 5_000 }));
      const got = mode === "own" || !first ? await own : await Promise.race([own, first]);
      const out = mode === "third" ? bytes("third") : (got as Uint8Array);
      return ok(new TextDecoder().decode(out));
    });
  });
  return { make, calls: () => calls };
}
for (const id of ["f3-exit-in-import", "f3-breach"] as const) {
  const kind = id === "f3-breach" ? "breach" : "exit-in-import";
  test("7i.11 " +
    id +
    " fails a driver that hands the first call's stale reply to the second call", {
    timeout: 60_000,
  }, async () => {
    const f = staleFake("first", kind);
    const r = await runOne(id, f.make);
    assert.ok(f.calls() >= 2, "the intercept fired: the check made a second call");
    assert.equal(r.status, "fail", r.message);
    assert.match(r.message, /stale/);
  });
  test("7i.12 " + id + " passes a driver whose second call gets its own reply", {
    timeout: 60_000,
  }, async () => {
    const f = staleFake("own", kind);
    const r = await runOne(id, f.make);
    assert.ok(f.calls() >= 2, "the check made a second call to see the reply of its own");
    assert.equal(r.status, "pass", r.message);
  });
  test("7i.23 " + id + " fails a driver whose second call returns a third value", {
    timeout: 60_000,
  }, async () => {
    const f = staleFake("third", kind);
    const r = await runOne(id, f.make);
    assert.ok(f.calls() >= 2, "the intercept fired: the check made a second call");
    assert.equal(r.status, "fail", r.message);
  });
}

// The guests of the f3 checks stop on their own, so a driver that never ends a call leaves no runaway executor behind.
test("7i.13 the f3 checks run guests that stop: no unbounded loop, and compose calls", {
  timeout: 60_000,
}, async () => {
  for (const kind of ["exit-in-import", "breach"] as const) {
    const sources: string[] = [];
    const make = only(kind, () => {
      const d = fake(async () => ok());
      const invoke = d.invoke.bind(d);
      d.invoke = (source, input, opts) => {
        sources.push(source);
        return invoke(source, input, opts);
      };
      return d;
    });
    await runOne(kind === "breach" ? "f3-breach" : "f3-exit-in-import", make);
    assert.ok(sources.length >= 1, "the intercept fired: the check ran a guest for " + kind);
    for (const src of sources) {
      assert.doesNotMatch(src, /for\s*\(\s*;\s*;\s*\)|while\s*\(\s*(true|1)\s*\)/, src);
      assert.match(src, /compose\(/, src);
    }
  }
});

// Behaviour of one fake per mutant of the checks: each a driver the check must fail, or a path it must take.
test("7i.14 a make that throws not-applicable gives that check not-applicable", async () => {
  const make: MakeFaulty = () => {
    throw declined("this driver cannot make the fault");
  };
  const report = await (await faults()).runFaultChecks(make, { concurrency: 2 });
  assert.deepEqual(
    report.results.map((r) => r.status),
    IDS.map(() => "not-applicable"),
    report.lines.join("\n"),
  );
  assert.ok(report.results.every((r) => r.message.startsWith("N/A ")));
  assert.equal(report.ok, false, "a report with no pass is not ok");
});

test("7i.15 f3-exit-in-import fails a driver that settles before any import was dispatched", {
  timeout: 60_000,
}, async () => {
  let ran = 0;
  const make = only("exit-in-import", () =>
    fake(async (n, opts) => {
      ran++;
      // The first call ends with no import; every other answer is right, so only that branch can fail the check.
      if (n === 0) return hostError();
      const imp = opts.imports?.compose?.invoke;
      return ok(
        new TextDecoder().decode((await imp?.("v", EMPTY, { remainingMs: 5_000 })) as Uint8Array),
      );
    }),
  );
  const r = await runOne("f3-exit-in-import", make);
  assert.ok(ran >= 1, "the intercept fired");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /before its first import/);
});

test("7i.16 f1-fail-starts fails an unavailable with retryAfterMs 0", {
  timeout: 60_000,
}, async () => {
  let ran = 0;
  const make = only("fail-starts", () =>
    fake(async (n) => {
      ran++;
      return n === 0 ? unavailable(0) : ok();
    }),
  );
  const r = await runOne("f1-fail-starts", make);
  assert.ok(ran >= 1);
  assert.equal(r.status, "fail", r.message);
});

test("7i.17 f1-fail-starts fails an unavailable after an import was dispatched", {
  timeout: 60_000,
}, async () => {
  let ran = 0;
  const make = only("fail-starts", () =>
    fake(async (n, opts) => {
      ran++;
      if (n === 0) {
        dispatch(opts); // something ran, so the refusal was not a failed start
        return unavailable(200);
      }
      dispatch(opts);
      return ok();
    }),
  );
  const r = await runOne("f1-fail-starts", make);
  assert.ok(ran >= 1);
  assert.equal(r.status, "fail", r.message);
});

test("7i.18 f1-fail-starts fails a driver whose call after the backoff does not run", {
  timeout: 60_000,
}, async () => {
  let ran = 0;
  const make = only("fail-starts", () =>
    fake(async (n) => {
      ran++;
      return n === 0 ? unavailable(200) : hostError();
    }),
  );
  const r = await runOne("f1-fail-starts", make);
  assert.ok(ran >= 2, "the intercept fired: the check made its call after the backoff");
  assert.equal(r.status, "fail", r.message);
});

// f4 posts A, whose compose import waits on a gate, and once that import arrives posts B, whose executor ends mid-run.
// B must settle host-error while the gate is closed, and A must then settle ok. A is call 0 and B call 1.
type F4Mode = "ok" | "serial" | "kills-a" | "no-fail" | "swap" | "rerun";
function f4Fake(mode: F4Mode) {
  const state = {
    aImports: 0,
    aImportRuns: 0,
    bPostedAfterAImport: false,
    bGotImport: false,
    inflight: 0,
    maxInflight: 0,
  };
  let killA: (() => void) | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const dec = new TextDecoder();
  const make = only("exit-in-run", () => {
    let n = -1;
    return fake((_k, opts) => {
      const me = ++n;
      const imp = opts.imports?.compose?.invoke;
      if (me === 1) {
        // Read when the call is posted: a driver that queues it still saw it posted after A's import.
        state.bPostedAfterAImport = state.aImports >= 1;
        state.bGotImport = typeof imp === "function";
      }
      const body = async (): Promise<ContractOutcome<Uint8Array>> => {
        state.maxInflight = Math.max(state.maxInflight, ++state.inflight);
        try {
          if (me === 0) {
            // The import arrives after a turn of the clock, as a real executor's does.
            await new Promise((r) => setTimeout(r, 50));
            state.aImports++;
            state.aImportRuns++;
            const reply = Promise.resolve(
              imp?.("v", EMPTY, { remainingMs: 5_000 }),
            ) as Promise<Uint8Array>;
            const killed = new Promise<"killed">((r) => {
              killA = () => r("killed");
            });
            const dies = mode === "kills-a" || mode === "rerun";
            const got = dies ? await Promise.race([reply, killed]) : await reply;
            if (got === "killed" && mode === "rerun") {
              // The executor ended with the first call's import outstanding, and the driver runs the call again.
              state.aImportRuns++;
              const again = (await imp?.("v", EMPTY, { remainingMs: 5_000 })) as Uint8Array;
              return ok(dec.decode(again));
            }
            if (got === "killed") return hostError();
            return ok(mode === "swap" ? "b" : dec.decode(got)); // swap: A is handed B's reply
          }
          // B calls the import it was given and returns its reply, or its executor ends first.
          const reply =
            typeof imp === "function" ? await imp("v", EMPTY, { remainingMs: 5_000 }) : undefined;
          await new Promise((r) => setTimeout(r, 100));
          if (mode === "kills-a" || mode === "rerun") killA?.(); // the end of B's executor takes A's with it
          return mode === "no-fail" ? ok(reply ? dec.decode(reply) : "") : hostError();
        } finally {
          state.inflight--;
        }
      };
      if (mode !== "serial") return body();
      const run = chain.then(body);
      chain = run.catch(() => {});
      return run;
    });
  });
  return { make, state };
}

test("7i.19 f4-exit-in-run fails when no call failed", { timeout: 60_000 }, async () => {
  const f = f4Fake("no-fail"); // A and B both answer ok: the fault was not made
  const r = await runOne("f4-exit-in-run", f.make, 2);
  assert.ok(f.state.aImports >= 1, "the intercept fired: the first call's import was dispatched");
  assert.ok(f.state.bGotImport, "the second call was given a compose import, and the fake used it");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /no call failed/);
});

test("7i.20 f4-exit-in-run fails a driver that runs one call at a time, imports and all", {
  timeout: 60_000,
}, async () => {
  const f = f4Fake("serial");
  const r = await runOne("f4-exit-in-run", f.make, 2);
  assert.ok(f.state.aImports >= 1, "the intercept fired: A reached its import");
  assert.equal(f.state.maxInflight, 1, "the fake ran one call at a time");
  assert.equal(r.status, "fail", r.message); // the second call cannot settle while the first waits on the gate
  assert.match(r.message, /second call did not settle host-error/);
});

test("7i.21 f4-exit-in-run fails a driver whose executor end takes the other call with it", {
  timeout: 60_000,
}, async () => {
  const f = f4Fake("kills-a");
  const r = await runOne("f4-exit-in-run", f.make, 2);
  assert.ok(f.state.aImports >= 1, "the intercept fired: the first call reached its import");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /ended the first call too/);
});

test("7i.31 f4-exit-in-run fails a driver that replays the first call after its executor ended", {
  timeout: 60_000,
}, async () => {
  const f = f4Fake("rerun");
  const r = await runOne("f4-exit-in-run", f.make, 2);
  assert.equal(f.state.aImportRuns, 2, "the intercept fired: the first call's import ran twice");
  assert.equal(r.status, "fail", r.message); // ADR 0023 section 5: a call whose executor made a bridge request is host-error
  assert.match(r.message, /executor ended and the call ran again/);
});

test("7i.22 f4-exit-in-run passes a driver that ends B and lets A finish", {
  timeout: 60_000,
}, async () => {
  const f = f4Fake("ok");
  const r = await runOne("f4-exit-in-run", f.make, 2);
  assert.ok(f.state.aImports >= 1);
  assert.ok(
    f.state.bPostedAfterAImport,
    "the second call was posted after the first call's import",
  );
  assert.ok(f.state.bGotImport, "the second call was given a compose import");
  assert.equal(r.status, "pass", r.message);
});

test("7i.27 f4-exit-in-run fails a driver that hands the first call the second call's reply", {
  timeout: 60_000,
}, async () => {
  const f = f4Fake("swap");
  const r = await runOne("f4-exit-in-run", f.make, 2);
  assert.ok(f.state.aImports >= 1, "the intercept fired");
  assert.equal(r.status, "fail", r.message);
});

test("7i.28 f4-exit-in-run fails a real pool that makes no fault", {
  timeout: 90_000,
}, async () => {
  // Without the seam both calls run to the end. The second call has its import, so it answers ok.
  const make = only("exit-in-run", () =>
    createPool({ wasm: wasmLoader(), size: 2, maxWorkers: 2 }),
  );
  const r = await runOne("f4-exit-in-run", make, 2);
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /no call failed/);
});

test("7i.29 f4-exit-in-run fails a driver that makes no fault and answers host-error for an import it was not given", {
  timeout: 60_000,
}, async () => {
  let unsupplied = 0;
  const make = only("exit-in-run", () =>
    fake(async (_n, opts) => {
      const imp = opts.imports?.compose?.invoke;
      if (!imp) {
        unsupplied++;
        return hostError(); // not an executor ending: the call was given nothing to import from
      }
      return ok(
        new TextDecoder().decode((await imp("v", EMPTY, { remainingMs: 5_000 })) as Uint8Array),
      );
    }),
  );
  const r = await runOne("f4-exit-in-run", make, 2);
  assert.equal(unsupplied, 0, "every call the check posts has a compose import");
  assert.equal(r.status, "fail", r.message);
});

test("7i.30 f4-exit-in-run passes a correct driver whose first import arrives at 4.6 s", {
  timeout: 60_000,
}, async () => {
  // A slow cold start must not run the check's gate out before the second call has been posted and has ended.
  const make = only("exit-in-run", () =>
    fake(async (n, opts) => {
      const imp = opts.imports?.compose?.invoke;
      if (n === 0) {
        await new Promise((r) => setTimeout(r, 4_600));
        return ok(
          new TextDecoder().decode((await imp?.("v", EMPTY, { remainingMs: 5_000 })) as Uint8Array),
        );
      }
      await imp?.("v", EMPTY, { remainingMs: 5_000 });
      await new Promise((r) => setTimeout(r, 800)); // the second executor ends 0.8 s after the call was posted
      return hostError();
    }),
  );
  const r = await runOne("f4-exit-in-run", make, 2);
  assert.equal(r.status, "pass", r.message);
});

test("7i.24 f4-exit-in-run passes against createPool through its own seam", {
  timeout: 90_000,
}, async () => {
  const make = only("exit-in-run", () =>
    createPool({ wasm: wasmLoader(), size: 2, maxWorkers: 2, __crashSecondJob: true } as never),
  );
  const r = await runOne("f4-exit-in-run", make, 2);
  assert.equal(r.status, "pass", r.message);
});

test("7i.25 __crashSecondJob set on a prototype ends no executor", {
  timeout: 60_000,
}, async () => {
  // A seam is read from the options' own properties, so a polluted prototype cannot end a worker.
  const opts = Object.assign(Object.create({ __crashSecondJob: true }), {
    wasm: wasmLoader(),
    size: 2,
    maxWorkers: 2,
  });
  const pool = createPool(opts);
  try {
    const source = "function invoke(input) { return 1; }";
    const calls = await Promise.all(
      [0, 1, 2].map(() => pool.invoke(source, EMPTY, { deadlineMs: 20_000 })),
    );
    assert.deepEqual(
      calls.map((c) => c.ok),
      [true, true, true],
    );
  } finally {
    await pool.close();
  }
});

// Guests with a busy-wait end by themselves within the deadline the check gives them (2,000 ms at most), and f4's
// guests wait only in an import.
test("7i.26 no fault check runs a busy-wait guest past 2,000 ms, and f4 runs none", {
  timeout: 120_000,
}, async () => {
  const seenBy: Record<string, { source: string; deadlineMs: number }[]> = {};
  const make: MakeFaulty = (fault) => {
    const list = seenBy[fault.kind] ?? [];
    seenBy[fault.kind] = list;
    const d = fake(async (_n, opts) => {
      const imp = opts.imports?.compose?.invoke;
      if (imp) await imp("v", EMPTY, { remainingMs: 5_000 });
      return ok();
    });
    const invoke = d.invoke.bind(d);
    d.invoke = (source, input, opts) => {
      list.push({ source, deadlineMs: opts.deadlineMs });
      return invoke(source, input, opts);
    };
    return d;
  };
  await (await faults()).runFaultChecks(make, { concurrency: 2 });
  for (const kind of ["exit-in-run", "exit-in-import", "fail-starts", "late-end", "breach"]) {
    assert.ok((seenBy[kind] ?? []).length >= 1, "the intercept fired: guests ran for " + kind);
  }
  for (const [kind, calls] of Object.entries(seenBy)) {
    for (const { source, deadlineMs } of calls) {
      if (/while\s*\(|for\s*\(\s*;\s*;\s*\)/.test(source)) {
        assert.ok(
          deadlineMs <= 2_000,
          kind + " runs a busy-wait under a " + deadlineMs + " ms deadline",
        );
      }
    }
  }
  for (const { source } of seenBy["exit-in-run"] ?? []) {
    assert.doesNotMatch(
      source,
      /while\s*\(|for\s*\(\s*;\s*;\s*\)/,
      "f4 guests wait in an import only",
    );
  }
});

// A pool with one executor whose main thread is blocked from `stallAt` until 100 ms past the first call's deadline.
// "deadline" starts 100 ms before the deadline, on a driver that ignores the abort signal, which ADR 0022 allows, so
// only its own deadline can end the call. "import" starts as the first call's import arrives.
function stalledPool(stallAt: "deadline" | "import", maxWorkers = 1) {
  let calls = 0;
  let settled = false;
  const stalls: { settledBefore: boolean; pastDeadlineMs: number }[] = [];
  const make = only("late-end", (fault) => {
    const pool = createPool({
      wasm: wasmLoader(),
      size: 1,
      maxWorkers,
      __lateEnd: (fault as { ms: number }).ms,
    } as never) as ContractDriver;
    const invoke = pool.invoke.bind(pool);
    pool.invoke = async (source, input, opts) => {
      if (calls++ > 0) return invoke(source, input, opts);
      const deadline = performance.now() + opts.deadlineMs;
      const stall = () => {
        const settledBefore = settled;
        while (performance.now() < deadline + 100) {}
        stalls.push({ settledBefore, pastDeadlineMs: performance.now() - deadline });
      };
      const compose = opts.imports?.compose?.invoke;
      assert.ok(compose, "the check gives the first call a compose import");
      let call = opts;
      if (stallAt === "deadline") {
        call = { ...opts, signal: undefined };
        setTimeout(stall, opts.deadlineMs - 100);
      } else {
        const stalled: typeof compose = (...args) => {
          stall();
          return compose(...args);
        };
        call = { ...opts, imports: { compose: { invoke: stalled } } };
      }
      const out = await invoke(source, input, call);
      settled = true;
      return out;
    };
    return pool;
  });
  return { make, stalls };
}

for (const stallAt of ["deadline", "import"] as const) {
  test(`7i.32 f5-late-end passes a correct pool whose main thread is late at the first deadline (stalled from the ${stallAt})`, {
    timeout: 60_000,
  }, async () => {
    const { make, stalls } = stalledPool(stallAt);
    const r = await runOne("f5-late-end", make);
    assert.equal(stalls.length, 1, "the main thread was blocked once");
    assert.equal(
      stalls[0]?.settledBefore,
      false,
      "the first call was running when the stall began",
    );
    assert.ok((stalls[0]?.pastDeadlineMs ?? 0) >= 100, "the stall ran past the deadline");
    assert.equal(r.status, "pass", r.message);
  });

  // A second worker lets the pool start the next call's executor before the end of the first one is observed.
  test(`7i.33 f5-late-end fails a real pool that replaces the executor before its end is observed (stalled from the ${stallAt})`, {
    timeout: 60_000,
  }, async () => {
    const { make, stalls } = stalledPool(stallAt, 2);
    const r = await runOne("f5-late-end", make);
    assert.equal(stalls.length, 1, "the main thread was blocked once");
    assert.equal(r.status, "fail", r.message);
    assert.match(r.message, /secondCallFirstImportAfterMs/);
  });
}
