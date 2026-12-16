// Long native builtins are stopped in process by the runner's interrupt (restactd ADR-0182: the builtins poll it), by the
// tick cap (maxTicks) and by the deadline, which the runner's clock read turns into a trap. The list below is what
// restactd's examples/js-runner/quickjs/POLL-INVENTORY.md calls polled. The one that is not tick-bounded is kept as
// its own case; ADR 0003 (Limits) records what was observed. Measured on Node 22.23.4, nightly-20261215.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { createRunner } from "../src/index.ts";
import { deadlineFor, ensureGen } from "./helpers.ts";
import { bytes, fail, verb } from "./invoke-helpers.ts";

const source = () => {
  const gen = ensureGen();
  return { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
};
const LOW = 2000; // ticks; 0.8 to 4.7 s for every case below on the reference box, nightly-20261215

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

// The cap's wall time follows the CPU share, so each deadline is scaled to it and only the cap can end the call. A call
// blocks the event loop, so a cap that never fires is found by the probe in one deadline, not ten.
describe("the tick cap", () => {
  before(async () => {
    const r = createRunner({ wasm: source(), maxTicks: 1 });
    await r.invoke(verb("return ''"), bytes(""), { deadlineMs: deadlineFor(30_000) }); // warm
    const e = fail(
      await r.invoke(verb("while (true) {}"), bytes(""), { deadlineMs: deadlineFor(30_000) }),
    );
    assert.equal(e.code, "cpu-budget", "maxTicks reaches the guest");
  });
  for (const [name, body] of [...tickBounded, ...singleCall]) {
    test(`in process, ${name} is ended by the tick cap: cpu-budget, minted`, async () => {
      const r = createRunner({ wasm: source(), maxTicks: LOW });
      await r.invoke(verb("return ''"), bytes(""), { deadlineMs: deadlineFor(30_000) }); // warm
      const e = fail(await r.invoke(verb(body), bytes(""), { deadlineMs: deadlineFor(60_000) }));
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
