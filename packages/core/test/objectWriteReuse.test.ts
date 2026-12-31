// What one object operation computes once: the state of a frame with no object import, the byte count of a proposed
// object, and the property rules of a path. Each count sits beside the behaviour that the reuse must not change.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EffectiveGrants } from "../src/grants.ts";
import { objectImport } from "../src/objectImport.ts";
import type { Settled } from "../src/settle.ts";
import type { Principal, VerbRecord } from "../src/types.ts";
import type { VerbsCtx } from "../src/verbs.ts";

// --- a frame with no object import -------------------------------------------------------------------------------

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
const record = new Map<string, Settled>();
const frame = (object: "none" | "read" | "full") =>
  objectImport(
    { grants: {}, dl: { expired: () => false } } as unknown as VerbsCtx,
    { declarations: { kind: "action" } } as unknown as VerbRecord,
    { object, withheld: { compose: false, object: false } } as unknown as EffectiveGrants,
    record,
    "x/y",
    ALICE,
    () => Number.POSITIVE_INFINITY,
    false,
    { n: 0 },
  );

// How many maps and text encoders `fn` constructs.
function constructed(fn: () => void) {
  const real = { Map: globalThis.Map, TextEncoder: globalThis.TextEncoder };
  const n = { maps: 0, encoders: 0 };
  globalThis.Map = class<K, V> extends real.Map<K, V> {
    constructor(it?: Iterable<readonly [K, V]> | null) {
      super(it);
      n.maps++;
    }
  } as MapConstructor;
  globalThis.TextEncoder = class extends real.TextEncoder {
    constructor() {
      super();
      n.encoders++;
    }
  };
  try {
    fn();
  } finally {
    Object.assign(globalThis, real);
  }
  return n;
}

describe("a frame whose object grant is none", () => {
  it("constructs no buffer", () => {
    const n = constructed(() => {
      for (let i = 0; i < 1000; i++) frame("none");
    });
    assert.deepEqual(n, { maps: 0, encoders: 0 });
  });

  it("supplies nothing, holds nothing and refuses nothing", async () => {
    const f = frame("none");
    assert.deepEqual(Object.keys(f.imports), []);
    assert.equal(f.stop(), undefined);
    assert.equal(f.lostAnswer(), undefined);
    assert.equal(f.pending(), false);
    assert.equal(f.mayHaveLanded(), false);
    assert.equal(await f.commit(), undefined);
  });

  it("commits in as many turns as an empty frame with the full import", async () => {
    const turns = async (object: "none" | "full") => {
      const c = frame(object).commit();
      assert.ok(c instanceof Promise);
      let done = false;
      void c.then(() => {
        done = true;
      });
      let n = 0;
      while (!done) {
        await null;
        n++;
      }
      return n;
    };
    assert.equal(await turns("none"), await turns("full"));
  });

  it("shares no import object between frames", () => {
    assert.notEqual(frame("none").imports, frame("none").imports);
  });

  it("leaves the read and full frames their buffers", () => {
    for (const g of ["read", "full"] as const) {
      const n = constructed(() => void frame(g));
      assert.ok(n.maps > 0 && n.encoders > 0, g);
    }
  });
});
