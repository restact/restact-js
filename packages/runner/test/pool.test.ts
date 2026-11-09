// CONTRACT, the Node worker pool (ADR 0003). Tests run through the pool what crosses the worker boundary.
//
// Export: `@restact/runner/node` exports `createPool(opts?)` (src/node/index.ts) returning the SAME
// interface and Outcome and `minted` rules as createRunner: {validate, invoke, close}; none ever rejects.
// Options (all optional):
//   size        warm workers; workers blocked in the bridge do not count against it.
//   maxWorkers  hard cap on live workers; DEFAULT at least 9 (depth 8 + 1), so one deepest tree fits.
//   maxQueue    calls allowed to wait for a worker; past maxWorkers busy and maxQueue full, a call resolves
//               {code:'unavailable', minted:true} immediately.
//   onLog, wasm as for createRunner.
// Differences from the in-process driver:
//   - Imports may be ASYNC (return a Promise): the bridge awaits them on the main thread. They run on the
//     main thread, and only WIT function names the guest actually calls are dispatched.
//   - A pure loop is stopped at deadlineMs by terminate(); the worker is replaced, outcome timeout (minted).
//     A hung import (a promise that never settles) ends the same way. The main thread is never blocked.
//   - A V8-level worker crash is host-error plus a replacement, never retried (test skipped: no hook).
//   - close(): later calls (and queued ones) are unavailable; in-flight calls finish or hit their deadline;
//     then all workers are terminated so the process can exit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bytes, fail, forge, ok, text, verb } from "./invoke-helpers.ts";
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
  assert.ok(out.ms < 5_000, `took ${out.ms} ms; it must end near the 300 ms deadline`);
  assert.ok(
    out.ticks >= 8,
    `the timer ticked ${out.ticks} times in ~300 ms; the main thread was blocked`,
  );
  assert.ok(out.maxGap < 250, `the main thread stalled ${out.maxGap} ms`);
  assert.equal(out.nextOk, true, "the worker was not replaced");
});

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
test("pool: past maxWorkers and maxQueue a call is unavailable at once", async () => {
  await withPool({ size: 1, maxWorkers: 1, maxQueue: 1 }, async (p) => {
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
// worker (imports run on the main thread; the QuickJS heap cap hits before V8's), so this needs a
// test-only hook in src/node that does not exist yet.
test("pool: a worker crash is host-error, the worker is replaced and the call is not retried", async () => {
  process.env.RESTACT_POOL_TEST_CRASH = "1"; // read once by createPool; the first worker exits on its first call
  const p = await makePool({ size: 1 });
  delete process.env.RESTACT_POOL_TEST_CRASH;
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
