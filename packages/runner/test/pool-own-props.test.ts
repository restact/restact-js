// The real createPool and parseTree read imports, the tree and the pool's internal seams as own properties
// (#681, #736, #722).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPool } from "../src/node/index.ts";
import { parseTree } from "../src/tree.ts";
import type { Outcome } from "./contract.ts";
import { LEVELS, proxied } from "./guard-proxy.ts";
import { ensureGen } from "./helpers.ts";
import { bytes } from "./invoke-helpers.ts";
import { polluted } from "./pollute.ts";
import { fixture } from "./wasm-contract.ts";

const HEX_A = "a1".repeat(8);
const D = 30_000;

const gen = ensureGen();
const source = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
const make = (o: object = {}) => createPool({ wasm: source, ...o } as never);
type P = ReturnType<typeof make>;
const call = (p: P, src: string, o: object = {}) =>
  p.invoke(src, bytes(""), { deadlineMs: D, ...o } as never) as Promise<Outcome<Uint8Array>>;
const PUBLISH = 'function invoke(i) { publish("t", "n"); return "done"; }';

test("own imports: a pool answers an inherited import unsupported-feature and never runs it", async () => {
  let ran = 0;
  const p = make({ size: 1 });
  try {
    const o = await call(p, PUBLISH, {
      imports: { event: Object.create({ publish: () => void ran++ }) },
    });
    assert.equal(ran, 0, "the inherited import ran");
    assert.ok(!o.ok, `served: ${JSON.stringify(o)}`);
    assert.equal(o.error.code, "unsupported-feature");
    assert.equal(o.error.minted, true);
  } finally {
    await p.close();
  }
});

for (const level of LEVELS)
  test(`guarding Proxy as ${level}: a pool holds an untrusted verb to the guard`, {
    timeout: 90_000,
  }, async () => {
    const pool = make({ size: 1 });
    try {
      const run = async (shape: "guarding" | "trapOnly" | "denying" | "throwing") => {
        const p = proxied(level, "event", "publish");
        const o = await call(pool, PUBLISH, { imports: p[shape]() });
        return { p, o, code: o.ok ? "ok" : o.error.code };
      };

      const guarded = await run("guarding");
      assert.equal(guarded.code, "ok", JSON.stringify(guarded.o));
      assert.deepEqual(guarded.p.trail, guarded.p.guarded);
      assert.equal(guarded.p.seen.self, guarded.p.seen.object);

      const only = await run("trapOnly");
      assert.equal(only.code, "unsupported-feature");
      assert.ok(!only.p.trail.includes("raw"), "the trap's function ran");

      const denied = await run("denying");
      assert.equal(denied.code, "unsupported-feature");
      assert.deepEqual(denied.p.trail, denied.p.read, "the raw function ran past the guard");

      const threw = await run("throwing");
      assert.equal(threw.code, "host-error", JSON.stringify(threw.o));
      assert.deepEqual(threw.p.trail, threw.p.read, "the raw function ran past the guard");
    } finally {
      await pool.close();
    }
  });

// ---- R3: parseTree ----------------------------------------------------------------------------------------------------

test("own tree: parseTree takes an inherited token for a malformed tree", () => {
  assert.equal(
    polluted("token", "t", () => parseTree({})),
    null,
  );
});

for (const [name, value] of [
  ["tenant", HEX_A],
  ["nested", true],
] as const)
  test(`own tree: parseTree does not copy an inherited ${name}`, () => {
    const tree = polluted(name, value, () => parseTree({ token: "t" }));
    assert.ok(tree);
    assert.equal(Object.hasOwn(tree, name), false);
  });

test("own tree: a pool refuses a tree whose token is inherited", async () => {
  const p = make({ size: 1 });
  try {
    const pending = polluted("token", "t", () => call(p, "function invoke() {}", { tree: {} }));
    const o = await pending;
    assert.ok(!o.ok, "accepted");
    assert.equal(o.error.code, "host-error");
  } finally {
    await p.close();
  }
});

// A call whose import stays open holds its tree on the pool, so the next root of the same key meets the share.
function held() {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let entered!: () => void;
  const inside = new Promise<void>((r) => {
    entered = r;
  });
  let ran = false;
  const imports = {
    event: {
      publish: () => {
        ran = true;
        entered();
        return gate;
      },
    },
  };
  return { imports, inside, release, ran: () => ran };
}

test("own tree: an inherited tenant does not queue a pool's keyless calls behind a share", {
  timeout: 90_000,
}, async () => {
  const p = make({ size: 2, maxRunningPerKey: 1 });
  const a = held();
  const b = held();
  try {
    const run = (token: string, h: ReturnType<typeof held>, deadlineMs: number) =>
      polluted("tenant", HEX_A, () =>
        call(p, PUBLISH, { tree: { token }, imports: h.imports, deadlineMs }),
      );
    const first = run("k1", a, D);
    await a.inside;
    const second = run("k2", b, 5_000);
    // It ends either in its import or, when queued behind the share, at its deadline without ever running.
    await Promise.race([b.inside, second]);
    assert.equal(b.ran(), true, "the second keyless call waited on a share it has none of");
    a.release();
    b.release();
    assert.ok((await first).ok);
    assert.ok((await second).ok);
  } finally {
    a.release();
    b.release();
    await p.close();
  }
});

test("own tree: an inherited nested does not lift a pool's share", {
  timeout: 90_000,
}, async () => {
  const p = make({ size: 2, maxRunningPerKey: 1 });
  const a = held();
  const b = held();
  try {
    const run = (token: string, h: ReturnType<typeof held>, deadlineMs: number) =>
      polluted("nested", true, () =>
        call(p, PUBLISH, { tree: { token, tenant: HEX_A }, imports: h.imports, deadlineMs }),
      );
    const first = run("a1", a, D);
    await a.inside;
    const second = await run("a2", b, 3_000);
    assert.equal(b.ran(), false, "the tenant's second root ran past its share");
    assert.ok(!second.ok);
    assert.equal(second.error.code, "timeout");
    a.release();
    assert.ok((await first).ok);
  } finally {
    a.release();
    b.release();
    await p.close();
  }
});

// ---- R5: __validateMs -------------------------------------------------------------------------------------------------

// The limit counts on a started worker, so the pool is warmed and the delays it then asks for are read: a compile armed
// with its limit asks for exactly that many ms.
for (const [label, value] of [
  ["0", 0],
  ["-1", -1],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ['"5"', "5"],
  ["60,000", 60_000],
] as const)
  test(`__validateMs ${label}: the compile limit is 10,000 ms`, async (t) => {
    const p = make({ size: 1, __validateMs: value } as never);
    try {
      assert.ok((await p.validate("1")).ok); // the worker is up
      const timers = t.mock.method(globalThis, "setTimeout");
      const o = await p.wasmVerbs.compile(fixture("probe"), { recompile: false } as never);
      const delays = timers.mock.calls.map((c) => c.arguments[1] as number);
      timers.mock.restore();
      assert.ok(o.ok, JSON.stringify(o));
      assert.equal(delays.filter((d) => d === 10_000).length, 1, String(delays));
      assert.deepEqual(
        delays.filter((d) => !(d >= 10_000 && d <= 45_000)),
        [],
      );
    } finally {
      await p.close();
    }
  });

// A source that never answers leaves a call under its ceiling alone, which mocked timers then walk up to.
const silent = { bytes: () => new Promise<Uint8Array>(() => {}) };
const turn = () => new Promise((r) => setImmediate(r));

for (const op of ["compile", "validate"] as const)
  test(`${op}: a load that never answers ends timeout at 45,000 ms`, async (t) => {
    const p = createPool({ wasm: silent } as never);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let out: Outcome<unknown> | undefined;
    const pending = (
      op === "compile"
        ? p.wasmVerbs.compile(fixture("probe"), { recompile: false } as never)
        : p.validate("1")
    ).then((o) => {
      out = o as Outcome<unknown>;
    });
    t.mock.timers.tick(44_999);
    await turn();
    const early = out;
    t.mock.timers.tick(1);
    await turn();
    const due = out;
    t.mock.timers.tick(2_147_483_647); // ends a call that ran past its ceiling, so the pool can close
    await pending;
    t.mock.timers.reset();
    await p.close();
    assert.equal(early, undefined, "ended before 45,000 ms");
    assert.ok(due, "still pending at 45,000 ms");
    assert.ok(!due.ok);
    assert.equal(due.error.code, "timeout");
  });

// ---- R6 and #722: a seam on Object.prototype --------------------------------------------------------------------------

const linux = existsSync("/proc/self/task");
const children = () =>
  readdirSync("/proc/self/task").flatMap((t) =>
    readFileSync(`/proc/self/task/${t}/children`, "utf8").split(/\s+/).filter(Boolean),
  );

const SEAMS: [string, unknown][] = [
  ["__crashFirstWorker", true],
  ["__exitInImport", true],
  ["__breach", true],
  ["__failStarts", 1],
  ["__lateEnd", 60_000],
  ["__validateMs", 1],
  ["__crashSecondJob", true],
  ["__lateNotify", true],
  ["__extraReply", true],
  ["__childSlots", true],
];

// Each step is one a switched-on seam would break.
for (const [name, value] of SEAMS)
  test(`${name} on Object.prototype: the pool works normally`, { timeout: 90_000 }, async () => {
    const events: string[] = [];
    const onEvent = (e: { kind: string }) => void events.push(e.kind);
    const p = polluted(name, value, () => make({ size: 1, maxWorkers: 1, onEvent }));
    try {
      // __crashFirstWorker, __failStarts, __breach, and __exitInImport with __lateNotify on the first import.
      // __lateNotify holds the host inside the reply to this import.
      let asked = 0;
      const publish = () => {
        asked = performance.now();
      };
      const first = await call(p, PUBLISH, { imports: { event: { publish } } });
      assert.ok(first.ok, JSON.stringify(first));
      const lag = performance.now() - asked;
      assert.ok(asked > 0, "the import never ran");
      // Only __lateNotify delays the reply, and a bound on real time can miss on a loaded machine.
      if (name === "__lateNotify") assert.ok(lag < 400, `the reply took ${lag} ms`);
      // __extraReply and __crashSecondJob: a second job, with two replies in it.
      let calls = 0;
      const two = await call(
        p,
        'function invoke(i) { publish("t", "a"); publish("t", "b"); return "x"; }',
        {
          imports: { event: { publish: () => void calls++ } },
        },
      );
      assert.ok(two.ok, JSON.stringify(two));
      assert.equal(calls, 2);
      // __validateMs
      const built = await p.wasmVerbs.compile(fixture("probe"), { recompile: false } as never);
      assert.ok(built.ok, JSON.stringify(built));
      // __lateEnd: the deadline ends a worker, and its end must be seen.
      const spun = await call(p, "function invoke() { for (;;) {} }", { deadlineMs: 500 });
      assert.equal(!spun.ok && spun.error.code, "timeout");
      const after = await call(p, "function invoke() { return 1; }");
      assert.ok(after.ok, JSON.stringify(after));
      // __childSlots: slots are threads here, never child processes.
      if (linux) assert.deepEqual(children(), []);
    } finally {
      await p.close();
    }
    assert.deepEqual(events, []);
  });
