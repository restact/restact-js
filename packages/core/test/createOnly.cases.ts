// Create-only uploads (`If-None-Match: *` on POST /act/modules, draft Creating a verb) on one store: the existence check
// and the creation are one atomic step. Run on the memory store here and on each SQL store in store-sql.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { deploy, ROUTE, SRC, SRC2 } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

type Stores = { objects: ObjectStore; verbs: VerbStore };
const [PATTERN, NAME] = ROUTE.split(":") as [string, string];
const CREATE_ONLY = { "if-none-match": "*" };

// Holds the first two reads of a definition until both have answered, so both uploads decide on "no definition" and
// only the store's conditional write can tell them apart.
function paired(verbs: VerbStore) {
  const seen: unknown[] = [];
  let release = () => {};
  const both = new Promise<void>((r) => {
    release = r;
  });
  const wrapped = new Proxy(verbs, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (k !== "get") return typeof v === "function" ? v.bind(t) : v;
      return async (...a: Parameters<VerbStore["get"]>) => {
        const found = await t.get(...a);
        if (seen.length < 2) {
          seen.push(found);
          if (seen.length === 2) release();
          await both;
        }
        return found;
      };
    },
  });
  return { wrapped, seen };
}

export function createOnlyUploads(label: string, make: () => Stores | Promise<Stores>) {
  describe(`${label}: an upload with If-None-Match: *`, () => {
    it("creates a verb, and is 412 with nothing changed once the definition exists", async () => {
      const s = await make();
      const r = rig({ objects: () => s.objects, verbs: () => s.verbs });
      const up = (src: string) => deploy(r, ROUTE, { as: "alice", src, headers: CREATE_ONLY });
      assert.equal((await up(SRC)).status, 201);
      const before = await s.verbs.get(PATTERN, NAME);
      assert.ok(before, "the verb is stored");
      await assertProblem(await up(SRC2), 412, "precondition-failed");
      assert.deepEqual(await s.verbs.get(PATTERN, NAME), before);
    });

    // The two bindings write through different statements: strict ties the write to the anchor object.
    for (const objectBinding of ["strict", "implicit"] as const) {
      it(`two concurrent uploads that both found no definition: one 201, one 412 (${objectBinding} binding)`, async () => {
        const s = await make();
        if (objectBinding === "strict") await seed(s.objects, `/${PATTERN}`);
        const { wrapped, seen } = paired(s.verbs);
        const r = rig({
          objects: () => s.objects,
          verbs: () => wrapped,
          objectBinding,
          noAnchors: true,
        });
        const sent = [SRC, SRC2];
        const res = await Promise.all(
          sent.map((src) => deploy(r, ROUTE, { as: "alice", src, headers: CREATE_ONLY })),
        );
        assert.deepEqual(seen, [undefined, undefined], "both uploads read no definition");
        assert.deepEqual(res.map((x) => x.status).sort(), [201, 412]);
        const won = res.findIndex((x) => x.status === 201);
        await assertProblem(res[1 - won] as Response, 412, "precondition-failed");
        const rec = await s.verbs.get(PATTERN, NAME);
        assert.equal(new TextDecoder().decode(rec?.code), sent[won], "the winner's code is stored");
      });
    }
  });
}
