import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { discard } from "../src/discard.ts";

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
    assert.ok(read <= 65 * MIB, `read ${read}`);
    // The test's own data listener remains; discard's are gone.
    assert.deepEqual(listeners(req), [1, 0, 0]);
    req.write(chunk);
    assert.equal(calls.destroy, 1);
  });

  it("a body that ends under the cap never destroys the socket", async () => {
    const { req, calls, asReq } = fake();
    discard(asReq, HOUR);
    req.end(Buffer.alloc(MIB));
    await new Promise((r) => req.once("end", r));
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
