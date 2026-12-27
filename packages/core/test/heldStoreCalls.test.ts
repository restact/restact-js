// A store may answer with a lazy thenable, one that runs its statement each time `then` is called, so each write
// and delete of a frame calls `then` on its answer once.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { seed } from "./dataPlane.helpers.ts";
import { OPEN, world } from "./heldGuard.helpers.ts";
import { asyncStore, text } from "./object.helpers.ts";

// Records one entry for each statement run.
const lazy = (ran: string[]) => (i: ObjectStore) => {
  const s = { ...i, ...asyncStore(i) };
  delete (s as { sync?: unknown }).sync;
  const deferred =
    (name: "putObject" | "deleteObject") =>
    (...a: unknown[]) => ({
      // biome-ignore lint/suspicious/noThenProperty: the lazy thenable is what is under test
      then(res: (v: unknown) => unknown, rej: (e: unknown) => unknown) {
        ran.push(`${name} ${String(a[0])}`);
        const run = i[name] as (...x: unknown[]) => unknown;
        return new Promise((ok) => ok(run.apply(i, a))).then(res, rej);
      },
    });
  return {
    ...s,
    putObject: deferred("putObject"),
    deleteObject: deferred("deleteObject"),
  } as unknown as ObjectStore;
};

describe("a store whose writes are lazy thenables runs one statement for each (#971)", () => {
  for (const http of [false, true]) {
    it(`${http ? "an HTTP" : "a plain"} frame: a write, a delete and a bound set`, async () => {
      const ran: string[] = [];
      const { answer, stored } = await world({
        http,
        opts: { ownerQuota: { objects: 9 }, objects: lazy(ran) },
        plant: async (r) => {
          await seed(r.inner, "/s", { owner: "carol", policy: OPEN });
          await seed(r.inner, "/t", { owner: "bob" });
        },
        paths: ["/s", "/t", "/a/b"],
        steps: async (o) => {
          await o.setAt?.("s", "v", text("1"));
          await o.deleteAt?.("t");
          await o.set?.("v", text("1"));
        },
      });
      assert.equal(answer.status, 200, answer.body);
      assert.deepEqual([...ran].sort(), ["deleteObject /t", "putObject /a/b", "putObject /s"]);
      assert.deepEqual(stored, { "/s": { n: 1, v: "1" }, "/t": undefined, "/a/b": { v: "1" } });
    });
  }
});
