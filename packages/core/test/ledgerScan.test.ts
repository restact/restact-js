// memoryLedger keeps running totals, so a claim or an accept does not walk the entries held. Every answer is compared
// with a ledger that does walk them (ledger.helpers.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type LedgerClaim, type LedgerKind, memoryLedger } from "../src/index.ts";
import { scanLedger } from "./ledger.helpers.ts";

const OPEN = { ownerCount: 1e6, ownerBytes: 1e12, totalCount: 1e6, totalBytes: 1e12 };
const KINDS: LedgerKind[] = ["idempotency", "webhook"];

// A clock value that counts how often it is compared: a walk compares it once or more for each entry.
function clock() {
  const c = {
    n: 0,
    at(t: number) {
      const count = () => {
        c.n++;
        return t;
      };
      return { valueOf: count } as unknown as number;
    },
  };
  return c;
}
// The steps of every Map iterator while `f` runs, so a walk that never reads the clock is counted too.
function mapSteps(f: () => void) {
  const proto = Object.getPrototypeOf(new Map().values()) as { next: () => unknown };
  const { next } = proto;
  let n = 0;
  proto.next = function (this: unknown) {
    n++;
    return next.call(this);
  };
  try {
    f();
  } finally {
    proto.next = next;
  }
  return n;
}
const claimOf = (i: number, now: number, over: Partial<LedgerClaim> = {}): LedgerClaim => ({
  kind: "idempotency",
  scope: `s${i}`,
  owner: `o${i % 7}`,
  holder: "h",
  now,
  leaseUntil: 1e6,
  retainUntil: 1e9,
  reserveBytes: 10,
  caps: OPEN,
  ...over,
});
const body = (n: number) => ({
  status: 200,
  headers: [] as [string, string][],
  body: new Uint8Array(n),
});

describe("the work of one memoryLedger call does not grow with the entries held", () => {
  const N = 2000;
  const MOST = 8; // comparisons with the clock in one call that drops nothing

  it("claims, accepts and releases", () => {
    const l = memoryLedger();
    const c = clock();
    const cost = (f: () => unknown) => {
      const was = c.n;
      f();
      return c.n - was;
    };
    let most = 0;
    const steps = mapSteps(() => {
      for (let i = 0; i < N; i++) {
        most = Math.max(
          most,
          cost(() => l.claim(claimOf(i, c.at(1)))),
          cost(() => l.accept("idempotency", `s${i}`, "h", c.at(1), 1e9, OPEN, body(3))),
          cost(() => l.claim(claimOf(N + i, c.at(1)))),
          cost(() => l.release("idempotency", `s${N + i}`, "h", c.at(1))),
        );
      }
    });
    assert.ok(steps <= N, `${4 * N} calls took ${steps} steps over a map`);
    assert.ok(most <= MOST, `one call compared the clock ${most} times`);
  });

  it("a claim where one entry expires at each step, and one refused by a cap", () => {
    const l = memoryLedger();
    const c = clock();
    for (let i = 0; i < N; i++) l.claim(claimOf(i, 0, { retainUntil: i + 1 }));
    c.n = 0;
    for (let i = 0; i < N; i++) {
      const over = { retainUntil: N + i + 1, caps: { ...OPEN, totalCount: N } };
      assert.equal(
        (l.claim(claimOf(N + i, c.at(i + 1), over)) as { state: string }).state,
        "claimed",
      );
      const full = l.claim(claimOf(3 * N, c.at(i + 1), over)) as { state: string };
      assert.equal(full.state, "full");
    }
    assert.ok(c.n <= N * 2 * MOST, `${2 * N} claims compared the clock ${c.n} times`);
  });
});

describe("memoryLedger answers as a ledger that walks its entries", () => {
  // A small deterministic generator, so a failure names the seed that repeats it.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };

  it("over random sequences: a clock that goes back, equal bounds, lapsed leases, both kinds", () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      const int = (n: number) => Math.floor(r() * n);
      const [l, o] = [memoryLedger(), scanLedger()];
      const spread = 1 + int(12);
      let now = 20;
      for (let step = 0; step < 250; step++) {
        now += r() < 0.15 ? -int(6) : int(3);
        const kind = KINDS[int(2)] as LedgerKind;
        const scope = `s${int(4 + spread * 2)}`;
        const holder = `h${int(2)}`;
        const until = () => (r() < 0.05 ? Number.POSITIVE_INFINITY : now + int(spread * 3) - 1);
        const caps = {
          ownerCount: 1 + int(8),
          ownerBytes: 5 + int(60),
          totalCount: 1 + int(16),
          totalBytes: 5 + int(90),
        };
        const op = r();
        let name: string;
        let pair: unknown[];
        if (op < 0.5) {
          const c: LedgerClaim = {
            kind,
            scope,
            holder,
            now,
            caps,
            owner: `o${int(3)}`,
            leaseUntil: until(),
            retainUntil: until(),
            reserveBytes: r() < 0.3 ? 0 : 1 + int(15),
            ...(r() < 0.5 ? { fingerprint: `f${int(2)}` } : {}),
          };
          pair = [l.claim(c), o.claim(c)];
          name = `claim ${(pair[1] as { state: string }).state}`;
        } else if (op < 0.8) {
          const result =
            r() < 0.3
              ? undefined
              : { ...body(int(20)), headers: r() < 0.5 ? [] : [["x", "\u{e9}"]] };
          const a = [kind, scope, holder, now, until(), caps, result] as Parameters<
            typeof l.accept
          >;
          pair = [l.accept(...a), o.accept(...a)];
          name = `accept ${pair[1]}`;
        } else if (op < 0.9) {
          pair = [l.release(kind, scope, holder, now), o.release(kind, scope, holder, now)];
          name = `release ${pair[1]}`;
        } else {
          const limit = r() < 0.2 ? 1e6 : int(4);
          pair = [l.sweep?.(now, limit), o.sweep(now, limit)];
          name = `sweep ${(pair[1] as number) > 0}`;
        }
        seen.set(name, (seen.get(name) ?? 0) + 1);
        assert.deepEqual(pair[0], pair[1], `seed ${seed}, step ${step}: ${name}`);
      }
      // What is left, one at a time: the order too must be the same.
      for (let t = 0; t < 80; t++) {
        const c = claimOf(0, now + t - 5, {
          scope: `s${t % 28}`,
          caps: { ...OPEN, totalCount: 1 },
        });
        assert.deepEqual(
          l.sweep?.(now + t - 5, 1),
          o.sweep(now + t - 5, 1),
          `seed ${seed}, end ${t}`,
        );
        assert.deepEqual(l.claim(c), o.claim(c), `seed ${seed}, end ${t}`);
      }
    }
    for (const name of [
      ...["claimed", "in-flight", "done", "mismatch", "full"].map((s) => `claim ${s}`),
      ...["accept", "release", "sweep"].flatMap((s) => [`${s} true`, `${s} false`]),
    ]) {
      assert.ok((seen.get(name) ?? 0) > 100, `the sequences reach "${name}": ${seen.get(name)}`);
    }
  });
});
