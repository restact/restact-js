// WASI stubs (`src/stubs.ts`): `createWasiStubs({onLog?})` returns the import object handed to jco's
// instantiate, keyed by `wasi:...` interface names (a version suffix is ignored here). One call per
// instance, so the 64-line log budget is per instance. Function names are jco's camelCase lowering.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWasiStubs, type LogEntry } from "../src/stubs.ts";
import { enc, iface } from "./helpers.ts";

function stubs() {
  const logs: LogEntry[] = [];
  return { s: createWasiStubs({ onLog: (e) => logs.push(e) }), logs };
}
const stderr = (s: ReturnType<typeof createWasiStubs>) => iface(s, "wasi:cli/stderr").getStderr();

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

test("blockingFlush emits a trailing partial line", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  e.write(enc("tail"));
  assert.equal(logs.length, 0);
  e.blockingFlush();
  assert.deepEqual(logs, [{ stream: "stderr", line: '"tail"', truncated: false }]);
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

test("a flush ends the discard of an over-long line, so the next line is logged", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  e.write(enc("y".repeat(5000))); // no newline: emitted truncated, rest discarded
  e.blockingFlush();
  e.write(enc("abc\n"));
  assert.deepEqual(
    logs.map((l) => l.line),
    [logs[0]?.line, '"abc"'],
  );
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
