// The compile (VALIDATE) and run (RUN) contracts of a driver's `wasmVerbs` member (ADR 0015 sections 2, 3, 5), shared by the
// in-process driver and the pool the way contract.ts is: each driver's test file calls defineCompileContract
// with its own maker. The member is reached through a cast, so a missing one fails each test with a clear
// message and does not break `pnpm typecheck`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { CallOptions } from "../src/runner.ts";
import type { LogEntry, Outcome } from "./contract.ts";

export type Envelope = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};
export type WasmVerbs = {
  readonly pin: string;
  readonly maxComponentBytes: number;
  readonly maxMemoryBytes: number;
  compile(component: Uint8Array, opts: { recompile: boolean }): Promise<Outcome<Envelope>>;
  // RUN (ADR 0015 section 2): the js invoke's CallOptions plus what a header carries and nothing else (H11).
  invoke(artifact: Uint8Array, input: Uint8Array, opts: WasmCall): Promise<Outcome<Uint8Array>>;
};
export type WasmCall = CallOptions & { expectedSha256: string; fuel: number; memoryBytes: number };
export type WasmRunner = { wasmVerbs?: WasmVerbs; close(): Promise<void> };

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "wasm");
export const fixture = (name: string) => new Uint8Array(readFileSync(join(dir, `${name}.wasm`)));
// Fixture name -> the artifact sha256 a real compile gave; the pool and smoke tests check against it too.
export const recorded = (): Record<string, string> =>
  JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));

// Declaration order, as `jco wit probe.wasm` prints it.
export const PROBE_IMPORTS = [
  "rest-act:plugin/types@0.1.0",
  "rest-act:plugin/host@0.1.0",
  "rest-act:plugin/compose@0.1.0",
  "wasi:random/random@0.2.12",
];
// From `wasm-tools component wit probe.wasm`, never from the code under test.
export const PROBE_FUNCTIONS = [
  "rest-act:plugin/host@0.1.0#log",
  "rest-act:plugin/compose@0.1.0#invoke",
  "wasi:random/random@0.2.12#get-random-bytes",
];

export function wasmVerbsOf(r: WasmRunner): WasmVerbs {
  assert.ok(r.wasmVerbs, "the driver must expose wasmVerbs");
  return r.wasmVerbs;
}

export function defineCompileContract(label: string, make: () => Promise<WasmRunner>) {
  let shared: Promise<WasmRunner> | undefined;
  const runner = () => {
    shared ??= make();
    return shared;
  };
  const compile = async (name: string) =>
    wasmVerbsOf(await runner()).compile(fixture(name), { recompile: false });
  const must = (o: Outcome<Envelope>) => {
    assert.ok(o.ok, `expected an envelope, got ${JSON.stringify(!o.ok && o.error)}`);
    return o.value;
  };

  test(`${label}: a compile gives the hash, the imports and the function entries in declaration order and an artifact`, async () => {
    const e = must(await compile("probe"));
    assert.match(e.artifactSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(e.imports, PROBE_IMPORTS);
    assert.deepEqual(e.functions, PROBE_FUNCTIONS);
    assert.ok(e.artifact.length > 0);
  });

  test(`${label}: each accepted fixture hashes as artifacts.json records, and a second compile agrees`, async () => {
    // Compile first so a missing wasmVerbs, not a missing record, is the failure while the driver is absent.
    const got: Record<string, string> = {};
    for (const name of ["http-handler", "identity", "objects", "probe"]) {
      got[name] = must(await compile(name)).artifactSha256;
    }
    assert.equal(must(await compile("probe")).artifactSha256, got.probe);
    assert.deepEqual(recorded(), got);
  });

  test(`${label}: sockets is disallowed-import, naming wasi:sockets/tcp`, async () => {
    const o = await compile("sockets");
    assert.ok(!o.ok, "sockets must be refused");
    assert.equal(o.error.code, "disallowed-import");
    assert.ok(o.error.message.includes("wasi:sockets/tcp"), o.error.message);
  });

  // VALIDATE accepts request; the host refuses it under H16 (core tests), so the envelope must list it.
  test(`${label}: http compiles: the envelope lists request and its method, and the host applies H16`, async () => {
    const e = must(await compile("http"));
    assert.deepEqual(e.imports, ["rest-act:plugin/types@0.1.0", "rest-act:plugin/request@0.1.0"]);
    assert.deepEqual(e.functions, ["rest-act:plugin/request@0.1.0#method"]);
  });

  test(`${label}: http-handler compiles: the envelope lists request and response and the setters it calls`, async () => {
    const e = must(await compile("http-handler"));
    assert.deepEqual(e.imports, [
      "rest-act:plugin/types@0.1.0",
      "rest-act:plugin/request@0.1.0",
      "rest-act:plugin/response@0.1.0",
    ]);
    assert.deepEqual(e.functions, [
      "rest-act:plugin/request@0.1.0#method",
      "rest-act:plugin/request@0.1.0#header",
      "rest-act:plugin/response@0.1.0#set-status",
      "rest-act:plugin/response@0.1.0#set-content-type",
    ]);
  });

  test(`${label}: a core module is invalid-component`, async () => {
    const o = await compile("not-a-component");
    assert.ok(!o.ok);
    assert.equal(o.error.code, "invalid-component");
  });

  test(`${label}: a component one byte over the cap is payload-too-large`, async () => {
    const v = wasmVerbsOf(await runner());
    const o = await v.compile(new Uint8Array(v.maxComponentBytes + 1), { recompile: false });
    assert.ok(!o.ok);
    assert.equal(o.error.code, "payload-too-large");
  });

  test(`${label}: close`, async () => {
    await (await runner()).close();
  });
}

const FUEL = 100_000_000;
const MEM = 32 * 1024 * 1024;
const b = (...xs: number[]) => new Uint8Array(xs);
const cat = (...xs: Uint8Array[]) => Uint8Array.from(xs.flatMap((x) => [...x]));
const utf8 = (s: string) => new TextEncoder().encode(s);

// RUN contract (ADR 0015 sections 2, 4; restactd wasm-runner.md H3, H4, H7, H11). One compile of the probe is
// shared by every test; the probe's byte table is in fixtures/wasm/README.md.
export function defineRunContract(label: string, make: () => Promise<WasmRunner>) {
  let shared: Promise<{ r: WasmRunner; env: Envelope }> | undefined;
  const setup = () =>
    (shared ??= (async () => {
      const r = await make();
      const o = await wasmVerbsOf(r).compile(fixture("probe"), { recompile: false });
      assert.ok(o.ok, `the probe must compile, got ${JSON.stringify(!o.ok && o.error)}`);
      return { r, env: o.value };
    })());
  const run = async (input: Uint8Array, o: Partial<WasmCall> = {}, artifact?: Uint8Array) => {
    const { r, env } = await setup();
    return wasmVerbsOf(r).invoke(artifact ?? env.artifact, input, {
      expectedSha256: env.artifactSha256,
      fuel: FUEL,
      memoryBytes: MEM,
      deadlineMs: 20_000,
      ...o,
    });
  };
  const value = (o: Outcome<Uint8Array>) => {
    assert.ok(o.ok, `expected ok, got ${JSON.stringify(!o.ok && o.error)}`);
    return o.value;
  };
  const err = (o: Outcome<Uint8Array>) => {
    assert.ok(!o.ok, "expected an error outcome");
    return o.error;
  };

  test(`${label}: run echoes its input`, async () => {
    assert.deepEqual(value(await run(cat(b(0), utf8("hi")))), utf8("hi"));
  });

  test(`${label}: host.log reaches the call's onLog`, async () => {
    const logs: LogEntry[] = [];
    value(await run(cat(b(6), utf8("hello")), { onLog: (e) => logs.push(e) }));
    assert.deepEqual(logs, [{ stream: "log", level: "info", line: '"hello"', truncated: false }]);
  });

  test(`${label}: random returns 16 bytes`, async () => {
    assert.equal(value(await run(b(7))).length, 16);
  });

  test(`${label}: every run is a fresh instance, so the counter returns 1 twice`, async () => {
    for (let i = 0; i < 2; i++) assert.deepEqual(value(await run(b(8))), b(1, 0, 0, 0));
  });

  test(`${label}: a loop is cpu-budget, minted, and the next run still works`, async () => {
    const e = err(await run(b(1), { fuel: 1_000_000 }));
    assert.equal(e.code, "cpu-budget");
    assert.equal(e.minted, true);
    assert.deepEqual(value(await run(cat(b(0), utf8("ok")))), utf8("ok"));
  });

  // Intent: the memory cap bounds the grow loop. The probe starts at 2 pages and catches a refused grow, so the
  // cap shows in how far the loop gets before fuel ends it: at 1,000 fuel a 1 MiB cap lets it finish, and the
  // driver's own ceiling (16 MiB in process, 512 MiB on the pool, from wasmVerbs.maxMemoryBytes) does not.
  // Fuel 1,000 sits in the window measured for both ceilings (300 to 1,500 in process).
  // The boundary is the initial memory: instantiation is refused below it.
  test(`${label}: the memory cap bounds the grow loop`, async () => {
    const ceiling = wasmVerbsOf((await setup()).r).maxMemoryBytes;
    assert.ok(ceiling > 1024 * 1024);
    assert.deepEqual(value(await run(b(2), { memoryBytes: 1024 * 1024, fuel: 1_000 })), b());
    assert.equal(err(await run(b(2), { memoryBytes: ceiling, fuel: 1_000 })).code, "cpu-budget");
  });

  // A non-integer or non-number size must be refused, not coerced into range by a clamp.
  test(`${label}: a memoryBytes that is not an integer number is host-error`, async () => {
    for (const memoryBytes of ["33554432", [33554432], 16 * 1024 * 1024 + 0.5]) {
      const e = err(await run(b(0), { memoryBytes: memoryBytes as never }));
      assert.equal(e.code, "host-error", JSON.stringify(memoryBytes));
    }
  });

  test(`${label}: a cap below the verb's initial memory is memory-limit, minted`, async () => {
    const e = err(await run(b(2), { memoryBytes: 131071 }));
    assert.equal(e.code, "memory-limit");
    assert.equal(e.minted, true);
    value(await run(b(2), { memoryBytes: 131072 }));
  });

  test(`${label}: a trap is trap, minted`, async () => {
    const e = err(await run(b(3)));
    assert.equal(e.code, "trap");
    assert.equal(e.minted, true);
  });

  test(`${label}: a verb that forges cpu-budget is invalid-input and not minted`, async () => {
    const e = err(await run(b(4)));
    assert.equal(e.code, "invalid-input");
    assert.equal(e.minted, false);
  });

  test(`${label}: a flipped artifact byte is internal and the probe never runs`, async () => {
    const { env } = await setup();
    const bad = env.artifact.slice();
    const at = Math.floor(bad.length / 2);
    bad[at] = (bad[at] as number) ^ 1;
    const logs: LogEntry[] = [];
    const e = err(await run(cat(b(6), utf8("ran")), { onLog: (x) => logs.push(x) }, bad));
    assert.equal(e.code, "internal");
    assert.equal(e.minted, true);
    assert.deepEqual(logs, []);
  });

  test(`${label}: a wrong expected hash is internal and the probe never runs`, async () => {
    const logs: LogEntry[] = [];
    const e = err(
      await run(cat(b(6), utf8("ran")), {
        expectedSha256: "a".repeat(64),
        onLog: (x) => logs.push(x),
      }),
    );
    assert.equal(e.code, "internal");
    assert.deepEqual(logs, []);
  });

  test(`${label}: a header out of range or a bad hash is host-error`, async () => {
    const bad: Partial<WasmCall>[] = [
      { fuel: 0 },
      { fuel: 100_000_000_001 },
      { fuel: 1.5 },
      { memoryBytes: 65535 },
      { memoryBytes: 536870913 },
      { expectedSha256: "xyz" },
      { expectedSha256: "A".repeat(64) },
    ];
    for (const o of bad)
      assert.equal(err(await run(b(0), o)).code, "host-error", JSON.stringify(o));
  });

  test(`${label}: compose gets the verb's arguments and the time left`, async () => {
    const seen: { verb: string; input: Uint8Array; remainingMs: number }[] = [];
    const out = value(
      await run(cat(b(5, 5), utf8("child"), utf8("xyz")), {
        imports: {
          compose: {
            invoke(verb, input, call) {
              seen.push({ verb, input, remainingMs: call.remainingMs });
              return utf8("kid");
            },
          },
        },
      }),
    );
    assert.deepEqual(out, utf8("kid"));
    assert.equal(seen.length, 1, "the compose import must have been called");
    assert.equal(seen[0]?.verb, "child");
    assert.deepEqual(seen[0]?.input, utf8("xyz"));
    assert.ok((seen[0]?.remainingMs ?? 0) > 0 && (seen[0]?.remainingMs ?? 0) <= 20_000);
  });

  test(`${label}: a refused compose reaches the verb as its err and passing it up is minted`, async () => {
    const e = err(
      await run(cat(b(5, 1), utf8("c")), {
        imports: {
          compose: {
            invoke() {
              // An embedder refusal is a plain {code, message}; an Error is a host failure.
              throw { code: "forbidden", message: "not you" };
            },
          },
        },
      }),
    );
    assert.equal(e.code, "forbidden");
    assert.equal(e.message, "not you");
    assert.equal(e.minted, true);
  });

  // An embedder Error is a host failure even when it carries refusal-shaped fields; it must never reach the verb
  // as its err (that would leak host text and mint a reserved code).
  test(`${label}: an embedder Error with a payload or its own code and message ends host-error, not the verb's err`, async () => {
    const thrown = [
      Object.assign(new Error("x"), { payload: { code: "forbidden", message: "not you" } }),
      Object.assign(new Error("y"), { code: "forbidden", message: "not you" }),
    ];
    for (const t of thrown) {
      const e = err(
        await run(cat(b(5, 1), utf8("c")), {
          imports: {
            compose: {
              invoke() {
                throw t;
              },
            },
          },
        }),
      );
      assert.equal(e.code, "host-error");
      assert.equal(e.minted, true);
      assert.ok(!e.message.includes("not you"), e.message);
    }
  });

  test(`${label}: a compose import that fails in the host ends the run host-error`, async () => {
    const e = err(
      await run(cat(b(5, 1), utf8("c")), {
        imports: {
          compose: {
            invoke() {
              throw new Error("boom");
            },
          },
        },
      }),
    );
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
  });

  // Mode 0x01 is not an HTTP frame, so the runtime build must refuse an artifact that imports request.
  test(`${label}: a run of an artifact that imports request is internal: mode 0x01 never runs it`, async () => {
    const r = (await setup()).r;
    const c = await wasmVerbsOf(r).compile(fixture("http"), { recompile: false });
    assert.ok(c.ok, "the http fixture must compile");
    const http = c.value;
    const e = err(
      await wasmVerbsOf((await setup()).r).invoke(http.artifact, b(), {
        expectedSha256: http.artifactSha256,
        fuel: FUEL,
        memoryBytes: MEM,
        deadlineMs: 20_000,
      }),
    );
    assert.equal(e.code, "internal");
    assert.equal(e.minted, true);
    assert.ok(e.message.includes("runs only in an HTTP frame (mode 0x03)"), e.message);
  });

  // HTTP frames (mode 0x03, H17). http-handler's byte table is in fixtures/wasm/README.md.
  const fx = new Map<string, Promise<Envelope>>();
  const compiled = (name: string) => {
    let p = fx.get(name);
    if (!p) {
      p = (async () => {
        const o = await wasmVerbsOf((await setup()).r).compile(fixture(name), { recompile: false });
        assert.ok(o.ok, `${name} must compile, got ${JSON.stringify(!o.ok && o.error)}`);
        return o.value;
      })();
      fx.set(name, p);
    }
    return p;
  };
  const runFx = async (name: string, input: Uint8Array, o: Record<string, unknown> = {}) => {
    const env = await compiled(name);
    return wasmVerbsOf((await setup()).r).invoke(env.artifact, input, {
      expectedSha256: env.artifactSha256,
      fuel: FUEL,
      memoryBytes: MEM,
      deadlineMs: 20_000,
      ...o,
    } as WasmCall);
  };
  const u16 = (n: number) => b(n & 0xff, n >> 8);
  const dec = (u: Uint8Array) => new TextDecoder().decode(u);

  test(`${label}: http: true runs an artifact that imports request, and it sees that call's method`, async () => {
    const imports = { request: { method: () => "PATCH" } } as never;
    assert.equal(dec(value(await runFx("http", b(), { http: true, imports }))), "PATCH");
  });

  for (const http of [false, true]) {
    test(`${label}: api-root answers what the host supplies in a mode 0x0${http ? 3 : 1} RUN`, async () => {
      const imports = { host: { apiRoot: () => "/pub/act" } } as never;
      assert.equal(dec(value(await runFx("api-root", b(), { http, imports }))), "/pub/act");
    });
  }

  test(`${label}: two concurrent HTTP runs each see their own request`, async () => {
    const run1 = (method: string) =>
      runFx("http", b(), { http: true, imports: { request: { method: () => method } } });
    const [x, y] = await Promise.all([run1("GET"), run1("DELETE")]);
    assert.equal(dec(value(x)), "GET");
    assert.equal(dec(value(y)), "DELETE");
  });

  test(`${label}: http-handler without http: true is refused, since it needs mode 0x03`, async () => {
    const e = err(await runFx("http-handler", b(0)));
    assert.equal(e.code, "internal");
    assert.ok(e.message.includes("mode 0x03"), e.message);
  });

  test(`${label}: http-handler op 1 reaches response.setStatus and returns the body bytes`, async () => {
    const seen: number[] = [];
    const imports = {
      response: {
        setStatus(n: number) {
          seen.push(n);
        },
      },
    } as never;
    const out = value(
      await runFx("http-handler", cat(b(1), u16(201), utf8("made")), { http: true, imports }),
    );
    assert.deepEqual(seen, [201]);
    assert.equal(dec(out), "made");
  });

  test(`${label}: http-handler op 2 reaches response.setContentType with the string the guest passed`, async () => {
    const seen: string[] = [];
    const imports = {
      response: {
        setContentType(t: string) {
          seen.push(t);
        },
      },
    } as never;
    value(await runFx("http-handler", cat(b(2), utf8("text/plain")), { http: true, imports }));
    assert.deepEqual(seen, ["text/plain"]);
  });

  test(`${label}: a refusal the embedder's setStatus throws reaches the verb and is its answer, minted`, async () => {
    const imports = {
      response: {
        setStatus() {
          throw { code: "invalid-verb-response", message: "m" };
        },
      },
    } as never;
    const e = err(await runFx("http-handler", cat(b(4), u16(101)), { http: true, imports }));
    assert.equal(e.code, "invalid-verb-response");
    assert.equal(e.message, "m");
    assert.equal(e.minted, true);
  });

  test(`${label}: a verb that forges invalid-verb-response with no setter is not minted`, async () => {
    const e = err(await runFx("http-handler", b(7), { http: true, imports: {} as never }));
    assert.equal(e.code, "invalid-verb-response");
    assert.equal(e.minted, false);
  });

  test(`${label}: request.header gives the embedder's string, and an empty body for none`, async () => {
    const got = (v: string | undefined) =>
      runFx("http-handler", cat(b(3), utf8("x-a")), {
        http: true,
        imports: { request: { header: () => v } } as never,
      });
    assert.equal(dec(value(await got("hello"))), "hello");
    assert.deepEqual(value(await got(undefined)), b());
  });

  test(`${label}: an unsupplied compose is refused as unsupported-feature, minted`, async () => {
    const e = err(await run(cat(b(5, 5), utf8("child"))));
    assert.equal(e.code, "unsupported-feature");
    assert.equal(e.minted, true);
  });

  test(`${label}: an outcome that lands after the deadline is timeout`, async () => {
    const e = err(
      await run(cat(b(5, 1), utf8("c")), {
        deadlineMs: 1_000,
        imports: {
          compose: {
            invoke() {
              for (const end = performance.now() + 1_500; performance.now() < end; );
              return b();
            },
          },
        },
      }),
    );
    assert.equal(e.code, "timeout");
  });

  test(`${label}: a deadline already spent refuses before the verb runs`, async () => {
    const logs: LogEntry[] = [];
    const e = err(await run(cat(b(6), utf8("ran")), { deadlineMs: 0, onLog: (x) => logs.push(x) }));
    assert.equal(e.code, "timeout");
    assert.deepEqual(logs, []);
  });

  test(`${label}: close`, async () => {
    await (await setup()).r.close();
  });
}
