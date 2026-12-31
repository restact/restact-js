// The contract of `readBytes`, the one reader of request bodies, and the bound on what it holds while reading (#828).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chargedRead, chargedRefusals, type Slot } from "../src/admit.ts";
import { bodyTimeout, type Deadline, startDeadline } from "../src/deadline.ts";
import { readBytes } from "../src/objects.ts";
import { answeredAfter, clock, isPending, MS, until } from "./deadline.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { source, TARGET } from "./readBytes.helpers.ts";

function deadline(t: TestContext, ms = 600_000): Deadline {
  const { dl, done } = startDeadline(ms);
  t.after(done);
  void dl.signal; // Read first, so onAbort goes through real listeners that listeners() can count.
  return dl;
}
const listeners = (dl: Deadline) => getEventListeners(dl.signal, "abort").length;
const of = (parts: Uint8Array[]) => source((i) => parts[i]);
const bytes = (n: number, from = 0) => Uint8Array.from({ length: n }, (_, i) => (from + i) % 251);
// Never settles: a stalled source may never answer a cancel, so the read must not wait for one.
const hang = () => new Promise<void>(() => {});

async function returns(t: TestContext, parts: Uint8Array[]) {
  const dl = deadline(t);
  const want = Buffer.concat(parts);
  const out = await readBytes(of(parts).req, want.length + 1, dl);
  assert.ok(out instanceof Uint8Array, "bytes");
  assert.deepEqual(Buffer.from(out), want);
  // The caller owns exactly the body: no spare capacity is kept or handed on behind it.
  assert.equal(out.byteOffset, 0);
  assert.equal(out.buffer.byteLength, want.length);
  assert.equal(listeners(dl), 0);
}

describe("readBytes returns the body", () => {
  it("delivered as one chunk", (t) => returns(t, [bytes(70_000)]));

  it("delivered as many chunks of mixed sizes", (t) => {
    const parts: Uint8Array[] = [];
    for (let i = 0, at = 0; i < 2_000; i++) {
      const n = i % 97 === 0 ? 5_000 : 1 + (i % 13);
      parts.push(bytes(n, at));
      at += n;
    }
    return returns(t, parts);
  });

  it("with zero-length chunks first, in the middle and last", (t) =>
    returns(t, [new Uint8Array(0), bytes(3), new Uint8Array(0), bytes(4, 3), new Uint8Array(0)]));

  it("from chunks that are views into a larger buffer", (t) => {
    const pool = bytes(100);
    return returns(t, [pool.subarray(10, 20), pool.subarray(50, 51), pool.subarray(90)]);
  });

  // A source may refill one buffer for every chunk, so a chunk's memory is only good until the next read (#828).
  it("from a source that reuses its buffer for the next chunk", async (t) => {
    const scratch = new Uint8Array(4);
    let filled = 0;
    const s = source((i) => {
      if (i === 5) return undefined;
      filled++;
      scratch.set(bytes(4, 4 * i));
      return scratch;
    });
    assert.deepEqual(await readBytes(s.req, 100, deadline(t)), bytes(20));
    assert.equal(filled, 5, "the one buffer was refilled for every chunk");
  });

  it("empty for a request with no body", async (t) => {
    const out = await readBytes(new Request(TARGET, { method: "POST" }), 0, deadline(t));
    assert.deepEqual(out, new Uint8Array(0));
  });

  it("a source that fails part-way rejects with its error and drops the abort listener", async (t) => {
    const dl = deadline(t);
    const boom = new Error("boom");
    const s = source((i) => (i === 0 ? bytes(3) : undefined), { atEnd: (c) => c.error(boom) });
    await assert.rejects(readBytes(s.req, 100, dl), (e) => e === boom);
    assert.equal(listeners(dl), 0);
  });
});

describe("readBytes and the cap", () => {
  it("takes a body of exactly the cap", async (t) => {
    const s = of([bytes(4), bytes(6, 4)]);
    assert.deepEqual(await readBytes(s.req, 10, deadline(t)), bytes(10));
    assert.equal(s.seen.cancelled, false);
  });

  for (const [name, parts, pulls] of [
    ["the total across chunks", [bytes(4), bytes(6), bytes(1), bytes(1)], 3],
    ["one chunk", [bytes(11), bytes(1)], 1],
  ] as const) {
    it(`answers null when ${name} is over it, cancels, and reads no further`, async (t) => {
      const dl = deadline(t);
      const s = source((i) => parts[i], { cancel: hang });
      assert.equal(await answeredAfter(readBytes(s.req, 10, dl)), null);
      assert.equal(s.seen.cancelled, true);
      assert.equal(s.seen.pulls, pulls);
      assert.equal(listeners(dl), 0);
    });
  }

  it("answers null when the cancel rejects", async (t) => {
    const s = source(() => bytes(11), { cancel: () => Promise.reject(new Error("no")) });
    assert.equal(await readBytes(s.req, 10, deadline(t)), null);
    assert.equal(s.seen.cancelled, true);
  });
});

describe("readBytes and refuse", () => {
  it("sees each chunk in order, and its response ends the read, ahead of the cap", async (t) => {
    const dl = deadline(t);
    const no = new Response("no", { status: 415 });
    const parts = [bytes(2), new Uint8Array(0), bytes(20, 2), bytes(1)];
    const s = source((i) => parts[i], { cancel: hang });
    const seen: number[][] = [];
    const out = await answeredAfter(
      readBytes(s.req, 10, dl, (c) => {
        seen.push([...c]);
        return c.length > 10 ? no : undefined;
      }),
    );
    assert.equal(out, no);
    assert.deepEqual(seen, [[0, 1], [], [...bytes(20, 2)]]);
    assert.equal(s.seen.pulls, 3);
    assert.equal(s.seen.cancelled, true);
    assert.equal(listeners(dl), 0);
  });
});

describe("readBytes and admission's chargedRead", () => {
  // A slot that records what it is asked to hold and refuses past `room`.
  const slotOf = (room: number) => {
    const totals: number[] = [];
    const slot = {
      cell: { webhook: false },
      need: (n: number) => {
        totals.push(n);
        return n > room ? ("size" as const) : undefined;
      },
    } as unknown as Slot;
    return { totals, slot };
  };

  it("charges the running total chunk by chunk", async (t) => {
    const { totals, slot } = slotOf(100);
    const out = await readBytes(
      of([bytes(3), bytes(5, 3), bytes(1, 8)]).req,
      100,
      deadline(t),
      chargedRead(slot),
    );
    assert.deepEqual(out, bytes(9));
    assert.deepEqual(totals, [3, 8, 9]);
  });

  it("stops at the first chunk that does not fit, with the marked refusal", async (t) => {
    const { totals, slot } = slotOf(6);
    const s = of([bytes(3), bytes(5), bytes(1)]);
    const out = await readBytes(s.req, 100, deadline(t), chargedRead(slot));
    assert.ok(out instanceof Response);
    assert.equal(chargedRefusals.has(out), true);
    await assertProblem(out, 413, "payload-too-large");
    assert.deepEqual(totals, [3, 8]);
    assert.equal(s.seen.pulls, 2);
    assert.equal(s.seen.cancelled, true);
  });
});

describe("readBytes and the deadline", () => {
  const stalled = (end: "abort" | "cancel-rejects" = "abort") => {
    let at: ReadableStreamDefaultController<Uint8Array> | undefined;
    const s = source((i) => (i < 2 ? bytes(3) : undefined), {
      atEnd: (c) => {
        at = c;
        return hang();
      },
      cancel: end === "abort" ? hang : () => Promise.reject(new Error("no")),
    });
    return { ...s, waiting: () => at !== undefined };
  };
  const timedOut = async (out: unknown) => {
    assert.ok(out instanceof Response, "answered without waiting for the source");
    assert.equal(out.status, bodyTimeout().status);
    await assertProblem(out, out.status, "timeout");
  };

  for (const end of ["abort", "cancel-rejects"] as const) {
    it(`an abort mid-body answers the body timeout, cancels and drops its listener (${end})`, async (t) => {
      const c = clock(t);
      const dl = deadline(t, MS);
      const s = stalled(end);
      const p = readBytes(s.req, 100, dl);
      await until(s.waiting, "the third read");
      assert.equal(await isPending(p), true);
      assert.ok(listeners(dl) > 0, "the read is listening (the check below is not vacuous)");
      await c.advance(MS);
      await timedOut(await answeredAfter(p));
      assert.equal(s.seen.cancelled, true);
      assert.equal(listeners(dl), 0);
    });
  }

  it("a chunk arriving after the clock passed, before the timer fired, answers the body timeout", async (t) => {
    const c = clock(t);
    const dl = deadline(t, MS);
    let late: (() => void) | undefined;
    const s = source((i) => (i === 0 ? bytes(3) : undefined), {
      atEnd: (ctl) =>
        new Promise<void>((go) => {
          late = () => {
            ctl.enqueue(bytes(3));
            go();
          };
        }),
      cancel: hang,
    });
    const seen: number[] = [];
    const p = readBytes(s.req, 100, dl, (x) => void seen.push(x.length));
    await until(() => late !== undefined, "the second read");
    await c.skew(MS);
    late?.();
    await timedOut(await answeredAfter(p));
    assert.deepEqual(seen, [3], "the late chunk is not offered");
    assert.equal(s.seen.cancelled, true);
    assert.equal(listeners(dl), 0);
  });

  it("an already expired deadline answers the body timeout", async (t) => {
    const c = clock(t);
    const dl = deadline(t, MS);
    await c.advance(MS);
    const s = source(() => bytes(3), { cancel: hang });
    await timedOut(await answeredAfter(readBytes(s.req, 100, dl)));
    assert.equal(s.seen.cancelled, true);
    assert.equal(listeners(dl), 0);
  });

  // No abort event is left to fire, so the read itself has to give up on the source.
  it("an already expired deadline answers the body timeout when the source stalls", async (t) => {
    const c = clock(t);
    const dl = deadline(t, MS);
    await c.advance(MS);
    const s = source(() => undefined, { atEnd: hang, cancel: hang });
    await timedOut(await answeredAfter(readBytes(s.req, 100, dl)));
    assert.equal(s.seen.cancelled, true);
    assert.equal(listeners(dl), 0);
  });
});

describe("readBytes memory", () => {
  it("holds for a body in one-byte chunks about what it holds for the same bytes in large chunks (#828)", () => {
    const child = fileURLToPath(new URL("./readBytes.retention.child.ts", import.meta.url));
    const r = spawnSync(process.execPath, ["--expose-gc", "--max-old-space-size=1024", child], {
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const { total, large, tiny } = JSON.parse(r.stdout) as Record<
      "total" | "large" | "tiny",
      number
    >;
    // The body itself is held in both, so neither figure is meaningfully under `total`; flooring there keeps collector
    // noise from shrinking the denominator.
    const base = Math.max(large, total);
    assert.ok(
      tiny <= 5 * base,
      `${total} bytes held ${large} in large chunks and ${tiny} in one-byte chunks: ${(tiny / base).toFixed(1)}x`,
    );
    // The ratio misses a cost both pay, such as room reserved for the cap.
    assert.ok(large <= 5 * total, `${total} bytes in large chunks held ${large}`);
  });
});
