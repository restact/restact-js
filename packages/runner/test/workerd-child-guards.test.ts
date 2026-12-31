// #314 (ADR 0026 sections 1, 6, 7 and 12; issue #334): what the child entry refuses and what it hands the runner, with a fake
// instantiate so none of it needs JSPI and it runs on Node 22 as well. The real-runner cases are in workerd-child.test.ts.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { encodeFrame, FRAME_RUN, FRAME_VALIDATE } from "../src/frame.ts";
import { enc, iface } from "./helpers.ts";
import {
  createChild,
  emptyModule,
  fakeFwd,
  type Instantiate,
  jspiNames,
  newSeen,
  type Outcome,
  type Root,
} from "./workerd-child-helpers.ts";

const MiB = 1024 * 1024;
const frame = () => encodeFrame(FRAME_RUN, enc("function invoke(i) { return 'x' }"), enc("in"));
const errorOf = (o: Outcome) => {
  assert.ok(!o.ok, "expected an error outcome");
  return o.error;
};

// A stand-in for the glue: records what the child handed it and answers with a root that returns "out".
function fakeGlue(
  onInstantiate?: (get: (n: string) => WebAssembly.Module, imports: never) => void,
) {
  const rec = { instantiated: 0, frames: [] as Uint8Array[], envs: [] as unknown[] };
  const instantiate: Instantiate = async (get, imports) => {
    rec.instantiated++;
    const env = (imports["wasi:cli/environment"] ?? imports["wasi:cli/environment@0.2.12"]) as
      | { getEnvironment(): unknown }
      | undefined;
    rec.envs.push(env?.getEnvironment());
    onInstantiate?.(get, imports as never);
    const root: Root = {
      invoke: async (f) => {
        rec.frames.push(new Uint8Array(f));
        return enc("out");
      },
    };
    return root;
  };
  return { instantiate, rec };
}

test("a kind other than js is refused with nothing run", async () => {
  const names = await jspiNames();
  for (const kind of ["wr", "cc", "evil", "", "JS", "__proto__"]) {
    const g = fakeGlue();
    const child = await createChild({ instantiate: g.instantiate, modules: {} });
    const f = fakeFwd(newSeen());
    const out = await child.run(frame(), f.fwd, { kind, maxTicks: 100 });
    assert.equal(out.ok, false, `kind ${JSON.stringify(kind)} ran`);
    assert.equal(g.rec.instantiated, 0, `kind ${JSON.stringify(kind)} reached the runner`);
    assert.deepEqual(f.events, []);
  }
  assert.ok(names.length > 0);
  // The control: the same call with kind js does reach the runner, so the refusals above are about the kind.
  const g = fakeGlue();
  const child = await createChild({ instantiate: g.instantiate, modules: {} });
  const out = await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js" });
  assert.ok(out.ok);
  assert.equal(g.rec.instantiated, 1);
});

// #334: the glue's getCoreModule must never fall back to compiling inline bytes, so a name the child does not hold throws.
test("getCoreModule returns a held module and throws on a missing or unknown name", async () => {
  const [known, other] = await jspiNames();
  assert.ok(known && other);
  const held = emptyModule();
  // No prototype, so the "__proto__" key is a plain property here and the assertion reads what was recorded.
  const outcomes: Record<string, unknown> = Object.create(null);
  const g = fakeGlue((get) => {
    outcomes.held = get(known);
    for (const name of [
      other, // in the integrity map but not supplied to the child
      "not-in-the-map.wasm", // supplied below, but not in the integrity map
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "",
    ]) {
      try {
        outcomes[name] = get(name);
      } catch (e) {
        outcomes[name] = e instanceof Error ? "threw" : "threw-non-error";
      }
    }
  });
  const child = await createChild({
    instantiate: g.instantiate,
    modules: { [known]: held, "not-in-the-map.wasm": emptyModule() },
  });
  const out = await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js" });
  assert.ok(g.rec.instantiated === 1, "the child never instantiated, so the lookups never ran");
  assert.equal(outcomes.held, held, "a held, named module was not returned");
  for (const name of [
    other,
    "not-in-the-map.wasm",
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
    "",
  ]) {
    assert.ok(
      String(outcomes[name]).startsWith("threw"),
      `getCoreModule(${JSON.stringify(name)}) did not throw`,
    );
  }
  assert.ok(out.ok);
});

// #939: the core supplies host.api-root, and the runner's own log stays beside it.
test("the host import holds the bridged apiRoot and the child's own log, which never crosses as a call", async () => {
  const instantiate: Instantiate = async (_get, imports) => ({
    invoke: async () => {
      const host = iface(imports as never, "rest-act:plugin/host") as unknown as {
        apiRoot(): Promise<string>;
        log(level: string, message: string): void;
      };
      assert.equal(typeof host.log, "function", "no host.log");
      assert.equal(typeof host.apiRoot, "function", "no host.apiRoot");
      host.log("info", "mine");
      return enc(await host.apiRoot());
    },
  });
  const f = fakeFwd(newSeen(), { call: () => "/pub/act" });
  const child = await createChild({ instantiate, modules: {} });
  const out = await child.run(frame(), f.fwd, { kind: "js" });
  assert.ok(out.ok, JSON.stringify(out));
  assert.deepEqual(out.value, enc("/pub/act"));
  assert.deepEqual(
    f.calls.map((c) => `${c.iface}.${c.fn}`),
    ["host.apiRoot"],
  );
  assert.equal(f.logs.length, 1, "the log line did not reach the front");
});

test("an instantiate that fails (a missing module) ends the call as a failure outcome and leaks no text", async () => {
  const g = fakeGlue((get) => {
    get("js_runner_jspi.missing-module.wasm");
  });
  // Deliberately not wrapped: the throw from getCoreModule propagates out of instantiate.
  const failing: Instantiate = async (get, imports) => {
    await g.instantiate(get, imports);
    throw new Error("glue failed: SECRET-GLUE-DETAIL");
  };
  const child = await createChild({ instantiate: failing, modules: {} });
  const f = fakeFwd(newSeen());
  const out = await child.run(frame(), f.fwd, { kind: "js" });
  const e = errorOf(out);
  assert.match(e.code, /^(host-error|unavailable)$/);
  assert.doesNotMatch(JSON.stringify(e), /SECRET-GLUE-DETAIL/);
  assert.deepEqual(f.events, []);
});

test("a failed instantiate after the module lookups succeeded leaks no text from the glue", async () => {
  const [known] = await jspiNames();
  assert.ok(known);
  let got: unknown;
  const failing: Instantiate = async (get) => {
    got = get(known); // succeeds, so the throw below is the one the outcome sees
    throw new Error("glue failed: SECRET-GLUE-DETAIL");
  };
  const child = await createChild({ instantiate: failing, modules: { [known]: emptyModule() } });
  const f = fakeFwd(newSeen());
  const e = errorOf(await child.run(frame(), f.fwd, { kind: "js" }));
  assert.ok(
    got instanceof WebAssembly.Module,
    "the lookup did not succeed, so the case proves nothing",
  );
  assert.match(e.code, /^(host-error|unavailable)$/);
  assert.doesNotMatch(JSON.stringify(e), /SECRET-GLUE-DETAIL/);
  assert.deepEqual(f.events, []);
});

// An inherited entry is not a module the host supplied.
test("getCoreModule refuses a known name that modules only inherits", async () => {
  const [known] = await jspiNames();
  assert.ok(known);
  let threw = false;
  const g = fakeGlue((get) => {
    try {
      get(known);
    } catch {
      threw = true;
    }
  });
  const modules = Object.create({ [known]: emptyModule() }) as Record<string, WebAssembly.Module>;
  const child = await createChild({ instantiate: g.instantiate, modules });
  await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js" });
  assert.equal(g.rec.instantiated, 1, "the child never instantiated, so the lookup never ran");
  assert.ok(threw, "an inherited module was returned");
});

test("heapBytes from opts lowers the heap in the frame the runner receives; omitted or at 24 MiB it leaves the frame alone", async () => {
  const plain = frame();
  const cases: [number | undefined, Uint8Array][] = [
    [undefined, plain],
    [2 * MiB, encodeFrame(FRAME_RUN, enc("function invoke(i) { return 'x' }"), enc("in"), 2 * MiB)],
    [24 * MiB, plain],
    [512 * MiB, plain],
  ];
  for (const [heapBytes, want] of cases) {
    const g = fakeGlue();
    const child = await createChild({ instantiate: g.instantiate, modules: {} });
    const out = await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js", heapBytes });
    assert.ok(out.ok, `heapBytes ${heapBytes} failed`);
    assert.deepEqual(g.rec.frames, [want], `heapBytes ${heapBytes} changed the frame wrongly`);
  }
});

test("an invalid heapBytes is a failure before the runner is handed anything", async () => {
  for (const heapBytes of [0, -1, MiB - 1, 1.5, Number.NaN, "2097152", Number.POSITIVE_INFINITY]) {
    const g = fakeGlue();
    const child = await createChild({ instantiate: g.instantiate, modules: {} });
    const out = await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js", heapBytes });
    assert.equal(errorOf(out).code, "host-error", `heapBytes ${String(heapBytes)}`);
    assert.deepEqual(g.rec.frames, [], `heapBytes ${String(heapBytes)} still ran`);
  }
});

// Decision: the front sends a plain frame, so one that already carries a cap is refused, with or without heapBytes.
test("a frame that already carries a heap cap is refused with nothing run, with or without heapBytes", async () => {
  const src = enc("function invoke(i) { return 'x' }");
  const capped = encodeFrame(FRAME_RUN, src, enc("in"), 2 * MiB);
  for (const heapBytes of [undefined, 2 * MiB, 4 * MiB, 24 * MiB]) {
    const g = fakeGlue();
    const child = await createChild({ instantiate: g.instantiate, modules: {} });
    const out = await child.run(capped, fakeFwd(newSeen()).fwd, { kind: "js", heapBytes });
    assert.equal(
      errorOf(out).code,
      "host-error",
      `heapBytes ${String(heapBytes)} ran a capped frame`,
    );
    assert.deepEqual(g.rec.frames, [], `heapBytes ${String(heapBytes)} still ran`);
  }
});

// A validate frame never carries a cap (encodeFrame drops it), and the child passes one through unchanged: the runner
// validates without running, so a heap cap has nothing to bound. Pinned so a change to that is deliberate.
test("a validate frame is handed to the runner unchanged even when heapBytes is given", async () => {
  const validate = encodeFrame(FRAME_VALIDATE, enc("function invoke(i) { return 'x' }"));
  for (const heapBytes of [undefined, 2 * MiB]) {
    const g = fakeGlue();
    const child = await createChild({ instantiate: g.instantiate, modules: {} });
    const out = await child.run(validate, fakeFwd(newSeen()).fwd, { kind: "js", heapBytes });
    assert.ok(out.ok, `heapBytes ${String(heapBytes)} failed a validate frame`);
    assert.deepEqual(g.rec.frames, [validate], `heapBytes ${String(heapBytes)} changed the frame`);
  }
});

test("maxTicks from opts is the guest's only environment variable, per call; omitted, the environment is empty", async () => {
  const g = fakeGlue();
  const child = await createChild({ instantiate: g.instantiate, modules: {} });
  for (const maxTicks of [1234, undefined, 77]) {
    await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js", maxTicks });
  }
  assert.deepEqual(g.rec.envs, [
    [["RESTACT_JS_MAX_TICKS", "1234"]],
    [],
    [["RESTACT_JS_MAX_TICKS", "77"]],
  ]);
});

test("a caller cannot widen the guest's environment through opts, and the host's process.env never reaches it", async () => {
  process.env.RESTACT_JS_MAX_TICKS = "1";
  process.env.RESTACT_TEST_SECRET = "s3cret";
  try {
    const g = fakeGlue();
    const child = await createChild({ instantiate: g.instantiate, modules: {} });
    await child.run(frame(), fakeFwd(newSeen()).fwd, {
      kind: "js",
      maxTicks: 50,
      env: [["INJECTED", "1"]],
      environment: [["INJECTED", "1"]],
      RESTACT_JS_MAX_TICKS: "9",
    });
    await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js" });
    assert.deepEqual(g.rec.envs, [[["RESTACT_JS_MAX_TICKS", "50"]], []]);
  } finally {
    delete process.env.RESTACT_JS_MAX_TICKS;
    delete process.env.RESTACT_TEST_SECRET;
  }
});

test("an invalid maxTicks is a failure before the runner is instantiated", async () => {
  for (const maxTicks of [0, -1, 1.5, Number.NaN, "100", Number.POSITIVE_INFINITY]) {
    const g = fakeGlue();
    const child = await createChild({ instantiate: g.instantiate, modules: {} });
    const out = await child.run(frame(), fakeFwd(newSeen()).fwd, { kind: "js", maxTicks });
    assert.equal(errorOf(out).code, "host-error", `maxTicks ${String(maxTicks)}`);
    assert.equal(g.rec.instantiated, 0, `maxTicks ${String(maxTicks)} still ran`);
  }
});

// Matches from-imports, re-exports, side-effect imports and dynamic import() of node:.
const NODE_IMPORT =
  /^\s*(?:(?:import|export)\b[^;]*\bfrom\s+|import\s+)["']node:|\bimport\s*\(\s*["']node:/m;

test("the node: import guard catches side-effect imports too", () => {
  assert.match('import "node:fs";', NODE_IMPORT);
  assert.match("import 'node:fs';", NODE_IMPORT);
  assert.match('import { a } from "node:fs";', NODE_IMPORT);
  assert.match('export const fsP = import("node:fs");', NODE_IMPORT);
  assert.match("const m = await import('node:fs');", NODE_IMPORT);
  assert.match('import ( "node:fs" )', NODE_IMPORT);
  assert.doesNotMatch('import { a } from "./x.ts";', NODE_IMPORT);
  assert.doesNotMatch('const m = await import("./x.ts");', NODE_IMPORT);
});

// ADR 0026 section 1 and the repo rule: the child is runtime-neutral, so it loads on Node, workerd, Deno and Bun alike.
test("the child entry and the src files it takes have no node: import and no top-level cloudflare: import", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  // entry.ts, call.ts and plugin.ts ship in the child bundle, so they hold to the same rule.
  for (const rel of [
    "workerd/child.ts",
    "workerd/entry.ts",
    // The wr and cc children ship in their own bundles and hold to the same rule.
    "workerd/wasm-child.ts",
    "workerd/compile-child.ts",
    // code.ts and digest.ts run in the executor, also on workerd.
    "workerd/code.ts",
    "workerd/digest.ts",
    // The wr and cc bundles ship these too.
    "workerd/cores.ts",
    "workerd/logs.ts",
    "workerd/wire.ts",
    "wasmCodes.ts",
    "call.ts",
    "plugin.ts",
    "stubs.ts",
    "frame.ts",
    "runner.ts",
  ]) {
    assert.ok(existsSync(join(src, rel)), `src/${rel} is missing`);
    const code = readFileSync(join(src, rel), "utf8");
    assert.doesNotMatch(code, NODE_IMPORT, `${rel} imports node:`);
    assert.doesNotMatch(
      code,
      /^\s*import\b[^;]*["']cloudflare:/m,
      `${rel} imports cloudflare: at the top level`,
    );
  }
});

// On workerd the child's fwd.log is an RPC stub call and returns a JsRpcPromise, whose
// then() throws when its first argument is not a function. The runner must not turn that into a failed call.
test("a log sink that returns an RPC-style thenable does not fail the call", async () => {
  let thenCalled = 0;
  const rpcPromise = {
    // biome-ignore lint/suspicious/noThenProperty: a thenable that checks its arguments is the thing under test
    then(onFulfilled: unknown, onRejected: unknown) {
      thenCalled++;
      if (typeof onFulfilled !== "function" || typeof onRejected !== "function")
        throw new TypeError(
          "Failed to execute 'then' on 'JsRpcPromise': parameter 1 is not of type 'Function'.",
        );
    },
  };
  const instantiate: Instantiate = async (_get, imports) => ({
    invoke: async () => {
      const stderr = iface(imports as Record<string, unknown>, "wasi:cli/stderr");
      stderr.getStderr().blockingWriteAndFlush(enc("hello-log\n"));
      return enc("out");
    },
  });
  const child = await createChild({ instantiate, modules: {} });
  const f = fakeFwd(newSeen());
  const logged: unknown[] = [];
  const fwd = {
    ...f.fwd,
    log: (line: unknown) => {
      logged.push(line);
      return rpcPromise as never;
    },
  };
  const out = await child.run(frame(), fwd, { kind: "js" });
  // The intercept fired: the line reached the sink, so the outcome below is about how the sink's return value is handled.
  assert.equal(logged.length, 1, "the log line never reached fwd.log");
  assert.ok(out.ok, `the call failed: ${JSON.stringify(!out.ok && out.error)}`);
  assert.ok(thenCalled <= 1);
});

// The wait for log acks is bounded: a front that never acks a log line must not hold the call, and the bound decides no outcome.
test("a fwd.log that never settles does not hold the call, and the call returns the verb's output", {
  timeout: 5000,
}, async () => {
  const instantiate: Instantiate = async (_get, imports) => ({
    invoke: async () => {
      const stderr = iface(imports as Record<string, unknown>, "wasi:cli/stderr");
      stderr.getStderr().blockingWriteAndFlush(enc("hello-log\n"));
      return enc("out");
    },
  });
  const child = await createChild({ instantiate, modules: {} });
  const f = fakeFwd(newSeen());
  let logged = 0;
  const fwd = {
    ...f.fwd,
    log: (_line: unknown) => {
      logged++;
      return new Promise<void>(() => {}) as never;
    },
  };
  const t0 = performance.now();
  const out = await child.run(frame(), fwd, { kind: "js" });
  const took = performance.now() - t0;
  assert.equal(logged, 1, "the log line never reached fwd.log");
  assert.ok(out.ok, `the call failed: ${JSON.stringify(!out.ok && out.error)}`);
  assert.deepEqual(out.value, enc("out"), "the call did not return the verb's output");
  assert.ok(took < 1000, `run took ${String(Math.round(took))} ms behind a log that never settles`);
});
