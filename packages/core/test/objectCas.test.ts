// ADR 0013 section 8 (#43): `setAtIf`, the per-property compare-and-set, and its one security rule: where the caller
// may not read the object, `expected` is never compared. Stub runner over a real core and `memoryStore()`, then the
// real js_runner.wasm on the pool and in process.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore, Stored } from "../src/index.ts";
import { rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putRaw, verbProblem } from "./invoke.helpers.ts";
import {
  asyncStore,
  fail,
  json,
  losing,
  moving,
  type Obj,
  objectRig,
  refusal,
  run,
  seed,
  text,
} from "./object.helpers.ts";

type Val = { tag: string; val: string };
const BOX = { read: ["owner"], write: ["public"] }; // a drop box: anyone writes, only the owner reads
const HIDDEN = { read: ["owner"], write: ["owner"] };
const OPEN = { read: ["public"], write: ["public"] };
const NO_WRITE = { read: ["public"], write: ["owner"] };

const puts = (r: { spy: { calls: string[] } }) =>
  r.spy.calls.filter((c) => c === "putObject").length;
const members = async (r: { inner: ObjectStore }, path = "/x/y") =>
  (await r.inner.getObject(path))?.members;
// `expected` none is undefined, as jco lowers option<property-value>.
const cas = (o: Obj, at: string, name: string, v: Val, exp?: Val) =>
  refusal(() => o.setAtIf?.(at, name, v, exp));
const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};
// The same change as `rewrite`, synchronous, for a store hook that runs inside a lost race.
const change = (over: Partial<Pick<Stored, "members" | "policy">>) => (i: ObjectStore) => {
  const o = i.getObject("/x/y") as Stored;
  const { version, ...rest } = o;
  i.putObject?.("/x/y", { ...rest, ...over }, version);
};

describe("a non-reader never has `expected` compared (section 8, #43)", () => {
  // Stored `x`; bob may write and not read. A match, a mismatch and none must be told apart by nothing.
  const expecteds: [string, Val | undefined][] = [
    ["the stored value", text("x")],
    ["a wrong value", text("y")],
    ["none", undefined],
  ];
  for (const [what, exp] of expecteds) {
    it(`a drop-box writer's expected ${what} is precondition-failed, the value stays, and no member is read`, async () => {
      const r = objectRig();
      await seed(r.inner, "/x/y", { owner: "carol", policy: BOX, members: { n: "x" } });
      r.use((o) => cas(o, "x/y", "n", text("z"), exp));
      await put(r, "z:v");
      r.spy.calls.length = 0;
      const res = await run(r, "z:v", "bob");
      assert.deepEqual(
        [res.status, (res.out as { code: string }).code],
        [200, "precondition-failed"],
      );
      assert.deepEqual(await members(r), { n: "x" });
      assert.ok(
        r.spy.calls.includes("getAccess"),
        "the access read happened (the intercept fired)",
      );
      assert.ok(!r.spy.calls.includes("getObject"), "the stored members are never read");
      assert.equal(puts(r), 0);
    });
  }

  it("on a store with no getAccess the access read is the only read: one getObject", async () => {
    const r = objectRig({ objects: ({ getAccess: _g, ...rest }) => rest });
    await seed(r.inner, "/x/y", { owner: "carol", policy: BOX, members: { n: "x" } });
    r.use((o) => cas(o, "x/y", "n", text("z"), text("x")));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const res = await run(r, "z:v", "bob");
    assert.equal((res.out as { code: string }).code, "precondition-failed");
    assert.deepEqual(r.spy.calls, ["getObject"]);
    assert.deepEqual(await members(r), { n: "x" });
  });

  it("a non-reader's refusal and a reader's mismatch are one sentence, and none names the path or the name", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/zzpath", { owner: "carol", policy: BOX, members: { zzname: "x" } });
    await seed(r.inner, "/x/open", { owner: "carol", policy: OPEN, members: { zzname: "x" } });
    r.use(async (o) => [
      await cas(o, "x/zzpath", "zzname", text("z"), text("x")),
      await cas(o, "x/open", "zzname", text("z"), text("nope")),
    ]);
    await put(r, "z:v");
    const [a, b] = (await run(r, "z:v", "bob")).out as { code: string; message: string }[];
    assert.deepEqual([a?.code, b?.code], ["precondition-failed", "precondition-failed"]);
    assert.equal(a?.message, b?.message);
    assert.doesNotMatch(`${a?.message}${b?.message}`, /zz/);
  });

  it("uncaught it is 412 precondition-failed with the problem body, and the object is unchanged", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { owner: "carol", policy: BOX, members: { n: "x" } });
    r.use((o) => o.setAtIf?.("x/y", "n", text("z"), text("x")));
    await put(r, "z:v");
    const body = await assertProblem(
      await r.call("POST", "/z:v", { as: "bob", body: "x" }),
      412,
      "precondition-failed",
    );
    assert.doesNotMatch(JSON.stringify(body), /x\/y/);
    assert.deepEqual(await members(r), { n: "x" });
  });
});

describe("a member acl that hides the property is the same rule (ADR 0017 section 7 step 10, #43 b)", () => {
  // The object is open to all; only the member `n` is unreadable to bob, who may write it.
  const decls = [
    { pattern: "x", name: "n", acl: { read: ["owner", "sub:carol"], write: ["public"] } },
  ];
  const expecteds: [string, Val | undefined][] = [
    ["the stored value", text("x")],
    ["a wrong value", text("y")],
    ["none", undefined],
  ];
  const setup = async () => {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: { n: "x", m: "x" } });
    return r;
  };

  for (const [what, exp] of expecteds) {
    it(`bob's expected ${what} is precondition-failed and the value stays`, async () => {
      const r = await setup();
      r.use((o) => cas(o, "x/y", "n", text("z"), exp));
      await put(r, "z:v");
      r.spy.calls.length = 0;
      const res = await run(r, "z:v", "bob");
      assert.equal((res.out as { code: string }).code, "precondition-failed");
      assert.deepEqual(await members(r), { n: "x", m: "x" });
      assert.equal(puts(r), 0);
      assert.ok(r.spy.calls.length > 0, "the store was reached (the intercept fired)");
      // the gate sits on the access read, before any member is read, so the three cases cost the same
      assert.ok(r.spy.calls.includes("getAccess"));
      assert.ok(!r.spy.calls.includes("getObject"), "no member is read before the gate");
    });
  }

  it("write authority comes first: a writer refused by the object policy gets forbidden, not precondition-failed", async () => {
    // bob may read the object (public) and not write it (owner); the member acl also hides `n` from him.
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/x/y", { owner: "alice", policy: NO_WRITE, members: { n: "x" } });
    r.use((o) => cas(o, "x/y", "n", text("z"), text("x")));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const res = await run(r, "z:v", "bob");
    assert.equal((res.out as { code: string }).code, "forbidden");
    assert.deepEqual(await members(r), { n: "x" });
    assert.equal(puts(r), 0);
    assert.ok(r.spy.calls.length > 0, "the store was reached (the intercept fired)");
  });

  it("the hidden-member refusal and a reader's mismatch on another member are one sentence", async () => {
    const r = await setup();
    r.use(async (o) => [
      await cas(o, "x/y", "n", text("z"), text("x")),
      await cas(o, "x/y", "m", text("z"), text("nope")),
    ]);
    await put(r, "z:v");
    const [a, b] = (await run(r, "z:v", "bob")).out as { code: string; message: string }[];
    assert.deepEqual([a?.code, b?.code], ["precondition-failed", "precondition-failed"]);
    assert.equal(a?.message, b?.message);
  });

  for (const who of ["alice", "carol"]) {
    it(`${who}, whom the read acl admits, gets the normal comparison`, async () => {
      const r = await setup();
      r.use(async (o) => [
        (await cas(o, "x/y", "n", text("z"), text("y"))).code,
        (await cas(o, "x/y", "n", text("z"))).code,
        (await cas(o, "x/y", "n", text("z"), text("x"))).code,
      ]);
      await put(r, "z:v");
      assert.deepEqual((await run(r, "z:v", who)).out, [
        "precondition-failed",
        "precondition-failed",
        "ok",
      ]);
      assert.deepEqual(await members(r), { n: "z", m: "x" });
    });
  }
});

describe("a set final property that bob may write and not read (ADR 0017 section 7 steps 10 and 13, #43 a)", () => {
  const decls = [
    { pattern: "x", name: "n", final: true, acl: { read: ["owner"], write: ["public"] } },
  ];
  const expecteds: [string, Val | undefined][] = [
    ["the stored value", text("x")],
    ["a wrong value", text("y")],
    ["none", undefined],
  ];
  const setup = async () => {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: { n: "x" } });
    return r;
  };

  it("bob's expected equal, wrong and none are each precondition-failed, never property-final, and the frame goes on", async () => {
    const r = await setup();
    r.use(async (o) => [
      (await cas(o, "x/y", "n", text("z"), text("x"))).code,
      (await cas(o, "x/y", "n", text("z"), text("y"))).code,
      (await cas(o, "x/y", "n", text("z"))).code,
    ]);
    await put(r, "z:v");
    const res = await run(r, "z:v", "bob");
    assert.deepEqual(res.out, Array(3).fill("precondition-failed"));
    assert.deepEqual(await members(r), { n: "x" });
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("alice, who may read, gets property-final for a match, ending the frame, and nothing changes", async () => {
    const r = await setup();
    r.use((o) => cas(o, "x/y", "n", text("z"), text("x")));
    await put(r, "z:v");
    await verbProblem((await run(r, "z:v", "alice")).res, 409, "property-final", ":v");
    assert.deepEqual(await members(r), { n: "x" });
  });

  for (const [what, exp] of expecteds.slice(1)) {
    it(`alice's expected ${what} is precondition-failed: the comparison comes before final`, async () => {
      const r = await setup();
      r.use((o) => cas(o, "x/y", "n", text("z"), exp));
      await put(r, "z:v");
      const res = await run(r, "z:v", "alice");
      assert.deepEqual(
        [res.status, (res.out as { code: string }).code],
        [200, "precondition-failed"],
      );
      assert.deepEqual(await members(r), { n: "x" });
    });
  }
});

describe("write authority is decided before the rule (section 6 steps 9 and 10)", () => {
  const cases = [
    ["neither read nor write", HIDDEN, "not-found"],
    ["read without write", NO_WRITE, "forbidden"],
  ] as const;
  for (const [name, policy, plain] of cases) {
    for (const [what, exp] of [
      ["a match", text("x")],
      ["a mismatch", text("y")],
      ["none", undefined],
    ] as const) {
      // A free path's empty state never matches an expected that is set (core non-reader).
      const want = policy === HIDDEN && exp ? "precondition-failed" : plain;
      it(`a caller with ${name} gets ${want} for ${what}, as set does, with no member read`, async () => {
        const r = objectRig();
        await seed(r.inner, "/x/y", { owner: "carol", policy, members: { n: "x" } });
        r.use((o) => cas(o, "x/y", "n", text("z"), exp));
        await put(r, "z:v");
        r.spy.calls.length = 0;
        const res = await run(r, "z:v", "bob");
        assert.deepEqual([res.status, (res.out as { code: string }).code], [200, want]);
        assert.deepEqual(await members(r), { n: "x" });
        assert.ok(r.spy.calls.includes("getAccess"));
        assert.ok(!r.spy.calls.includes("getObject"));
        assert.equal(puts(r), 0);
      });
    }
  }
});

describe("a non-reader without write gets the answer the same call gets at a free path (core non-reader)", () => {
  const CAP = 20;
  const bad = `{${"x".repeat(CAP * 2)}`; // raw text over the cap, never parsed
  const wide = text("v".repeat(19)); // fits the cap alone, not inside {"s":"..."}
  const long = text("v".repeat(25));
  // [what, the call at `at`, what a free path answers: "same" is an error both callers get, "ok" is a success there]
  const calls: [string, (o: Obj, at: string) => unknown, "same" | "ok"][] = [
    [
      "setAtIf with a matching expected",
      (o, at) => o.setAtIf?.(at, "n", text("z"), text("x")),
      "same",
    ],
    [
      "setAtIf with a wrong expected",
      (o, at) => o.setAtIf?.(at, "n", text("z"), text("y")),
      "same",
    ],
    ["setAtIf with none and a small value", (o, at) => o.setAtIf?.(at, "n", text("z")), "ok"],
    ["setAtIf with none and a long value", (o, at) => o.setAtIf?.(at, "n", long), "same"],
    // A set expected is a mismatch before the size is looked at, at both paths.
    [
      "setAtIf with a set expected and a long value",
      (o, at) => o.setAtIf?.(at, "n", long, text("x")),
      "same",
    ],
    [
      "setAtIf with none and a value that fits only alone",
      (o, at) => o.setAtIf?.(at, "n", wide),
      "same",
    ],
    [
      "setAtIf with none and an over-cap non-JSON",
      (o, at) => o.setAtIf?.(at, "n", json(bad)),
      "same",
    ],
    ["setAt of a small value", (o, at) => o.setAt?.(at, "n", text("z")), "ok"],
    ["setAt of a long value", (o, at) => o.setAt?.(at, "n", long), "same"],
    ["setAt of a value that fits only alone", (o, at) => o.setAt?.(at, "n", wide), "same"],
    ["setAt of an over-cap non-JSON", (o, at) => o.setAt?.(at, "n", json(bad)), "same"],
    ["set of a small value", (o) => o.set?.("n", text("z")), "ok"],
    ["set of a long value", (o) => o.set?.("n", long), "same"],
    ["set of a value that fits only alone", (o) => o.set?.("n", wide), "same"],
    ["set of an over-cap name", (o) => o.set?.("n".repeat(25), text("z")), "same"],
  ];
  for (const [what, call, free] of calls) {
    it(`${what}: bob at a hidden object gets ${free === "ok" ? "not-found" : "carol's free-path error"}, code and message`, async () => {
      const r = objectRig({ maxObjectBytes: CAP });
      await seed(r.inner, "/x/y", { owner: "carol", policy: HIDDEN, members: { n: "x" } });
      let at = "x/y";
      r.use((o) => refusal(() => call(o, at)));
      await putRaw(r, "x/y:v");
      await putRaw(r, "x/free:v");
      r.spy.calls.length = 0;
      const hidden = (await run(r, "x/y:v", "bob")).out as { code: string; message: string };
      assert.ok(!r.spy.calls.includes("getObject"), "no stored member is read");
      at = "x/free";
      const open = (await run(r, "x/free:v", "carol")).out as { code: string; message: string };
      if (free === "ok") {
        assert.equal(open.code, "ok");
        assert.equal(hidden.code, "not-found");
      } else {
        assert.notEqual(open.code, "ok");
        assert.deepEqual(hidden, open);
      }
      assert.deepEqual(await members(r), { n: "x" });
    });
  }
});

describe("the free-path answer counts the frame's buffer as the free path would (core non-reader)", () => {
  // CAP 20: `{"a":"1"}` is 9 bytes; adding "12345" under a second name makes 21, alone it is 13.
  it("set counts the buffer, setAtIf does not: a hidden bound path answers as its free twin", async () => {
    const r = objectRig({ maxObjectBytes: 20 });
    const seen: Record<string, string[]> = {};
    const go = (who: string, hide: boolean) => {
      r.use(async (o) => {
        const got: string[] = [];
        await o.set?.("a", text("1"));
        if (hide) {
          await seed(r.inner, "/x/y", { owner: "carol", policy: HIDDEN, members: { n: "x" } });
        }
        got.push((await refusal(() => o.set?.("b", text("12345")))).code);
        got.push(
          (await refusal(() => o.setAtIf?.(hide ? "x/y" : "x/free", "c", text("12345")))).code,
        );
        seen[who] = got;
        return "x";
      });
    };
    await putRaw(r, "x/y:v");
    await putRaw(r, "x/free:v");
    go("hidden", true);
    await run(r, "x/y:v", "bob"); // the commit may be refused; the answers above are what is pinned
    go("free", false);
    await run(r, "x/free:v", "carol");
    assert.deepEqual(seen.free, ["object-too-large", "ok"]);
    assert.deepEqual(seen.hidden, ["object-too-large", "not-found"]);
  });
});

describe("an expected over the cap is never parsed and never matches (section 8)", () => {
  // `"x"` padded past the cap: its compact form equals the stored `x`, and the raw text is still refused.
  const NEVER = json(`"x"${" ".repeat(60)}`);
  // [who, policy, what bob gets]
  const rows = [
    ["a drop-box writer", BOX, "precondition-failed"],
    ["a reader without write", NO_WRITE, "forbidden"],
    ["a caller who may neither read nor write", HIDDEN, "precondition-failed"],
    ["a reader with write", OPEN, "precondition-failed"],
  ] as const;
  for (const [who, policy, want] of rows) {
    it(`${who} gets ${want}, nothing is written${policy === BOX ? " and no getObject runs" : ""}`, async () => {
      const r = objectRig({ maxObjectBytes: 40 });
      await seed(r.inner, "/x/y", { owner: "carol", policy, members: { n: "x" } });
      r.use((o) => cas(o, "x/y", "n", text("z"), NEVER));
      await putRaw(r, "z:v");
      r.spy.calls.length = 0;
      const res = await run(r, "z:v", "bob");
      assert.deepEqual([res.status, (res.out as { code: string }).code], [200, want]);
      if (policy === BOX) assert.ok(!r.spy.calls.includes("getObject"));
      assert.equal(puts(r), 0);
      assert.deepEqual(await members(r), { n: "x" });
    });
  }
});

describe("no object at the path (section 8)", () => {
  it("expected none creates the object owned by the caller at the call, and a second call fails", async () => {
    const r = objectRig();
    let mid: unknown = "unset";
    r.use(async (o) => {
      const first = await cas(o, "x/y", "n", text("z"));
      mid = (await r.inner.getObject("/x/y"))?.members;
      const second = await cas(o, "x/y", "n", text("again"));
      return [first.code, second.code];
    });
    await put(r, "z:v");
    const res = await run(r, "z:v", "bob");
    assert.deepEqual(res.out, ["ok", "precondition-failed"]);
    assert.deepEqual(mid, { n: "z" }, "committed at the call, not at return");
    const s = await r.inner.getObject("/x/y");
    assert.equal(s?.owner, "bob");
    assert.equal(s?.policy, undefined);
    assert.deepEqual(s?.members, { n: "z" });
  });

  it("a non-none expected at a free path is a mismatch: precondition-failed and nothing is created", async () => {
    const r = objectRig();
    r.use((o) => cas(o, "x/y", "n", text("z"), text("x")));
    await put(r, "z:v");
    const res = await run(r, "z:v", "bob");
    assert.equal((res.out as { code: string }).code, "precondition-failed");
    assert.equal(await members(r), undefined);
  });
});

describe("a reader gets an ordinary compare-and-set (section 8)", () => {
  // [stored, what the verb sends as expected, the result, members after]
  const table: [string, unknown, Val | undefined, "ok" | "precondition-failed"][] = [
    ["a matching string", "x", text("x"), "ok"],
    ["a wrong string", "x", text("y"), "precondition-failed"],
    ["none against a set property", "x", undefined, "precondition-failed"],
    ["none against an unset property", undefined, undefined, "ok"],
    ["a value against an unset property", undefined, text("x"), "precondition-failed"],
    ["json 5 against stored string 5", "5", json("5"), "precondition-failed"],
    ["text 5 against stored number 5", 5, text("5"), "precondition-failed"],
    ["json 5.0 against stored 5", 5, json("5.0"), "ok"],
    ["json in another key order", { b: 1, a: 2 }, json('{"a":2,"b":1}'), "ok"],
    ["json string against stored text", "x", json('"x"'), "ok"],
  ];
  for (const [what, stored, exp, want] of table) {
    it(`${what} is ${want}${want === "ok" ? " and writes" : " and writes nothing"}`, async () => {
      const r = objectRig();
      const seeded = stored === undefined ? { other: 1 } : { n: stored };
      await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: seeded as never });
      r.use((o) => cas(o, "x/y", "n", text("new"), exp));
      await put(r, "z:v");
      r.spy.calls.length = 0;
      const res = await run(r, "z:v", "bob");
      assert.equal((res.out as { code: string }).code, want);
      assert.deepEqual(await members(r), want === "ok" ? { ...seeded, n: "new" } : seeded);
      assert.equal(puts(r), want === "ok" ? 1 : 0);
    });
  }

  it("the owner who may read compares too (alice, no policy)", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { members: { n: "x" } });
    r.use(async (o) => [
      (await cas(o, "x/y", "n", text("1"), text("y"))).code,
      (await cas(o, "x/y", "n", text("2"), text("x"))).code,
    ]);
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "alice")).out, ["precondition-failed", "ok"]);
    assert.deepEqual(await members(r), { n: "2" });
  });
});

describe("the size cap comes after the rule and the comparison (section 6 steps 10, 12, 13)", () => {
  // `{"n":"x"}` is 9 bytes; a value of 35 fits the cap by itself and not with the object, one of 100 is over the cap alone.
  for (const len of [35, 100]) {
    const over = text("v".repeat(len));
    it(`value of ${len}: a non-reader-writer gets precondition-failed, a reader matching object-too-large, mismatching precondition-failed`, async () => {
      const r = objectRig({ maxObjectBytes: 40 });
      await seed(r.inner, "/x/box", { owner: "carol", policy: BOX, members: { n: "x" } });
      await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: { n: "x" } });
      r.use(async (o) => [
        (await cas(o, "x/box", "n", over, text("x"))).code,
        (await cas(o, "x/box", "n", over)).code,
        (await cas(o, "x/y", "n", over, text("x"))).code,
        (await cas(o, "x/y", "n", over, text("y"))).code,
      ]);
      await putRaw(r, "z:v");
      const res = await run(r, "z:v", "bob");
      assert.deepEqual(res.out, [
        "precondition-failed",
        "precondition-failed",
        "object-too-large",
        "precondition-failed",
      ]);
      assert.deepEqual(await members(r, "/x/box"), { n: "x" });
      assert.deepEqual(await members(r), { n: "x" });
    });
  }
});

describe("the order of section 6, steps 1 to 6, for setAtIf: no store call", () => {
  it("a bad name is forbidden and a malformed expected is invalid-input, with nothing read", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { members: { n: "x" } });
    r.use(async (o) => [
      (await cas(o, "x/y", "$n", text("z"), text("x"))).code,
      (await cas(o, "x//y", "n", text("z"), text("x"))).code,
      (await cas(o, "x/y", "n", json("{"), text("x"))).code,
      (await cas(o, "x/y", "n", text("z"), json("{"))).code,
      (await cas(o, "x/y", "n", text("z"), json("null"))).code,
    ]);
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const res = await run(r, "z:v", "alice");
    assert.deepEqual(res.out, [
      "forbidden",
      "forbidden",
      "invalid-input",
      "invalid-input",
      "invalid-input",
    ]);
    assert.deepEqual(r.spy.calls, []);
    assert.deepEqual(await members(r), { n: "x" });
  });
});

describe("a frame that may not write, and the grant (section 6 steps 1 to 4)", () => {
  it("a function's frame is forbidden-side-effect, nothing is stored, no store call", async () => {
    const r = objectRig();
    r.use((o) => cas(o, "x/y", "n", text("z")));
    await putFn(r, "a/b:f");
    r.spy.calls.length = 0;
    const res = await run(r, "a/b:f", "alice", "GET");
    assert.equal((res.out as { code: string }).code, "forbidden-side-effect");
    assert.deepEqual(r.spy.calls, []);
    assert.equal(await members(r), undefined);
  });

  it("an HTTP verb's frame is unsupported-feature (Q2) and nothing is stored", async () => {
    const r = objectRig({ http: true });
    let saw: unknown;
    r.use(async (o, c) => {
      assert.equal(c.opts.http, true, "the frame is an HTTP frame");
      saw = await cas(o, "x/y", "n", text("z"));
      return "x";
    });
    const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    r.spy.calls.length = 0;
    await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
    assert.equal((saw as { code: string }).code, "unsupported-feature");
    assert.equal(puts(r), 0);
    assert.equal(await members(r), undefined);
  });

  it("a read-only store is unsupported-feature", async () => {
    const r = objectRig({ objects: readOnly });
    r.use((o) => cas(o, "x/y", "n", text("z")));
    await put(r, "z:v");
    const res = await run(r, "z:v", "alice");
    assert.equal((res.out as { code: string }).code, "unsupported-feature");
  });

  it("object=deny is forbidden with no store call", async () => {
    const r = objectRig();
    r.use((o) => cas(o, "x/y", "n", text("z")));
    await putRaw(r, "a/b:d", {
      declarations: { kind: "action", grants: { object: "deny" } },
      src: "x",
    });
    r.spy.calls.length = 0;
    assert.equal(((await run(r, "a/b:d")).out as { code: string }).code, "forbidden");
    assert.deepEqual(r.spy.calls, []);
  });

  it("the anonymous principal on an authenticated server is 401 with the challenge, no store call", async () => {
    const r = objectRig();
    r.use((o) => o.setAtIf?.("x/y", "n", text("z"), undefined));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const res = await r.call("POST", "/z:v", { body: "x" });
    assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer realm="restact"/);
    await verbProblem(res, 401, "unauthorized", ":v");
    assert.deepEqual(r.spy.calls, []);
    assert.equal(await members(r), undefined);
  });
});

describe("the read decision and the write share one store version (section 6 steps 7 to 14, #43)", () => {
  const next = (policy: Record<string, unknown>) => ({
    owner: "carol",
    policy,
    members: { n: "x" },
  });

  it("a policy that turns the reader into a non-reader between the read and the write: the version moves, the retry is precondition-failed, nothing is written, the new policy stays", async () => {
    const r = objectRig({ objects: moving("/x/y", BOX) });
    await seed(r.inner, "/x/y", next(OPEN));
    r.use((o) => cas(o, "x/y", "n", text("z"), text("x")));
    await put(r, "z:v");
    const res = await run(r, "z:v", "bob");
    assert.equal((res.out as { code: string }).code, "precondition-failed");
    const o = await r.inner.getObject("/x/y");
    assert.deepEqual(o?.members, { n: "x" });
    assert.deepEqual(o?.policy, BOX);
  });

  it("a policy that takes read and write both gives the free-path precondition-failed on the retry", async () => {
    const r = objectRig({ objects: moving("/x/y", HIDDEN) });
    await seed(r.inner, "/x/y", next(OPEN));
    r.use((o) => cas(o, "x/y", "n", text("z"), text("x")));
    await put(r, "z:v");
    // The free path's empty state never matches an expected that is set.
    assert.equal(
      ((await run(r, "z:v", "bob")).out as { code: string }).code,
      "precondition-failed",
    );
    assert.deepEqual(await members(r), { n: "x" });
    assert.deepEqual((await r.inner.getObject("/x/y"))?.policy, HIDDEN);
  });

  // Records the version each getAccess returned and the one each putObject was given, in order. A write that
  // fetched a second, fresh version adds an event; one that ignored the read's version breaks the equality.
  type Ev = ["a" | "p", string | null];
  const versioned =
    (log: Ev[]) =>
    (i: ObjectStore): ObjectStore => ({
      ...i,
      getAccess: (p) => {
        const a = (i.getAccess ?? i.getObject).call(i, p) as Stored | undefined;
        log.push(["a", a?.version ?? null]);
        return a;
      },
      putObject: (p, n, v) => {
        log.push(["p", v]);
        return i.putObject?.(p, n, v) ?? false;
      },
    });
  const cases = [
    [
      "setAtIf",
      "x/y",
      (o: Obj, free: boolean) => cas(o, "x/y", "n", text("z"), free ? undefined : text("x")),
      "a/b:v",
      ["a", "p"],
    ],
    [
      "setAt",
      "x/y",
      (o: Obj, _f: boolean) => refusal(() => o.setAt?.("x/y", "n", text("z"))),
      "z:v",
      ["a", "p"],
    ],
    // `set` reads at the call, to decide, and again at the commit; only the commit's read feeds the write.
    [
      "set",
      "a/b",
      (o: Obj, _f: boolean) => refusal(() => o.set?.("n", text("z"))),
      "a/b:v",
      ["a", "a", "p"],
    ],
  ] as const;
  for (const [f, at, call, route, shape] of cases) {
    for (const free of [false, true]) {
      it(`${f} on ${free ? "a free path" : "an existing object"} sends the version its attempt's one getAccess returned`, async () => {
        const log: Ev[] = [];
        const r = objectRig({ objects: versioned(log) });
        if (!free) await seed(r.inner, `/${at}`, { owner: "alice", members: { n: "x" } });
        r.use(async (o) => {
          const out = await call(o, free);
          return out.code === "ok" ? "done" : out.code;
        });
        await put(r, route);
        log.length = 0;
        const res = await run(r, route, "alice");
        assert.equal(res.out, "done");
        assert.deepEqual(
          log.map((e) => e[0]),
          shape,
          "one access read per attempt, then the write",
        );
        const read = log.filter((e) => e[0] === "a").at(-1)?.[1];
        assert.equal(log.at(-1)?.[1], read, "putObject gets the version the access read returned");
        if (free) assert.equal(read, null);
        else assert.equal(typeof read, "string");
      });
    }
  }
});

describe("the bound path: committed state only, committed at the call (section 7)", () => {
  it("setAtIf of the bound path commits at the call without flushing the buffer, and a later trap keeps it", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    let mid: unknown;
    let out: unknown;
    r.use(async (o) => {
      await o.set?.("a", json("1"));
      out = await cas(o, "a/b", "b", text("v"));
      mid = (await r.inner.getObject("/a/b"))?.members;
      return fail("script-runtime", "boom", true);
    });
    await put(r, "a/b:v");
    r.spy.calls.length = 0;
    const res = await run(r, "a/b:v");
    assert.ok(res.status >= 400, `the invocation failed (${res.status})`);
    assert.equal((out as { code: string }).code, "ok");
    assert.deepEqual(mid, { n: 1, b: "v" }, "b is committed at the call, the buffered a is not");
    assert.deepEqual(
      await members(r, "/a/b"),
      { n: 1, b: "v" },
      "a stays uncommitted after the trap",
    );
    assert.equal(puts(r), 1);
  });

  it("compares the committed value, not the buffered one", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    let seen: unknown;
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      const stale = await cas(o, "a/b", "n", text("z"), json("2")); // the buffer's value
      const ok = await cas(o, "a/b", "n", text("z"), json("1")); // the committed one
      seen = [stale.code, ok.code, (await r.inner.getObject("/a/b"))?.members];
      return fail("invalid-input", "stop");
    });
    await put(r, "a/b:v");
    await run(r, "a/b:v");
    assert.deepEqual(seen, ["precondition-failed", "ok", { n: "z" }]);
  });

  it("a buffered set of the same property commits after it and wins", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => {
      await cas(o, "a/b", "b", text("first"));
      await o.set?.("b", text("later"));
      return "done";
    });
    await put(r, "a/b:v");
    r.spy.calls.length = 0;
    assert.equal((await run(r, "a/b:v")).status, 200);
    assert.deepEqual(await members(r, "/a/b"), { n: 1, b: "later" });
    assert.equal(puts(r), 2, "the call's write, then the commit");
  });
});

describe("a lost race is decided again, and the third loss is conflict (section 6 step 14)", () => {
  const seedReader = (r: ReturnType<typeof objectRig>) =>
    seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: { n: "old" } });
  it("two lost writes, then success", async () => {
    const r = objectRig({ objects: losing(2) });
    await seedReader(r);
    r.use((o) => cas(o, "x/y", "n", text("new"), text("old")));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    assert.equal(((await run(r, "z:v", "bob")).out as { code: string }).code, "ok");
    assert.deepEqual(await members(r), { n: "new" });
    assert.equal(puts(r), 3);
  });

  it("three lost writes are conflict, which the verb may catch, and nothing is stored", async () => {
    const r = objectRig({ objects: losing(3) });
    await seedReader(r);
    r.use((o) => cas(o, "x/y", "n", text("new"), text("old")));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    assert.equal(((await run(r, "z:v", "bob")).out as { code: string }).code, "conflict");
    assert.deepEqual(await members(r), { n: "old" });
    assert.equal(puts(r), 3, "three attempts and no fourth");
  });

  it("the retry compares again: a value changed under the lost write makes it precondition-failed, the change kept", async () => {
    const r = objectRig({ objects: losing(1, change({ members: { n: "other" } })) });
    await seedReader(r);
    r.use((o) => cas(o, "x/y", "n", text("new"), text("old")));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    assert.equal(
      ((await run(r, "z:v", "bob")).out as { code: string }).code,
      "precondition-failed",
    );
    assert.deepEqual(await members(r), { n: "other" });
    assert.equal(puts(r), 1);
  });
});

// --- the real runner ----------------------------------------------------------------------------------------------

type Pool = Awaited<ReturnType<typeof makePool>>;
type Runner = Awaited<ReturnType<typeof makeRunner>>;
const SEP = "\u0001"; // the runner's wire tag around a code in a caught error's message
const CODE = (c: string) => `${SEP}${c}${SEP}`;
// Both reads wait, so two calls reach the store before either writes.
const slow = (i: ObjectStore): ObjectStore => {
  const a = asyncStore(i);
  const wait = async <T>(f: () => T | Promise<T>): Promise<T> => {
    await new Promise((r) => setTimeout(r, 20));
    return f();
  };
  return {
    ...a,
    getObject: (p) => wait(() => i.getObject(p)),
    getAccess: (p) => wait(() => (i.getAccess ?? i.getObject).call(i, p)),
  };
};

// Plain values in, the catchable error carrying the code out; the same cases on each driver.
function real(name: string, mk: () => Pool | Runner) {
  describe(`setAtIf on ${name}`, () => {
    const R = () => rig({ runner: mk() as never });
    const TRY =
      "var t = function (f) { try { f(); return 'ok'; } catch (e) { return String(e.message); } };";

    it("a drop-box refusal is a catchable precondition-failed for a match, a mismatch and none, and the value stays", async () => {
      const r = R();
      await seed(r.inner, "/x/y", { owner: "carol", policy: BOX, members: { n: "x" } });
      await put(r, "a/b:v", {
        src: verb(
          `${TRY} return JSON.stringify([t(function () { obj.setAtIf('x/y', 'n', 'z', 'x'); }), t(function () { obj.setAtIf('x/y', 'n', 'z', 'y'); }), t(function () { obj.setAtIf('x/y', 'n', 'z', null); })]);`,
        ),
      });
      const res = await run(r, "a/b:v", "bob");
      assert.equal(res.status, 200);
      const out = res.out as string[];
      assert.equal(out.length, 3);
      for (const m of out) assert.ok(m.includes(CODE("precondition-failed")), m);
      assert.deepEqual(await members(r), { n: "x" });
    });

    it("a reader's compare-and-set: a match writes, a mismatch is refused, none on a set property is refused, none on an unset one writes", async () => {
      const r = R();
      await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: { n: "x", c: 5 } });
      await put(r, "a/b:v", {
        src: verb(
          `${TRY} return JSON.stringify([t(function () { obj.setAtIf('x/y', 'n', 'z', 'nope'); }), t(function () { obj.setAtIf('x/y', 'n', 'z', null); }), t(function () { obj.setAtIf('x/y', 'n', 'z', 'x'); }), t(function () { obj.setAtIf('x/y', 'fresh', 'f', null); }), t(function () { obj.setAtIf('x/y', 'c', 6, 5); })]);`,
        ),
      });
      const out = (await run(r, "a/b:v", "bob")).out as string[];
      assert.ok(out[0]?.includes(CODE("precondition-failed")), out[0]);
      assert.ok(out[1]?.includes(CODE("precondition-failed")), out[1]);
      assert.deepEqual(out.slice(2), ["ok", "ok", "ok"]);
      assert.deepEqual(await members(r), { n: "z", c: 6, fresh: "f" });
    });

    it("a non-writer who may read gets forbidden, one who may not gets the free path's precondition-failed", async () => {
      const r = R();
      await seed(r.inner, "/x/shown", { owner: "carol", policy: NO_WRITE });
      await seed(r.inner, "/x/hidden", { owner: "carol", policy: HIDDEN });
      await put(r, "a/b:v", {
        src: verb(
          `${TRY} return JSON.stringify([t(function () { obj.setAtIf('x/shown', 'n', 'z', 1); }), t(function () { obj.setAtIf('x/hidden', 'n', 'z', 1); })]);`,
        ),
      });
      const out = (await run(r, "a/b:v", "bob")).out as string[];
      assert.ok(out[0]?.includes(CODE("forbidden")), out[0]);
      assert.ok(out[1]?.includes(CODE("precondition-failed")), out[1]);
    });
  });
}

describe("setAtIf on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());
  real("the pool", () => pool);

  it("two create-if-absent calls at once on a delaying store: one writes, the other is precondition-failed", async () => {
    const r = rig({ runner: pool as never, objects: slow });
    await put(r, "a/b:v", {
      src: verb(
        "try { obj.setAtIf('x/y', 'n', 'me', null); return 'won'; } catch (e) { return String(e.message).indexOf('precondition-failed') >= 0 ? 'lost' : e.message; }",
      ),
    });
    const both = await Promise.all([run(r, "a/b:v", "alice"), run(r, "a/b:v", "alice")]);
    assert.deepEqual(both.map((x) => x.out).sort(), ["lost", "won"]);
    assert.deepEqual(await members(r), { n: "me" });
  });
});

describe("setAtIf in process", () => {
  let runner: Runner;
  before(async () => {
    runner = await makeRunner();
  });
  after(() => runner.close());
  real("in process", () => runner);

  it("on a store that is not sync it returns the runner's catchable unsupported-feature and stores nothing", async () => {
    const r = rig({ runner: runner as never, objects: asyncStore });
    await put(r, "a/b:v", {
      src: verb(
        "try { obj.setAtIf('x/y', 'n', 'z', null); return 'wrote'; } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message; }",
      ),
    });
    assert.equal((await run(r, "a/b:v")).out, "refused");
    assert.equal(await members(r), undefined);
  });
});
