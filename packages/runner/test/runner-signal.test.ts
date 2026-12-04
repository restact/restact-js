// The in-process runner and the signal (#240): it cannot preempt, but it checks the
// signal where it checks the deadline, so an aborted call is `timeout`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { CreateRunner, LogEntry, Outcome } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, fail, makeRunner, ok, text, verb, warm } from "./invoke-helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

// Counts the wasm instances built while `f` runs. A call refused up front builds none; one that starts the verb
// takes the spare (and builds its replacement) or instantiates a fresh one.
async function built<T>(f: () => T | Promise<T>): Promise<{ n: number; out: T }> {
  const w = WebAssembly as unknown as {
    instantiate: (...a: unknown[]) => unknown;
    Instance: typeof WebAssembly.Instance;
  };
  const { instantiate, Instance } = w;
  let n = 0;
  w.instantiate = (...a: unknown[]) => {
    n++;
    return instantiate.apply(WebAssembly, a);
  };
  w.Instance = class extends Instance {
    constructor(...a: ConstructorParameters<typeof WebAssembly.Instance>) {
      n++;
      super(...a);
    }
  };
  try {
    const out = await f();
    // A replacement spare builds in the background; the component is warm, so it reaches `instantiate` within these
    // turns (the positive control below shows the count sees it).
    for (let i = 0; i < 500; i++) await new Promise<void>((f) => setImmediate(f));
    return { n, out };
  } finally {
    w.instantiate = instantiate;
    w.Instance = Instance;
  }
}

type Sig = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: Record<string, Record<string, unknown>>;
};
type SigRunner = { invoke(s: string, i: Uint8Array, o: Sig): Promise<Outcome<Uint8Array>> };
const runner = async () => (await makeRunner()) as unknown as SigRunner;

test("runner signal: an aborted signal is timeout and the verb does not run", async () => {
  const r = (await makeRunner()) as unknown as SigRunner;
  await warm(r as never);
  let ran = false;
  const logs: LogEntry[] = [];
  const { n, out } = await built(() =>
    r.invoke(verb("log('started'); return String(obj.get('k').val)"), bytes(""), {
      deadlineMs: 20_000,
      signal: AbortSignal.abort(),
      onLog: (l: LogEntry) => logs.push(l),
      imports: {
        object: {
          get: () => {
            ran = true;
            return { tag: "text", val: "x" };
          },
        },
      },
    } as Sig),
  );
  assert.equal(fail(out).code, "timeout");
  assert.equal(ran, false);
  assert.deepEqual(logs, []);
  // Refused before the verb's instance: the spare was not taken, so no replacement was built.
  assert.equal(n, 0, "the verb's instance was never used");
  // Positive control: the same helper sees the instance an unaborted call takes, so the bound is long enough.
  const live = await built(() =>
    r.invoke(verb("return 'x'"), bytes(""), {
      deadlineMs: 20_000,
      signal: new AbortController().signal,
    } as Sig),
  );
  assert.equal(text(ok(live.out as never)), "x");
  assert.ok(live.n >= 1, "an unaborted call is counted");
});

test("runner signal: a signal aborted during an import ends the call timeout when the import returns", async () => {
  const r = await runner();
  const ctl = new AbortController();
  const e = fail(
    await r.invoke(verb("obj.get('k'); return 'after'"), bytes(""), {
      deadlineMs: 20_000,
      signal: ctl.signal,
      imports: {
        object: {
          get: () => {
            ctl.abort();
            return { tag: "text", val: "x" };
          },
        },
      },
    }),
  );
  assert.equal(e.code, "timeout");
});

test("runner signal: a live signal changes nothing", async () => {
  const r = await runner();
  const o = await r.invoke(verb("return 'fine'"), bytes(""), {
    deadlineMs: 20_000,
    signal: new AbortController().signal,
  });
  assert.equal(text(ok(o)), "fine");
});

test("runner signal: a signal that is not an AbortSignal is a host-error", async () => {
  const r = await runner();
  const e = fail(
    await r.invoke(verb("return 1"), bytes(""), {
      deadlineMs: 20_000,
      signal: {} as unknown as AbortSignal,
    }),
  );
  assert.equal(e.code, "host-error");
});

test("runner signal: a pre-aborted invokeSync is timeout and the verb does not start", async () => {
  const r = await makeRunner({ asyncImports: false });
  await warm(r);
  const logs: LogEntry[] = [];
  const { n, out } = await built(() =>
    r.invokeSync(verb("log('started'); return 'x'"), bytes(""), {
      deadlineMs: 20_000,
      signal: AbortSignal.abort(),
      onLog: (l) => logs.push(l),
    } as Parameters<typeof r.invokeSync>[2]),
  );
  assert.equal(fail(out).code, "timeout");
  assert.deepEqual(logs, []);
  assert.equal(n, 0, "no instance was built for a call that was already aborted");
  const bad = fail(
    r.invokeSync(verb("return 1"), bytes(""), {
      deadlineMs: 20_000,
      signal: {} as unknown as AbortSignal,
    } as Parameters<typeof r.invokeSync>[2]),
  );
  assert.equal(bad.code, "host-error");
});

test("runner signal: validate honours the signal, and refuses one that is not an AbortSignal", async () => {
  const r = (await makeRunner()) as unknown as {
    validate(s: string, o?: { signal?: AbortSignal }): Promise<Outcome<void>>;
  };
  const src = "function invoke(i) { return i }";
  assert.equal(fail(await r.validate(src, { signal: AbortSignal.abort() })).code, "timeout");
  assert.equal(
    fail(await r.validate(src, { signal: {} as unknown as AbortSignal })).code,
    "host-error",
  );
  assert.ok((await r.validate(src, { signal: new AbortController().signal })).ok);
});

// The wasm member of the in-process runner. `gate` holds every compiler module's fetch until released.
async function wasmRunner(gate?: Promise<void>) {
  const ns = (await import("../src/index.ts")) as unknown as { createRunner: CreateRunner };
  const dir = ensureGen();
  let fetched = 0;
  const r = ns.createRunner({
    wasm: {
      bytes: async (n: string) => {
        if (n.startsWith("wasm_compiler/")) {
          fetched++;
          await gate;
        }
        return new Uint8Array(readFileSync(join(dir, n)));
      },
    },
  }) as unknown as WasmRunner;
  return { v: wasmVerbsOf(r) as unknown as SigWasm, fetched: () => fetched };
}
type SigWasm = {
  compile(
    c: Uint8Array,
    o: { recompile: boolean; signal?: AbortSignal },
  ): Promise<Outcome<{ artifact: Uint8Array; artifactSha256: string }>>;
  invoke(
    a: Uint8Array,
    i: Uint8Array,
    o: Sig & { expectedSha256: string; fuel: number; memoryBytes: number },
  ): Promise<Outcome<Uint8Array>>;
};

test("runner signal: a wasm compile with an aborted signal is timeout, not a compile", async () => {
  const { v } = await wasmRunner();
  const o = await v.compile(fixture("probe"), { recompile: false, signal: AbortSignal.abort() });
  assert.equal(fail(o).code, "timeout");
  const bad = await v.compile(fixture("probe"), {
    recompile: false,
    signal: {} as unknown as AbortSignal,
  });
  assert.equal(fail(bad).code, "host-error");
  const live = await v.compile(fixture("probe"), {
    recompile: false,
    signal: new AbortController().signal,
  });
  assert.ok(live.ok, "a live signal changes nothing");
});

test("runner signal: a wasm compile whose signal aborts while the compiler loads is timeout", async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const { v, fetched } = await wasmRunner(gate);
  const ctl = new AbortController();
  const p = v.compile(fixture("probe"), { recompile: false, signal: ctl.signal });
  for (let i = 0; i < 1000 && fetched() === 0; i++) await new Promise((r) => setImmediate(r));
  assert.ok(fetched() > 0, "the compile reached the compiler's load");
  ctl.abort(new DOMException("deadline", "TimeoutError"));
  open();
  assert.equal(fail(await p).code, "timeout");
});

test("runner signal: a wasm invoke with an aborted signal is timeout and reaches no import", async () => {
  const { v } = await wasmRunner();
  const c = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(c.ok);
  const env = c.value;
  let reached = 0;
  const call = {
    expectedSha256: env.artifactSha256,
    fuel: 1_000_000_000,
    memoryBytes: 32 * 1024 * 1024,
    deadlineMs: 20_000,
  };
  const o = await v.invoke(env.artifact, new Uint8Array([5]), {
    ...call,
    signal: AbortSignal.abort(),
    imports: {
      compose: {
        invoke: () => {
          reached++;
          return bytes("x");
        },
      },
    },
  });
  assert.equal(fail(o).code, "timeout");
  assert.equal(reached, 0);
});
