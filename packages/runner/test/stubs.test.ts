// CONTRACT: `src/stubs.ts` (no node: imports) exports
//   type LogEntry = { stream: "log" | "stderr"; level?: string; line: string; truncated: boolean }
//   createWasiStubs(opts?: { onLog?: (e: LogEntry) => void }): Record<string, Record<string, Function>>
// The result is the import object handed to jco's instantiate, keyed by the specifiers jco emits
// (`wasi:cli/environment@0.2.x`, ...); one call per instance, so the 64-line log budget is per instance.
// Function names are jco's camelCase lowering of the WASI 0.2 interfaces.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWasiStubs, type LogEntry } from "../src/stubs.ts";
import { enc, iface } from "./helpers.ts";

function stubs() {
  const logs: LogEntry[] = [];
  return { s: createWasiStubs({ onLog: (e) => logs.push(e) }), logs };
}
const stderr = (s: ReturnType<typeof createWasiStubs>) =>
  iface(s, "wasi:cli/stderr").getStderr() as Record<string, (...a: unknown[]) => unknown>;

test("the guest sees an empty environment, no arguments, no cwd, no preopens", () => {
  const { s } = stubs();
  assert.deepEqual(iface(s, "wasi:cli/environment").getEnvironment(), []);
  assert.deepEqual(iface(s, "wasi:cli/environment").getArguments(), []);
  assert.equal(iface(s, "wasi:cli/environment").initialCwd(), undefined);
  assert.deepEqual(iface(s, "wasi:filesystem/preopens").getDirectories(), []);
});

test("stdout is dropped", () => {
  const { s, logs } = stubs();
  const out = iface(s, "wasi:cli/stdout").getStdout() as Record<
    string,
    (...a: unknown[]) => unknown
  >;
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

test("the non-blocking write path logs too", () => {
  const { s, logs } = stubs();
  const e = stderr(s);
  assert.ok((e.checkWrite() as bigint) > 0n);
  e.write(enc("x\n"));
  e.flush?.();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].stream, "stderr");
});

test("a line is cut to at most 4096 UTF-8 bytes at a code-point boundary, never inside an escape", () => {
  const dec = new TextDecoder("utf-8", { fatal: true });
  for (const unit of ["x", "\u{1F600}", '"']) {
    const { s, logs } = stubs();
    stderr(s).blockingWriteAndFlush(enc(`${unit.repeat(5000)}\n`));
    const { line, truncated } = logs[0];
    assert.equal(truncated, true, unit);
    const bytes = enc(line);
    assert.ok(bytes.length <= 4096, `${unit}: ${bytes.length} bytes`);
    dec.decode(bytes); // throws on a split code point
    assert.ok(!line.includes("�"));
    assert.equal((line.match(/\\+$/)?.[0].length ?? 0) % 2, 0, "ends inside an escape");
  }
});

test("stderr shares a 64-line budget per instance", () => {
  const { s, logs } = stubs();
  stderr(s).blockingWriteAndFlush(enc(`${"l\n".repeat(100)}`));
  assert.equal(logs.length, 64);
});

test("insecure-seed differs between instances (a constant seed lets a verb flood QuickJS's object-key hashes)", () => {
  const a = iface(stubs().s, "wasi:random/insecure-seed").insecureSeed() as [bigint, bigint];
  const b = iface(stubs().s, "wasi:random/insecure-seed").insecureSeed() as [bigint, bigint];
  assert.equal(typeof a[0], "bigint");
  assert.notDeepEqual(a, b);
});

test("random bytes have the requested length", () => {
  const r = iface(stubs().s, "wasi:random/random");
  assert.equal((r.getRandomBytes(16n) as Uint8Array).length, 16);
  assert.equal(typeof r.getRandomU64(), "bigint");
});

test("clocks work", () => {
  const { s } = stubs();
  const m = iface(s, "wasi:clocks/monotonic-clock");
  const t1 = m.now() as bigint;
  const t2 = m.now() as bigint;
  assert.ok(t2 >= t1);
  assert.ok((m.resolution() as bigint) > 0n);
  const w = iface(s, "wasi:clocks/wall-clock").now() as { seconds: bigint; nanoseconds: number };
  assert.ok(Math.abs(Number(w.seconds) * 1000 - Date.now()) < 5000);
});
