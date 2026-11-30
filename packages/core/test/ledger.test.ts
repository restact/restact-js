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
    await l.accept("idempotency", base.scope, "h", 9000, { status: 200, headers: [], body });
    body.fill(9);
    const a = (await l.claim({ ...base, holder: "g" })) as { result?: { body: Uint8Array } };
    assert.deepEqual([...(a.result?.body ?? [])], [1, 2, 3]);
    a.result?.body.fill(7);
    const b = (await l.claim({ ...base, holder: "i" })) as { result?: { body: Uint8Array } };
    assert.deepEqual([...(b.result?.body ?? [])], [1, 2, 3], "a replay's mutation stays its own");
  });
});
