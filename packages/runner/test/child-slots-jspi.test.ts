// #599: a child slot needs JSPI to await a host import, so createPool refuses to build child slots on an engine without it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPool } from "../src/node/index.ts";
import { jspiAvailable } from "../src/suspend.ts";
import { ensureGen } from "./helpers.ts";

const wasm = () => {
  const gen = ensureGen();
  return { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
};

// Runs fn with the engine's JSPI hidden, whether or not it has it, and restores it after.
async function withoutJspi<T>(fn: () => T | Promise<T>): Promise<T> {
  const w = WebAssembly as unknown as Record<string, unknown>;
  const names = ["Suspending", "promising"];
  const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(w, n)] as const);
  for (const n of names) Reflect.deleteProperty(w, n);
  try {
    assert.equal(jspiAvailable(), false, "JSPI is hidden");
    return await fn();
  } finally {
    for (const [n, d] of saved) if (d) Object.defineProperty(w, n, d);
  }
}

test("jspiAvailable() is true on Node 24 and later", {
  skip: Number(process.versions.node.split(".")[0]) < 24 && "JSPI ships in Node 24 (#599)",
}, () => {
  assert.equal(jspiAvailable(), true);
});

test("createPool refuses child slots when the engine has no JSPI, and names JSPI", async () => {
  await withoutJspi(() => {
    assert.throws(
      () => createPool({ size: 1, maxWorkers: 2, wasm: wasm(), __childSlots: true } as never),
      /child slots need JSPI/,
    );
  });
});

// The thread pool does not check JSPI; on Node 24 only the main thread's globals are hidden here.
test("the thread pool does not check JSPI and still answers", async () => {
  await withoutJspi(async () => {
    const pool = createPool({ size: 1, maxWorkers: 2, wasm: wasm() } as never);
    try {
      const o = await pool.invoke(
        "function invoke(input) { return 'ok' }",
        new TextEncoder().encode(""),
        { deadlineMs: 30_000 },
      );
      assert.ok(o.ok, JSON.stringify(o));
    } finally {
      await pool.close();
    }
  });
});

// A child whose engine lacks JSPI must fail its start (the host's check passes here because only the host is faked), so the
// caller sees unavailable and a start-failed event, never a verb run on a child that cannot await imports.
test("a child slot on an engine without JSPI fails its start and the verb is unavailable", {
  skip:
    (jspiAvailable() || process.platform !== "linux") &&
    "needs an engine without JSPI (Node 22); child slots are tested on Linux only (#599)",
  timeout: 60_000,
}, async () => {
  const w = WebAssembly as unknown as Record<string, unknown>;
  const names = ["Suspending", "promising"];
  const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(w, n)] as const);
  // Host-only fakes pass createPool's check, as a V8 flag on the host alone would; the child process never sees them.
  for (const n of names) w[n] = function fake() {};
  const events: Array<{ kind: string; classification?: string }> = [];
  try {
    assert.equal(jspiAvailable(), true, "the host fake is in place");
    const pool = createPool({
      size: 1,
      maxWorkers: 1,
      __childSlots: true,
      onEvent: (e: { kind: string; classification?: string }) => events.push(e),
    } as never);
    try {
      const o = await pool.invoke(
        "function invoke(input) { return 'ok' }",
        new TextEncoder().encode(""),
        { deadlineMs: 30_000 },
      );
      assert.equal(o.ok, false, "the verb must not run: " + JSON.stringify(o));
      assert.equal((o as { error: { code: string } }).error.code, "unavailable");
      assert.ok(
        events.some((e) => e.kind === "start-failed" && e.classification === "exited-before-ready"),
        "a start-failed exited-before-ready event fires: " + JSON.stringify(events),
      );
    } finally {
      await pool.close();
    }
  } finally {
    for (const [n, d] of saved) {
      if (d) Object.defineProperty(w, n, d);
      else Reflect.deleteProperty(w, n);
    }
  }
});
