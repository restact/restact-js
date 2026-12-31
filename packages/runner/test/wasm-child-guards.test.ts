// #314 W3c (ADR 0026 sections 6 and 7; W3b decisions sections 3 and 5): what the wr child refuses and what it hands the wasm
// runner, with a fake instantiate so none of it needs JSPI and it runs on Node 22 as well. The real-runner cases are in
// wasm-child.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginFunctions } from "../src/plugin.ts";
import { encodeRun, encodeValidate } from "../src/wasmFrame.ts";
import {
  b,
  emptyModule,
  errorOf,
  type Instantiate,
  loadWasmChild,
  okValue,
  utf8,
  wrFwd,
  wrNames,
} from "./wasm-child-helpers.ts";

type Imports = Record<string, Record<string, unknown>>;
const frame = () =>
  encodeRun({
    hash: "0".repeat(64),
    fuel: 1000,
    memory: 1 << 20,
    artifact: b(1, 2, 3),
    input: utf8("in"),
  });

// A stand-in for the glue: records what the child handed it, and answers with a root built by `root`.
function fakeGlue(root?: (imports: Imports) => { invoke(f: Uint8Array): Promise<Uint8Array> }) {
  const rec = {
    instantiated: 0,
    frames: [] as Uint8Array[],
    imports: [] as Imports[],
    gets: [] as string[],
  };
  const instantiate: Instantiate = async (get, imports) => {
    rec.instantiated++;
    rec.imports.push(imports as Imports);
    rec.gets.push(typeof get);
    const r = root?.(imports as Imports) ?? {
      invoke: async (f: Uint8Array) => {
        rec.frames.push(new Uint8Array(f));
        return utf8("out");
      },
    };
    return r;
  };
  return { instantiate, rec };
}

test("a kind other than wr is refused with nothing run and nothing sent to the front", async () => {
  for (const kind of ["js", "cc", "evil", "", "WR", "__proto__", undefined, 7, null]) {
    const g = fakeGlue();
    const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
    const f = wrFwd();
    const out = await child.run(frame(), f.fwd, { kind });
    assert.equal(out.ok, false, `kind ${String(kind)} ran`);
    assert.equal(g.rec.instantiated, 0, `kind ${String(kind)} reached the runner`);
    assert.deepEqual(f.events, []);
  }
  // The control: the same call with kind wr does reach the runner, so the refusals above are about the kind.
  const g = fakeGlue();
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  assert.deepEqual(okValue(await child.run(frame(), wrFwd().fwd, { kind: "wr" })), utf8("out"));
  assert.equal(g.rec.instantiated, 1);
});

test("options that are not an object, and a frame that is not a Uint8Array, are refused before the runner is instantiated", async () => {
  const g = fakeGlue();
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  for (const opts of [undefined, null, "wr", 5])
    assert.equal((await child.run(frame(), wrFwd().fwd, opts)).ok, false);
  for (const f of [
    undefined,
    null,
    "frame",
    [1, 2, 3],
    new ArrayBuffer(8),
    new DataView(new ArrayBuffer(8)),
  ])
    assert.equal((await child.run(f as never, wrFwd().fwd, { kind: "wr" })).ok, false);
  assert.equal(g.rec.instantiated, 0);
});

test("the frame reaches the runner byte for byte", async () => {
  const g = fakeGlue();
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  const f = frame();
  okValue(await child.run(f, wrFwd().fwd, { kind: "wr" }));
  assert.deepEqual(g.rec.frames[0], f);
});

// The glue's getCoreModule must never fall back to inline bytes, and must refuse a name the integrity map does not list.
test("getCoreModule returns a held module and throws on a missing, unknown or inherited name", async () => {
  const [known, other] = await wrNames();
  assert.ok(known && other);
  const held = emptyModule();
  let get: ((n: string) => WebAssembly.Module) | undefined;
  const g = fakeGlue();
  const child = await loadWasmChild({
    instantiate: async (gt, imports) => {
      get = gt;
      return g.instantiate(gt, imports);
    },
    modules: { [known]: held, "evil.core.wasm": emptyModule() },
  });
  okValue(await child.run(frame(), wrFwd().fwd, { kind: "wr" }));
  assert.ok(get, "the glue was never handed getCoreModule");
  assert.equal(get(known), held);
  assert.throws(() => get?.(other), "a listed name the child was not given");
  assert.throws(() => get?.("evil.core.wasm"), "a name the integrity map does not list");
  for (const inherited of ["constructor", "__proto__", "toString"])
    assert.throws(() => get?.(inherited), inherited);
});

test("an instantiate that fails ends the call as a failure outcome and leaks none of its text", async () => {
  const child = await loadWasmChild({
    instantiate: async () => {
      throw new Error("SECRET-GLUE-DETAIL at /srv/gen/wasm_runner_jspi.js");
    },
    modules: {},
  });
  const e = errorOf(await child.run(frame(), wrFwd().fwd, { kind: "wr" }));
  assert.equal(e.minted, true);
  assert.doesNotMatch(JSON.stringify(e), /SECRET-GLUE-DETAIL|\/srv\//);
});

test("the imports hold every plugin function and fuel.compose, composeLimited and settle, and each plugin import answers with a promise", async () => {
  const g = fakeGlue();
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  okValue(await child.run(frame(), wrFwd().fwd, { kind: "wr" }));
  const imports = g.rec.imports[0] as Imports;
  const key = (name: string) =>
    Object.keys(imports).find((k) => k === name || k.startsWith(`${name}@`));
  for (const [iface, fns] of Object.entries(pluginFunctions)) {
    const ns = imports[key(`rest-act:plugin/${iface}`) ?? ""];
    assert.ok(ns, `no rest-act:plugin/${iface} import`);
    for (const fn of fns) {
      assert.equal(typeof ns[fn], "function", `${iface}.${fn}`);
      // Called with no invocation attached: a suspending import must still answer with a promise, never throw synchronously.
      const r = (ns[fn] as () => Promise<unknown>)();
      assert.equal(
        typeof (r as { then?: unknown }).then,
        "function",
        `${iface}.${fn} is not async`,
      );
      await assert.rejects(r);
    }
  }
  const fuel = imports[key("restactd:wasm-runner/fuel") ?? ""] as
    | {
        compose?: (...a: unknown[]) => Promise<unknown>;
        composeLimited?: (...a: unknown[]) => Promise<unknown>;
        settle?: unknown;
      }
    | undefined;
  assert.equal(typeof fuel?.compose, "function", "no fuel.compose");
  assert.equal(typeof fuel?.settle, "function", "no fuel.settle");
  assert.equal(typeof fuel?.composeLimited, "function", "no fuel.composeLimited");
  await assert.rejects(
    (fuel as { composeLimited: (...a: unknown[]) => Promise<unknown> }).composeLimited(
      "v",
      b(),
      { fuel: 5n },
      1n,
    ),
  );
  await assert.rejects(
    (fuel as { compose: (...a: unknown[]) => Promise<unknown> }).compose("v", b(), 1n),
  );
});

// #939: the core supplies host.api-root, and the runner's own log stays beside it.
test("the host import holds the bridged apiRoot and the child's own log, which never crosses as a call", async () => {
  const g = fakeGlue((imports) => ({
    invoke: async () => {
      const host = imports[
        Object.keys(imports).find((k) => /^rest-act:plugin\/host(@|$)/.test(k)) ?? ""
      ] as { apiRoot(): Promise<string>; log(level: string, message: string): void };
      assert.equal(typeof host?.log, "function", "no host.log");
      assert.equal(typeof host?.apiRoot, "function", "no host.apiRoot");
      host.log("info", "mine");
      return utf8(await host.apiRoot());
    },
  }));
  const f = wrFwd({ host: { apiRoot: () => "/pub/act" } } as never);
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  assert.deepEqual(okValue(await child.run(frame(), f.fwd, { kind: "wr" })), utf8("/pub/act"));
  assert.deepEqual(
    f.calls.map((c) => `${c.iface}.${c.fn}`),
    ["host.apiRoot"],
  );
  assert.equal(f.logs.length, 1, "the log line did not reach the front");
});

test("the guest's environment is empty and a caller cannot widen it through opts", async () => {
  const g = fakeGlue();
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  okValue(
    await child.run(frame(), wrFwd().fwd, {
      kind: "wr",
      env: [["EVIL", "1"]],
      maxTicks: 5,
      heapBytes: 1 << 20,
    }),
  );
  const imports = g.rec.imports[0] as Imports;
  const k = Object.keys(imports).find((x) => x.startsWith("wasi:cli/environment")) as string;
  assert.ok(k, "the child's imports hold no wasi:cli/environment");
  assert.deepEqual((imports[k] as { getEnvironment(): unknown }).getEnvironment(), []);
});

test("clock reads never reach the front: the wasm runner has no poll", async () => {
  const g = fakeGlue((imports) => ({
    invoke: async () => {
      const k = Object.keys(imports).find((x) =>
        x.startsWith("wasi:clocks/monotonic-clock"),
      ) as string;
      const now = (imports[k] as { now(): unknown }).now;
      for (let i = 0; i < 5000; i++) await now();
      return utf8("done");
    },
  }));
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  const f = wrFwd();
  assert.deepEqual(okValue(await child.run(frame(), f.fwd, { kind: "wr" })), utf8("done"));
  assert.deepEqual(f.events, []);
});

// ADR 0015 section 4 and H7: the runtime build mints four codes. The wr child attests exactly those, not the js runner's set.
test("minted follows the wasm runner's four codes: trap is minted, the js runner's invalid-verb-response is not", async () => {
  const throws =
    (payload: { code: string; message: string } | undefined, e?: Error) => async () => {
      throw e ?? Object.assign(new Error("m"), { payload });
    };
  const cases: [string, ReturnType<typeof throws>, string, boolean][] = [
    ["a trap code", throws({ code: "trap", message: "t" }), "trap", true],
    ["cpu-budget", throws({ code: "cpu-budget", message: "c" }), "cpu-budget", true],
    ["memory-limit", throws({ code: "memory-limit", message: "m" }), "memory-limit", true],
    ["internal", throws({ code: "internal", message: "i" }), "internal", true],
    ["a verb's own code", throws({ code: "my-error", message: "x" }), "my-error", false],
    [
      "invalid-verb-response is the js runner's, not a wasm mint",
      throws({ code: "invalid-verb-response", message: "x" }),
      "invalid-verb-response",
      false,
    ],
    ["a wasm trap", throws(undefined, new WebAssembly.RuntimeError("unreachable")), "trap", true],
  ];
  for (const [what, boom, code, minted] of cases) {
    const g = fakeGlue(() => ({ invoke: boom }));
    const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
    const e = errorOf(await child.run(frame(), wrFwd().fwd, { kind: "wr" }));
    assert.deepEqual([e.code, e.minted], [code, minted], what);
  }
});

test("a fwd.log that never settles does not hold the call", { timeout: 20_000 }, async () => {
  const g = fakeGlue((imports) => ({
    invoke: async () => {
      const k = Object.keys(imports).find((x) => x.startsWith("wasi:cli/stderr")) as string;
      const err = (
        imports[k] as { getStderr(): { blockingWriteAndFlush(b: Uint8Array): void } }
      ).getStderr();
      err.blockingWriteAndFlush(utf8("a line\n"));
      return utf8("ok");
    },
  }));
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  const f = wrFwd();
  let sent = 0;
  const fwd = {
    call: f.fwd.call,
    log: () => {
      sent++;
      return new Promise(() => {}) as never;
    },
  };
  const out = await child.run(frame(), fwd, { kind: "wr" });
  assert.equal(sent, 1, "no log line was sent, so this proves nothing");
  assert.deepEqual(okValue(out), utf8("ok"));
});

// On workerd fwd.log is an RPC call that is only sent when it returns. Without a wait the front can see the outcome before the
// line, so the child holds the call open for the acks (bounded, per the test above).
test("a log line is received by the front before the outcome returns", async () => {
  const g = fakeGlue((imports) => ({
    invoke: async () => {
      const k = Object.keys(imports).find((x) => x.startsWith("wasi:cli/stderr")) as string;
      const err = (
        imports[k] as { getStderr(): { blockingWriteAndFlush(b: Uint8Array): void } }
      ).getStderr();
      err.blockingWriteAndFlush(utf8("a line\n"));
      return utf8("ok");
    },
  }));
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  const f = wrFwd();
  let received = false;
  const fwd = {
    call: f.fwd.call,
    log: () =>
      new Promise<void>((res) => {
        setTimeout(() => {
          received = true;
          res();
        }, 50);
      }) as never,
  };
  const out = await child.run(frame(), fwd, { kind: "wr" });
  assert.deepEqual(okValue(out), utf8("ok"));
  assert.equal(received, true, "the outcome returned before the log line was received");
});

// A failed call must be silent on both channels: a half-written stderr line is flushed on teardown, and fwd.log would carry
// it to a front that already has its outcome.
test("a partial stderr line left at a host failure never reaches fwd.log", async () => {
  const g = fakeGlue((imports) => ({
    invoke: async () => {
      const k = Object.keys(imports).find((x) => x.startsWith("wasi:cli/stderr")) as string;
      (imports[k] as { getStderr(): { blockingWriteAndFlush(b: Uint8Array): void } })
        .getStderr()
        .blockingWriteAndFlush(utf8("partial-no-newline"));
      await (imports["rest-act:plugin/object"] as { get(n: string): Promise<unknown> }).get("p");
      return utf8("unreached");
    },
  }));
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  const f = wrFwd({
    object: {
      get: () => {
        throw new Error("front exploded");
      },
    },
  });
  const out = await child.run(frame(), f.fwd, { kind: "wr" });
  assert.equal(out.ok, false);
  assert.equal(errorOf(out).code, "host-error");
  assert.deepEqual(f.logs, [], "a log line reached the front after the failure");
});

// The wr child runs RUN and HTTP only; a VALIDATE frame is the compiler's, so it must not reach the runner at all.
test("a VALIDATE frame is refused before the wasm runner is instantiated", async () => {
  const g = fakeGlue();
  const child = await loadWasmChild({ instantiate: g.instantiate, modules: {} });
  const out = await child.run(
    encodeValidate(b(0, 97, 115, 109, 13, 0, 1, 0), 1 << 20),
    wrFwd().fwd,
    { kind: "wr" },
  );
  assert.equal(out.ok, false);
  assert.equal(g.rec.instantiated, 0, "the runner was instantiated for a VALIDATE frame");
});
