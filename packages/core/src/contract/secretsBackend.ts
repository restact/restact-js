import assert from "node:assert/strict";
import type { SecretsBackend } from "../types.ts";
import type { TestApi } from "./index.ts";

type Factory = () => SecretsBackend | Promise<SecretsBackend>;

// Runs against any SecretsBackend so a host's backend is held to the same seam as memorySecrets().
export function secretsBackendContract(t: TestApi, name: string, make: Factory) {
  const A = { path: "/vault/a", version: "v1" };
  t.describe(`SecretsBackend contract: ${name}`, () => {
    t.it("put then resolve returns an equal value", async () => {
      const b = await make();
      await b.put(A, "s3cret");
      assert.equal(await b.resolve(A), "s3cret");
    });

    t.it("keeps two versions of one path, and two paths of one version, independent", async () => {
      const b = await make();
      await b.put(A, "one");
      await b.put({ ...A, version: "v2" }, "two");
      await b.put({ ...A, path: "/vault/b" }, "other");
      assert.equal(await b.resolve(A), "one");
      assert.equal(await b.resolve({ ...A, version: "v2" }), "two");
      assert.equal(await b.resolve({ ...A, path: "/vault/b" }), "other");
    });

    t.it("resolves an absent ref to undefined", async () => {
      assert.equal(await (await make()).resolve(A), undefined);
    });

    t.it("deletes one ref and leaves the others", async () => {
      const b = await make();
      await b.put(A, "one");
      await b.put({ ...A, version: "v2" }, "two");
      await b.delete(A);
      assert.equal(await b.resolve(A), undefined);
      assert.equal(await b.resolve({ ...A, version: "v2" }), "two");
    });

    t.it("deletes an absent ref without failing", async () => {
      const b = await make();
      await b.delete(A);
      await b.delete(A);
    });

    t.it("accepts the request's AbortSignal on every call", async () => {
      const b = await make();
      const { signal } = new AbortController();
      await b.put(A, "x", { signal });
      assert.equal(await b.resolve(A, { signal }), "x");
      await b.delete(A, { signal });
    });
  });
}
