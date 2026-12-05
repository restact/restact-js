import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { requestLedgerContract } from "../src/contract/index.ts";

// Loaded lazily, so a missing export fails each test and not the whole file.
const load = async () => {
  const m = (await import("../src/index.ts")) as unknown as {
    memoryLedger?: () => Parameters<typeof requestLedgerContract>[2] extends () => infer R
      ? Awaited<R>
      : never;
  };
  assert.equal(typeof m.memoryLedger, "function", "@restact/core exports memoryLedger");
  return (m.memoryLedger as NonNullable<typeof m.memoryLedger>)();
};

requestLedgerContract({ describe, it }, "memoryLedger", load);

describe("memoryLedger", () => {
  it("is not durable", async () => {
    assert.equal((await load()).durable, false);
  });

  it("gives each call to memoryLedger its own entries", async () => {
    const a = await load();
    const b = await load();
    const c = {
      kind: "idempotency" as const,
      scope: "0".repeat(64),
      owner: "alice",
      holder: "h",
      now: 1000,
      leaseUntil: 2000,
      retainUntil: 9000,
      reserveBytes: 1,
      caps: { ownerCount: 10, ownerBytes: 1000, totalCount: 10, totalBytes: 1000 },
    };
    assert.equal((await a.claim(c)).state, "claimed");
    assert.equal((await b.claim(c)).state, "claimed");
  });

  it("does not hold a caller's result bytes by reference", async () => {
    // A verb or the core may reuse its buffer after accept; a replay must still be the original bytes.
    const l = await load();
    const base = {
      kind: "idempotency" as const,
      scope: "1".repeat(64),
      owner: "alice",
      now: 1000,
      leaseUntil: 2000,
      retainUntil: 9000,
      reserveBytes: 10,
      caps: { ownerCount: 10, ownerBytes: 1000, totalCount: 10, totalBytes: 1000 },
    };
    await l.claim({ ...base, holder: "h" });
    const body = new Uint8Array([1, 2, 3]);
    await l.accept(
      "idempotency",
      base.scope,
      "h",
      1000,
      9000,
      base.caps,
      { status: 200, headers: [], body },
    );
    body.fill(9);
    const a = (await l.claim({ ...base, holder: "g" })) as { result?: { body: Uint8Array } };
    assert.deepEqual([...(a.result?.body ?? [])], [1, 2, 3]);
    a.result?.body.fill(7);
    const b = (await l.claim({ ...base, holder: "i" })) as { result?: { body: Uint8Array } };
    assert.deepEqual([...(b.result?.body ?? [])], [1, 2, 3], "a replay's mutation stays its own");
  });
});

// ADR 0029 section 1: memoryLedger sweeps lazily, so its caps, which count live entries only, still bound its memory.
// sweep reports what it removed, so a sweep that answers 0 shows claim and charge activity already removed the dead.
describe("memoryLedger lazy sweep", () => {
  const caps = { ownerCount: 1e6, ownerBytes: 1e12, totalCount: 1e6, totalBytes: 1e12 };
  const sc = (n: number) => n.toString(16).padStart(64, "0");
  const base = {
    kind: "idempotency" as const,
    owner: "alice",
    now: 1000,
    leaseUntil: 2000,
    retainUntil: 90_000,
    reserveBytes: 10,
    caps,
  };
  const later = { now: 10_000, leaseUntil: 20_000, retainUntil: 30_000 };

  it("removes entries past retainUntil as later claims arrive, with no sweep call", async () => {
    const l = await load();
    for (let i = 0; i < 200; i++) {
      await l.claim({ ...base, scope: sc(1000 + i), holder: "h", retainUntil: 1500 });
      await l.accept("idempotency", sc(1000 + i), "h", 1000, 1500, base.caps);
    }
    for (let i = 0; i < 200; i++) {
      await l.claim({ ...base, ...later, scope: sc(5000 + i), holder: "g" });
      await l.release("idempotency", sc(5000 + i), "g", later.now);
    }
    assert.equal(await l.sweep?.(later.now, 1e6), 0, "nothing expired is left for a sweep");
  });

  it("removes lapsed claims as later claims arrive, with no sweep call", async () => {
    const l = await load();
    for (let i = 0; i < 200; i++) {
      await l.claim({ ...base, scope: sc(1000 + i), holder: "h" });
    }
    for (let i = 0; i < 200; i++) {
      await l.claim({ ...base, ...later, scope: sc(5000 + i), holder: "g" });
      await l.release("idempotency", sc(5000 + i), "g", later.now);
    }
    assert.equal(await l.sweep?.(later.now, 1e6), 0, "no lapsed claim is left for a sweep");
  });

  it("removes a counter window with two newer ones as charges arrive", async () => {
    const l = await load();
    for (let w = 1; w <= 200; w++) await l.charge("alice", w, 5);
    for (let i = 0; i < 200; i++) await l.charge("alice", 1000, 1e6);
    assert.equal(await l.sweep?.(later.now, 1e6), 0, "no old window is left for a sweep");
  });
});
