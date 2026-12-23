// Long native builtins are stopped in process by the runner's interrupt (restactd ADR-0182: the builtins poll it), by the
// tick cap (maxTicks) and by the deadline, which the runner's clock read turns into a trap. The list below is what
// restactd's examples/js-runner/quickjs/POLL-INVENTORY.md calls polled. The one that is not tick-bounded is kept as
// its own case; ADR 0003 (Limits) records what was observed. Measured on Node 22.23.4, nightly-20261215.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, mock, test } from "node:test";
import { createRunner } from "../src/index.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, fail, verb } from "./invoke-helpers.ts";

const source = () => {
  const gen = ensureGen();
  return { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
};
const LOW = 2000; // ticks; 0.8 to 4.7 s for every case below on the reference box, nightly-20261215
const READS = 60_000; // far past the 4,008 reads that LOW ticks make
// CPU time after which the next clock read ends the deadline, for a builtin the cap does not charge: it reads the clock
// too slowly to reach READS. The slowest case spends about 5 s, and 15 s when memory is contended.
const HANG_US = 180e6;

const ARR = "var a = []; for (var i = 0; i < 100000; i++) a.push((i * 7919) % 100003);";
const OBJ = "var o = []; for (var i = 0; i < 50000; i++) o.push({ k: i, s: 'abc' + i });";
// Each body loops a builtin so the call never returns by itself.
const tickBounded: [string, string][] = [
  ["Array.prototype.sort", `${ARR} for (;;) a.slice().sort();`],
  [
    "Array.prototype.sort with a comparator",
    `${ARR} for (;;) a.slice().sort(function (x, y) { return x - y; });`,
  ],
  ["JSON.stringify of a large value", `${OBJ} for (;;) JSON.stringify(o);`],
  ["JSON.parse of a large text", `${OBJ} var t = JSON.stringify(o); for (;;) JSON.parse(t);`],
  ["String.prototype.repeat", "for (;;) 'ab'.repeat(8 << 20);"],
  [
    "String.prototype.replace and replaceAll on a large string",
    "var s = 'a'.repeat(4 << 20); for (;;) { s.replace('a', 'b'); s.replaceAll('a', 'bb'); }",
  ],
  ["a backtracking RegExp", "for (;;) /(a+)+$/.test('a'.repeat(28) + 'b');"],
  [
    "string concatenation in a loop",
    "var s = 'a'.repeat(1 << 20); for (;;) { s = s + 'y'; if (s.length > (8 << 20)) s = 'a'.repeat(1 << 20); }",
  ],
];
// One call each, sized to run many seconds if nothing polled; they end by the tick cap or the deadline, never by themselves.
const singleCall: [string, string][] = [
  ["one backtracking RegExp test", "return String(/(a+)+$/.test('a'.repeat(34) + 'b'));"],
  [
    "one default-comparator sort",
    "var p = 'a'.repeat(1 << 20), k = []; for (var j = 0; j < 8; j++) k.push(p + j); var a = []; for (var i = 0; i < 200000; i++) a.push(k[i % 8]); a.sort(); return String(a.length);",
  ],
];
// Not charged by the tick cap here (restactd follow-up #1675: the tail of a TypedArray sort); the deadline still ends it.
const deadlineOnly: [string, string][] = [
  [
    "TypedArray.prototype.sort",
    "var a = new Float64Array(200000); for (var i = 0; i < a.length; i++) a[i] = (i * 7919) % 100003; for (;;) a.slice().sort();",
  ],
];

// The cap is a count of ticks, so each deadline here counts clock reads (the runner makes about two a tick), not time:
// load cannot end a call before the cap does. A cap that never fires is found by the probe in one deadline, not ten.
describe("the tick cap", () => {
  // Warms the runner, then runs the body, each under its own deadline of clock reads.
  const capped = async (maxTicks: number, body: string) => {
    let now = performance.now();
    const cpu = process.cpuUsage();
    const clock = mock.method(performance, "now", () => {
      if (process.cpuUsage(cpu).user > HANG_US) now += READS;
      return ++now;
    });
    try {
      const r = createRunner({ wasm: source(), maxTicks });
      await r.invoke(verb("return ''"), bytes(""), { deadlineMs: READS });
      return fail(await r.invoke(verb(body), bytes(""), { deadlineMs: READS }));
    } finally {
      clock.mock.restore();
    }
  };
  before(async () => {
    const e = await capped(1, "while (true) {}");
    assert.equal(e.code, "cpu-budget", "maxTicks reaches the guest");
  });
  for (const [name, body] of [...tickBounded, ...singleCall]) {
    test(`in process, ${name} is ended by the tick cap: cpu-budget, minted`, async () => {
      const e = await capped(LOW, body);
      assert.deepEqual([e.code, e.minted], ["cpu-budget", true]);
    });
  }
});

for (const [name, body] of [...tickBounded, ...singleCall, ...deadlineOnly]) {
  test(`in process, ${name} is ended by the deadline: timeout near it`, async () => {
    const r = createRunner({ wasm: source() });
    await r.invoke(verb("return ''"), bytes(""), { deadlineMs: 30_000 }); // warm
    const t0 = performance.now();
    const e = fail(await r.invoke(verb(body), bytes(""), { deadlineMs: 400 }));
    assert.deepEqual([e.code, e.minted], ["timeout", true]);
    assert.ok(performance.now() - t0 < 5000, "ended near the deadline");
  });
}
