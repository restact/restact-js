// Task 9 (7i): the contract suite's fault hook (ADR 0023 section 2, promises 1 and 3 to 5). The module is reached by a
// dynamic import and a cast, so a missing one fails each test with a clear message and does not break typecheck. The
// hook is internal until slice 9: src/contract/faults.ts exists, and the ./contract entry does not reach it.
//
// Seam names for createPool are this file's choice (the plan leaves them open): __exitInImport, __failStarts (a count),
// __lateEnd (milliseconds) and __breach, beside the existing __crashFirstWorker. Each can only make the pool fail.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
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

// Runs the whole hook against a fake and returns one check's result. The other checks meet the same fake and their
// results are ignored. The checks' own run signature is not pinned by the plan, so only runFaultChecks is used.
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
        return createPool({ ...base, size: 2, maxWorkers: 2, __crashFirstWorker: true } as never);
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
  // The hook drove every fault, so a check cannot pass without making its fault.
  for (const kind of ["exit-in-run", "exit-in-import", "fail-starts", "late-end", "breach"]) {
    assert.ok(seen.includes(kind), "the check for " + kind + " asked the make for it: " + seen);
  }
});

test("7i.02 a driver that dispatches an import after it settled fails f3-exit-in-import", {
  timeout: 60_000,
}, async () => {
  let dispatched = 0;
  const make: MakeFaulty = () =>
    fake(async (_n, opts) => {
      dispatched++;
      dispatch(opts); // the import the executor exited under
      setTimeout(() => {
        dispatched++;
        dispatch(opts); // after the call settled: the breach of promise 3
      }, 50);
      return hostError();
    });
  const r = await runOne("f3-exit-in-import", make);
  assert.ok(dispatched >= 1, "the intercept fired: the fake ran the call");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /promise 3/);
  assert.match(r.message, /import/i, "the message names the observed import");
});

test("7i.03 a driver that frees its slot before the end is observed fails f5-late-end", {
  timeout: 60_000,
}, async () => {
  let calls = 0;
  const make: MakeFaulty = () =>
    fake(async (_n, opts) => {
      calls++;
      dispatch(opts);
      return ok(); // the next call starts at once, whatever late-end asked
    });
  const r = await runOne("f5-late-end", make, 1);
  assert.ok(calls >= 2, "the intercept fired: two calls ran, so the order could be judged");
  assert.equal(r.status, "fail", r.message);
  assert.match(r.message, /promise 5/);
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

test("7i.05 the ./contract entry does not reach faults.ts and exports no fault API", async () => {
  // Without the file the closure check would pass for nothing.
  assert.ok(existsSync(FAULTS_PATH), "src/contract/faults.ts must exist");
  const entry = join(PKG, "src", "contract", "index.ts");
  assert.ok(
    closure(entry).includes(join(PKG, "src", "contract", "checks.ts")),
    "the closure reader follows index.ts to checks.ts",
  );
  assert.ok(!closure(entry).includes(FAULTS_PATH), "index.ts must not reach faults.ts");
  const ns = (await import("../src/contract/index.ts")) as Record<string, unknown>;
  assert.equal("runFaultChecks" in ns, false);
  assert.equal("faultChecks" in ns, false);
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  assert.ok(!JSON.stringify(pkg.exports).includes("faults"), "no package entry names faults");
});

test("7i.06 each fault check names its promise and its rule", async () => {
  const c = await check("f5-late-end");
  assert.deepEqual([...c.promises], [5]);
  for (const id of IDS) {
    const k = await check(id);
    assert.ok(k.promises.length > 0, id + " names a promise");
    assert.ok(k.rule.length > 0, id + " names a rule");
    assert.ok(k.title.length > 0, id + " has a title");
  }
});
