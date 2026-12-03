// #314 (ADR 0026 sections 2, 5, 6 and 7): the child entry runs the real JSPI build of the pinned runner. A fake forwarder
// stands in for the executor and the front. Node 24 only (WebAssembly.Suspending); every case skips on Node 22 with the reason.
// Every looping verb carries maxTicks of at most 10,000, so a missing stop ends in cpu-budget and never spins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFrame, FRAME_RUN } from "../src/frame.ts";
import { enc } from "./helpers.ts";
import {
  createChild,
  fakeFwd,
  loadJspi,
  newSeen,
  type Outcome,
  observe,
  type Seen,
  skipNoJspi as skip,
} from "./workerd-child-helpers.ts";

const T = { skip, timeout: 120_000 } as const;
const MAX = 5000;
const frameOf = (src: string, input = "") => encodeFrame(FRAME_RUN, enc(src), enc(input));
const loop = "function invoke(i) { while (true) {} }";
const text = (o: Outcome) => {
  assert.ok(o.ok, `expected ok, got ${JSON.stringify(!o.ok && o.error)}`);
  return new TextDecoder().decode(o.value);
};
const errorOf = (o: Outcome) => {
  assert.ok(!o.ok, "expected an error outcome");
  return o.error;
};

// The guest must not read the clock after the poll that answered stop. Without this a stop that records the timeout but
// lets the guest spin on would still end as timeout, when the tick cap ends it.
const noReadAfterStop = (seen: Seen) =>
  assert.equal(
    seen.clockReads,
    seen.pollReads.at(-1),
    "the guest read the clock after the stopping poll",
  );

async function setup() {
  const { instantiate, modules } = await loadJspi();
  const seen = newSeen();
  const child = await createChild({ instantiate: observe(instantiate, seen), modules });
  return { child, seen };
}

test(
  "a stop answer ends the call as timeout and nothing the guest does afterwards reaches the front",
  T,
  async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen, { poll: () => ({ stop: true }) });
    // The finally block and the log would run if the guest resumed after the stop; a host abort cannot be caught.
    const src = `function invoke(i) {
    compose('before', ''); log('before');
    try { while (true) {} } finally { compose('after', ''); log('after'); }
  }`;
    const out = await child.run(frameOf(src), f.fwd, { kind: "js", maxTicks: MAX });
    const e = errorOf(out);
    assert.deepEqual([e.code, e.minted], ["timeout", true]);
    // The intercepts fired: the pre-loop import and log reached the front, and the first poll was asked.
    assert.deepEqual(f.polls, [1]);
    assert.ok(
      f.events.includes("call:compose.invoke"),
      "the pre-loop compose never reached fwd.call",
    );
    assert.ok(f.events.includes("log"), "the pre-loop log never reached fwd.log");
    const stopAt = f.events.indexOf("answered-stop");
    assert.ok(stopAt >= 0);
    // After the answer nothing may be dispatched or logged, and the child asks nothing more.
    assert.deepEqual(
      f.events.slice(stopAt + 1),
      [],
      "the child sent something after the stop answer",
    );
    assert.equal(f.calls.length, 1);
    assert.equal(f.logs.length, 1);
    noReadAfterStop(seen);
  },
);

test(
  "the first poll falls due at about 256 ticks and each later one after the k the front answered",
  T,
  async () => {
    const { child, seen } = await setup();
    const ks = [100, 50, 400, 16];
    const f = fakeFwd(seen, {
      poll: (seq) => (seq <= ks.length ? { stop: false, k: ks[seq - 1] } : { stop: true }),
    });
    const out = await child.run(frameOf(loop), f.fwd, { kind: "js", maxTicks: MAX });
    assert.equal(errorOf(out).code, "timeout");
    assert.deepEqual(f.polls, [1, 2, 3, 4, 5]);
    const reads = seen.pollReads;
    // K0 is 256 ticks. The child counts every tick site (a startup random read counts too), so the clock read at which the
    // first poll falls due is 256 minus the few other sites already seen, not exactly 256.
    assert.ok(
      reads[0] !== undefined && reads[0] >= 250 && reads[0] <= 256,
      `first poll at read ${reads[0]}`,
    );
    // From then on every tick is a clock read, so the gap is the answered k; one tick of slack for where the count starts.
    for (let i = 1; i < reads.length; i++) {
      const gap = (reads[i] as number) - (reads[i - 1] as number);
      const k = ks[i - 1] as number;
      assert.ok(
        gap >= k && gap <= k + 1,
        `poll ${i + 1} came ${gap} ticks after poll ${i}, expected ${k}`,
      );
    }
  },
);

test(
  "a poll that rejects ends the call as timeout, and the rejection's text does not reach the outcome",
  T,
  async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen, {
      poll: () => {
        throw new Error("rpc cancelled: SECRET-RPC-DETAIL");
      },
    });
    const out = await child.run(frameOf(loop), f.fwd, { kind: "js", maxTicks: MAX });
    const e = errorOf(out);
    assert.equal(e.code, "timeout");
    assert.doesNotMatch(JSON.stringify(e), /SECRET-RPC-DETAIL/);
    assert.deepEqual(f.polls, [1], "the child polled again after a rejected poll");
    noReadAfterStop(seen);
  },
);

// The front is untrusted at this edge (ADR 0026 section 12): an answer the child cannot read as "go on with k" stops the call.
for (const [name, answer] of [
  ["undefined", undefined],
  ["null", null],
  ["a string", "go"],
  ["no stop and no k", { stop: false }],
  ["k of 0", { stop: false, k: 0 }],
  ["a negative k", { stop: false, k: -5 }],
  ["a NaN k", { stop: false, k: Number.NaN }],
  ["a fractional k", { stop: false, k: 1.5 }],
  // A k alone is not go-on: only an explicit stop:false with a k is.
  ["a k with no stop", { k: 100 }],
  ["a k with a string stop of false", { stop: "false", k: 100 }],
] as const) {
  test(`a poll answer of ${name} fails closed as timeout`, T, async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen, { poll: () => answer });
    const out = await child.run(frameOf(loop), f.fwd, { kind: "js", maxTicks: MAX });
    assert.equal(errorOf(out).code, "timeout");
    assert.deepEqual(f.polls, [1], "the child kept polling after an answer it could not read");
    noReadAfterStop(seen);
  });
}

test("stop wins over a k in the same answer", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen, { poll: () => ({ stop: true, k: 100 }) });
  const out = await child.run(frameOf(loop), f.fwd, { kind: "js", maxTicks: MAX });
  assert.equal(errorOf(out).code, "timeout");
  assert.deepEqual(f.polls, [1]);
});

test("a verb that finishes within K0 ticks never polls", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen);
  const src =
    "function invoke(i) { var t = 0; for (var j = 0; j < 200000; j++) t += j; return 'done:' + i }";
  const out = await child.run(frameOf(src, "in"), f.fwd, { kind: "js", maxTicks: MAX });
  assert.equal(text(out), "done:in");
  // Precondition, so the case cannot pass because the verb was too short to matter: it did read the clock, under K0.
  assert.ok(seen.clockReads > 0 && seen.clockReads < 250, `clock reads: ${seen.clockReads}`);
  assert.deepEqual(f.polls, []);
});

test("maxTicks still ends a loop in cpu-budget when every poll answers go on", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen, { poll: () => ({ stop: false, k: 100 }) });
  const out = await child.run(frameOf(loop), f.fwd, { kind: "js", maxTicks: 1000 });
  const e = errorOf(out);
  assert.deepEqual([e.code, e.minted], ["cpu-budget", true]);
  // The poll was in the path: (1000 - 256) / 100 gives at least 7 polls.
  assert.ok(f.polls.length >= 5, `polls: ${f.polls.length}`);
});

test(
  "maxTicks is per call: a second call under a higher cap runs further than the first",
  T,
  async () => {
    const { child, seen } = await setup();
    const go = () => ({ stop: false, k: 1000 });
    const a = fakeFwd(seen, { poll: go });
    assert.equal(
      errorOf(await child.run(frameOf(loop), a.fwd, { kind: "js", maxTicks: 500 })).code,
      "cpu-budget",
    );
    const first = seen.clockReads;
    const b = fakeFwd(seen, { poll: go });
    assert.equal(
      errorOf(await child.run(frameOf(loop), b.fwd, { kind: "js", maxTicks: 2000 })).code,
      "cpu-budget",
    );
    const second = seen.clockReads - first;
    assert.ok(first >= 400 && first <= 600, `first call read the clock ${first} times`);
    assert.ok(second >= 1800 && second <= 2200, `second call read the clock ${second} times`);
  },
);

// restactd#1470: the interrupt must stay live while the guest builds a stack in Error.prepareStackTrace.
test("a stop that falls due inside Error.prepareStackTrace still ends the call", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen, { poll: () => ({ stop: true }) });
  const src = `function invoke(i) {
    Error.prepareStackTrace = function () { while (true) {} };
    try { return String(new Error('x').stack); } finally { compose('after', ''); log('after'); }
  }`;
  const out = await child.run(frameOf(src), f.fwd, { kind: "js", maxTicks: MAX });
  assert.equal(errorOf(out).code, "timeout");
  assert.deepEqual(f.polls, [1]);
  assert.deepEqual(f.events, ["poll:1", "answered-stop"], "the guest ran on after the stop");
  noReadAfterStop(seen);
});

test(
  "each call gets a fresh instance: module state from one call is not visible to the next",
  T,
  async () => {
    const { child, seen } = await setup();
    const src =
      "function invoke(i) { globalThis.leak = (globalThis.leak || 0) + 1; return String(globalThis.leak) }";
    const run = async () => text(await child.run(frameOf(src), fakeFwd(seen).fwd, { kind: "js" }));
    assert.equal(await run(), "1");
    assert.equal(await run(), "1");
    // Two calls at once must not share one either.
    assert.deepEqual(await Promise.all([run(), run()]), ["1", "1"]);
    assert.equal(seen.instances, 4, "the child reused an instance");
  },
);

test("an import forwarded through fwd.call returns its value to the guest", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen, {
    call: (iface, fn) => (iface === "compose" && fn === "invoke" ? enc("OUT") : "alice"),
  });
  const src = "function invoke(i) { return compose('child', 'in') + '|' + caller.subject() }";
  const out = await child.run(frameOf(src), f.fwd, { kind: "js" });
  assert.equal(text(out), "OUT|alice");
  assert.deepEqual(
    f.calls.map((c) => [c.iface, c.fn]),
    [
      ["compose", "invoke"],
      ["identity", "subject"],
    ],
  );
  const args = f.calls[0]?.args as unknown[];
  assert.ok(
    Array.isArray(args) && args[0] === "child",
    "compose.invoke arguments start with the verb name",
  );
  // The guest's trailing {remainingMs} is dropped: the child has no deadline, so the front computes it (ADR 0026 section 7).
  assert.equal(args.length, 2, "compose.invoke was forwarded more than the name and the input");
});

test(
  "a refuse reply made from a plain {code, message} reaches the guest as a catchable error",
  T,
  async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen, {
      call: () => {
        throw { code: "unsupported-feature", message: "no such verb" };
      },
    });
    const src =
      "function invoke(i) { try { compose('x', ''); return 'ran' } catch (e) { return 'caught:' + e.message } }";
    const out = await child.run(frameOf(src), f.fwd, { kind: "js" });
    assert.match(text(out), /^caught:.*unsupported-feature/);
  },
);

test(
  "a front handler that throws an Error ends as a host-error the guest cannot catch, and its text stays out",
  T,
  async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen, {
      call: () => {
        throw new Error("front exploded: SECRET-FRONT-DETAIL");
      },
    });
    const src =
      "function invoke(i) { try { compose('x', ''); return 'survived' } catch (e) { return 'caught' } }";
    const out = await child.run(frameOf(src), f.fwd, { kind: "js" });
    const e = errorOf(out);
    assert.deepEqual([e.code, e.minted], ["host-error", true]);
    assert.doesNotMatch(JSON.stringify(e), /SECRET-FRONT-DETAIL/);
  },
);

test("log lines go to fwd.log and the call's own output is the outcome", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen);
  const out = await child.run(frameOf("function invoke(i) { log('hello'); return 'v' }"), f.fwd, {
    kind: "js",
  });
  assert.equal(text(out), "v");
  assert.equal(f.logs.length, 1);
  assert.match(JSON.stringify(f.logs[0]), /hello/);
});

// W5b (ADR 0026 section 2, #359): the child sends the runner's line raw and the host escapes it once. A child
// that escaped it too would double every backslash and quote in a log row.
const logOf = (f: { logs: unknown[] }) =>
  f.logs.map((l) => l as { stream: string; level?: string; line: string; truncated: boolean });
const sample = `say "hi" \\ ${String.fromCharCode(0x7f, 0x9b)} ${String.fromCodePoint(0x202e)} end`;

test(
  "a log line reaches fwd.log raw: controls, quotes and backslashes arrive as the guest wrote them",
  T,
  async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen);
    const src = `function invoke(i) { log(${JSON.stringify(sample)}); return 'v' }`;
    const out = await child.run(frameOf(src), f.fwd, { kind: "js", maxTicks: MAX });
    assert.equal(text(out), "v");
    const [line, ...rest] = logOf(f);
    assert.deepEqual(rest, [], "one log call, one line");
    assert.ok(line, "the intercept did not fire: no line reached fwd.log");
    // Not wrapped in quotes and not \u-escaped: the host's escapeAndCut does that, once.
    assert.equal(line.line, sample);
    assert.equal(line.truncated, false);
  },
);

test(
  "a long log line is cut just past 4 KiB, the cut character included, and marked truncated",
  T,
  async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen);
    // 4095 one-byte characters then a two-byte one: the byte count passes 4096 at the two-byte character, which stays.
    const src =
      "function invoke(i) { log('x'.repeat(4095) + String.fromCharCode(0xe9) + 'tail'); log('y'.repeat(9000)); return 'v' }";
    const out = await child.run(frameOf(src), f.fwd, { kind: "js", maxTicks: MAX });
    assert.equal(text(out), "v");
    const [a, b] = logOf(f);
    assert.ok(a && b, "the intercept did not fire: fewer than two lines reached fwd.log");
    assert.equal(a.line, "x".repeat(4095) + String.fromCharCode(0xe9));
    assert.equal(a.truncated, true);
    assert.equal(b.line, "y".repeat(4097));
    assert.equal(b.truncated, true);
  },
);

test("opts.log false sends no line, and the same verb with log unset sends it", T, async () => {
  const { child, seen } = await setup();
  const src = "function invoke(i) { log('one'); log('two'); return 'v' }";
  const on = fakeFwd(seen);
  assert.equal(text(await child.run(frameOf(src), on.fwd, { kind: "js", maxTicks: MAX })), "v");
  assert.equal(on.logs.length, 2, "control: the verb logs when the front wants lines");
  const off = fakeFwd(seen);
  const out = await child.run(frameOf(src), off.fwd, { kind: "js", maxTicks: MAX, log: false });
  assert.equal(text(out), "v");
  assert.deepEqual(off.logs, [], "a line reached fwd.log although the front asked for none");
});

// The front's reply to a bridge call (ADR 0026 section 2, #359). Only these four are in-band; a value the child cannot read
// as one is a host failure, so a front or executor that sends the old bare result cannot slip a value to the guest.
const caught =
  "function invoke(i) { try { compose('x', ''); return 'ran' } catch (e) { return 'caught:' + e.message } }";

test("an ok reply hands its v to the guest", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen, { reply: () => ({ k: "ok", v: enc("OUT") }) });
  const out = await child.run(
    frameOf("function invoke(i) { return compose('x', '') + '|' + i }", "in"),
    f.fwd,
    { kind: "js", maxTicks: MAX },
  );
  assert.equal(text(out), "OUT|in");
});

test(
  "a refuse reply is catchable with the exact refusal text, and uncaught ends the call with its code",
  T,
  async () => {
    const { child, seen } = await setup();
    const f = fakeFwd(seen, {
      reply: () => ({ k: "refuse", code: "forbidden", message: "not you" }),
    });
    const out = await child.run(frameOf(caught), f.fwd, { kind: "js", maxTicks: MAX });
    assert.equal(text(out), "caught:\x01restact-host-error\x01forbidden\x01not you");
    const g = fakeFwd(seen, {
      reply: () => ({ k: "refuse", code: "forbidden", message: "not you" }),
    });
    const e = errorOf(
      await child.run(frameOf("function invoke(i) { compose('x', ''); return 'ran' }"), g.fwd, {
        kind: "js",
        maxTicks: MAX,
      }),
    );
    assert.deepEqual([e.code, e.message], ["forbidden", "not you"]);
  },
);

test("an unsupported reply is catchable as unsupported-feature naming the import", T, async () => {
  const { child, seen } = await setup();
  const f = fakeFwd(seen, { reply: () => ({ k: "unsupported" }) });
  const out = await child.run(frameOf(caught), f.fwd, { kind: "js", maxTicks: MAX });
  assert.equal(
    text(out),
    "caught:\x01restact-host-error\x01unsupported-feature\x01compose.invoke is not supplied",
  );
});

// What is not catchable: the guest's catch must not run, no text of the reply reaches the outcome, and the verb does not go on.
// Each reply runs through compose (as before) and through caller.subject, so a decoder that only works for compose, or one
// that lets a bad reply through as ok on another import, fails here (mutant: wire.ts decodeReply accepting any k as ok).
const uncatchable: [string, () => unknown][] = [
  ["a host reply", () => ({ k: "host", message: "SECRET-HOST-DETAIL" })],
  ["a rejection", () => Promise.reject(new Error("SECRET-HOST-DETAIL"))],
  ["the old bare result", () => enc("SECRET-HOST-DETAIL")],
  ["a string", () => "SECRET-HOST-DETAIL"],
  ["undefined", () => undefined],
  ["null", () => null],
  ["an unknown k", () => ({ k: "bogus", v: "SECRET-HOST-DETAIL" })],
  [
    "a refuse with a non-string code",
    () => ({ k: "refuse", code: 5, message: "SECRET-HOST-DETAIL" }),
  ],
  ["a refuse with no message", () => ({ k: "refuse", code: "forbidden" })],
  ["an array", () => ["ok", "SECRET-HOST-DETAIL"]],
  // A rejection with a plain object must not pass as a refusal the guest can catch; the guard drops its text.
  [
    "a rejection with a plain {code, message}",
    () => Promise.reject({ code: "forbidden", message: "SECRET-HOST-DETAIL" }),
  ],
];
const guestCalls: [string, string][] = [
  ["compose", "compose('x', '')"],
  ["identity.subject", "caller.subject()"],
];
for (const [name, reply] of uncatchable)
  for (const [via, call] of guestCalls)
    test(
      `${name} on ${via} is a host-error the guest cannot catch, with no text of it`,
      T,
      async () => {
        const { child, seen } = await setup();
        const f = fakeFwd(seen, {
          reply: async () => {
            const r = reply();
            return r instanceof Promise ? await r : r;
          },
        });
        const src = `function invoke(i) { try { ${call}; log('after'); return 'survived' } catch (e) { log('caught'); return 'caught' } }`;
        const out = await child.run(frameOf(src), f.fwd, { kind: "js", maxTicks: MAX });
        const e = errorOf(out);
        assert.deepEqual([e.code, e.minted], ["host-error", true]);
        assert.doesNotMatch(JSON.stringify(e), /SECRET-HOST-DETAIL/);
        assert.equal(
          f.calls.length,
          1,
          `the intercept did not fire: ${via} never reached fwd.call`,
        );
        assert.deepEqual(f.logs, [], "the guest ran on after a reply it could not read");
      },
    );
