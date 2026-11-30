// ADR 0030 section 2: the SecretsBackend seam and memorySecrets(). The contract suite is the one a host runs against
// its own backend; the direct cases below state the same rules once more so a suite that registers nothing cannot
// pass for the seam.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as contract from "../src/contract/index.ts";
import * as core from "../src/index.ts";

// A namespace import, so a missing export fails each case by name instead of failing the file at link time.
const make = () => (core as unknown as { memorySecrets: () => Backend }).memorySecrets();
type Ref = { path: string; version: string };
type Backend = {
  put(r: Ref, v: unknown, o?: { signal?: AbortSignal }): Promise<void>;
  resolve(r: Ref, o?: { signal?: AbortSignal }): Promise<unknown>;
  delete(r: Ref, o?: { signal?: AbortSignal }): Promise<void>;
};
const A: Ref = { path: "/vault/a", version: "v1" };

describe("memorySecrets", () => {
  it("is exported from the core index", () => {
    assert.equal(typeof (core as Record<string, unknown>).memorySecrets, "function");
  });

  it("put then resolve returns an equal value", async () => {
    const b = make();
    await b.put(A, "s3cret");
    assert.equal(await b.resolve(A), "s3cret");
  });

  it("keeps two versions of one path, and two paths of one version, apart", async () => {
    const b = make();
    await b.put(A, "one");
    await b.put({ ...A, version: "v2" }, "two");
    await b.put({ ...A, path: "/vault/b" }, "other");
    assert.equal(await b.resolve(A), "one");
    assert.equal(await b.resolve({ ...A, version: "v2" }), "two");
    assert.equal(await b.resolve({ ...A, path: "/vault/b" }), "other");
  });

  it("resolves an absent ref to undefined", async () => {
    assert.equal(await make().resolve(A), undefined);
  });

  it("deletes one ref and leaves the others", async () => {
    const b = make();
    await b.put(A, "one");
    await b.put({ ...A, version: "v2" }, "two");
    await b.delete(A);
    assert.equal(await b.resolve(A), undefined);
    assert.equal(await b.resolve({ ...A, version: "v2" }), "two");
  });

  it("deletes an absent ref without failing, twice over", async () => {
    const b = make();
    await b.delete(A);
    await b.delete(A);
  });

  it("holds a clone: mutating the value put afterwards does not change what resolves", async () => {
    const b = make();
    const v = { k: ["a"] };
    await b.put(A, v);
    v.k.push("mutated");
    assert.deepEqual(await b.resolve(A), { k: ["a"] });
  });

  it("returns a clone: mutating a resolved value does not change what is stored", async () => {
    const b = make();
    await b.put(A, { k: ["a"] });
    const got = (await b.resolve(A)) as { k: string[] };
    got.k.push("mutated");
    assert.deepEqual(await b.resolve(A), { k: ["a"] });
  });

  it("accepts the request's AbortSignal on every call", async () => {
    const b = make();
    const signal = new AbortController().signal;
    await b.put(A, "x", { signal });
    assert.equal(await b.resolve(A, { signal }), "x");
    await b.delete(A, { signal });
  });

  it("two instances share nothing", async () => {
    const [x, y] = [make(), make()];
    await x.put(A, "x");
    assert.equal(await y.resolve(A), undefined);
  });
});

// The same rules as the suite a host runs. The name is the one the record's section 2 implies; ts-engineer owns it.
const suite = (contract as Record<string, unknown>).secretsBackendContract;
if (typeof suite === "function") {
  suite({ describe, it }, "memorySecrets", make);
} else {
  describe("the backend contract suite", () => {
    it("is exported as secretsBackendContract from the contract entry", () => {
      assert.equal(typeof suite, "function");
    });
  });
}
