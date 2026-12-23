// ADR 0030 with ADR 0031: the verb reads that walk many objects (query, and scan beneath it) or bytes (getBytes,
// getBytesAt) never return `value` at a mount path. A legacy value written into the store before the mount existed and
// a value put through the mount are both covered, with predicates and an ordering that name `value`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IN_PROCESS } from "./compose.helpers.ts";
import { put } from "./invoke.helpers.ts";
import { type ORig, objectRig, run } from "./object.helpers.ts";
import { ask, FULL, type Host, mk, type Page, seed } from "./objectQuery.helpers.ts";
import { backendOf, MOUNTS, OWNER_ONLY, REF, VALUE } from "./secrets.helpers.ts";

const LEGACY = "legacy-planted-VALUE-55";
const secrets = () => ({ mounts: MOUNTS, backend: backendOf() });
const none = "<none>";

type Plant = "legacy" | "ordinary";
const PLANTS: [Plant, string][] = [
  ["legacy", LEGACY],
  ["ordinary", VALUE],
];

async function plant(r: ORig, how: Plant) {
  if (how === "legacy") {
    // Written straight to the store, as a record from before the mount was configured.
    await seed(r.inner, REF, {
      policy: OWNER_ONLY,
      members: { label: "db", version: "v-now", value: LEGACY },
    });
    return;
  }
  const made = await r.call("PUT", REF, { as: "alice", body: { label: "db" } });
  assert.equal(made.status, 201);
  const res = await r.call("POST", `${REF}:seal`, { as: "alice", body: { value: VALUE } });
  assert.equal(res.status, 200, "the secret was sealed through the mount");
}

// Runs fn as the verb and returns what it answered; the verb must have run (the intercept fired).
async function as<T>(r: ORig, fn: Parameters<ORig["use"]>[0], route = ":v"): Promise<T> {
  r.use(fn);
  const before = r.imports().length;
  const res = await run(r, route, "alice");
  assert.equal(res.status, 200, JSON.stringify(res.out));
  assert.equal(r.imports().length, before + 1, "the verb ran");
  return res.out as T;
}

for (const h of FULL as Host[]) {
  for (const [how, secret] of PLANTS) {
    describe(`query over a mount path, ${how} value, ${h.name}`, () => {
      const open = async () => {
        const r = await mk(h, { secrets: secrets() } as never);
        await plant(r, how);
        return r;
      };
      const noLeak = (x: unknown) =>
        assert.ok(!JSON.stringify(x).includes(secret), JSON.stringify(x));

      it("lists the object's metadata and no value property", async () => {
        const r = await open();
        const page = await as<Page>(r, (o) => ask(o, { prefix: "vault/" }));
        // The control: the row is there, so an empty page cannot pass for a hidden value.
        assert.deepEqual(
          page.objects.map((x) => x.path),
          ["vault/db"],
        );
        const names = page.objects[0]?.properties.map(([k]) => k) ?? [];
        assert.ok(names.includes("label"), names.join());
        assert.ok(!names.includes("value"), names.join());
        noLeak(page);
      });

      it("a predicate on value matches nothing, whether it names the stored text or another", async () => {
        const r = await open();
        const out = await as<Page[]>(r, async (o) => [
          await ask(o, { prefix: "vault/", predicate: ["value", secret] }),
          await ask(o, { prefix: "vault/", predicate: ["value", "something-else"] }),
        ]);
        for (const p of out) assert.deepEqual(p.objects, []);
        noLeak(out);
      });

      it("a predicate on a readable member still matches, so the empty pages above are real", async () => {
        const r = await open();
        const p = await as<Page>(r, (o) =>
          ask(o, { prefix: "vault/", predicate: ["label", "db"] }),
        );
        assert.deepEqual(
          p.objects.map((x) => x.path),
          ["vault/db"],
        );
        noLeak(p);
      });

      it("ordering by value shows no value in the order value, the cursor or the row", async () => {
        const r = await open();
        const out = await as<Page[]>(r, async (o) => [
          await ask(o, { prefix: "vault/", orderBy: "value", limit: 1 }),
          await ask(o, { prefix: "vault/", orderBy: "value", descending: true, limit: 1 }),
        ]);
        noLeak(out);
      });

      it("a query beginning above the mount sees the same", async () => {
        const r = await open();
        const out = await as<Page[]>(r, async (o) => [
          await ask(o, { prefix: "" }),
          await ask(o, { prefix: "", predicate: ["value", secret] }),
        ]);
        noLeak(out);
        for (const row of out[0]?.objects ?? []) {
          assert.ok(!row.properties.some(([k]) => k === "value"), JSON.stringify(row));
        }
        assert.deepEqual(out[1]?.objects, []);
      });
    });
  }
}

for (const [name, flags] of [
  ["the pool", undefined],
  ["in process", IN_PROCESS],
] as const) {
  for (const [how, secret] of PLANTS) {
    describe(`getBytes and getBytesAt at a mount path, ${how} value, ${name}`, () => {
      it("answer none for the bound object and for the path named, and show no value", async () => {
        const r = objectRig({ ...(flags ? { flags } : {}), secrets: secrets() } as never);
        await plant(r, how);
        await put(r, "vault/db:v");
        const out = await as<unknown[]>(
          r,
          (o) => {
            const b = o as unknown as {
              getBytes(...a: unknown[]): unknown;
              getBytesAt(...a: unknown[]): unknown;
            };
            return [
              b.getBytes(),
              b.getBytes("value"),
              b.getBytesAt(REF),
              b.getBytesAt(REF, "value"),
              b.getBytesAt("vault/db"),
            ];
          },
          "vault/db:v",
        );
        assert.deepEqual(out, [none, none, none, none, none]);
        assert.ok(!JSON.stringify(out).includes(secret));
      });
    });
  }
}
