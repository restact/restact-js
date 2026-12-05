// The admission ledger (#248): per-root-caller counts of verb calls and bytes, and a server-wide byte total.
// ADR 0023 section 8; issue #248 ruling C. The module is internal, so these tests drive it directly.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type CallerKey, callerKey, createAdmission } from "../src/admission.ts";
import type { Principal } from "../src/types.ts";

const principal = (sub: string | null, extra: Partial<Principal> = {}): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
  ...extra,
});
const keyOf = (sub: string | null, extra: Partial<Principal> = {}): CallerKey =>
  callerKey(principal(sub, extra), true);

const NONE = { calls: Infinity, bytes: Infinity };
type Opts = Partial<{
  maxBytes: number;
  caller: { calls: number; bytes: number };
  anonymous: { calls: number; bytes: number };
  graceMs: number;
  now: () => number;
}>;
const make = (o: Opts = {}) =>
  createAdmission({
    maxBytes: Infinity,
    caller: NONE,
    anonymous: NONE,
    graceMs: 50,
    now: () => 0,
    ...o,
  });
type Adm = ReturnType<typeof make>;
type Entered = ReturnType<ReturnType<Adm["tree"]>["enter"]>;

const frameOf = (r: Entered) => {
  assert.ok(
    !("by" in r),
    `expected the frame to be admitted, got a refusal by ${(r as { by: string }).by}`,
  );
  return r;
};
const refusedBy = (r: Entered) => {
  assert.ok("by" in r, "expected a refusal, got a frame");
  return r.by;
};
const callerOf = (sub = "alice") => keyOf(sub);

describe("admission ledger: counts and limits", () => {
  it("AD01 within the limits a frame is admitted and the key's calls, bytes and the total rise", () => {
    const adm = make({ maxBytes: 1000, caller: { calls: 3, bytes: 500 } });
    const k = callerOf();
    const t = adm.tree(k, 1000);
    frameOf(t.enter(100));
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 100 });
    frameOf(t.enter(50));
    assert.deepEqual(adm.usage(k), { calls: 2, bytes: 150 });
    assert.equal(adm.totalBytes(), 150);
  });

  it("AD01b a call or byte count exactly at the limit is admitted", () => {
    const adm = make({ caller: { calls: 2, bytes: 100 } });
    const t = adm.tree(callerOf(), 1000);
    frameOf(t.enter(60));
    frameOf(t.enter(40));
    assert.deepEqual(adm.usage(callerOf()), { calls: 2, bytes: 100 });
  });

  it("AD02 a call over the caller's calls limit is refused by the caller and counts nothing", () => {
    const adm = make({ caller: { calls: 3, bytes: 1e9 } });
    const k = callerOf();
    const t = adm.tree(k, 1000);
    for (let i = 0; i < 3; i++) frameOf(t.enter(10));
    assert.equal(refusedBy(t.enter(10)), "caller");
    assert.deepEqual(adm.usage(k), { calls: 3, bytes: 30 });
    assert.equal(adm.totalBytes(), 30);
  });

  it("AD02b another caller is not affected by the first one's limit", () => {
    const adm = make({ caller: { calls: 1, bytes: 1e9 } });
    frameOf(adm.tree(callerOf("alice"), 1000).enter(1));
    assert.equal(refusedBy(adm.tree(callerOf("alice"), 1000).enter(1)), "caller");
    frameOf(adm.tree(callerOf("bob"), 1000).enter(1));
  });

  it("AD03 bytes over the caller's share are refused by the caller; nothing is counted", () => {
    const adm = make({ maxBytes: 1e9, caller: { calls: 10, bytes: 100 } });
    const k = callerOf();
    const t = adm.tree(k, 1000);
    frameOf(t.enter(60));
    assert.equal(refusedBy(t.enter(41)), "caller");
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 60 });
    assert.equal(adm.totalBytes(), 60);
  });

  it("AD03b bytes over the server total are refused by the host; nothing is counted", () => {
    const adm = make({ maxBytes: 100, caller: { calls: 10, bytes: 1e9 } });
    const a = callerOf("alice");
    const b = callerOf("bob");
    frameOf(adm.tree(a, 1000).enter(60));
    assert.equal(refusedBy(adm.tree(b, 1000).enter(41)), "host");
    assert.deepEqual(adm.usage(b), { calls: 0, bytes: 0 });
    assert.equal(adm.totalBytes(), 60);
  });

  it("AD09 charge past the caller's bytes refuses by the caller and keeps the bytes already held", () => {
    const adm = make({ caller: { calls: 10, bytes: 100 } });
    const k = callerOf();
    const f = frameOf(adm.tree(k, 1000).enter(70));
    assert.equal(f.charge(31)?.by, "caller");
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 70 });
    assert.equal(f.charge(30), undefined);
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 100 });
  });

  it("AD09b charge past the server total refuses by the host and keeps the bytes already held", () => {
    const adm = make({ maxBytes: 100 });
    const f = frameOf(adm.tree(callerOf(), 1000).enter(70));
    assert.equal(f.charge(31)?.by, "host");
    assert.equal(adm.totalBytes(), 70);
    assert.equal(f.charge(30), undefined);
    assert.equal(adm.totalBytes(), 100);
  });

  it("AD09c a charged frame releases everything it was charged", () => {
    const adm = make();
    const k = callerOf();
    const f = frameOf(adm.tree(k, 1000).enter(10));
    f.charge(5);
    f.charge(7);
    f.release();
    assert.deepEqual(adm.usage(k), { calls: 0, bytes: 0 });
    assert.equal(adm.totalBytes(), 0);
  });

  it("AD10 an Infinity limit counts and never refuses", () => {
    const adm = make();
    const k = callerOf();
    const t = adm.tree(k, 1000);
    for (let i = 0; i < 200; i++) frameOf(t.enter(1_000_000));
    assert.deepEqual(adm.usage(k), { calls: 200, bytes: 200_000_000 });
    assert.equal(adm.totalBytes(), 200_000_000);
  });
});

describe("admission ledger: keys and trees", () => {
  it("AD04 every anonymous principal shares one entry, with its own limits", () => {
    const adm = make({ caller: { calls: 10, bytes: 1e9 }, anonymous: { calls: 2, bytes: 1e9 } });
    const a = keyOf(null, { roles: ["admin"] });
    const b = keyOf(null, { claims: new Map([["sub", "mallory"]]), scopes: ["x"] });
    frameOf(adm.tree(a, 1000).enter(1));
    frameOf(adm.tree(b, 1000).enter(1));
    assert.deepEqual(adm.usage(a), { calls: 2, bytes: 2 });
    assert.equal(refusedBy(adm.tree(a, 1000).enter(1)), "caller");
    assert.equal(refusedBy(adm.tree(b, 1000).enter(1)), "caller");
    // A verified caller is untouched by the anonymous bucket being full.
    frameOf(adm.tree(callerOf(), 1000).enter(1));
  });

  it("AD04b the anonymous bucket's byte limit is its own, not the verified callers'", () => {
    const adm = make({ caller: { calls: 10, bytes: 1000 }, anonymous: { calls: 10, bytes: 10 } });
    assert.equal(refusedBy(adm.tree(keyOf(null), 1000).enter(11)), "caller");
    frameOf(adm.tree(callerOf(), 1000).enter(11));
  });

  it("AD05 a composed frame counts against the root's key, not the verb owner's", () => {
    // The tree is opened with the root caller's key; a child frame (its verb owned by someone else) enters the same tree.
    const adm = make({ caller: { calls: 3, bytes: 1e9 } });
    const root = callerOf("alice");
    const owner = callerOf("bob");
    const t = adm.tree(root, 1000);
    frameOf(t.enter(10));
    frameOf(t.enter(20));
    assert.deepEqual(adm.usage(root), { calls: 2, bytes: 30 });
    assert.deepEqual(adm.usage(owner), { calls: 0, bytes: 0 });
  });

  it("AD05b two trees of one caller share that caller's limit", () => {
    const adm = make({ caller: { calls: 2, bytes: 1e9 } });
    const k = callerOf();
    frameOf(adm.tree(k, 1000).enter(1));
    frameOf(adm.tree(k, 1000).enter(1));
    assert.equal(refusedBy(adm.tree(k, 1000).enter(1)), "caller");
  });

  it("AD06 a tree whose root frame is released keeps its children counted until each releases", () => {
    // ADR 0023 section 8: a parent that dies or forges an outcome frees nothing early.
    const adm = make();
    const k = callerOf();
    const t = adm.tree(k, 1000);
    const root = frameOf(t.enter(10));
    const c1 = frameOf(t.enter(20));
    const c2 = frameOf(t.enter(30));
    root.release();
    assert.deepEqual(adm.usage(k), { calls: 2, bytes: 50 });
    c1.release();
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 30 });
    assert.equal(adm.totalBytes(), 30);
    c2.release();
    assert.deepEqual(adm.usage(k), { calls: 0, bytes: 0 });
  });

  it("AD07 a double release frees once, never goes negative and leaves other frames counted", () => {
    const adm = make();
    const k = callerOf();
    const t = adm.tree(k, 1000);
    const a = frameOf(t.enter(10));
    const b = frameOf(t.enter(20));
    a.release();
    a.release();
    a.release();
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 20 });
    assert.equal(adm.totalBytes(), 20);
    b.release();
    b.release();
    assert.deepEqual(adm.usage(k), { calls: 0, bytes: 0 });
    assert.equal(adm.totalBytes(), 0);
    assert.equal(adm.size(), 0);
  });

  it("AD07b a charge after release counts nothing", () => {
    const adm = make();
    const k = callerOf();
    const f = frameOf(adm.tree(k, 1000).enter(10));
    f.release();
    assert.ok(f.charge(500));
    assert.deepEqual(adm.usage(k), { calls: 0, bytes: 0 });
    assert.equal(adm.totalBytes(), 0);
    assert.equal(adm.size(), 0);
  });

  it("AD07c a key's entry is deleted at zero, so the map does not grow with callers", () => {
    const adm = make();
    const frames = [];
    for (let i = 0; i < 50; i++)
      frames.push(frameOf(adm.tree(callerOf(`user-${i}`), 1000).enter(1)));
    assert.equal(adm.size(), 50);
    for (const f of frames) f.release();
    assert.equal(adm.size(), 0);
  });

  it("AD07e a tree that released everything is dropped from the expiry order, and enters again", () => {
    const adm = make();
    const t = adm.tree(callerOf(), 1000);
    assert.equal(adm.trees(), 0);
    const f = frameOf(t.enter(1));
    const g = frameOf(t.enter(1));
    assert.equal(adm.trees(), 1);
    f.release();
    assert.equal(adm.trees(), 1);
    g.release();
    assert.equal(adm.trees(), 0);
    frameOf(t.enter(1));
    assert.equal(adm.trees(), 1);
  });

  it("AD17 a byte count that is not a non-negative safe integer is a RangeError and counts nothing", () => {
    const adm = make({ maxBytes: 100 });
    const k = callerOf();
    const f = frameOf(adm.tree(k, 1000).enter(10));
    for (const bad of [Number.NaN, undefined, -1, 1.5, 2 ** 53, Infinity, "5", null]) {
      assert.throws(() => adm.tree(k, 1000).enter(bad as number), RangeError, String(bad));
      assert.throws(() => adm.tree(null, 1000).enter(bad as number), RangeError, String(bad));
      assert.throws(() => f.charge(bad as number), RangeError, String(bad));
      assert.deepEqual(adm.usage(k), { calls: 1, bytes: 10 });
      assert.equal(adm.totalBytes(), 10);
    }
    // The limits still hold afterwards.
    assert.equal(refusedBy(adm.tree(k, 1000).enter(91)), "host");
    frameOf(adm.tree(k, 1000).enter(0));
  });

  it("AD18 a charge on a released frame is refused by the host and counts nothing", () => {
    const adm = make();
    const k = callerOf();
    const f = frameOf(adm.tree(k, 1000).enter(10));
    f.release();
    assert.equal(f.charge(5)?.by, "host");
    assert.deepEqual(adm.usage(k), { calls: 0, bytes: 0 });
    assert.equal(adm.totalBytes(), 0);
  });

  it("AD07d a refusal leaves no entry behind", () => {
    const adm = make({ caller: { calls: 1, bytes: 10 } });
    assert.equal(refusedBy(adm.tree(callerOf(), 1000).enter(11)), "caller");
    assert.equal(adm.size(), 0);
  });
});

describe("admission ledger: expiry", () => {
  const rig = () => {
    let t = 0;
    const adm = make({ caller: { calls: 2, bytes: 1e9 }, graceMs: 50, now: () => t });
    return {
      adm,
      at: (n: number) => {
        t = n;
      },
    };
  };

  it("AD08 past the deadline plus the grace, the next enter releases what a driver never released, once", () => {
    const { adm, at } = rig();
    const k = callerOf();
    const t = adm.tree(k, 1000);
    const f1 = frameOf(t.enter(10));
    frameOf(t.enter(20));
    at(1049);
    assert.equal(refusedBy(adm.tree(k, 5000).enter(1)), "caller", "still counted inside the grace");
    at(1051);
    const fresh = frameOf(adm.tree(k, 5000).enter(5));
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 5 });
    assert.equal(adm.totalBytes(), 5);
    // A late release of an expired frame frees nothing more.
    f1.release();
    f1.release();
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 5 });
    assert.equal(adm.totalBytes(), 5);
    fresh.release();
    assert.equal(adm.size(), 0);
  });

  it("AD08e a tree is expired strictly after its deadline plus the grace, not at it", () => {
    const { adm, at } = rig();
    const k = callerOf();
    frameOf(adm.tree(k, 1000).enter(10));
    frameOf(adm.tree(k, 5000).enter(10));
    at(1050);
    assert.equal(refusedBy(adm.tree(k, 5000).enter(1)), "caller");
    assert.deepEqual(adm.usage(k), { calls: 2, bytes: 20 });
    at(1051);
    frameOf(adm.tree(k, 5000).enter(1));
    assert.deepEqual(adm.usage(k), { calls: 2, bytes: 11 });
  });

  it("AD08f an expired tree that is entered again is refused by the host and counts nothing", () => {
    const { adm, at } = rig();
    const k = callerOf();
    const t = adm.tree(k, 1000);
    const f = frameOf(t.enter(10));
    f.release();
    at(1051);
    assert.equal(refusedBy(t.enter(1)), "host");
    const u = adm.tree(k, 1500);
    frameOf(u.enter(1));
    at(1551);
    assert.equal(refusedBy(u.enter(1)), "host");
    assert.deepEqual(adm.usage(k), { calls: 0, bytes: 0 });
    assert.equal(adm.totalBytes(), 0);
  });

  it("AD08g a tree emptied and entered again still expires", () => {
    const { adm, at } = rig();
    const k = callerOf();
    const t = adm.tree(k, 1000);
    frameOf(t.enter(10)).release();
    frameOf(t.enter(20));
    at(1051);
    frameOf(adm.tree(k, 5000).enter(1));
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 1 });
    assert.equal(adm.totalBytes(), 1);
    assert.equal(adm.trees(), 1);
  });

  it("AD19 a tree opened with no key is freed after its deadline plus the grace", () => {
    let now = 0;
    const adm = make({ maxBytes: 100, graceMs: 50, now: () => now });
    frameOf(adm.tree(null, 1000).enter(90));
    now = 1050;
    assert.equal(refusedBy(adm.tree(callerOf(), 5000).enter(50)), "host");
    now = 1051;
    frameOf(adm.tree(callerOf(), 5000).enter(50));
    assert.equal(adm.totalBytes(), 50);
    assert.equal(adm.trees(), 1);
  });

  it("AD20 a key that never returns does not hold the server total once expired", () => {
    let now = 0;
    const adm = make({ maxBytes: 100, graceMs: 50, now: () => now });
    frameOf(adm.tree(callerOf("alice"), 1000).enter(95));
    assert.equal(refusedBy(adm.tree(callerOf("bob"), 5000).enter(10)), "host");
    now = 1051;
    frameOf(adm.tree(callerOf("bob"), 5000).enter(10));
    assert.equal(adm.totalBytes(), 10);
    assert.deepEqual(adm.usage(callerOf("alice")), { calls: 0, bytes: 0 });
    assert.equal(adm.size(), 1);
  });

  it("AD21 the sweep releases an expired frame exactly once", () => {
    let now = 0;
    const adm = make({ maxBytes: 1000, graceMs: 50, now: () => now });
    const k = callerOf("alice");
    const f = frameOf(adm.tree(k, 1000).enter(40));
    const live = frameOf(adm.tree(k, 9000).enter(7));
    now = 1051;
    frameOf(adm.tree(callerOf("bob"), 9000).enter(1));
    assert.equal(adm.totalBytes(), 8);
    f.release();
    f.release();
    assert.equal(f.charge(1)?.by, "host");
    adm.tree(callerOf("carol"), 9000);
    assert.equal(adm.totalBytes(), 8);
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 7 });
    live.release();
    assert.deepEqual(adm.usage(k), { calls: 0, bytes: 0 });
  });

  it("AD08b a tree whose deadline has not passed is never expired", () => {
    const { adm, at } = rig();
    const k = callerOf();
    frameOf(adm.tree(k, 1_000_000).enter(10));
    at(500_000);
    frameOf(adm.tree(k, 1_000_000).enter(10));
    assert.deepEqual(adm.usage(k), { calls: 2, bytes: 20 });
  });

  it("AD08c a tree that released everything before its deadline has nothing left to expire", () => {
    const { adm, at } = rig();
    const k = callerOf();
    const t = adm.tree(k, 1000);
    frameOf(t.enter(10)).release();
    at(99_999);
    frameOf(adm.tree(k, 200_000).enter(7));
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 7 });
  });

  it("AD08d a charge on an expired, swept frame counts nothing", () => {
    const { adm, at } = rig();
    const k = callerOf();
    const f = frameOf(adm.tree(k, 1000).enter(10));
    at(1051);
    frameOf(adm.tree(k, 5000).enter(1));
    assert.equal(f.charge(500)?.by, "host");
    assert.deepEqual(adm.usage(k), { calls: 1, bytes: 1 });
  });
});

describe("admission ledger: the caller key", () => {
  const shares = (adm: Adm, a: CallerKey, b: CallerKey): boolean => {
    const f = frameOf(adm.tree(a, 1000).enter(1));
    const same = adm.usage(b).calls === 1;
    f.release();
    return same;
  };

  it("AD12 the same verified subject is the same key, and different subjects are different keys", () => {
    const adm = make();
    assert.ok(shares(adm, keyOf("alice"), keyOf("alice")));
    assert.ok(!shares(adm, keyOf("alice"), keyOf("bob")));
  });

  it("AD13 a verified subject named like the anonymous bucket is kept apart from it", () => {
    const adm = make();
    const anonymous = keyOf(null);
    // "a" is the anonymous bucket's own key value; "s:a" is what a verified subject "a" must not collapse to.
    for (const sub of [
      "a",
      "s:a",
      "anon",
      "anonymous",
      "Anonymous",
      "null",
      "",
      "*",
      "undefined",
    ]) {
      assert.ok(
        !shares(adm, keyOf(sub), anonymous),
        `sub ${JSON.stringify(sub)} must not share the anonymous bucket`,
      );
    }
    assert.ok(shares(adm, anonymous, keyOf(null)));
  });

  it("AD14 roles, groups, scopes and claims do not change the key; only the subject does", () => {
    const adm = make();
    const plain = keyOf("alice");
    const decorated = keyOf("alice", {
      roles: ["admin"],
      groups: ["g"],
      scopes: ["s"],
      claims: new Map([
        ["sub", "bob"],
        ["tenant", "other"],
      ]),
    });
    assert.ok(shares(adm, plain, decorated));
  });

  it("AD15 subjects that differ only in case, whitespace or a separator stay distinct", () => {
    const adm = make();
    const base = keyOf("alice");
    for (const sub of ["Alice", "alice ", " alice", "alice:", "a:lice", "alice\x00"]) {
      assert.ok(!shares(adm, base, keyOf(sub)), `${JSON.stringify(sub)}`);
    }
  });

  it("AD16 the key is a function of the principal alone: unaffected by a later change to the principal", () => {
    const adm = make();
    const p = principal("alice");
    const key = callerKey(p, true);
    const t = adm.tree(key, 1000);
    const root = frameOf(t.enter(1));
    // A tree holds the key it was opened with, so nothing later in the tree can re-key it.
    (p as { sub: string | null }).sub = "mallory";
    const child = frameOf(t.enter(1));
    assert.deepEqual(adm.usage(key), { calls: 2, bytes: 2 });
    assert.deepEqual(adm.usage(callerKey(principal("mallory"), true)), { calls: 0, bytes: 0 });
    assert.deepEqual(adm.usage(callerKey(principal("alice"), true)), { calls: 2, bytes: 2 });
    root.release();
    child.release();
    assert.equal(adm.size(), 0);
  });
});

describe("admission ledger: a seeded random sequence", () => {
  // mulberry32: a small deterministic generator, so a failure reproduces from its seed.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (const seed of [1, 2, 3, 0xc0ffee, 20261204]) {
    it(`AD11 sums stay equal to the live frames, seed ${seed}`, () => {
      const rand = rng(seed);
      const pick = (n: number) => Math.floor(rand() * n);
      const L = {
        maxBytes: 400,
        caller: { calls: 5, bytes: 150 },
        anonymous: { calls: 3, bytes: 90 },
      };
      const adm = make(L);
      const subs: (string | null)[] = ["a", "b", "c", null];
      type Live = {
        f: ReturnType<typeof frameOf>;
        sub: string | null;
        bytes: number;
        live: boolean;
      };
      const all: Live[] = [];
      const trees = new Map<string | null, ReturnType<Adm["tree"]>[]>();
      const limitOf = (s: string | null) => (s === null ? L.anonymous : L.caller);
      const sumFor = (s: string | null) => {
        const live = all.filter((x) => x.live && x.sub === s);
        return { calls: live.length, bytes: live.reduce((n, x) => n + x.bytes, 0) };
      };
      const total = () => all.filter((x) => x.live).reduce((n, x) => n + x.bytes, 0);

      for (let step = 0; step < 600; step++) {
        const op = pick(9);
        const s = subs[pick(subs.length)] as string | null;
        if (op < 4) {
          const bytes = pick(60);
          const list = trees.get(s) ?? [];
          if (list.length === 0 || rand() < 0.3) list.push(adm.tree(keyOf(s), 1_000_000));
          trees.set(s, list);
          const tree = list[pick(list.length)] as (typeof list)[number];
          const mine = sumFor(s);
          const lim = limitOf(s);
          const callerOver = mine.calls + 1 > lim.calls || mine.bytes + bytes > lim.bytes;
          const hostOver = total() + bytes > L.maxBytes;
          const r = tree.enter(bytes);
          if (!callerOver && !hostOver) {
            const f = frameOf(r);
            all.push({ f, sub: s, bytes, live: true });
          } else {
            const by = refusedBy(r);
            if (callerOver && !hostOver) assert.equal(by, "caller", `step ${step}`);
            if (hostOver && !callerOver) assert.equal(by, "host", `step ${step}`);
          }
        } else if (op < 6) {
          const live = all.filter((x) => x.live);
          const x = live[pick(live.length || 1)];
          if (x) {
            const more = pick(40);
            const lim = limitOf(x.sub);
            const callerOver = sumFor(x.sub).bytes + more > lim.bytes;
            const hostOver = total() + more > L.maxBytes;
            const r = x.f.charge(more);
            if (callerOver || hostOver)
              assert.ok(r, `step ${step}: a charge past a limit must refuse`);
            else {
              assert.equal(r, undefined, `step ${step}`);
              x.bytes += more;
            }
          }
        } else {
          const x = all[pick(all.length || 1)];
          if (x) {
            x.f.release();
            x.live = false;
          }
        }
        for (const sub of subs) {
          assert.deepEqual(
            adm.usage(keyOf(sub)),
            sumFor(sub),
            `step ${step} seed ${seed} key ${sub}`,
          );
        }
        assert.equal(adm.totalBytes(), total(), `step ${step} seed ${seed} total`);
      }
      for (const x of all) x.f.release();
      assert.equal(adm.totalBytes(), 0);
      assert.equal(adm.size(), 0);
    });
  }
});

describe("admission ledger: the deadline heap", () => {
  it("AD40 one enter that needs several expired trees freed is admitted once they are all swept", () => {
    let now = 0;
    const adm = make({ maxBytes: 100, graceMs: 5, now: () => now });
    const a = adm.tree(null, 10);
    const b = adm.tree(callerOf("bob"), 10);
    const c = adm.tree(callerOf("carol"), 20);
    frameOf(a.enter(40));
    frameOf(b.enter(40));
    frameOf(c.enter(20));
    assert.equal(adm.totalBytes(), 100);
    now = 100;
    const fresh = adm.tree(callerOf("dave"), 500);
    frameOf(fresh.enter(100));
    assert.equal(adm.totalBytes(), 100);
    assert.equal(adm.trees(), 1);
    assert.deepEqual(adm.usage(callerOf("bob")), { calls: 0, bytes: 0 });
    assert.deepEqual(adm.usage(callerOf("carol")), { calls: 0, bytes: 0 });
  });

  it("AD41 many expired trees are all freed by one charge", () => {
    let now = 0;
    const adm = make({ maxBytes: 1000, graceMs: 0, now: () => now });
    const live = frameOf(adm.tree(callerOf("live"), 10_000).enter(1));
    for (let i = 0; i < 9; i++) frameOf(adm.tree(callerOf(`k${i}`), 10 + (i % 3)).enter(10));
    assert.equal(adm.trees(), 10);
    now = 50;
    assert.equal(live.charge(1), undefined);
    assert.equal(adm.trees(), 1);
    assert.equal(adm.totalBytes(), 2);
  });

  it("AD42 a seeded model with distinct and equal deadlines, middle releases and an advancing clock agrees after every step", () => {
    // Enough seeds to reach a mid-heap release that needs an up-sift; 40 missed it.
    for (let seed = 1; seed <= 2000; seed++) {
      let s = seed * 2654435761;
      const rnd = (n: number): number => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
      };
      let now = 0;
      const grace = 5;
      const adm = make({ graceMs: grace, now: () => now });
      const subs: (string | null)[] = [null, "a", "b", "c"];
      type MF = { bytes: number; live: boolean; f: ReturnType<typeof frameOf> };
      type MT = { key: string | null; deadline: number; frames: MF[]; t: ReturnType<Adm["tree"]> };
      const model: MT[] = [];
      const sweep = (): void => {
        for (const t of model)
          if (now > t.deadline + grace) for (const f of t.frames) f.live = false;
      };
      const liveOf = (t: MT) => t.frames.filter((f) => f.live);
      for (let step = 0; step < 300; step++) {
        const op = rnd(10);
        const where = `seed ${seed} step ${step}`;
        if (op < 2) now += rnd(4) === 0 ? 20 + rnd(40) : rnd(4);
        if (op < 4 || model.length === 0) {
          // Deadlines on a coarse grid so several trees tie.
          const deadline = now + rnd(9) * 10 + (rnd(2) === 0 ? 0 : rnd(7));
          const sub = subs[rnd(subs.length)] as string | null;
          const t = adm.tree(sub === null ? null : keyOf(sub), deadline);
          model.push({ key: sub, deadline, frames: [], t });
        }
        const m = model[rnd(model.length)] as MT;
        if (op >= 4 && op < 7) {
          const bytes = rnd(50);
          sweep();
          const r = m.t.enter(bytes);
          if (now > m.deadline + grace) assert.equal(refusedBy(r), "host", where);
          else m.frames.push({ bytes, live: true, f: frameOf(r) });
        } else if (op >= 7 && op < 8) {
          const f = m.frames[rnd(m.frames.length || 1)];
          if (f) {
            sweep();
            const more = rnd(20);
            const r = f.f.charge(more);
            if (f.live) {
              assert.equal(r, undefined, where);
              f.bytes += more;
            } else assert.equal(refusedBy(r as never), "host", where);
          }
        } else if (op >= 8) {
          // A release from anywhere in the heap, not just the top.
          const all = model.flatMap((t) => liveOf(t));
          const f = all[rnd(all.length || 1)];
          if (f) {
            f.f.release();
            f.live = false;
          }
        }
        let total = 0;
        for (const t of model) for (const f of liveOf(t)) total += f.bytes;
        assert.equal(adm.totalBytes(), total, `${where} total`);
        for (const sub of subs.filter((x): x is string => x !== null)) {
          const mine = model.filter((t) => t.key === sub).flatMap(liveOf);
          assert.deepEqual(
            adm.usage(keyOf(sub)),
            { calls: mine.length, bytes: mine.reduce((n, f) => n + f.bytes, 0) },
            `${where} usage ${sub}`,
          );
        }
        assert.equal(
          adm.trees(),
          model.filter((t) => liveOf(t).length > 0).length,
          `${where} trees`,
        );
      }
    }
  });
});

describe("admission ledger: argument validation", () => {
  it("AD43 a deadline that is not a finite number is a RangeError", () => {
    const adm = make();
    for (const bad of [Number.NaN, Infinity, -Infinity])
      assert.throws(() => adm.tree(callerOf(), bad), RangeError, String(bad));
  });

  it("AD44 a grace that is not a non-negative safe integer is a RangeError", () => {
    for (const bad of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => make({ graceMs: bad }), RangeError, String(bad));
  });
});
