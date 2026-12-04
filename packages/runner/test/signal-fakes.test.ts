// No value passed as `signal` can throw out of the runner, reject a call or throw from a timer (#240). The tag check
// that refuses a non-signal is satisfied by a plain object that fakes the tag, and a real signal is a host object whose
// methods and `aborted` an embedder or a test double can make throw. Each shape is sent to every entry point of the
// pool and of the in-process runner; the call must resolve, and after the job's own deadline nothing may have been
// thrown from a timer or left as an unhandled rejection.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { CreateRunner, Outcome } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, verb, warm } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture, type WasmRunner } from "./wasm-contract.ts";

const DEADLINE = 40; // the job's own deadline, in ms: the one real wait of each cell is a little longer than this
const AFTER = DEADLINE + 150;
const BACKSTOP = 8_000;

type Env = { artifact: Uint8Array; artifactSha256: string };
type Wasm = {
  compile(c: Uint8Array, o: { recompile: boolean; signal?: AbortSignal }): Promise<Outcome<Env>>;
  invoke(
    a: Uint8Array,
    i: Uint8Array,
    o: {
      expectedSha256: string;
      fuel: number;
      memoryBytes: number;
      deadlineMs: number;
      signal?: AbortSignal;
    },
  ): Promise<Outcome<Uint8Array>>;
};
type Surface = (signal: AbortSignal) => Promise<Outcome<unknown>>;
type Driver = { surfaces: Record<string, Surface>; close(): Promise<void> };

const source = verb("return 'x'");

// The probe's artifact, compiled once on a separate runner: the pool under test has a compile limit as short as
// the jobs' deadline, which a cold compile would exceed.
let probed: Promise<Env> | undefined;
const probeEnv = () =>
  (probed ??= (async () => {
    const gen = ensureGen();
    const ns = (await import("../src/index.ts")) as unknown as { createRunner: CreateRunner };
    const r = ns.createRunner({
      wasm: { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) },
    }) as unknown as WasmRunner;
    try {
      const c = await (r.wasmVerbs as unknown as Wasm).compile(fixture("probe"), {
        recompile: false,
      });
      assert.ok(c.ok);
      return c.value;
    } finally {
      await r.close();
    }
  })());

async function wasmSurfaces(v: Wasm): Promise<Record<string, Surface>> {
  const env = await probeEnv();
  return {
    "wasm compile": (signal) => v.compile(fixture("probe"), { recompile: false, signal }),
    "wasm invoke": (signal) =>
      v.invoke(env.artifact, new Uint8Array([0, 1]), {
        expectedSha256: env.artifactSha256,
        fuel: 1_000_000_000,
        memoryBytes: 32 * 1024 * 1024,
        deadlineMs: DEADLINE,
        signal,
      }),
  };
}

type PoolLike = {
  validate(s: string, o?: { signal?: AbortSignal }): Promise<Outcome<void>>;
  invoke(
    s: string,
    i: Uint8Array,
    o: { deadlineMs: number; signal?: AbortSignal },
  ): Promise<Outcome<Uint8Array>>;
  wasmVerbs: Wasm;
  close(): Promise<void>;
};
const makePoolDriver = async (): Promise<Driver> => {
  // `__validateMs` is the pool's compile limit: the wasm compile's own deadline, short like the others.
  const p = (await makePool({
    size: 1,
    maxWorkers: 1,
    __validateMs: DEADLINE,
  })) as unknown as PoolLike;
  return {
    surfaces: {
      validate: (signal) => p.validate(source, { signal }),
      invoke: (signal) => p.invoke(source, bytes(""), { deadlineMs: DEADLINE, signal }),
      ...(await wasmSurfaces(p.wasmVerbs)),
    },
    close: () => p.close(),
  };
};

const makeProcessDriver = async (): Promise<Driver> => {
  const gen = ensureGen();
  const ns = (await import("../src/index.ts")) as unknown as { createRunner: CreateRunner };
  const r = ns.createRunner({
    wasm: { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) },
    asyncImports: false,
  }) as unknown as WasmRunner & {
    validate(s: string, o?: { signal?: AbortSignal }): Promise<Outcome<void>>;
    invoke(
      s: string,
      i: Uint8Array,
      o: { deadlineMs: number; signal?: AbortSignal },
    ): Promise<Outcome<Uint8Array>>;
    invokeSync(
      s: string,
      i: Uint8Array,
      o: { deadlineMs: number; signal?: AbortSignal },
    ): Outcome<Uint8Array>;
  };
  await warm(r as never); // invokeSync needs the modules loaded
  return {
    surfaces: {
      validate: (signal) => r.validate(source, { signal }),
      invoke: (signal) => r.invoke(source, bytes(""), { deadlineMs: DEADLINE, signal }),
      // An async wrapper, so a throw out of invokeSync is seen as the rejection it is.
      invokeSync: async (signal) =>
        r.invokeSync(source, bytes(""), { deadlineMs: DEADLINE, signal }),
      ...(await wasmSurfaces(r.wasmVerbs as unknown as Wasm)),
    },
    close: () => r.close(),
  };
};

const real = () => new AbortController().signal;
const throwing = (what: string) => () => {
  throw new Error(`${what} threw`);
};
const shapes: Record<string, { make: () => AbortSignal; refused: boolean }> = {
  // Passes a `Symbol.toStringTag` check, has no `addEventListener`: a non-signal, so the refusal a `{}` gets.
  "a plain object that fakes the AbortSignal tag": {
    make: () => ({ [Symbol.toStringTag]: "AbortSignal", aborted: false }) as unknown as AbortSignal,
    refused: true,
  },
  "a real signal whose addEventListener and removeEventListener throw": {
    make: () => {
      const s = real();
      for (const k of ["addEventListener", "removeEventListener"])
        Object.defineProperty(s, k, { value: throwing(k) });
      return s;
    },
    refused: false,
  },
  "a real signal whose aborted getter throws": {
    make: () => {
      const s = real();
      Object.defineProperty(s, "aborted", { get: throwing("aborted") });
      return s;
    },
    refused: false,
  },
};

// Everything thrown from a timer or left unhandled while the test runs.
function watch() {
  const seen: string[] = [];
  const on = (e: unknown) =>
    seen.push(
      String((e as Error)?.stack ?? e)
        .split("\n")
        .slice(0, 3)
        .join(" | "),
    );
  process.on("uncaughtException", on);
  process.on("unhandledRejection", on);
  return {
    seen,
    stop: () => {
      process.off("uncaughtException", on);
      process.off("unhandledRejection", on);
    },
  };
}

for (const [label, make] of [
  ["pool", makePoolDriver],
  ["in process", makeProcessDriver],
] as const) {
  let driver: Promise<Driver> | undefined;
  const get = () => (driver ??= make());
  after(async () => {
    if (driver) await (await driver).close();
  });
  // The set of entry points differs only by the in-process `invokeSync`; the names come from the driver.
  const names = [
    "validate",
    "invoke",
    ...(label === "pool" ? [] : ["invokeSync"]),
    "wasm compile",
    "wasm invoke",
  ];
  for (const name of names) {
    for (const [shape, { make: mk, refused }] of Object.entries(shapes)) {
      test(`${label} ${name}: ${shape} resolves, and nothing throws later from a timer`, async () => {
        const surface = (await get()).surfaces[name];
        assert.ok(surface, `no ${name} surface`);
        const w = watch();
        try {
          let out: Outcome<unknown>;
          try {
            const raced = await Promise.race([
              surface(mk()),
              new Promise<never>((_, no) =>
                setTimeout(() => no(new Error("never answered")), BACKSTOP),
              ),
            ]);
            out = raced;
          } catch (e) {
            assert.fail(`the call rejected instead of resolving an outcome: ${String(e)}`);
          }
          if (refused) {
            assert.ok(!out.ok, "the fake was accepted as a signal");
            assert.equal(out.error.code, "host-error");
          }
          await new Promise((r) => setTimeout(r, AFTER)); // past the job's own deadline
        } finally {
          w.stop();
        }
        assert.deepEqual(w.seen, [], "something threw from a timer or was left unhandled");
      });
    }
  }
}
