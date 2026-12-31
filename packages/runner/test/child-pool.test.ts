// ADR 0023 section 7: the child-process slots of Deno and Bun, driven on Node through the pool's internal seam
// (__childSlots), so the executor, the line wire and the slot's driver run in the Node suite too. The watchdog is proved by
// the Deno and Bun smokes (a killed host), which run the same driver on its own runtimes.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runContract } from "../src/contract/index.ts";
import { decode, encode } from "../src/node/childwire.ts";
import { createPool } from "../src/node/index.ts";
import { jspiAvailable } from "../src/suspend.ts";
import { ensureGen } from "./helpers.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const verb = (body: string) => `function invoke(input) { ${body} }`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// createPool refuses child slots without JSPI (#599), so every test that builds one needs it; Node 22 skips them.
const jspi = jspiAvailable();
const linux = existsSync("/proc/self/task");

const make = (o: object = {}) => {
  const gen = ensureGen();
  return createPool({
    size: 1,
    maxWorkers: 2,
    wasm: { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) },
    __childSlots: true,
    ...o,
  } as never);
};

// The live processes this one started: its threads list them as children.
const children = (): number[] =>
  readdirSync("/proc/self/task").flatMap((t) =>
    readFileSync(`/proc/self/task/${t}/children`, "utf8").split(/\s+/).filter(Boolean).map(Number),
  );
const gone = async (pid: number, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25))
    if (!children().includes(pid)) return true;
  return !children().includes(pid);
};

test("the wire round-trips what JSON lacks, and one message is one line", () => {
  const m = {
    a: new Uint8Array([0, 1, 255]),
    b: 2n ** 64n - 1n,
    c: [undefined, 1, "x\ny"],
    d: { e: undefined, f: Number.NaN, g: -0, h: Number.NEGATIVE_INFINITY },
    s: "multi\nline",
  };
  const line = encode(m);
  assert.equal(line.includes("\n"), false);
  const back = decode(line) as typeof m;
  assert.deepEqual(back.a, m.a);
  assert.equal(back.b, m.b);
  assert.equal(back.c.length, 3);
  assert.equal(back.c[0], undefined);
  assert.equal(back.c[2], "x\ny");
  assert.equal(Object.hasOwn(back.d, "e"), false);
  assert.ok(Number.isNaN(back.d.f));
  assert.ok(Object.is(back.d.g, -0));
  assert.equal(back.d.h, Number.NEGATIVE_INFINITY);
  assert.equal(back.s, m.s);
  assert.throws(() => decode("{not json"));
});

test("a call runs in a child process and the pool reports preempts: true", {
  skip: (!linux && "needs /proc") || (!jspi && "child slots need JSPI (#599)"),
}, async () => {
  const pool = make();
  try {
    assert.equal((pool as unknown as { preempts: boolean }).preempts, true);
    const o = await pool.invoke(verb("return 'up'"), enc.encode(""), { deadlineMs: 30_000 });
    assert.ok(o.ok, JSON.stringify(o));
    assert.equal(dec.decode(o.value), "up");
    assert.ok(children().length >= 1);
  } finally {
    await pool.close();
  }
});

test("a script's apiRoot() crosses to a child process and answers what the host supplies", {
  skip: !jspi && "child slots need JSPI (#599)",
}, async () => {
  const pool = make();
  try {
    const o = await pool.invoke(verb("return apiRoot() + '/orders'"), enc.encode(""), {
      deadlineMs: 30_000,
      imports: { host: { apiRoot: () => "/pub/act" } },
    });
    assert.ok(o.ok, JSON.stringify(o));
    assert.equal(dec.decode(o.value), "/pub/act/orders");
  } finally {
    await pool.close();
  }
});

test("a loop only a kill ends is a timeout, the process is gone, and the next call is served", {
  skip: (!linux && "needs /proc") || (!jspi && "child slots need JSPI (#599)"),
}, async () => {
  const pool = make({ maxWorkers: 1 });
  try {
    const first = await pool.invoke(verb("return 'warm'"), enc.encode(""), { deadlineMs: 30_000 });
    assert.ok(first.ok);
    const [pid] = children();
    assert.ok(pid !== undefined);
    // A 100,000-deep prototype chain keeps QuickJS from its interrupt check.
    const o = await pool.invoke(
      verb(
        "var o = {}; for (var i = 0; i < 100000; i++) o = Object.create(o); for (;;) { if (o.missing !== undefined) return 'x'; }",
      ),
      enc.encode(""),
      { deadlineMs: 800 },
    );
    assert.ok(!o.ok && o.error.code === "timeout", JSON.stringify(o));
    assert.ok(await gone(pid as number, 2_000), "the slot's process is still running");
    const next = await pool.invoke(verb("return 'again'"), enc.encode(""), { deadlineMs: 30_000 });
    assert.ok(next.ok && dec.decode(next.value) === "again", JSON.stringify(next));
    assert.ok(children().length <= 1);
  } finally {
    await pool.close();
  }
});

// The core's largest input crosses the pipe as one line. The reader's own cost is checked in child-framing.test.ts and, at a
// one-second deadline, in the Deno and Bun smokes; this one proves the whole call on a loaded Node test run.
test("an input at the core's cap is read whole", {
  skip: (!linux && "needs /proc") || (!jspi && "child slots need JSPI (#599)"),
}, async () => {
  const pool = make({ maxWorkers: 1 });
  try {
    const warm = await pool.invoke(verb("return 'warm'"), enc.encode(""), { deadlineMs: 30_000 });
    assert.ok(warm.ok);
    const o = await pool.invoke(
      verb("return String(input.length)"),
      new Uint8Array(12 * 1024 * 1024),
      { deadlineMs: 10_000 },
    );
    assert.ok(o.ok, JSON.stringify(o));
    assert.equal(dec.decode(o.value), String(12 * 1024 * 1024));
  } finally {
    await pool.close();
  }
});

test("close() leaves no child process", {
  skip: (!linux && "needs /proc") || (!jspi && "child slots need JSPI (#599)"),
}, async () => {
  const pool = make();
  const o = await pool.invoke(verb("return ''"), enc.encode(""), { deadlineMs: 30_000 });
  assert.ok(o.ok);
  assert.ok(children().length >= 1);
  await pool.close();
  for (const end = Date.now() + 2_000; Date.now() < end && children().length > 0; ) await sleep(25);
  assert.deepEqual(children(), []);
});

test("the contract suite passes over child slots", {
  skip: (!linux && "needs /proc") || (!jspi && "child slots need JSPI (#599)"),
  timeout: 600_000,
}, async () => {
  const gen = ensureGen();
  const source = (gate?: Promise<void>) => ({
    bytes: async (n: string) => {
      await gate;
      return new Uint8Array(readFileSync(join(gen, n)));
    },
  });
  const report = await runContract(() => make({ size: 2, maxWorkers: 4 }) as never, {
    queuedLimitMs: 45_000,
    makeGated: (gate: Promise<void>) =>
      make({ size: 2, maxWorkers: 4, wasm: source(gate) }) as never,
  });
  const bad = report.results.filter((r) => r.status !== "pass").map((r) => [r.id, r.status]);
  assert.ok(report.ok && bad.length === 0, JSON.stringify(bad));
});
