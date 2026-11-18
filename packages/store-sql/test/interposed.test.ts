// Deterministic interleaving: a second connection to the same file writes the same key just before the store runs
// its k-th statement of one conditional write. A store that reads first and writes second would report a win it
// did not have for k = 2; a single-statement store has no second statement to interpose before.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { type SqliteLike, sqliteStore } from "../src/sqlite.ts";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "restact-interposed-"));
});
after(() => rm(dir, { recursive: true, force: true }));

type Store = ReturnType<typeof sqliteStore>;
type Ops = {
  create(s: Store, owner: string): string | false;
  replace(s: Store, owner: string, v: string): string | false;
  remove(s: Store, v: string): boolean;
  owner(s: Store): string | undefined; // the key's stored owner, if any
};
const obj = (owner: string) => ({ owner, members: {} });
const vrec = (owner: string) => ({
  pattern: "/p",
  name: "v",
  declarations: {},
  owner,
  lang: "javascript",
  code: new Uint8Array([1]),
});
const OPS: Record<"objects" | "verbs", Ops> = {
  objects: {
    create: (s, o) => s.objects.putObject?.("/k", obj(o), null) as string | false,
    replace: (s, o, v) => s.objects.putObject?.("/k", obj(o), v) as string | false,
    remove: (s, v) => s.objects.deleteObject?.("/k", v) as boolean,
    owner: (s) => (s.objects.getObject("/k") as { owner: string } | undefined)?.owner,
  },
  verbs: {
    create: (s, o) => s.verbs.put?.(vrec(o), null) as string | false,
    replace: (s, o, v) => s.verbs.put?.(vrec(o), v) as string | false,
    remove: (s, v) => s.verbs.delete?.("/p", "v", v) as boolean,
    owner: (s) => (s.verbs.get("/p", "v") as { owner: string } | undefined)?.owner,
  },
};

for (const kind of ["objects", "verbs"] as const) {
  const ops = OPS[kind];
  for (const what of ["create", "replace", "delete"] as const) {
    describe(`${kind}: ${what} with a rival write before statement k`, () => {
      for (const k of [1, 2, 3]) {
        it(`k=${k}: exactly one writer holds the key and the return value says which`, async () => {
          const file = join(dir, `${kind}-${what}-${k}.db`);
          const db = new DatabaseSync(file, { timeout: 5000 });
          const db2 = new DatabaseSync(file, { timeout: 5000 });
          let seen = 0;
          let armed = false;
          let rivalResult: string | boolean | undefined;
          let fired = false;
          let v0 = "";
          const rival = sqliteStore(db2);
          const fire = () => {
            fired = true;
            // The rival always writes at the version the store's caller read (or to an absent key).
            rivalResult =
              what === "create" ? ops.create(rival, "rival") : ops.replace(rival, "rival", v0);
          };
          const wrapped: SqliteLike = {
            prepare(sql) {
              const st = db.prepare(sql);
              const hook = () => {
                if (armed && ++seen === k) fire();
              };
              return {
                all: (...p) => {
                  hook();
                  return st.all(...(p as never[]));
                },
                run: (...p) => {
                  hook();
                  return st.run(...(p as never[]));
                },
              };
            },
          };
          try {
            const s = sqliteStore(wrapped); // schema installed unarmed
            if (what !== "create") v0 = ops.create(s, "seed") as string;
            armed = true;
            const mine =
              what === "create"
                ? ops.create(s, "me")
                : what === "replace"
                  ? ops.replace(s, "me", v0)
                  : ops.remove(s, v0);
            armed = false;
            const mineWon = mine !== false;
            const statementsSeen = seen;
            if (k === 1) {
              // Reported in the task report: one statement per conditional write.
              assert.equal(statementsSeen, 1, `statements the store ran for one ${what}`);
            }
            if (!fired) {
              // No k-th statement exists: the store finished first, so it holds the key alone.
              assert.ok(mineWon, "no rival ran, so the write won");
              return;
            }
            const stored = ops.owner(rival);
            const rivalWon = rivalResult !== false;
            assert.notEqual(
              mineWon,
              rivalWon,
              `exactly one writer won (mine ${mine}, rival ${rivalResult})`,
            );
            if (what === "delete") {
              assert.equal(stored, mineWon ? undefined : "rival");
            } else {
              assert.equal(stored, mineWon ? "me" : "rival", "the stored owner is the winner's");
            }
          } finally {
            db.close();
            db2.close();
          }
        });
      }
    });
  }
}
