// The process executor (ADR 0024 sections 2, 3, 8 and 9; ADR 0023 sections 1 and 5): one child that serves one job, its start,
// its channel, its end and its loss, behind the scheduler's Executor seam. Everything the child writes is hostile data.
// The preset (bubblewrap, uid) supplies what differs between launchers; the end ladder, the one place that decides when
// an end counts and when a slot is lost, is here.
import type { Reply } from "../../dispatch.ts";
import type { PendingEvent } from "../../events.ts";
import { createHostChannel } from "../../process/channel.ts";
import type { WireJob } from "../../process/frames.ts";
import { createOomScanner } from "../../process/oom.ts";
import { findChild } from "../../process/proof.ts";
import { isReachRefusal, REFUSAL_CODES, type Refusal } from "../../process/refusals.ts";
import type { Precompile } from "../../process/shell.ts";
import { classifyStart } from "../../process/start.ts";
import type { Executor, ExecutorExit, ExecutorFactory, WorkerJob } from "../../scheduler.ts";
import { readProcEntries } from "./proof.ts";
import {
  type Clock,
  HELLO_MS,
  type Spawned,
  type SpawnSpec,
  shellInputOf,
  spawnChild,
} from "./spawn.ts";

export type RunningChild = Readonly<{
  slot: number;
  spawned: Spawned;
  helloPid: number;
  found: { pid: number; startTime: bigint }; // the Node process in the host's /proc, by command line and NSpid
}>;
// fallbackAt: when this attempt sent the group SIGKILL, on the executor's clock.
export type EndVerdict = Readonly<{ counted: boolean; why?: string; fallbackAt?: number }>;
// A child that was spawned, identified or not.
export type EndingChild = Readonly<{
  slot: number;
  spawned: Spawned;
  found?: RunningChild["found"];
}>;
export type PresetRuntime = Readonly<{
  beforeStart?(slot: number): Refusal | undefined;
  afterHello?(c: RunningChild): Promise<Refusal | undefined>;
  // Runs alone; with neither this nor endSpawned, the group SIGKILL is the end. The signal aborts at the attempt's
  // 10,000 ms bound; an end that holds a process of its own kills that process's group on abort.
  end?(c: RunningChild, signal: AbortSignal): Promise<EndVerdict>;
  // In place of end, for every spawned child and before any group kill of the executor's own: the command may be the only
  // thing that reaches a child whose start failed.
  endSpawned?(c: EndingChild, signal: AbortSignal): Promise<EndVerdict>;
  blocked?(): { message: string; fix: string } | undefined;
  // Asked when the child exits before its hello: the preset's own reading of the exit (bubblewrap's status stream and the
  // host's user-namespace settings), which the shell's report cannot give. Absent or undefined: the shell's classification.
  classifyExit?(c: { slot: number; spawned: Spawned }): Refusal | undefined;
}>;

type Found = { pid: number; startTime: bigint };

// An own property only: anything that can write to Object.prototype must not supply a seam, a hook or a job field.
const ownOf = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null && Object.hasOwn(o, k)
    ? (o as Record<string, unknown>)[k]
    : undefined;
const ownFn = <F>(o: unknown, k: string): F | undefined => {
  const v = ownOf(o, k);
  if (v === undefined) return undefined;
  if (typeof v !== "function") throw new TypeError("restact: " + k + " must be a function");
  return v as F;
};

const refusalCodeOf = (r: unknown): Refusal["code"] | undefined => {
  const code = ownOf(r, "code");
  return typeof code === "string" && (REFUSAL_CODES as readonly string[]).includes(code)
    ? (code as Refusal["code"])
    : undefined;
};

const FALLBACK_MS = 1000; // an end that has not made the child exit by then is followed by the group SIGKILL
const LOSS_MS = 1000;
const ATTEMPT_MS = 10_000;
const RERUN_FIRST_MS = 1000;
const RERUN_CAP_MS = 30_000;

// The timers never hold the host process open: the child's pipes do that while it lives, and a lost child must not.
const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimer(ms, fn) {
    const t = setTimeout(fn, ms);
    t.unref();
    return () => clearTimeout(t);
  },
};

// The pause before rerun k (from 1): at once, then 1 s doubling to 30 s.
const gapBefore = (k: number): number =>
  k <= 1 ? 0 : Math.min(RERUN_CAP_MS, RERUN_FIRST_MS * 2 ** (k - 2));

// A word the preset gave for an attempt that did not count reaches an operator's event, so it is a short fixed-shape token.
const WORD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

async function identifyByProc(sp: Spawned, helloPid: number): Promise<Found | undefined> {
  const f = findChild(readProcEntries([helloPid]), sp.argv, helloPid);
  return f.k === "one" ? { pid: f.pid, startTime: f.startTime } : undefined;
}

function wireOf(job: WorkerJob, maxTicks: number | undefined, memoryCeiling: number): WireJob {
  const jw = ownOf(job, "wasm") as WorkerJob["wasm"];
  const jc = ownOf(jw, "call") as NonNullable<WorkerJob["wasm"]>["call"];
  const w: WireJob = {
    kind: job.kind,
    source: job.source,
    http: job.http === true,
    log: job.log,
    ms: job.ms,
  };
  if (job.input !== undefined) w.input = job.input;
  if (job.heapBytes !== undefined) w.heapBytes = job.heapBytes;
  if (maxTicks !== undefined) w.maxTicks = maxTicks;
  if (jw !== undefined) {
    // The modules stay in the host: a child compiles its own from the bytes.
    w.wasm = {
      op: jw.op,
      cap: jw.cap,
      memoryCeiling,
      bytes: jw.bytes,
      recompile: jw.recompile === true,
      ...(jc === undefined
        ? {}
        : {
            call: {
              expectedSha256: jc.expectedSha256,
              fuel: jc.fuel,
              memoryBytes: jc.memoryBytes,
            },
          }),
    };
  }
  return w;
}

export function createProcessFactory(
  i: Readonly<{
    spec(slot: number): SpawnSpec;
    pin: string;
    integrity: string;
    preset: PresetRuntime;
    precompile: Precompile;
    maxTicks?: number;
    memoryCeiling: number;
    emit(e: PendingEvent): void;
    clock?: Clock;
    // Seams for tests; the package entry passes neither.
    spawn?(spec: SpawnSpec): Spawned;
    identify?(sp: Spawned, helloPid: number): Promise<Found | undefined>;
  }>,
): ExecutorFactory {
  // Inputs and hooks are read once as own properties, so a later write to either object changes nothing. The clock's
  // methods are only checked here and read again at each call.
  const clockIn = ownOf(i, "clock");
  const clock = clockIn === undefined ? REAL_CLOCK : (clockIn as Clock);
  if (
    typeof (clock as Partial<Clock>).now !== "function" ||
    typeof (clock as Partial<Clock>).setTimer !== "function"
  ) {
    throw new TypeError("restact: clock needs now and setTimer");
  }
  const spawn = ownFn<(spec: SpawnSpec) => Spawned>(i, "spawn") ?? spawnChild;
  const identify = ownFn<typeof identifyByProc>(i, "identify") ?? identifyByProc;
  const specOf = ownFn<(slot: number) => SpawnSpec>(i, "spec");
  const emit = ownFn<(e: PendingEvent) => void>(i, "emit");
  if (specOf === undefined || emit === undefined) {
    throw new TypeError("restact: the process executor needs spec and emit");
  }
  const pin = ownOf(i, "pin") as string;
  const integrity = ownOf(i, "integrity") as string;
  const precompile = ownOf(i, "precompile") as Precompile;
  const maxTicks = ownOf(i, "maxTicks") as number | undefined;
  const memoryCeiling = ownOf(i, "memoryCeiling");
  // The ceiling clamps a wasm call's memory: a default here could silently lift the pool's limit.
  if (
    typeof memoryCeiling !== "number" ||
    !Number.isSafeInteger(memoryCeiling) ||
    memoryCeiling <= 0
  ) {
    throw new TypeError("restact: the process executor needs memoryCeiling");
  }
  const preset = ownOf(i, "preset");
  // A class instance or Promise would read as a preset with no hooks and skip the launcher's checks without an error.
  const presetProto =
    typeof preset === "object" && preset !== null ? Object.getPrototypeOf(preset) : 0;
  if (presetProto !== Object.prototype && presetProto !== null) {
    throw new TypeError("restact: preset must be a plain object");
  }
  const beforeStart = ownFn<NonNullable<PresetRuntime["beforeStart"]>>(preset, "beforeStart");
  const afterHello = ownFn<NonNullable<PresetRuntime["afterHello"]>>(preset, "afterHello");
  const presetEnd = ownFn<NonNullable<PresetRuntime["end"]>>(preset, "end");
  const endSpawned = ownFn<NonNullable<PresetRuntime["endSpawned"]>>(preset, "endSpawned");
  if (presetEnd !== undefined && endSpawned !== undefined) {
    throw new TypeError("restact: preset takes end or endSpawned, not both");
  }
  const blocked = ownFn<NonNullable<PresetRuntime["blocked"]>>(preset, "blocked");
  const classifyExit = ownFn<NonNullable<PresetRuntime["classifyExit"]>>(preset, "classifyExit");

  const start = (slot: number): Executor => {
    const channel = createHostChannel({ pin, integrity });
    const scanner = createOomScanner();
    const exitCbs: ((e: ExecutorExit) => void)[] = [];
    const messageCbs: ((m: unknown) => void)[] = [];
    let reportedExit: ExecutorExit | undefined;
    let delivered = false;
    let sp: Spawned | undefined;
    let spec: SpawnSpec | undefined;
    let found: Found | undefined;
    let helloPid = 0;
    let state: "starting" | "ready" | "failed" | "closing" = "starting";
    let ending = false; // the end has begun, asked by the scheduler or by an unasked exit
    let ladder = false; // the end is the preset's, with the group SIGKILL as its fallback
    let exitSeen = false;
    let groupKilled = false;
    let fellBack = false; // the group SIGKILL was due (ours, sent or not) or an attempt reported one
    let countedOk = false;
    let endedSettled = false;
    let lostSettled = false;
    let released = false;
    let reruns = 0;
    let queuedJob: Uint8Array | undefined;
    let jobTaken = false;

    let resolveReady!: () => void;
    let resolveEnded!: () => void;
    let resolveLost!: (v: { pid: number }) => void;
    const ready = new Promise<void>((r) => {
      resolveReady = r;
    });
    const endedP = new Promise<void>((r) => {
      resolveEnded = r;
    });
    const lostP = new Promise<{ pid: number }>((r) => {
      resolveLost = r;
    });

    const cancels: {
      hello?: () => void;
      fallback?: () => void;
      loss?: () => void;
      attempt?: () => void;
      rerun?: () => void;
    } = {};
    let lossDeadline: number | undefined;
    const cancel = (k: keyof typeof cancels): void => {
      cancels[k]?.();
      delete cancels[k];
    };
    const gone = (): boolean => exitSeen || sp?.reaped() === true;

    const settleEnded = (): void => {
      if (endedSettled) return;
      endedSettled = true;
      for (const k of ["hello", "fallback", "loss", "attempt", "rerun"] as const) cancel(k);
      resolveEnded();
      releaseOnce();
    };

    // The pipes of a child that is ended or lost are closed, so a descendant that holds them cannot keep the host reading.
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      sp?.release();
    };

    // A child whose end is unknown LOSS_MS after base (its group SIGKILL, or its exit that did not show the end) is lost.
    // The check runs after a poll turn, so exits the host has not read yet are read first.
    const armLoss = (base: number): void => {
      if (endedSettled || lostSettled) return;
      const deadline = base + LOSS_MS;
      if (lossDeadline !== undefined && lossDeadline <= deadline) return;
      cancel("loss");
      lossDeadline = deadline;
      cancels.loss = clock.setTimer(Math.max(0, deadline - clock.now()), () => {
        setImmediate(() => {
          if (endedSettled || lostSettled) return;
          if (!ladder && gone()) {
            settleEnded();
            return;
          }
          lostSettled = true;
          releaseOnce();
          resolveLost({ pid: found?.pid ?? sp?.pid ?? 0 });
        });
      });
    };

    // A count from before the group SIGKILL is void: the end may have found nothing to end yet.
    const onFallback = (at: number): void => {
      fellBack = true;
      countedOk = false;
      armLoss(at);
    };

    const killGroupOnce = (): void => {
      if (groupKilled || sp === undefined) return;
      groupKilled = true;
      // killGroup signals nothing once the child was reaped: the pid may be another process's.
      if (gone()) return;
      // Also where the signal cannot be sent, as under sudo: what lives on may still be creating its child.
      sp.killGroup();
      onFallback(clock.now());
    };

    const deliverExit = (e: ExecutorExit): void => {
      if (reportedExit !== undefined) return;
      reportedExit = e;
      queueMicrotask(() => {
        delivered = true;
        for (const cb of exitCbs) cb(e);
      });
    };

    const running = (): RunningChild => ({
      slot,
      spawned: sp as Spawned,
      helloPid,
      found: found as Found,
    });

    // ---- the end ----------------------------------------------------------------------------------------------------

    const maybeEnded = (): void => {
      if (countedOk && exitSeen) settleEnded();
    };

    // No prototype: an absent `found` must stay absent.
    const endingChild = (): EndingChild =>
      Object.assign(Object.create(null) as object, {
        slot,
        spawned: sp as Spawned,
        ...(found === undefined ? {} : { found }),
      }) as EndingChild;

    // One attempt at a time: the next starts when this one settles, whether it answered or was aborted at the bound.
    const startAttempt = (): void => {
      if (endedSettled) return;
      const startedAfterExit = exitSeen;
      const abort = new AbortController();
      cancels.attempt = clock.setTimer(ATTEMPT_MS, () => {
        abort.abort();
      });
      const settle = (raw: unknown): void => {
        cancel("attempt");
        const counted = ownOf(raw, "counted") === true;
        const fallbackAt = ownOf(raw, "fallbackAt");
        const whyRaw = ownOf(raw, "why");
        // The group SIGKILL an attempt reports happened whether or not the attempt was still wanted.
        if (typeof fallbackAt === "number" && Number.isFinite(fallbackAt)) onFallback(fallbackAt);
        if (endedSettled) return;
        // After the group SIGKILL only an attempt that began after the exit counts: one that began earlier may have exited 0
        // while the group's members were still running. An aborted attempt never counts, whatever it answers late.
        if (counted && !abort.signal.aborted && (!fellBack || startedAfterExit)) {
          countedOk = true;
          maybeEnded();
          return;
        }
        const why = abort.signal.aborted
          ? "end-timeout"
          : counted
            ? "end-before-exit"
            : typeof whyRaw === "string" && WORD.test(whyRaw)
              ? whyRaw
              : "end-not-counted";
        reruns++;
        emit.call(i, {
          kind: "end-rerun",
          slot,
          correlationId: null,
          classification: why,
          security: false,
          ...(found === undefined ? {} : { pid: found.pid }),
        });
        const gap = gapBefore(reruns);
        if (gap === 0) startAttempt();
        else
          cancels.rerun = clock.setTimer(gap, () => {
            delete cancels.rerun;
            startAttempt();
          });
      };
      let p: Promise<unknown>;
      try {
        // Only the ladder comes here, so one of the two exists.
        p = Promise.resolve(
          endSpawned === undefined
            ? presetEnd?.call(preset, running(), abort.signal)
            : endSpawned.call(preset, endingChild(), abort.signal),
        );
      } catch {
        p = Promise.resolve(undefined);
      }
      p.then(settle, () => {
        settle(undefined);
      });
    };

    const askEnd = (): void => {
      if (ending) return;
      ending = true;
      if (sp === undefined) {
        settleEnded();
        return;
      }
      ladder = endSpawned !== undefined || (found !== undefined && presetEnd !== undefined);
      if (!ladder) {
        if (gone()) settleEnded();
        else killGroupOnce();
        return;
      }
      if (gone()) armLoss(clock.now());
      else
        cancels.fallback = clock.setTimer(FALLBACK_MS, () => {
          killGroupOnce();
        });
      startAttempt();
    };

    // ---- the start --------------------------------------------------------------------------------------------------

    const failStart = (classification: string, reach?: true): void => {
      if (state !== "starting") return;
      state = "failed";
      cancel("hello");
      deliverExit({
        cause: "exit",
        start: { classification, ...(reach === true ? { reach } : {}) },
      });
      if (endSpawned === undefined) killGroupOnce();
      askEnd();
    };

    const startFailureOfExit = (): void => {
      let classification = "exited-before-ready";
      let reach = false;
      try {
        // Only a catalogue code the preset names is taken; a hook that throws or answers anything else leaves the shell's answer.
        let own: Refusal["code"] | undefined;
        try {
          own = refusalCodeOf(classifyExit?.call(preset, { slot, spawned: sp as Spawned }));
        } catch {
          own = undefined;
        }
        if (own !== undefined) {
          failStart(own, isReachRefusal(own) ? true : undefined);
          return;
        }
        const refusals = classifyStart(
          {
            k: "exited",
            code: exitInfo?.code ?? null,
            signal: exitInfo?.signal ?? null,
            stderrHead: (sp as Spawned).stderrHead(),
          },
          {
            shell: shellInputOf(spec as SpawnSpec),
            userNamespace: (spec as SpawnSpec).host.userNamespace,
          },
        );
        const first = refusals[0];
        if (first !== undefined) {
          classification = first.code;
          reach = isReachRefusal(first.code);
        }
      } catch {
        // An unclassifiable exit is still a failed start.
      }
      failStart(classification, reach ? true : undefined);
    };

    const becomeReady = (): void => {
      state = "ready";
      cancel("hello");
      resolveReady();
      if (queuedJob !== undefined && sp !== undefined) {
        sp.write(queuedJob);
        queuedJob = undefined;
      }
    };

    const onHello = (pid: number): void => {
      helloPid = pid;
      void (async () => {
        let f: Found | undefined;
        try {
          f = await identify(sp as Spawned, pid);
        } catch {
          f = undefined;
        }
        if (state !== "starting") return;
        if (f === undefined) {
          failStart("proof-identity");
          return;
        }
        found = f;
        // The code is read inside the try: a getter that throws is a check that did not answer.
        let refusal: unknown;
        let code: Refusal["code"] | undefined;
        try {
          refusal = await afterHello?.call(preset, running());
          if (refusal !== undefined) code = refusalCodeOf(refusal);
        } catch {
          if (state === "starting") failStart("preset-check-failed");
          return;
        }
        if (state !== "starting") return;
        if (refusal !== undefined) {
          // Only an own string code in the catalogue counts; anything else is a check that did not answer.
          if (code === undefined) failStart("preset-check-failed");
          else failStart(code, isReachRefusal(code) ? true : undefined);
          return;
        }
        becomeReady();
      })();
    };

    // The scheduler's one breach path: dispatch.accept refuses this message.
    const sendBreach = (why?: "unread-reply"): void => {
      const m = Object.create(null) as { t: string; why?: string };
      m.t = "breach";
      if (why !== undefined) m.why = why;
      for (const cb of messageCbs) cb(m);
    };

    // A frame that found bytes of the host's not yet reported as written. Nothing behind it is read while it is held, and
    // the child's exit waits for it.
    let holding = false;
    let exitWaits = false;

    const deliver = (m: unknown): void => {
      for (const cb of messageCbs) cb(m);
    };

    // Node reports a write as finished only when its callback has run, so a child that has read everything can be ahead of
    // the count. An immediate runs after libuv's pending callbacks, so there the count is read again. The frames behind
    // wait in the channel's buffer, under its cap.
    const hold = (m: unknown): void => {
      holding = true;
      setImmediate(() => {
        holding = false;
        // An end the host began while the frame was held drops it, as every frame after an end.
        if (state === "ready" && !ending) {
          // An honest child has read the job and each reply whole before it sends again. One that has not is ended, so the
          // host holds one unread reply for a child at most.
          if ((sp as Spawned).unsentBytes() > 0) sendBreach("unread-reply");
          else {
            deliver(m);
            pump();
          }
        }
        if (exitWaits && !holding) {
          exitWaits = false;
          onExited();
        }
      });
    };

    const pump = (): void => {
      while (!holding) {
        const r = channel.next();
        switch (r.k) {
          case "more":
            return;
          case "ready":
            onHello(r.pid);
            continue;
          case "not-started":
            failStart(r.why);
            return;
          case "message":
            // A frame before the job went out is nothing a verb may send.
            if (state === "starting") {
              failStart("bad-frame-type");
              return;
            }
            if (state === "ready" && !ending) {
              if (jobTaken && (sp as Spawned).unsentBytes() > 0) hold(r.m);
              else deliver(r.m);
            }
            continue;
          case "breach": {
            // Before ready it is a failed start; after, the scheduler's one breach path takes a message dispatch.accept refuses.
            if (state === "starting") {
              failStart(r.why);
              return;
            }
            if (state === "ready" && !ending) sendBreach();
            return;
          }
        }
      }
    };

    let exitInfo: { code: number | null; signal: string | null } | undefined;
    const onExited = (): void => {
      // No exit overtakes a frame the child sent before it.
      if (holding) {
        exitWaits = true;
        return;
      }
      exitSeen = true;
      const wasEnding = ending;
      if (state === "starting") startFailureOfExit();
      else if (state === "ready" && !ending) {
        deliverExit({ cause: "exit", ...(scanner.seen ? { oom: true as const } : {}) });
      }
      if (wasEnding) {
        if (ladder) {
          armLoss(clock.now());
          maybeEnded();
          // A cleared count leaves nothing running, so the attempt that can count starts here.
          if (!countedOk && cancels.attempt === undefined && cancels.rerun === undefined) {
            startAttempt();
          }
        } else settleEnded();
      } else askEnd();
    };

    // ---- the executor -----------------------------------------------------------------------------------------------

    const refusal = beforeStart?.call(preset, slot);
    if (refusal !== undefined) {
      // No child exists to kill, so an unreadable answer stops the start before any spawn.
      const code = refusalCodeOf(refusal);
      if (code === undefined) {
        throw new TypeError("restact: beforeStart returned something other than a refusal");
      }
      state = "failed";
      ending = true;
      deliverExit({
        cause: "exit",
        start: { classification: code },
      });
      settleEnded();
    } else {
      spec = specOf.call(i, slot);
      const s = spawn({ ...spec, precompile });
      sp = s;
      s.onStdout((chunk) => {
        if (state === "failed" || state === "closing" || ending) return;
        channel.push(chunk);
        pump();
      });
      s.onStderr((chunk) => {
        scanner.push(chunk);
      });
      cancels.hello = clock.setTimer(HELLO_MS, () => {
        failStart("ready-timeout");
      });
      void s.exited.then(
        (x) => {
          exitInfo = { code: x.code, signal: x.signal };
          onExited();
        },
        () => {
          onExited();
        },
      );
    }

    const exec: Executor = {
      ready,
      send(job: WorkerJob): void {
        if (jobTaken) throw new Error("restact: a process executor serves one job");
        const e = channel.job(wireOf(job, maxTicks, memoryCeiling));
        if (!e.ok) {
          throw e.why === "over-cap"
            ? new RangeError("restact: the job is over the frame cap")
            : new TypeError("restact: the job cannot be sent to a child");
        }
        jobTaken = true;
        if (state === "ready" && sp !== undefined && !gone()) sp.write(e.bytes);
        else if (state === "starting") queuedJob = e.bytes;
      },
      onMessage(cb) {
        messageCbs.push(cb);
      },
      reply(id: number, r: unknown): void {
        if (state !== "ready" || ending || sp === undefined || gone()) return;
        sp.write(channel.reply(id, r as Reply).bytes);
      },
      end(): void {
        if (state === "starting") {
          state = "closing";
          cancel("hello");
        }
        askEnd();
      },
      ended: endedP,
      onExit(cb) {
        exitCbs.push(cb);
        if (delivered && reportedExit !== undefined) cb(reportedExit);
      },
      reusable: false,
      lost: lostP,
    };
    return exec;
  };

  return {
    start,
    ...(blocked === undefined
      ? {}
      : {
          blocked(): { message: string } | undefined {
            const b = blocked.call(preset);
            return b === undefined ? undefined : { message: b.message };
          },
        }),
  };
}
