// An options object is read from itself and then its class, never from Object.prototype, and each option once (#760). The
// external driver's cases are in external-driver.test.ts, which has its scripted server.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPool } from "../src/node/index.ts";
import { createRunner } from "../src/runner.ts";
import { readOptions } from "../src/tree.ts";
import { ensureGen } from "./helpers.ts";
import { bytes } from "./invoke-helpers.ts";
import { inheritedReads, instanceOf } from "./option-reads.ts";
import { polluted, pollutedAsync } from "./pollute.ts";
import { fixture } from "./wasm-contract.ts";
import {
  FakeRpcTarget,
  fakeBudgetNamespace,
  fakeNamespace,
  loadFront,
  TENANT_KEY,
  TREE,
} from "./workerd-front-helpers.ts";

const gen = ensureGen();
const wasm = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
const SRC = "function invoke(i) { return i; }";
const D = 30_000;
const component = fixture("identity");
const signal = new AbortController().signal;
const noop = () => {};

const JS = ["deadlineMs", "imports", "onLog", "http", "signal", "tree", "heapBytes"];
const WASM = ["deadlineMs", "imports", "onLog", "http", "signal", "tree"].concat(
  "expectedSha256",
  "fuel",
  "memoryBytes",
);
const VALIDATE = ["signal", "tree"];

type Any = any;
// `sent`: the frames a fake executor was given, whose answers are not a runner's; absent, the outcome is a runner's own.
type Built = { d: Any; id: string[]; sent?: () => number; close(): Promise<void> | void };
const drivers: [string, () => Promise<Built>][] = [
  [
    "the in-process runner",
    async () => {
      const d = createRunner({ wasm });
      return { d, id: [], close: () => d.close() };
    },
  ],
  [
    "the synchronous in-process runner",
    async () => {
      const d = createRunner({ wasm, asyncImports: false });
      return { d, id: [], close: () => d.close() };
    },
  ],
  [
    "the pool",
    async () => {
      const d = createPool({ wasm, size: 1 });
      return { d, id: ["correlationId"], close: () => d.close() };
    },
  ],
  [
    "the workerd front",
    async () => {
      const { ns, sessions } = fakeNamespace();
      const d = (await loadFront())({
        executor: ns,
        RpcTarget: FakeRpcTarget,
        waitUntil: () => {},
        uncontained: true,
        budget: false,
      });
      return {
        d,
        id: ["correlationId"],
        sent: () => sessions.flatMap((s) => s.runs).length,
        close: () => d.close(),
      };
    },
  ],
];

for (const [name, build] of drivers) {
  test(`${name}: no option of a call is read from Object.prototype`, {
    timeout: 90_000,
  }, async () => {
    const { d, id, close } = await build();
    try {
      const all: [string, string[], (o: Any) => unknown][] = [
        ["invoke", [...JS, ...id], (o) => d.invoke(SRC, bytes("a"), o)],
        ["validate", [...VALIDATE, ...id], (o) => d.validate(SRC, o)],
        ["wasm invoke", [...WASM, ...id], (o) => d.wasmVerbs.invoke(component, bytes("a"), o)],
        ["compile", [...VALIDATE, "recompile", ...id], (o) => d.wasmVerbs.compile(component, o)],
      ];
      if (d.invokeSync)
        all.push([
          "invokeSync",
          JS,
          (o) => {
            try {
              d.invokeSync(SRC, bytes("a"), o);
            } catch {
              // not loaded yet; the options were read first
            }
          },
        ]);
      for (const [what, names, run] of all) {
        const o = {};
        assert.deepEqual(await inheritedReads(o, names, () => run(o)), [], what);
      }
    } finally {
      await close();
    }
  });

  test(`${name}: a class instance with getters works, and each option is read once`, {
    timeout: 90_000,
  }, async () => {
    const { d, id, sent, close } = await build();
    let calls = 0;
    // Refused early, a call would not reach a second read of an option.
    const ran = (r: Any) => {
      calls++;
      if (sent) assert.equal(sent(), calls, JSON.stringify(r));
      else assert.equal(r.ok, true, JSON.stringify(r));
    };
    try {
      const own = Object.fromEntries(id.map((k) => [k, "c-1"]));
      const js = instanceOf({
        deadlineMs: D,
        imports: {},
        onLog: noop,
        http: false,
        signal,
        tree: TREE,
        heapBytes: 2 ** 21,
        ...own,
      });
      const r = await d.invoke(SRC, bytes("a"), js.options);
      ran(r);
      assert.deepEqual(js.reads, js.once, "invoke");

      const v = instanceOf({ signal, tree: TREE, ...own });
      const vr = await d.validate(SRC, v.options);
      ran(vr);
      assert.deepEqual(v.reads, v.once, "validate");

      const c = instanceOf({ signal, tree: TREE, recompile: false, ...own });
      const cr = await d.wasmVerbs.compile(component, c.options);
      ran(cr);
      const artifact = sent ? component : cr.value.artifact;
      assert.deepEqual(c.reads, c.once, "compile");

      const w = instanceOf({
        deadlineMs: D,
        imports: { identity: { subject: () => "a" } },
        onLog: noop,
        http: false,
        signal,
        tree: TREE,
        expectedSha256: createHash("sha256").update(artifact).digest("hex"),
        fuel: 1e9,
        memoryBytes: 2 ** 24,
        ...own,
      });
      const wr = await d.wasmVerbs.invoke(artifact, bytes("a"), w.options);
      ran(wr);
      assert.deepEqual(w.reads, w.once, "wasm invoke");
    } finally {
      await close();
    }
  });
}

test("a pool call with no tree gets no inherited one, which would share one tenant's places", async () => {
  const p = createPool({ wasm, size: 1 });
  try {
    // A malformed tree is host-error, so an inherited one shows.
    const r = await pollutedAsync("tree", { token: "" }, () =>
      p.invoke(SRC, bytes("a"), { deadlineMs: D }),
    );
    assert.equal(r.ok, true, JSON.stringify(r));
  } finally {
    await p.close();
  }
});

const POOL = ["size", "maxWorkers", "maxQueue", "maxQueuedBytes", "maxRunningPerKey"].concat(
  "onLog",
  "wasm",
  "maxTicks",
  "wasmMaxMemoryBytes",
  "onEvent",
  "keepV8Flags",
);
test("createPool reads no option from Object.prototype", async () => {
  const o = {};
  let p: ReturnType<typeof createPool> | undefined;
  const seen = await inheritedReads(o, POOL, () => {
    p = createPool(o);
  });
  await p?.close();
  assert.deepEqual(seen, []);
});
test("createPool takes a class instance with getters and reads each option once", async () => {
  const o = instanceOf({
    size: 1,
    maxWorkers: 3,
    maxQueue: 4,
    maxQueuedBytes: 2 ** 24,
    maxRunningPerKey: 1,
    onLog: noop,
    wasm,
    maxTicks: 1000,
    wasmMaxMemoryBytes: 2 ** 20,
    onEvent: noop,
    keepV8Flags: false,
  });
  const p = createPool(o.options);
  try {
    assert.equal(p.wasmVerbs.maxMemoryBytes, 2 ** 20);
    const r = await p.invoke(SRC, bytes("a"), { deadlineMs: D });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(o.reads, o.once);
  } finally {
    await p.close();
  }
});

const RUNNER = [
  "maxTicks",
  "wasmMaxMemoryBytes",
  "asyncImports",
  "maxSuspended",
  "maxQueue",
].concat("onLog", "wasm");
test("createRunner reads no option from Object.prototype, at construction or in a call", async () => {
  const o = {};
  let r: ReturnType<typeof createRunner> | undefined;
  const seen = await inheritedReads(o, RUNNER, async () => {
    r = createRunner(o);
    await r.invoke('function invoke() { log("a"); return ""; }', bytes(""), { deadlineMs: D });
  });
  await r?.close();
  assert.deepEqual(seen, []);
});
test("createRunner takes a class instance with getters and reads each option once", async () => {
  const lines: unknown[] = [];
  const o = instanceOf({
    maxTicks: 100_000,
    wasmMaxMemoryBytes: 2 ** 20,
    asyncImports: false,
    maxSuspended: 2,
    maxQueue: 2,
    onLog: (e: unknown) => void lines.push(e),
    wasm,
  });
  const r = createRunner(o.options);
  const out = await r.invoke('function invoke() { log("a"); return ""; }', bytes(""), {
    deadlineMs: D,
  });
  await r.close();
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(lines.length, 1);
  assert.deepEqual(o.reads, o.once);
});

test("a wasm source's members come from the source or its class, never from Object.prototype", async () => {
  const call = async (source: unknown) => {
    const r = createRunner({ wasm: source as never });
    const js = await r.invoke(SRC, bytes("a"), { deadlineMs: D });
    const cc = await r.wasmVerbs.compile(component, { recompile: false });
    await r.close();
    return [js.ok, cc.ok];
  };
  assert.deepEqual(await pollutedAsync("modules", {}, () => call(wasm)), [true, true]);
  class Source {
    from = wasm;
    async bytes(n: string) {
      return this.from.bytes(n);
    }
  }
  assert.deepEqual(await call(new Source()), [true, true]);
});

const FRONT = ["executor", "RpcTarget", "externallyContained", "uncontained", "budget"].concat(
  "waitUntil",
  "freshIsolatePerCall",
  "maxTicks",
  "wasmMaxMemoryBytes",
  "onEvent",
  "diagnostics",
  "tenantKey",
  "slots",
);
const front = () => ({
  executor: fakeNamespace().ns,
  RpcTarget: FakeRpcTarget,
  waitUntil: () => {},
  uncontained: true,
  budget: false as unknown,
});
test("createWorkerdDriver reads no option from Object.prototype, nor a member of slots or budget", async () => {
  const create = await loadFront();
  const slots = {};
  const o: Record<string, unknown> = { ...front(), slots };
  assert.deepEqual(await inheritedReads(o, FRONT, () => create(o)), []);
  assert.deepEqual(await inheritedReads(slots, ["identified", "anonymous"], () => create(o)), []);
  const budget = {};
  const seen = await inheritedReads(budget, ["childSecondsPerDay", "namespace"], () => {
    assert.throws(() => create({ ...front(), budget }), TypeError);
  });
  assert.deepEqual(seen, []);
});
test("createWorkerdDriver takes class instances with getters and reads each option once", async () => {
  const create = await loadFront();
  const slots = instanceOf({ identified: 1, anonymous: 1 });
  const budget = instanceOf({ childSecondsPerDay: 60, namespace: fakeBudgetNamespace().ns });
  const o = instanceOf({
    ...front(),
    externallyContained: false,
    budget: budget.options,
    freshIsolatePerCall: false,
    maxTicks: 1000,
    wasmMaxMemoryBytes: 2 ** 20,
    onEvent: noop,
    diagnostics: noop,
    tenantKey: TENANT_KEY,
    slots: slots.options,
  });
  assert.equal(create(o.options).wasmVerbs.maxMemoryBytes, 2 ** 20);
  assert.deepEqual([o.reads, slots.reads, budget.reads], [o.once, slots.once, budget.once]);
});

test("readOptions: own first, then the class chain, then nothing", () => {
  class Base {
    a = 1;
    get b() {
      return this.a + 1;
    }
  }
  class Sub extends Base {
    get c() {
      return "c";
    }
  }
  type O = { a?: unknown; b?: unknown; c?: unknown; d?: unknown };
  const read = (o: O) => ({ ...readOptions(o, "a", "b", "c", "d") });
  polluted("d", "evil", () => {
    assert.deepEqual(read(new Sub()), { a: 1, b: 2, c: "c" });
    assert.deepEqual(read(Object.assign(Object.create(null), { a: 3 })), { a: 3 });
    assert.deepEqual(read({}), {});
    assert.equal((readOptions({} as O, "a") as O).d, undefined, "the result inherits nothing");
  });
  assert.throws(() => readOptions(undefined as never, "a" as never), TypeError);
});
