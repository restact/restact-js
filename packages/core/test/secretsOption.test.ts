// ADR 0030 sections 1 and 8: the `secrets` option, its construction errors, mount matching and the discovery token.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CoreOptions } from "../src/index.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { assertProblem, DISCOVERY, makeCore } from "./helpers.ts";
import {
  backendOf,
  MOUNTS,
  mounted,
  OWNER_ONLY,
  PUT,
  REF,
  SEAL,
  sealed,
  send,
  VALUE,
} from "./secrets.helpers.ts";

const TOKEN = "secrets-management";
type Fetches = { core: { fetch: (q: Request, h: unknown, t: string | null) => Promise<Response> } };
const features = async (r: Fetches) => {
  const res = await r.core.fetch(new Request(`http://localhost${DISCOVERY}`), {}, DISCOVERY);
  return {
    text: await res.clone().text(),
    list: ((await res.json()) as { service: { features: string[] } }).service.features,
  };
};
const withSecrets = (secrets: unknown) => makeCore({ secrets } as unknown as Partial<CoreOptions>);

describe("createCore refuses a half-on feature with a TypeError (section 1)", () => {
  const ok = () => backendOf();
  const cases: [string, () => unknown][] = [
    ["no mounts", () => ({ mounts: [], backend: ok() })],
    ["mounts that is not an array", () => ({ mounts: "vault/{id}", backend: ok() })],
    ["an empty pattern", () => ({ mounts: [""], backend: ok() })],
    ["an empty segment", () => ({ mounts: ["vault//{id}"], backend: ok() })],
    ["an unterminated wildcard", () => ({ mounts: ["vault/{id"], backend: ok() })],
    ["a wildcard other than {id}", () => ({ mounts: ["{ws}/keys/{name}"], backend: ok() })],
    ["two equal patterns", () => ({ mounts: ["vault/{id}", "vault/{id}"], backend: ok() })],
    ["no backend", () => ({ mounts: MOUNTS })],
    ["a backend without put", () => ({ mounts: MOUNTS, backend: { ...ok(), put: undefined } })],
    [
      "a backend without resolve",
      () => ({ mounts: MOUNTS, backend: { ...ok(), resolve: undefined } }),
    ],
    [
      "a backend without delete",
      () => ({ mounts: MOUNTS, backend: { ...ok(), delete: undefined } }),
    ],
  ];
  for (const [name, mk] of cases) {
    it(name, () => assert.throws(() => withSecrets(mk()), TypeError));
  }

  it("a valid option constructs", () => {
    assert.doesNotThrow(() => withSecrets({ mounts: MOUNTS, backend: ok() }));
  });
});

describe("discovery (section 8)", () => {
  it("lists secrets-management exactly while the option is set", async () => {
    assert.ok((await features(mounted())).list.includes(TOKEN));
    assert.ok(!(await features(rig())).list.includes(TOKEN));
  });

  // The patterns are advertised through the seal entries, to a caller who could call one (seal.test.ts).
  it("shows an anonymous caller no mount pattern", async () => {
    const { text } = await features(mounted());
    assert.ok(!text.includes("vault/"));
  });
});

describe("mount matching (section 1)", () => {
  const stored = async (r: ReturnType<typeof mounted>, path: string) =>
    (await r.inner.getObject(path))?.members;
  const ordinary = async (r: ReturnType<typeof mounted>, path: string) => {
    const calls = r.b.ops.length;
    // Off the mount there is no seal, and a PUT of value is ordinary data.
    await assertProblem(await SEAL(r, "alice", { value: VALUE }, path), 404, "not-found");
    const res = await PUT(r, "alice", { value: VALUE }, path);
    assert.equal(res.status, 201, path);
    assert.deepEqual(
      await stored(r, path),
      { value: VALUE },
      `${path} keeps value as ordinary data`,
    );
    assert.equal(
      (await r.inner.getObject(path))?.policy,
      undefined,
      `${path} gets no stamped policy`,
    );
    // A count, not a path filter: a stray backend call under any other path would show too.
    assert.equal(r.b.ops.length, calls, `${path} never reaches the backend`);
  };

  it("a path with exactly the pattern's depth, matching its concrete segments, is a mount path", async () => {
    const r = mounted();
    await sealed(r, "alice", VALUE, "/vault/anything");
    assert.equal(r.b.ops.filter((o) => o.op === "put").length, 1);
    assert.ok(
      !JSON.stringify(await stored(r, "/vault/anything")).includes(VALUE),
      "the value is not stored",
    );
  });

  it("an ancestor, a descendant and a path with another concrete segment are ordinary", async () => {
    const r = mounted();
    await ordinary(r, "/vault");
    await ordinary(r, "/vault/a/b");
    await ordinary(r, "/other/db");
  });

  it("a {id} segment matches any one segment, wherever it sits", async () => {
    const r = mounted({ mounts: ["orgs/{id}/keys/{id}"] });
    await sealed(r, "alice", VALUE, "/orgs/o1/keys/k1");
    assert.equal(r.b.ops.filter((o) => o.op === "put").length, 1);
    await ordinary(r, "/orgs/o1/keys"); // an ancestor of the mount path
    await ordinary(r, "/orgs/o1/keys/k1/x"); // a descendant
  });

  it("every configured pattern is a mount", async () => {
    const r = mounted({ mounts: ["vault/{id}", "tokens/{id}"] });
    for (const p of ["/vault/a", "/tokens/b"]) await sealed(r, "alice", VALUE, p);
    assert.equal(r.b.ops.filter((o) => o.op === "put").length, 2);
  });

  it("without the option, value is ordinary data on every path", async () => {
    const r = rig();
    const res = await r.call("PUT", REF, { as: "alice", body: { value: VALUE } });
    assert.equal(res.status, 201);
    assert.deepEqual((await r.inner.getObject(REF))?.members, { value: VALUE });
    assert.equal((await r.inner.getObject(REF))?.policy, undefined);
    const got = await (await r.call("GET", REF, { as: "alice" })).json();
    assert.deepEqual(got, { value: VALUE });
  });

  it("a mount does not change an unrelated object's policy handling", async () => {
    const r = mounted();
    await seed(r.inner, "/pets/fido", { policy: OWNER_ONLY, members: { value: "x" } });
    const res = await send(r, "GET", "/pets/fido", "alice");
    assert.deepEqual(await res.json(), { value: "x" });
  });
});
