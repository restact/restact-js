import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { discard } from "../src/discard.ts";
import { BASE, listen, MAJORS, rig, stalled } from "./harness.ts";

const MIB = 1024 * 1024;
const HOUR = 3_600_000; // out of reach, so only the byte cap can cut

function fake(complete = false) {
  const req = new PassThrough() as PassThrough & {
    complete: boolean;
    socket: { destroy: () => void };
  };
  const calls = { destroy: 0 };
  req.complete = complete;
  req.socket = { destroy: () => void calls.destroy++ };
  return { req, calls, asReq: req as unknown as IncomingMessage };
}

const listeners = (r: PassThrough) => ["data", "end", "close"].map((e) => r.listenerCount(e));

describe("discard byte cap", () => {
  it("destroys the socket once, on the first chunk past 64 MiB", () => {
    const { req, calls, asReq } = fake();
    discard(asReq, HOUR);
    let read = 0;
    req.on("data", (d: Buffer) => {
      read += d.length;
    });
    const chunk = Buffer.alloc(MIB);
    for (let i = 0; i < 70 && calls.destroy === 0; i++) req.write(chunk);
    assert.equal(calls.destroy, 1);
    assert.equal(read, 65 * MIB);
    // The test's own data listener remains; discard's are gone.
    assert.deepEqual(listeners(req), [1, 0, 0]);
    req.write(chunk);
    assert.equal(calls.destroy, 1);
  });

  it("a body that ends under the cap never destroys the socket, and its timer is cleared", async () => {
    const { req, calls, asReq } = fake();
    // A 1 ms bound that would cut if `end` left the timer running; `end` arrives on nextTick, before any timer.
    discard(asReq, 1);
    req.end(Buffer.alloc(MIB));
    await new Promise((r) => req.once("end", r));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.destroy, 0);
    assert.deepEqual(listeners(req), [0, 0, 0]);
  });

  it("returns at once when the parser already has the whole body", () => {
    const { req, calls, asReq } = fake(true);
    discard(asReq, HOUR);
    assert.equal(calls.destroy, 0);
    assert.deepEqual(listeners(req), [0, 0, 0]);
  });
});

// After the deadline answers a stalled upload, the socket closes: the answer says connection: close, and discard's
// 500 ms bound is behind it (#240, #467). Bounded, so a test never waits out Node's requestTimeout; the answer's status is only required to exist.
for (const [label, ex] of MAJORS) {
  describe(`the unread rest of a timed-out body, ${label}`, () => {
    it("does not hold the socket open after the answer", {
      timeout: 8000,
    }, async () => {
      const r = rig(ex, "base", { requestTimeoutMs: 100 });
      const s = await listen(r.app);
      try {
        const out = await stalled(s.port, "PUT", `${BASE}/act/pets/fido`);
        assert.ok(
          out.status === 408 || out.status === 504,
          `status ${out.status}, 0 means no answer`,
        );
        assert.ok(out.closeAt >= 0, "the server closed the socket after the answer");
      } finally {
        await s.close();
      }
    });
  });
}
