import assert from "node:assert/strict";
import type {
  LedgerAnswer,
  LedgerCaps,
  LedgerClaim,
  LedgerReplay,
  RequestLedger,
} from "../types.ts";
import type { TestApi } from "./index.ts";

type Replay = LedgerReplay;
type Caps = LedgerCaps;
type Claim = LedgerClaim;
type Answer = LedgerAnswer;
type Factory = () => RequestLedger | Promise<RequestLedger>;

const N = 1_000_000; // the caller's clock: a ledger reads none, so every case names its own time
const LEASE = 60_000;
const DAY = 86_400_000;
const BIG: Caps = {
  ownerCount: 1024,
  ownerBytes: 16 * 1_048_576,
  totalCount: 65_536,
  totalBytes: 256 * 1_048_576,
};
// A scope is a lowercase hex SHA-256 in the core; the suite uses the same shape.
const sc = (n: number) => n.toString(16).padStart(64, "0");
const enc = (s: string) => new TextEncoder().encode(s);
const claimOf = (over: Partial<Claim> = {}): Claim => ({
  kind: "idempotency",
  scope: sc(1),
  owner: "alice",
  holder: "holder-a",
  now: N,
  leaseUntil: N + LEASE,
  retainUntil: N + DAY,
  reserveBytes: 100,
  caps: BIG,
  ...over,
});
const replay = (over: Partial<Replay> = {}): Replay => ({
  status: 200,
  headers: [["content-type", "application/json"]],
  body: enc('{"ok":true}'),
  ...over,
});
const state = async (l: RequestLedger, over: Partial<Claim> = {}) =>
  (await l.claim(claimOf(over))).state;

// Accepts a headerless result of this body for the claim "holder-a" holds, judged by these caps.
const putBody = (l: RequestLedger, scope: string, body: Uint8Array, caps: Caps) =>
  l.accept("idempotency", scope, "holder-a", N, N + DAY, caps, replay({ headers: [], body }));

// Any Uint8Array passes, a Node subclass included; deepEqual would compare prototypes.
function assertBytes(got: unknown, want: Uint8Array, msg?: string) {
  assert.ok(got instanceof Uint8Array, msg ?? "the body comes back as a Uint8Array");
  assert.deepEqual([...got], [...want], msg);
}

// The ledger contract of ADR 0029 section 1, for any implementation. Each case builds its own ledger with make().
export function requestLedgerContract(api: TestApi, name: string, make: Factory): void {
  const { describe, it } = api;
  describe(name, () => {
    it("reports durable as a boolean", async () => {
      assert.equal(typeof (await make()).durable, "boolean");
    });

    it("stores a result of its own maxResultBytes, when it sets one, counted as the core counts it", async () => {
      const l = await make();
      const most = l.maxResultBytes;
      if (most === undefined) return;
      assert.ok(
        Number.isSafeInteger(most) && most >= 1,
        `maxResultBytes is a positive safe integer: ${most}`,
      );
      // The body plus the headers as JSON; no headers count as the 2 bytes of "[]".
      const result = replay({
        headers: [],
        body: new Uint8Array(Math.max(0, most - 2)).map((_, i) => i % 251),
      });
      const caps = {
        ...BIG,
        ownerBytes: Math.max(BIG.ownerBytes, 2 * most),
        totalBytes: Math.max(BIG.totalBytes, 2 * most),
      };
      assert.equal((await l.claim(claimOf({ reserveBytes: most, caps }))).state, "claimed");
      assert.equal(
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, caps, result),
        true,
      );
      const done = await l.claim(claimOf({ holder: "holder-b", caps }));
      assert.equal(done.state, "done");
      assertBytes(done.state === "done" ? done.result?.body : undefined, result.body);
    });

    describe("claim", () => {
      it("answers claimed for an absent entry, then in-flight for a second holder", async () => {
        const l = await make();
        assert.equal(await state(l), "claimed");
        assert.equal(await state(l, { holder: "holder-b" }), "in-flight");
      });

      it("answers in-flight to the holder that already claimed", async () => {
        const l = await make();
        assert.equal(await state(l), "claimed");
        assert.equal(await state(l), "in-flight");
      });

      it("keeps different scopes apart", async () => {
        const l = await make();
        assert.equal(await state(l, { scope: sc(1) }), "claimed");
        assert.equal(await state(l, { scope: sc(2), holder: "holder-b" }), "claimed");
      });

      it("has one winner among 16 concurrent claims of one scope, in each of 10 scopes", async () => {
        const l = await make();
        for (let s = 0; s < 10; s++) {
          const answers = await Promise.all(
            Array.from({ length: 16 }, (_, i) =>
              Promise.resolve(l.claim(claimOf({ scope: sc(100 + s), holder: "h" + i }))),
            ),
          );
          const states = answers.map((a) => a.state);
          assert.equal(states.filter((x) => x === "claimed").length, 1, "exactly one claimed");
          assert.equal(states.filter((x) => x === "in-flight").length, 15, "the rest in-flight");
        }
      });

      it("has one winner among concurrent claims racing a release and a reclaim", async () => {
        const l = await make();
        assert.equal(await state(l, { holder: "first" }), "claimed");
        const [rel, ...claims] = await Promise.all([
          Promise.resolve(l.release("idempotency", sc(1), "first", N)),
          ...Array.from({ length: 8 }, (_, i) =>
            Promise.resolve(l.claim(claimOf({ holder: "r" + i }))),
          ),
        ]);
        assert.equal(rel, true);
        const won = claims.filter((a) => (a as Answer).state === "claimed").length;
        assert.ok(won <= 1, "never two holders at once");
      });
    });

    describe("accept", () => {
      it("turns the claim into a done entry whose result a later claim reads back", async () => {
        const l = await make();
        await l.claim(claimOf());
        assert.equal(
          await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay()),
          true,
        );
        const a = await l.claim(claimOf({ holder: "holder-b" }));
        assert.equal(a.state, "done");
        const r = (a as { result?: Replay }).result;
        assert.ok(r, "the stored result is returned");
        assert.equal(r.status, 200);
        assert.deepEqual(r.headers, [["content-type", "application/json"]]);
        assertBytes(r.body, enc('{"ok":true}'));
      });

      it("stores a result byte for byte: all 256 byte values, an empty body, repeated header names in order", async () => {
        const l = await make();
        const all = Uint8Array.from({ length: 256 }, (_, i) => i);
        const headers: [string, string][] = [
          ["x-a", "1"],
          ["x-b", "é ü"],
          ["x-a", "2"],
        ];
        await l.claim(claimOf({ scope: sc(1) }));
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, {
          status: 201,
          headers,
          body: all,
        });
        await l.claim(claimOf({ scope: sc(2) }));
        await l.accept("idempotency", sc(2), "holder-a", N, N + DAY, BIG, {
          status: 204,
          headers: [],
          body: new Uint8Array(0),
        });
        const a1 = (await l.claim(claimOf({ scope: sc(1), holder: "x" }))) as {
          state: string;
          result?: Replay;
        };
        assert.equal(a1.state, "done");
        assert.equal(a1.result?.status, 201);
        assert.deepEqual(a1.result?.headers, headers);
        assertBytes(a1.result?.body, all);
        const a2 = (await l.claim(claimOf({ scope: sc(2), holder: "x" }))) as {
          state: string;
          result?: Replay;
        };
        assert.equal(a2.state, "done");
        assert.equal(a2.result?.status, 204);
        assert.deepEqual(a2.result?.headers, []);
        assertBytes(a2.result?.body, new Uint8Array(0));
      });

      it("accepts without a result: a later claim answers done and carries none", async () => {
        const l = await make();
        await l.claim(claimOf());
        assert.equal(await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG), true);
        const a = (await l.claim(claimOf({ holder: "holder-b" }))) as {
          state: string;
          result?: Replay;
        };
        assert.equal(a.state, "done");
        assert.equal(a.result, undefined);
      });

      it("answers false for a holder that does not hold the claim, and the claim stays live", async () => {
        const l = await make();
        await l.claim(claimOf());
        assert.equal(
          await l.accept("idempotency", sc(1), "intruder", N, N + DAY, BIG, replay()),
          false,
        );
        assert.equal(await state(l, { holder: "holder-b" }), "in-flight", "still the first claim");
        assert.equal(
          await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay()),
          true,
        );
      });

      it("answers false for an absent entry and for a second accept", async () => {
        const l = await make();
        assert.equal(
          await l.accept("idempotency", sc(9), "holder-a", N, N + DAY, BIG, replay()),
          false,
        );
        await l.claim(claimOf());
        assert.equal(
          await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay()),
          true,
        );
        assert.equal(
          await l.accept(
            "idempotency",
            sc(1),
            "holder-a",
            N,
            N + DAY,
            BIG,
            replay({ status: 500 }),
          ),
          false,
          "a done entry is not a claim",
        );
        const a = (await l.claim(claimOf({ holder: "x" }))) as { result?: Replay };
        assert.equal(a.result?.status, 200, "the first result stands");
      });

      it("answers false after a release", async () => {
        const l = await make();
        await l.claim(claimOf());
        await l.release("idempotency", sc(1), "holder-a", N);
        assert.equal(
          await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay()),
          false,
        );
      });
    });

    describe("release", () => {
      it("removes the claim of its holder, so the next claim is claimed", async () => {
        const l = await make();
        await l.claim(claimOf());
        assert.equal(await l.release("idempotency", sc(1), "holder-a", N), true);
        assert.equal(await state(l, { holder: "holder-b" }), "claimed");
      });

      it("answers false for another holder and leaves the claim", async () => {
        const l = await make();
        await l.claim(claimOf());
        assert.equal(await l.release("idempotency", sc(1), "intruder", N), false);
        assert.equal(await state(l, { holder: "holder-b" }), "in-flight");
      });

      it("answers false for an absent entry", async () => {
        const l = await make();
        assert.equal(await l.release("idempotency", sc(1), "holder-a", N), false);
      });

      it("does not remove a done entry", async () => {
        const l = await make();
        await l.claim(claimOf());
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay());
        assert.equal(await l.release("idempotency", sc(1), "holder-a", N), false);
        assert.equal(await state(l, { holder: "holder-b" }), "done");
      });
    });

    describe("lease lapse", () => {
      it("is live one millisecond before leaseUntil and absent at leaseUntil", async () => {
        const l = await make();
        await l.claim(claimOf());
        assert.equal(await state(l, { holder: "b", now: N + LEASE - 1 }), "in-flight");
        assert.equal(await state(l, { holder: "b", now: N + LEASE }), "claimed");
      });

      it("keeps a lapsed holder from finishing or releasing the newer claim", async () => {
        const l = await make();
        await l.claim(claimOf({ holder: "old" }));
        assert.equal(
          await state(l, { holder: "new", now: N + LEASE + 1, leaseUntil: N + 2 * LEASE + 1 }),
          "claimed",
        );
        assert.equal(await l.accept("idempotency", sc(1), "old", N, N + DAY, BIG, replay()), false);
        assert.equal(await l.release("idempotency", sc(1), "old", N), false);
        assert.equal(
          await state(l, { holder: "third", now: N + LEASE + 2 }),
          "in-flight",
          "the newer claim is untouched",
        );
        assert.equal(await l.accept("idempotency", sc(1), "new", N, N + DAY, BIG, replay()), true);
      });

      it("refuses accept and release on a lapsed claim nobody claimed again, and does not revive it", async () => {
        const l = await make();
        await l.claim(claimOf({ holder: "a" }));
        const lapsed = N + LEASE;
        assert.equal(
          await l.accept("idempotency", sc(1), "a", lapsed, N + DAY, BIG, replay()),
          false,
        );
        assert.equal(await l.release("idempotency", sc(1), "a", lapsed), false);
        assert.equal(
          await state(l, { holder: "b", now: lapsed }),
          "claimed",
          "the lapsed claim is absent, not done",
        );
      });

      it("refuses accept at or after the claim's retainUntil", async () => {
        const l = await make();
        await l.claim(claimOf({ holder: "a", retainUntil: N + 1000 }));
        assert.equal(
          await l.accept("idempotency", sc(1), "a", N + 1000, N + DAY, BIG, replay()),
          false,
        );
        assert.equal(
          await state(l, { holder: "b", now: N + 1000 }),
          "claimed",
          "the entry is absent",
        );
      });

      it("keeps the owner's count at its cap when a lapsed holder accepts late", async () => {
        const l = await make();
        const caps = { ...BIG, ownerCount: 1 };
        assert.equal(await state(l, { scope: sc(1), holder: "a", caps }), "claimed");
        const late = N + LEASE + 1;
        const lease = { now: late, leaseUntil: late + LEASE, retainUntil: late + DAY };
        assert.equal(await state(l, { scope: sc(2), holder: "b", caps, ...lease }), "claimed");
        assert.equal(
          await l.accept("idempotency", sc(1), "a", late, N + 2 * DAY, caps, replay()),
          false,
        );
        const next = { ...lease, now: late + 1 };
        assert.equal(
          await state(l, { scope: sc(1), holder: "c", caps, ...next }),
          "full",
          "scope 1 stays absent, so the one live entry is still scope 2",
        );
        assert.equal(await state(l, { scope: sc(2), holder: "d", caps, ...next }), "in-flight");
      });

      it("keeps the owner's bytes under their cap when a lapsed holder accepts late", async () => {
        const l = await make();
        const caps = { ...BIG, ownerBytes: 1000 };
        await l.claim(claimOf({ scope: sc(1), holder: "a", reserveBytes: 600, caps }));
        const late = N + LEASE + 1;
        const lease = { now: late, leaseUntil: late + LEASE, retainUntil: late + DAY };
        assert.equal(
          await state(l, { scope: sc(2), holder: "b", reserveBytes: 600, caps, ...lease }),
          "claimed",
        );
        const big = replay({ body: enc("x".repeat(500)) });
        assert.equal(
          await l.accept("idempotency", sc(1), "a", late, N + 2 * DAY, caps, big),
          false,
        );
        assert.equal(
          await state(l, {
            scope: sc(3),
            holder: "c",
            reserveBytes: 400,
            caps,
            ...lease,
            now: late + 1,
          }),
          "claimed",
          "400 fits beside scope 2's 600; a revived scope 1 would have made it 1100",
        );
      });

      it("does not apply to a done entry", async () => {
        const l = await make();
        await l.claim(claimOf());
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay());
        assert.equal(await state(l, { holder: "b", now: N + 10 * LEASE }), "done");
      });
    });

    describe("retention", () => {
      it("keeps a done entry until retainUntil and treats it as absent at retainUntil", async () => {
        const l = await make();
        await l.claim(claimOf());
        await l.accept("idempotency", sc(1), "holder-a", N, N + 5000, BIG, replay());
        assert.equal(await state(l, { holder: "b", now: N + 4999 }), "done");
        assert.equal(await state(l, { holder: "b", now: N + 5000 }), "claimed");
      });

      it("treats a claimed entry whose retainUntil passed as absent, though its lease is live", async () => {
        const l = await make();
        await l.claim(claimOf({ retainUntil: N + 1000 }));
        assert.equal(await state(l, { holder: "b", now: N + 999 }), "in-flight");
        assert.equal(await state(l, { holder: "b", now: N + 1000 }), "claimed");
      });

      it("takes the retainUntil of accept, not of the claim", async () => {
        const l = await make();
        await l.claim(claimOf({ retainUntil: N + 1000 }));
        await l.accept("idempotency", sc(1), "holder-a", N, N + 9000, BIG, replay());
        assert.equal(await state(l, { holder: "b", now: N + 5000 }), "done");
        assert.equal(await state(l, { holder: "b", now: N + 9000 }), "claimed");
      });
    });

    describe("fingerprint", () => {
      it("answers mismatch when both are present and differ, on a live claim and on a done entry", async () => {
        const l = await make();
        await l.claim(claimOf({ fingerprint: "fp-1" }));
        assert.equal(await state(l, { holder: "b", fingerprint: "fp-2" }), "mismatch");
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay());
        assert.equal(await state(l, { holder: "b", fingerprint: "fp-2" }), "mismatch");
      });

      it("answers in-flight and done for the same fingerprint", async () => {
        const l = await make();
        await l.claim(claimOf({ fingerprint: "fp-1" }));
        assert.equal(await state(l, { holder: "b", fingerprint: "fp-1" }), "in-flight");
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay());
        assert.equal(await state(l, { holder: "b", fingerprint: "fp-1" }), "done");
      });

      it("never answers mismatch when either side has none", async () => {
        const l = await make();
        await l.claim(claimOf({ fingerprint: "fp-1" }));
        assert.equal(await state(l, { holder: "b" }), "in-flight", "the repeat has none");
        await l.claim(claimOf({ scope: sc(2) }));
        assert.equal(
          await state(l, { scope: sc(2), holder: "b", fingerprint: "fp-1" }),
          "in-flight",
          "the claim has none",
        );
      });

      it("is ignored on an absent entry", async () => {
        const l = await make();
        assert.equal(await state(l, { fingerprint: "fp-1" }), "claimed");
        await l.release("idempotency", sc(1), "holder-a", N);
        assert.equal(await state(l, { fingerprint: "fp-2", holder: "b" }), "claimed");
      });
    });

    describe("kinds", () => {
      it("keeps one scope under two kinds as two entries", async () => {
        const l = await make();
        assert.equal(await state(l, { kind: "idempotency" }), "claimed");
        assert.equal(await state(l, { kind: "webhook", holder: "b" }), "claimed");
        assert.equal(await state(l, { kind: "idempotency", holder: "c" }), "in-flight");
        assert.equal(await state(l, { kind: "webhook", holder: "c" }), "in-flight");
      });

      it("accept and release act on their own kind only", async () => {
        const l = await make();
        await l.claim(claimOf({ kind: "idempotency" }));
        await l.claim(claimOf({ kind: "webhook" }));
        assert.equal(await l.accept("webhook", sc(1), "holder-a", N, N + DAY, BIG, replay()), true);
        assert.equal(await state(l, { kind: "idempotency", holder: "b" }), "in-flight");
        assert.equal(await state(l, { kind: "webhook", holder: "b" }), "done");
        assert.equal(await l.release("idempotency", sc(1), "holder-a", N), true);
        assert.equal(await state(l, { kind: "webhook", holder: "b" }), "done", "unaffected");
        assert.equal(await state(l, { kind: "idempotency", holder: "b" }), "claimed");
      });

      it("a holder of one kind cannot finish the other kind's claim", async () => {
        const l = await make();
        await l.claim(claimOf({ kind: "idempotency", holder: "idem" }));
        await l.claim(claimOf({ kind: "webhook", holder: "hook" }));
        assert.equal(await l.accept("webhook", sc(1), "idem", N, N + DAY, BIG, replay()), false);
        assert.equal(await l.release("idempotency", sc(1), "hook", N), false);
      });

      it("an accepted result of one kind is not read under the other", async () => {
        const l = await make();
        await l.claim(claimOf({ kind: "idempotency" }));
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, BIG, replay());
        const a = await l.claim(claimOf({ kind: "webhook", holder: "b" }));
        assert.equal(a.state, "claimed");
      });
    });

    describe("caps", () => {
      it("refuses a claim past ownerCount with full, records nothing and discards nothing", async () => {
        const l = await make();
        const caps = { ...BIG, ownerCount: 2 };
        assert.equal(await state(l, { scope: sc(1), caps }), "claimed");
        assert.equal(await state(l, { scope: sc(2), caps }), "claimed");
        assert.equal(await state(l, { scope: sc(3), caps }), "full");
        assert.equal(await state(l, { scope: sc(1), holder: "b", caps }), "in-flight", "kept");
        assert.equal(await state(l, { scope: sc(2), holder: "b", caps }), "in-flight", "kept");
        await l.release("idempotency", sc(1), "holder-a", N);
        assert.equal(
          await state(l, { scope: sc(3), holder: "c", caps }),
          "claimed",
          "the refused claim left no entry behind",
        );
      });

      it("answers an existing live entry with its state even when the owner is at its cap", async () => {
        const l = await make();
        const caps = { ...BIG, ownerCount: 1 };
        await l.claim(claimOf({ caps }));
        assert.equal(await state(l, { holder: "b", caps }), "in-flight");
        await l.accept("idempotency", sc(1), "holder-a", N, N + DAY, caps, replay());
        assert.equal(await state(l, { holder: "b", caps }), "done");
      });

      it("counts per owner: another owner is not refused", async () => {
        const l = await make();
        const caps = { ...BIG, ownerCount: 1 };
        assert.equal(await state(l, { scope: sc(1), owner: "alice", caps }), "claimed");
        assert.equal(await state(l, { scope: sc(2), owner: "alice", caps }), "full");
        assert.equal(await state(l, { scope: sc(3), owner: "bob", caps }), "claimed");
      });

      it("refuses past totalCount across owners", async () => {
        const l = await make();
        const caps = { ...BIG, totalCount: 3 };
        for (let i = 1; i <= 3; i++) {
          assert.equal(await state(l, { scope: sc(i), owner: "o" + i, caps }), "claimed");
        }
        assert.equal(await state(l, { scope: sc(4), owner: "o4", caps }), "full");
        await l.release("idempotency", sc(2), "holder-a", N);
        assert.equal(await state(l, { scope: sc(4), owner: "o4", caps }), "claimed");
      });

      it("reserves reserveBytes against ownerBytes", async () => {
        const l = await make();
        const caps = { ...BIG, ownerBytes: 1000 };
        assert.equal(await state(l, { scope: sc(1), reserveBytes: 600, caps }), "claimed");
        assert.equal(await state(l, { scope: sc(2), reserveBytes: 600, caps }), "full");
        assert.equal(
          await state(l, { scope: sc(3), reserveBytes: 400, caps }),
          "claimed",
          "fits exactly",
        );
        assert.equal(await state(l, { scope: sc(4), reserveBytes: 1, caps }), "full");
      });

      // ADR 0029 section 5: a claim reserves bytes against its owner's cap only; the total byte cap counts stored
      // results at their real size. A claim in flight counts one entry against totalCount and no bytes.
      it("does not reserve reserveBytes against totalBytes: claims in flight of different owners all succeed", async () => {
        const l = await make();
        const caps = { ...BIG, totalBytes: 1000 };
        for (let i = 1; i <= 5; i++) {
          assert.equal(
            await state(l, { scope: sc(i), owner: "o" + i, reserveBytes: 600, caps }),
            "claimed",
            `claim ${i}: 3000 reserved in flight against a 1000-byte total`,
          );
        }
      });

      it("refuses a claim while stored results leave less than reserveBytes of totalBytes free", async () => {
        const l = await make();
        const caps = { ...BIG, totalBytes: 1000 };
        for (const [i, owner] of ["a", "b", "c"].entries()) {
          const scope = sc(i + 1);
          assert.equal(await state(l, { scope, owner, reserveBytes: 300, caps }), "claimed");
          const body = enc("x".repeat(290));
          assert.equal(
            await l.accept(
              "idempotency",
              scope,
              "holder-a",
              N,
              N + DAY,
              caps,
              replay({ headers: [], body }),
            ),
            true,
            "each result fits the total",
          );
        }
        // About 870 stored, so about 130 free.
        assert.equal(await state(l, { scope: sc(4), owner: "d", reserveBytes: 300, caps }), "full");
        assert.equal(
          await state(l, { scope: sc(5), owner: "d", reserveBytes: 100, caps }),
          "claimed",
          "the room that is left is what a claim needs",
        );
      });

      it("counts a stored result of another kind against its own kind only", async () => {
        const l = await make();
        const caps = { ...BIG, totalBytes: 1000 };
        await l.claim(claimOf({ kind: "webhook", scope: sc(1), reserveBytes: 300, caps }));
        const body = enc("x".repeat(900));
        await l.accept(
          "webhook",
          sc(1),
          "holder-a",
          N,
          N + DAY,
          caps,
          replay({ headers: [], body }),
        );
        assert.equal(
          await state(l, { kind: "webhook", scope: sc(2), reserveBytes: 300, caps }),
          "full",
        );
        assert.equal(
          await state(l, { kind: "idempotency", scope: sc(3), reserveBytes: 300, caps }),
          "claimed",
        );
      });

      it("still bounds claims in flight by totalCount when totalBytes is small", async () => {
        const l = await make();
        const caps = { ...BIG, totalCount: 6, totalBytes: 1200 };
        for (let i = 1; i <= 6; i++) {
          assert.equal(
            await state(l, { scope: sc(i), owner: "o" + i, reserveBytes: 300, caps }),
            "claimed",
          );
        }
        assert.equal(
          await state(l, { scope: sc(7), owner: "o7", reserveBytes: 300, caps }),
          "full",
        );
        await l.release("idempotency", sc(3), "holder-a", N);
        assert.equal(
          await state(l, { scope: sc(7), owner: "o7", reserveBytes: 300, caps }),
          "claimed",
        );
      });

      it("still reserves reserveBytes against one owner's ownerBytes, whatever the total", async () => {
        const l = await make();
        const caps = { ...BIG, ownerBytes: 900, totalBytes: 100_000 };
        for (let i = 1; i <= 3; i++) {
          assert.equal(await state(l, { scope: sc(i), reserveBytes: 300, caps }), "claimed");
        }
        assert.equal(await state(l, { scope: sc(4), reserveBytes: 300, caps }), "full");
        assert.equal(
          await state(l, { scope: sc(5), owner: "bob", reserveBytes: 300, caps }),
          "claimed",
          "another owner has its own byte cap",
        );
      });

      // A stored result can outgrow its reservation, leaving the owner or the total past a cap a later claim is judged by.
      // A claim that reserves no bytes asks for none, so only the counts decide it (ADR 0029 section 1).
      it("decides a claim that reserves no bytes by the counts alone when the owner is past ownerBytes", async () => {
        const l = await make();
        assert.equal(await state(l, { scope: sc(1), reserveBytes: 100 }), "claimed");
        assert.equal(await putBody(l, sc(1), enc("x".repeat(1500)), BIG), true);
        const caps = { ...BIG, ownerBytes: 1000 };
        assert.equal(await state(l, { scope: sc(2), reserveBytes: 0, caps }), "claimed");
        assert.equal(await state(l, { scope: sc(3), reserveBytes: 1, caps }), "full");
      });

      it("decides a claim that reserves no bytes by the counts alone when the total is past totalBytes", async () => {
        const l = await make();
        assert.equal(await state(l, { scope: sc(1), reserveBytes: 100 }), "claimed");
        assert.equal(await putBody(l, sc(1), enc("x".repeat(1500)), BIG), true);
        const caps = { ...BIG, totalBytes: 1000 };
        assert.equal(
          await state(l, { scope: sc(2), owner: "bob", reserveBytes: 0, caps }),
          "claimed",
        );
        assert.equal(
          await state(l, { scope: sc(3), owner: "carol", reserveBytes: 1, caps }),
          "full",
        );
      });

      it("stores a result that fits the total and charges its real size, not the reservation", async () => {
        const l = await make();
        const caps = { ...BIG, totalBytes: 1000 };
        assert.equal(
          await state(l, { scope: sc(1), owner: "a", reserveBytes: 600, caps }),
          "claimed",
        );
        const body = enc("x".repeat(100));
        assert.equal(
          await l.accept(
            "idempotency",
            sc(1),
            "holder-a",
            N,
            N + DAY,
            caps,
            replay({ headers: [], body }),
          ),
          true,
        );
        const done = await l.claim(claimOf({ scope: sc(1), holder: "later", caps }));
        assert.equal(done.state, "done");
        assertBytes(done.state === "done" ? done.result?.body : undefined, body);
        // About 100 stored, so about 900 free: 850 fits and 950 does not.
        assert.equal(
          await state(l, { scope: sc(2), owner: "b", reserveBytes: 850, caps }),
          "claimed",
        );
        assert.equal(await state(l, { scope: sc(3), owner: "c", reserveBytes: 950, caps }), "full");
      });

      it("answers false when the result would take the stored total past totalBytes, and frees the key", async () => {
        const l = await make();
        const caps = { ...BIG, totalBytes: 1000 };
        assert.equal(
          await state(l, { scope: sc(1), owner: "a", reserveBytes: 600, caps }),
          "claimed",
        );
        assert.equal(
          await state(l, { scope: sc(2), owner: "b", reserveBytes: 600, caps }),
          "claimed",
          "both are in flight",
        );
        const body = enc("x".repeat(550));
        const accept = (scope: string) =>
          l.accept(
            "idempotency",
            scope,
            "holder-a",
            N,
            N + DAY,
            caps,
            replay({ headers: [], body }),
          );
        assert.equal(await accept(sc(1)), true, "about 550 stored");
        assert.equal(await accept(sc(2)), false, "about 1100 would be past the cap");
        assert.equal(
          await state(l, { scope: sc(2), owner: "b", holder: "retry", reserveBytes: 400, caps }),
          "claimed",
          "the key is free: no entry, done or in flight, is left behind",
        );
        await l.release("idempotency", sc(2), "retry", N);
        // The stored total stayed within the cap: about 450 free, not -100.
        assert.equal(await state(l, { scope: sc(3), owner: "c", reserveBytes: 500, caps }), "full");
        assert.equal(
          await state(l, { scope: sc(4), owner: "c", reserveBytes: 400, caps }),
          "claimed",
        );
      });

      it("releases the owner's byte reservation when accept refuses a result over the total", async () => {
        const l = await make();
        const caps = { ...BIG, ownerBytes: 700, totalBytes: 1000 };
        await l.claim(claimOf({ scope: sc(1), owner: "a", reserveBytes: 600, caps }));
        await l.claim(claimOf({ scope: sc(2), owner: "b", reserveBytes: 600, caps }));
        const body = enc("x".repeat(550));
        assert.equal(await putBody(l, sc(1), body, caps), true, "about 552 stored");
        assert.equal(await putBody(l, sc(2), body, caps), false, "about 1104 is past the total");
        // A leaked 600 would make 800 against owner b's 700; 552 + 200 still fits the total.
        assert.equal(
          await state(l, { scope: sc(3), owner: "b", reserveBytes: 200, caps }),
          "claimed",
          "owner b holds nothing now, so its 700 bytes are free",
        );
      });

      it("judges accept by the caps it is passed", async () => {
        const l = await make();
        await l.claim(claimOf({ scope: sc(1), owner: "a", reserveBytes: 100 }));
        await l.claim(claimOf({ scope: sc(2), owner: "b", reserveBytes: 100 }));
        const body = enc("x".repeat(500));
        const tight = { ...BIG, totalBytes: 300 };
        assert.equal(await putBody(l, sc(1), body, tight), false, "500 does not fit 300");
        assert.equal(
          await state(l, { scope: sc(1), owner: "a", holder: "retry" }),
          "claimed",
          "the refused accept freed the key",
        );
        assert.equal(await putBody(l, sc(2), body, BIG), true, "500 fits the large total");
      });

      it("stores nothing for a result-less accept, so it holds when stored results nearly fill the total", async () => {
        const l = await make();
        const caps = { ...BIG, totalBytes: 1000 };
        await l.claim(claimOf({ scope: sc(1), owner: "a", reserveBytes: 600, caps }));
        await l.claim(claimOf({ scope: sc(2), owner: "b", reserveBytes: 600, caps }));
        await putBody(l, sc(1), enc("x".repeat(950)), caps);
        assert.equal(await l.accept("idempotency", sc(2), "holder-a", N, N + DAY, caps), true);
        assert.equal((await l.claim(claimOf({ scope: sc(2), holder: "g", caps }))).state, "done");
      });

      it("accepts a result-less accept even when the stored total is already over the cap", async () => {
        const l = await make();
        await l.claim(claimOf({ scope: sc(1), owner: "a", reserveBytes: 100 }));
        await l.claim(claimOf({ scope: sc(2), owner: "b", reserveBytes: 100 }));
        assert.equal(await putBody(l, sc(1), enc("x".repeat(500)), BIG), true);
        const small = { ...BIG, totalBytes: 300 };
        assert.equal(
          await l.accept("idempotency", sc(2), "holder-a", N, N + DAY, small),
          true,
          "about 500 stored against 300: nothing new is stored, so nothing is refused",
        );
        assert.equal(
          (await l.claim(claimOf({ scope: sc(2), holder: "g", caps: small }))).state,
          "done",
        );
      });

      it("accepts a claim whose reserveBytes equals totalBytes on an empty ledger, and refuses one byte more", async () => {
        const l = await make();
        const caps = { ...BIG, totalBytes: 1000 };
        assert.equal(await state(l, { scope: sc(1), reserveBytes: 1000, caps }), "claimed");
        assert.equal(await state(l, { scope: sc(2), reserveBytes: 1001, caps }), "full");
      });

      it("stores a result that makes the stored total exactly totalBytes, and refuses one byte more", async () => {
        const caps = { ...BIG, totalBytes: 1000 };
        // The body plus the headers as JSON; no headers count as the 2 bytes of "[]".
        for (const [size, stored] of [
          [998, true],
          [999, false],
        ] as const) {
          const l = await make();
          await l.claim(claimOf({ scope: sc(1), reserveBytes: 10, caps }));
          assert.equal(
            await putBody(l, sc(1), enc("x".repeat(size)), caps),
            stored,
            `a result counted as ${size + 2} bytes against 1000`,
          );
        }
      });

      it("replaces the reservation with the stored result's size on accept", async () => {
        const l = await make();
        const caps = { ...BIG, ownerBytes: 1000 };
        await l.claim(claimOf({ scope: sc(1), reserveBytes: 900, caps }));
        assert.equal(await state(l, { scope: sc(2), reserveBytes: 900, caps }), "full");
        await l.accept(
          "idempotency",
          sc(1),
          "holder-a",
          N,
          N + DAY,
          caps,
          replay({ body: enc("x".repeat(50)) }),
        );
        assert.equal(
          await state(l, { scope: sc(2), reserveBytes: 900, caps }),
          "claimed",
          "the 900 reserved became about 50 stored",
        );
      });

      it("does not count an entry past retainUntil or a lapsed claim", async () => {
        const l = await make();
        const caps = { ...BIG, ownerCount: 2 };
        await l.claim(claimOf({ scope: sc(1), retainUntil: N + 1000, caps }));
        await l.claim(claimOf({ scope: sc(2), leaseUntil: N + 500, caps }));
        assert.equal(await state(l, { scope: sc(3), caps, now: N + 100 }), "full");
        assert.equal(
          await state(l, { scope: sc(3), caps, now: N + 1000 }),
          "claimed",
          "both earlier entries are absent by now",
        );
        assert.equal(await state(l, { scope: sc(4), caps, now: N + 1000 }), "claimed");
      });

      it("frees a place on release", async () => {
        const l = await make();
        const caps = { ...BIG, ownerCount: 1 };
        await l.claim(claimOf({ caps }));
        assert.equal(await state(l, { scope: sc(2), caps }), "full");
        await l.release("idempotency", sc(1), "holder-a", N);
        assert.equal(await state(l, { scope: sc(2), caps }), "claimed");
      });

      it("keeps a sequential caller at or below every cap across 40 claims", async () => {
        const l = await make();
        const caps = { ownerCount: 5, ownerBytes: 1000, totalCount: 8, totalBytes: 10_000 };
        let claimed = 0;
        for (let i = 0; i < 40; i++) {
          const a = await l.claim(
            claimOf({ scope: sc(1000 + i), owner: "o" + (i % 3), reserveBytes: 150, caps }),
          );
          if (a.state === "claimed") claimed++;
        }
        assert.equal(claimed, 8, "exactly totalCount live entries");
      });
    });

    // ADR 0029 section 1 as amended: a claim counts only live entries of its own kind against its own caps, so
    // one kind filling its caps never refuses the other.
    describe("caps per kind", () => {
      const KINDS = ["idempotency", "webhook"] as const;
      const other = (k: (typeof KINDS)[number]) =>
        k === "idempotency" ? "webhook" : "idempotency";
      for (const kind of KINDS) {
        const rest = other(kind);
        it(`a full ${kind} ownerCount does not refuse the owner's ${rest} claims`, async () => {
          const l = await make();
          const caps = { ...BIG, ownerCount: 1 };
          assert.equal(await state(l, { kind, scope: sc(1), caps }), "claimed");
          assert.equal(
            await state(l, { kind, scope: sc(2), caps }),
            "full",
            "the same-kind control",
          );
          assert.equal(await state(l, { kind: rest, scope: sc(3), caps }), "claimed");
          assert.equal(
            await state(l, { kind: rest, scope: sc(4), caps }),
            "full",
            "and it fills its own",
          );
        });

        it(`a full ${kind} totalCount does not refuse another owner's ${rest} claims`, async () => {
          const l = await make();
          const caps = { ...BIG, totalCount: 2 };
          assert.equal(await state(l, { kind, scope: sc(1), owner: "o1", caps }), "claimed");
          assert.equal(await state(l, { kind, scope: sc(2), owner: "o2", caps }), "claimed");
          assert.equal(await state(l, { kind, scope: sc(3), owner: "o3", caps }), "full");
          assert.equal(await state(l, { kind: rest, scope: sc(4), owner: "o4", caps }), "claimed");
        });

        it(`${kind} entries' bytes do not count against ${rest} byte caps`, async () => {
          const l = await make();
          const caps = { ...BIG, ownerBytes: 100, totalBytes: 100 };
          assert.equal(await state(l, { kind, scope: sc(1), reserveBytes: 100, caps }), "claimed");
          assert.equal(
            await state(l, { kind, scope: sc(2), reserveBytes: 1, caps }),
            "full",
            "control",
          );
          assert.equal(
            await state(l, { kind: rest, scope: sc(3), reserveBytes: 100, caps }),
            "claimed",
          );
        });

        it(`an accepted ${kind} entry still counts only against ${kind}`, async () => {
          const l = await make();
          const caps = { ...BIG, ownerCount: 1 };
          await l.claim(claimOf({ kind, scope: sc(1), caps }));
          assert.equal(await l.accept(kind, sc(1), "holder-a", N, N + DAY, caps, replay()), true);
          assert.equal(await state(l, { kind, scope: sc(2), caps }), "full");
          assert.equal(await state(l, { kind: rest, scope: sc(3), caps }), "claimed");
        });
      }
    });

    describe("charge", () => {
      it("counts one per true until the bound, then answers false and counts nothing", async () => {
        const l = await make();
        assert.equal(await l.charge("alice", 7, 3), true);
        assert.equal(await l.charge("alice", 7, 3), true);
        assert.equal(await l.charge("alice", 7, 3), true);
        assert.equal(await l.charge("alice", 7, 3), false);
        assert.equal(await l.charge("alice", 7, 3), false);
        assert.equal(await l.charge("alice", 7, 4), true, "a larger bound sees exactly 3 counted");
        assert.equal(await l.charge("alice", 7, 4), false);
      });

      it("keeps windows and owners apart", async () => {
        const l = await make();
        assert.equal(await l.charge("alice", 7, 1), true);
        assert.equal(await l.charge("alice", 7, 1), false);
        assert.equal(await l.charge("alice", 8, 1), true, "a new window");
        assert.equal(await l.charge("bob", 7, 1), true, "another owner");
      });

      it("a bound of 0 always answers false", async () => {
        const l = await make();
        assert.equal(await l.charge("alice", 7, 0), false);
      });

      it("has exactly bound winners among 16 concurrent charges", async () => {
        const l = await make();
        const r = await Promise.all(
          Array.from({ length: 16 }, () => Promise.resolve(l.charge("alice", 9, 5))),
        );
        assert.equal(r.filter((x) => x === true).length, 5);
      });

      it("shares nothing with claim entries", async () => {
        const l = await make();
        const caps = { ...BIG, ownerCount: 1 };
        assert.equal(await l.charge("alice", 1, 1), true);
        assert.equal(await state(l, { caps }), "claimed", "a charge is not a live entry");
      });
    });

    describe("sweep", () => {
      it("deletes at most limit expired entries and keeps live ones", async () => {
        const l = await make();
        if (l.sweep === undefined) return; // optional: correctness never depends on it
        for (let i = 1; i <= 3; i++) {
          await l.claim(claimOf({ scope: sc(i), retainUntil: N + 100 }));
        }
        await l.claim(claimOf({ scope: sc(9), retainUntil: N + DAY }));
        const first = await l.sweep(N + 1000, 2);
        assert.ok(Number.isInteger(first) && first <= 2, "at most limit, got " + first);
        const rest = await l.sweep(N + 1000, 100);
        assert.equal(first + rest, 3, "all three expired entries, and no more");
        assert.equal(
          await state(l, { scope: sc(9), holder: "b", now: N + 1000 }),
          "in-flight",
          "live kept",
        );
      });

      it("does not change what a claim answers", async () => {
        const l = await make();
        if (l.sweep === undefined) return;
        await l.claim(claimOf({ retainUntil: N + 100 }));
        await l.sweep(N + 1000, 100);
        assert.equal(await state(l, { holder: "b", now: N + 1000 }), "claimed");
      });
    });

    // A window stays open while fewer than two of its owner's windows are newer, so an instance whose clock lags by
    // under a window keeps charging the count the others see. Every answer is read through charge, since a ledger may
    // prune lazily.
    describe("charge windows", () => {
      const sweepAll = async (l: RequestLedger) => {
        await l.sweep?.(N, 1e6);
      };

      it("keeps the window one behind the newest, with its count, across a sweep", async () => {
        const l = await make();
        for (let i = 0; i < 3; i++) assert.equal(await l.charge("alice", 8, 3), true);
        assert.equal(await l.charge("alice", 9, 3), true);
        await sweepAll(l);
        assert.equal(await l.charge("alice", 8, 3), false, "window 8 still holds its 3");
      });

      it("answers false and counts nothing for a window with two newer ones, before and after a sweep", async () => {
        const l = await make();
        for (const w of [7, 8, 9]) assert.equal(await l.charge("alice", w, 5), true);
        assert.equal(await l.charge("alice", 7, 5), false, "two newer, before a sweep");
        assert.equal(await l.charge("alice", 3, 5), false, "a much older window with no row");
        await sweepAll(l);
        assert.equal(await l.charge("alice", 7, 5), false, "two newer, after a sweep");
        assert.equal(await l.charge("alice", 3, 5), false, "a much older window, after a sweep");
        assert.equal(await l.charge("alice", 8, 5), true, "the window one behind stays open");
      });

      it("closes windows per owner", async () => {
        const l = await make();
        assert.equal(await l.charge("bob", 1, 2), true);
        for (const w of [7, 8, 9]) assert.equal(await l.charge("alice", w, 2), true);
        await sweepAll(l);
        assert.equal(await l.charge("bob", 1, 2), true, "bob's window has no newer one");
        assert.equal(await l.charge("bob", 1, 2), false);
        assert.equal(await l.charge("alice", 8, 2), true, "alice's window one behind keeps its 1");
        assert.equal(await l.charge("alice", 8, 2), false);
      });

      it("ranks windows by order, not by distance", async () => {
        const l = await make();
        assert.equal(await l.charge("alice", 1, 3), true);
        assert.equal(await l.charge("alice", 5, 3), true);
        await sweepAll(l);
        assert.equal(await l.charge("alice", 1, 3), true, "one newer window, however far ahead");
        assert.equal(await l.charge("alice", 3, 3), true, "a window between has one newer");
        assert.equal(await l.charge("alice", 1, 3), false, "now two newer");
        assert.equal(await l.charge("alice", 3, 3), true, "still one newer");
      });

      it("sweeps at most limit and changes no answer", async () => {
        const l = await make();
        if (l.sweep === undefined) return;
        for (const o of ["alice", "bob"]) {
          for (let w = 1; w <= 5; w++) assert.equal(await l.charge(o, w, 5), true);
        }
        const n = await l.sweep(N, 1);
        assert.ok(Number.isInteger(n) && n <= 1, "at most limit, got " + n);
        for (const o of ["alice", "bob"]) {
          assert.equal(await l.charge(o, 4, 5), true, o + "'s window one behind is open");
        }
      });

      it("answers the same with a sweep after every call as with none, on a skewed sequence", async () => {
        const plain = await make();
        const swept = await make();
        const seq = [8, 8, 9, 8, 10, 9, 8, 11, 9, 10, 12, 10, 11, 12, 12, 13, 11, 13, 13, 12];
        const a: boolean[] = [];
        const b: boolean[] = [];
        for (const w of seq) {
          a.push(await plain.charge("alice", w, 2));
          b.push(await swept.charge("alice", w, 2));
          await sweepAll(swept);
        }
        assert.deepEqual(b, a);
      });
    });
  });
}
