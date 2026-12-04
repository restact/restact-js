// D1 refuses a row over 2,000,000 bytes, and miniflare does not, so the boundary is checked by measuring the row the
// largest allowed result leaves behind (#369).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, type Principal, type RequestLedger } from "@restact/core";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { dbP, freshPrefix, install, load } from "./d1.helpers.ts";
import { driverFor, freshDb } from "./helpers.ts";

const D1_ROW = 2_000_000;
const LIMIT = 1_868_928;
const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
const runner = {
  asyncImports: true,
  preempts: true,
  invoke: () => Promise.reject(new Error("unused")),
};

const build = (s: ReturnType<typeof sqlStore>, ledger: RequestLedger, maxResultBytes?: number) =>
  createCore({
    basePath: "/restact",
    etagKey: "k".repeat(32),
    objects: s.objects,
    verbs: s.verbs,
    runner,
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: () => Promise.resolve({ principal: ALICE }),
    },
    idempotency: { ledger, ...(maxResultBytes === undefined ? {} : { maxResultBytes }) },
  });

const d1 = async () => {
  const prefix = freshPrefix();
  await install(prefix);
  return { prefix, store: (await load()).d1Store(await dbP, { prefix }) };
};

describe("sqlStore maxRowBytes", () => {
  for (const v of [0, 131_072, 1.5, Number.NaN, "2000000"]) {
    it(`a driver's maxRowBytes of ${String(v)} is a TypeError naming it`, () => {
      assert.throws(
        () => sqlStore({ ...driverFor(freshDb()), maxRowBytes: v as number }, sqliteDialect),
        (e: unknown) => e instanceof TypeError && e.message.includes("maxRowBytes"),
      );
    });
  }
  it("the ledger leaves 131,072 bytes of the row for the rest", () => {
    const s = sqlStore({ ...driverFor(freshDb()), maxRowBytes: 131_073 }, sqliteDialect);
    assert.equal(s.ledger.maxResultBytes, 1);
  });
});

describe("d1Store ledger, the row limit", () => {
  it("names the largest result it can store", async () => {
    assert.equal((await d1()).store.ledger.maxResultBytes, LIMIT);
  });

  it("a store without a row limit names none", () => {
    assert.equal(sqliteStore(freshDb()).ledger.maxResultBytes, undefined);
  });

  it("createCore takes the default and the limit, and refuses one byte more", async () => {
    const { store } = await d1();
    assert.doesNotThrow(() => build(store, store.ledger));
    assert.doesNotThrow(() => build(store, store.ledger, LIMIT));
    assert.throws(
      () => build(store, store.ledger, LIMIT + 1),
      (e: unknown) => e instanceof TypeError && e.message.includes("maxResultBytes"),
    );
  });

  it("a result of the limit leaves a row under 2,000,000 bytes, with the headers that encode largest", async () => {
    const { prefix, store } = await d1();
    const enc = new TextEncoder();
    // An HTTP verb's own fields total at most 8192 bytes (H http-headers). One-byte names with empty values grow most
    // as JSON; the host's own fields come on top.
    const headers: [string, string][] = [
      ["content-type", "application/json"],
      ["cache-control", "private"],
      ["etag", `"${"e".repeat(64)}"`],
      ["vary", "Authorization"],
      ["x-content-type-options", "nosniff"],
      ["location", `https://restact.example/${"p".repeat(2048)}`],
      ...Array.from({ length: 8192 }, (): [string, string] => ["a", ""]),
    ];
    const counted = headers.reduce(
      (n, [k, v]) => n + enc.encode(k).length + enc.encode(v).length,
      0,
    );
    const body = new Uint8Array(LIMIT - counted).map((_, i) => i % 251);
    const owner = "o".repeat(16_384);
    const c = {
      kind: "idempotency" as const,
      scope: "ab".repeat(32),
      owner,
      holder: "cd".repeat(16),
      now: 1_000_000,
      leaseUntil: 1_060_000,
      retainUntil: 87_400_000,
      fingerprint: "ef".repeat(32),
      reserveBytes: LIMIT,
      caps: { ownerCount: 10, ownerBytes: 4 * LIMIT, totalCount: 10, totalBytes: 4 * LIMIT },
    };
    assert.equal((await store.ledger.claim(c)).state, "claimed");
    assert.equal(
      await store.ledger.accept("idempotency", c.scope, c.holder, c.now, c.retainUntil, {
        status: 200,
        headers,
        body,
      }),
      true,
    );
    const cols = [
      "ns",
      "kind",
      "scope",
      "owner",
      "holder",
      "state",
      "fingerprint",
      "headers",
      "body",
    ]
      .map((k) => `COALESCE(length(CAST(${k} AS BLOB)), 0)`)
      .join(" + ");
    // Five integer columns, at most 8 bytes each.
    const [row] = (
      await (await dbP).prepare(`SELECT ${cols} + 40 AS n FROM ${prefix}ledger`).bind().all()
    ).results;
    const n = Number(row?.n);
    assert.ok(n > LIMIT, `the row holds the result: ${n}`);
    assert.ok(n < D1_ROW, `row of ${n} bytes`);
    const done = await store.ledger.claim({ ...c, holder: "12".repeat(16) });
    assert.equal(done.state, "done");
    assert.ok(
      done.state === "done" && Buffer.from(done.result?.body ?? []).equals(Buffer.from(body)),
      "the result round-trips",
    );
  });
});
