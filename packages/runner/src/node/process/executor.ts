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
import type { Refusal } from "../../process/refusals.ts";
import type { Precompile } from "../../process/shell.ts";
import { classifyStart } from "../../process/start.ts";
import type { Executor, ExecutorExit, ExecutorFactory, WorkerJob } from "../../scheduler.ts";
import { MAX_MEMORY } from "../../wasmFrame.ts";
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
export type PresetRuntime = Readonly<{
  beforeStart?(slot: number): Refusal | undefined;
  afterHello?(c: RunningChild): Promise<Refusal | undefined>;
  end?(c: RunningChild): Promise<EndVerdict>; // runs alone; absent: the group SIGKILL is the end
  blocked?(): { message: string; fix: string } | undefined;
}>;

type Found = { pid: number; startTime: bigint };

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
  if (job.wasm !== undefined) {
    // The modules stay in the host: a child compiles its own from the bytes.
    w.wasm = {
      op: job.wasm.op,
      cap: job.wasm.cap,
      memoryCeiling,
      bytes: job.wasm.bytes,
      recompile: job.wasm.recompile === true,
      ...(job.wasm.call === undefined
        ? {}
        : {
            call: {
              expectedSha256: job.wasm.call.expectedSha256,
              fuel: job.wasm.call.fuel,
              memoryBytes: job.wasm.call.memoryBytes,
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
    memoryCeiling?: number;
    emit(e: PendingEvent): void;
    clock?: Clock;
    // Seams for tests; the package entry passes neither.
    spawn?(spec: SpawnSpec): Spawned;
    identify?(sp: Spawned, helloPid: number): Promise<Found | undefined>;
  }>,
): ExecutorFactory {
  const clock = i.clock ?? REAL_CLOCK;
  const spawn = i.spawn ?? spawnChild;
  const identify = i.identify ?? identifyByProc;
  const preset = i.preset;
  const memoryCeiling = i.memoryCeiling ?? MAX_MEMORY;

  const start = (slot: number): Executor => {
    const channel = createHostChannel({ pin: i.pin, integrity: i.integrity });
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
    let killSent = false; // a group SIGKILL went out (ours or an attempt's)
    let countedOk = false;
    let endedSettled = false;
    let lostSettled = false;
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
      // The pipes of a child whose end is known are closed, so a descendant that holds them cannot keep the host reading.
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
          resolveLost({ pid: found?.pid ?? sp?.pid ?? 0 });
        });
      });
    };

    const killGroupOnce = (): void => {
      if (groupKilled || sp === undefined) return;
      groupKilled = true;
      // killGroup signals nothing once the child was reaped: the pid may be another process's.
      if (gone()) return;
      if (sp.killGroup()) {
        killSent = true;
        armLoss(clock.now());
      }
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

    const startAttempt = (): void => {
      if (endedSettled || preset.end === undefined) return;
      const startedAfterExit = exitSeen;
      let done = false;
      const finish = (v: EndVerdict): void => {
        // The group SIGKILL an attempt reports happened whether or not the attempt was still wanted.
        if (v.fallbackAt !== undefined && Number.isFinite(v.fallbackAt)) {
          killSent = true;
          armLoss(v.fallbackAt);
        }
        if (done || endedSettled) return;
        done = true;
        cancel("attempt");
        // After a group SIGKILL only an attempt that began after the exit counts: one that began earlier may have exited 0
        // while the group's members were still running.
        if (v.counted === true && (!killSent || startedAfterExit)) {
          countedOk = true;
          maybeEnded();
          return;
        }
        const why =
          v.counted === true
            ? "end-before-exit"
            : typeof v.why === "string" && WORD.test(v.why)
              ? v.why
              : "end-not-counted";
        reruns++;
        i.emit({
          kind: "end-rerun",
          slot,
          correlationId: null,
          classification: why,
          security: false,
          ...(found === undefined ? {} : { pid: found.pid }),
        });
        const gap = gapBefore(reruns);
        if (gap === 0) startAttempt();
        else cancels.rerun = clock.setTimer(gap, startAttempt);
      };
      cancels.attempt = clock.setTimer(ATTEMPT_MS, () => {
        finish({ counted: false, why: "end-timeout" });
      });
      let p: Promise<EndVerdict>;
      try {
        p = Promise.resolve(preset.end(running()));
      } catch {
        p = Promise.resolve({ counted: false, why: "end-failed" });
      }
      p.then(finish, () => {
        finish({ counted: false, why: "end-failed" });
      });
    };

    const askEnd = (): void => {
      if (ending) return;
      ending = true;
      if (sp === undefined) {
        settleEnded();
        return;
      }
      ladder = found !== undefined && preset.end !== undefined;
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
      killGroupOnce();
      askEnd();
    };

    const startFailureOfExit = (): void => {
      let classification = "start-exited";
      let reach = false;
      try {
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
          reach = first.code.startsWith("reach-");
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
        let refusal: Refusal | undefined;
        try {
          refusal = await preset.afterHello?.(running());
        } catch {
          if (state === "starting") failStart("preset-check-failed");
          return;
        }
        if (state !== "starting") return;
        if (refusal !== undefined) {
          failStart(refusal.code);
          return;
        }
        becomeReady();
      })();
    };

    const pump = (): void => {
      for (;;) {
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
            if (state === "ready" && !ending) for (const cb of messageCbs) cb(r.m);
            continue;
          case "breach": {
            // The scheduler's one breach path takes a message dispatch.accept refuses.
            const m = Object.create(null) as { t: string };
            m.t = "breach";
            if (state === "ready" && !ending) for (const cb of messageCbs) cb(m);
            return;
          }
        }
      }
    };

    let exitInfo: { code: number | null; signal: string | null } | undefined;
    const onExited = (): void => {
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
        } else settleEnded();
      } else askEnd();
    };

    // ---- the executor -----------------------------------------------------------------------------------------------

    const refusal = preset.beforeStart?.(slot);
    if (refusal !== undefined) {
      state = "failed";
      ending = true;
      deliverExit({ cause: "exit", start: { classification: refusal.code } });
      settleEnded();
    } else {
      spec = i.spec(slot);
      const s = spawn({ ...spec, precompile: i.precompile });
      sp = s;
      s.onStdout((chunk) => {
        if (state === "failed" || state === "closing") return;
        channel.push(chunk);
        pump();
      });
      s.onStderr((chunk) => {
        scanner.push(chunk);
      });
      cancels.hello = clock.setTimer(HELLO_MS, () => {
        failStart("start-timeout");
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
        const e = channel.job(wireOf(job, i.maxTicks, memoryCeiling));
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

  const blocked = preset.blocked;
  return {
    start,
    ...(blocked === undefined
      ? {}
      : {
          blocked(): { message: string } | undefined {
            const b = blocked();
            return b === undefined ? undefined : { message: b.message };
          },
        }),
  };
}
