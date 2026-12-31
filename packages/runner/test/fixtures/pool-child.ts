// Runs one pool scenario in a child process and prints a JSON result. A regression (an unkilled loop, a
// worker that keeps the process alive) must fail the parent's timeout, not hang the test runner.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { bytes, ok, verb } from "../invoke-helpers.ts";

const scenario = process.argv[2];

// Scenarios that replace worker_threads.Worker. This must happen before src/node is imported, so the pool
// sees the patched class; syncBuiltinESMExports makes the ESM named export follow the CJS object.
const PATCHED = [
  "tooLarge",
  "startFail",
  "ctorThrow",
  "closeCold",
  "viewIn",
  "viewOut",
  "msgError",
  "badInput",
  "warmThrow",
  "startFailOnce",
  "ctorThrowDefault",
  "readyExit",
  "badCorrelation",
  "warmBad",
];
// Operator events, as the pool's onEvent hands them; only the fields the tests read.
const events: Record<string, unknown>[] = [];
const onEvent = (e: Record<string, unknown>) =>
  void events.push({
    kind: e.kind,
    slot: e.slot,
    correlationId: e.correlationId,
    classification: e.classification,
    security: e.security,
    dropped: e.dropped,
  });
const stats = { spawned: 0, posted: 0, inputBytes: -1, replyBytes: -1, emittedAt: 0 };
if (PATCHED.includes(scenario ?? "")) {
  const wt = createRequire(import.meta.url)(
    "node:worker_threads",
  ) as typeof import("node:worker_threads");
  const Real = wt.Worker;
  class Patched extends Real {
    constructor(
      file: ConstructorParameters<typeof Real>[0],
      o?: ConstructorParameters<typeof Real>[1],
    ) {
      stats.spawned++;
      if (
        scenario === "ctorThrow" ||
        scenario === "ctorThrowDefault" ||
        (scenario === "warmThrow" && stats.spawned > 1)
      )
        throw new Error("Worker constructor failed");
      // A worker whose boot code throws: it dies before it can serve a call.
      if (scenario === "startFail" || (scenario === "startFailOnce" && stats.spawned === 1))
        super("throw new Error('boot failed')", { eval: true });
      // A worker that is up (it says so) and exits at once: a lost executor, not a failed start. Whatever it
      // says first counts as started, so the shape of this message is not what the test pins.
      else if (scenario === "readyExit" && stats.spawned === 1)
        super(
          "require('node:worker_threads').parentPort.postMessage({ t: 'ready' }); process.exit(0)",
          {
            eval: true,
          },
        );
      else super(file, o);
    }
    override postMessage(...a: Parameters<InstanceType<typeof Real>["postMessage"]>) {
      stats.posted++;
      const m = a[0] as { kind?: string; input?: Uint8Array } | undefined;
      if (m?.input) stats.inputBytes = m.input.buffer.byteLength; // what the structured clone will copy
      if (scenario === "msgError" && m?.kind === "run") {
        // A reply the main thread cannot deserialize surfaces as 'messageerror' on the worker.
        setTimeout(() => {
          stats.emittedAt = performance.now();
          this.emit("messageerror", new Error("cannot deserialize"));
        }, 200);
      }
      super.postMessage(...a);
    }
  }
  (wt as { Worker: unknown }).Worker = Patched;
  // The bridge reply to the worker goes over a MessagePort, not Worker.postMessage.
  const proto = wt.MessagePort.prototype as { postMessage: (...a: unknown[]) => void };
  const origPost = proto.postMessage;
  proto.postMessage = function (this: unknown, ...a: unknown[]) {
    const r = a[0] as { k?: string; v?: Uint8Array } | undefined;
    if (r?.k === "ok" && r.v?.buffer) stats.replyBytes = r.v.buffer.byteLength;
    return origPost.apply(this, a);
  };
  syncBuiltinESMExports();
}
const { makePool } = await import("../pool-helpers.ts");
// An async onLog that rejects: an embedder's sink bug that must not take the process down.
// Patched scenarios build their own pools below.
const pool = PATCHED.includes(scenario ?? "")
  ? (undefined as never)
  : await makePool(
      scenario === "asyncOnLog"
        ? {
            onLog: async () => {
              throw new Error("sink rejected");
            },
          }
        : {},
    );
const quick = () => pool.invoke(verb("return 'up'"), bytes(""), { deadlineMs: 20_000 });
if (!PATCHED.includes(scenario ?? "")) {
  await quick(); // warm: a cold first call spends its deadline on the build
  await new Promise((r) => setTimeout(r, 1000));
}

if (scenario === "tooLarge") {
  // Each refusal on a fresh pool: nothing may be spawned or posted to a worker for an oversized payload.
  const big = new Uint8Array(12 * 1024 * 1024 + 1);
  const src = `${"a".repeat(256 * 1024 + 1)}`;
  const calls: [string, (p: typeof pool) => Promise<{ ok: boolean; error?: unknown }>][] = [
    ["input", (p) => p.invoke(verb("return 1"), big, { deadlineMs: 20_000 })],
    ["invokeSource", (p) => p.invoke(src, bytes(""), { deadlineMs: 20_000 })],
    ["validateSource", (p) => p.validate(src)],
  ];
  const out: Record<string, unknown> = {};
  for (const [name, call] of calls) {
    const p = await makePool();
    const before = { ...stats };
    const o = await call(p);
    const e = o.ok ? undefined : (o.error as { code: string; minted: boolean });
    out[name] = {
      code: e?.code ?? "ok",
      minted: e?.minted,
      spawned: stats.spawned - before.spawned,
      posted: stats.posted - before.posted,
    };
    await p.close();
  }
  console.log(JSON.stringify(out));
} else if (scenario === "closeCold") {
  // invoke then close() in the same tick on a cold pool: the module load finishes after close.
  const p = await makePool();
  let called = false;
  const inflight = p.invoke(verb("return compose('v', '')"), bytes(""), {
    deadlineMs: 20_000,
    imports: {
      compose: {
        invoke: () => {
          called = true;
          return bytes("x");
        },
      },
    },
  });
  const closing = p.close();
  const o = await inflight;
  await closing;
  await new Promise((r) => setTimeout(r, 500));
  console.log(JSON.stringify({ code: o.ok ? "ok" : o.error.code, called, spawned: stats.spawned }));
} else if (scenario === "detached") {
  // A detached input (its buffer transferred away): host-error, and the process must survive.
  const input = new Uint8Array(8);
  structuredClone(input.buffer, { transfer: [input.buffer] });
  const o = await pool.invoke(verb("return input"), input, { deadlineMs: 20_000 });
  await new Promise((res) => setTimeout(res, 100)); // let a stray rejection surface
  console.log(JSON.stringify({ code: o.ok ? "ok" : o.error.code }));
  await pool.close();
} else if (scenario === "viewIn") {
  // A 10-byte view of a 100 MiB Buffer: only the view's bytes may be cloned to the worker. A Buffer, because
  // Buffer.prototype.slice is a view, not a copy.
  const big = Buffer.alloc(100 * 1024 * 1024);
  const view = big.subarray(0, 10);
  view.set(bytes("abcdefghij"));
  const p = await makePool();
  const o = await p.invoke(verb("return input"), view, { deadlineMs: 20_000 });
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      value: o.ok ? new TextDecoder().decode(o.value) : undefined,
      inputBytes: stats.inputBytes,
    }),
  );
  await p.close();
} else if (scenario === "viewOut") {
  // compose.invoke returns a 10-byte view of a 100 MiB Buffer: the reply carries only those bytes.
  const big = Buffer.alloc(100 * 1024 * 1024);
  big.set(bytes("abcdefghij"));
  const p = await makePool();
  const o = await p.invoke(verb("return compose('v', '')"), bytes(""), {
    deadlineMs: 20_000,
    imports: { compose: { invoke: () => big.subarray(0, 10) } },
  });
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      value: o.ok ? new TextDecoder().decode(o.value) : undefined,
      replyBytes: stats.replyBytes,
    }),
  );
  await p.close();
} else if (scenario === "msgError") {
  const p = await makePool();
  const o = await p.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 8000 });
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      emitted: stats.emittedAt > 0,
      afterEmitMs: performance.now() - stats.emittedAt,
    }),
  );
  await p.close();
} else if (scenario === "badInput") {
  // Not a Uint8Array: host-error as createRunner gives, before any spawn or post.
  const out: Record<string, unknown> = {};
  const inputs: [string, unknown][] = [
    ["arrayBuffer13MiB", new ArrayBuffer(13 * 1024 * 1024)],
    ["plainArray", [1, 2, 3]],
  ];
  for (const [name, input] of inputs) {
    const p = await makePool();
    const before = { ...stats };
    const o = await p.invoke(verb("return 1"), input as Uint8Array, { deadlineMs: 20_000 });
    out[name] = {
      code: o.ok ? "ok" : o.error.code,
      spawned: stats.spawned - before.spawned,
      posted: stats.posted - before.posted,
    };
    await p.close();
  }
  console.log(JSON.stringify(out));
} else if (scenario === "warmThrow") {
  // The replacement spawned after a deadline kill throws: nothing escapes, later calls fail cleanly.
  const p = await makePool({ size: 1, maxWorkers: 1, onEvent });
  ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: 20_000 })); // worker 1, built
  // A hung import, not a loop: the runner's own interrupt tick ends a loop at the same deadline without a kill, so
  // only a worker blocked in the bridge is sure to be terminated and replaced.
  const loop = await p.invoke(verb("return compose('v', '')"), bytes(""), {
    deadlineMs: 500,
    imports: { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } },
  });
  await new Promise((r) => setTimeout(r, 500));
  const next = await p.invoke(verb("return 1"), bytes(""), { deadlineMs: 5000 });
  console.log(
    JSON.stringify({
      loop: loop.ok ? "ok" : loop.error.code,
      next: next.ok ? "ok" : next.error.code,
      spawned: stats.spawned,
      events,
    }),
  );
  await p.close();
} else if (scenario === "startFail") {
  // Workers that die at boot: the call fails once and nothing keeps respawning them afterwards.
  const p = await makePool({ size: 1, maxWorkers: 1, onEvent });
  const o = await p.invoke(verb("return 1"), bytes(""), {
    deadlineMs: 20_000,
    correlationId: "req-1",
  });
  const first = stats.spawned;
  await new Promise((r) => setTimeout(r, 2000));
  console.log(
    JSON.stringify({ code: o.ok ? "ok" : o.error.code, first, after: stats.spawned, events }),
  );
  await p.close();
} else if (scenario === "ctorThrow") {
  // new Worker throws synchronously (resource limits, bad options): a failed call, not a dead process.
  const p = await makePool({ size: 1, maxWorkers: 1, onEvent });
  const o = await p.invoke(verb("return 1"), bytes(""), {
    deadlineMs: 5000,
    correlationId: "req-1",
  });
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      minted: !o.ok && o.error.minted,
      spawned: stats.spawned,
      events,
    }),
  );
  await p.close();
} else if (scenario === "ctorThrowDefault") {
  // No onEvent: the default sink prints through console.warn.
  const lines: string[] = [];
  console.warn = (...a: unknown[]) => void lines.push(a.join(" "));
  const p = await makePool({ size: 1, maxWorkers: 1 });
  const o = await p.invoke(verb("return 1"), bytes(""), { deadlineMs: 5000 });
  console.log(JSON.stringify({ code: o.ok ? "ok" : o.error.code, lines }));
  await p.close();
} else if (scenario === "startFailOnce") {
  // The first worker dies at boot, later ones are real: unavailable, unavailable at once inside the backoff's
  // first second, no respawn while idle, then a call is served after the period (a real second is waited).
  const p = await makePool({ size: 1, maxWorkers: 1, onEvent });
  const call = (o: object = {}) =>
    p.invoke(verb("return 'up'"), bytes(""), { deadlineMs: 20_000, ...o });
  const code = (o: { ok: boolean; error?: { code: string } }) => (o.ok ? "ok" : o.error?.code);
  const first = await call({ correlationId: "req-1" });
  const t0 = performance.now();
  const second = await call();
  const secondMs = performance.now() - t0;
  const spawnedAfterSecond = stats.spawned;
  await new Promise((r) => setTimeout(r, 1500));
  const spawnedIdle = stats.spawned;
  const third = await call();
  console.log(
    JSON.stringify({
      first: code(first),
      second: code(second),
      secondMs,
      spawnedAfterSecond,
      spawnedIdle,
      third: code(third),
      events,
    }),
  );
  await p.close();
} else if (scenario === "readyExit") {
  const p = await makePool({ size: 1, maxWorkers: 1, onEvent });
  const call = (o: object = {}) =>
    p.invoke(verb("return 'up'"), bytes(""), { deadlineMs: 20_000, ...o });
  const code = (o: { ok: boolean; error?: { code: string } }) => (o.ok ? "ok" : o.error?.code);
  const first = await call({ correlationId: "req-1" });
  const next = await call();
  console.log(JSON.stringify({ first: code(first), next: code(next), events }));
  await p.close();
} else if (scenario === "warmBad") {
  // The real worker.ts, with a source whose compile succeeds on the main thread and whose instantiation throws in
  // the worker's warm-up: one core module is replaced by an empty valid module that exports nothing.
  const { ensureGen } = await import("../helpers.ts");
  const { compileModules } = await import("../../src/load.ts");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const gen = ensureGen();
  const real = await compileModules({
    bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))),
  });
  const empty = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  // core2 is the one whose empty replacement throws at instantiation; the others trap later or fail the hash.
  const victim = "js_runner.core2.wasm";
  if (!(victim in real)) throw new Error("the runner has no core2 module");
  const modules = { ...real, [victim]: empty };
  const p = await makePool({ size: 1, maxWorkers: 1, onEvent, wasm: { modules } });
  try {
    const o = await p.invoke(verb("return 1"), bytes(""), {
      deadlineMs: 20_000,
      correlationId: "req-1",
    });
    console.log(
      JSON.stringify({
        code: o.ok ? "ok" : o.error.code,
        message: o.ok ? "" : o.error.message,
        spawned: stats.spawned,
        events,
      }),
    );
  } finally {
    await p.close();
  }
} else if (scenario === "badCorrelation") {
  // A correlation id outside /^[\x21-\x7e]{1,128}$/ is host-error on each of the four calls, before a worker exists.
  type R = Promise<{ ok: boolean; error?: { code: string } }>;
  const p = (await makePool({ size: 1, maxWorkers: 1 })) as never as {
    validate(s: string, o: object): R;
    invoke(s: string, i: Uint8Array, o: object): R;
    wasmVerbs: {
      compile(c: Uint8Array, o: object): R;
      invoke(a: Uint8Array, i: Uint8Array, o: object): R;
    };
    close(): Promise<void>;
  };
  const bad: unknown[] = ["", "has space", "caf\xe9", "x".repeat(129), "line\nbreak", 12345];
  const out: Record<string, string[]> = { validate: [], invoke: [], compile: [], wasmInvoke: [] };
  const code = (o: { ok: boolean; error?: { code: string } }) =>
    o.ok ? "ok" : (o.error?.code ?? "");
  const wasm = { expectedSha256: "0".repeat(64), fuel: 1_000_000, memoryBytes: 32 * 1024 * 1024 };
  for (const correlationId of bad) {
    out.validate?.push(code(await p.validate(verb("return 1"), { correlationId })));
    out.invoke?.push(
      code(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: 20_000, correlationId })),
    );
    out.compile?.push(
      code(await p.wasmVerbs.compile(new Uint8Array(8), { recompile: false, correlationId })),
    );
    out.wasmInvoke?.push(
      code(
        await p.wasmVerbs.invoke(new Uint8Array(8), bytes(""), {
          deadlineMs: 20_000,
          ...wasm,
          correlationId,
        }),
      ),
    );
  }
  const spawned = stats.spawned;
  // Control: a 128-character id of printable ASCII is accepted.
  const good = await p.invoke(verb("return 1"), bytes(""), {
    deadlineMs: 20_000,
    correlationId: "x".repeat(128),
  });
  console.log(JSON.stringify({ out, spawned, good: code(good) }));
  await p.close();
} else if (scenario === "loop") {
  const gaps: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
  }, 10);
  const t0 = performance.now();
  const o = await pool.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 1_000 });
  const ms = performance.now() - t0;
  clearInterval(timer);
  const next = await quick();
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      minted: !o.ok && o.error.minted,
      ms,
      ticks: gaps.length,
      maxGap: Math.max(0, ...gaps),
      nextOk: next.ok,
    }),
  );
  await pool.close();
} else if (scenario === "close") {
  // An in-flight loop, then close(): the loop must still end at its deadline and the process must exit by itself.
  const inflight = pool.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 300 });
  await new Promise((r) => setTimeout(r, 50));
  const closing = pool.close();
  const after = await pool.invoke(verb("return 1"), bytes(""), { deadlineMs: 5000 });
  const [o] = await Promise.all([inflight, closing]);
  console.log(
    JSON.stringify({
      inflight: o.ok ? "ok" : o.error.code,
      after: after.ok ? "ok" : after.error.code,
    }),
  );
  // No process.exit: live workers or handles would keep the event loop, and the parent's timeout fails.
} else if (scenario === "asyncOnLog") {
  const o = await pool.invoke(verb("console.log('hi'); return 'x'"), bytes(""), {
    deadlineMs: 20_000,
  });
  await new Promise((r) => setTimeout(r, 300)); // a rejection surfaces on a later tick
  console.log(JSON.stringify({ code: o.ok ? "ok" : o.error.code }));
  await pool.close();
} else if (scenario === "getter" || scenario === "proxy" || scenario === "proxyTarget") {
  // Embedder objects that would throw when read, never a crash of this process. Imports are read by property
  // descriptor, so a getter never runs and a Proxy throws from its getOwnPropertyDescriptor trap.
  let getterRan = false;
  const boom = () => {
    throw new Error("embedder bug");
  };
  const trap = () => new Proxy({}, { getOwnPropertyDescriptor: boom });
  const imports =
    scenario === "getter"
      ? {
          get object(): Record<string, unknown> {
            getterRan = true;
            return boom();
          },
        }
      : scenario === "proxy"
        ? (trap() as never)
        : { object: trap() };
  const o = await pool.invoke(verb("obj.get('k'); return 'x'"), bytes(""), {
    deadlineMs: 20_000,
    imports,
  });
  const next = await quick();
  console.log(
    JSON.stringify({
      code: o.ok ? "ok" : o.error.code,
      minted: !o.ok && o.error.minted,
      nextOk: next.ok,
      getterRan,
    }),
  );
  await pool.close();
} else {
  throw new Error(`unknown scenario ${scenario}`);
}
