// Task 7 (slice 7, 7g): the uid preset at run time (ADR 0024 sections 7 and 8, issue #560). Ids 7g.01 to 7g.12 (some with a letter suffix)
// are pure and run under the plain command; 7g.K01 to 7g.K03 start the helper, whose program calls kill(-1), so they skip unless
// RESTACT_UID=1 and run only in the orchestrator's container lines and in CI's uid job, never on the host.
//
// Each test loads the modules under test inside its body, so a missing module or export fails the test that needs it with a
// message that names it, and not the whole file (as process-uid-end.test.ts does).
//
// Seams this file fixes (the plan's signatures are illustrative; an implementer follows these or changes the test with a reason):
//   startRuntimeHelper(o, deps?: { start?(o: StartHelperOptions): Promise<Helper | Refusal>; holders?(lo, hi): readonly number[] })
//       the second argument is new: start stands in for startHelper, so a restart can fail without a process, and holders for
//       holdersOfIds, which the spare-uid scan after each start reads as holders(spare, spare).
//   uidRuntime({ range, helper, io? }).end(c) reads the helper through helper.current() at each call.
//   A refused first start rejects startRuntimeHelper with a ProcessPoolRefusedError (helper-start); no run-time path throws one.
//   The stand-in pid 4194306 is above Linux's largest pid_max. Every stand-in test blocks process.kill, and the tests that
//   name a signal assert that none left the test.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { Spawned } from "../src/node/process/spawn.ts";
import type { Helper, HelperExit, StartHelperOptions } from "../src/node/process/uid.ts";
import { ProcessPoolRefusedError, type Refusal } from "../src/process/refusals.ts";
import { type Sent, spyKills, startOf } from "./process-bwrap-helpers.ts";
import { LINUX, show, sleep } from "./process-proof-helpers.ts";
import {
  holdersOfRange,
  K3,
  killGroup,
  needUid,
  SLOTS,
  type Slot,
  STRAY,
  spawnSlot,
  until,
} from "./process-uid-helpers.ts";

const PURE = { skip: LINUX, timeout: 10_000 };

// ---- the shapes under test (local, so a missing export is a failed assertion and not a type error) -------------------

type Ev = {
  kind: string;
  slot: number | null;
  correlationId: string | null;
  classification: string;
  security: boolean;
  fix?: string;
  pid?: number;
};
type Clock = { now(): number; setTimer(ms: number, fn: () => void): () => void };
type RuntimeHelper = {
  current(): Helper | undefined;
  blocked(): { message: string; fix: string } | undefined;
  close(): Promise<void>;
};
type RunningChild = {
  slot: number;
  spawned: Spawned;
  helloPid: number;
  found: { pid: number; startTime: bigint };
};
type EndVerdict = { counted: boolean; why?: string; fallbackAt?: number };
type UidRuntime = {
  beforeStart?(slot: number): Refusal | undefined;
  end?(c: RunningChild): Promise<EndVerdict>;
  blocked?(): { message: string; fix: string } | undefined;
};
type EndIo = {
  readStat?: (pid: number) => string;
  holders?: (uid: number) => readonly number[];
  now?: () => number;
};
type StartFn = (o: StartHelperOptions) => Promise<Helper | Refusal>;
type SpareScan = (lo: number, hi: number) => readonly number[];
type StartRuntime = (
  o: StartHelperOptions & { emit(e: Ev): void; clock?: Clock },
  deps?: { start?: StartFn; holders?: SpareScan },
) => Promise<RuntimeHelper>;
type MakeRuntime = (o: {
  range: { uidBase: number; slots: number };
  helper: RuntimeHelper;
  io?: EndIo;
}) => UidRuntime;

// A variable specifier keeps tsc from resolving the modules, so a missing one is a failed test and not a type error.
const HELPER_RUNTIME = "../src/node/process/helperRuntime.ts";
const UID_RUN = "../src/node/process/uidRun.ts";
async function startRuntimeX(): Promise<StartRuntime> {
  const m = (await import(HELPER_RUNTIME).catch((e: unknown) =>
    assert.fail("src/node/process/helperRuntime.ts cannot be loaded: " + String(e)),
  )) as { startRuntimeHelper?: StartRuntime };
  if (typeof m.startRuntimeHelper !== "function") {
    assert.fail("startRuntimeHelper is not exported by src/node/process/helperRuntime.ts");
  }
  return m.startRuntimeHelper;
}
async function uidRuntimeX(): Promise<MakeRuntime> {
  const m = (await import(UID_RUN).catch((e: unknown) =>
    assert.fail("src/node/process/uidRun.ts cannot be loaded: " + String(e)),
  )) as { uidRuntime?: MakeRuntime };
  if (typeof m.uidRuntime !== "function") {
    assert.fail("uidRuntime is not exported by src/node/process/uidRun.ts");
  }
  return m.uidRuntime;
}

// ---- stand-ins ------------------------------------------------------------------------------------------------------------

const BASE = 300_000;
const RANGE = { uidBase: BASE, slots: 4 };
const OPTS: StartHelperOptions = {
  node: "/stand/in/node",
  root: "/stand/in/root",
  range: RANGE,
  id: "7g",
  setpriv: "/usr/bin/setpriv",
};
const FAKE = { pid: 4_194_306, startTime: 777n };
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

const BLOCKED = {
  message:
    "operator: the process pool cannot start a child while its helper is down; read the host's log",
  fix: "the helper that ends the uid preset's children stopped; the pool starts another after 1 s, doubling to 30 s; if it never comes back, restart the container",
};
const CLOSE_FIX =
  "some slots may keep their processes until a new helper clears the range or the container restarts";

const REFUSED: Refusal = { code: "helper-start", values: { status: "refuse slot", step: "kill" } };
const CLOSE_REFUSED: Refusal = {
  code: "helper-start",
  values: { status: "timeout", step: "close" },
};
const NO_START: Refusal = {
  code: "helper-start",
  values: { status: "not started", step: "spawn" },
};

// A clock the test drives: a timer fires when advance() reaches it, in due order, with the microtasks flushed after each.
function fakeClock(): Clock & { advance(ms: number): Promise<void>; timers(): number } {
  let t = 1_000_000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => t,
    setTimer(ms, fn) {
      const id = ++seq;
      timers.set(id, { at: t + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    timers: () => timers.size,
    async advance(ms) {
      const target = t + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const e of timers)
          if (e[1].at <= target && (next === undefined || e[1].at < next[1].at)) next = e;
        if (next === undefined) break;
        timers.delete(next[0]);
        t = Math.max(t, next[1].at);
        next[1].fn();
        await flush();
      }
      t = target;
      await flush();
    },
  };
}

// A helper whose answers the test scripts; every call is logged in the shared order.
function fakeHelper(
  log: string[],
  o: {
    pid?: number;
    kill?: (slot: number) => Promise<{ ok: true } | Refusal>;
    close?: () => Promise<{ ok: true } | Refusal>;
  } = {},
) {
  let exit: (x: HelperExit) => void = () => undefined;
  const exited = new Promise<HelperExit>((r) => {
    exit = r;
  });
  const calls = { kill: [] as number[], close: 0 };
  const helper: Helper = {
    pid: o.pid ?? 4_194_307,
    startTime: 5n,
    exited,
    async kill(slot) {
      calls.kill.push(slot);
      log.push("kill " + String(slot) + " asked");
      const r = o.kill === undefined ? { ok: true as const } : await o.kill(slot);
      log.push("kill " + String(slot) + " answered");
      return r;
    },
    async close() {
      calls.close++;
      log.push("close");
      return o.close === undefined ? { ok: true } : o.close();
    },
    async abandon() {
      log.push("abandon");
    },
  };
  return { helper, calls, exit };
}
type FakeHelper = ReturnType<typeof fakeHelper>;

// The child's side: alive until it dies; its uid is held while it lives and while "held" lists others.
function world(log: string[], o: { slot?: number; dieAfterMs?: number } = {}) {
  let alive = true;
  let resolveExit: (x: { code: number | null; signal: string | null; atMs: number }) => void = () =>
    undefined;
  const exited = new Promise<{ code: number | null; signal: string | null; atMs: number }>((r) => {
    resolveExit = r;
  });
  const w = {
    held: [] as number[],
    groupKills: 0,
    groupKillAt: undefined as number | undefined,
    holderReads: [] as number[],
    die(): void {
      if (!alive) return;
      alive = false;
      resolveExit({ code: null, signal: "SIGKILL", atMs: Date.now() });
    },
    child: {
      slot: o.slot ?? 3,
      helloPid: FAKE.pid,
      found: { pid: FAKE.pid, startTime: FAKE.startTime },
      spawned: {
        id: "stand-in",
        pid: FAKE.pid,
        argv: [],
        exited,
        reaped: () => !alive,
        unsentBytes: () => 0,
        closeStdin(): void {},
        killGroup(): boolean {
          log.push("group");
          w.groupKills++;
          w.groupKillAt = Date.now();
          const was = alive;
          // The child outlives the signal by dieAfterMs, so an end that stamps its time late is caught.
          setTimeout(() => w.die(), o.dieAfterMs ?? 0);
          return was;
        },
      } as unknown as Spawned,
    } as RunningChild,
    io: {
      readStat: (pid: number): string => {
        if (pid === FAKE.pid && alive) {
          return (
            String(pid) +
            " (node) S 1 " +
            String(pid) +
            " " +
            String(pid) +
            " 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 " +
            FAKE.startTime.toString() +
            " 0 0\n"
          );
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      holders: (uid: number): readonly number[] => {
        log.push("holders");
        w.holderReads.push(uid);
        return alive ? [FAKE.pid, ...w.held] : w.held;
      },
    } as Required<EndIo>,
  };
  return w;
}

// The runtime helper over a scripted start; the first start gives h1 and each later one the next of "later".
async function rig(
  first: FakeHelper | Refusal,
  later: (Refusal | FakeHelper)[] = [],
  io?: EndIo,
  holders: SpareScan = () => [],
) {
  const startRuntime = await startRuntimeX();
  const make = await uidRuntimeX();
  const clock = fakeClock();
  const events: Ev[] = [];
  const startedAt: number[] = [];
  let n = 0;
  const queue = [first, ...later];
  const start: StartFn = async () => {
    startedAt.push(clock.now());
    const next = queue[Math.min(n++, queue.length - 1)];
    if (next === undefined || "code" in next) return next ?? NO_START;
    return next.helper;
  };
  const helper = await startRuntime(
    { ...OPTS, emit: (e) => events.push(e), clock },
    { start, holders },
  );
  const rt = make({ range: RANGE, helper, ...(io === undefined ? {} : { io }) });
  return { clock, events, startedAt, helper, rt, starts: () => startedAt.length };
}

// Blocks every signal so a code path that signals by pid cannot reach the kernel, and returns what it tried.
async function guarded<T>(body: () => Promise<T>): Promise<{ r: T; sent: Sent[] }> {
  const spy = spyKills(() => false);
  try {
    const r = await body();
    return { r, sent: spy.sent.filter((k) => k.signal !== 0) };
  } finally {
    spy.restore();
  }
}
const kinds = (es: Ev[], kind: string): Ev[] => es.filter((e) => e.kind === kind);

// ---- 7g.01 ------------------------------------------------------------------------------------------------------------------

test(
  "7g.01 beforeStart: a process holding the slot's uid refuses the start with uid-range-busy naming its pid",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log);
    const holders = (uid: number): readonly number[] => (uid === BASE + 3 ? [5555] : []);
    const { helper } = { helper: fakeHelper(log) };
    const r = await rig(helper, [], { ...w.io, holders });
    assert.equal(typeof r.rt.beforeStart, "function", "the runtime has a beforeStart");
    const busy = r.rt.beforeStart?.(3);
    assert.equal(busy?.code, "uid-range-busy", show(busy));
    const values = busy?.values as Record<string, unknown>;
    assert.match(String(values["pids"]), /\b5555\b/, "the refusal names the pid: " + show(busy));
    assert.match(String(values["ids"]), new RegExp("\\b" + String(BASE + 3) + "\\b"));
    assert.equal(r.rt.beforeStart?.(2), undefined, "a slot whose uid nobody holds starts");
    assert.equal(r.rt.beforeStart?.(0), undefined);
  },
);

// ---- 7g.02 ------------------------------------------------------------------------------------------------------------------

test(
  "7g.02 end: the scan begins after the kill answered; holders [] and the exit seen count; a holder left does not",
  PURE,
  async () => {
    {
      const log: string[] = [];
      const w = world(log, { slot: 3 });
      const fh = fakeHelper(log, {
        kill: async () => {
          await sleep(30);
          w.die();
          return { ok: true };
        },
      });
      const r = await rig(fh, [], w.io);
      const { r: v, sent } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
      assert.deepEqual(fh.calls.kill, [3], "the helper was asked for slot 3 (the intercept fired)");
      const answered = log.indexOf("kill 3 answered");
      const firstScan = log.indexOf("holders");
      assert.ok(
        answered >= 0 && firstScan > answered,
        "the first scan follows the answer: " + log.join(","),
      );
      assert.ok(
        w.holderReads.every((u) => u === BASE + 3),
        "the scan reads slot 3's uid: " + w.holderReads.join(","),
      );
      assert.equal(v.counted, true, show(v));
      assert.equal(w.groupKills, 0, "a clean end sends no group kill");
      assert.deepEqual(sent, [], "no signal by pid");
    }
    {
      const log: string[] = [];
      const w = world(log, { slot: 3 });
      w.held = [5556];
      const fh = fakeHelper(log, {
        kill: async () => {
          w.die();
          return { ok: true };
        },
      });
      const r = await rig(fh, [], w.io);
      const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
      assert.equal(
        v.counted,
        false,
        "the helper's ok does not pass an end while a process holds the uid: " + show(v),
      );
      assert.equal(v.why, "uid-holders");
    }
  },
);

// ---- 7g.03 ------------------------------------------------------------------------------------------------------------------

test(
  "7g.03 a refused kill line: not counted, helper-died kill-refused once, blocked, and no further kill line",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log, { slot: 3 });
    const fh = fakeHelper(log, {
      kill: async () => {
        // The real helper ends itself after a refused line; its exit follows the refusal.
        setImmediate(() => fh.exit({ code: 1, signal: null }));
        return REFUSED;
      },
    });
    const r = await rig(fh, [], w.io);
    const { r: v, sent } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
    await flush();
    assert.deepEqual(fh.calls.kill, [3], "the kill line was sent once (the intercept fired)");
    assert.equal(v.counted, false, show(v));
    const died = kinds(r.events, "helper-died");
    assert.equal(
      died.length,
      1,
      "helper-died once, not again for the exit that follows: " + show(r.events),
    );
    assert.equal(died[0]?.classification, "kill-refused");
    assert.deepEqual(r.helper.blocked(), BLOCKED);
    assert.equal(r.helper.current(), undefined, "no helper while it is down");
    assert.deepEqual(r.rt.blocked?.(), BLOCKED, "the preset reports the same block to the pool");
    // A second end must not write to the refused helper.
    const w2 = world(log, { slot: 1 });
    await guarded(() => r.rt.end?.(w2.child) as Promise<EndVerdict>);
    assert.deepEqual(fh.calls.kill, [3], "no further kill line to that helper");
    assert.deepEqual(sent, [], "no signal by pid");
  },
);

// ---- 7g.04 ------------------------------------------------------------------------------------------------------------------

test(
  "7g.04 helper exit: helper-died exited once; restarts at 1,000, 3,000, 7,000 ms with gaps capped at 30,000; the first success unblocks",
  PURE,
  async () => {
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    const fails = Array.from({ length: 8 }, () => NO_START);
    const r = await rig(h1, [...fails, h2]);
    assert.equal(r.starts(), 1);
    assert.equal(r.helper.current(), h1.helper);
    assert.equal(r.helper.blocked(), undefined, "up: not blocked");
    const t0 = r.clock.now();
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    const died = kinds(r.events, "helper-died");
    assert.equal(died.length, 1, show(r.events));
    assert.equal(died[0]?.classification, "exited");
    assert.deepEqual(r.helper.blocked(), BLOCKED);
    assert.equal(r.helper.current(), undefined);
    await r.clock.advance(999);
    assert.equal(r.starts(), 1, "no restart before 1,000 ms");
    await r.clock.advance(1);
    assert.equal(r.starts(), 2, "the first restart at 1,000 ms");
    assert.deepEqual(r.helper.blocked(), BLOCKED, "a failed restart leaves it blocked");
    await r.clock.advance(200_000);
    assert.deepEqual(
      r.startedAt.slice(1).map((t) => t - t0),
      [1000, 3000, 7000, 15000, 31000, 61000, 91000, 121000, 151000],
      "gaps 1, 2, 4, 8, 16 s, then 30 s",
    );
    assert.equal(kinds(r.events, "helper-restarted").length, 1, show(r.events));
    assert.equal(r.helper.blocked(), undefined, "the first success unblocks");
    assert.equal(r.helper.current(), h2.helper);
    assert.equal(r.starts(), 10, "no restart once one succeeded");
    assert.equal(
      kinds(r.events, "helper-died").length,
      1,
      "one death, however many restarts failed",
    );
  },
);

// ---- 7g.05 ------------------------------------------------------------------------------------------------------------------

test(
  "7g.05 blocked end: the group SIGKILL first, no kill line, and counted false why helper-down (ADR 0024 section 8)",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log, { slot: 3 });
    const h1 = fakeHelper(log);
    const r = await rig(h1, [NO_START], w.io);
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    assert.ok(r.helper.blocked() !== undefined, "the helper is down (the intercept fired)");
    log.length = 0;
    const { r: v, sent } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
    assert.equal(
      log[0],
      "group",
      "the group SIGKILL is the first thing the end does: " + log.join(","),
    );
    assert.ok(
      !log.some((l) => l.startsWith("kill")),
      "no kill line while the helper is down: " + log.join(","),
    );
    assert.deepEqual(h1.calls.kill, []);
    assert.equal(w.groupKills, 1);
    assert.equal(
      typeof v.fallbackAt,
      "number",
      "the verdict reports when the group kill went: " + show(v),
    );
    // ADR 0024 section 8: with no helper nothing proves the uid was swept, so the end is not counted; a rerun through the
    // restarted helper counts it.
    assert.equal(v.counted, false, show(v));
    assert.equal(v.why, "helper-down");
    assert.deepEqual(sent, [], "no signal by pid: the group kill is the spawned process's own");
  },
);

test(
  "7g.05 blocked end: an exit seen with a process still holding the uid is not counted either",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log, { slot: 3 });
    w.held = [9001];
    const h1 = fakeHelper(log);
    const r = await rig(h1, [NO_START], w.io);
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
    assert.equal(w.groupKills, 1);
    assert.equal(
      v.counted,
      false,
      "the exit alone counts nothing without the /proc scan: " + show(v),
    );
    assert.equal(v.why, "uid-holders");
  },
);

// ---- 7g.07 (before 7g.06, which reads what these produce) --------------------------------------------------------------------

test(
  "7g.07 close: helper.close() once, after the last end; a refusal is helper-died close-refused and close() still resolves",
  PURE,
  async () => {
    {
      const log: string[] = [];
      const h = fakeHelper(log);
      const r = await rig(h);
      for (const slot of [1, 2]) {
        const w = world(log, { slot });
        // The fake world's kill answer comes from the helper, so the child exits when asked.
        const io = { ...w.io };
        const rt = (await uidRuntimeX())({ range: RANGE, helper: r.helper, io });
        w.die();
        await guarded(() => rt.end?.(w.child) as Promise<EndVerdict>);
      }
      assert.deepEqual(h.calls.kill, [1, 2]);
      assert.equal(h.calls.close, 0, "nothing closes the helper before the pool does");
      await r.helper.close();
      await r.helper.close();
      assert.equal(h.calls.close, 1, "the helper is closed once");
      assert.ok(log.lastIndexOf("close") > log.lastIndexOf("kill 2 answered"), log.join(","));
      h.exit({ code: 0, signal: null });
      await flush();
      await r.clock.advance(120_000);
      assert.equal(
        kinds(r.events, "helper-died").length,
        0,
        "a close the pool asked for is not a death: " + show(r.events),
      );
      assert.equal(r.starts(), 1, "a closed helper is not restarted");
    }
    {
      const log: string[] = [];
      const h = fakeHelper(log, { close: async () => CLOSE_REFUSED });
      const r = await rig(h);
      await r.helper.close();
      h.exit({ code: null, signal: "SIGKILL" });
      await flush();
      const died = kinds(r.events, "helper-died");
      assert.equal(died.length, 1, show(r.events));
      assert.equal(died[0]?.classification, "close-refused");
      assert.ok(
        died[0]?.fix?.includes(CLOSE_FIX),
        "the fix says some slots may keep their processes: " + show(died[0]),
      );
      await r.clock.advance(120_000);
      assert.equal(r.starts(), 1, "no restart after the pool's close");
    }
    {
      const log: string[] = [];
      const h = fakeHelper(log, { close: () => Promise.reject(new Error("close broke")) });
      const r = await rig(h);
      await assert.doesNotReject(r.helper.close(), "close never throws");
    }
  },
);

// ---- 7g.06 ------------------------------------------------------------------------------------------------------------------

test(
  "7g.06 #560: no run-time text says the pool did not start, and nothing thrown is a ProcessPoolRefusedError",
  PURE,
  async () => {
    const texts: string[] = [];
    const thrown: unknown[] = [];
    const grab = async <T>(f: () => Promise<T>): Promise<T | undefined> => {
      try {
        return (await guarded(f)).r;
      } catch (e) {
        thrown.push(e);
        return undefined;
      }
    };
    {
      const log: string[] = [];
      const w = world(log, { slot: 3 });
      const fh = fakeHelper(log, {
        kill: async () => {
          setImmediate(() => fh.exit({ code: 1, signal: null }));
          return REFUSED;
        },
      });
      const r = await rig(fh, [NO_START], w.io);
      texts.push(show(await grab(() => r.rt.end?.(w.child) as Promise<EndVerdict>)));
      await flush();
      await r.clock.advance(1000);
      texts.push(show(r.helper.blocked()), show(r.rt.blocked?.()), show(r.events));
      assert.ok(
        kinds(r.events, "helper-died").length >= 1,
        "the helper-died of 7g.03 is among the texts",
      );
    }
    {
      const log: string[] = [];
      const w = world(log, { slot: 2 });
      const h1 = fakeHelper(log);
      const r = await rig(h1, [NO_START], w.io);
      h1.exit({ code: null, signal: "SIGKILL" });
      await flush();
      texts.push(show(await grab(() => r.rt.end?.(w.child) as Promise<EndVerdict>)));
      texts.push(show(r.helper.blocked()), show(r.events));
      assert.ok(w.groupKills >= 1, "the blocked end of 7g.05 ran");
    }
    {
      const log: string[] = [];
      const h = fakeHelper(log, { close: async () => CLOSE_REFUSED });
      const r = await rig(h);
      await grab(() => r.helper.close());
      h.exit({ code: null, signal: "SIGKILL" });
      await flush();
      texts.push(show(r.events));
      assert.equal(kinds(r.events, "helper-died")[0]?.classification, "close-refused");
    }
    assert.deepEqual(thrown, [], "no run-time path throws");
    for (const t of texts) {
      assert.doesNotMatch(t, /did not start|could not start/i, "#560: " + t);
    }
    assert.ok(
      texts.some((t) => t.includes("helper")),
      "the texts were collected",
    );
  },
);

// ---- 7g.08 (extra, the startup half of the plan's interface) ----------------------------------------------------------------

test(
  "7g.08 a refused first start rejects as helper-start and schedules no restart",
  PURE,
  async () => {
    const startRuntime = await startRuntimeX();
    const clock = fakeClock();
    let calls = 0;
    const events: Ev[] = [];
    const err = await startRuntime(
      { ...OPTS, emit: (e) => events.push(e), clock },
      {
        start: async () => {
          calls++;
          return NO_START;
        },
      },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(
      err instanceof ProcessPoolRefusedError,
      "startup refusals are the pool's start refusals: " + String(err),
    );
    assert.equal((err as ProcessPoolRefusedError).code, "helper-start");
    await clock.advance(120_000);
    assert.equal(calls, 1, "no restart loop behind a pool that never started");
    assert.deepEqual(events, [], "no run-time event for a startup refusal");
  },
);

// ---- the end through a restarted helper, the spare scan, the close during a restart and the end's verdict fields ----

test(
  "7g.05 a rerun after the helper restarts counts the end through the helper",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log, { slot: 3 });
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    const r = await rig(h1, [h2], w.io);
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    const first = await (r.rt.end?.(w.child) as Promise<EndVerdict>);
    assert.equal(first.counted, false, show(first));
    await r.clock.advance(1000);
    assert.equal(r.helper.current(), h2.helper, "the helper is back");
    const again = await (r.rt.end?.(w.child) as Promise<EndVerdict>);
    assert.deepEqual(h2.calls.kill, [3], "the rerun asks the new helper");
    assert.equal(again.counted, true, show(again));
  },
);

test(
  "7g.10 a child that exited before its end was asked: the helper's ok and holders [] count; holders [5556] do not",
  PURE,
  async () => {
    for (const [held, counted, why] of [
      [[], true, undefined],
      [[5556], false, "uid-holders"],
    ] as const) {
      const log: string[] = [];
      const w = world(log, { slot: 3 });
      w.held = [...held];
      w.die();
      const fh = fakeHelper(log);
      const r = await rig(fh, [], w.io);
      const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
      assert.deepEqual(fh.calls.kill, [3], "the helper was asked (the intercept fired)");
      assert.equal(v.counted, counted, show(v));
      assert.equal(v.why, why);
    }
  },
);

test(
  "7g.09 spare scan: a holder of the spare uid after the first start abandons the helper and rejects uid-range-busy",
  PURE,
  async () => {
    const startRuntime = await startRuntimeX();
    const log: string[] = [];
    const fh = fakeHelper(log);
    const scans: [number, number][] = [];
    const err = await startRuntime(
      { ...OPTS, emit: () => undefined, clock: fakeClock() },
      {
        start: async () => fh.helper,
        holders: (lo, hi) => {
          scans.push([lo, hi]);
          return [7777];
        },
      },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.deepEqual(
      scans,
      [[BASE + 4, BASE + 4]],
      "the spare uid is scanned once (the intercept fired)",
    );
    assert.ok(err instanceof ProcessPoolRefusedError, "the pool's start refusal: " + String(err));
    assert.equal((err as ProcessPoolRefusedError).code, "uid-range-busy");
    const values = (err as ProcessPoolRefusedError).refusals[0]?.values as Record<string, unknown>;
    assert.match(String(values["pids"]), /\b7777\b/);
    assert.ok(log.includes("abandon"), "the helper is abandoned: " + log.join(","));
    assert.deepEqual(fh.calls.kill, [], "no kill line: it would reach the other pool's processes");
    assert.equal(fh.calls.close, 0, "no close: its sweep would reach them too");
  },
);

test("7g.09 spare scan: the new helper's own pid is not a holder", PURE, async () => {
  const log: string[] = [];
  const fh = fakeHelper(log, { pid: 4_194_309 });
  const r = await rig(fh, [], undefined, () => [4_194_309]);
  assert.equal(r.helper.current(), fh.helper, "started");
  assert.ok(!log.includes("abandon"));
});

test(
  "7g.09 spare scan: a restart that finds a holder is abandoned, counts as failed and backs off",
  PURE,
  async () => {
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    const h3 = fakeHelper(log, { pid: 4_194_309 });
    let scan = 0;
    const r = await rig(h1, [h2, h3], undefined, () => (++scan === 2 ? [7777] : []));
    const t0 = r.clock.now();
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    await r.clock.advance(1000);
    assert.equal(r.starts(), 2);
    assert.equal(
      kinds(r.events, "helper-restarted").length,
      0,
      "no restart while a holder is there",
    );
    assert.ok(r.helper.blocked() !== undefined);
    assert.equal(
      h2.calls.kill.length + h2.calls.close,
      0,
      "no kill line and no close for the abandoned helper",
    );
    assert.equal(log.filter((l) => l === "abandon").length, 1);
    await r.clock.advance(2000);
    assert.deepEqual(
      r.startedAt.slice(1).map((t) => t - t0),
      [1000, 3000],
      "the failed restart doubled the delay",
    );
    assert.equal(r.helper.current(), h3.helper);
    assert.equal(kinds(r.events, "helper-restarted").length, 1);
  },
);

test(
  "7g.11 close while a restart's start is pending closes the new helper once and emits no helper-restarted",
  PURE,
  async () => {
    const startRuntime = await startRuntimeX();
    const clock = fakeClock();
    const events: Ev[] = [];
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    let release: (h: Helper) => void = () => undefined;
    let n = 0;
    const helper = await startRuntime(
      { ...OPTS, emit: (e) => events.push(e), clock },
      {
        holders: () => [],
        start: () => {
          if (++n === 1) return Promise.resolve(h1.helper);
          return new Promise<Helper>((r) => {
            release = r;
          });
        },
      },
    );
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    await clock.advance(1000);
    assert.equal(n, 2, "the restart's start is pending (the intercept fired)");
    const closing = helper.close();
    release(h2.helper);
    await closing;
    await flush();
    assert.equal(h2.calls.close, 1, "the helper that started during the close is closed once");
    assert.equal(kinds(events, "helper-restarted").length, 0, show(events));
    assert.equal(helper.current(), undefined);
  },
);

test("7g.11 close while the restart timer is armed: no start", PURE, async () => {
  const log: string[] = [];
  const h1 = fakeHelper(log);
  const r = await rig(h1, [fakeHelper(log)]);
  h1.exit({ code: null, signal: "SIGKILL" });
  await flush();
  assert.equal(r.clock.timers(), 1, "a restart is armed (the intercept fired)");
  await r.helper.close();
  await r.clock.advance(120_000);
  assert.equal(r.starts(), 1, "the armed restart did not start a helper");
  assert.equal(r.clock.timers(), 0, "the timer is cancelled");
});

test("7g.12 with the default clock a death leaves no ref'd timer behind", PURE, async () => {
  const startRuntime = await startRuntimeX();
  const log: string[] = [];
  const h1 = fakeHelper(log);
  const count = (): number =>
    process.getActiveResourcesInfo().filter((n) => n === "Timeout").length;
  // Self-check: a ref'd timer shows in the count, so the count can see what it is asked to see.
  const before = count();
  const probe = setTimeout(() => undefined, 60_000);
  assert.equal(count(), before + 1, "a ref'd timer is counted");
  clearTimeout(probe);
  const helper = await startRuntime(
    { ...OPTS, emit: () => undefined },
    { start: async () => h1.helper, holders: () => [] },
  );
  try {
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    assert.ok(helper.blocked() !== undefined, "the helper is down (the intercept fired)");
    assert.equal(count(), before, "the restart timer does not keep the host alive");
  } finally {
    await helper.close();
  }
});

test(
  "7g.04 the restart delay resets on the first success: a later death restarts after 1,000 ms again",
  PURE,
  async () => {
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    const h3 = fakeHelper(log, { pid: 4_194_309 });
    const r = await rig(h1, [NO_START, h2, h3]);
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    await r.clock.advance(3000);
    assert.equal(r.helper.current(), h2.helper, "restarted at 3,000 ms after one failure");
    const t1 = r.clock.now();
    h2.exit({ code: null, signal: "SIGKILL" });
    await flush();
    await r.clock.advance(1000);
    assert.equal(r.startedAt[r.startedAt.length - 1], t1 + 1000, "1,000 ms, not 4,000");
    assert.equal(r.helper.current(), h3.helper);
  },
);

test(
  "7g.06b fallbackAt is when the group SIGKILL was sent, not when the end finished",
  PURE,
  async () => {
    for (const mode of ["blocked", "refused"] as const) {
      const log: string[] = [];
      const w = world(log, { slot: 3, dieAfterMs: 150 });
      const h1 = fakeHelper(log, { kill: async () => REFUSED });
      const r = await rig(h1, [NO_START], w.io);
      if (mode === "blocked") {
        h1.exit({ code: null, signal: "SIGKILL" });
        await flush();
      }
      const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
      assert.equal(w.groupKills, 1, mode + ": one group kill (the intercept fired)");
      assert.ok(w.groupKillAt !== undefined && v.fallbackAt !== undefined, mode + ": " + show(v));
      assert.ok(
        Math.abs((v.fallbackAt ?? 0) - (w.groupKillAt ?? 0)) <= 5,
        mode + ": fallbackAt " + String(v.fallbackAt) + " vs sent " + String(w.groupKillAt),
      );
    }
  },
);

// The clock here stands far from the wall clock, so a wall-clock stamp is a different number; 7g.06b holds when the kill
// goes out.
test(
  "7g.06d fallbackAt is the group kill's time on the clock the runtime is given, with the helper down and up",
  PURE,
  async () => {
    for (const mode of ["blocked", "refused"] as const) {
      const log: string[] = [];
      const w = world(log, { slot: 3, dieAfterMs: 50 });
      const h1 = fakeHelper(log, { kill: async () => REFUSED });
      const r = await rig(h1, [NO_START], { ...w.io, now: () => 700 });
      if (mode === "blocked") {
        h1.exit({ code: null, signal: "SIGKILL" });
        await flush();
      }
      const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
      assert.equal(w.groupKills, 1, mode + ": one group kill (the intercept fired)");
      assert.equal(v.fallbackAt, 700, mode + ": " + show(v));
      // The wait after the kill runs on the real clock, so it sees the child go.
      if (mode === "blocked") assert.equal(v.why, "helper-down", show(v));
    }
  },
);

test(
  "7g.12b a refused or missing helper answer is why helper-answer, not uid-holders",
  PURE,
  async () => {
    {
      const log: string[] = [];
      const w = world(log, { slot: 3 });
      const fh = fakeHelper(log, { kill: async () => REFUSED });
      const r = await rig(fh, [NO_START], w.io);
      const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
      assert.equal(v.counted, false, show(v));
      assert.equal(v.why, "helper-answer", "refused answer: " + show(v));
    }
    {
      const log: string[] = [];
      const w = world(log, { slot: 3 });
      const fh = fakeHelper(log, { kill: () => new Promise(() => undefined) });
      const r = await rig(fh, [], w.io);
      const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
      assert.equal(v.counted, false, show(v));
      assert.equal(v.why, "helper-answer", "missing answer: " + show(v));
    }
  },
);

test(
  "7g.01b beforeStart fails closed: a /proc read that throws refuses the start",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log);
    const holders = (): readonly number[] => {
      throw new Error("EIO");
    };
    const r = await rig(fakeHelper(log), [], { ...w.io, holders });
    const busy = r.rt.beforeStart?.(1);
    assert.equal(busy?.code, "uid-range-busy", show(busy));
    // pid 0 had no status read, so the slot's id is not named.
    assert.deepEqual({ ...busy?.values }, { ids: "unreadable", pids: "0" }, show(busy));
  },
);

test(
  "7g.11 a spare scan that finds a holder while close() is pending abandons the new helper and does not close it",
  PURE,
  async () => {
    const startRuntime = await startRuntimeX();
    const clock = fakeClock();
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    let release: (h: Helper) => void = () => undefined;
    let n = 0;
    let scans = 0;
    const helper = await startRuntime(
      { ...OPTS, emit: () => undefined, clock },
      {
        holders: () => (++scans === 2 ? [7777] : []),
        start: () => {
          if (++n === 1) return Promise.resolve(h1.helper);
          return new Promise<Helper>((r) => {
            release = r;
          });
        },
      },
    );
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    await clock.advance(1000);
    assert.equal(n, 2, "the restart's start is pending (the intercept fired)");
    const closing = helper.close();
    release(h2.helper);
    await closing;
    await flush();
    assert.equal(scans, 2, "the new helper was scanned (the intercept fired)");
    assert.equal(
      log.filter((l) => l === "abandon").length,
      1,
      "abandoned once: its sweep would reach the holder",
    );
    assert.equal(
      h2.calls.close,
      0,
      "not closed: close sweeps every uid of the range, the holder's too",
    );
  },
);

test(
  "7g.11 a close() asked while the new helper's spare scan runs gives no helper-restarted",
  PURE,
  async () => {
    const startRuntime = await startRuntimeX();
    const clock = fakeClock();
    const events: Ev[] = [];
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    let n = 0;
    let scans = 0;
    let closing: Promise<void> | undefined;
    // The scan itself asks for the close, the moment after the start resolved.
    let helperRef: { close(): Promise<void> } | undefined;
    const helper = await startRuntime(
      { ...OPTS, emit: (e) => events.push(e), clock },
      {
        holders: () => {
          if (++scans === 2) closing = helperRef?.close();
          return [];
        },
        start: async () => (++n === 1 ? h1.helper : h2.helper),
      },
    );
    helperRef = helper;
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    await clock.advance(1000);
    assert.ok(closing !== undefined, "the close was asked during the scan (the intercept fired)");
    await closing;
    await flush();
    assert.equal(kinds(events, "helper-restarted").length, 0, show(events));
    assert.equal(helper.current(), undefined, "a closed pool has no current helper");
    assert.equal(h2.calls.close, 1, "the helper is closed once");
  },
);

test(
  "7g.09 a spare scan that throws at the first start is uid-range-busy and abandons the helper",
  PURE,
  async () => {
    const startRuntime = await startRuntimeX();
    const log: string[] = [];
    const fh = fakeHelper(log);
    const err = await startRuntime(
      { ...OPTS, emit: () => undefined, clock: fakeClock() },
      {
        start: async () => fh.helper,
        holders: () => {
          throw new Error("EIO");
        },
      },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(
      err instanceof ProcessPoolRefusedError,
      "a /proc that cannot be read fails closed: " + String(err),
    );
    assert.equal((err as ProcessPoolRefusedError).code, "uid-range-busy");
    assert.ok(log.includes("abandon"), log.join(","));
    assert.equal(fh.calls.close + fh.calls.kill.length, 0);
  },
);

test(
  "7g.09 a spare scan that throws at a restart counts as a failed restart, with no unhandled rejection",
  PURE,
  async () => {
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308 });
    const h3 = fakeHelper(log, { pid: 4_194_309 });
    const unhandled: unknown[] = [];
    const on = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on("unhandledRejection", on);
    let scan = 0;
    try {
      const r = await rig(h1, [h2, h3], undefined, () => {
        if (++scan === 2) throw new Error("EIO");
        return [];
      });
      const t0 = r.clock.now();
      h1.exit({ code: null, signal: "SIGKILL" });
      await flush();
      await r.clock.advance(1000);
      assert.equal(r.starts(), 2, "the restart ran (the intercept fired)");
      assert.equal(
        kinds(r.events, "helper-restarted").length,
        0,
        "a scan that cannot read /proc is a holder",
      );
      assert.equal(log.filter((l) => l === "abandon").length, 1);
      await r.clock.advance(2000);
      assert.deepEqual(
        r.startedAt.slice(1).map((t) => t - t0),
        [1000, 3000],
        "a failed restart doubles the delay",
      );
      assert.equal(r.helper.current(), h3.helper);
      await flush();
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", on);
    }
  },
);

test(
  "7g.12c a kill answer ok just after 1,000 ms with the child exited in time is why helper-answer",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log, { slot: 3 });
    w.die();
    const fh = fakeHelper(log, {
      kill: async () => {
        await sleep(1100);
        return { ok: true };
      },
    });
    const r = await rig(fh, [], w.io);
    const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
    assert.deepEqual(fh.calls.kill, [3], "the helper was asked (the intercept fired)");
    assert.equal(v.counted, false, show(v));
    assert.equal(v.why, "helper-answer", show(v));
  },
);

test(
  "7g.06c a blocked end whose child is already reaped sends no group kill and reports no fallbackAt",
  PURE,
  async () => {
    const log: string[] = [];
    const w = world(log, { slot: 3 });
    w.die();
    const h1 = fakeHelper(log);
    const r = await rig(h1, [NO_START], w.io);
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    const { r: v } = await guarded(() => r.rt.end?.(w.child) as Promise<EndVerdict>);
    assert.equal(w.groupKills, 1, "the group kill was tried (the intercept fired)");
    assert.equal(v.counted, false, show(v));
    assert.equal(v.fallbackAt, undefined, show(v));
  },
);

test(
  "7g.11c a close during a restart whose new helper's close is refused is helper-died close-refused",
  PURE,
  async () => {
    const startRuntime = await startRuntimeX();
    const clock = fakeClock();
    const events: Ev[] = [];
    const log: string[] = [];
    const h1 = fakeHelper(log);
    const h2 = fakeHelper(log, { pid: 4_194_308, close: async () => CLOSE_REFUSED });
    let release: (h: Helper) => void = () => undefined;
    let n = 0;
    const helper = await startRuntime(
      { ...OPTS, emit: (e) => events.push(e), clock },
      {
        holders: () => [],
        start: () => {
          if (++n === 1) return Promise.resolve(h1.helper);
          return new Promise<Helper>((r) => {
            release = r;
          });
        },
      },
    );
    h1.exit({ code: null, signal: "SIGKILL" });
    await flush();
    await clock.advance(1000);
    assert.equal(n, 2, "the restart's start is pending (the intercept fired)");
    const closing = helper.close();
    release(h2.helper);
    await closing;
    await flush();
    assert.equal(h2.calls.close, 1);
    const refused = kinds(events, "helper-died").filter(
      (e) => e.classification === "close-refused",
    );
    assert.equal(refused.length, 1, show(events));
    assert.ok(refused[0]?.fix?.includes(CLOSE_FIX), show(refused[0]));
  },
);

// ---- K tests (container only) -----------------------------------------------------------------------------------------------

// A real shell as a slot's uid, wrapped as the executor's running child: the pool's real child needs Task 5's executor,
// so this stands in with the same end seam (spawned, found by pid and start time).
function asChild(slot: Slot, n: number): RunningChild {
  const pid = slot.child.pid;
  assert.ok(pid !== undefined, "the shell has a pid");
  const start = startOf(pid);
  assert.ok(start !== undefined, "the shell's start time is read");
  let reaped = false;
  const exited = new Promise<{ code: number | null; signal: string | null; atMs: number }>((r) => {
    slot.child.once("exit", (code, signal) => {
      reaped = true;
      r({ code, signal, atMs: Date.now() });
    });
  });
  const spawned = {
    id: "k",
    pid,
    argv: [],
    exited,
    reaped: () => reaped,
    unsentBytes: () => 0,
    closeStdin(): void {},
    killGroup(): boolean {
      if (reaped) return false;
      killGroup(pid);
      return true;
    },
  } as unknown as Spawned;
  return { slot: n, spawned, helloPid: pid, found: { pid, startTime: start } };
}

async function kRig() {
  const base = needUid();
  const { hostFacts } = await import("./process-proof-helpers.ts");
  const host = await hostFacts();
  const events: Ev[] = [];
  const startRuntime = await startRuntimeX();
  const helper = await startRuntime({
    node: host.node,
    root: host.root,
    range: { uidBase: base, slots: SLOTS },
    id: randomBytes(16).toString("hex"),
    setpriv: "/usr/bin/setpriv",
    emit: (e) => events.push(e),
  });
  const rt = (await uidRuntimeX())({ range: { uidBase: base, slots: SLOTS }, helper });
  return { base, helper, rt, events };
}

test(
  "7g.K01 K3: a slot's process ends by the helper; no process of its uid after",
  K3,
  async () => {
    const { base, helper, rt } = await kRig();
    const slots: Slot[] = [];
    try {
      const slot = await spawnSlot(base + 1, "echo up; sleep 30", slots);
      const child = asChild(slot, 1);
      assert.equal(
        rt.beforeStart?.(1)?.code,
        "uid-range-busy",
        "the slot's uid is held while its shell lives",
      );
      const v = await (rt.end?.(child) as Promise<EndVerdict>);
      assert.equal(v.counted, true, show(v));
      assert.equal(v.fallbackAt, undefined, "the helper ended it; no group kill");
      assert.deepEqual(holdersOfRange(base + 1, 1), [], "no process holds the slot's uid");
      assert.equal(rt.beforeStart?.(1), undefined, "the uid is free for the next start");
    } finally {
      for (const s of slots) killGroup(s.child.pid);
      await helper.close();
      await until(
        () => (holdersOfRange(base, SLOTS + 1).length === 0 ? true : undefined),
        2_000,
        "the range to clear",
      ).catch(() => undefined);
    }
  },
);

test(
  "7g.K02 K3: the helper's group killed: helper-died, blocked, helper-restarted within 2,000 ms, the next end runs",
  K3,
  async () => {
    const { base, helper, rt, events } = await kRig();
    const slots: Slot[] = [];
    try {
      const h = helper.current();
      assert.ok(h !== undefined, "the helper is up");
      assert.equal(startOf(h.pid), h.startTime, "the pid is still the helper that was started");
      process.kill(-h.pid, "SIGKILL");
      await until(
        () => (kinds(events, "helper-died").length > 0 ? true : undefined),
        2_000,
        "helper-died",
      );
      assert.equal(kinds(events, "helper-died")[0]?.classification, "exited");
      assert.deepEqual(helper.blocked(), BLOCKED);
      assert.deepEqual(rt.blocked?.(), BLOCKED);
      await until(
        () => (helper.blocked() === undefined ? true : undefined),
        2_000,
        "the helper to restart",
      );
      assert.equal(kinds(events, "helper-restarted").length, 1, show(events));
      const slot = await spawnSlot(base, "echo up; sleep 30", slots);
      const v = await (rt.end?.(asChild(slot, 0)) as Promise<EndVerdict>);
      assert.equal(v.counted, true, "the next end runs on the new helper: " + show(v));
    } finally {
      for (const s of slots) killGroup(s.child.pid);
      await helper.close();
      await until(
        () => (holdersOfRange(base, SLOTS + 1).length === 0 ? true : undefined),
        2_000,
        "the range to clear",
      ).catch(() => undefined);
    }
  },
);

test(
  "7g.K03 K3: a sleep held by slot 2's uid before a start refuses uid-range-busy naming its pid",
  K3,
  async () => {
    const { base, helper, rt } = await kRig();
    const slots: Slot[] = [];
    try {
      await spawnSlot(base + 2, STRAY, slots);
      const held = await until(
        () => {
          const h = holdersOfRange(base + 2, 1);
          return h.length > 0 ? h : undefined;
        },
        2_000,
        "the stray sleep",
      );
      const busy = rt.beforeStart?.(2);
      assert.equal(busy?.code, "uid-range-busy", show(busy));
      for (const h of held) {
        assert.match(
          String(((busy?.values ?? {}) as Record<string, unknown>)["pids"]),
          new RegExp("\\b" + String(h.pid) + "\\b"),
        );
      }
      assert.equal(rt.beforeStart?.(1), undefined, "another slot starts");
    } finally {
      for (const s of slots) killGroup(s.child.pid);
      await helper.close();
      await until(
        () => (holdersOfRange(base, SLOTS + 1).length === 0 ? true : undefined),
        2_000,
        "the range to clear",
      ).catch(() => undefined);
    }
  },
);
