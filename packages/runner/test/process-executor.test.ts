// The process executor (ADR 0024 sections 2, 3, 8 and 9; ADR 0023 sections 1 and 5; slice 7, task 5, tests 7e.01 to 7e.17).
// The pure tests drive createProcessFactory with a fake Spawned and a fake clock: the test writes the child's stdout and
// stderr, ends it, and reads what the host wrote and signalled. 7e.L01 and 7e.L02 are B2: real children through the real
// limit shell in skip mode, one at a time, ended in finally by group SIGKILL. 7e.L03 is B3 (RESTACT_PROOF_LIVE=1): the
// orchestrator runs it, not an agent.
//
// The seams these tests need on createProcessFactory beyond the plan's interface. The names are the test engineer's; the
// implementer may rename them here, in one place (setup and realFactory):
//   spawn?(spec: SpawnSpec): Spawned               stands in for spawnChild; the executor adds the factory's precompile to the spec
//   identify?(sp, helloPid): Promise<Found|undefined>  stands in for the host's /proc read (readProcEntries); undefined is proof-identity
//   maxTicks?, memoryCeiling?                       the wire job's two pool-level fields (WorkerJob has neither)
// The executor reads two members of Spawned that main does not have yet: onStderr(fn) for each stderr chunk, and
// release() (#425). src/node/process/executor.ts and src/process/oom.ts are loaded inside each test, so a missing module
// fails that test and not the file.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Reply } from "../src/dispatch.ts";
import type { PendingEvent } from "../src/events.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { createChildChannel } from "../src/process/channel.ts";
import { encodeCall, encodeHello, PROTOCOL_VERSION, type WireJob } from "../src/process/frames.ts";
import type { Refusal } from "../src/process/refusals.ts";
import type { Precompile } from "../src/process/shell.ts";
import type { Executor, ExecutorExit, WorkerJob } from "../src/scheduler.ts";
import { fakeClock, fakeSpawned, micro, tick } from "./process-helpers.ts";
import { hostFacts, LINUX, reapAll, sleep } from "./process-proof-helpers.ts";

type Found = { pid: number; startTime: bigint };
type Running = { slot: number; spawned: Spawned; helloPid: number; found: Found };
type Verdict = { counted: boolean; why?: string; fallbackAt?: number };
type Preset = {
  beforeStart?(slot: number): Refusal | undefined;
  afterHello?(c: Running): Promise<Refusal | undefined>;
  end?(c: Running): Promise<Verdict>;
  blocked?(): { message: string; fix: string } | undefined;
};
type Ctx = { clk: ReturnType<typeof fakeClock>; fake: ReturnType<typeof fakeSpawned> };
type Step = (n: number, ctx: Ctx) => Promise<Verdict> | Verdict;

// Three different numbers, so an implementation that names the wrong one fails: the spawned process, the pid the child
// says in its hello (its own namespace's) and the process the host's /proc read found.
const SP_PID = 5000;
const HELLO_PID = 7;
const FOUND: Found = { pid: 5001, startTime: 424_242n };
const SLOT = 3;
const MAX_TICKS = 1234;
const CEILING = 33_554_432;
const DATA = 1_073_741_824;
const MAX_FRAME = 67_108_864;
const MAX_OUTPUT = 67_108_850;

const defer = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const NEVER = (): Promise<never> => new Promise<never>(() => {});
const watch = <T>(p: Promise<T>) => {
  const w = { done: false, value: undefined as T | undefined };
  void p.then((v) => {
    w.done = true;
    w.value = v;
  });
  return w;
};
const fail = (why: string): Verdict => ({ counted: false, why });
const COUNT: Verdict = { counted: true };

const specFor = (host: Awaited<ReturnType<typeof hostFacts>>): SpawnSpec => ({
  launcher: { prefix: [], node: host.node, root: host.root },
  host,
  mode: "skip",
  dataBytes: DATA,
  extraDescriptor: false,
});

type Setup = Awaited<ReturnType<typeof setup>>;

// One executor over a fake child. steps scripts the preset's end: attempt n runs steps[min(n, last)]. calls records the
// start of each attempt, and maxRunning how many ran at once.
async function setup(
  o: {
    preset?: Preset;
    steps?: Step[];
    identify?: () => Promise<Found | undefined>;
    precompile?: Precompile;
  } = {},
) {
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const clk = fakeClock();
  const order: string[] = [];
  const fake = fakeSpawned({ now: clk.now, pid: SP_PID, log: (s) => order.push(s) });
  const ctx: Ctx = { clk, fake };
  const events: PendingEvent[] = [];
  const spawns: SpawnSpec[] = [];
  const specSlots: number[] = [];
  const identCalls: { sp: Spawned; helloPid: number }[] = [];
  const calls: { at: number; exitedAtStart: boolean }[] = [];
  const run = { running: 0, max: 0 };
  const preset: Preset = { ...(o.preset ?? {}) };
  const steps = o.steps;
  if (steps !== undefined) {
    preset.end = (_c: Running): Promise<Verdict> => {
      const n = calls.length;
      calls.push({ at: clk.now(), exitedAtStart: fake.hasExited() });
      run.running += 1;
      run.max = Math.max(run.max, run.running);
      const p = Promise.resolve().then(() =>
        (steps[Math.min(n, steps.length - 1)] as Step)(n, ctx),
      );
      const done = (): void => {
        run.running -= 1;
      };
      p.then(done, done);
      return p;
    };
  }
  const factory = createProcessFactory({
    spec: (slot: number): SpawnSpec => {
      specSlots.push(slot);
      return specFor(host);
    },
    pin: host.pin,
    integrity: host.integrity,
    preset,
    precompile: o.precompile ?? "none",
    maxTicks: MAX_TICKS,
    memoryCeiling: CEILING,
    emit: (e: PendingEvent) => void events.push(e),
    clock: clk.clock,
    spawn: (s: SpawnSpec): Spawned => {
      spawns.push(s);
      return fake.sp as unknown as Spawned;
    },
    identify: async (sp: Spawned, helloPid: number): Promise<Found | undefined> => {
      identCalls.push({ sp, helloPid });
      return o.identify === undefined ? FOUND : o.identify();
    },
  });
  const exec: Executor = factory.start(SLOT);
  const exits: ExecutorExit[] = [];
  exec.onExit((e: ExecutorExit) => void exits.push(e));
  const messages: unknown[] = [];
  exec.onMessage((m: unknown) => void messages.push(m));
  const ready = watch(exec.ready);
  const ended = watch(exec.ended);
  // The scheduler reads lost as an own property of the executor; a prototype getter is ignored.
  assert.ok(Object.hasOwn(exec, "lost"), "the executor owns its loss as an own property");
  const lost = watch(exec.lost as Promise<{ pid: number }>);
  const hello = (h: { pin?: string } = {}): void =>
    fake.stdout(
      encodeHello({
        version: PROTOCOL_VERSION,
        pid: HELLO_PID,
        pin: h.pin ?? host.pin,
        integrity: host.integrity,
      }),
    );
  const becomeReady = async (): Promise<void> => {
    hello();
    await micro();
    assert.equal(ready.done, true, "ready after the hello and the identity read");
  };
  return {
    host,
    clk,
    fake,
    order,
    events,
    spawns,
    specSlots,
    identCalls,
    calls,
    run,
    exec,
    exits,
    messages,
    ready,
    ended,
    lost,
    hello,
    becomeReady,
  };
}

const rerunEvents = (t: Setup) => t.events.filter((e) => e.kind === "end-rerun");
const times = (t: Setup) => t.calls.map((c) => c.at);

// ---- 7e.01 to 7e.04: the start ------------------------------------------------------------------------------------

test("7e.01 ready follows the hello, the identity read and afterHello; send writes one job frame in wire form with no mods", async () => {
  const gate = defer<Found | undefined>();
  const after = defer<Refusal | undefined>();
  const afterCalls: Running[] = [];
  const t = await setup({
    precompile: "js",
    identify: () => gate.promise,
    preset: {
      afterHello: (c: Running) => {
        afterCalls.push(c);
        return after.promise;
      },
    },
  });
  assert.equal(t.exec.reusable, false, "a child serves one job");
  assert.deepEqual(t.specSlots, [SLOT], "the factory asks for the spec of the slot it starts");
  assert.equal(t.spawns.length, 1, "the child was spawned through the seam");
  assert.equal(t.spawns[0]?.precompile, "js", "the factory's precompile reaches the spawn");

  // The scheduler may send before ready. Nothing reaches an unidentified child.
  const mod = new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0));
  const job: WorkerJob = {
    kind: "run",
    source: "function invoke(i) { return i; }",
    input: Uint8Array.of(1, 2, 3),
    http: true,
    heapBytes: 4_194_304,
    log: true,
    ms: 12_345,
    wasm: {
      op: "run",
      mods: { m: mod },
      cap: 2_097_152,
      bytes: Uint8Array.of(9, 8),
      recompile: false,
      call: { expectedSha256: "ab".repeat(32), fuel: 1000, memoryBytes: 65_536 },
    },
  };
  t.exec.send(job);
  await micro();
  assert.equal(t.fake.writes.length, 0, "no job before the hello");

  t.hello();
  await micro();
  assert.equal(t.identCalls.length, 1, "the identity read ran once");
  assert.equal(t.identCalls[0]?.helloPid, HELLO_PID, "the read is by the hello's pid");
  assert.equal(t.identCalls[0]?.sp, t.fake.sp);
  assert.equal(t.ready.done, false, "ready waits for the identity read");
  assert.equal(afterCalls.length, 0, "afterHello waits for the identity read");
  assert.equal(t.fake.writes.length, 0, "no job before the identity read");

  gate.resolve(FOUND);
  await micro();
  assert.equal(afterCalls.length, 1);
  assert.equal(afterCalls[0]?.slot, SLOT);
  assert.equal(afterCalls[0]?.spawned, t.fake.sp);
  assert.equal(afterCalls[0]?.helloPid, HELLO_PID);
  assert.deepEqual(afterCalls[0]?.found, FOUND);
  assert.equal(t.ready.done, false, "ready waits for afterHello");
  assert.equal(t.fake.writes.length, 0, "no job before afterHello is done");

  after.resolve(undefined);
  await micro();
  assert.equal(t.ready.done, true);
  assert.deepEqual(t.exits, []);

  const all = new Uint8Array(t.fake.writes.reduce((n, w) => n + w.length, 0));
  let at = 0;
  for (const w of t.fake.writes) {
    all.set(w, at);
    at += w.length;
  }
  const ch = createChildChannel();
  ch.push(all);
  const r = ch.next({ k: "job" });
  assert.equal(r.k, "job", "the queued job is written once ready");
  const w = (r as { job: WireJob }).job;
  assert.equal(w.kind, "run");
  assert.equal(w.source, job.source);
  assert.deepEqual(Array.from(w.input as Uint8Array), [1, 2, 3]);
  assert.equal(w.http, true);
  assert.equal(w.heapBytes, 4_194_304);
  assert.equal(w.log, true);
  assert.equal(w.ms, 12_345);
  assert.equal(w.maxTicks, MAX_TICKS, "maxTicks is the factory's");
  assert.equal(w.wasm?.op, "run");
  assert.equal(w.wasm?.cap, 2_097_152);
  assert.equal(w.wasm?.memoryCeiling, CEILING, "memoryCeiling is the factory's");
  assert.deepEqual(Array.from(w.wasm?.bytes as Uint8Array), [9, 8]);
  assert.equal(w.wasm?.recompile, false);
  assert.deepEqual(
    { ...w.wasm?.call },
    {
      expectedSha256: "ab".repeat(32),
      fuel: 1000,
      memoryBytes: 65_536,
    },
  );
  assert.equal(
    Object.hasOwn(w, "mods") || Object.hasOwn(w.wasm ?? {}, "mods"),
    false,
    "no modules",
  );
  assert.deepEqual(ch.next({ k: "job" }), { k: "more" }, "one frame, nothing after it");
});

test("7e.02 a hello with another pin is one not-started exit, kills the group once, never reads an identity and is never ready", async () => {
  const t = await setup();
  t.hello({ pin: "c".repeat(64) });
  await micro();
  assert.deepEqual(t.exits, [{ cause: "exit", start: { classification: "runner-pin" } }]);
  assert.equal(t.fake.kills.length, 1, "the group is killed once");
  assert.equal(t.identCalls.length, 0, "a refused hello is never identified");
  await t.clk.advance(60_000);
  assert.equal(t.exits.length, 1, "the start window does not report a second time");
  assert.equal(t.ready.done, false, "ready never resolves after a failed start");
});

test("7e.03 the limit shell's reach-host-environ line before any hello is a reach start failure", async () => {
  const t = await setup();
  t.fake.stderr(
    Buffer.from(
      "restact-limit/1 refuse host-environ pid=" + String(t.host.pid) + "\nrestact-limit/1 end 1\n",
    ),
  );
  t.fake.exit(3, null);
  await micro();
  assert.deepEqual(t.exits, [
    { cause: "exit", start: { classification: "reach-host-environ", reach: true } },
  ]);
  assert.equal(t.ready.done, false);
  assert.equal(t.identCalls.length, 0);
});

test("7e.04 beforeStart refusing the slot (uid-range-busy) spawns nothing and fails the start with that code", async () => {
  const asked: number[] = [];
  const t = await setup({
    preset: {
      beforeStart: (slot: number) => {
        asked.push(slot);
        return { code: "uid-range-busy", values: { ids: "1", pids: "2" } } as unknown as Refusal;
      },
    },
  });
  await micro();
  assert.deepEqual(asked, [SLOT], "beforeStart is asked for the slot being started");
  assert.equal(t.spawns.length, 0, "no child starts on a busy slot");
  assert.equal(t.fake.kills.length, 0);
  assert.deepEqual(t.exits, [{ cause: "exit", start: { classification: "uid-range-busy" } }]);
  assert.equal(t.ready.done, false);
});

// ---- 7e.05 to 7e.09: the end and the loss -------------------------------------------------------------------------

test("7e.05 with no preset end the end is one group SIGKILL and the exit; lost comes 1 s after the kill, after a poll turn", async () => {
  // The exit comes: ended, and no loss later.
  {
    const t = await setup();
    await t.becomeReady();
    t.exec.end();
    await micro();
    assert.equal(t.fake.kills.length, 1, "end() sends one group SIGKILL");
    assert.equal(t.ended.done, false, "the signal is not the end; the exit is");
    t.fake.exit(null, "SIGKILL");
    await micro();
    assert.equal(t.ended.done, true);
    await t.clk.advance(5000);
    await tick();
    await tick();
    assert.equal(t.lost.done, false, "an ended child is never lost");
    assert.equal(t.fake.kills.length, 1, "no signal after the exit");
    assert.equal(t.fake.kills.filter((k) => k.afterExit).length, 0);
    assert.deepEqual(t.exits, [], "an end the scheduler asked for is not an unasked exit");
  }
  // No exit: lost 1,000 ms after the kill, not before, and only after a turn of the event loop.
  {
    const t = await setup();
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(999);
    await tick();
    await tick();
    assert.equal(t.lost.done, false, "not lost 999 ms after the kill");
    await t.clk.advance(1);
    assert.equal(t.lost.done, false, "the check waits for a poll turn (setImmediate)");
    await tick();
    await tick();
    assert.equal(t.lost.done, true, "lost 1,000 ms after the kill");
    assert.deepEqual(
      t.lost.value,
      { pid: FOUND.pid },
      "the pid is the host's read, not the hello's",
    );
    assert.equal(t.ended.done, false);
    assert.equal(t.fake.kills.length, 1);
  }
  // The exit is queued in the same turn as the timer: the poll turn reads it, and the child is not lost.
  {
    const t = await setup();
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(999);
    const turn = t.clk.advance(1);
    t.fake.exit(null, "SIGKILL"); // same macrotask as the timer
    await turn;
    await tick();
    await tick();
    await tick();
    assert.equal(t.lost.done, false, "an exit seen at the poll turn is not a loss");
    assert.equal(t.ended.done, true);
    assert.equal(t.fake.kills.filter((k) => k.afterExit).length, 0);
  }
});

test("7e.06 a preset end that is not counted is rerun at once, then after 1 s doubling to 30 s, one attempt at a time, each rerun an end-rerun event", async () => {
  // Four failures at once, then a count: attempts at 0, 0, 1,000, 3,000 and 7,000 ms.
  {
    const t = await setup({
      steps: [
        (_n: number, c: Ctx) => {
          c.fake.exit(1, null); // the child is gone, so no group signal is ever due
          return fail("w0");
        },
        () => fail("w1"),
        () => fail("w2"),
        () => fail("w3"),
        () => COUNT,
      ],
    });
    await t.becomeReady();
    t.exec.end();
    await micro(); // let the first attempt start before time moves
    await t.clk.advance(6999);
    assert.deepEqual(times(t), [0, 0, 1000, 3000], "the gaps are 0, 1 s, 2 s");
    assert.equal(t.ended.done, false, "no attempt has counted");
    await t.clk.advance(1);
    assert.deepEqual(times(t), [0, 0, 1000, 3000, 7000], "the fourth gap is 4 s");
    assert.equal(t.ended.done, true, "the exit is seen and an attempt counted");
    assert.deepEqual(
      rerunEvents(t).map((e) => [e.slot, e.classification]),
      [
        [SLOT, "w0"],
        [SLOT, "w1"],
        [SLOT, "w2"],
        [SLOT, "w3"],
      ],
      "one end-rerun event a rerun, classified by the attempt's why",
    );
    assert.equal(t.run.max, 1, "one end at a time");
    assert.equal(t.fake.kills.length, 0, "an exited child is never signalled");
    await t.clk.advance(100_000);
    assert.equal(t.calls.length, 5, "a counted end is not run again");
  }
  // Eight failures: the gaps double to 30 s and stay there.
  {
    const t = await setup({
      steps: [
        (_n: number, c: Ctx) => {
          c.fake.exit(1, null);
          return fail("f");
        },
        ...Array.from({ length: 7 }, () => () => fail("f")),
        () => COUNT,
      ],
    });
    await t.becomeReady();
    t.exec.end();
    await micro(); // let the first attempt start before time moves
    await t.clk.advance(91_000);
    assert.deepEqual(
      times(t),
      [0, 0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000],
      "1 s, 2 s, 4 s, 8 s, 16 s, then 30 s twice",
    );
    assert.equal(rerunEvents(t).length, 8);
    assert.equal(t.ended.done, true);
    assert.equal(t.run.max, 1);
  }
  // An attempt still pending at 10,000 ms is not counted, and a late answer from it does not count either.
  {
    const first = defer<Verdict>();
    const t = await setup({
      steps: [
        (_n: number, c: Ctx) => {
          c.fake.exit(1, null);
          return first.promise;
        },
        () => NEVER(),
        () => fail("f"),
        () => COUNT,
      ],
    });
    await t.becomeReady();
    t.exec.end();
    await micro(); // let the first attempt start before time moves
    await t.clk.advance(9999);
    assert.deepEqual(times(t), [0], "the attempt has 10 s");
    await t.clk.advance(1);
    assert.deepEqual(times(t), [0, 10_000], "at 10 s the next attempt starts at once");
    await t.clk.advance(2000);
    first.resolve(COUNT); // late: this attempt was given up on
    await micro();
    assert.equal(t.ended.done, false, "a late count from an abandoned attempt is not a count");
    await t.clk.advance(10_999);
    assert.deepEqual(times(t), [0, 10_000, 21_000], "the second gap is 1 s after the 10 s limit");
    assert.equal(t.ended.done, false);
    await t.clk.advance(2000);
    assert.deepEqual(times(t), [0, 10_000, 21_000, 23_000], "then 2 s after a quick failure");
    assert.equal(t.ended.done, true);
    assert.equal(rerunEvents(t).length, 3);
  }
});

test("7e.07 an exit nobody asked for gets the preset end at once, and the slot's end waits for it to count", async () => {
  const attempt = defer<Verdict>();
  const t = await setup({ steps: [() => attempt.promise] });
  await t.becomeReady();
  t.fake.exit(1, null);
  await micro();
  assert.equal(t.exits.length, 1, "one unasked exit is reported");
  assert.equal(t.exits[0]?.cause, "exit");
  assert.equal(t.calls.length, 1, "the end ran without end() being called");
  assert.equal(t.calls[0]?.at, 0, "at once");
  assert.equal(t.ended.done, false, "the exit alone does not free the slot");
  await t.clk.advance(500);
  assert.equal(t.ended.done, false);
  assert.equal(t.calls.length, 1, "one end at a time");
  attempt.resolve(COUNT);
  await micro();
  assert.equal(t.ended.done, true, "ended follows the counted attempt");
  assert.equal(t.exits.length, 1);
});

test("7e.07 with no preset end an unasked exit is the end, and nothing is signalled after it", async () => {
  const t = await setup();
  await t.becomeReady();
  t.fake.exit(1, null);
  await micro();
  assert.equal(t.exits.length, 1);
  assert.equal(t.ended.done, true, "the exit is the end when there is no preset end");
  t.exec.end(); // the scheduler's own kill after the exit report
  await t.clk.advance(5000);
  await tick();
  assert.equal(
    t.fake.kills.length,
    0,
    "no group is signalled after the exit: the pid may be another process's",
  );
  assert.equal(t.lost.done, false);
  assert.equal(t.exits.length, 1, "one report");
});

test("7e.08 after a group SIGKILL an attempt that began before the exit does not count, even when it exits 0 late; the next one does", async () => {
  const late = defer<Verdict>();
  const next = defer<Verdict>();
  const t = await setup({
    steps: [
      (_n: number, c: Ctx) => {
        c.fake.sp.killGroup(); // the attempt's own fallback
        return late.promise;
      },
      () => next.promise,
    ],
  });
  await t.becomeReady();
  t.exec.end();
  await micro();
  assert.equal(t.calls.length, 1);
  assert.equal(t.fake.kills.length, 1, "the first attempt sent the group SIGKILL");
  t.fake.exit(null, "SIGKILL");
  await micro();
  late.resolve({ counted: true, fallbackAt: 0 });
  await micro();
  assert.equal(
    t.ended.done,
    false,
    "an attempt begun before the exit does not count after a group SIGKILL",
  );
  assert.equal(t.calls.length, 2, "it is run again at once");
  assert.equal(t.calls[1]?.exitedAtStart, true, "the second attempt began after the exit");
  assert.equal(rerunEvents(t).length, 1);
  next.resolve(COUNT);
  await micro();
  assert.equal(t.ended.done, true, "an attempt begun after the exit counts");
  assert.equal(t.fake.kills.filter((k) => k.afterExit).length, 0, "no signal after the exit");
});

test("7e.09 release() is called once, after the exit and the counted end (#425)", async () => {
  // No preset end: the exit is the end.
  {
    const t = await setup();
    await t.becomeReady();
    t.exec.end();
    await micro();
    assert.equal(t.fake.releases(), 0, "not before the exit");
    t.fake.exit(null, "SIGKILL");
    await micro();
    assert.equal(t.ended.done, true);
    assert.equal(t.fake.releases(), 1);
    assert.ok(t.order.indexOf("exit") < t.order.indexOf("release"), "release came after the exit");
    await t.clk.advance(60_000);
    assert.equal(t.fake.releases(), 1, "once");
  }
  // A preset end: the exit alone does not release.
  {
    const attempt = defer<Verdict>();
    const t = await setup({ steps: [() => attempt.promise] });
    await t.becomeReady();
    t.exec.end();
    await micro();
    t.fake.exit(null, "SIGKILL");
    await micro();
    assert.equal(t.fake.releases(), 0, "the exit is seen but the end has not counted");
    attempt.resolve(COUNT);
    await micro();
    assert.equal(t.ended.done, true);
    assert.equal(t.fake.releases(), 1);
    assert.ok(t.order.lastIndexOf("release") > t.order.indexOf("exit"));
    await t.clk.advance(60_000);
    assert.equal(t.fake.releases(), 1, "once");
  }
});

// ---- 7e.10 to 7e.14: V8's out-of-memory line (pure) ---------------------------------------------------------------

const enc = new TextEncoder();
const LINE = "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory";
const loadOom = () => import("../src/process/oom.ts");
// Whole lines of w that add up to exactly n bytes (n at least 3).
function filler(n: number): string {
  let out = "";
  while (n - out.length > 170) out += "w".repeat(169) + "\n";
  const rest = n - out.length;
  return out + "w".repeat(rest - 1) + "\n";
}
async function scan(parts: readonly Uint8Array[]): Promise<boolean> {
  const s = (await loadOom()).createOomScanner();
  for (const p of parts) s.push(p);
  return s.seen as boolean;
}
const chunked = (b: Uint8Array, size: number): Uint8Array[] => {
  const out: Uint8Array[] = [];
  for (let at = 0; at < b.length; at += size) out.push(b.slice(at, at + size));
  return out;
};

test("7e.10 the line split across chunks and across the 4,096-byte head is seen, wherever the split falls", async () => {
  const head = filler(4080);
  const all = enc.encode(head + LINE + "\n" + filler(4200 - 4080 - LINE.length - 1));
  assert.equal(all.length, 4200);
  const s = (await loadOom()).createOomScanner();
  assert.equal(s.seen, false, "nothing seen before any chunk");
  s.push(all.slice(0, 4090));
  assert.equal(s.seen, false, "ten bytes of the marker are not a line");
  s.push(all.slice(4090));
  assert.equal(s.seen, true, "split at byte 4,090");
  // The head the host keeps is 4,096 bytes; the scanner reads past it.
  assert.equal(await scan([all.slice(0, 4096)]), false, "the head alone ends inside the line");
  assert.equal(await scan([all]), true, "one chunk");
  for (let cut = 4079; cut <= 4081 + LINE.length; cut++) {
    assert.equal(await scan([all.slice(0, cut), all.slice(cut)]), true, "split at " + String(cut));
  }
  assert.equal(
    await scan([enc.encode(head + "FATAL ERROR: out of memory")]),
    true,
    "a last line with no newline",
  );
});

test("7e.11 the Zone form '# Fatal process out of memory: Zone' is seen", async () => {
  const all = enc.encode(filler(300) + "# Fatal process out of memory: Zone\n" + filler(50));
  assert.equal(await scan([all]), true);
  assert.equal(await scan(chunked(all, 7)), true);
  assert.equal(await scan(chunked(all, 1)), true);
});

test("7e.12 a FATAL ERROR line that says something else, or whose words are on another line, is not seen", async () => {
  for (const text of [
    "FATAL ERROR: something else\n",
    "FATAL ERROR: something else\nout of memory\n",
    "# Fatal error in , line 0\nout of memory\n",
    "out of memory\nFATAL ERROR: x\n",
    "# fatal process out of memory\n",
    "fatal error: out of memory\n",
  ]) {
    assert.equal(await scan([enc.encode(text)]), false, JSON.stringify(text));
    assert.equal(
      await scan(chunked(enc.encode(text), 1)),
      false,
      "1-byte chunks: " + JSON.stringify(text),
    );
  }
});

test("7e.13 a marker that is not at a line start is not seen, whatever the chunking", async () => {
  for (const text of [
    "x FATAL ERROR: out of memory\n",
    "abcdefgFATAL ERROR: out of memory\n",
    "log: # Fatal process out of memory: Zone\n",
    " FATAL ERROR: out of memory\n",
  ]) {
    for (const size of [1, 7, 4096]) {
      // A chunk that begins where the marker does is not a line start.
      assert.equal(
        await scan(chunked(enc.encode(text), size)),
        false,
        JSON.stringify(text) + " in chunks of " + String(size),
      );
    }
  }
  // After a newline the marker is a line start, even when the newline is the last byte of a chunk.
  assert.equal(await scan(chunked(enc.encode("ok\nFATAL ERROR: out of memory\n"), 3)), true);
});

test("7e.14 a 100,000-byte FATAL ERROR line is seen in 1-byte, 7-byte and 64 KiB chunks, and the scanner holds at most 16 bytes between chunks", async () => {
  const mid = 100_000 - "FATAL ERROR: ".length - "out of memory".length;
  const line = "FATAL ERROR: " + "a".repeat(mid) + "out of memory";
  assert.equal(line.length, 100_000);
  for (const [name, text, want] of [
    ["ends with the words", line, true],
    ["ends with the words and a newline", line + "\n", true],
    ["ends one letter short", line.slice(0, -1) + "x", false],
    ["starts one byte late", "x" + line, false],
  ] as const) {
    for (const size of [1, 7, 65_536]) {
      const s = (await loadOom()).createOomScanner();
      assert.equal(typeof s.held, "number", "the scanner reports its held bytes (test only)");
      let most = 0;
      for (const c of chunked(enc.encode(text), size)) {
        s.push(c);
        most = Math.max(most, s.held as number);
      }
      assert.equal(s.seen, want, name + " in chunks of " + String(size));
      assert.ok(
        most <= 16,
        name + " in chunks of " + String(size) + " held " + String(most) + " bytes",
      );
    }
  }
});

// ---- 7e.15, 7e.16: a reply over the cap, and an out-of-memory exit ------------------------------------------------

test("7e.15 a reply over the frame cap reaches the child as the host result; one at the cap goes through", async () => {
  const t = await setup();
  await t.becomeReady();
  const call = encodeCall(7, "compose", "invoke", ["k", new Uint8Array(0)]);
  assert.ok(call.ok);
  t.fake.stdout((call as { bytes: Uint8Array }).bytes);
  await micro();
  assert.equal(t.messages.length, 1, "the call reached the scheduler");
  assert.equal((t.messages[0] as { t: string; id: number }).t, "bridge");
  assert.equal((t.messages[0] as { id: number }).id, 7);

  const lastReply = (): Reply => {
    const frame = t.fake.writes.at(-1) as Uint8Array;
    const ch = createChildChannel();
    ch.push(frame);
    const r = ch.next({ k: "result", id: 7, iface: "compose", fn: "invoke" });
    assert.equal(r.k, "result", "the child reads a result frame, got " + JSON.stringify(r));
    return (r as { reply: Reply }).reply;
  };
  t.exec.reply(7, { k: "ok", v: new Uint8Array(MAX_OUTPUT + 1) });
  assert.deepEqual(lastReply(), { k: "host" }, "over the cap the import fails with host");
  assert.ok(
    (t.fake.writes.at(-1) as Uint8Array).length < MAX_FRAME,
    "the oversize frame is not written",
  );

  // The cap is the frame's: a result of MAX_OUTPUT bytes fills it exactly.
  const t2 = await setup();
  await t2.becomeReady();
  t2.fake.stdout((call as { bytes: Uint8Array }).bytes);
  await micro();
  t2.exec.reply(7, { k: "ok", v: new Uint8Array(MAX_OUTPUT) });
  const frame = t2.fake.writes.at(-1) as Uint8Array;
  assert.equal(frame.length, MAX_FRAME, "a result at the cap is written whole");
  const ch = createChildChannel();
  ch.push(frame);
  const r = ch.next({ k: "result", id: 7, iface: "compose", fn: "invoke" });
  assert.equal((r as { reply: Reply }).reply.k, "ok");
});

test("7e.16 an exit after V8's out-of-memory line reports oom, wherever the line falls and whatever the status; a plain abort does not", async () => {
  const marker = Buffer.from(LINE + "\n");
  // The line follows more than 4,096 bytes of other output, split across two chunks, and the status is a clean 0.
  {
    const t = await setup();
    await t.becomeReady();
    t.fake.stderr(Buffer.from(filler(5000)));
    t.fake.stderr(marker.subarray(0, 20));
    t.fake.stderr(marker.subarray(20));
    t.fake.exit(0, null);
    await micro();
    assert.equal(t.exits.length, 1);
    assert.equal(t.exits[0]?.cause, "exit");
    assert.equal(t.exits[0]?.oom, true, "oom comes from the line, not the status");
  }
  // An abort status with no line is no out-of-memory.
  {
    const t = await setup();
    await t.becomeReady();
    t.fake.stderr(Buffer.from("node: something failed\n"));
    t.fake.exit(null, "SIGABRT");
    await micro();
    assert.equal(t.exits.length, 1);
    assert.equal(t.exits[0]?.cause, "exit");
    assert.notEqual(t.exits[0]?.oom, true);
    assert.equal(Object.hasOwn(t.exits[0] as object, "oom"), false);
  }
  // The line in the middle of a line is no out-of-memory (a verb can only forge its own call's code, but not by accident).
  {
    const t = await setup();
    await t.becomeReady();
    t.fake.stderr(Buffer.from("user text " + LINE + "\n"));
    t.fake.exit(134, null);
    await micro();
    assert.notEqual(t.exits[0]?.oom, true);
  }
});

// ---- 7e.17: ended or lost always settles --------------------------------------------------------------------------

// The scheduler's contract (src/scheduler.ts, Executor.lost): lost or ended settles within a bound after end() and after
// any exit. A wrong implementation that waits on a hung preset end, or on an end that never counts, settles neither.
async function bounded(t: Setup, ms = 15_000): Promise<void> {
  await micro();
  for (let at = 0; at < ms; at += 1000) {
    await t.clk.advance(1000);
    await tick();
  }
  await tick();
}
function oneOf(t: Setup, name: string, want: "ended" | "lost", pid = true): void {
  const got = "ended " + String(t.ended.done) + ", lost " + String(t.lost.done);
  assert.equal(
    Number(t.ended.done) + Number(t.lost.done),
    1,
    name + ": exactly one settled (" + got + ")",
  );
  assert.equal(t[want].done, true, name + ": expected " + want + " (" + got + ")");
  if (want === "lost") {
    const v = t.lost.value as { pid: number };
    if (pid) assert.deepEqual(v, { pid: FOUND.pid }, name + ": lost names the host's pid");
    else assert.ok(Number.isSafeInteger(v.pid) && v.pid > 0, name + ": lost names a pid");
  }
}
const exitAfter = (t: Setup, ms: number): void => {
  void t.clk.clock.setTimer(ms, () => t.fake.exit(null, "SIGKILL"));
};

test("7e.17 ended or lost settles within a bound on every end path, and lost carries the host's pid", async () => {
  // No preset end, asked: the exit ends it.
  {
    const t = await setup();
    await t.becomeReady();
    exitAfter(t, 200);
    t.exec.end();
    await bounded(t);
    oneOf(t, "no preset end, with an exit", "ended");
  }
  // No preset end, asked, no exit: lost.
  {
    const t = await setup();
    await t.becomeReady();
    t.exec.end();
    await bounded(t);
    oneOf(t, "no preset end, no exit", "lost");
  }
  // A preset end that never settles: with an exit, and with none.
  for (const withExit of [true, false]) {
    const t = await setup({ steps: [() => NEVER()] });
    await t.becomeReady();
    if (withExit) exitAfter(t, 500);
    t.exec.end();
    await bounded(t);
    oneOf(t, "a hung preset end" + (withExit ? ", with an exit" : ", no exit"), "lost");
  }
  // A preset end that never counts: with an exit, and with none.
  for (const withExit of [true, false]) {
    const t = await setup({ steps: [() => fail("never")] });
    await t.becomeReady();
    if (withExit) exitAfter(t, 500);
    t.exec.end();
    await bounded(t);
    oneOf(t, "an end that never counts" + (withExit ? ", with an exit" : ", no exit"), "lost");
  }
  // An exit nobody asked for: an end that never counts is lost; one that counts is ended.
  {
    const t = await setup({ steps: [() => fail("never")] });
    await t.becomeReady();
    t.fake.exit(1, null);
    await bounded(t);
    oneOf(t, "an unasked exit, the end never counts", "lost");
  }
  {
    const t = await setup({ steps: [() => COUNT] });
    await t.becomeReady();
    t.fake.exit(1, null);
    await bounded(t);
    oneOf(t, "an unasked exit, the end counts", "ended");
  }
  // A failed start (the scheduler's contract names it): the child's exit ends it, no exit is a loss.
  {
    const t = await setup();
    t.hello({ pin: "c".repeat(64) });
    await micro();
    exitAfter(t, 100);
    await bounded(t);
    oneOf(t, "a failed start, with an exit", "ended");
  }
  {
    const t = await setup();
    t.hello({ pin: "c".repeat(64) });
    await micro();
    await bounded(t);
    oneOf(t, "a failed start, no exit", "lost", false);
  }
});

// ---- 7e.L01 to 7e.L03: real children -----------------------------------------------------------------------------

type Member = { pid: number; start: string };
// The processes whose group is pgid, with their start times: the group's members are what the end must remove.
function groupMembers(pgid: number): Member[] {
  const out: Member[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync("/proc/" + name + "/stat", "utf8");
    } catch {
      continue;
    }
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(f[2]) === pgid) out.push({ pid: Number(name), start: f[19] as string });
  }
  return out;
}
// A pid is the same process only while its start time is: a reused pid is a different one. A zombie has ended.
function present(m: Member): boolean {
  try {
    const stat = readFileSync("/proc/" + String(m.pid) + "/stat", "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return f[19] === m.start && f[0] !== "Z";
  } catch {
    return false;
  }
}

async function realFactory(
  host: Awaited<ReturnType<typeof hostFacts>>,
  spawned: Spawned[],
  events: PendingEvent[],
) {
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  return createProcessFactory({
    spec: (_slot: number): SpawnSpec => specFor(host),
    pin: host.pin,
    integrity: host.integrity,
    preset: {},
    precompile: "none",
    emit: (e: PendingEvent) => void events.push(e),
    spawn: (s: SpawnSpec): Spawned => {
      const sp = spawnChild(s);
      spawned.push(sp);
      return sp;
    },
  });
}

// A scheduler over the real factory. members[i] is the group of the i-th executor, read once it was ready, when its
// child is alive; served is the executors that were sent a job.
async function realScheduler() {
  const host = await hostFacts();
  const { createScheduler } = await import("../src/scheduler.ts");
  const spawned: Spawned[] = [];
  const events: PendingEvent[] = [];
  const factory = await realFactory(host, spawned, events);
  const execs: Executor[] = [];
  const served: number[] = [];
  const members: Member[][] = [];
  const wrapped = {
    start(slot: number): Executor {
      const e = factory.start(slot) as Executor;
      const i = execs.push(e) - 1;
      void e.ready.then(() => {
        members[i] = groupMembers((spawned[i] as Spawned).pid);
      });
      const send = e.send.bind(e);
      e.send = (j: WorkerJob) => {
        served.push(i);
        send(j);
      };
      return e;
    },
  };
  const sched = createScheduler({ factory: wrapped, size: 1, maxWorkers: 2 });
  return { sched, spawned, events, execs, served, members };
}

type Out = { ok: boolean; value?: Uint8Array; error?: { code: string } };

test("7e.L01 (B2) a JS run through the executor and the scheduler: ok, ended within 1 s, the child's group gone", {
  skip: LINUX,
  timeout: 60_000,
}, async () => {
  const r = await realScheduler();
  try {
    const out = (await r.sched.submit({
      kind: "run",
      source: "function invoke(input) { return input; }",
      input: enc.encode("hi"),
      correlationId: "l01",
      deadlineMs: 20_000,
    })) as Out;
    assert.equal(r.served.length, 1, "one executor was sent the job (the factory was used)");
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(new TextDecoder().decode(out.value), "hi");
    const i = r.served[0] as number;
    const ended = await Promise.race([
      (r.execs[i] as Executor).ended.then(() => true),
      sleep(1000).then(() => false),
    ]);
    assert.equal(ended, true, "ended within 1,000 ms of the outcome");
    const group = r.members[i] ?? [];
    assert.ok(group.length >= 1, "the child's group was read while it ran");
    assert.deepEqual(group.filter(present), [], "no process of the child's group is left");
  } finally {
    await reapAll(r.spawned);
    await r.sched.close();
  }
});

test("7e.L02 (B2) a looping verb with a 2 s deadline times out within 3 s, and the child is gone within 1 s more", {
  skip: LINUX,
  timeout: 60_000,
}, async () => {
  const r = await realScheduler();
  try {
    const t0 = Date.now();
    const out = (await r.sched.submit({
      kind: "run",
      source: "function invoke() { for (;;) {} }",
      input: new Uint8Array(),
      correlationId: "l02",
      deadlineMs: 2000,
    })) as Out;
    const took = Date.now() - t0;
    assert.equal(r.served.length, 1, "one executor was sent the job (the factory was used)");
    assert.equal(out.error?.code, "timeout", JSON.stringify(out));
    assert.ok(took <= 3000, "the timeout came after " + String(took) + " ms");
    const i = r.served[0] as number;
    const ended = await Promise.race([
      (r.execs[i] as Executor).ended.then(() => true),
      sleep(1000).then(() => false),
    ]);
    assert.equal(ended, true, "ended within 1,000 ms of the outcome");
    const group = r.members[i] ?? [];
    assert.ok(group.length >= 1, "the child's group was read while it ran");
    assert.deepEqual(group.filter(present), [], "no process of the child's group is left");
  } finally {
    await reapAll(r.spawned);
    await r.sched.close();
  }
});

const FIXTURE = fileURLToPath(new URL("./fixtures/process/oom.mjs", import.meta.url));
const B3 =
  process.platform !== "linux"
    ? "the process executor runs on Linux only"
    : process.env.RESTACT_PROOF_LIVE === "1"
      ? false
      : "set RESTACT_PROOF_LIVE=1 (B3: the orchestrator runs this, under the scope line)";

test("7e.L03 (B3) a child that fills V8's old space under --max-old-space-size=128 exits with oom: true", {
  skip: B3,
  timeout: 90_000,
}, async () => {
  const host = { ...(await hostFacts()), entry: FIXTURE };
  const spawned: Spawned[] = [];
  const events: PendingEvent[] = [];
  const factory = await realFactory(host, spawned, events);
  const exec: Executor = factory.start(0);
  const exits: ExecutorExit[] = [];
  exec.onExit((e: ExecutorExit) => void exits.push(e));
  try {
    const up = await Promise.race([exec.ready.then(() => true), sleep(15_000).then(() => false)]);
    assert.equal(
      up,
      true,
      "the fixture said hello and was identified; exits: " + JSON.stringify(exits),
    );
    for (let i = 0; i < 600 && exits.length === 0; i++) await sleep(50);
    assert.equal(exits.length, 1, "the fixture exited on its own");
    assert.equal(exits[0]?.cause, "exit");
    assert.equal(
      exits[0]?.oom,
      true,
      "V8's line was on stderr: " +
        JSON.stringify((spawned[0] as Spawned).stderrHead().slice(-400)),
    );
  } finally {
    exec.end();
    await reapAll(spawned);
  }
});
