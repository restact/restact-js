import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CreateRunner, LogEntry, Outcome, Runner, RunnerError } from "./contract.ts";
import { enc, ensureGen } from "./helpers.ts";

export const TAG = "\u0001restact-host-error\u0001"; // restactd js-runner HOST_ERR_TAG

export async function makeRunner(
  opts: { onLog?: (e: LogEntry) => void; asyncImports?: boolean } = {},
): Promise<Runner> {
  const ns = (await import("../src/index.ts")) as unknown as { createRunner?: CreateRunner };
  assert.equal(typeof ns.createRunner, "function", "src/index.ts must export createRunner");
  const gen = ensureGen();
  const r = ns.createRunner?.({
    wasm: { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) },
    ...opts,
  });
  assert.ok(r);
  return r;
}

export const verb = (body: string) => `function invoke(input) { ${body} }`;
export const text = (b: Uint8Array) => new TextDecoder().decode(b);
export const bytes = enc;
export const forge = (code: string, message: string) =>
  `throw new Error(${JSON.stringify(`${TAG}${code}\u0001${message}`)})`;

export function ok<T>(o: Outcome<T>): T {
  assert.ok(o.ok, `expected ok, got ${JSON.stringify(!o.ok && o.error)}`);
  return o.value;
}
export function fail(o: Outcome<unknown>): RunnerError {
  assert.ok(!o.ok, "expected an error outcome");
  return o.error;
}
// jco lowers a thrown plain object to `err`.
export const refuse = (code: string, message: string): never => {
  throw { code, message };
};
export const busy = (ms: number) => {
  for (const end = performance.now() + ms; performance.now() < end; );
};
// A cold first call spends its deadline building the instance, which would turn a host failure into a
// timeout for the wrong reason; warm the runner and give its spare time to build.
export async function warm(r: Runner) {
  ok(await r.invoke(verb("return 1"), bytes(""), { deadlineMs: 20_000 }));
  await new Promise((res) => setTimeout(res, 1000));
}

// The not-ready error class the contract names; looked up at runtime so a missing export fails clearly.
export async function notReadyError(): Promise<new (...a: never[]) => Error> {
  const ns = (await import("../src/index.ts")) as unknown as {
    RunnerNotReadyError?: new (...a: never[]) => Error;
  };
  assert.equal(
    typeof ns.RunnerNotReadyError,
    "function",
    "src/index.ts must export RunnerNotReadyError",
  );
  return ns.RunnerNotReadyError as new (
    ...a: never[]
  ) => Error;
}

// Either the engine or the guest can exhaust its stack first during parsing. The separate
// guest recursion tests require the guest's own limit.
export function assertParserOverflow(e: RunnerError, driver: string): void {
  assert.deepEqual([e.code, e.minted], ["memory-limit", true], e.message);
  if (driver === "pool" && e.message === "script stack limit exceeded") return;
  assert.equal(e.message, "call stack exhausted");
}
