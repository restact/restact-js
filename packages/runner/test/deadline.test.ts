// CONTRACT, deadlines in process (ADR 0003).
// The deadline is checked (1) when a verb calls a rest-act:plugin import, before the embedder's
// function runs, (2) when an import returns, (3) in the WASI clock stubs (now, subscribeDuration),
// since a `for(;;) Date.now()` loop spends host time the opcode tick cap does not count, and (4)
// when the call returns. A miss gives `timeout` (minted). The in-process driver cannot preempt wasm,
// so a verb that touches none of those runs on to the tick cap; that is the documented gap.
// An import that returns a Promise gives `host-error` (minted): in process imports are synchronous.
// compose.invoke is an embedder callback `(verb, input, {remainingMs})`: `remainingMs` is the tree's
// remaining time, so the child's deadline is min(its own wall limit, remainingMs). A compose call
// made after the tree deadline is refused `timeout` without running the callback.
// Unbounded loops (a clock-only loop, a host.log loop) are in loops.test.ts, in a child process, since an
// unfixed one blocks the test runner. A failure the host records, or an error the verb throws, after the
// deadline has passed is `timeout` too. A missing, NaN or negative `deadlineMs` fails closed:
// `invalid-input` (minted), before the verb runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { busy, bytes, fail, makeRunner, ok, text, verb } from "./invoke-helpers.ts";

// QuickJS in wasm under jco does not read a clock here, so this is a bounded, clock-free burn that
// takes far longer than the 5 ms deadlines below.
const BURN = "for (var i = 0; i < 3000000; i++) {}";

test("a late result from an import becomes timeout", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb("return String(obj.get('k').val)"), bytes(""), {
      deadlineMs: 50,
      imports: {
        object: {
          get: () => {
            busy(120);
            return { tag: "text", val: "late" };
          },
        },
      },
    }),
  );
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
});

// The burn after the import would run ~4 s; ending far sooner shows the after-import check stopped it,
// not the after-return check.
test("a late import result stops the verb at once, before a long clock-free burn", async () => {
  const r = await makeRunner();
  const t0 = performance.now();
  const e = fail(
    await r.invoke(
      verb("obj.get('k'); for (var i = 0; i < 300000000; i++) {} return 'x'"),
      bytes(""),
      {
        deadlineMs: 50,
        imports: {
          object: {
            get: () => {
              busy(120);
              return { tag: "text", val: "late" };
            },
          },
        },
      },
    ),
  );
  assert.equal(e.code, "timeout");
  assert.ok(performance.now() - t0 < 2000, "the burn after the late import must not run");
});

// A thrown Error object reads the clock when it builds its stack, which would hit the clock stub's
// deadline check by itself; a thrown string or plain object does not. The runner is warmed first and its
// spare given time to build: a cold first call spends the 5 ms in instantiation, which hides the bug.
for (const throwing of ["throw 'late'", "throw {late: 1}"]) {
  test(`${throwing} after a clock-free burn past the deadline is timeout, not script-error`, async () => {
    const r = await makeRunner();
    ok(await r.invoke(verb("return 1"), bytes(""), { deadlineMs: 20_000 }));
    await new Promise((res) => setTimeout(res, 1000));
    const e = fail(await r.invoke(verb(`${BURN} ${throwing}`), bytes(""), { deadlineMs: 5 }));
    assert.equal(e.code, "timeout");
    assert.equal(e.minted, true);
  });
}

for (const [name, deadlineMs] of [
  ["missing", undefined],
  ["NaN", Number.NaN],
  ["negative", -1],
] as const) {
  test(`a ${name} deadlineMs fails closed with invalid-input (minted) and the verb never runs`, async () => {
    const r = await makeRunner();
    let called = 0;
    const e = fail(
      await r.invoke(verb("publish('t', 'n', 'd'); return 'ran'"), bytes(""), {
        deadlineMs: deadlineMs as number,
        imports: { event: { publish: () => void called++ } },
      }),
    );
    assert.equal(e.code, "invalid-input");
    assert.equal(e.minted, true);
    assert.equal(called, 0);
  });
}

test("an import called after the deadline is refused timeout and the callback never runs", async () => {
  const r = await makeRunner();
  let called = 0;
  const e = fail(
    await r.invoke(verb(`${BURN} publish('t', 'n', 'd')`), bytes(""), {
      deadlineMs: 5,
      imports: { event: { publish: () => void called++ } },
    }),
  );
  assert.equal(e.code, "timeout");
  assert.equal(called, 0, "the deadline must be checked before the import runs");
});

test("a result inside the deadline is not a timeout", async () => {
  const r = await makeRunner();
  assert.equal(
    text(ok(await r.invoke(verb("return 'fast'"), bytes(""), { deadlineMs: 20_000 }))),
    "fast",
  );
});

test("an import that returns a Promise gives host-error (imports are synchronous in process)", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb("publish('t', 'n', 'd')"), bytes(""), {
      deadlineMs: 10_000,
      imports: { event: { publish: (() => Promise.resolve()) as unknown as () => void } },
    }),
  );
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
});

test("compose receives the tree's remaining time, which shrinks as the parent runs", async () => {
  const r = await makeRunner();
  const seen: number[] = [];
  ok(
    await r.invoke(verb(`compose('a', ''); ${BURN} compose('b', '')`), bytes(""), {
      deadlineMs: 20_000,
      imports: {
        compose: {
          invoke: (_v, _i, call) => {
            seen.push(call.remainingMs);
            return bytes("");
          },
        },
      },
    }),
  );
  assert.equal(seen.length, 2);
  const [first = NaN, second = NaN] = seen;
  assert.ok(first > 0 && first <= 20_000, `first remainingMs ${first}`);
  assert.ok(second > 0 && second < first, `second ${second} must be below first ${first}`);
});

test("a compose call after the tree deadline is refused timeout before it starts", async () => {
  const r = await makeRunner();
  let called = 0;
  const e = fail(
    await r.invoke(verb(`${BURN} compose('child', '')`), bytes(""), {
      deadlineMs: 5,
      imports: {
        compose: {
          invoke: () => {
            called++;
            return bytes("");
          },
        },
      },
    }),
  );
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  assert.equal(called, 0, "no child may start after the tree deadline");
});

// Opt-in: under jco the runner's tick cap takes minutes to trip (measured 210.3 s, Node 22.21.1,
// Apple Silicon; restactd#818, a tight bound needs restactd#899). The deadline is far past it so
// only the runner's own interrupt can end the loop. Timeout 15 min for slower CI hardware.
test("slow: while(true){} ends in cpu-budget from the runner's interrupt", {
  skip: process.env.RESTACT_SLOW !== "1" && "set RESTACT_SLOW=1",
  timeout: 15 * 60_000,
}, async () => {
  const r = await makeRunner();
  const t0 = performance.now();
  const e = fail(await r.invoke(verb("while (true) {}"), bytes(""), { deadlineMs: 20 * 60_000 }));
  console.log(`cpu-budget after ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  assert.equal(e.code, "cpu-budget");
  assert.equal(e.minted, true);
});
