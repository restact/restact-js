// Pure tests of what the child writes when a result does not fit a frame (ADR 0024 sections 2 and 3, slice 7, task 4 /
// 7d review): the data cap, the call path, a raw log line over its cap, and the digest seam that keeps the child's
// module hashing off libuv's thread pool. The seams are named here for the implementation to create:
//   src/process/job.ts (no node: import, shared by worker.ts and the child):
//     failureOutcome(why: "over-cap" | "type"): Outcome<never>
//     doneFrameFor(outcome: Outcome<unknown>, expect: "bytes" | "none" | "envelope"): Uint8Array
//     callFrameFor(id, iface, fn, args): { ok: true; bytes: Uint8Array } | { ok: false; outcome: Outcome<never> }
//     logFrameFor(e: LogEntry): Uint8Array | undefined
//   src/load.ts: compileModules(source, map, { digest }) with digest(bytes) a string or a promise of one (lowercase hex).
// job.ts is loaded inside each test, so a missing module fails that test and not the file.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileModules, RunnerIntegrityError } from "../src/load.ts";
import { createHostChannel } from "../src/process/channel.ts";
import {
  encodeHello,
  MAX_OUTPUT_BYTES,
  OVER_CAP_TEXT,
  PROTOCOL_VERSION,
} from "../src/process/frames.ts";
import { cutRaw } from "../src/stubs.ts";
import { plain } from "./process-helpers.ts";

const loadJob = () => import("../src/process/job.ts");
const PIN = "a".repeat(64);
const DIGEST = "b".repeat(64);

// What the host reads from one frame the child wrote after a hello.
function decode(frame: Uint8Array) {
  const ch = createHostChannel({ pin: PIN, integrity: DIGEST });
  ch.push(encodeHello({ version: PROTOCOL_VERSION, pid: 1, pin: PIN, integrity: DIGEST }));
  assert.deepEqual(ch.next(), { k: "ready", pid: 1 });
  ch.push(frame);
  return ch.next();
}

test("7d.12 pure: over-cap data is memory-limit, minted, with the channel's text (ADR 0024 section 3)", async () => {
  const { failureOutcome } = await loadJob();
  assert.deepEqual(plain(failureOutcome("over-cap")), {
    ok: false,
    error: { code: "memory-limit", message: OVER_CAP_TEXT, minted: true },
  });
  // A value that does not fit the type is the child's fault, not a limit.
  const t = plain(failureOutcome("type")) as { ok: boolean; error: { code: string } };
  assert.equal(t.ok, false);
  assert.equal(t.error.code, "host-error");
});

test("7d.13 pure: a result of 67,108,851 bytes is a memory-limit done frame; 67,108,850 bytes is a result", async () => {
  const { doneFrameFor } = await loadJob();
  const over = decode(
    doneFrameFor({ ok: true, value: new Uint8Array(MAX_OUTPUT_BYTES + 1) }, "bytes"),
  );
  const m = over.k === "message" ? over.m : undefined;
  assert.equal(m?.t, "done");
  assert.deepEqual(plain((m as { outcome: unknown }).outcome), {
    ok: false,
    error: { code: "memory-limit", message: OVER_CAP_TEXT, minted: true },
  });
  const edge = decode(doneFrameFor({ ok: true, value: new Uint8Array(MAX_OUTPUT_BYTES) }, "bytes"));
  const e = edge.k === "message" ? edge.m : undefined;
  assert.equal(e?.t, "done");
  assert.equal((plain((e as { outcome: unknown }).outcome) as { ok: boolean }).ok, true);
});

test("7d.14 pure: a call that does not fit a frame gives the outcome the done path gives", async () => {
  const { callFrameFor } = await loadJob();
  // object.set with a 67,108,851-byte text value: the frame is over the cap.
  const big = callFrameFor(1, "object", "set", ["k", { tag: "text", val: "x".repeat(67_108_851) }]);
  assert.equal(big.ok, false);
  assert.deepEqual(plain(big.ok ? undefined : big.outcome), {
    ok: false,
    error: { code: "memory-limit", message: OVER_CAP_TEXT, minted: true },
  });
  // An interface the wire does not know is a type failure: host-error, not a limit.
  const odd = callFrameFor(2, "nope", "nope", []);
  assert.equal(odd.ok, false);
  assert.equal(
    (plain(odd.ok ? undefined : odd.outcome) as { error: { code: string } }).error.code,
    "host-error",
  );
  const fine = callFrameFor(3, "object", "get", ["k"]);
  assert.equal(fine.ok, true);
});

test("7d.15 pure: a raw log line over its cap is cut with cutRaw before it is framed, as the thread path cuts it", async () => {
  const { logFrameFor } = await loadJob();
  // A component's line can be as long as its memory; the frame cap is 64 MiB, so one of 67,108,900 bytes cannot be framed whole.
  for (const n of [100_000, 67_108_900]) {
    const line = "x".repeat(n);
    const frame = logFrameFor({ stream: "log", level: "info", line, truncated: false });
    assert.ok(frame, "a line of " + String(n) + " bytes is sent cut, not dropped");
    const d = decode(frame as Uint8Array);
    const m = d.k === "message" ? d.m : undefined;
    assert.equal(m?.t, "log");
    assert.equal((m as { e: { line: string } }).e.line, cutRaw(line).line);
  }
});

// ---- 7d.16: the digest seam --------------------------------------------------------------------------------------------

// crypto.subtle.digest starts libuv's thread pool, and under the uid preset RLIMIT_NPROC counts threads (ADR 0042 R10), so
// the child hashes its modules with a synchronous digest it passes in.
const EMPTY_MODULE = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("7d.16 pure: compileModules hashes with the digest it is given, before it compiles", async () => {
  const seen: Uint8Array[] = [];
  const source = { bytes: async () => EMPTY_MODULE };
  const mods = await compileModules(
    source,
    { "m.core.wasm": sha(EMPTY_MODULE) },
    {
      digest: (b: Uint8Array) => {
        seen.push(b);
        return sha(b);
      },
    },
  );
  assert.equal(seen.length, 1, "the given digest hashed the module");
  assert.ok(mods["m.core.wasm"] instanceof WebAssembly.Module);
  // A digest that disagrees with the map refuses the bytes, so the seam does not weaken the check.
  await assert.rejects(
    compileModules(source, { "m.core.wasm": sha(EMPTY_MODULE) }, { digest: () => "0".repeat(64) }),
    RunnerIntegrityError,
  );
});

test("7d.16 pure: the child passes a synchronous digest to every compile it makes before its hello", () => {
  const text = readFileSync(
    fileURLToPath(new URL("../src/node/process/child.ts", import.meta.url)),
    "utf8",
  );
  // A seam check: the child's source names the option wherever it calls compileModules.
  const calls = text.match(/compileModules\([^)]*\)/g) ?? [];
  assert.ok(calls.length >= 2, "the child compiles the wasm-run and compile builds");
  for (const c of calls) assert.match(c, /digest/, c);
});
