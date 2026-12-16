// CONTRACT, deadlines in process (ADR 0003).
// The deadline is checked (1) when a verb calls a rest-act:plugin import, before the embedder's
// function runs, (2) when an import returns, (3) in the WASI clock stubs (now, subscribeDuration),
// since a `for(;;) Date.now()` loop spends host time the opcode tick cap does not count, and (4)
// when the call returns. A miss gives `timeout` (minted). The in-process driver cannot preempt wasm,
// but the runner reads the clock at each interrupt tick, so a pure loop still ends at the deadline;
// one native builtin call can run past it (the documented gap).
// An import that returns a Promise gives `host-error` (minted): in process imports are synchronous.
// compose.invoke is an embedder callback `(verb, input, {remainingMs})`: `remainingMs` is the tree's
// remaining time, so the child's deadline is min(its own wall limit, remainingMs). A compose call
// made after the tree deadline is refused `timeout` without running the callback.
// Unbounded loops (a clock-only loop, a host.log loop) are in loops.test.ts, in a child process, since an
// unfixed one blocks the test runner. A failure the host records, or an error the verb throws, after the
// deadline has passed is `timeout` too, a host failure included (draft limits, composition rule 3). A
// missing, NaN or negative `deadlineMs` is an embedder bug and fails closed: `host-error` (minted),
// before the verb runs. compose.invoke never sees remainingMs <= 0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { busy, bytes, fail, makeRunner, ok, text, verb, warm } from "./invoke-helpers.ts";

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
  test(`a ${name} deadlineMs fails closed with host-error (minted) and the verb never runs`, async () => {
    const r = await makeRunner();
    let called = 0;
    const e = fail(
      await r.invoke(verb("publish('t', 'n', 'd'); return 'ran'"), bytes(""), {
        deadlineMs: deadlineMs as number,
        imports: { event: { publish: () => void called++ } },
      }),
    );
    assert.equal(e.code, "host-error");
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
  const r = await makeRunner({ asyncImports: false });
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

// The runner reads the clock on every interrupt tick (restactd#1308), so a pure-JS loop ends at the deadline in
// process. Measured 301 to 304 ms for 300 ms. The bound is generous to stay off load.
test("a pure-JS loop with no import ends in timeout near the deadline, in process", async () => {
  const r = await makeRunner();
  await warm(r);
  const t0 = performance.now();
  const e = fail(await r.invoke(verb("while (true) {}"), bytes(""), { deadlineMs: 300 }));
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
  assert.ok(performance.now() - t0 < 2000, "ended near the deadline");
});

// Opt-in. Measured: cpu-budget after 407 s, twice (Node 22.23.4, x86_64, nightly-20261215, load average about 1; the same
// test took 322 s on nightly-20261123 on the same machine that day). The deadline is set far past the
// tick cap so only the runner's own interrupt could end the loop. The test sets no maxTicks, so the guest's
// environment is empty and the runner's default 4,000,000 ticks apply. Timeout 15 min.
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

// A host failure recorded after the deadline is timeout, not host-error (draft limits, composition rule 3).
// The slow host call moves the runner's clock past a generous deadline instead of burning real time against a
// short one, so the verb always reaches it, however loaded the machine is.
const DEADLINE = 20_000;
async function withLateClock<T>(fn: (runLong: () => void) => Promise<T>): Promise<T> {
  const real = performance.now.bind(performance);
  let skew = 0;
  performance.now = () => real() + skew;
  try {
    return await fn(() => {
      skew += DEADLINE + 1_000;
    });
  } finally {
    performance.now = real;
  }
}

const lateCases: [string, (ran: () => void, runLong: () => void) => Record<string, unknown>][] = [
  [
    "an import that runs long and then throws an Error",
    (ran, runLong) => ({
      event: {
        publish: () => {
          ran();
          runLong();
          throw new Error("late failure");
        },
      },
    }),
  ],
  [
    "an import that runs long and then returns a Promise",
    (ran, runLong) => ({
      event: {
        publish: (() => {
          ran();
          runLong();
          return Promise.resolve();
        }) as unknown as () => void,
      },
    }),
  ],
];
for (const [name, imports] of lateCases) {
  test(`${name} is timeout, not host-error`, async () => {
    const r = await makeRunner();
    await warm(r);
    let ran = 0;
    const e = fail(
      await withLateClock((runLong) =>
        r.invoke(verb("publish('t', 'n', 'd')"), bytes(""), {
          deadlineMs: DEADLINE,
          imports: imports(() => void ran++, runLong),
        }),
      ),
    );
    assert.equal(ran, 1, "the slow import must have run");
    assert.equal(e.code, "timeout");
    assert.equal(e.minted, true);
  });
}

test("an onLog that runs long and then throws is timeout, not host-error", async () => {
  let ran = 0;
  let runLong = () => {};
  const r = await makeRunner({
    onLog: () => {
      ran++;
      runLong();
      throw new Error("late failure");
    },
  });
  await warm(r);
  const before = ran;
  const e = fail(
    await withLateClock((late) => {
      runLong = late;
      return r.invoke(verb("log('x'); return 'done'"), bytes(""), { deadlineMs: DEADLINE });
    }),
  );
  assert.equal(ran, before + 1, "onLog must have run");
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
});

test("control: a host failure inside the deadline stays host-error", async () => {
  const r = await makeRunner();
  await warm(r);
  const e = fail(
    await r.invoke(verb("publish('t', 'n', 'd')"), bytes(""), {
      deadlineMs: 20_000,
      imports: {
        event: {
          publish: () => {
            throw new Error("quick failure");
          },
        },
      },
    }),
  );
  assert.equal(e.code, "host-error");
});

// A frozen clock makes the edge exact: the import ends with the time spent to the very tick, so a
// remainingMs of 0 would reach the callback unless the call is refused first.
test("compose is never called with remainingMs <= 0; the call is refused timeout", async () => {
  const r = await makeRunner();
  await warm(r);
  const real = performance.now.bind(performance);
  const start = real();
  let now = start;
  let spent = 0;
  const seen: number[] = [];
  performance.now = () => now;
  try {
    const e = fail(
      await r.invoke(verb("publish('t', 'n', 'd'); compose('c', '')"), bytes(""), {
        deadlineMs: 100,
        imports: {
          event: {
            publish: () => {
              spent++;
              now = start + 100; // exactly the deadline
            },
          },
          compose: {
            invoke: (_v, _i, call) => {
              seen.push(call.remainingMs);
              return bytes("");
            },
          },
        },
      }),
    );
    assert.equal(spent, 1, "the clock-advancing import must have run");
    assert.deepEqual(seen, [], `compose ran with remainingMs ${seen}`);
    assert.equal(e.code, "timeout");
    assert.equal(e.minted, true);
  } finally {
    performance.now = real;
  }
});

// invoke is total: an embedder bug in its arguments is a resolved host-error, never a throw or rejection.
test("invoke with opts undefined resolves host-error", async () => {
  const r = await makeRunner();
  let p: Promise<unknown> | undefined;
  assert.doesNotThrow(() => {
    p = (r.invoke as (...a: unknown[]) => Promise<unknown>)(verb("return 1"), bytes(""), undefined);
  });
  const e = fail((await p) as Parameters<typeof fail>[0]);
  assert.equal(e.code, "host-error");
  assert.equal(e.minted, true);
});

for (const [name, input] of [
  ["null", null],
  ["a string", "text"],
  ["a plain array", [1, 2]],
] as const) {
  test(`an input that is ${name} resolves host-error and the verb never runs`, async () => {
    const r = await makeRunner();
    let called = 0;
    let p: Promise<unknown> | undefined;
    assert.doesNotThrow(() => {
      p = (r.invoke as (...a: unknown[]) => Promise<unknown>)(
        verb("publish('t', 'n', 'd')"),
        input,
        {
          deadlineMs: 20_000,
          imports: { event: { publish: () => void called++ } },
        },
      );
    });
    const e = fail((await p) as Parameters<typeof fail>[0]);
    assert.equal(e.code, "host-error");
    assert.equal(e.minted, true);
    assert.equal(called, 0);
  });
}

// deadlineMs is read once; a getter that changes its answer must not lose the deadline.
test("a deadlineMs getter that returns NaN after the first read still gets its deadline", async () => {
  const r = await makeRunner();
  await warm(r);
  let reads = 0;
  const opts = {
    get deadlineMs() {
      return reads++ === 0 ? 100 : Number.NaN;
    },
    imports: {
      event: {
        publish: () => busy(300),
      },
    },
  };
  const e = fail(await r.invoke(verb("publish('t', 'n', 'd'); return 'x'"), bytes(""), opts));
  assert.ok(reads > 0);
  assert.equal(e.code, "timeout");
  assert.equal(e.minted, true);
});
