// The process executor (ADR 0024 sections 2, 3, 8 and 9; ADR 0023 sections 1 and 5; slice 7, task 5, tests 7e.01 to 7e.52).
// The pure tests drive createProcessFactory with a fake Spawned and a fake clock: the test writes the child's stdout and
// stderr, ends it, and reads what the host wrote and signalled. 7e.L01 and 7e.L02 are B2: real children through the real
// limit shell in skip mode, one at a time, ended in finally by group SIGKILL. 7e.L03 is B3 (RESTACT_PROOF_LIVE=1): the
// orchestrator runs it, not an agent.
//
// createProcessFactory takes these seams beyond the plan's interface (set in setup and realFactory):
//   spawn?(spec: SpawnSpec): Spawned               stands in for spawnChild; the executor adds the factory's precompile to the spec
//   identify?(sp, helloPid): Promise<Found|undefined>  stands in for the host's /proc read (readProcEntries); undefined is proof-identity
//   maxTicks?, memoryCeiling                        the wire job's two pool-level fields (WorkerJob has neither); memoryCeiling is required
// The executor reads onStderr(fn) for each stderr chunk and release() (#425) from Spawned. src/node/process/executor.ts
// and src/process/oom.ts are loaded inside each test, so a missing module fails that test and not the file.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDispatch, type Reply } from "../src/dispatch.ts";
import type { PendingEvent } from "../src/events.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { createChildChannel } from "../src/process/channel.ts";
import { encodeCall, encodeHello, PROTOCOL_VERSION, type WireJob } from "../src/process/frames.ts";
import { REFUSAL_CODES, type Refusal } from "../src/process/refusals.ts";
import type { Precompile } from "../src/process/shell.ts";
import type { Executor, ExecutorExit, WorkerJob } from "../src/scheduler.ts";
import {
  doneBytes,
  fakeClock,
  fakeSpawned,
  getCall,
  logFrame,
  micro,
  tick,
} from "./process-helpers.ts";
import { hostFacts, LINUX, reapAll, sleep } from "./process-proof-helpers.ts";

type Found = { pid: number; startTime: bigint };
type Running = { slot: number; spawned: Spawned; helloPid: number; found: Found };
type Verdict = { counted: boolean; why?: string; fallbackAt?: number };
type Preset = {
  beforeStart?(slot: number): Refusal | undefined;
  afterHello?(c: Running): Promise<Refusal | undefined>;
  end?(c: Running, signal: AbortSignal): Promise<Verdict>;
  blocked?(): { message: string; fix: string } | undefined;
  classifyExit?(c: { slot: number }): Refusal | undefined;
  endSpawned?(c: Ending, signal: AbortSignal): Promise<Verdict>;
};
// What endSpawned gets: a child that may never have been identified.
type Ending = { slot: number; spawned: Spawned; found?: Found };
type Hook = "end" | "endSpawned";
type Ctx = { clk: ReturnType<typeof fakeClock>; fake: ReturnType<typeof fakeSpawned> };
type Step = (n: number, ctx: Ctx, signal: AbortSignal) => Promise<Verdict> | Verdict;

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
// Settles with v once the attempt is aborted. Without a signal it never settles, so a missing signal fails the test's own
// assertions and not a TypeError that the executor would swallow as a failed attempt.
const onAbort = (signal: AbortSignal | undefined, v: Verdict): Promise<Verdict> =>
  new Promise<Verdict>((r) => signal?.addEventListener("abort", () => r(v), { once: true }));

const specFor = (host: Awaited<ReturnType<typeof hostFacts>>): SpawnSpec => ({
  launcher: { prefix: [], node: host.node, root: host.root },
  host,
  mode: "skip",
  dataBytes: DATA,
  extraDescriptor: false,
});

type Setup = Awaited<ReturnType<typeof setup>>;

// One executor over a fake child. steps scripts the preset's end: attempt n runs steps[min(n, last)]. calls records the
// start of each attempt, run.max how many ran at once and signals the abort signal each attempt was given.
async function setup(
  o: {
    preset?: Preset;
    steps?: Step[];
    // Which member of the preset runs the steps.
    hook?: Hook;
    identify?: () => Promise<Found | undefined>;
    precompile?: Precompile;
    // Seams written as functions that read this: the factory must call them with its input as the receiver.
    methods?: ("spec" | "emit")[];
    // Counts spawns even when start() throws before setup can return its own record.
    onSpawn?: () => void;
    // Members the factory's spec carries beyond specFor's.
    spec?: Partial<SpawnSpec>;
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
  const signals: AbortSignal[] = [];
  const asked: Ending[] = [];
  const run = { running: 0, max: 0 };
  const preset: Preset = { ...(o.preset ?? {}) };
  const steps = o.steps;
  if (steps !== undefined) {
    preset[o.hook ?? "end"] = (c: Ending, signal: AbortSignal): Promise<Verdict> => {
      const n = calls.length;
      asked.push(c);
      signals.push(signal);
      calls.push({ at: clk.now(), exitedAtStart: fake.hasExited() });
      run.running += 1;
      run.max = Math.max(run.max, run.running);
      const p = Promise.resolve().then(() =>
        (steps[Math.min(n, steps.length - 1)] as Step)(n, ctx, signal),
      );
      const done = (): void => {
        run.running -= 1;
      };
      p.then(done, done);
      return p;
    };
  }
  const viaThis = new Set(o.methods ?? []);
  const factory = createProcessFactory({
    ...({ specSlots, events } as object), // the receiver's own fields, read by the this-using seams
    spec: viaThis.has("spec")
      ? function (this: { specSlots: number[] }, slot: number): SpawnSpec {
          this.specSlots.push(slot);
          return { ...specFor(host), ...o.spec };
        }
      : (slot: number): SpawnSpec => {
          specSlots.push(slot);
          return { ...specFor(host), ...o.spec };
        },
    pin: host.pin,
    integrity: host.integrity,
    // PresetRuntime.end takes the abort signal as a second argument; the type here is the tests' own.
    preset: preset as never,
    precompile: o.precompile ?? "none",
    maxTicks: MAX_TICKS,
    memoryCeiling: CEILING,
    emit: viaThis.has("emit")
      ? function (this: { events: PendingEvent[] }, e: PendingEvent): void {
          this.events.push(e);
        }
      : (e: PendingEvent) => void events.push(e),
    clock: clk.clock,
    spawn: (s: SpawnSpec): Spawned => {
      spawns.push(s);
      o.onSpawn?.();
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
    signals,
    asked,
    run,
    factory,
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
    spec: { extraReachTargets: ["/run/restact"] },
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
  // A list lost here is silent: the canaries test the directory and the later children do not.
  assert.deepEqual(t.spawns[0]?.extraReachTargets, ["/run/restact"], "the spec's targets reach it");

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

test("X5b.08 the limit shell's socket line before any hello is a reach start failure", async () => {
  const t = await setup();
  t.fake.stderr(
    Buffer.from(
      "restact-limit/1 refuse socket found=searchable path=/run/restact\nrestact-limit/1 end 1\n",
    ),
  );
  t.fake.exit(3, null);
  await micro();
  assert.deepEqual(t.exits, [
    { cause: "exit", start: { classification: "reach-socket", reach: true } },
  ]);
  assert.equal(t.ready.done, false);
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
  // An attempt still pending at 10,000 ms is aborted and not counted, and the next one starts only once it has settled.
  {
    const first = defer<Verdict>();
    const t = await setup({
      steps: [
        (_n: number, c: Ctx) => {
          c.fake.exit(1, null);
          return first.promise;
        },
        (_n: number, _c: Ctx, signal: AbortSignal) => onAbort(signal, fail("slow")),
        () => fail("f"),
        () => COUNT,
      ],
    });
    await t.becomeReady();
    t.exec.end();
    await micro(); // let the first attempt start before time moves
    assert.ok(t.signals[0] instanceof AbortSignal, "end's second argument is an AbortSignal");
    await t.clk.advance(9999);
    assert.deepEqual(times(t), [0], "the attempt has 10 s");
    assert.equal(t.signals[0]?.aborted, false, "not aborted before the limit");
    await t.clk.advance(1);
    assert.equal(t.signals[0]?.aborted, true, "aborted at 10 s");
    assert.deepEqual(times(t), [0], "the aborted attempt has not settled, so no second end starts");
    await t.clk.advance(2000);
    first.resolve(COUNT); // late: this attempt was aborted
    await micro();
    assert.equal(t.ended.done, false, "a late count from an aborted attempt is not a count");
    assert.deepEqual(times(t), [0, 12_000], "the next attempt starts when the aborted one settles");
    await t.clk.advance(9999);
    assert.deepEqual(times(t), [0, 12_000]);
    await t.clk.advance(1001); // the second attempt aborts at 22,000, so its 1 s gap ends at 23,000
    assert.deepEqual(times(t), [0, 12_000, 23_000], "the next gap is 1 s after the abort settled");
    assert.equal(t.ended.done, false);
    await t.clk.advance(2000);
    assert.deepEqual(times(t), [0, 12_000, 23_000, 25_000], "then 2 s after a quick failure");
    assert.equal(t.ended.done, true);
    assert.equal(rerunEvents(t).length, 3);
    assert.equal(t.run.max, 1, "one end at a time");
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
// any exit. A wrong implementation that waits on a hung preset end, or on an end that never counts, settles neither. Exactly
// one holds in the scripted paths below only: 7e.36 has an end that settles after a loss.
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

test("7e.17 in each scripted end path exactly one of ended and lost settles within a bound, and lost carries the host's pid", async () => {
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

// ---- 7e.18 to 7e.37: own reads, breaches before and after ready, one end at a time, start classifications ---------

// Anything that can set a property on Object.prototype (a dependency's pollution bug) must reach none of the factory's
// seams or the preset's hooks. The window is kept short, and every assertion runs after it.
async function polluted<T>(props: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  for (const [k, v] of Object.entries(props)) {
    Object.defineProperty(Object.prototype, k, {
      value: v,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(props)) delete (Object.prototype as Record<string, unknown>)[k];
  }
}

test("7e.18 a spawn on Object.prototype is ignored: the factory spawns through spawnChild", {
  skip: LINUX,
  timeout: 30_000,
}, async () => {
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const fake = fakeSpawned({ pid: SP_PID });
  let hits = 0;
  const spy = (): Spawned => {
    hits += 1;
    return fake.sp as unknown as Spawned;
  };
  const events: PendingEvent[] = [];
  let exec: Executor | undefined;
  try {
    await polluted({ spawn: spy }, async () => {
      const factory = createProcessFactory({
        spec: (_slot: number): SpawnSpec => specFor(host),
        pin: host.pin,
        integrity: host.integrity,
        preset: {},
        precompile: "none",
        memoryCeiling: CEILING,
        emit: (e: PendingEvent) => void events.push(e),
      });
      exec = factory.start(SLOT);
    });
    assert.equal(hits, 0, "the polluted spawn was never called");
  } finally {
    // The real child, if one started, goes by the executor's own group SIGKILL.
    exec?.end();
    if (exec !== undefined) await Promise.race([exec.ended, sleep(5000)]);
  }
});

test("7e.19 identify and clock on Object.prototype are ignored: the real identity read runs and fails the start", async () => {
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const fake = fakeSpawned({ pid: SP_PID });
  const hits = { identify: 0, clock: 0 };
  const evil = {
    identify: async (): Promise<Found> => {
      hits.identify += 1;
      return FOUND;
    },
    clock: {
      now: (): number => {
        hits.clock += 1;
        return 0;
      },
      setTimer: (): (() => void) => {
        hits.clock += 1;
        return () => {};
      },
    },
  };
  const exits: ExecutorExit[] = [];
  let ready = false;
  await polluted(evil, async () => {
    const factory = createProcessFactory({
      spec: (_slot: number): SpawnSpec => specFor(host),
      pin: host.pin,
      integrity: host.integrity,
      preset: {},
      precompile: "none",
      memoryCeiling: CEILING,
      emit: () => {},
      spawn: (): Spawned => fake.sp as unknown as Spawned,
    });
    const exec = factory.start(SLOT);
    exec.onExit((e: ExecutorExit) => void exits.push(e));
    void exec.ready.then(() => {
      ready = true;
    });
    fake.stdout(
      encodeHello({
        version: PROTOCOL_VERSION,
        pid: HELLO_PID,
        pin: host.pin,
        integrity: host.integrity,
      }),
    );
    await micro();
  });
  fake.exit(null, "SIGKILL");
  await micro();
  assert.equal(hits.identify, 0, "the polluted identify was never called");
  assert.equal(hits.clock, 0, "the polluted clock was never read");
  // The fake child's hello pid names no process of the host's /proc, so the real read finds none.
  assert.deepEqual(exits, [{ cause: "exit", start: { classification: "proof-identity" } }]);
  assert.equal(ready, false);
});

test("7e.20 beforeStart, afterHello, end and blocked on Object.prototype are ignored: no refusal, no check, the group SIGKILL is the end", async () => {
  const hits = { beforeStart: 0, afterHello: 0, end: 0, blocked: 0 };
  const evil = {
    beforeStart: () => {
      hits.beforeStart += 1;
      return { code: "uid-range-busy", values: { ids: "1", pids: "2" } };
    },
    afterHello: async () => {
      hits.afterHello += 1;
      return { code: "bwrap-init", values: { childPid: 1, check: "x" } };
    },
    end: async (): Promise<Verdict> => {
      hits.end += 1;
      return COUNT;
    },
    blocked: () => {
      hits.blocked += 1;
      return { message: "m", fix: "f" };
    },
  };
  const snap = await polluted(evil, async () => {
    const t = await setup();
    t.hello();
    await micro();
    const readyAfterHello = t.ready.done;
    t.exec.end();
    await micro();
    const killsAtEnd = t.fake.kills.length;
    t.fake.exit(null, "SIGKILL");
    await micro();
    return {
      spawns: t.spawns.length,
      exits: t.exits,
      readyAfterHello,
      killsAtEnd,
      ended: t.ended.done,
      ownBlocked: Object.hasOwn(t.factory, "blocked"),
    };
  });
  assert.equal(snap.spawns, 1, "a polluted beforeStart did not refuse the slot");
  assert.deepEqual(snap.exits, [], "no start failure");
  assert.equal(snap.readyAfterHello, true, "a polluted afterHello did not refuse the child");
  assert.equal(snap.killsAtEnd, 1, "with no own end the group SIGKILL goes at once");
  assert.equal(snap.ended, true, "the exit is the end");
  assert.equal(snap.ownBlocked, false, "a polluted blocked is not the factory's own");
  assert.deepEqual(hits, { beforeStart: 0, afterHello: 0, end: 0, blocked: 0 });
});

test("7e.21 memoryCeiling is required: absent is a TypeError at creation, whatever Object.prototype holds", async () => {
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const input = {
    spec: (_slot: number): SpawnSpec => specFor(host),
    pin: host.pin,
    integrity: host.integrity,
    preset: {},
    precompile: "none" as const,
    emit: () => {},
  };
  assert.throws(() => createProcessFactory(input as never), TypeError);
  let threw: unknown;
  await polluted({ memoryCeiling: 1_048_576 }, async () => {
    try {
      createProcessFactory(input as never);
    } catch (e) {
      threw = e;
    }
  });
  assert.ok(threw instanceof TypeError, "an inherited memoryCeiling is not the factory's own");
});

test("7e.22 a breach after the hello and before ready is a failed start: one start exit, the group killed once, never ready, no job written", async () => {
  const gate = defer<Found | undefined>();
  const t = await setup({ identify: () => gate.promise });
  t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
  t.hello();
  await micro();
  t.hello(); // a second hello while the identity read runs
  await micro();
  gate.resolve(FOUND);
  await micro();
  await t.clk.advance(60_000);
  assert.equal(t.exits.length, 1, "one exit, a failed start");
  const start = (t.exits[0] as ExecutorExit).start;
  assert.equal(
    start?.classification,
    "bad-frame-type",
    "the second hello is a frame the host refuses",
  );
  assert.equal(t.ready.done, false, "ready never resolves");
  assert.equal(t.fake.kills.length, 1, "the group is killed once");
  assert.equal(t.fake.writes.length, 0, "the queued job is never written");
});

test("7e.23 a breach after ready reaches the scheduler as a message dispatch.accept refuses", async () => {
  const t = await setup();
  await t.becomeReady();
  t.hello(); // a second hello after ready
  await micro();
  assert.equal(t.messages.length, 1, "one message for the breach");
  assert.equal(
    createDispatch().accept(t.messages[0], true).k,
    "breach",
    "dispatch.accept refuses it",
  );
  assert.deepEqual(t.exits, [], "the scheduler ends the child, not the executor's exit report");
});

test("7e.24 a frame before ready, before or after the hello, is a failed start and reaches nobody", async () => {
  const call = encodeCall(7, "compose", "invoke", ["k", new Uint8Array(0)]);
  assert.ok(call.ok);
  const bytes = (call as { bytes: Uint8Array }).bytes;
  for (const when of ["before the hello", "during the identity read"] as const) {
    const gate = defer<Found | undefined>();
    const t = await setup({ identify: () => gate.promise });
    t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
    if (when === "during the identity read") {
      t.hello();
      await micro();
    }
    t.fake.stdout(bytes);
    await micro();
    gate.resolve(FOUND);
    await micro();
    await t.clk.advance(60_000);
    assert.equal(t.exits.length, 1, when + ": one failed start");
    assert.equal(t.exits[0]?.start?.classification, "bad-frame-type", when);
    assert.deepEqual(t.messages, [], when + ": the frame reached no one");
    assert.equal(t.ready.done, false, when + ": never ready");
    assert.equal(t.fake.writes.length, 0, when + ": no job written");
    assert.equal(t.fake.kills.length, 1, when + ": the group is killed once");
  }
});

test("7e.25 PresetRuntime.end gets an AbortSignal; at 10,000 ms the attempt is aborted and the next starts only when it settles", async () => {
  const settle = defer<Verdict>();
  const t = await setup({ steps: [() => settle.promise, () => NEVER()] });
  await t.becomeReady();
  t.exec.end();
  await micro();
  assert.ok(t.signals[0] instanceof AbortSignal, "end's second argument is an AbortSignal");
  await t.clk.advance(9999);
  assert.equal(t.signals[0]?.aborted, false);
  await t.clk.advance(1);
  assert.equal(t.signals[0]?.aborted, true, "aborted at 10,000 ms");
  await t.clk.advance(5000);
  assert.equal(t.calls.length, 1, "no second end while the aborted one still runs");
  assert.equal(t.run.running, 1);
  settle.resolve(fail("aborted"));
  await micro();
  assert.deepEqual(times(t), [0, 15_000], "the next end starts when the aborted one settles");
  assert.notEqual(t.signals[1], t.signals[0], "each attempt has its own signal");
  assert.equal(t.signals[1]?.aborted, false);
  assert.equal(t.run.max, 1, "one end at a time");
});

test("7e.26 a preset end that ignores the abort and never settles leaves the slot lost within a bound, never two ends at once", async () => {
  const t = await setup({ steps: [() => NEVER()] });
  await t.becomeReady();
  t.exec.end();
  await bounded(t, 60_000);
  assert.equal(t.lost.done, true, "lost");
  assert.equal(t.ended.done, false);
  assert.equal(t.calls.length, 1, "the end that never settles is not run beside a second one");
  assert.equal(t.run.max, 1);
  assert.equal(t.signals[0]?.aborted, true, "it was aborted at the bound");
});

test("7e.27 the group SIGKILL goes 1,000 ms after the end ladder begins, and the slot is lost 2,000 ms after its end is asked", async () => {
  const t = await setup({ steps: [() => NEVER()] });
  await t.becomeReady();
  t.exec.end();
  await micro();
  await t.clk.advance(999);
  assert.equal(t.fake.kills.length, 0, "no kill at 999 ms");
  await t.clk.advance(1);
  assert.deepEqual(
    t.fake.kills.map((k) => k.at),
    [1000],
    "one kill at 1,000 ms",
  );
  await t.clk.advance(999);
  await tick();
  await tick();
  assert.equal(t.lost.done, false, "not lost at 1,999 ms");
  await t.clk.advance(1);
  await tick();
  await tick();
  assert.equal(t.lost.done, true, "lost at 2,000 ms");
  assert.equal(t.fake.kills.length, 1);
});

test("7e.28 an attempt that began before the exit and answers counted after the executor's own group SIGKILL does not count", async () => {
  const late = defer<Verdict>();
  const next = defer<Verdict>();
  const t = await setup({ steps: [() => late.promise, () => next.promise] });
  await t.becomeReady();
  t.exec.end();
  await micro();
  await t.clk.advance(1000);
  assert.equal(t.fake.kills.length, 1, "the executor's fallback sent the group SIGKILL");
  t.fake.exit(null, "SIGKILL");
  await micro();
  late.resolve(COUNT); // no fallbackAt: the executor's own kill is the one that went out
  await micro();
  assert.equal(t.ended.done, false, "an attempt begun before the exit does not count");
  assert.equal(t.calls.length, 2, "it is run again");
  assert.equal(t.calls[1]?.exitedAtStart, true);
  next.resolve(COUNT);
  await micro();
  assert.equal(t.ended.done, true);
});

test("7e.29 a counted end alone does not free the slot: ended never settles without the exit", async () => {
  const t = await setup({ steps: [() => COUNT] });
  await t.becomeReady();
  t.exec.end();
  await micro();
  await t.clk.advance(500);
  assert.equal(t.ended.done, false, "counted at once, no exit yet");
  assert.equal(t.fake.releases(), 0);
  await t.clk.advance(60_000);
  await tick();
  assert.equal(t.ended.done, false, "still not ended a minute later");
  t.fake.exit(null, "SIGKILL");
  await micro();
  assert.equal(t.ended.done, true, "the exit completes the end");
  // The count came before the group SIGKILL, so only an attempt begun after the exit frees the slot.
  assert.equal(t.calls.length, 2, "a second attempt ran");
  assert.equal(t.calls[1]?.exitedAtStart, true, "it began after the exit");
});

test("7e.30 an afterHello that throws or rejects is a failed start with preset-check-failed: never ready, no job, the group killed once", async () => {
  for (const how of ["throws", "rejects"] as const) {
    const t = await setup({
      preset: {
        afterHello: (_c: Running): Promise<Refusal | undefined> => {
          if (how === "throws") throw new Error("boom");
          return Promise.reject(new Error("boom"));
        },
      },
    });
    t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
    t.hello();
    await micro();
    assert.deepEqual(
      t.exits,
      [{ cause: "exit", start: { classification: "preset-check-failed" } }],
      how,
    );
    await t.clk.advance(60_000);
    assert.equal(t.exits.length, 1, how);
    assert.equal(t.ready.done, false, how + ": fail closed");
    assert.equal(t.fake.writes.length, 0, how + ": no job reaches an unchecked child");
    assert.equal(t.fake.kills.length, 1, how);
  }
});

test("7e.31 the classification a throwing afterHello gets, preset-check-failed, is in the refusal table", () => {
  assert.ok(
    (REFUSAL_CODES as readonly string[]).includes("preset-check-failed"),
    "preset-check-failed is a refusal code with a text",
  );
});

test("7e.32 a hello, an identity read or an afterHello past 10,000 ms is a ready-timeout start failure", async () => {
  const never = (): Promise<never> => NEVER();
  const cases: [string, Parameters<typeof setup>[0], boolean][] = [
    ["no hello", {}, false],
    ["an identity read that never ends", { identify: never }, true],
    ["an afterHello that never ends", { preset: { afterHello: never } }, true],
  ];
  for (const [name, o, sendHello] of cases) {
    const t = await setup(o);
    if (sendHello) {
      t.hello();
      await micro();
    }
    await t.clk.advance(9999);
    assert.deepEqual(t.exits, [], name + ": nothing before 10,000 ms");
    await t.clk.advance(1);
    assert.deepEqual(
      t.exits,
      [{ cause: "exit", start: { classification: "ready-timeout" } }],
      name,
    );
    assert.equal(t.ready.done, false, name);
    assert.equal(t.fake.kills.length, 1, name + ": the group is killed once");
  }
});

test("7e.33 an exit before ready is classified from the refusal table or as exited-before-ready, never as an executor-only word", async () => {
  const allowed = new Set<string>([...REFUSAL_CODES, "ready-timeout", "exited-before-ready"]);
  // A plain exit, and an exit whose stderr cannot be read for classification (an internal error).
  for (const unreadable of [false, true]) {
    const t = await setup();
    if (unreadable) {
      t.fake.sp.stderrHead = () => {
        throw new Error("unreadable");
      };
    }
    t.fake.exit(1, null);
    await micro();
    assert.equal(t.exits.length, 1);
    const c = t.exits[0]?.start?.classification as string;
    assert.ok(
      allowed.has(c),
      "classification " + JSON.stringify(c) + (unreadable ? " (unreadable stderr)" : ""),
    );
    assert.equal(t.ready.done, false);
  }
});

test("7e.34 release() runs once after a lost slot too, and once more is never called when the end follows", async () => {
  const t = await setup();
  await t.becomeReady();
  t.exec.end();
  await micro();
  await t.clk.advance(2000);
  await tick();
  await tick();
  assert.equal(t.lost.done, true);
  assert.equal(t.fake.releases(), 1, "a lost child's pipes are released");
  t.fake.exit(null, "SIGKILL");
  await micro();
  await t.clk.advance(60_000);
  assert.equal(t.fake.releases(), 1, "once, whatever settles later");
});

test("7e.35 (B2) spawnChild's release() destroys stdin, stdout and stderr, and a second release() is a no-op", {
  skip: LINUX,
  timeout: 30_000,
}, async () => {
  const host = await hostFacts();
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  const real = cp.spawn;
  const procs: ReturnType<typeof cp.spawn>[] = [];
  const spy = mock.method(cp, "spawn", ((...a: Parameters<typeof cp.spawn>) => {
    const p = real(...a);
    procs.push(p);
    return p;
  }) as never);
  syncBuiltinESMExports();
  const spawned: Spawned[] = [];
  try {
    spawned.push(spawnChild(specFor(host)));
    assert.equal(spy.mock.callCount(), 1, "the spawn was intercepted");
    const p = procs[0] as ReturnType<typeof cp.spawn>;
    const streams = [p.stdin, p.stdout, p.stderr];
    assert.ok(streams.every((s) => s !== null && s.destroyed === false));
    (spawned[0] as Spawned).release();
    assert.deepEqual(
      streams.map((s) => s?.destroyed),
      [true, true, true],
    );
    assert.doesNotThrow(() => (spawned[0] as Spawned).release(), "a second release is a no-op");
    assert.deepEqual(
      streams.map((s) => s?.destroyed),
      [true, true, true],
    );
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
    await reapAll(spawned);
  }
});

test("7e.36 lost can come first and ended after it: both settle, and the slot is not lost again", async () => {
  const t = await setup({
    steps: [() => fail("a"), () => fail("b"), () => fail("c"), () => COUNT],
  });
  await t.becomeReady();
  t.exec.end();
  await micro();
  await t.clk.advance(2000);
  await tick();
  await tick();
  assert.equal(t.lost.done, true, "lost 2,000 ms after the end was asked");
  assert.equal(t.ended.done, false);
  t.fake.exit(null, "SIGKILL");
  await micro();
  await t.clk.advance(3000); // the next attempt begins after the exit and counts
  assert.equal(t.ended.done, true, "ended follows the loss");
  assert.equal(t.run.max, 1);
});

test("7e.37 after the end begins, messages and replies are dropped", async () => {
  const t = await setup();
  await t.becomeReady();
  const call = encodeCall(7, "compose", "invoke", ["k", new Uint8Array(0)]);
  assert.ok(call.ok);
  t.exec.end();
  await micro();
  t.fake.stdout((call as { bytes: Uint8Array }).bytes);
  await micro();
  assert.deepEqual(t.messages, [], "a frame after end() reaches no one");
  const before = t.fake.writes.length;
  t.exec.reply(7, { k: "ok", v: new Uint8Array(1) });
  assert.equal(t.fake.writes.length, before, "no reply is written to an ending child");
});

// ---- 7e.38 to 7e.45: the preset's shape, the loss deadline, the clock, afterHello's result, receivers ----------------

// The factory's input with a spawn that records, so a test can assert nothing spawned. over replaces keys; omit drops them.
async function creation(over: Record<string, unknown> = {}, omit: string[] = []) {
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const spawns: SpawnSpec[] = [];
  const input: Record<string, unknown> = {
    spec: (_slot: number): SpawnSpec => specFor(host),
    pin: host.pin,
    integrity: host.integrity,
    preset: {},
    precompile: "none",
    memoryCeiling: CEILING,
    emit: () => {},
    spawn: (s: SpawnSpec): Spawned => {
      spawns.push(s);
      return fakeSpawned().sp as unknown as Spawned;
    },
    ...over,
  };
  for (const k of omit) delete input[k];
  return { spawns, make: () => createProcessFactory(input as never) };
}

test("7e.38 a preset that is not a plain object is a TypeError at creation and nothing spawns", async () => {
  // A class instance keeps its hooks on the prototype and a Promise has none of its own: reading them as absent would
  // start a child with no check, so the factory refuses the shape.
  class Hooks {
    async afterHello(): Promise<undefined> {
      return undefined;
    }
  }
  const shapes: [string, () => unknown, boolean][] = [
    ["absent", () => undefined, true],
    ["null", () => null, false],
    ["a class instance", () => new Hooks(), false],
    ["a Promise", () => Promise.resolve({ afterHello: async () => undefined }), false],
    ["an array", () => [], false],
  ];
  for (const [name, make, omit] of shapes) {
    const c = await creation(omit ? {} : { preset: make() }, omit ? ["preset"] : []);
    assert.throws(c.make, TypeError, name);
    assert.equal(c.spawns.length, 0, name + ": nothing spawned");
  }
  // Controls: the two shapes the table's presets take still create.
  for (const preset of [{}, Object.create(null)]) {
    const c = await creation({ preset });
    assert.doesNotThrow(c.make);
  }
});

test("7e.39 a seam or hook that is present and not a function is a TypeError at creation", async () => {
  const bad: [string, () => unknown][] = [
    ["null", () => null],
    ["1", () => 1],
    ["a Promise", () => Promise.resolve(() => undefined)],
  ];
  for (const key of ["spawn", "identify", "spec", "emit"]) {
    for (const [name, make] of bad) {
      const c = await creation({ [key]: make() });
      assert.throws(c.make, TypeError, key + " as " + name);
      assert.equal(c.spawns.length, 0, key + " as " + name);
    }
  }
  for (const key of ["beforeStart", "afterHello", "end", "blocked"]) {
    for (const [name, make] of bad) {
      const c = await creation({ preset: { [key]: make() } });
      assert.throws(c.make, TypeError, key + " as " + name);
      assert.equal(c.spawns.length, 0, key + " as " + name);
    }
  }
});

test("7e.40 a clock without setTimer is refused at creation, before any child is spawned", async () => {
  for (const clock of [{}, { now: () => 0 }]) {
    const c = await creation({ clock });
    assert.throws(c.make, TypeError, JSON.stringify(Object.keys(clock)));
    assert.equal(c.spawns.length, 0);
  }
});

test("7e.41 an end's why that is not one plain word is classified end-not-counted", async () => {
  // The classification reaches the operator's event log, so a newline, a space or an overlong text must not.
  for (const why of ["a\nb", "", "two words", "-lead", "x".repeat(65), "tab\there"]) {
    const t = await setup({
      steps: [
        (_n: number, c: Ctx) => {
          c.fake.exit(1, null); // an exited child is never signalled
          return fail(why);
        },
        () => COUNT,
      ],
    });
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(100);
    assert.deepEqual(
      rerunEvents(t).map((e) => e.classification),
      ["end-not-counted"],
      JSON.stringify(why),
    );
  }
  // Control: a plain word is passed through.
  const t = await setup({
    steps: [
      (_n: number, c: Ctx) => {
        c.fake.exit(1, null);
        return fail("proof-end");
      },
      () => COUNT,
    ],
  });
  await t.becomeReady();
  t.exec.end();
  await micro();
  await t.clk.advance(100);
  assert.deepEqual(
    rerunEvents(t).map((e) => e.classification),
    ["proof-end"],
  );
});

test("7e.42 a preset that kills the group at once and never exits leaves the slot lost 1,000 ms after that kill, whatever later attempts report", async () => {
  // Uid's endBlocked and bubblewrap's unchecked-init path both kill at once and report the kill's time. The loss keeps
  // the earliest such deadline: a later attempt's report does not move it, and an attempt's own kill arms it.
  let attempt = 0;
  let t!: Setup;
  t = await setup({
    preset: {
      end: async (c: Running): Promise<Verdict> => {
        const n = attempt++;
        c.spawned.killGroup();
        return {
          counted: false,
          why: n === 0 ? "two words" : "a\nb",
          fallbackAt: t.clk.now(),
        };
      },
    },
  });
  await t.becomeReady();
  t.exec.end();
  await micro();
  await t.clk.advance(999);
  await tick();
  await tick();
  assert.equal(t.lost.done, false, "not lost 999 ms after the kill");
  await t.clk.advance(1);
  await tick();
  await tick();
  assert.equal(t.lost.done, true, "lost 1,000 ms after the kill, not 2,000");
  assert.ok(attempt >= 2, "the end was rerun, so a later attempt did report");
  const classes = rerunEvents(t).map((e) => e.classification);
  assert.ok(classes.length >= 2);
  for (const c of classes) assert.equal(c, "end-not-counted", "no why with a space or a newline");
});

test("7e.43 an afterHello that resolves null or a non-object is a failed start with preset-check-failed and no unhandled rejection", async () => {
  const seen: unknown[] = [];
  const onRejection = (r: unknown): void => void seen.push(r);
  process.on("unhandledRejection", onRejection);
  try {
    for (const result of [null, 1, "refuse", true]) {
      const t = await setup({
        preset: { afterHello: (_c: Running) => Promise.resolve(result as never) },
      });
      t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
      t.hello();
      await micro();
      await tick();
      await tick();
      assert.deepEqual(
        t.exits,
        [{ cause: "exit", start: { classification: "preset-check-failed" } }],
        JSON.stringify(result),
      );
      assert.equal(t.ready.done, false, "fail closed");
      assert.equal(t.fake.writes.length, 0, "no job reaches an unchecked child");
      assert.equal(t.fake.kills.length, 1);
    }
    await tick();
    assert.deepEqual(seen, [], "no unhandled rejection");
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("7e.44 spec written to read this is called with the factory's input as its receiver", async () => {
  const t = await setup({ methods: ["spec"] });
  assert.deepEqual(t.specSlots, [SLOT], "spec ran with its receiver and recorded the slot");
  assert.equal(t.spawns.length, 1);
});

test("7e.45 emit written to read this is called with the factory's input as its receiver, and the rerun still follows", async () => {
  const seen: unknown[] = [];
  const onRejection = (r: unknown): void => void seen.push(r);
  process.on("unhandledRejection", onRejection);
  try {
    const t = await setup({
      methods: ["emit"],
      steps: [
        (_n: number, c: Ctx) => {
          c.fake.exit(1, null);
          return fail("w0");
        },
        () => COUNT,
      ],
    });
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(100);
    await tick();
    assert.deepEqual(
      rerunEvents(t).map((e) => e.classification),
      ["w0"],
      "the event reached emit",
    );
    assert.equal(t.calls.length, 2, "the rerun was scheduled after the event");
    assert.deepEqual(seen, [], "emit threw nothing");
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

// ---- 7e.46 to 7e.48: afterHello's refusal and the catalogue check on a hook's answer ---------------------------------

// A refusal object the host can read is the refusal; anything else a check resolves is preset-check-failed. The child is
// refused either way, so the tenant's job must never be written to it.
test("7e.46 an afterHello that resolves a refusal fails the start with that refusal's code and writes no job", async () => {
  const cases: [unknown, string][] = [
    [{ code: "bwrap-init", values: { childPid: 1, check: "x" } }, "bwrap-init"],
    [{ code: "uid-state", values: {} }, "uid-state"],
    [{}, "preset-check-failed"],
    [{ code: 5 }, "preset-check-failed"],
  ];
  for (const [result, want] of cases) {
    const t = await setup({ preset: { afterHello: () => Promise.resolve(result as never) } });
    t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
    t.hello();
    await micro();
    await tick();
    await tick();
    assert.deepEqual(
      t.exits,
      [{ cause: "exit", start: { classification: want } }],
      JSON.stringify(result),
    );
    assert.equal(t.ready.done, false, "a refused child never becomes ready");
    assert.equal(t.fake.writes.length, 0, "no job reaches a refused child");
    assert.equal(t.fake.kills.length, 1, "the group is killed once");
  }
});

test("7e.47 a refusal code is taken only as an own string in REFUSAL_CODES: afterHello's other codes are preset-check-failed", async () => {
  const inherited = Object.create({ code: "uid-state", values: {} });
  const results: unknown[] = [
    { code: "not-a-code" },
    { code: "constructor", values: {} },
    inherited,
  ];
  for (const result of results) {
    const t = await setup({ preset: { afterHello: () => Promise.resolve(result as never) } });
    t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
    t.hello();
    await micro();
    await tick();
    await tick();
    assert.deepEqual(
      t.exits,
      [{ cause: "exit", start: { classification: "preset-check-failed" } }],
      JSON.stringify(result),
    );
    assert.equal(t.fake.writes.length, 0);
  }
  // An object with no own code must not borrow one from Object.prototype either.
  const snap = await polluted({ code: "uid-state" }, async () => {
    const t = await setup({ preset: { afterHello: () => Promise.resolve({} as never) } });
    t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
    t.hello();
    await micro();
    await tick();
    await tick();
    return t.exits;
  });
  assert.deepEqual(snap, [{ cause: "exit", start: { classification: "preset-check-failed" } }]);
});

test("7e.48 a beforeStart that returns anything but undefined or a catalogue refusal throws a TypeError before any spawn", async () => {
  const bad: unknown[] = [
    null,
    {},
    { code: 5 },
    { code: "bogus" },
    1,
    "uid-state",
    Object.create({ code: "uid-state", values: {} }),
  ];
  for (const result of bad) {
    let spawned = 0;
    await assert.rejects(
      setup({
        preset: { beforeStart: () => result as never },
        onSpawn: () => {
          spawned += 1;
        },
      }),
      TypeError,
      JSON.stringify(result),
    );
    assert.equal(spawned, 0, "nothing spawned for " + JSON.stringify(result));
  }
});

// ---- 7e.49 to 7e.52: round 4 notes, and the end of a bubblewrap child whose init was not checked -------------------

test("7e.49 an afterHello that resolves an object whose code getter throws is a failed start with preset-check-failed at once, with no unhandled rejection", async () => {
  const seen: unknown[] = [];
  const onRejection = (r: unknown): void => void seen.push(r);
  process.on("unhandledRejection", onRejection);
  try {
    const t = await setup({
      preset: {
        afterHello: () =>
          Promise.resolve({
            get code(): never {
              throw new Error("unreadable");
            },
          } as never),
      },
    });
    t.exec.send({ kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob);
    t.hello();
    await micro();
    await tick();
    await tick();
    assert.deepEqual(t.exits, [
      { cause: "exit", start: { classification: "preset-check-failed" } },
    ]);
    assert.equal(t.fake.writes.length, 0, "no job reaches an unchecked child");
    assert.equal(t.fake.kills.length, 1, "the group is killed at once, not at the hello window");
    await tick();
    assert.deepEqual(seen, [], "no unhandled rejection");
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("7e.50 a beforeStart refusal's code is read once: a getter that answers uid-state and then bogus is classified uid-state", async () => {
  let reads = 0;
  const refusal = {
    get code(): string {
      reads += 1;
      return reads === 1 ? "uid-state" : "bogus";
    },
    values: {},
  };
  const t = await setup({ preset: { beforeStart: () => refusal as unknown as Refusal } });
  await micro();
  assert.equal(t.spawns.length, 0, "no child starts");
  assert.deepEqual(t.exits, [{ cause: "exit", start: { classification: "uid-state" } }]);
});

// The real bubblewrap preset over a fake /proc. The status stream names a pid that is not the outer's child, so
// afterHello refuses the init and the child's end has no checked init to signal.
const STRANGER_PID = 5_000_009;
async function bwrapSetup() {
  const { bwrapRuntime } = await import("../src/node/process/bwrapRun.ts");
  const world = { nodeAlive: true, signals: [] as number[] };
  const stat = (pid: number, start: bigint): string =>
    String(pid) +
    " (node) S 1 " +
    String(pid) +
    " " +
    String(pid) +
    " 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 " +
    start.toString() +
    " 0 0\n";
  const rt = bwrapRuntime({
    readStat(pid: number): string {
      if (pid === FOUND.pid && world.nodeAlive) return stat(pid, FOUND.startTime);
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    procEntries: () =>
      world.nodeAlive
        ? [{ pid: FOUND.pid, ppid: 1, nspid: [FOUND.pid, 3], startTime: FOUND.startTime }]
        : [],
    kill(pid: number): void {
      world.signals.push(pid);
    },
    now: () => t.clk.now(), // the executor's clock, which the fallback's stamp must share
  } as never);
  const attempts: number[] = [];
  let t!: Setup;
  t = await setup({
    preset: {
      ...rt,
      end: (c: Running, signal: AbortSignal) => {
        attempts.push(t.clk.now());
        return (rt.end as NonNullable<Preset["end"]>)(c, signal);
      },
    },
  });
  (t.fake.sp as unknown as { statusNow: () => unknown }).statusNow = () => ({
    k: "ok",
    childPid: STRANGER_PID,
  });
  t.hello();
  await micro();
  await tick();
  await tick();
  assert.deepEqual(
    t.exits,
    [{ cause: "exit", start: { classification: "bwrap-init" } }],
    "afterHello refused",
  );
  assert.ok(attempts.length >= 1, "the preset's end ran for the refused child");
  return { t, world, attempts };
}
// Advances the fake clock in one-second steps, with a turn of the event loop after each for the end's async reads.
async function pump(t: Setup, ms: number): Promise<void> {
  for (let n = 0; n < ms; n += 1000) {
    await t.clk.advance(1000);
    await tick();
    await tick();
  }
}

test("7e.51 a refused init under the real bubblewrap end settles ended in bounded time once the outer exits and Node is gone, and the end stops rerunning", async () => {
  const { t, world, attempts } = await bwrapSetup();
  t.fake.exit(null, "SIGKILL");
  await pump(t, 40_000);
  assert.equal(t.ended.done, false, "the outer exited but Node still runs");
  // The operator is told why no end counted: the preset's own word, not the executor's end-not-counted.
  const classes = rerunEvents(t).map((e) => e.classification);
  assert.ok(classes.length >= 1);
  assert.deepEqual([...new Set(classes)], ["init-unchecked"]);
  world.nodeAlive = false;
  await pump(t, 31_000);
  assert.equal(t.ended.done, true, "ended within one rerun gap (30 s) of Node leaving");
  const reruns = rerunEvents(t).length;
  const ran = attempts.length;
  await pump(t, 120_000);
  assert.equal(rerunEvents(t).length, reruns, "no end-rerun after ended");
  assert.equal(attempts.length, ran, "the end is not run again after ended");
  assert.deepEqual(world.signals, [], "the status stream's pid is never signalled");
});

test("7e.52 a refused init under the real bubblewrap end with Node never gone settles lost in bounded time and reruns keep the 30 s cap", async () => {
  const { t, world, attempts } = await bwrapSetup();
  t.fake.exit(null, "SIGKILL");
  await pump(t, 3_000);
  assert.equal(t.lost.done, true, "lost within 3 s of the exit");
  await pump(t, 600_000);
  assert.equal(t.ended.done, false, "Node never left, so the end never counts");
  assert.ok(attempts.length >= 15, "the end keeps rerunning: " + String(attempts.length));
  const gaps = attempts.slice(1).map((a, i) => a - (attempts[i] as number));
  for (const g of gaps) assert.ok(g <= 30_000, "a gap over the cap: " + String(g));
  assert.deepEqual(gaps.slice(-5), [30_000, 30_000, 30_000, 30_000, 30_000]);
  assert.deepEqual(world.signals, [], "the status stream's pid is never signalled");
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
    memoryCeiling: CEILING,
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
    // The deadline counts from the submit, so a child that is slow to start could be ended before it runs the loop. The
    // child ends its own loop here; the host's timer, also during a start, has its tests in scheduler.test.ts.
    r.sched.warm();
    await r.execs[0]?.ready;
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

// ---- 6d.S10: which refused starts are reach refusals, and so security events (ADR 0024 slice 6d, task 1) -------------

const STARTS_6D = [
  { line: "shell-unfinished mode=reach", code: "shell-unfinished", reach: true },
  {
    line: "launcher-floor check=core-pattern got=opened host=refused",
    code: "launcher-floor",
    reach: true,
  },
  // The control: a limit that does not hold says nothing about the child's reach.
  { line: "shell-limits limit=data want=1 soft=2 hard=2", code: "shell-limits", reach: false },
];

for (const c of STARTS_6D) {
  test(
    "6d.S10 an exit 3 with a " +
      c.code +
      " line " +
      (c.reach ? "is" : "is not") +
      " a reach start failure",
    async () => {
      const t = await setup();
      t.fake.stderr(Buffer.from("restact-limit/1 refuse " + c.line + "\nrestact-limit/1 end 1\n"));
      t.fake.exit(3, null);
      await micro();
      assert.deepEqual(t.exits, [
        {
          cause: "exit",
          start: { classification: c.code, ...(c.reach ? { reach: true } : {}) },
        },
      ]);
      assert.equal(t.ready.done, false);
    },
  );
}

// The preset's own answer for an exit takes the same rule.
for (const code of ["shell-unfinished", "launcher-floor"] as const) {
  test(
    "6d.S10 a preset that classifies an exit as " + code + " gives a reach start failure",
    async () => {
      let asked = 0;
      const t = await setup({
        preset: {
          classifyExit: () => {
            asked += 1;
            return { code, values: {} } as unknown as Refusal;
          },
        },
      });
      t.fake.exit(3, null);
      await micro();
      assert.equal(asked, 1, "the preset was asked");
      assert.deepEqual(t.exits, [{ cause: "exit", start: { classification: code, reach: true } }]);
    },
  );
}

// ---- 6d.X01 to 6d.X11: the ladder after a group SIGKILL, and endSpawned (ADR 0024 slice 6d, task 5) -----------------

const HOOKS: readonly Hook[] = ["end", "endSpawned"];

// Each attempt is answered by the test, so what has begun and what has counted stay apart.
function manual() {
  const answers: ((v: Verdict) => void)[] = [];
  const step: Step = () => {
    const d = defer<Verdict>();
    answers.push(d.resolve);
    return d.promise;
  };
  const answer = async (n: number, v: Verdict = COUNT): Promise<void> => {
    const a = answers[n];
    assert.ok(a !== undefined, "attempt " + String(n + 1) + " was started");
    a(v);
    await micro();
  };
  return { steps: [step], answer };
}

// The clock, then the poll turn a loss check waits for.
const pass = async (t: Setup, ms: number): Promise<void> => {
  await t.clk.advance(ms);
  await tick();
  await tick();
};

// A signal that cannot be sent, as when the whole group belongs to another uid. The intercept still records the try.
const refuseKills = (t: Setup): void => {
  const send = t.fake.sp.killGroup;
  t.fake.sp.killGroup = () => {
    send();
    return false;
  };
};

const jobFor = { kind: "run", source: "x", http: false, log: false, ms: 1000 } as WorkerJob;

test("6d.X01 a refused start runs endSpawned once with found absent, and no group kill goes before 1,000 ms", async () => {
  const cases: {
    name: string;
    identify?: () => Promise<Found | undefined>;
    fail(t: Setup): Promise<void>;
  }[] = [
    {
      name: "bad hello",
      async fail(t) {
        t.hello({ pin: "0".repeat(t.host.pin.length) });
        await micro();
      },
    },
    {
      name: "no identity",
      identify: () => Promise.resolve(undefined),
      async fail(t) {
        t.hello();
        await micro();
      },
    },
    { name: "ready-timeout", fail: (t) => t.clk.advance(10_000) },
    {
      name: "exit before hello",
      async fail(t) {
        t.fake.exit(1, null);
        await micro();
      },
    },
  ];
  for (const c of cases) {
    const m = manual();
    const t = await setup({
      hook: "endSpawned",
      steps: m.steps,
      ...(c.identify === undefined ? {} : { identify: c.identify }),
    });
    await c.fail(t);
    assert.equal(t.exits.length, 1, c.name + ": one failed start");
    await pass(t, 999);
    assert.equal(t.calls.length, 1, c.name + ": endSpawned ran");
    assert.equal(t.fake.kills.length, 0, c.name + ": no kill of the executor's own first");
    assert.equal(Object.hasOwn(t.asked[0] as Ending, "found"), false, c.name + ": found is absent");
    assert.equal(t.asked[0]?.slot, SLOT, c.name);
    assert.equal(t.asked[0]?.spawned, t.fake.sp, c.name);
    assert.ok(t.signals[0] instanceof AbortSignal, c.name);
    assert.equal(t.ended.done, false, c.name + ": no verdict yet");
    // The command ends the child, so it exits before the attempt answers.
    t.fake.exit(null, "SIGKILL");
    await micro();
    await m.answer(0);
    assert.equal(t.ended.done, true, c.name);
    await pass(t, 60_000);
    assert.equal(t.calls.length, 1, c.name + ": once");
    assert.equal(t.fake.kills.length, 0, c.name);
    assert.equal(t.lost.done, false, c.name);
  }
  // Absent also to a reader that follows the prototype chain; read inside the window.
  const seen = await polluted({ found: FOUND }, async () => {
    const t = await setup({
      hook: "endSpawned",
      steps: [() => NEVER()],
      identify: () => Promise.resolve(undefined),
    });
    t.hello();
    await micro();
    return { calls: t.calls.length, found: t.asked[0]?.found };
  });
  assert.deepEqual(seen, { calls: 1, found: undefined });
});

test("6d.X02 an answer that counted before the group SIGKILL is cleared: ended waits for an attempt begun after the exit", async () => {
  // Control: with no group kill between them, a count and then the exit end the slot.
  const control = async (hook: Hook): Promise<void> => {
    const m = manual();
    const t = await setup({ hook, steps: m.steps });
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(50);
    await m.answer(0);
    await t.clk.advance(450);
    t.fake.exit(0, null);
    await micro();
    assert.equal(t.ended.done, true, hook + ": ended");
    assert.equal(t.calls.length, 1, hook + ": one attempt");
    assert.equal(t.fake.kills.length, 0, hook);
  };
  await control("end");
  // The fallback goes after the count: the end an operator ran may have found nothing to end yet.
  for (const [hook, refused] of [
    ["end", false],
    ["endSpawned", false],
    ["endSpawned", true],
  ] as const) {
    const name = hook + (refused ? " after a refused start" : "");
    const m = manual();
    const t = await setup({
      hook,
      steps: m.steps,
      ...(refused ? { identify: () => Promise.resolve(undefined) } : {}),
    });
    if (refused) {
      t.hello();
      await micro();
    } else {
      await t.becomeReady();
      t.exec.end();
      await micro();
    }
    await t.clk.advance(50);
    await m.answer(0);
    await t.clk.advance(950);
    assert.deepEqual(
      t.fake.kills.map((k) => k.at),
      [1000],
      name + ": the fallback",
    );
    await t.clk.advance(10);
    t.fake.exit(null, "SIGKILL");
    await micro();
    assert.equal(t.ended.done, false, name + ": the earlier count does not free the slot");
    assert.equal(t.fake.releases(), 0, name);
    assert.equal(t.calls.length, 2, name + ": a new attempt");
    assert.equal(t.calls[1]?.exitedAtStart, true, name + ": it began after the exit");
    await m.answer(1);
    assert.equal(t.ended.done, true, name);
    await pass(t, 60_000);
    assert.equal(t.lost.done, false, name);
    assert.equal(t.calls.length, 2, name);
  }
  await control("endSpawned");
});

test("6d.X03 where the group SIGKILL could not be sent the child is still lost 1 s after the fallback, with its pid", async () => {
  for (const hook of [...HOOKS, undefined]) {
    // A preset end has the fallback at 1,000 ms; with none the kill is the end and goes at once.
    const lostAt = hook === undefined ? 1000 : 2000;
    for (const counted of hook === undefined ? [false] : [true, false]) {
      const name = String(hook ?? "no preset end") + (counted ? ", counted" : "");
      const m = manual();
      const t = await setup(hook === undefined ? {} : { hook, steps: m.steps });
      refuseKills(t);
      await t.becomeReady();
      t.exec.end();
      await micro();
      if (counted) {
        await t.clk.advance(50);
        await m.answer(0);
      }
      await pass(t, lostAt - 1 - t.clk.now());
      assert.equal(t.fake.kills.length, 1, name + ": the kill was tried");
      assert.equal(t.lost.done, false, name + ": not before " + String(lostAt));
      await pass(t, 1);
      assert.equal(t.lost.done, true, name + ": lost");
      assert.deepEqual(t.lost.value, { pid: FOUND.pid }, name);
      assert.equal(t.ended.done, false, name);
    }
  }
  // A child that was never identified is lost under the spawned process's pid.
  const t = await setup({
    hook: "endSpawned",
    steps: [() => NEVER()],
    identify: () => Promise.resolve(undefined),
  });
  refuseKills(t);
  t.hello();
  await micro();
  await pass(t, 2000);
  assert.equal(t.lost.done, true, "unidentified: lost");
  assert.deepEqual(t.lost.value, { pid: SP_PID });
});

// 6d.X04 is 7e.05 to 7e.08 and 7e.25 to 7e.29 above.

test("6d.X05 a preset with both end and endSpawned is a TypeError at creation; either on Object.prototype is ignored", async () => {
  const host = await hostFacts();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const create = (preset: object) => () =>
    createProcessFactory({
      spec: (_slot: number): SpawnSpec => specFor(host),
      pin: host.pin,
      integrity: host.integrity,
      preset: preset as never,
      precompile: "none",
      memoryCeiling: CEILING,
      emit: (_e: PendingEvent) => {},
    });
  const count = async (): Promise<Verdict> => COUNT;
  assert.throws(create({ end: count, endSpawned: count }), TypeError);
  assert.throws(create({ endSpawned: 1 }), TypeError);

  // An inherited one is neither run nor counted against an own one.
  for (const [own, inherited] of [
    ["end", "endSpawned"],
    ["endSpawned", "end"],
    [undefined, "end"],
    [undefined, "endSpawned"],
  ] as const) {
    const name = "own " + String(own) + ", inherited " + inherited;
    let hits = 0;
    const evil = async (): Promise<Verdict> => {
      hits += 1;
      return COUNT;
    };
    const snap = await polluted({ [inherited]: evil }, async () => {
      const t = await setup(own === undefined ? {} : { hook: own, steps: [() => COUNT] });
      await t.becomeReady();
      t.exec.end();
      await micro();
      const kills = t.fake.kills.length;
      const calls = t.calls.length;
      t.fake.exit(null, "SIGKILL");
      await micro();
      return { kills, calls, ended: t.ended.done };
    });
    assert.equal(hits, 0, name + ": the inherited one never ran");
    assert.equal(snap.calls, own === undefined ? 0 : 1, name + ": the own one ran");
    assert.equal(snap.kills, own === undefined ? 1 : 0, name);
    assert.equal(snap.ended, true, name);
  }
});

test("6d.X06 a floor refusal from afterHello fails the start as a reach failure", async () => {
  const refusal = {
    code: "launcher-floor",
    values: { check: "host-read", got: "EPERM", host: "allowed" },
  };
  const t = await setup({
    preset: { afterHello: () => Promise.resolve(refusal as never) },
  });
  t.exec.send(jobFor);
  t.hello();
  await micro();
  assert.deepEqual(t.exits, [
    { cause: "exit", start: { classification: "launcher-floor", reach: true } },
  ]);
  assert.equal(t.fake.writes.length, 0, "no job reaches a refused child");
});

test("6d.X07 an attempt in flight when the group SIGKILL goes does not count, though it answers after the exit", async () => {
  // A kill that could not be sent voids the attempt in flight like one that was.
  for (const [hook, refused] of HOOKS.flatMap((h) => [[h, false] as const, [h, true] as const])) {
    const name = hook + (refused ? ", kill not sent" : "");
    const m = manual();
    const t = await setup({ hook, steps: m.steps });
    if (refused) refuseKills(t);
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(1000);
    assert.equal(t.fake.kills.length, 1, name + ": the fallback");
    await t.clk.advance(10);
    t.fake.exit(null, "SIGKILL");
    await micro();
    assert.equal(t.calls.length, 1, name + ": one attempt at a time");
    await t.clk.advance(490);
    await m.answer(0);
    assert.equal(t.ended.done, false, name + ": it began before the exit");
    assert.equal(t.calls.length, 2, name);
    assert.equal(t.calls[1]?.exitedAtStart, true, name);
    assert.deepEqual(
      rerunEvents(t).map((e) => e.classification),
      ["end-before-exit"],
      name,
    );
    await m.answer(1);
    assert.equal(t.ended.done, true, name);
  }
});

test("6d.X08 endSpawned ends an identified child too, however its end begins, and is not asked where none was spawned", async () => {
  const cases: { name: string; preset?: Preset; begin(t: Setup): Promise<void> }[] = [
    {
      name: "end()",
      async begin(t) {
        await t.becomeReady();
        t.exec.end();
        await micro();
      },
    },
    {
      name: "a refusal from afterHello",
      preset: { afterHello: () => Promise.resolve({ code: "uid-state", values: {} } as never) },
      async begin(t) {
        t.hello();
        await micro();
      },
    },
  ];
  for (const c of cases) {
    const t = await setup({
      hook: "endSpawned",
      steps: [() => NEVER()],
      ...(c.preset === undefined ? {} : { preset: c.preset }),
    });
    await c.begin(t);
    assert.equal(t.calls.length, 1, c.name + ": asked");
    assert.deepEqual(t.asked[0]?.found, FOUND, c.name);
    await t.clk.advance(999);
    assert.equal(t.fake.kills.length, 0, c.name + ": the command runs before any group kill");
    await t.clk.advance(1);
    assert.equal(t.fake.kills.length, 1, c.name + ": then the fallback");
  }
  // end() while the child is still starting.
  {
    const t = await setup({ hook: "endSpawned", steps: [() => NEVER()] });
    t.exec.end();
    await micro();
    assert.equal(t.calls.length, 1, "end() while starting: asked");
    assert.equal(t.asked[0]?.found, undefined);
    assert.equal(t.fake.kills.length, 0, "end() while starting: no kill first");
  }
  // An exit nobody asked for.
  {
    const m = manual();
    const t = await setup({ hook: "endSpawned", steps: m.steps });
    await t.becomeReady();
    t.fake.exit(1, null);
    await micro();
    assert.equal(t.calls.length, 1, "unasked exit: asked");
    assert.equal(t.ended.done, false, "the exit alone does not free the slot");
    await m.answer(0);
    assert.equal(t.ended.done, true);
  }
  // A preset's end needs an identified child: for one that was not, the group kill is the end.
  {
    const t = await setup({ steps: [() => COUNT], identify: () => Promise.resolve(undefined) });
    t.hello();
    await micro();
    assert.equal(t.calls.length, 0, "end: not asked for an unidentified child");
    assert.equal(t.fake.kills.length, 1, "end: the group kill goes at once");
  }
  // A refused slot has no child to end.
  {
    const t = await setup({
      hook: "endSpawned",
      steps: [() => COUNT],
      preset: { beforeStart: () => ({ code: "uid-state", values: {} }) as never },
    });
    await micro();
    assert.equal(t.ended.done, true);
    assert.equal(t.calls.length, 0);
  }
});

test("6d.X09 a failed, hung or late endSpawned attempt does not free the slot, whatever Object.prototype holds", async () => {
  // The child has exited in each case, so only the verdict holds the slot.
  const exiting =
    (v: Promise<Verdict> | Verdict): Step =>
    (_n, c) => {
      c.fake.exit(1, null);
      return v;
    };
  {
    const late = defer<Verdict>();
    const t = await setup({
      hook: "endSpawned",
      steps: [exiting(fail("end-failed")), () => late.promise, () => NEVER()],
      identify: () => Promise.resolve(undefined),
    });
    t.hello();
    await micro();
    assert.equal(t.calls.length, 2, "a failed attempt is rerun");
    assert.deepEqual(
      rerunEvents(t).map((e) => e.classification),
      ["end-failed"],
    );
    assert.equal(t.signals[1]?.aborted, false);
    await t.clk.advance(10_000);
    assert.equal(t.signals[1]?.aborted, true, "the hung command is told to stop at the bound");
    late.resolve(COUNT);
    await micro();
    await pass(t, 60_000);
    assert.equal(t.ended.done, false, "an aborted attempt's late count is no count");
    assert.equal(t.lost.done, true, "the slot is lost and stays taken");
  }
  // A verdict with no member of its own borrows none.
  const ended = await polluted({ counted: true }, async () => {
    const t = await setup({
      hook: "endSpawned",
      steps: [exiting({} as Verdict), () => NEVER()],
    });
    await t.becomeReady();
    t.exec.end();
    await micro();
    assert.equal(t.calls.length, 2, "not counted, so rerun");
    return t.ended.done;
  });
  assert.equal(ended, false);
});

test("6d.X10 where the group SIGKILL could not be sent an earlier count is cleared too: ended waits for an attempt begun after the exit", async () => {
  for (const hook of HOOKS) {
    const m = manual();
    const t = await setup({ hook, steps: m.steps });
    refuseKills(t);
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(50);
    await m.answer(0);
    await t.clk.advance(950);
    assert.equal(t.fake.kills.length, 1, hook + ": the kill was tried");
    await t.clk.advance(500);
    t.fake.exit(0, null);
    await micro();
    assert.equal(t.ended.done, false, hook + ": the earlier count does not free the slot");
    assert.equal(t.calls.length, 2, hook + ": a new attempt");
    assert.equal(t.calls[1]?.exitedAtStart, true, hook + ": it began after the exit");
    await m.answer(1);
    assert.equal(t.ended.done, true, hook);
  }
});

test("6d.X11 a child reaped before its exit is delivered gets no group kill at the fallback, and the earlier count stands", async () => {
  for (const hook of HOOKS) {
    const m = manual();
    const t = await setup({ hook, steps: m.steps });
    await t.becomeReady();
    t.exec.end();
    await micro();
    await t.clk.advance(50);
    await m.answer(0);
    let asked = 0;
    t.fake.sp.reaped = () => {
      asked += 1;
      return true;
    };
    await t.clk.advance(950);
    assert.ok(asked > 0, hook + ": the fallback asked whether the child was reaped");
    assert.equal(t.fake.kills.length, 0, hook + ": the pid may be another process's");
    t.fake.exit(0, null);
    await micro();
    assert.equal(t.ended.done, true, hook + ": the count was not cleared");
    assert.equal(t.calls.length, 1, hook + ": no new attempt");
  }
});

// ---- 9h: a child that does not read its answers (https://github.com/restact/restact-js/issues/946) ----------------------

const MIB = 1_048_576;
type Imports9h = { object: Record<string, unknown> };

// A scheduler over the executor and a fake child that has said hello and has its job. Each store call is counted.
async function fakeRun(
  o: {
    onLog?: (e: unknown) => void;
    signal?: AbortSignal;
    clock?: ReturnType<typeof fakeClock>;
  } = {},
) {
  const { clock, ...job } = o;
  const host = await hostFacts();
  const { createScheduler } = await import("../src/scheduler.ts");
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const fake = fakeSpawned({ pid: SP_PID });
  const events: PendingEvent[] = [];
  let spawns = 0;
  const factory = createProcessFactory({
    spec: () => specFor(host),
    pin: host.pin,
    integrity: host.integrity,
    preset: {},
    precompile: "none",
    memoryCeiling: CEILING,
    emit: (e: PendingEvent) => void events.push(e),
    spawn: (): Spawned => {
      spawns++;
      return fake.sp as unknown as Spawned;
    },
    identify: async () => FOUND,
  });
  // The executor itself, for the end() that no scheduler path calls while a job runs.
  let executor: Executor | undefined;
  const sched = createScheduler({
    factory: {
      ...factory,
      start: (slot: number) => (executor = factory.start(slot)),
    },
    size: 1,
    maxWorkers: 1,
    onEvent: (e: PendingEvent) => void events.push(e),
    ...(clock === undefined
      ? {}
      : {
          now: clock.now,
          setTimeout: (fn: () => void, ms: number) => clock.clock.setTimer(ms, fn),
          clearTimeout: (t: unknown) => (t as () => void)(),
        }),
  });
  const got = { calls: 0 };
  const imports: Imports9h = {
    object: {
      get: () => {
        got.calls++;
        return undefined;
      },
    },
  };
  const out = watch(
    sched.submit({
      kind: "run",
      source: "x",
      input: new Uint8Array(),
      correlationId: "9h",
      deadlineMs: 30_000,
      imports,
      ...job,
    }) as Promise<Out>,
  );
  await tick();
  fake.stdout(
    encodeHello({
      version: PROTOCOL_VERSION,
      pid: HELLO_PID,
      pin: host.pin,
      integrity: host.integrity,
    }),
  );
  await tick();
  assert.equal(spawns, 1, "the spawn seam fired");
  assert.equal(fake.writes.length, 1, "the job was written");
  const finish = async (): Promise<void> => {
    fake.exit(null, "SIGKILL");
    await tick();
    await sched.close();
  };
  return { fake, events, got, out, finish, executor: () => executor as Executor };
}

const breachesOf = (events: PendingEvent[]) =>
  events.filter((e) => e.kind === "protocol-breach").map((e) => [e.classification, e.security]);
const UNREAD = [["unread-reply", true]];

test("9h.01 a request from a child with unread bytes is one protocol-breach unread-reply, one group kill and no write", async () => {
  const r = await fakeRun();
  try {
    // The control: a child that has read everything is served.
    r.fake.stdout(getCall("a", 1));
    await tick();
    assert.equal(r.fake.writes.length, 2, "the first request is answered");
    assert.equal(r.got.calls, 1);
    r.fake.setUnsent(1);
    r.fake.stdout(getCall("b", 2));
    await tick();
    assert.deepEqual(breachesOf(r.events), UNREAD);
    assert.equal(r.got.calls, 1, "the store was asked for a child that does not read");
    assert.equal(r.fake.writes.length, 2, "a further write to a child that does not read");
    assert.equal(r.fake.kills.length, 1, "one group kill");
    r.fake.exit(null, "SIGKILL");
    await tick();
    assert.equal(r.out.value?.error?.code, "host-error", JSON.stringify(r.out.value));
    assert.equal(r.fake.kills.length, 1);
  } finally {
    await r.finish();
  }
});

for (const [what, frame] of [
  ["a log line", logFrame("late")],
  ["a done", doneBytes([1, 2, 3])],
] as const) {
  test(
    "9h.02 " + what + " from a child with unread bytes is the same breach and is not taken",
    async () => {
      const lines: unknown[] = [];
      const r = await fakeRun({ onLog: (e) => void lines.push(e) });
      try {
        r.fake.setUnsent(1);
        r.fake.stdout(frame);
        await tick();
        assert.deepEqual(breachesOf(r.events), UNREAD);
        assert.deepEqual(lines, [], "the line reached the sink");
        assert.equal(r.fake.writes.length, 1, "a further write");
        assert.equal(r.fake.kills.length, 1, "one group kill");
        assert.equal(
          r.out.value?.ok,
          false,
          "the caller got the result: " + JSON.stringify(r.out.value),
        );
        assert.equal(r.out.value?.error?.code, "host-error");
      } finally {
        await r.finish();
      }
    },
  );
}

// A scheduler over real children with no wrapper. fixture: the first child runs it in place of the child entry.
// spinMs: how long the host's thread is kept busy after each reply it writes.
async function realRig(o: { size: number; fixture?: string; spinMs?: number }) {
  const host = await hostFacts();
  const { createScheduler } = await import("../src/scheduler.ts");
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  // late: the executor's reads of a count above 0.
  const children: {
    sp: Spawned & { unsentBytes?(): number };
    written: number[];
    held: number;
    late: number;
  }[] = [];
  const events: PendingEvent[] = [];
  let spawns = 0;
  const factory = createProcessFactory({
    spec: () =>
      o.fixture !== undefined && spawns === 0
        ? specFor({ ...host, entry: o.fixture })
        : specFor(host),
    pin: host.pin,
    integrity: host.integrity,
    preset: {},
    precompile: "none",
    memoryCeiling: CEILING,
    emit: (e: PendingEvent) => void events.push(e),
    spawn: (s: SpawnSpec): Spawned => {
      spawns++;
      const real = spawnChild(s) as Spawned & { unsentBytes?(): number };
      const c = { sp: real, written: [] as number[], held: 0, late: 0 };
      children.push(c);
      return {
        ...real,
        write(b: Uint8Array) {
          c.written.push(b.length);
          real.write(b);
          c.held = Math.max(c.held, real.unsentBytes?.() ?? 0);
          // The first write is the job.
          if (o.spinMs !== undefined && c.written.length > 1) {
            const until = performance.now() + o.spinMs;
            while (performance.now() < until);
          }
        },
        unsentBytes() {
          const n = real.unsentBytes();
          if (n > 0) c.late++;
          return n;
        },
      };
    },
  });
  const sched = createScheduler({
    factory,
    size: o.size,
    maxWorkers: o.size,
    onEvent: (e: PendingEvent) => void events.push(e),
  });
  const sample = setInterval(() => {
    for (const c of children) c.held = Math.max(c.held, c.sp.unsentBytes?.() ?? 0);
  }, 10);
  const stop = async (): Promise<void> => {
    clearInterval(sample);
    await reapAll(children.map((c) => c.sp));
    await sched.close();
  };
  return { sched, children, events, stop };
}

// Each object carries its number in its first word and has its own pattern, so a reply taken for another is seen, and so
// is another reply's bytes under the right number. Byte j is (j * 31 + number) % 251: a slice of one long run of j * 31,
// whose start is number / 31, that is number * 81, modulo 251.
function objects() {
  const run = new Uint8Array(MIB + 251);
  for (let i = 0; i < run.length; i++) run[i] = (i * 31) % 251;
  const count = { n: 0 };
  const source = (start: number) => () => {
    const number = start + count.n++;
    const s = (number * 81) % 251;
    const data = run.slice(s, s + MIB);
    new DataView(data.buffer).setUint32(0, number, true);
    return ["application/octet-stream", data];
  };
  return { source, count };
}

// The guest is slow, so of each object it checks the length, the number, the last byte and one byte in every 4093, from a
// place that moves with the number.
const READS = (first: number, reads: number, log: boolean) => `function invoke() {
  for (let i = 0; i < ${reads}; i++) {
    const n = ${first} + i;
    const d = obj.getBytes().data;
    if (d.length !== ${MIB}) return "short at " + n;
    if (new Uint32Array(d.buffer, d.byteOffset, 1)[0] !== n) return "number at " + n;
    if (d[d.length - 1] !== ((d.length - 1) * 31 + n) % 251) return "end at " + n;
    for (let j = 4 + ((n * 13) % 4093); j < d.length; j += 4093)
      if (d[j] !== (j * 31 + n) % 251) return "bytes at " + n;
    ${log ? 'if (i % 4 === 0) log("read " + i);' : ""}
  }
  return "all";
}`;

for (const [what, calls, reads, log] of [
  ["one call", 1, 48, false],
  ["eight calls at once", 8, 25, false],
  ["a call that logs between reads", 1, 40, true],
] as const) {
  test("9h.03 (B2) control, " +
    what +
    ": " +
    String(calls * reads) +
    " objects of 1 MiB from real children, no breach, the right content", {
    skip: LINUX,
    timeout: 60_000,
  }, async () => {
    const r = await realRig({ size: calls });
    try {
      let lines = 0;
      let served = 0;
      const outs = await Promise.all(
        Array.from({ length: calls }, (_, k) => {
          // Numbers differ between the calls too, so a reply that reaches another child is seen.
          const get = objects().source(k * 1000);
          return r.sched.submit({
            kind: "run",
            source: READS(k * 1000, reads, log),
            input: new Uint8Array(),
            correlationId: "c" + String(k),
            deadlineMs: 50_000,
            imports: {
              object: {
                getBytes: () => {
                  served++;
                  return get();
                },
              },
            },
            onLog: () => void lines++,
          }) as Promise<Out>;
        }),
      );
      assert.deepEqual(breachesOf(r.events), []);
      for (const out of outs) {
        assert.equal(out.ok, true, JSON.stringify([out.error, r.events]));
        assert.equal(new TextDecoder().decode(out.value), "all");
      }
      assert.equal(served, calls * reads, "the store was read through the seam");
      assert.equal(lines, log ? reads / 4 : 0);
    } finally {
      await r.stop();
    }
  });
}

const DEAF = fileURLToPath(new URL("./fixtures/process/unread-replies.mjs", import.meta.url));

test("9h.04 (B2) a child that reads no answer is ended at its second request, the host holds one reply, the next call is served", {
  skip: LINUX,
  timeout: 60_000,
}, async () => {
  const r = await realRig({ size: 1, fixture: DEAF });
  try {
    let asked = 0;
    const o = objects();
    const get = o.source(0);
    const out = (await r.sched.submit({
      kind: "run",
      source: "unused",
      input: new Uint8Array(),
      correlationId: "deaf",
      deadlineMs: 30_000,
      imports: {
        object: {
          getBytes: () => {
            asked++;
            return get();
          },
        },
      },
    })) as Out;
    assert.ok(asked >= 1, "the fixture asked for an object");
    const deaf = r.children[0] as (typeof r.children)[number];
    assert.deepEqual(
      breachesOf(r.events),
      UNREAD,
      "asked " + String(asked) + " times, " + String(deaf.written.length - 1) + " replies written",
    );
    assert.equal(out.error?.code, "host-error", JSON.stringify(out));
    assert.equal(asked, 1, "the second request reached the store");
    assert.equal(deaf.written.length, 2, "the job and one reply");
    const reply = deaf.written[1] as number;
    assert.ok(reply > MIB, "the reply carries the object");
    assert.ok(deaf.held > 0 && deaf.held <= reply, "held " + String(deaf.held) + " bytes");

    const next = (await r.sched.submit({
      kind: "run",
      source: "function invoke(input) { return input; }",
      input: enc.encode("next"),
      correlationId: "next",
      deadlineMs: 20_000,
    })) as Out;
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(new TextDecoder().decode(next.value), "next");
    assert.equal(breachesOf(r.events).length, 1, "the honest child was ended");
  } finally {
    await r.stop();
  }
});

// A frame that arrives while the host's write is not yet reported as finished is held for one setImmediate: Node reports
// a write it has finished only when its callback has run, so an honest child can be ahead of the count.

// Each entry is one frame, or several in one chunk; unsent is read at arrival and again after the caller has set it.
const chunk = (...frames: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(frames));
const turns = async (n = 3): Promise<void> => {
  for (let i = 0; i < n; i++) await tick();
};
// The turns that are not a setImmediate: a count read in one of them is read before Node has run the write's callback.
const notYet = async (): Promise<void> => {
  await new Promise<void>((r) => process.nextTick(r));
  await micro();
};

test("9h.06 a count that is 0 by the next immediate ends nothing: a request, a log and a done are each delivered once", async () => {
  for (const [what, frame] of [
    ["request", getCall("a", 1)],
    ["log", logFrame("late")],
    ["done", doneBytes([1, 2, 3])],
  ] as const) {
    const lines: unknown[] = [];
    const r = await fakeRun({ onLog: (e) => void lines.push(e) });
    try {
      r.fake.setUnsent(1);
      r.fake.stdout(frame);
      await notYet();
      r.fake.setUnsent(0);
      await turns();
      assert.deepEqual(breachesOf(r.events), [], what);
      if (what === "request") {
        assert.equal(r.got.calls, 1, what + ": served once");
        assert.equal(r.fake.writes.length, 2, what + ": answered once");
      }
      if (what === "log") assert.equal(lines.length, 1, what + ": the line reaches the sink once");
      if (what === "done") {
        assert.equal(r.out.value?.ok, true, JSON.stringify(r.out.value));
        assert.deepEqual([...(r.out.value?.value ?? [])], [1, 2, 3]);
      }
    } finally {
      await r.finish();
    }
  }
  // The control: a child that has read everything is served in the turn its frame arrives.
  const lines: unknown[] = [];
  const r = await fakeRun({ onLog: (e) => void lines.push(e) });
  try {
    r.fake.stdout(logFrame("now"));
    assert.equal(lines.length, 1, "an added turn on the usual path");
  } finally {
    await r.finish();
  }
});

const said = (lines: unknown[]) => lines.map((e) => JSON.parse((e as { line: string }).line));

test("9h.07 frames behind a held one, in its chunk or a later one, are delivered in order and none twice", async () => {
  for (const [what, chunks] of [
    ["two in one chunk", [chunk(logFrame("a"), logFrame("b"))]],
    ["three in one chunk", [chunk(logFrame("a"), logFrame("b"), logFrame("c"))]],
    ["one that arrives while one is held", [logFrame("a"), logFrame("b")]],
  ] as const) {
    const lines: unknown[] = [];
    const r = await fakeRun({ onLog: (e) => void lines.push(e) });
    try {
      r.fake.setUnsent(1);
      for (const c of chunks) r.fake.stdout(c);
      await notYet();
      assert.deepEqual(lines, [], what + ": a frame passed the held one");
      r.fake.setUnsent(0);
      await turns();
      const want = what === "three in one chunk" ? ["a", "b", "c"] : ["a", "b"];
      assert.deepEqual(said(lines), want, what);
      assert.deepEqual(breachesOf(r.events), [], what);
      r.fake.stdout(doneBytes([7]));
      await turns();
      assert.equal(r.out.value?.ok, true, what + ": " + JSON.stringify(r.out.value));
    } finally {
      await r.finish();
    }
  }
  // Each frame behind is under the same rule: the count is above 0 again when the second is reached.
  const lines: unknown[] = [];
  let fake: ReturnType<typeof fakeSpawned> | undefined;
  const r = await fakeRun({
    onLog: (e) => {
      lines.push(e);
      if (lines.length === 1) fake?.setUnsent(1);
    },
  });
  fake = r.fake;
  try {
    r.fake.setUnsent(1);
    r.fake.stdout(chunk(logFrame("a"), logFrame("b"), doneBytes([7])));
    r.fake.setUnsent(0);
    await tick();
    assert.deepEqual(said(lines), ["a"], "the second frame was not held");
    r.fake.setUnsent(0);
    await turns();
    assert.deepEqual(said(lines), ["a", "b"]);
    assert.deepEqual(breachesOf(r.events), []);
    assert.equal(r.out.value?.ok, true, JSON.stringify(r.out.value));
  } finally {
    await r.finish();
  }
});

test("9h.08 an exit in the turn a frame is held does not overtake it", async () => {
  // A done, alone and behind a log: the result is not lost to the exit.
  for (const frames of [[doneBytes([1, 2, 3])], [logFrame("a"), doneBytes([1, 2, 3])]]) {
    const lines: unknown[] = [];
    const r = await fakeRun({ onLog: (e) => void lines.push(e) });
    try {
      r.fake.setUnsent(1);
      r.fake.stdout(chunk(...frames));
      // A destroyed stdin counts 0.
      r.fake.setUnsent(0);
      r.fake.exit(0, null);
      await turns();
      assert.equal(r.out.value?.ok, true, JSON.stringify([r.out.value, r.events]));
      assert.deepEqual([...(r.out.value?.value ?? [])], [1, 2, 3]);
      assert.deepEqual(said(lines), frames.length === 2 ? ["a"] : []);
      assert.deepEqual(breachesOf(r.events), []);
    } finally {
      await r.finish();
    }
  }
  // A request: what the caller and the operator see is what an exit right after a served request gives.
  const seen: unknown[] = [];
  for (const unsent of [0, 1]) {
    const r = await fakeRun();
    try {
      r.fake.setUnsent(unsent);
      r.fake.stdout(getCall("a", 1));
      r.fake.setUnsent(0);
      r.fake.exit(1, null);
      await turns();
      assert.deepEqual(breachesOf(r.events), []);
      assert.equal(
        r.got.calls,
        1,
        "the request is handled before the exit, unsent " + String(unsent),
      );
      assert.equal(r.out.done, true);
      seen.push([r.out.value?.error?.code, r.events.map((e) => e.kind)]);
    } finally {
      await r.finish();
    }
  }
  assert.deepEqual(seen[1], seen[0]);
});

// unread: the count once the end has begun. A deaf child's stays above 0, and the end is still all that happens.
for (const [how, code, unread] of [
  ["abort", "timeout", 0], // #240: an aborted call is a timeout
  ["deadline", "timeout", 0],
  ["end()", "host-error", 0],
  ["deadline", "timeout", 1],
  ["end()", "host-error", 1],
] as const) {
  test(
    "9h.09 " +
      how +
      " while a frame is held" +
      (unread === 0 ? "" : ", the reply still unread") +
      ": one end, no breach, no frame delivered",
    async () => {
      const lines: unknown[] = [];
      const clk = fakeClock();
      const abort = new AbortController();
      const r = await fakeRun({
        onLog: (e) => void lines.push(e),
        signal: abort.signal,
        clock: clk,
      });
      try {
        r.fake.setUnsent(1);
        r.fake.stdout(chunk(logFrame("a"), getCall("a", 1), doneBytes([1])));
        if (how === "abort") abort.abort();
        // The first due timer fires before advance's first await, so it lands while the frame is held.
        else if (how === "deadline") void clk.advance(30_000);
        else r.executor().end();
        r.fake.setUnsent(unread);
        await turns();
        assert.deepEqual(breachesOf(r.events), []);
        assert.deepEqual(lines, [], "a frame was delivered after the end");
        assert.equal(r.got.calls, 0);
        assert.equal(r.fake.writes.length, 1, "a write after the end");
        assert.equal(r.fake.kills.length, 1, "one group kill");
        r.fake.exit(null, "SIGKILL");
        await turns();
        assert.equal(r.fake.kills.length, 1, "a second kill");
        assert.equal(r.out.value?.error?.code, code, JSON.stringify(r.out.value));
      } finally {
        await r.finish();
      }
    },
  );
}

test("9h.10 a count still above 0 at the immediate is one unread-reply, and nothing behind the held frame is taken", async () => {
  const lines: unknown[] = [];
  const r = await fakeRun({ onLog: (e) => void lines.push(e) });
  try {
    r.fake.setUnsent(1);
    r.fake.stdout(chunk(logFrame("a"), logFrame("b")));
    r.fake.stdout(getCall("a", 1));
    await notYet();
    assert.deepEqual(
      breachesOf(r.events),
      [],
      "the child was ended before the count was read again",
    );
    assert.equal(r.fake.kills.length, 0);
    await turns();
    assert.deepEqual(breachesOf(r.events), UNREAD);
    assert.deepEqual(lines, []);
    assert.equal(r.got.calls, 0);
    assert.equal(r.fake.writes.length, 1);
    assert.equal(r.fake.kills.length, 1, "one group kill");
  } finally {
    await r.finish();
  }
});

// The control for the held frame on real pipes. The host spins after each reply, so libuv reads the child's next call
// before it has run the write's callback. An honest child is never ended for that, however often it happens.
const LATE = fileURLToPath(new URL("./fixtures/process/late-write.mjs", import.meta.url));

test("9h.11 control, a real child whose next call arrives before the reply is reported written is not ended", {
  skip: LINUX,
  timeout: 150_000,
}, async (t) => {
  const r = await realRig({ size: 1, fixture: LATE, spinMs: 4 });
  try {
    let served = 0;
    const reply = new Uint8Array(230_000);
    const out = (await r.sched.submit({
      kind: "run",
      source: "unused",
      input: new Uint8Array(),
      correlationId: "late",
      deadlineMs: 120_000,
      imports: {
        compose: {
          invoke: () => {
            served++;
            return reply;
          },
        },
      },
    })) as Out;
    const child = r.children[0] as (typeof r.children)[number];
    // Not asserted: how often a write is late is the kernel's and libuv's.
    t.diagnostic("late counts " + String(child.late) + " of " + String(served));
    assert.deepEqual(breachesOf(r.events), [], "after " + String(served) + " calls");
    assert.equal(out.ok, true, JSON.stringify([out.error, r.events]));
    assert.deepEqual([...(out.value ?? [])], [1, 2, 3]);
    assert.equal(served, 300, "the store was read through the seam");
    assert.equal(child.written.length, 301, "the spin followed each of the replies");
  } finally {
    await r.stop();
  }
});

const NO_READ = fileURLToPath(new URL("./fixtures/process/reads-nothing.mjs", import.meta.url));

test("9h.12 unsentBytes is 0 once stdin is destroyed", {
  skip: LINUX,
  timeout: 20_000,
}, async () => {
  const host = await hostFacts();
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  const sp = spawnChild(specFor({ ...host, entry: NO_READ }));
  try {
    sp.write(new Uint8Array(MIB));
    assert.ok(sp.unsentBytes() > 0, "the pipe took a whole MiB from a child that reads nothing");
    sp.release();
    assert.equal(sp.unsentBytes(), 0);
  } finally {
    await reapAll([sp]);
  }
});
