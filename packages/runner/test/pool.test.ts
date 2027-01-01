// CONTRACT, the Node worker pool (ADR 0003). Tests run through the pool what crosses the worker boundary.
//
// Export: `@restact/runner/node` exports `createPool(opts?)` (src/node/index.ts) returning the SAME
// interface and Outcome and `minted` rules as createRunner: {validate, invoke, close}; none ever rejects.
// Options (all optional):
//   size        warm workers; workers blocked in the bridge do not count against it.
//   maxWorkers  hard cap on live workers; DEFAULT at least 9 (depth 8 + 1), so one deepest tree fits.
//   maxQueue    calls allowed to wait for a worker. A call that finds no free worker queues; with
//               maxQueue calls already waiting it resolves {code:'unavailable', minted:true} immediately.
//               That holds at the default size and maxWorkers too, not only when maxWorkers is reached.
//   onLog, wasm as for createRunner.
// Differences from the in-process driver:
//   - Imports may be ASYNC (return a Promise): the bridge awaits them on the main thread. They run on the
//     main thread, and only WIT function names the guest actually calls are dispatched.
//   - A pure loop is stopped at deadlineMs by terminate(); the worker is replaced, outcome timeout (minted).
//     A hung import (a promise that never settles) ends the same way. The main thread is never blocked.
//   - A V8-level worker crash is host-error plus a replacement, never retried.
//   - A payload over the caps (input 12 MiB, source 256 KiB) is payload-too-large (minted) before any worker
//     is spawned or sent anything: the pool does not copy it across the boundary first.
//   - A worker that cannot start, or a `new Worker` that throws, never respawns without limit or crashes the
//     process; a throwing constructor resolves host-error (minted).
//   - close(): later calls (and queued ones) are unavailable; in-flight calls finish or hit their deadline;
//     then all workers are terminated so the process can exit. A close() that lands during the cold module
//     load wins: the pending call is unavailable, its verb never runs, and no worker is spawned afterwards.
//   - Only a Uint8Array view's own bytes cross the boundary, in both directions (a 10-byte view of a 100 MiB
//     buffer clones 10 bytes); a message the worker sends that cannot be deserialized ends the call
//     host-error at once. A non-Uint8Array input (ArrayBuffer of any size, plain array) is host-error with no
//     spawn or post, as createRunner. A source of exactly 256 KiB and an input of exactly 12 MiB are accepted.
//   - Test seam: createPool takes an internal, untyped option `__crashFirstWorker: true` that makes the first
//     worker exit on its first call. The environment (RESTACT_POOL_TEST_CRASH) is never consulted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { busy, bytes, fail, forge, ok, refuse, text, verb } from "./invoke-helpers.ts";
import { makePool, type Pool } from "./pool-helpers.ts";

const D = 30_000;
const CHILD = fileURLToPath(new URL("fixtures/pool-child.ts", import.meta.url));

// Each test owns a pool and always closes it, so a failure cannot leave workers alive.
async function withPool(
  opts: Parameters<typeof makePool>[0],
  fn: (p: Pool) => Promise<void>,
): Promise<void> {
  const p = await makePool(opts);
  try {
    await fn(p);
  } finally {
    await p.close();
  }
}

const child = (scenario: string) => {
  const r = spawnSync(process.execPath, [CHILD, scenario], {
    timeout: 60_000,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  if (r.error || r.signal) {
    assert.fail(`${scenario}: no exit within 60 s (${r.error?.message ?? r.signal}): ${r.stderr}`);
  }
  assert.equal(r.status, 0, `${scenario}: child failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
};

// 1. Contract through the pool.
test("pool: a round trip returns the verb's value", async () => {
  await withPool({}, async (p) => {
    const o = await p.invoke(verb("return input.toUpperCase()"), bytes("abc"), { deadlineMs: D });
    assert.equal(text(ok(o)), "ABC");
  });
});

test("pool: validate reports syntax-error with a line, not minted", async () => {
  await withPool({}, async (p) => {
    const e = fail(await p.validate("function invoke(i){\n  return +;\n}"));
    assert.equal(e.code, "syntax-error");
    assert.match(e.message, /\b2:\d+|line 2\b/i);
    assert.equal(e.minted, false);
  });
});

test("pool: a forged code is not minted; a forged cpu-budget becomes invalid-input", async () => {
  await withPool({}, async (p) => {
    const a = fail(await p.invoke(verb(forge("forbidden", "fake")), bytes(""), { deadlineMs: D }));
    assert.equal(a.code, "forbidden");
    assert.equal(a.minted, false);
    const b = fail(await p.invoke(verb(forge("cpu-budget", "fake")), bytes(""), { deadlineMs: D }));
    assert.equal(b.code, "invalid-input");
    assert.equal(b.minted, false);
  });
});

test("pool: an unsupplied import is unsupported-feature in both forms", async () => {
  await withPool({}, async (p) => {
    // With a result type: catchable by the guest.
    const caught = verb(
      "try { publish('t', 'n', 'd') } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message } return 'ran'",
    );
    assert.equal(text(ok(await p.invoke(caught, bytes(""), { deadlineMs: D }))), "refused");
    // Without one: the abort cannot be swallowed, and the pool still serves the next call.
    const e = fail(
      await p.invoke(
        verb("try { caller.subject() } catch (e) { return 'swallowed' } return 'ran'"),
        bytes(""),
        { deadlineMs: D },
      ),
    );
    assert.equal(e.code, "unsupported-feature");
    assert.equal(e.minted, true);
    assert.equal(text(ok(await p.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))), "up");
  });
});

test("pool: fail closed, an import that throws is host-error (no host text) and later imports are refused", async () => {
  await withPool({}, async (p) => {
    let published = 0;
    const e = fail(
      await p.invoke(
        verb("try { obj.set('k', 'v') } catch (e) {} publish('t', 'n', 'd'); return 'done'"),
        bytes(""),
        {
          deadlineMs: D,
          imports: {
            object: {
              set: () => {
                throw new Error("secret-host-detail-7731");
              },
            },
            event: { publish: () => void published++ },
          },
        },
      ),
    );
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
    assert.ok(!e.message.includes("secret-host-detail-7731"));
    assert.equal(published, 0, "after a recorded failure nothing may reach the embedder");
  });
});

// 2. A pure loop, in a child so a pool that fails to preempt cannot hang the runner.
test("pool: a pure loop is killed at the deadline, the main thread keeps ticking, the next call works", () => {
  const out = child("loop");
  assert.equal(out.code, "timeout");
  assert.equal(out.minted, true);
  assert.ok(out.ms < 5_000, `took ${out.ms} ms; it must end near the 1 s deadline`);
  // A loop on the main thread allows at most one tick, after it ends, and that gap spans the whole call.
  // A stall inside the call does not move the wall-clock deadline; the ratio allows one of up to about 0.8 s.
  assert.ok(out.ticks >= 3, `the timer ticked ${out.ticks} times; the main thread was blocked`);
  assert.ok(
    out.maxGap < out.ms * 0.8,
    `the main thread stalled ${out.maxGap} ms of a ${out.ms} ms call`,
  );
  assert.equal(out.nextOk, true, "the worker was not replaced");
});

// A throwing onLog must reach the call as host-error, as in createRunner.
test("pool: a throwing onLog is host-error (minted) and later imports are refused", async () => {
  await withPool(
    {
      onLog: () => {
        throw new Error("sink bug");
      },
    },
    async (p) => {
      let published = 0;
      const e = fail(
        await p.invoke(
          verb("console.log('hi'); publish('t', 'n', 'd'); return 'done'"),
          bytes(""),
          {
            deadlineMs: D,
            imports: { event: { publish: () => void published++ } },
          },
        ),
      );
      assert.equal(e.code, "host-error");
      assert.equal(e.minted, true);
      assert.equal(published, 0, "after a log failure nothing may reach the embedder");
    },
  );
});

// An embedder bug in an async onLog or in an imports getter/Proxy, in a child: a crash is the failure.
test("pool: an async onLog that rejects does not crash the process", () => {
  const out = child("asyncOnLog");
  assert.equal(out.code, "ok");
});

test("pool: an imports getter is unsupported, never runs and does not crash the process", () => {
  const out = child("getter");
  assert.equal(out.code, "unsupported-feature");
  assert.equal(out.minted, true);
  assert.equal(out.getterRan, false);
  assert.equal(out.nextOk, true);
});

for (const s of ["proxy", "proxyTarget"]) {
  test(`pool: an imports ${s} whose descriptor trap throws is host-error and does not crash the process`, () => {
    const out = child(s);
    assert.equal(out.code, "host-error");
    assert.equal(out.minted, true);
    assert.equal(out.nextOk, true);
  });
}

// 3. Async imports.
test("pool: an async import that resolves inside the deadline works", async () => {
  await withPool({}, async (p) => {
    const seen: string[] = [];
    const o = await p.invoke(
      verb("publish('t', 'n', 'd'); return compose('v', 'x') + '|' + caller.subject()"),
      bytes(""),
      {
        deadlineMs: D,
        imports: {
          event: {
            publish: async (t: string, n: string, d: string) => {
              await new Promise((r) => setTimeout(r, 30));
              seen.push(`${t}/${n}/${d}`);
            },
          },
          compose: {
            invoke: async (_v: string, input: Uint8Array) => {
              await new Promise((r) => setTimeout(r, 30));
              return bytes(`${text(input)}!`);
            },
          },
          identity: { subject: async () => "alice" },
        },
      },
    );
    assert.equal(text(ok(o)), "x!|alice");
    assert.deepEqual(seen, ["t/n/d"]);
  });
});

for (const [name, settles] of [
  ["never resolves", () => new Promise<Uint8Array>(() => {})],
  [
    "resolves after 5 s",
    () => new Promise<Uint8Array>((r) => setTimeout(() => r(bytes("late")), 5000)),
  ],
] as const) {
  test(`pool: an async import that ${name} is killed at the deadline and the worker is replaced`, async () => {
    await withPool({ size: 1, maxWorkers: 2 }, async (p) => {
      ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D })); // warm
      const t0 = performance.now();
      const e = fail(
        await p.invoke(verb("return compose('v', '')"), bytes(""), {
          deadlineMs: 300,
          imports: { compose: { invoke: settles } },
        }),
      );
      const ms = performance.now() - t0;
      assert.equal(e.code, "timeout");
      assert.equal(e.minted, true);
      assert.ok(ms < 3_000, `took ${ms} ms; it must end near the 300 ms deadline`);
      assert.equal(
        text(ok(await p.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))),
        "up",
      );
    });
  });
}

// 4. Composition: a tree of depth 8 under the default maxWorkers.
test("pool: compose.invoke nested to depth 8 completes on the default pool; remainingMs shrinks", async () => {
  await withPool({}, async (p) => {
    const seen: number[] = [];
    const level = (n: number): { compose: { invoke: unknown } } => ({
      compose: {
        invoke: async (_v: string, _i: Uint8Array, call: { remainingMs: number }) => {
          seen.push(call.remainingMs);
          const src = n < 8 ? verb("return compose('v', '')") : verb("return 'leaf'");
          const o = await p.invoke(src, bytes(""), {
            deadlineMs: call.remainingMs,
            imports: level(n + 1),
          });
          if (!o.ok) throw o.error; // a plain {code, message} is a refusal, not a host-error
          return o.value;
        },
      },
    });
    const o = await p.invoke(verb("return compose('v', '')"), bytes(""), {
      deadlineMs: 20_000,
      imports: level(1),
    });
    assert.equal(text(ok(o)), "leaf");
    assert.equal(seen.length, 8);
    for (let i = 1; i < seen.length; i++) {
      assert.ok((seen[i] ?? 0) < (seen[i - 1] ?? 0), `remainingMs must shrink: ${seen.join(", ")}`);
    }
  });
});

// 5. Capacity.
test("pool: a call that finds no free worker with maxQueue already waiting is unavailable at once", async () => {
  await withPool({ size: 1, maxWorkers: 1, maxQueue: 1 }, async (p) => {
    // Warm first: a call waiting on the cold load counts against maxQueue (ADR 0023 section 8).
    ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
    const hang = { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } };
    const busy = p.invoke(verb("return compose('v', '')"), bytes(""), {
      deadlineMs: 4000,
      imports: hang,
    });
    await new Promise((r) => setTimeout(r, 300));
    const queued = p.invoke(verb("return 'q'"), bytes(""), { deadlineMs: D });
    await new Promise((r) => setTimeout(r, 50));
    const t0 = performance.now();
    const e = fail(await p.invoke(verb("return 'x'"), bytes(""), { deadlineMs: D }));
    assert.equal(e.code, "unavailable");
    assert.equal(e.minted, true);
    assert.ok(performance.now() - t0 < 1_000, "unavailable must not wait for a worker");
    assert.equal(fail(await busy).code, "timeout");
    // The queued call ran once the worker came free.
    assert.equal(text(ok(await queued)), "q");
  });
});

// 6. close().
test("pool: close() refuses later calls, in-flight calls hit their deadline, and the process exits", () => {
  const out = child("close");
  assert.equal(out.after, "unavailable");
  assert.equal(out.inflight, "timeout");
});

test("pool: after close() validate and invoke resolve unavailable, minted, and never reject", async () => {
  const p = await makePool();
  await p.close();
  const a = fail(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
  assert.deepEqual([a.code, a.minted], ["unavailable", true]);
  const b = fail(await p.validate(verb("return 1")));
  assert.deepEqual([b.code, b.minted], ["unavailable", true]);
  await p.close(); // idempotent
});

// 7. A V8-level worker crash is host-error plus a replacement, no retry. No verb or import can crash a
// worker (imports run on the main thread; the QuickJS heap cap hits before V8's), so this uses the
// internal __crashFirstWorker option of createPool (see the header).
test("pool: a worker crash is host-error, the worker is replaced and the call is not retried", async () => {
  const p = await makePool({ size: 1, __crashFirstWorker: true });
  try {
    let calls = 0;
    const e = fail(
      await p.invoke(verb("return 'never'"), bytes(""), {
        deadlineMs: D,
        imports: { identity: { subject: () => void calls++ } },
      }),
    );
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
    assert.equal(calls, 0);
    assert.equal(text(ok(await p.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))), "up");
  } finally {
    await p.close();
  }
});

// The crash hook must not be reachable from the environment of a production process.
test("pool: RESTACT_POOL_TEST_CRASH in the environment has no effect", async () => {
  process.env.RESTACT_POOL_TEST_CRASH = "1";
  try {
    await withPool({ size: 1 }, async (p) => {
      assert.equal(
        text(ok(await p.invoke(verb("return 'up'"), bytes(""), { deadlineMs: D }))),
        "up",
      );
    });
  } finally {
    delete process.env.RESTACT_POOL_TEST_CRASH;
  }
});

// 8. Allowlist.
test("pool: only WIT names the guest calls are dispatched; extra embedder keys are never touched", async () => {
  await withPool({}, async (p) => {
    let touched = 0;
    const imports = {
      event: {
        publish: () => void touched++,
        get leak() {
          touched += 100;
          return () => {};
        },
      },
      // An interface that is not in the WIT at all.
      fs: {
        readFile: () => {
          touched += 1000;
        },
      },
      identity: { subject: () => "alice" },
    };
    // The verb never calls publish, and cannot name leak or fs: none may be read or called.
    const o = await p.invoke(
      verb(
        "var g = globalThis; return typeof g.leak + typeof g.fs + typeof g.readFile + ':' + caller.subject()",
      ),
      bytes(""),
      { deadlineMs: D, imports },
    );
    assert.equal(text(ok(o)), "undefinedundefinedundefined:alice");
    assert.equal(touched, 0, "a key outside the WIT allowlist was read or called");
  });
});

// Nothing reaches the embedder after the deadline, even when its event loop was busy past it so the
// guest's request is only read after the deadline passed. 1 s lets spare workers build.
const settle = () => new Promise((r) => setTimeout(r, 1000));
const guestSpin = "var t=Date.now(); while(Date.now()-t<200){} ";

test("pool: an import requested before the deadline but read after it is never called; the call is timeout", async () => {
  await withPool({ size: 1 }, async (p) => {
    ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
    await settle();
    let called = 0;
    const t0 = performance.now();
    const pending = p.invoke(
      verb(`${guestSpin}obj.set('k', {tag:'text', val:'v'}); return 'x'`),
      bytes(""),
      {
        deadlineMs: 300,
        imports: { object: { set: () => void called++ } },
      },
    );
    // The pool posts the job in a microtask, so this timer fires after the post and long before the guest's
    // 200 ms spin ends. It spins in the timers phase: the request is read in the poll phase that follows,
    // after the deadline but before the deadline timer has run.
    let spunTo = 0;
    setTimeout(() => {
      busy(400);
      spunTo = performance.now() - t0;
    }, 1);
    const e = fail(await pending);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(spunTo > 300, "the spin did not run past the deadline; the test proved nothing");
    assert.equal(e.code, "timeout");
    assert.equal(called, 0, "object.set reached the embedder after the deadline");
  });
});

test("pool: compose is not called after the tree deadline", async () => {
  await withPool({ size: 1 }, async (p) => {
    ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
    await settle();
    const seen: string[] = [];
    const t0 = performance.now();
    const pending = p.invoke(verb(`${guestSpin}return compose('v', '')`), bytes(""), {
      deadlineMs: 300,
      imports: {
        compose: {
          invoke: (_v: string, _i: Uint8Array, c: { remainingMs: number }) => {
            const at = Math.round(performance.now() - t0);
            seen.push(`called at ${at} ms with remainingMs ${Math.round(c.remainingMs)}`);
            return bytes("");
          },
        },
      },
    });
    setTimeout(() => busy(400), 1); // as above
    const e = fail(await pending);
    assert.equal(e.code, "timeout");
    assert.deepEqual(seen, [], "compose ran after the tree deadline");
  });
});

// A done handled only after the deadline passed is a timeout, not a late success. onLog runs in the poll
// phase and spins past the deadline, so the worker's done message is read before the deadline timer.
test("pool: a call whose result is read after its deadline is timeout", async () => {
  let spun = false;
  await withPool(
    {
      size: 1,
      onLog: () => {
        if (spun) return;
        spun = true;
        busy(450);
      },
    },
    async (p) => {
      ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
      await settle();
      const e = fail(
        await p.invoke(verb("console.log('x'); return 'x'"), bytes(""), { deadlineMs: 300 }),
      );
      assert.ok(spun, "onLog did not fire; the test proved nothing");
      assert.equal(e.code, "timeout");
    },
  );
});

// maxQueue counts calls waiting for a worker, at the default size and maxWorkers too.
test("pool: with maxQueue 1 and every worker busy, one call queues and the rest are unavailable at once", async () => {
  await withPool({ maxQueue: 1 }, async (p) => {
    ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
    await settle();
    const loops = [0, 1, 2, 3].map(() =>
      p.invoke(verb("for (;;) {}"), bytes(""), { deadlineMs: 1500 }),
    );
    await new Promise((r) => setTimeout(r, 200));
    const t0 = performance.now();
    const more = Array.from({ length: 6 }, () =>
      p.invoke(verb("return 'q'"), bytes(""), { deadlineMs: 20_000 }).then((o) => ({
        code: o.ok ? "ok" : o.error.code,
        at: performance.now() - t0,
      })),
    );
    await new Promise((r) => setTimeout(r, 400)); // the refused ones are already settled by now
    const res = await Promise.all(more);
    const unavailable = res.filter((r) => r.code === "unavailable");
    assert.equal(res.filter((r) => r.code === "ok").length, 1, JSON.stringify(res));
    assert.equal(unavailable.length, 5, JSON.stringify(res));
    for (const r of unavailable) assert.ok(r.at < 800, `unavailable took ${r.at} ms`);
    for (const l of loops) assert.equal(fail(await l).code, "timeout");
  });
});

// The Worker export is replaced by a counting subclass in the child (fixtures/pool-child.ts).
test("pool: an oversized input or source is payload-too-large without spawning or posting to a worker", () => {
  const out = child("tooLarge");
  for (const k of ["input", "invokeSource", "validateSource"]) {
    assert.equal(out[k].code, "payload-too-large", `${k}: ${JSON.stringify(out[k])}`);
    assert.equal(out[k].minted, true, k);
    assert.equal(out[k].spawned, 0, `${k}: a worker was spawned for a refused payload`);
    assert.equal(out[k].posted, 0, `${k}: a refused payload was posted to a worker`);
  }
});

// What the child's onEvent saw, one entry per event of a kind.
type Seen = {
  kind: string;
  slot: number | null;
  correlationId: string | null;
  classification: string;
  security: boolean;
  dropped: number;
};
const seen = (out: { events: Seen[] }, kind: string) => out.events.filter((e) => e.kind === kind);

test("pool: a worker that fails at startup does not respawn without limit, and the call is unavailable (nothing ran)", () => {
  const out = child("startFail");
  assert.equal(out.code, "unavailable");
  assert.ok(out.first >= 1, "the patched Worker was never constructed; the test proved nothing");
  assert.ok(out.first <= 3, `${out.first} spawns for one call`);
  assert.equal(out.after, out.first, "workers kept respawning with no calls in flight");
  const sf = seen(out, "start-failed");
  assert.equal(sf.length, 1, JSON.stringify(out.events));
  assert.deepEqual(
    [sf[0]?.slot, sf[0]?.correlationId, sf[0]?.classification, sf[0]?.security],
    [0, "req-1", "exited-before-ready", false],
  );
  assert.equal(seen(out, "backoff-entered").length, 1);
  assert.equal(seen(out, "backoff-entered")[0]?.classification, "failed-start");
  assert.equal(seen(out, "executor-lost").length, 0, "a failed start is not a lost executor");
});

test("pool: a new Worker that throws is unavailable (nothing ran) and does not crash the process", () => {
  const out = child("ctorThrow");
  assert.ok(out.spawned >= 1, "the patched Worker was never constructed; the test proved nothing");
  assert.equal(out.code, "unavailable");
  assert.equal(out.minted, true);
  const sf = seen(out, "start-failed");
  assert.equal(sf.length, 1, JSON.stringify(out.events));
  assert.deepEqual(
    [sf[0]?.slot, sf[0]?.correlationId, sf[0]?.classification],
    [0, "req-1", "constructor-threw"],
  );
  assert.equal(seen(out, "backoff-entered").length, 1);
});

test("pool: without an onEvent the default sink prints the start failure through console.warn", () => {
  const out = child("ctorThrowDefault");
  assert.equal(out.code, "unavailable");
  assert.ok(
    out.lines.includes(
      "restact: start-failed slot=0 correlation=- classification=constructor-threw",
    ),
    JSON.stringify(out.lines),
  );
  assert.ok(
    out.lines.every((l: string) => !l.includes("Worker constructor failed")),
    "the constructor's text was printed",
  );
});

test("pool: after a failed start a second call in the backoff's first second is unavailable at once, nothing respawns while idle, and a later call is served", () => {
  const out = child("startFailOnce");
  assert.equal(out.first, "unavailable");
  assert.equal(out.second, "unavailable");
  assert.ok(out.secondMs < 250, "the call in the backoff waited " + out.secondMs + " ms");
  assert.equal(out.spawnedAfterSecond, 1, "a start was attempted inside the backoff");
  assert.equal(out.spawnedIdle, 1, "an idle pool started a worker after the backoff");
  assert.equal(out.third, "ok", "the pool did not serve a call after the backoff");
  const kinds = out.events.map((e: Seen) => e.kind);
  assert.deepEqual(
    kinds.filter((k: string) => k === "backoff-entered" || k === "backoff-left"),
    ["backoff-entered", "backoff-left"],
  );
});

// The real worker whose warm-up throws (its instantiation fails while the main thread's compile succeeded) never says ready.
test("pool: a worker whose warm-up fails is a failed start, unavailable, and not a lost executor", () => {
  const out = child("warmBad");
  assert.ok(out.spawned >= 1, "the real worker was never spawned; the test proved nothing");
  assert.equal(out.code, "unavailable", JSON.stringify(out));
  const sf = seen(out, "start-failed");
  assert.equal(sf.length, 1, JSON.stringify(out.events));
  assert.equal(sf[0]?.classification, "exited-before-ready");
  assert.equal(seen(out, "backoff-entered").length, 1);
  assert.equal(seen(out, "executor-lost").length, 0, "a failed warm-up is not a lost executor");
});

test("pool: a worker that reports ready and exits at once is a lost executor, not a failed start", () => {
  const out = child("readyExit");
  // Node delivers the worker's messages before its exit; a job posted to it was in flight, so it may have run.
  assert.equal(out.first, "host-error");
  const lost = seen(out, "executor-lost");
  assert.equal(lost.length, 1, JSON.stringify(out.events));
  assert.deepEqual([lost[0]?.correlationId, lost[0]?.classification], ["req-1", "exit"]);
  assert.equal(seen(out, "start-failed").length, 0, "the exit was read as a failed start");
  assert.equal(seen(out, "backoff-entered").length, 0);
  assert.equal(out.next, "ok", "a lost executor must not start a backoff");
});

test("pool: a correlationId outside printable ASCII of 1 to 128 characters is host-error on each of the four calls, before a worker starts", () => {
  const out = child("badCorrelation");
  for (const call of ["validate", "invoke", "compile", "wasmInvoke"]) {
    assert.deepEqual(out.out[call], Array(6).fill("host-error"), call);
  }
  assert.equal(out.spawned, 0, "a worker was started for a refused id");
  assert.equal(out.good, "ok", "a 128-character printable id was refused");
});

test("pool: a deadlineMs of 2**31 is not an instant timeout", async () => {
  await withPool({}, async (p) => {
    const o = await p.invoke(verb("return 'up'"), bytes(""), { deadlineMs: 2 ** 31 });
    assert.equal(text(ok(o)), "up");
  });
});

test("pool: invoke never rejects, a throwing deadlineMs getter is host-error", async () => {
  await withPool({}, async (p) => {
    const opts = {
      get deadlineMs(): number {
        throw new Error("embedder bug");
      },
    };
    const e = fail(await p.invoke(verb("return 1"), bytes(""), opts));
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
  });
});

// Rules that already hold in createRunner, pinned for the pool.
test("pool: a rethrown refusal is minted, the same code with another message is not", async () => {
  await withPool({}, async (p) => {
    const imports = { compose: { invoke: () => refuse("forbidden", "nope") } };
    const a = fail(
      await p.invoke(verb("try { compose('v', '') } catch (e) { throw e }"), bytes(""), {
        deadlineMs: D,
        imports,
      }),
    );
    assert.deepEqual(a, { code: "forbidden", message: "nope", minted: true });
    const b = fail(
      await p.invoke(
        verb(`try { compose('v', '') } catch (e) {} ${forge("forbidden", "fake")}`),
        bytes(""),
        { deadlineMs: D, imports },
      ),
    );
    assert.deepEqual(b, { code: "forbidden", message: "fake", minted: false });
  });
});

test("pool: a bad deadline is host-error", async () => {
  await withPool({}, async (p) => {
    for (const ms of [-1, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number]) {
      const e = fail(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: ms }));
      assert.equal(e.code, "host-error", String(ms));
    }
  });
});

test("pool: an import result that cannot be cloned is host-error", async () => {
  await withPool({}, async (p) => {
    const e = fail(
      await p.invoke(verb("return caller.subject()"), bytes(""), {
        deadlineMs: D,
        imports: { identity: { subject: () => () => {} } },
      }),
    );
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
  });
});

test("pool: close() during the cold load refuses the call, runs no verb and spawns no worker", () => {
  const out = child("closeCold");
  assert.equal(out.code, "unavailable");
  assert.equal(out.called, false, "the verb ran after close()");
  assert.equal(out.spawned, 0, "a worker was spawned after close()");
});

test("pool: only the view's bytes are posted to the worker for a small view of a large buffer", () => {
  const out = child("viewIn");
  assert.equal(out.value, "abcdefghij");
  assert.ok(out.inputBytes >= 0, "no input was posted; the test proved nothing");
  assert.ok(
    out.inputBytes <= 64 * 1024,
    `posted a ${out.inputBytes}-byte buffer for a 10-byte view`,
  );
});

test("pool: a compose.invoke result that is a small view of a large buffer is replied as just those bytes", () => {
  const out = child("viewOut");
  assert.equal(out.value, "abcdefghij");
  assert.ok(out.replyBytes >= 0, "no reply was posted; the test proved nothing");
  assert.ok(
    out.replyBytes <= 64 * 1024,
    `replied with a ${out.replyBytes}-byte buffer for 10 bytes`,
  );
});

test("pool: a detached input is host-error and does not crash the process", () => {
  assert.equal(child("detached").code, "host-error");
});

test("pool: a worker message that cannot be deserialized ends the call host-error promptly", () => {
  const out = child("msgError");
  assert.equal(out.emitted, true, "messageerror was never emitted; the test proved nothing");
  assert.equal(out.code, "host-error");
  assert.ok(out.afterEmitMs < 3000, `settled ${out.afterEmitMs} ms after the messageerror`);
});

test("pool: an ArrayBuffer or plain array input is host-error with no spawn or post", () => {
  const out = child("badInput");
  for (const k of ["arrayBuffer13MiB", "plainArray"]) {
    assert.equal(out[k].code, "host-error", `${k}: ${JSON.stringify(out[k])}`);
    assert.equal(out[k].spawned, 0, `${k}: a worker was spawned`);
    assert.equal(out[k].posted, 0, `${k}: the input was posted to a worker`);
  }
});

// Boundaries: the caps are inclusive.
test("pool: a source of exactly 256 KiB and an input of exactly 12 MiB are accepted", async () => {
  await withPool({}, async (p) => {
    const head = "function invoke(i) { return i.length } //";
    const src = head + " ".repeat(256 * 1024 - head.length);
    assert.equal(src.length, 256 * 1024);
    ok(await p.validate(src));
    const input = new Uint8Array(12 * 1024 * 1024).fill(0x61);
    assert.equal(text(ok(await p.invoke(src, input, { deadlineMs: D }))), String(input.length));
  });
});

test("pool: a replacement worker that cannot be constructed after a deadline kill does not crash the process", () => {
  const out = child("warmThrow");
  assert.ok(out.spawned >= 2, "the replacement was never attempted; the test proved nothing");
  assert.equal(out.loop, "timeout");
  assert.equal(out.next, "unavailable"); // the failed replacement started a backoff, and nothing ran
  const sf = seen(out, "start-failed");
  assert.equal(sf.length, 1, JSON.stringify(out.events));
  assert.deepEqual([sf[0]?.classification, sf[0]?.correlationId], ["constructor-threw", null]);
  assert.equal(seen(out, "backoff-entered").length, 1);
  assert.equal(
    seen(out, "executor-lost").length,
    0,
    "the pool's own deadline kill is not a lost executor",
  );
});

test("pool: host.log escapes DEL, C1 controls and U+2028/U+2029", async () => {
  const seen: { line: string }[] = [];
  await withPool({ onLog: (e) => void seen.push(e) }, async (p) => {
    ok(await p.invoke(verb(`log('\\u007f\\u009b\\u2028\\u2029')`), bytes(""), { deadlineMs: D }));
  });
  assert.equal(seen[0]?.line, '"\\u007f\\u009b\\u2028\\u2029"');
});

test("pool: host.log escapes Unicode format characters, an astral one as a surrogate pair", async () => {
  const seen: { line: string }[] = [];
  await withPool({ onLog: (e) => void seen.push(e) }, async (p) => {
    ok(await p.invoke(verb(`log('\\u200b\\u202e\\u{e0001}')`), bytes(""), { deadlineMs: D }));
  });
  assert.equal(seen[0]?.line, '"\\u200b\\u202e\\udb40\\udc01"');
});

// #148: after the sink fails, later log lines of the same call never reach it.
test("pool: after a throwing onLog, later log lines are dropped", async () => {
  const lines: string[] = [];
  await withPool(
    {
      onLog: (e) => {
        lines.push(e.line);
        throw new Error("sink bug");
      },
    },
    async (p) => {
      const e = fail(
        await p.invoke(verb("console.log('a'); console.log('b'); return 'done'"), bytes(""), {
          deadlineMs: D,
        }),
      );
      assert.equal(e.code, "host-error");
      assert.equal(lines.length, 1, `later lines reached the sink: ${lines}`);
    },
  );
});

// The counts and the events of a real pool.
test("pool: executors reports live, spare, lost and backingOff, on a warm pool and after a deadline kill", async () => {
  await withPool({ size: 1, maxWorkers: 2 }, async (p) => {
    assert.deepEqual({ ...p.executors }, { live: 0, spare: 0, lost: 0, backingOff: 0 });
    ok(await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
    assert.deepEqual({ ...p.executors }, { live: 1, spare: 1, lost: 0, backingOff: 0 }, "warm");
    assert.ok(Object.isFrozen(p.executors), "the snapshot is not frozen");
    // A hung import: only a worker blocked in the bridge is sure to be killed and replaced.
    const o = await p.invoke(verb("return compose('v', '')"), bytes(""), {
      deadlineMs: 500,
      imports: { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } },
    });
    assert.equal(fail(o).code, "timeout");
    // The kill's end is observed within a second, so the slot is never counted lost; the replacement comes up.
    const until = performance.now() + 20_000; // bounded wait
    let c = { ...p.executors };
    while (performance.now() < until && !(c.live === 1 && c.spare === 1)) {
      assert.equal(c.lost, 0, "a killed worker's slot was counted lost");
      await new Promise((r) => setTimeout(r, 100));
      c = { ...p.executors };
    }
    assert.deepEqual(
      c,
      { live: 1, spare: 1, lost: 0, backingOff: 0 },
      "no replacement after the kill",
    );
  });
});

test("pool: a worker that crashes mid-call is an executor-lost event with the call's correlationId", async () => {
  const events: {
    kind: string;
    slot: number | null;
    correlationId: string | null;
    classification: string;
    security: boolean;
  }[] = [];
  await withPool(
    { size: 1, maxWorkers: 1, __crashFirstWorker: true, onEvent: (e) => void events.push(e) },
    async (p) => {
      const o = await p.invoke(verb("return 1"), bytes(""), {
        deadlineMs: D,
        correlationId: "req-crash",
      });
      assert.equal(fail(o).code, "host-error");
    },
  );
  const lost = events.filter((e) => e.kind === "executor-lost");
  assert.equal(lost.length, 1, JSON.stringify(events));
  assert.deepEqual(
    [lost[0]?.slot, lost[0]?.correlationId, lost[0]?.classification, lost[0]?.security],
    [0, "req-crash", "exit", false],
  );
  assert.equal(
    events.filter((e) => e.kind === "start-failed").length,
    0,
    "a crash after ready is not a failed start",
  );
});
