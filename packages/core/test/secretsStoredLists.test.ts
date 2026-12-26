// The Connectors draft (Destination affinity) and the HTTP Verbs draft (the verifiers member): `connectors` and
// `verifiers` come only from what the reference stores, and no read of it shows an inherited, default or shared value.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { put } from "./invoke.helpers.ts";
import { type Obj, objectRig, run, seed, text } from "./object.helpers.ts";
import { ask, type Page } from "./objectQuery.helpers.ts";
import { backendOf, MOUNTS, mounted, OWNER_ONLY, REF, send } from "./secrets.helpers.ts";

const NAMES = ["connectors", "verifiers"] as const;
const OPEN = { read: ["public"], write: ["owner"], delete: ["owner"] };
const DEFAULT = "declared-default";
const PARENT = "held-by-the-parent";
const OWN = "stored-on-the-reference";
const SHARED = "shared-by-the-pattern";
const PATTERNS = ["vault/{id}", "pets/{id}"];
const decls = (name: string, extra: object = {}) =>
  PATTERNS.map((pattern) => ({ pattern, name, inherit: true, default: DEFAULT, ...extra }));

for (const name of NAMES) {
  describe(`${name} at a mount path is the stored member alone`, () => {
    for (const [source, parent, control] of [
      ["a declared default", undefined, DEFAULT],
      ["an inherited value", { [name]: PARENT }, PARENT],
    ] as const) {
      it(`GET shows no value from ${source}, and the entity tag covers none`, async () => {
        const open = async (dataProperties: unknown) => {
          const r = mounted({ dataProperties });
          await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "a" } });
          await seed(r.inner, "/pets/fido", { members: { label: "a" } });
          if (parent) {
            await seed(r.inner, "/vault", { members: parent });
            await seed(r.inner, "/pets", { members: parent });
          }
          return r;
        };
        const r = await open(decls(name));
        const fido = await (await send(r, "GET", "/pets/fido", "alice")).json();
        assert.deepEqual(fido, { label: "a", [name]: control }, "it applies outside the mount");
        const res = await send(r, "GET", REF, "alice");
        assert.deepEqual(await res.json(), { label: "a" });
        const plain = await send(await open([]), "GET", REF, "alice");
        assert.equal(res.headers.get("etag"), plain.headers.get("etag"));
      });
    }

    it("GET shows a stored value, whatever the parent holds", async () => {
      const r = mounted({ dataProperties: decls(name) });
      await seed(r.inner, "/vault", { members: { [name]: PARENT } });
      await seed(r.inner, REF, { policy: OWNER_ONLY, members: { [name]: OWN } });
      assert.deepEqual(await (await send(r, "GET", REF, "alice")).json(), { [name]: OWN });
    });

    it("the declaration's read list still withholds a stored value, and nothing takes its place", async () => {
      const r = mounted({ dataProperties: decls(name, { acl: { read: ["owner"] } }) });
      await seed(r.inner, "/vault", { owner: "bob", members: { [name]: PARENT } });
      await seed(r.inner, REF, { policy: OPEN, members: { label: "a", [name]: OWN } });
      assert.deepEqual(await (await send(r, "GET", REF, "bob")).json(), { label: "a" });
      assert.deepEqual(await (await send(r, "GET", REF, "alice")).json(), {
        label: "a",
        [name]: OWN,
      });
    });

    // Every read a verb has, bound to the reference at `at` and naming it.
    const reads = (at: string, sought: string) => async (o: Obj) => {
      const page: Page = await ask(o, { prefix: `${at.split("/")[0]}/` });
      return {
        get: await o.get?.(name),
        getAt: await o.getAt?.(at, name),
        shape: (
          (await o.shapeAt?.(at)) as { properties: string[] } | undefined
        )?.properties.includes(name),
        query: page.objects.find((x) => x.path === at)?.properties.find(([k]) => k === name)?.[1],
        matched: (
          await ask(o, { prefix: `${at.split("/")[0]}/`, predicate: [name, sought] })
        ).objects.map((x) => x.path),
      };
    };
    const NOTHING = { get: "<none>", getAt: "<none>", shape: false, query: "<none>", matched: [] };
    const verbRig = async (dataProperties: unknown, stored: Record<string, string> = {}) => {
      const r = objectRig({
        dataProperties,
        secrets: { mounts: MOUNTS, backend: backendOf() },
      });
      await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "a", ...stored } });
      await seed(r.inner, "/pets/fido", { members: { label: "a", ...stored } });
      await put(r, "vault/db:v");
      await put(r, "pets/fido:v");
      return r;
    };
    const ask2 = async (r: Awaited<ReturnType<typeof verbRig>>, at: string, sought = DEFAULT) => {
      r.use(reads(at, sought));
      const res = await run(r, `${at}:v`);
      assert.equal(res.status, 200, JSON.stringify(res.out));
      return res.out;
    };

    it("a verb's get, getAt, shapeAt and query show no default", async () => {
      const r = await verbRig(decls(name));
      const shown = text(DEFAULT);
      assert.deepEqual(
        await ask2(r, "pets/fido"),
        { get: shown, getAt: shown, shape: true, query: shown, matched: ["pets/fido"] },
        "it applies outside the mount",
      );
      assert.deepEqual(await ask2(r, "vault/db"), NOTHING);
    });

    it("a verb's reads show a stored value", async () => {
      const r = await verbRig(decls(name), { [name]: OWN });
      const shown = text(OWN);
      assert.deepEqual(await ask2(r, "vault/db", OWN), {
        get: shown,
        getAt: shown,
        shape: true,
        query: shown,
        matched: ["vault/db"],
      });
    });

    it("a verb's reads show no shared value", async () => {
      const r = await verbRig(
        PATTERNS.map((pattern) => ({ pattern, name, scope: "shared", acl: { read: ["public"] } })),
      );
      for (const pattern of PATTERNS) {
        await seed(r.inner, `/@shared/${pattern}`, { owner: null, members: { [name]: SHARED } });
      }
      const shown = text(SHARED);
      assert.deepEqual(
        await ask2(r, "pets/fido", SHARED),
        { get: shown, getAt: shown, shape: true, query: shown, matched: ["pets/fido"] },
        "it applies outside the mount",
      );
      assert.deepEqual(await ask2(r, "vault/db", SHARED), NOTHING);
    });
  });
}

it("a verb's get and getAt give the stored version where version is declared shared", async () => {
  const r = objectRig({
    dataProperties: [
      { pattern: "vault/{id}", name: "version", scope: "shared", acl: { read: ["public"] } },
    ],
    secrets: { mounts: MOUNTS, backend: backendOf() },
  });
  await seed(r.inner, REF, { policy: OWNER_ONLY, members: { version: OWN } });
  await seed(r.inner, "/@shared/vault/{id}", { owner: null, members: { version: SHARED } });
  await put(r, "vault/db:v");
  r.use(async (o) => [await o.get?.("version"), await o.getAt?.("vault/db", "version")]);
  const res = await run(r, "vault/db:v");
  assert.deepEqual(res.out, [text(OWN), text(OWN)]);
});
