// Tests for the timing of the hosted run's parent-lost scenario (#623): the parent is dropped from the moment its child has
// started, never at a fixed time after the call, and a child that never starts is still reported.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  childDeadlineMs,
  type Outcome,
  PARENT_LOST,
  parentLost,
  type Runner,
} from "./hosted/scenarios.ts";

const TIMEOUT: Outcome = { ok: false, error: { code: "timeout", message: "deadline exceeded" } };
// The fallback for a silent child is shorter than the child's deadline, as in production, and longer than the old 2.5 s one.
const WAIT = { composeWaitMs: 1_500, childStartWaitMs: 3_500, spinMs: 100 };
const OPTS = { timeout: 20_000 };

type Imports = { compose: { invoke(v: string, i: Uint8Array, c: object): Promise<Uint8Array> } };

// A driver whose parent takes coldMs before it composes and whose child takes childMs to start, as a cold isolate does.
// Like front.ts, a call ends as timeout once its own deadline has passed, counted from its invoke. Every timer is cleared
// when the call ends.
function fakeRunner(o: {
  coldMs: number;
  childMs: number;
  composes?: boolean;
  logs?: boolean;
  selfEnds?: boolean;
}) {
  const t0 = performance.now();
  const at = { childStarted: -1, dropped: -1, childEnded: -1 };
  const deadlines: Record<string, number> = {};
  let rootEnd: () => void = () => {};
  const rootEnded = new Promise<void>((r) => (rootEnd = r));
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(() => {
        timers.delete(t);
        r();
      }, ms);
      timers.add(t);
    });
  const runner: Runner = {
    async invoke(source, _input, opts) {
      const signal = opts.signal as AbortSignal | undefined;
      const deadline = opts.deadlineMs as number;
      if (source.includes("for (;;)")) {
        deadlines.child = deadline;
        const started = sleep(o.childMs).then(() => {
          at.childStarted = performance.now() - t0;
          if (o.logs !== false) (opts.onLog as (() => void) | undefined)?.();
        });
        // The deadline runs from the invoke, so a child still starting when it passes ends without ever having started.
        const dead = sleep(deadline).then(() => "deadline" as const);
        const first = await Promise.race([started.then(() => "started" as const), dead]);
        if (first === "started") await Promise.race([rootEnded, dead]);
        at.childEnded = performance.now() - t0;
        return TIMEOUT;
      }
      if (source.includes("compose(")) {
        deadlines.parent = deadline;
        const dropped = new Promise<void>((r) =>
          signal?.addEventListener("abort", () => {
            at.dropped = performance.now() - t0;
            r();
          }),
        );
        await Promise.race([sleep(o.coldMs), dropped]);
        if (signal?.aborted !== true && o.composes !== false)
          void (opts.imports as Imports).compose.invoke("v", new Uint8Array(), {}).catch(() => {});
        if (o.selfEnds) {
          rootEnd();
          return TIMEOUT;
        }
        // The root ends only when it is dropped or its own deadline passes.
        await Promise.race([dropped, sleep(deadline)]);
        rootEnd();
        return TIMEOUT;
      }
      return { ok: true, value: new TextEncoder().encode("up") };
    },
  };
  return { runner, at, deadlines, stop: () => timers.forEach(clearTimeout) };
}

test("the fallback for a silent child is shorter than the child's deadline, in the test and in production", () => {
  assert.ok(WAIT.childStartWaitMs < childDeadlineMs(WAIT));
  assert.ok(PARENT_LOST.childStartWaitMs + PARENT_LOST.spinMs < childDeadlineMs(PARENT_LOST));
});

test(
  "a parent slower than 800 ms to compose is still dropped only after its child has started",
  OPTS,
  async () => {
    const f = fakeRunner({ coldMs: 1_000, childMs: 300 });
    try {
      const v = await parentLost(f.runner, () => "t", WAIT);
      assert.equal(v.status, "pass", v.message);
      assert.ok(f.at.childStarted > 1_000, "the child started before the parent composed");
      assert.ok(
        f.at.dropped >= f.at.childStarted,
        "the parent was dropped before its child started",
      );
    } finally {
      f.stop();
    }
  },
);

test(
  "a child that starts after the old 2.5 s deadline is still waited for and the scenario passes",
  OPTS,
  async () => {
    const f = fakeRunner({ coldMs: 0, childMs: 3_000 });
    try {
      const v = await parentLost(f.runner, () => "t", WAIT);
      assert.equal(v.status, "pass", v.message);
      assert.ok(f.at.childStarted >= 3_000);
      assert.ok(
        f.deadlines.child !== undefined && f.deadlines.child > WAIT.childStartWaitMs + WAIT.spinMs,
      );
      assert.ok(
        f.at.dropped >= f.at.childStarted,
        "the parent was dropped before its child started",
      );
    } finally {
      f.stop();
    }
  },
);

test(
  "a child that logs nothing is waited for up to its bound, then the parent is dropped anyway",
  OPTS,
  async () => {
    const f = fakeRunner({ coldMs: 100, childMs: 50, logs: false });
    try {
      const v = await parentLost(f.runner, () => "t", WAIT);
      assert.equal(v.status, "pass", v.message);
      assert.ok(
        f.at.dropped >= 100 + WAIT.childStartWaitMs,
        "the drop came before the child's bound",
      );
    } finally {
      f.stop();
    }
  },
);

test(
  "a parent that never composes is dropped at the bound and reported with its outcome",
  OPTS,
  async () => {
    const f = fakeRunner({ coldMs: 0, childMs: 0, composes: false });
    try {
      const v = await parentLost(f.runner, () => "t", WAIT);
      assert.equal(v.status, "fail");
      assert.match(v.message, /never started its child: \{"ok":false/);
      assert.ok(f.at.dropped >= WAIT.composeWaitMs, "the drop came before the compose bound");
    } finally {
      f.stop();
    }
  },
);

test(
  "a parent that fails on its own is reported at once, not after the compose bound",
  OPTS,
  async () => {
    const t = performance.now();
    const runner: Runner = {
      async invoke() {
        return { ok: false, error: { code: "internal", message: "boom" } };
      },
    };
    const v = await parentLost(runner, () => "t", {
      composeWaitMs: 15_000,
      childStartWaitMs: 15_000,
      spinMs: 15_000,
    });
    assert.equal(v.status, "fail");
    assert.match(v.message, /never started its child/);
    assert.ok(performance.now() - t < 1_000, "the scenario waited for a bound");
  },
);

test("a parent that ends by itself with timeout before the drop is reported as ended before the drop", {
  timeout: 20_000,
}, async () => {
  const f = fakeRunner({ coldMs: 0, childMs: 100, selfEnds: true });
  try {
    const v = await parentLost(f.runner, () => "t", WAIT);
    assert.equal(v.status, "fail");
    assert.match(v.message, /ended before the drop/);
    assert.equal(f.at.dropped, -1, "the parent was dropped after it had ended");
  } finally {
    f.stop();
  }
});
