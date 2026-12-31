// memoryStore's artifact cache is a byte-capped LRU: the cap is on the total of what is cached, not per artifact.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import {
  COMPONENT,
  COMPONENT2,
  deployWasm,
  envelope,
  MiB,
  steerStore,
  wasmRig,
} from "./wasm.helpers.ts";

// The default-cap cases compare lengths: a failed assertion would print 40 MiB.
const len = (b: unknown) => (b as Uint8Array | undefined)?.byteLength;
const sized = (n: number, fill = 1) => new Uint8Array(n).fill(fill);
const cache = (maxArtifactBytes: number) => {
  const { artifacts } = memoryStore({ maxArtifactBytes });
  // The store is synchronous in process; the interface also allows a promise.
  const get = (k: string) => artifacts.get(k) as Uint8Array | undefined;
  const put = (k: string, b: Uint8Array) => void artifacts.put(k, b);
  return { get, put };
};

describe("memoryStore({ maxArtifactBytes }) validation", () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "64"]) {
    it(`${String(bad)} throws a TypeError at construction`, () => {
      assert.throws(
        () => memoryStore({ maxArtifactBytes: bad as number }),
        new TypeError("memoryStore: maxArtifactBytes must be a positive integer"),
      );
    });
  }

  it("a positive integer, and no options at all, construct", () => {
    memoryStore({ maxArtifactBytes: 1 });
    memoryStore({});
    memoryStore();
  });
});

describe("memoryStore artifact cache: total-bytes cap", () => {
  it("an entry exactly the cap's size is cached", () => {
    const c = cache(8);
    c.put("a", sized(8, 3));
    assert.deepEqual(c.get("a"), sized(8, 3));
  });

  it("an entry one byte over the cap is not cached, and put does not throw", () => {
    const c = cache(8);
    c.put("a", sized(9));
    assert.equal(c.get("a"), undefined);
  });

  it("an oversized put evicts nothing else", () => {
    const c = cache(8);
    c.put("a", sized(4));
    c.put("b", sized(4));
    c.put("big", sized(9));
    assert.deepEqual(c.get("a"), sized(4));
    assert.deepEqual(c.get("b"), sized(4));
  });

  it("an oversized put drops the entry already under that key, never leaving older bytes", () => {
    const c = cache(8);
    c.put("a", sized(4, 1));
    c.put("a", sized(9, 2));
    assert.equal(c.get("a"), undefined);
  });

  it("the cap is on the total: several small entries fill it and the next evicts the oldest", () => {
    const c = cache(8);
    c.put("a", sized(4));
    c.put("b", sized(4));
    assert.notEqual(c.get("a"), undefined, "a and b together are exactly the cap");
    c.put("c", sized(1));
    // a was read after b was written, so b is the least recently used.
    assert.equal(c.get("b"), undefined);
    assert.deepEqual(c.get("a"), sized(4));
    assert.deepEqual(c.get("c"), sized(1));
  });

  it("evicts least-recently-used entries until the total fits, and no more", () => {
    const c = cache(10);
    c.put("a", sized(3));
    c.put("b", sized(3));
    c.put("c", sized(3));
    c.put("d", sized(5));
    // 9 + 5 = 14: a (3) leaves, 11 still over, b leaves, 8 fits; c stays.
    assert.equal(c.get("a"), undefined);
    assert.equal(c.get("b"), undefined);
    assert.deepEqual(c.get("c"), sized(3));
    assert.deepEqual(c.get("d"), sized(5));
  });

  it("a get marks the entry most recently used", () => {
    const c = cache(8);
    c.put("a", sized(4));
    c.put("b", sized(4));
    assert.notEqual(c.get("a"), undefined);
    c.put("c", sized(4));
    assert.equal(c.get("b"), undefined, "b was the least recently used");
    assert.notEqual(c.get("a"), undefined);
    assert.notEqual(c.get("c"), undefined);
  });

  it("a miss on get changes nothing", () => {
    const c = cache(8);
    c.put("a", sized(4));
    c.put("b", sized(4));
    assert.equal(c.get("zzz"), undefined);
    c.put("c", sized(4));
    assert.equal(c.get("a"), undefined, "a is still the oldest");
  });

  it("a put of a new key marks it most recently used", () => {
    const c = cache(8);
    c.put("a", sized(4));
    c.put("b", sized(4));
    c.put("c", sized(4));
    c.put("d", sized(4));
    assert.equal(c.get("a"), undefined);
    assert.equal(c.get("b"), undefined);
    assert.notEqual(c.get("c"), undefined);
    assert.notEqual(c.get("d"), undefined);
  });

  it("a re-put replaces the bytes, marks the key most recently used and does not double count", () => {
    const c = cache(8);
    c.put("a", sized(4, 1));
    c.put("b", sized(4, 2));
    c.put("a", sized(4, 9));
    // Counted twice, the total would be 12 and b would be evicted here.
    assert.deepEqual(c.get("a"), sized(4, 9));
    assert.deepEqual(c.get("b"), sized(4, 2));
    c.put("c", sized(4));
    assert.equal(c.get("a"), undefined, "a's re-put was before b's get, then b was read last");
  });

  it("a re-put marks the key most recently used", () => {
    const c = cache(8);
    c.put("a", sized(4, 1));
    c.put("b", sized(4, 2));
    c.put("a", sized(4, 9));
    c.put("c", sized(4));
    assert.equal(c.get("b"), undefined, "b is now the least recently used");
    assert.deepEqual(c.get("a"), sized(4, 9));
  });

  it("an oversized re-put takes the old entry's bytes out of the total", () => {
    const c = cache(8);
    c.put("a", sized(4));
    c.put("a", sized(9));
    c.put("b", sized(4));
    c.put("c", sized(4));
    assert.deepEqual(c.get("b"), sized(4));
    assert.deepEqual(c.get("c"), sized(4));
  });

  it("a re-put with a different size replaces the size in the total", () => {
    const c = cache(8);
    c.put("a", sized(7));
    c.put("a", sized(1));
    c.put("b", sized(7));
    assert.deepEqual(c.get("a"), sized(1), "a is 1 byte now, so a and b fit together");
    assert.deepEqual(c.get("b"), sized(7));
  });

  it("a zero-length artifact is cached and counts no bytes", () => {
    const c = cache(4);
    c.put("empty", new Uint8Array(0));
    c.put("a", sized(4));
    assert.deepEqual(c.get("empty"), new Uint8Array(0));
    assert.deepEqual(c.get("a"), sized(4));
  });

  it("keeps copy semantics: put copies its input and get returns a fresh copy", () => {
    const c = cache(8);
    const input = sized(4, 5);
    c.put("a", input);
    input.fill(0);
    const first = c.get("a");
    assert.deepEqual(first, sized(4, 5));
    first?.fill(0);
    assert.deepEqual(c.get("a"), sized(4, 5));
  });

  it("caches are independent per memoryStore()", () => {
    const a = memoryStore({ maxArtifactBytes: 4 }).artifacts;
    const b = memoryStore({ maxArtifactBytes: 4 }).artifacts;
    a.put("k", sized(4));
    b.put("k2", sized(4));
    assert.equal(b.get("k"), undefined);
    assert.notEqual(a.get("k"), undefined);
  });
});

describe("memoryStore artifact cache: the default cap is 64 MiB", () => {
  it("two 40 MiB artifacts do not both stay: the first is evicted by the second", () => {
    const { artifacts } = memoryStore();
    artifacts.put("a", sized(40 * MiB));
    artifacts.put("b", sized(40 * MiB));
    assert.equal(len(artifacts.get("a")), undefined);
    assert.equal(len(artifacts.get("b")), 40 * MiB);
  });

  it("an artifact of exactly 64 MiB is cached and one byte more is not", () => {
    const { artifacts } = memoryStore();
    artifacts.put("fits", sized(64 * MiB));
    assert.equal(len(artifacts.get("fits")), 64 * MiB);
    artifacts.put("over", sized(64 * MiB + 1));
    assert.equal(len(artifacts.get("over")), undefined);
  });
});

// A core whose artifact cache lost the artifact still serves the verb: it recompiles from the stored component.
describe("a core on a small artifact cache rebuilds what the cache dropped", () => {
  const rigOn = (maxArtifactBytes: number) => {
    const steer = steerStore();
    const r = Object.assign(
      wasmRig({ artifacts: () => steer.wrap(memoryStore({ maxArtifactBytes }).artifacts) }),
      { steer },
    );
    return r;
  };
  const dep = async (r: ReturnType<typeof rigOn>, route: string, src: Uint8Array) => {
    const res = await deployWasm(r, route, { src });
    assert.equal(res.status, 201, await res.clone().text());
  };
  const call = (r: ReturnType<typeof rigOn>, route: string) =>
    r.call("POST", `/${route}`, { as: "alice", body: "hi" });

  it("an artifact over the cap is never cached: each call rebuilds and still runs", async () => {
    // The fake compile gives a 3-byte artifact.
    const r = rigOn(2);
    await dep(r, "k:v", COMPONENT);
    const compiles = r.wasm.compiles.length;
    for (let i = 1; i <= 2; i++) {
      const res = await call(r, "k:v");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(r.wasm.compiles.length, compiles + i, "the call compiled");
      assert.equal(r.wasm.compiles.at(-1)?.recompile, true);
    }
    assert.equal(r.wasm.invokes.length, 2);
  });

  it("an artifact evicted by another deploy's is rebuilt on its next call", async () => {
    const r = rigOn(5);
    r.wasm.next = () => envelope();
    await dep(r, "k:a", COMPONENT);
    await dep(r, "k:b", COMPONENT2);
    const compiles = r.wasm.compiles.length;
    const hit = await call(r, "k:b");
    assert.equal(hit.status, 200, await hit.clone().text());
    assert.equal(r.wasm.compiles.length, compiles, "b is still cached");
    const res = await call(r, "k:a");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.compiles.length, compiles + 1, "a was evicted and rebuilt");
    assert.equal(r.wasm.compiles.at(-1)?.recompile, true);
  });

  it("a call on a cache that holds the artifact does not rebuild", async () => {
    const r = rigOn(1024);
    await dep(r, "k:v", COMPONENT);
    const compiles = r.wasm.compiles.length;
    const res = await call(r, "k:v");
    assert.equal(res.status, 200);
    assert.equal(r.wasm.compiles.length, compiles);
    assert.equal(r.steer.gets.length, 1, "the artifact store was read");
  });
});
