// The pool's default size and its warm hand-over to the scheduler (#1094).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import integrity, { wasmRunner } from "../gen/integrity.js";
import { createPoolWith, type PoolOptions } from "../src/node/pool.ts";
import { createScheduler, type SchedulerJob, type SchedulerOptions } from "../src/scheduler.ts";
import type { Tree } from "../src/tree.ts";
import { lazyModules } from "../src/wasm.ts";
import { ensureGen } from "./helpers.ts";
import { busy, bytes, fail, ok, text, verb } from "./invoke-helpers.ts";
import { PENDING, sleep, within } from "./pool-ceilings-helpers.ts";
import { fixture } from "./wasm-contract.ts";

const D = 20_000;
const SRC = verb("return 'ok'");
const NONE = bytes("");

// The real scheduler up to submit, which records the job and answers without a worker.
function recorder() {
  const rec = {
    jobs: [] as SchedulerJob[],
    asked: 0, // wouldWait calls: the pool asks only once the modules a call needs are loaded
    options: undefined as SchedulerOptions | undefined,
    make: ((options) => {
      rec.options = options;
      const s = createScheduler(options);
      return {
        ...s,
        warm() {},
        wouldWait(tree?: Tree) {
          rec.asked++;
          return s.wouldWait(tree);
        },
        async submit(job: SchedulerJob) {
          rec.jobs.push(job);
          job.reservation?.release();
          return { ok: true as const, value: new Uint8Array() };
        },
      };
    }) as typeof createScheduler,
  };
  return rec;
}

// The real scheduler and real workers, counting what is sent to a worker and which workers are ended.
function counted() {
  const seen = { sent: 0, ended: 0 };
  const make: typeof createScheduler = (options) => {
    const start = options.factory.start.bind(options.factory);
    options.factory.start = (slot) => {
      const exec = start(slot);
      const send = exec.send.bind(exec);
      const end = exec.end.bind(exec);
      exec.send = (job) => {
        seen.sent++;
        send(job);
      };
      exec.end = () => {
        seen.ended++;
        end();
      };
      return exec;
    };
    return createScheduler(options);
  };
  return { seen, make };
}

async function warmRecording(opts: PoolOptions = {}) {
  ensureGen();
  const rec = recorder();
  const pool = createPoolWith({ size: 1, ...opts }, rec.make);
  // With maxQueue 0 a cold pool refuses, and the refused call starts the load.
  for (let i = 0; !(await pool.invoke(SRC, NONE, { deadlineMs: D })).ok; i++) {
    assert.ok(i < 100, "the pool never warmed");
    await sleep(50);
  }
  rec.jobs.length = 0;
  return { pool, rec };
}

test("warm: nothing is submitted in the caller's turn; calls of one turn arrive in call order", async () => {
  const { pool, rec } = await warmRecording();
  try {
    const input = bytes("abc");
    const calls = [
      pool.invoke("first", input, { deadlineMs: D }),
      pool.validate("second"),
      pool.invoke("third", NONE, { deadlineMs: D }),
    ];
    assert.equal(rec.jobs.length, 0, "a job was submitted inside invoke()");
    input.fill(0);
    busy(30);
    await Promise.all(calls);
    assert.deepEqual(
      rec.jobs.map((j) => j.source),
      ["first", "second", "third"],
    );
    assert.deepEqual(rec.jobs[0]?.input, bytes("abc"), "the copy is made in the caller's turn");
    assert.ok((rec.jobs[0]?.deadlineMs ?? D) <= D - 30, "the deadline counts from the call");
  } finally {
    await pool.close();
  }
});

test("warm: calls of one turn see each other's reservations", async () => {
  const { pool } = await warmRecording({ maxQueue: 0 });
  try {
    const a = pool.invoke(SRC, NONE, { deadlineMs: D });
    const b = pool.invoke(SRC, NONE, { deadlineMs: D });
    ok(await a);
    assert.equal(fail(await b).message, "the pool is at capacity");
  } finally {
    await pool.close();
  }
});

test("calls made one per microtask across the load settling are submitted in call order", async () => {
  const gen = ensureGen();
  const modules = Object.fromEntries(
    await Promise.all(
      Object.keys(integrity).map(
        async (n) => [n, await WebAssembly.compile(readFileSync(join(gen, n)))] as const,
      ),
    ),
  );
  const rec = recorder();
  // Precompiled modules settle the load in microtasks alone, so this loop runs across it.
  const pool = createPoolWith({ size: 1, wasm: { modules } }, rec.make);
  try {
    const at: { loaded: boolean; pending: number }[] = [];
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      const asked = rec.asked;
      const pending = i - rec.jobs.length;
      calls.push(pool.invoke(`call ${i}`, NONE, { deadlineMs: D }));
      at.push({ loaded: rec.asked > asked, pending });
      await Promise.resolve();
    }
    await Promise.all(calls);
    assert.ok(
      at.some((c) => !c.loaded),
      "no call was made before the load settled",
    );
    assert.ok(
      at.some((c) => c.loaded && c.pending > 0),
      "no call was made after the load settled and ahead of the earlier hand-overs",
    );
    assert.deepEqual(
      rec.jobs.map((j) => j.source),
      calls.map((_, i) => `call ${i}`),
    );
  } finally {
    await pool.close();
  }
});

const sameTurn = [
  { name: "abort", first: "abort", next: undefined, message: "" },
  { name: "abort then close", first: "abort", next: "close", message: "" },
  { name: "close then abort", first: "close", next: "abort", message: "" },
  { name: "close alone", first: "close", next: undefined, message: "the pool is closed" },
] as const;
for (const c of sameTurn) {
  test(`warm, same turn, ${c.name}: the job never reaches a worker`, async () => {
    ensureGen();
    const { seen, make } = counted();
    const pool = createPoolWith({ size: 1, maxWorkers: 1 }, make);
    try {
      ok(await pool.invoke(SRC, NONE, { deadlineMs: D }));
      assert.equal(seen.sent, 1, "the send counter is not on the workers");
      const ac = new AbortController();
      const calls = [
        pool.invoke(SRC, NONE, { deadlineMs: D, signal: ac.signal }),
        pool.validate(SRC, { signal: ac.signal }),
      ];
      let closing: Promise<void> | undefined;
      for (const step of [c.first, c.next]) {
        if (step === "abort") ac.abort();
        if (step === "close") closing = pool.close();
      }
      for (const out of await Promise.all(calls)) {
        const e = fail(out);
        if (c.message) assert.deepEqual([e.code, e.message], ["unavailable", c.message]);
        else assert.equal(e.code, "timeout");
      }
      assert.equal(seen.sent, 1, "a job was sent to a worker");
      if (!closing) {
        assert.equal(seen.ended, 0, "a worker was ended");
        ok(await pool.invoke(SRC, NONE, { deadlineMs: D }));
      }
      await closing;
    } finally {
      await pool.close();
    }
  });
}

// The hand-over is on the third microtask, the one a call whose load has just settled gets: an abort or a close() before
// it reaches no worker, and one after it finds the job on its worker.
for (const act of ["abort", "close"] as const) {
  test(`warm: ${act} on each microtask after the call meets the hand-over on the third`, async () => {
    ensureGen();
    const sent: number[] = [];
    for (let k = 0; k <= 4; k++) {
      const { seen, make } = counted();
      const pool = createPoolWith({ size: 1, maxWorkers: 1 }, make);
      try {
        ok(await pool.invoke(SRC, NONE, { deadlineMs: D }));
        const ac = new AbortController();
        const call = pool.invoke(SRC, NONE, { deadlineMs: D, signal: ac.signal });
        for (let i = 0; i < k; i++) await undefined;
        if (act === "abort") ac.abort();
        const closing = act === "close" ? pool.close() : undefined;
        const out = await call;
        if (k <= 2) assert.equal(fail(out).code, act === "abort" ? "timeout" : "unavailable");
        await closing;
        sent.push(seen.sent - 1);
      } finally {
        await pool.close();
      }
    }
    assert.deepEqual(sent, [0, 0, 0, 1, 1]);
  });
}

test("warm: a call aborted in its turn gives its place back on the next microtask", async () => {
  const { pool } = await warmRecording({ maxQueue: 0 });
  try {
    const ac = new AbortController();
    const first = pool.invoke(SRC, NONE, { deadlineMs: D, signal: ac.signal });
    ac.abort();
    await undefined;
    ok(await pool.invoke(SRC, NONE, { deadlineMs: D }));
    assert.equal(fail(await first).code, "timeout");
  } finally {
    await pool.close();
  }
});

test("a wasm build loaded while the runner's own load failed is not left counting as cold", async () => {
  const gen = ensureGen();
  let down = true;
  const { make } = counted();
  const bytesOf = async (n: string) => {
    if (down && n.startsWith("js_runner")) throw new Error("the source is down");
    return new Uint8Array(readFileSync(join(gen, n)));
  };
  const pool = createPoolWith({ size: 2, maxQueue: 1, wasm: { bytes: bytesOf } }, make);
  const compile = () => pool.wasmVerbs.compile(fixture("probe"), { recompile: false });
  try {
    fail(await compile());
    await sleep(1000); // the build's own load ends
    down = false;
    ok(await pool.invoke(SRC, NONE, { deadlineMs: D }));
    await compile();
    // Two places are free, so neither call takes one of the queue's; a call that counts as cold would.
    const both = await Promise.all([compile(), compile()]);
    for (const out of both)
      assert.notEqual(!out.ok && out.error.message, "the pool is at capacity");
  } finally {
    await pool.close();
  }
});

test("a worker gets the modules of the load the pool kept, not of one it dropped", async () => {
  const gen = ensureGen();
  const kept = Object.fromEntries(
    await Promise.all(
      Object.keys(integrity).map(
        async (n) => [n, await WebAssembly.compile(readFileSync(join(gen, n)))] as const,
      ),
    ),
  );
  // The first read of the source calls the pool again. That inner load answers late, with a map no worker can be sent.
  const dropped: Record<string, WebAssembly.Module> = { ...kept };
  let answered!: () => void;
  const late = new Promise<void>((r) => (answered = r));
  // biome-ignore lint/suspicious/noThenProperty: a source may hand over a thenable, and that is what answers late here.
  Object.defineProperty(dropped, "then", {
    configurable: true,
    value: (resolve: (v: unknown) => void) => {
      setTimeout(() => {
        Reflect.deleteProperty(dropped, "then");
        resolve(dropped);
        answered();
      }, 20);
    },
  });
  let reads = 0;
  const source = {
    get modules() {
      if (reads++ > 0) return dropped;
      void pool.invoke(SRC, NONE, { deadlineMs: D });
      return kept;
    },
  };
  const { make } = counted();
  const pool = createPoolWith({ size: 1, maxQueue: 0, wasm: source }, make);
  try {
    fail(await pool.invoke(SRC, NONE, { deadlineMs: D }));
    await late;
    await sleep(5);
    assert.ok(reads > 1, "the source was not read again");
    Object.defineProperty(dropped, "js_runner.core.wasm", {
      enumerable: true,
      get() {
        throw new Error("the dropped map was sent");
      },
    });
    ok(await pool.invoke(SRC, NONE, { deadlineMs: D }));
  } finally {
    await pool.close();
  }
});

test("a build is ready only with the modules get() serves", async () => {
  const gen = ensureGen();
  let fetched = false;
  let inner: Promise<unknown> | undefined;
  const lazy = lazyModules(
    {
      // The first fetch asks for the build again and then fails: the inner load succeeds, but get() kept the outer one.
      bytes: async (n: string) => {
        if (!fetched) {
          fetched = true;
          inner = lazy.get();
          throw new Error("the source is down");
        }
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
    wasmRunner,
  );
  await assert.rejects(lazy.get(), /the source is down/);
  await inner;
  assert.ok(lazy.ready() === undefined, "ready with modules of a load that get() dropped");
  const mods = await lazy.get();
  assert.ok(lazy.ready() === mods, "ready() and get() give different modules");
});

test("default size is 4, lowered by maxWorkers alone and never over an explicit size", async () => {
  const table: [PoolOptions, number, number][] = [
    [{}, 4, 9],
    [{ maxWorkers: 0 }, 2, 2],
    [{ maxWorkers: 1 }, 2, 2],
    [{ maxWorkers: 2 }, 2, 2],
    [{ maxWorkers: 3 }, 3, 3],
    [{ maxWorkers: 3.5 }, 3, 3.5], // a fractional size would have the refill start a slot that does not exist
    [{ maxWorkers: 4 }, 4, 4],
    [{ maxWorkers: 16 }, 4, 16],
    [{ size: 1 }, 1, 9],
    [{ size: 2 }, 2, 9],
    [{ size: 8 }, 8, 9],
    [{ size: 12 }, 12, 12],
    [{ size: 4, maxWorkers: 2 }, 4, 4],
  ];
  ensureGen();
  const got: [PoolOptions, number, number][] = [];
  for (const [opts] of table) {
    const rec = recorder();
    await createPoolWith(opts, rec.make).close();
    got.push([opts, rec.options?.size ?? 0, rec.options?.maxWorkers ?? 0]);
  }
  assert.deepEqual(got, table);
});

test("maxRunningPerKey is checked against the default size", async () => {
  ensureGen();
  await createPoolWith({ maxRunningPerKey: 4 }, createScheduler).close();
  for (const opts of [{ maxRunningPerKey: 5 }, { maxWorkers: 3, maxRunningPerKey: 4 }])
    assert.throws(() => createPoolWith(opts, createScheduler), RangeError);
});

test("at the defaults one tenant runs three calls at once, and another tenant still runs", async () => {
  ensureGen();
  const pool = createPoolWith({}, createScheduler);
  const stop = [0, 1, 2, 3].map(() => new AbortController());
  const started: number[] = [];
  let three!: () => void;
  const running = new Promise<void>((r) => (three = r));
  const spin = (i: number) =>
    pool.invoke(verb("log('up'); while (true) {}"), NONE, {
      deadlineMs: D,
      signal: stop[i]?.signal,
      tree: { token: `spin-${i}`, tenant: "a".repeat(16), nested: false },
      onLog: () => {
        started.push(i);
        if (started.length === 3) three();
      },
    });
  let spins: ReturnType<typeof spin>[] = [];
  try {
    spins = [0, 1, 2, 3].map(spin);
    assert.notEqual(
      await within(running, 8000),
      PENDING,
      `three calls of one tenant did not run at once: ${started.length} started`,
    );
    const other = await within(
      pool.invoke(verb("return 'b'"), NONE, {
        deadlineMs: D,
        tree: { token: "other", tenant: "b".repeat(16), nested: false },
      }),
      8000,
    );
    assert.notEqual(other, PENDING, "a second tenant's call found no place");
    assert.equal(text(ok(other as Exclude<typeof other, symbol>)), "b");
    await sleep(100);
    assert.deepEqual([...started].sort(), [0, 1, 2], "the fourth call of the tenant did not wait");
  } finally {
    // The queued call first, so no freed place starts it.
    for (const ac of stop.reverse()) ac.abort();
    await Promise.all(spins);
    await pool.close();
  }
});
