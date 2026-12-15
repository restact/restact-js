// WASI stubs (`src/stubs.ts`): `createWasiStubs({onLog?})` returns the import object handed to jco's
// instantiate, keyed by `wasi:...` interface names (a version suffix is ignored here). One call per
// instance, so the 64-line log budget is per instance. Function names are jco's camelCase lowering.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWasiStubs, FORMAT_CHAR_RANGES, type LogEntry } from "../src/stubs.ts";
import { enc, iface } from "./helpers.ts";

function stubs() {
  const logs: LogEntry[] = [];
  return { s: createWasiStubs({ onLog: (e) => logs.push(e) }), logs };
}
const stderr = (s: ReturnType<typeof createWasiStubs>) => iface(s, "wasi:cli/stderr").getStderr();
// end() is the driver's "invocation finished" signal; cast so a missing method is a failed assertion, not a type error.
const end = (s: ReturnType<typeof createWasiStubs>) => (s as unknown as { end?(): void }).end?.();

test("the guest sees an empty environment and no preopens", () => {
  const { s } = stubs();
  assert.deepEqual(iface(s, "wasi:cli/environment").getEnvironment(), []);
  assert.deepEqual(iface(s, "wasi:filesystem/preopens").getDirectories(), []);
});

test("stdout is dropped", () => {
  const { s, logs } = stubs();
  const out = iface(s, "wasi:cli/stdout").getStdout();
  out.blockingWriteAndFlush(enc("secret\n"));
  assert.equal(logs.length, 0);
});

// #168: a sink that throws on a line must not get that line's start again when end() flushes.
test("a throwing sink is never handed an emitted line's prefix again at end()", () => {
  const seen: string[] = [];
  const s = createWasiStubs({
    onLog: (e) => {
      seen.push(e.line);
      if (seen.length === 1) throw new Error("sink bug");
    },
  });
  stderr(s).write(enc("xy"));
  assert.throws(() => stderr(s).write(enc("abc\n")));
  end(s);
  assert.deepEqual(seen, ['"xyabc"'], `the prefix reached the sink again: ${seen}`);
});

test("a throwing sink on an over-long line: the rest of that line is still discarded", () => {
  const seen: string[] = [];
  const s = createWasiStubs({
    onLog: (e) => {
      seen.push(e.line);
      if (seen.length === 1) throw new Error("sink bug");
    },
  });
  assert.throws(() => stderr(s).write(enc("a".repeat(5000))));
  stderr(s).write(enc("tail"));
  end(s);
  assert.equal(seen.length, 1, `more reached the sink: ${seen.length}`);
});

test("stderr reaches onLog marked as stderr, one entry per line, JSON-escaped", () => {
  const { s, logs } = stubs();
  stderr(s).blockingWriteAndFlush(enc('a"b\nsecond\n'));
  assert.deepEqual(logs, [
    { stream: "stderr", line: '"a\\"b"', truncated: false },
    { stream: "stderr", line: '"second"', truncated: false },
  ]);
});

test("the methods the glue calls all work: checkWrite, write, blockingFlush, subscribe, block", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  assert.ok(e.checkWrite() > 0n);
  e.write(enc("x\n"));
  e.flush();
  e.blockingFlush();
  e.subscribe().block();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.stream, "stderr");
});

test("a flush does not end a line: Rust eprintln's several writes make one entry", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  for (const part of ["value=", "42", "\n"]) e.blockingWriteAndFlush(enc(part));
  assert.deepEqual(logs, [{ stream: "stderr", line: '"value=42"', truncated: false }]);
});

test("end() emits a trailing partial line once; flush alone never does", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  e.write(enc("tail"));
  e.blockingFlush();
  e.flush();
  assert.equal(logs.length, 0);
  end(s);
  assert.deepEqual(logs, [{ stream: "stderr", line: '"tail"', truncated: false }]);
  end(s);
  assert.equal(logs.length, 1, "a second end() must emit nothing");
});

test("end() applies the truncation rule to the partial line", () => {
  const { s, logs } = stubs();
  // 2500 raw bytes pass the raw-length guard but escape to 5000, so the cut happens at end().
  stderr(s).write(enc('"'.repeat(2500)));
  end(s);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.truncated, true);
  assert.ok(enc(logs[0]?.line as string).length <= 4096);
});

test("end() with nothing pending emits nothing", () => {
  const { s, logs } = stubs();
  stderr(s).write(enc("whole\n"));
  end(s);
  assert.equal(logs.length, 1);
});

test("a line is cut to at most 4096 UTF-8 bytes at a code-point boundary, never inside an escape", () => {
  const dec = new TextDecoder("utf-8", { fatal: true });
  for (const unit of ["x", "\u{1F600}", '"']) {
    const { s, logs } = stubs();
    const original = unit.repeat(5000);
    stderr(s).blockingWriteAndFlush(enc(`${original}\n`));
    const entry = logs[0];
    assert.ok(entry);
    const { line, truncated } = entry;
    assert.equal(truncated, true, unit);
    const bytes = enc(line);
    assert.ok(bytes.length <= 4096, `${unit}: ${bytes.length} bytes`);
    // Nearly all of the cap is used: a cut far below it would lose log content for nothing.
    assert.ok(bytes.length > 4096 - 12, `${unit}: only ${bytes.length} bytes`);
    dec.decode(bytes); // throws on a split code point
    // TextEncoder swaps a lone surrogate for U+FFFD, so the decode above cannot catch one; this does.
    // Cast: the repo lib predates ES2024 typings, the Node runtime has it.
    assert.ok((JSON.parse(line) as string & { isWellFormed(): boolean }).isWellFormed(), unit);
    // A cut inside an escape would not parse; the parsed text must be a prefix of the original.
    assert.ok(original.startsWith(JSON.parse(line) as string), unit);
  }
});

test("stderr shares a 64-line budget per instance", () => {
  const { s, logs } = stubs();
  stderr(s).blockingWriteAndFlush(enc("l\n".repeat(100)));
  assert.equal(logs.length, 64);
});

// Storage is bounded, shown by time rather than by peeking at private state: an implementation that
// keeps and re-scans everything written is quadratic in the bytes written, so 1000 x 64 KiB takes
// several seconds, while a bounded one takes milliseconds. The bound is generous to survive slow CI.
const BOUND_MS = 2000;
const WRITES = 1000; // 64 MiB written; quadratic code measured at 0.3 s for 200 writes, 30 s for 2000
const chunk = enc("x".repeat(64 * 1024));

test("after the 64-line budget further writes are not stored", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  e.write(enc("l\n".repeat(64)));
  const t = performance.now();
  for (let i = 0; i < WRITES; i++) e.write(chunk);
  e.blockingFlush();
  assert.ok(performance.now() - t < BOUND_MS, `took ${performance.now() - t} ms`);
  assert.equal(logs.length, 64);
});

test("a newline-free stream is emitted once, truncated, and the rest is discarded until the next newline", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  const t = performance.now();
  for (let i = 0; i < WRITES; i++) e.write(chunk);
  assert.ok(performance.now() - t < BOUND_MS, `took ${performance.now() - t} ms`);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.truncated, true);
  const first = logs[0]?.line as string;
  assert.equal(typeof JSON.parse(first), "string");
  assert.ok(enc(first).length <= 4096, `${enc(first).length} bytes`);
  e.write(enc("\nnext\n"));
  assert.deepEqual(logs.map((l) => l.line).slice(1), ['"next"']);
});

test("a flush does not end the discard of an over-long line", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  e.write(enc("y".repeat(5000))); // emitted truncated, rest discarded up to a newline
  e.blockingFlush();
  e.write(enc("abc\n"));
  assert.equal(logs.length, 1, "abc is still the tail of the over-long line");
});

test("end() ends the discard of an over-long line", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  e.write(enc("y".repeat(5000)));
  end(s);
  e.write(enc("abc\n"));
  assert.deepEqual(
    logs.map((l) => l.line),
    [logs[0]?.line, '"abc"'],
  );
});

test("the over-long guard counts UTF-8 bytes: 4000 CJK characters (12 KB) are cut", () => {
  const { s, logs } = stubs();
  stderr(s).write(enc("\u4e2d".repeat(4000)));
  assert.equal(logs.length, 1, "emitted once, before any newline");
  assert.equal(logs[0]?.truncated, true);
  assert.ok(enc(logs[0]?.line as string).length <= 4096);
});

test("end() decodes a line cut inside a multibyte sequence instead of dropping it", () => {
  const { s, logs } = stubs();
  stderr(s).write(Uint8Array.from([0x61, 0x62, 0xe2, 0x82])); // "ab" + first 2 bytes of U+20AC
  end(s);
  assert.equal(logs.length, 1);
  const text = JSON.parse(logs[0]?.line as string) as string;
  assert.ok(text.startsWith("ab") && text.includes("\ufffd"), text);
});

test("insecure-seed differs between instances (a constant seed lets a verb flood QuickJS's object-key hashes)", () => {
  const a = iface(stubs().s, "wasi:random/insecure-seed").insecureSeed();
  const b = iface(stubs().s, "wasi:random/insecure-seed").insecureSeed();
  assert.equal(typeof a[0], "bigint");
  assert.notDeepEqual(a, b);
});

test("clocks work", () => {
  const { s } = stubs();
  const m = iface(s, "wasi:clocks/monotonic-clock");
  const t1 = m.now() as bigint;
  const t2 = m.now() as bigint;
  assert.ok(t2 >= t1);
  m.subscribeDuration(1_000n).block();
  const w = iface(s, "wasi:clocks/wall-clock").now() as { seconds: bigint; nanoseconds: number };
  assert.ok(Math.abs(Number(w.seconds) * 1000 - Date.now()) < 5000);
});

test("DEL, C1 controls and U+2028/U+2029 are \\u-escaped; the line stays ASCII below U+00A0", () => {
  const { s, logs } = stubs();
  const raw = "~a\u007f\u0080\u009b[31m\u009f\u2028\u2029\u00a0\u00e9";
  stderr(s).blockingWriteAndFlush(enc(`${raw}\n`));
  assert.equal(logs[0]?.line, '"~a\\u007f\\u0080\\u009b[31m\\u009f\\u2028\\u2029\u00a0\u00e9"');
  assert.equal(JSON.parse(logs[0]?.line ?? ""), raw);
});

test("Unicode format characters are \\u-escaped; an astral one as its surrogate pair", () => {
  const { s, logs } = stubs();
  const raw = "a\u00ad\u200b\u202e\u2066\ufeffb\u{e0001}\u{110bd}c";
  stderr(s).blockingWriteAndFlush(enc(`${raw}\n`));
  assert.equal(
    logs[0]?.line,
    '"a\\u00ad\\u200b\\u202e\\u2066\\ufeffb\\udb40\\udc01\\ud804\\udcbdc"',
  );
  assert.equal(JSON.parse(logs[0]?.line ?? ""), raw);
});

test("a visible neighbour of a format range is left alone", () => {
  const { s, logs } = stubs();
  stderr(s).blockingWriteAndFlush(
    enc("\u00ac\u00ae\u200a\u2010\u2065\u2070\ufefe\u{e0000}\u{e0080}\n"),
  );
  assert.equal(logs[0]?.line, '"\u00ac\u00ae\u200a\u2010\u2065\u2070\ufefe\u{e0000}\u{e0080}"');
});

test("the pinned format-character table holds 170 code points in 21 ranges", () => {
  assert.equal(FORMAT_CHAR_RANGES.length, 21);
  assert.equal(
    FORMAT_CHAR_RANGES.reduce((n, [lo, hi]) => n + hi - lo + 1, 0),
    170,
  );
});

test("the 4096-byte cut lands before an escaped format character, never inside it", () => {
  const { s, logs } = stubs();
  // 4093 'a' plus the quotes is 4095 bytes, so the six-byte escape of U+202E no longer fits.
  stderr(s).blockingWriteAndFlush(enc(`${"a".repeat(4093)}\u202e\u{e0001}\n`));
  const e = logs[0];
  assert.equal(e?.truncated, true);
  assert.equal(e?.line, `"${"a".repeat(4093)}"`);
  JSON.parse(e?.line ?? "");
  // 4082 'a' plus the quotes and a twelve-byte pair escape is exactly 4096, so the pair stays and 'x' is cut.
  const l2 = stubs();
  stderr(l2.s).blockingWriteAndFlush(enc(`${"a".repeat(4082)}\u{e0001}x\n`));
  assert.equal(l2.logs[0]?.line, `"${"a".repeat(4082)}\\udb40\\udc01"`);
  assert.equal(l2.logs[0]?.truncated, true);
  JSON.parse(l2.logs[0]?.line ?? "");
});

// H14 (ADR 0015 section 2): the compiler build's stderr is captured, first 4 KiB, and a write never fails.
type Capturing = ReturnType<typeof createWasiStubs> & { captured?(): Uint8Array };
const capturing = () => createWasiStubs({ capture: true } as never) as Capturing;

test("capture keeps the first 4 KiB of stderr and a write past it does not throw", () => {
  const s = capturing();
  assert.equal(typeof s.captured, "function", "createWasiStubs({capture}) must return captured()");
  const err = stderr(s);
  err.blockingWriteAndFlush(enc("a".repeat(3000)));
  err.write(enc("b".repeat(3000)));
  err.blockingWriteAndFlush(enc("c".repeat(70_000)));
  assert.equal(new TextDecoder().decode(s.captured?.()), "a".repeat(3000) + "b".repeat(1096));
});

test("capture takes stderr only, and works with no onLog", () => {
  const s = capturing();
  iface(s, "wasi:cli/stdout").getStdout().blockingWriteAndFlush(enc("out"));
  assert.equal(s.captured?.().length, 0);
  stderr(s).blockingWriteAndFlush(enc("err"));
  assert.equal(new TextDecoder().decode(s.captured?.()), "err");
});

// wasi:random is the verb's only entropy; the runtime build caps a call at 64 KiB and the host stub does too.
for (const [name, fn] of [
  ["wasi:random/random", "getRandomBytes"],
  ["wasi:random/insecure", "getInsecureRandomBytes"],
] as const) {
  const call = (len: bigint) =>
    (iface(stubs().s, name) as unknown as Record<string, (n: bigint) => Uint8Array>)[fn]?.(len);

  test(`${name} serves 64 KiB and traps on one byte more`, () => {
    const got = call(65536n);
    assert.equal(got?.length, 65536);
    assert.ok(
      got?.some((x) => x !== 0),
      "bytes must be random, not zeros",
    );
    assert.throws(() => call(65537n));
  });
}
test("wasi:random/random serves a u64", () => {
  const r = iface(stubs().s, "wasi:random/random") as unknown as { getRandomU64(): bigint };
  assert.equal(typeof r.getRandomU64(), "bigint");
});

test("a random call after the deadline throws, as the clock and log stubs do", () => {
  const spent = createWasiStubs({
    deadline: () => {
      throw new Error("deadline");
    },
  });
  for (const [name, fn, arg] of [
    ["wasi:random/random", "getRandomBytes", [16n]],
    ["wasi:random/random", "getRandomU64", []],
    ["wasi:random/insecure", "getInsecureRandomBytes", [16n]],
    ["wasi:random/insecure", "getInsecureRandomU64", []],
  ] as const)
    assert.throws(
      () =>
        (iface(spent, name) as unknown as Record<string, (...a: unknown[]) => unknown>)[fn]?.(
          ...arg,
        ),
      /deadline/,
      `${name}.${fn}`,
    );
});

// restactd's js_runner.wasm and wasm-runner pair may import exit-with-code (jco: exitWithCode) beside exit, and a
// missing import fails instantiation. Both must exist and both must refuse, so a verb can never end the host process.
test("wasi:cli/exit: exit and exitWithCode both exist and throw, so a verb cannot end the host", () => {
  const { s } = stubs();
  const x = iface(s, "wasi:cli/exit") as unknown as Record<
    string,
    ((...a: unknown[]) => unknown) | undefined
  >;
  assert.equal(typeof x.exit, "function", "exit is imported");
  assert.equal(
    typeof x.exitWithCode,
    "function",
    "exitWithCode is imported (jco name of exit-with-code)",
  );
  assert.throws(() => x.exit?.({ tag: "err" }), /not available to a verb/);
  for (const code of [0, 1, 255])
    assert.throws(() => x.exitWithCode?.(code), /not available to a verb/, `code ${code}`);
});
