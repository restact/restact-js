// A held write is sized by what it changes: the work of a frame grows with its calls, and every decision stays what a
// whole measurement of the object would give (ADR 0013 sections 6 and 7, ADR 0033 section 8).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Json, ObjectStore } from "../src/index.ts";
import {
  bytes,
  frame,
  type Members,
  names,
  noAccess,
  type Opts,
  ok,
  STORES,
  set,
} from "./heldSizing.helpers.ts";
import { json, type Obj, refusal, text } from "./object.helpers.ts";

describe("the store reads of a run of held writes to one object", () => {
  const stored = () => Object.fromEntries(names(50).map((k) => [k, "old"]));
  const CASES = [
    {
      what: "50 bound sets",
      http: false,
      path: "/a/b",
      reads: 1,
      one: (o: Obj, k: string) => o.set?.(`new-${k}`, text("1")),
    },
    {
      what: "50 bound removes",
      http: false,
      path: "/a/b",
      // The first is not measured, so the second reads again.
      reads: 2,
      one: (o: Obj, k: string) => o.remove?.(k),
    },
    {
      what: "50 of an HTTP verb's setAt of another path",
      http: true,
      path: "/x/y",
      reads: 1,
      one: (o: Obj, k: string) => o.setAt?.("x/y", `new-${k}`, text("1")),
    },
  ];
  for (const c of CASES) {
    it(`${c.what} read the members ${c.reads === 1 ? "once" : "twice"} for the calls and once for the commit`, async () => {
      const during: string[] = [];
      const { r, res } = await frame(
        { http: c.http, stored: { [c.path]: stored() } },
        async (o, r) => {
          r.spy.calls.length = 0;
          for (const k of names(50)) await c.one(o, k);
          during.push(...r.spy.calls);
          r.spy.calls.length = 0;
        },
      );
      ok(res);
      const count = (all: string[], m: string) => all.filter((x) => x === m).length;
      assert.equal(count(during, "getAccess"), 50, "authority is read at every call");
      assert.equal(count(during, "getObject"), c.reads, "members reads during the calls");
      assert.equal(count(r.spy.calls, "getAccess"), 1, "the commit's access read");
      assert.equal(count(r.spy.calls, "getObject"), 1, "the commit's members read");
      assert.equal(count(r.spy.calls, "putObject"), 1);
    });
  }

  it("two paths written alternately each read their members once", async () => {
    const reads: string[] = [];
    let seen: string[] = [];
    const objects = (i: ObjectStore): ObjectStore => ({
      ...i,
      getObject: (p, o) => {
        reads.push(p);
        return i.getObject(p, o);
      },
    });
    const { res } = await frame(
      { http: true, opts: { objects }, stored: { "/x/one": { n: 1 }, "/x/two": { n: 2 } } },
      async (o) => {
        reads.length = 0;
        for (const k of names(10)) {
          await o.setAt?.("x/one", k, text("1"));
          await o.setAt?.("x/two", k, text("1"));
        }
        seen = [...reads];
      },
    );
    ok(res);
    assert.deepEqual(seen.sort(), ["/x/one", "/x/two"]);
  });
});

// The characters JSON.stringify returns while `n` sets of different names run.
async function serialized(n: number, opts: Opts, stored: Record<string, Members>) {
  let chars = 0;
  const { res, members } = await frame({ opts, stored }, async (o) => {
    const real = JSON.stringify;
    JSON.stringify = ((...a: Parameters<typeof real>) => {
      const out = real(...a);
      chars += out?.length ?? 0;
      return out;
    }) as typeof real;
    try {
      for (const k of names(n)) await o.set?.(k, text("v".repeat(20)));
    } finally {
      JSON.stringify = real;
    }
  });
  ok(res);
  assert.ok(Object.keys((await members()) ?? {}).length >= n, "every set was committed");
  assert.ok(chars > 0, "the count saw the sizing (the intercept fired)");
  return chars;
}

describe("the JSON text produced during held writes grows with the writes, not their square", () => {
  const quota = { ownerQuota: { objectBytes: 1_000_000 } };
  const CASES: [string, Opts, Record<string, Members>][] = [
    ["on a stored object", {}, { "/a/b": { n: 1 } }],
    ["at a free path", {}, {}],
    ["on a store without getAccess", { objects: noAccess }, { "/a/b": { n: 1 } }],
    ["on a stored object under a byte quota", quota, { "/a/b": { n: 1 } }],
    ["at a free path under a byte quota", quota, {}],
  ];
  for (const [what, opts, stored] of CASES) {
    it(what, async () => {
      const small = await serialized(40, opts, stored);
      const large = await serialized(160, opts, stored);
      assert.ok(large < 6 * small, `4 times the sets made ${(large / small).toFixed(1)} times`);
    });
  }
});

it("sets and removals at a free path visit held entries in step with the calls", async () => {
  const visits = async (n: number) => {
    let seen = 0;
    const real = Map.prototype.values;
    const { res } = await frame({}, async (o) => {
      Map.prototype.values = function (this: Map<unknown, unknown>) {
        const it = real.call(this);
        const next = it.next.bind(it);
        it.next = () => {
          seen++;
          return next();
        };
        return it;
      };
      try {
        for (const k of names(n)) {
          await o.set?.(k, text("1"));
          await o.remove?.(k);
        }
      } finally {
        Map.prototype.values = real;
      }
    });
    ok(res);
    return seen;
  };
  const small = await visits(24);
  const large = await visits(96);
  assert.ok(small > 0, "the count saw a walk (the intercept fired)");
  assert.ok(large < 6 * small, `4 times the pairs made ${(large / small).toFixed(1)} times`);
});

// mulberry32: the same sequence on every run.
function random(seedValue: number) {
  let a = seedValue;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % n) as number;
  };
}

const NAMES = ["a", "é☃", "__proto__", "toString", "7", 'q"\\\n', "long-name-long-name"];
const PIECES = ["x", "é", "☃", "\u{1F600}", '"', "\\", "\n", "\u0001", "\ud800"];

function value(rnd: (n: number) => number): { wire: unknown; v: Json } {
  const s = () => Array.from({ length: rnd(45) }, () => PIECES[rnd(PIECES.length)]).join("");
  // Only a text value may hold a lone surrogate: a json value with one is refused as invalid-input.
  const paired = () => s().replaceAll("\ud800", "s");
  const kind = rnd(4);
  if (kind < 2) {
    const v = s();
    return { wire: text(v), v };
  }
  const v: Json = kind === 2 ? rnd(1_000_000) : { é: [paired(), rnd(9), true, {}] };
  return { wire: json(JSON.stringify(v)), v };
}

describe("a random run of sets and removes is decided as a whole measurement would decide it", () => {
  const CASES: [string, Opts["objects"], Members | undefined][] = [
    ...STORES.map(([w, s]): [string, Opts["objects"], Members] => [w, s, { keep: "é".repeat(60) }]),
    ["a free path", undefined, undefined],
  ];
  for (const [what, objects, initial] of CASES) {
    for (const seedValue of [1, 2, 3]) {
      it(`on ${what}, sequence ${seedValue}`, async () => {
        // Room for every held removal (32 bytes and the name each), so only the object's size refuses.
        const CAP = initial ? 420 : 290;
        const rnd = random(seedValue);
        const model = new Map<string, Json>(Object.entries(initial ?? {}));
        const got: string[] = [];
        const want: string[] = [];
        const { res, members } = await frame(
          {
            opts: { maxObjectBytes: CAP, ...(objects ? { objects } : {}) },
            stored: initial ? { "/a/b": initial } : {},
          },
          async (o) => {
            for (let i = 0; i < 150; i++) {
              const name = NAMES[rnd(NAMES.length)] as string;
              if (rnd(4) === 0) {
                const none = !initial && model.size === 0;
                want.push(`${i} remove ${none ? "not-found" : "ok"}`);
                got.push(`${i} remove ${(await refusal(() => o.remove?.(name))).code}`);
                model.delete(name);
                continue;
              }
              const { wire, v } = value(rnd);
              const next = new Map(model).set(name, v);
              const fits = bytes(Object.fromEntries(next)) <= CAP;
              if (fits) model.set(name, v);
              want.push(`${i} set ${fits ? "ok" : "object-too-large"}`);
              got.push(`${i} set ${(await refusal(() => o.set?.(name, wire))).code}`);
            }
          },
        );
        ok(res);
        assert.deepEqual(got, want);
        for (const outcome of ["set ok", "set object-too-large"]) {
          assert.ok(want.filter((w) => w.endsWith(outcome)).length >= 15, `${outcome} is common`);
        }
        const committed = !initial && model.size === 0 ? undefined : Object.fromEntries(model);
        assert.deepEqual(await members(), committed);
      });
    }
  }
});

describe("the object's exact size limit", () => {
  const CAP = 80;
  // The longest value of `name` that leaves `m` exactly at the cap, in two-byte characters and at most one `x`.
  const fill = (m: Members, name: string) => {
    const room = CAP - bytes({ ...m, [name]: "" });
    assert.ok(room > 0);
    return "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
  };
  for (const [what, objects] of STORES) {
    for (const [at, initial] of [
      ["a stored object", { s: "é" }],
      ["a free path", undefined],
    ] as const) {
      it(`is met and passed by one byte on the first and a later write, on ${at} of ${what}`, async () => {
        const base: Members = initial ?? {};
        const full = fill(base, "v");
        const shorter = { ...base, v: "1" };
        const second = fill(shorter, "w");
        const got: string[] = [];
        const { res, members } = await frame(
          {
            opts: { maxObjectBytes: CAP, ...(objects ? { objects } : {}) },
            stored: initial ? { "/a/b": initial } : {},
          },
          async (o) => {
            got.push(await set(o, "v", `${full}x`));
            got.push(await set(o, "v", full));
            got.push(await set(o, "v", `${full}x`));
            got.push(await set(o, "w", ""));
            got.push(await set(o, "v", "1"));
            got.push(await set(o, "w", `${second}x`));
            got.push(await set(o, "w", second));
            got.push(await set(o, "w", `${second}x`));
          },
        );
        ok(res);
        const no = "object-too-large";
        assert.deepEqual(got, [no, "ok", no, no, "ok", no, "ok", no]);
        assert.deepEqual(await members(), { ...shorter, w: second });
        assert.equal(bytes((await members()) as Members), CAP);
      });
    }
  }
});
