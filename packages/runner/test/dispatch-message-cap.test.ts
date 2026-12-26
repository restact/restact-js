// ADR 0023 section 3: an executor is hostile, so an error message the host passes on from it, other than one the host
// handed over, is cut to the log-line cap. The cut is a prefix on a code point boundary and is not an escape.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDispatch } from "../src/dispatch.ts";
import { RUNNER_CODES } from "../src/runner.ts";
import { WASM_CODES } from "../src/wasm.ts";
import { bridgeMsg } from "./dispatch-helpers.ts";
import { bytes, fail, forge, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const CAP = 4096;
const enc = new TextEncoder();
const size = (s: string) => enc.encode(s).length;
const cp = (n: number) => String.fromCodePoint(n);

type Err = { code: string; message: string; minted: boolean };

// One call through a fresh dispatch. `handed` makes the host refuse the executor's import with that pair first.
function run(
  code: string,
  message: string,
  minted: boolean,
  handed?: { code: string; message: string },
): Err {
  const d = createDispatch();
  d.begin("bytes");
  assert.equal(d.accept({ t: "ready" }, false).k, "ignore");
  if (handed) {
    const v = d.accept(bridgeMsg(1, "object", "get", ["k"]), true);
    assert.equal(v.k, "bridge", "the executor's request was not taken: the pair was never handed");
    d.replied({ k: "refuse", ...handed }, "object", "get");
  }
  const outcome = { ok: false, error: { code, message, minted } };
  const v = d.accept({ t: "done", outcome, stray: false }, true);
  assert.equal(v.k, "done", JSON.stringify(v).slice(0, 200));
  const o = (v as unknown as { outcome: { ok: boolean; error: Err } }).outcome;
  assert.equal(o.ok, false);
  return o.error;
}

function assertCut(got: string, original: string) {
  assert.ok(original.startsWith(got), "the kept text is not a prefix of the original");
  assert.equal(new TextDecoder().decode(enc.encode(got)), got, "the cut split a surrogate pair");
  const n = size(got);
  assert.ok(n <= CAP, "the message is " + n + " bytes, over the " + CAP + " cap");
  assert.ok(n > CAP - 4, "the cut dropped more than one code point: " + n + " bytes kept");
}

// "trap" is left out: its detail takes the escape-and-cut path, covered by its own test below.
const heldRunner = "cpu-budget";
const heldWasm = "internal";
assert.ok((RUNNER_CODES as ReadonlySet<string>).has(heldRunner));
assert.ok((WASM_CODES as ReadonlySet<string>).has(heldWasm));

const cases: [string, string, boolean][] = [
  ["a verb's own code", "my-error", false],
  ["a held runner code", heldRunner, true],
  ["a held wasm code", heldWasm, true],
];
for (const [what, c, minted] of cases) {
  test("message cap: " + what + " (" + c + ") with a 100 KiB message is cut to the cap", () => {
    const message = "m".repeat(100 * 1024);
    const e = run(c, message, minted);
    assertCut(e.message, message);
    assert.equal(e.code, c);
    assert.equal(e.minted, minted, "the cut changed the minted bit");
  });
  test(
    "message cap: " + what + " (" + c + ") at exactly 4096 bytes is unchanged, at 4097 is cut",
    () => {
      const exact = "a".repeat(CAP);
      assert.equal(run(c, exact, minted).message, exact);
      const over = "a".repeat(CAP + 1);
      assertCut(run(c, over, minted).message, over);
    },
  );
}

test("message cap: a message under the cap passes byte for byte, quotes and newlines included", () => {
  const message = 'line "one"\nline\ttwo \\ ' + cp(0x1f600) + cp(0xe9);
  const e = run("my-error", message, false);
  assert.equal(e.message, message);
  assert.equal(e.minted, false);
});

test("message cap: the cut is not an escape, so a cut message keeps its raw characters", () => {
  const message = '"\n'.repeat(5000);
  const e = run("my-error", message, false);
  assertCut(e.message, message);
  assert.ok(e.message.includes("\n") && e.message.includes('"'));
});

// Straddle the boundary with 2-, 3- and 4-byte characters at every offset the character can start at.
for (const [name, ch] of [
  ["two-byte", cp(0xe9)],
  ["three-byte", cp(0x20ac)],
  ["astral", cp(0x1f600)],
] as const) {
  test(
    "message cap: " + name + " characters straddling byte 4096 are cut on a code point boundary",
    () => {
      for (let pad = 0; pad < 4; pad++) {
        const message = "a".repeat(CAP - 4 + pad) + ch.repeat(8);
        assertCut(run("my-error", message, false).message, message);
      }
      const all = ch.repeat(5000);
      assertCut(run("my-error", all, false).message, all);
    },
  );
}

test("message cap: a message of several MiB is cut, and without quadratic work", () => {
  const message = (cp(0x1f600) + "x").repeat(2 * 1024 * 1024);
  const t0 = performance.now();
  const e = run("my-error", message, false);
  const ms = performance.now() - t0;
  assertCut(e.message, message);
  assert.ok(ms < 1000, "the cut took " + ms + " ms");
});

test("message cap: a handed refusal pair passes unchanged at any length and stays minted", () => {
  const pair = { code: "quota-exceeded", message: "q".repeat(1024 * 1024) };
  const e = run(pair.code, pair.message, true, pair);
  assert.equal(e.message, pair.message);
  assert.equal(e.minted, true);
});

test("message cap: a made-up message for a handed code is cut and unminted", () => {
  const pair = { code: "quota-exceeded", message: "too many" };
  const message = "q".repeat(100 * 1024);
  const e = run(pair.code, message, true, pair);
  assertCut(e.message, message);
  assert.equal(e.minted, false);
});

test("message cap: a handed message with a tail is cut and unminted; the handed message alone stays minted", () => {
  // `given` is decided on the whole message, so a tail after a handed text never borrows its minted bit.
  const pair = { code: "quota-exceeded", message: "q".repeat(CAP) };
  const tailed = run(pair.code, pair.message + "tail", true, pair);
  assert.equal(tailed.message, pair.message);
  assert.equal(tailed.minted, false);
  const exact = run(pair.code, pair.message, true, pair);
  assert.equal(exact.message, pair.message);
  assert.equal(exact.minted, true);
});

test("message cap: a long trap detail is still escaped and at most 4 KiB", () => {
  const message = "x\n\x1b[31m".repeat(20_000);
  const e = run("trap", message, true);
  assert.ok(size(e.message) <= CAP, "the trap detail is " + size(e.message) + " bytes");
  assert.equal(e.minted, true);
  assert.ok(
    ![...e.message].some((c) => (c.codePointAt(0) as number) < 0x20 || c === "\x7f"),
    "a raw control character reached the outcome",
  );
});

test("message cap: an ok outcome is untouched", () => {
  const d = createDispatch();
  d.begin("bytes");
  d.accept({ t: "ready" }, false);
  const value = new Uint8Array(100_000).fill(7);
  const v = d.accept({ t: "done", outcome: { ok: true, value }, stray: false }, true);
  assert.equal(v.k, "done");
  assert.deepEqual((v as unknown as { outcome: { value: Uint8Array } }).outcome.value, value);
});

test("message cap: through a real pool, a 64 KiB unminted message reaches the caller cut", async () => {
  const p = await makePool({ size: 1, maxWorkers: 1 });
  try {
    const message = "z".repeat(64 * 1024);
    const e = fail(
      await p.invoke(verb(forge("my-error", message)), bytes(""), { deadlineMs: 30_000 }),
    );
    assert.equal(e.code, "my-error");
    assert.equal(e.minted, false);
    assert.ok(
      size(e.message) <= CAP,
      "the message reached the caller at " + size(e.message) + " bytes",
    );
    assert.ok(message.startsWith(e.message));
  } finally {
    await p.close();
  }
});

test("X4b3.48 begin's maxHanded bounds the pairs a job keeps, and without it none is dropped", async () => {
  const ns: Record<string, unknown> = await import("../src/dispatch.ts");
  const d = createDispatch();
  // Cast, since begin gains its second argument with the budget.
  const begin = d.begin as (expect: "bytes", maxHanded?: number) => void;
  d.accept({ t: "ready" }, false);
  let id = 0;
  const minted = (maxHanded: number | undefined, messages: string[], claim: string) => {
    begin("bytes", maxHanded);
    for (const message of messages) {
      assert.equal(d.accept(bridgeMsg(++id, "object", "get", ["k"]), true).k, "bridge");
      d.replied({ k: "refuse", code: "c", message }, "object", "get");
    }
    const outcome = { ok: false, error: { code: "c", message: claim, minted: true } };
    const v = d.accept({ t: "done", outcome, stray: false }, true);
    assert.ok(v.k === "done" && !v.outcome.ok);
    return v.outcome.error.minted;
  };
  // 2 * (1 + 339) + 320 = 1,000.
  const full = "a".repeat(339);
  assert.equal(minted(1_000, [full], full), true, "a pair that fits exactly");
  assert.equal(minted(1_000, [full, "b"], "b"), false, "a pair past the budget was recorded");
  assert.equal(minted(1_000, ["b"], "b"), true, "begin did not start the count again");
  assert.equal(minted(undefined, [full, "b"], "b"), true, "a limit with none given");
  assert.equal(ns.MAX_HANDED_BYTES, 4_194_304);
});
