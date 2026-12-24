// ADR 0031 section 3: a malformed query prefix ends the invocation 422 invalid-input. What the refusal discloses and
// drops, what is decided before it, and who sees it. A stub runner over a real core.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy } from "./deploy.helpers.ts";
import { put, putPublic } from "./invoke.helpers.ts";
import { IN_PROCESS, NONE, objectRig, refusal } from "./object.helpers.ts";
import {
  answer,
  as,
  ask,
  EMPTY,
  FULL,
  HOSTS,
  json,
  mk,
  type Page,
  POOL,
  PREFIX_REFUSAL,
  PUB,
  paths,
  refusedPrefix,
  seed,
  storeCalls,
  text,
} from "./objectQuery.helpers.ts";

const MARK = "zq-guessed-name";
const BAD_CURSOR = { orderValue: "x", path: "ws/a" };
const calls = (route: string) => `calls=${encodeURIComponent(route)}`;

describe("the refusal of a malformed prefix (ADR 0031 section 3)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: neither the detail nor any part of the body holds the prefix`, async () => {
      const r = await mk(h);
      for (const prefix of [MARK, `ws//${MARK}/`, `${MARK}:x/`, `ws/../${MARK}/`]) {
        for (const catches of [false, true]) {
          let seen: string | undefined;
          const res = await answer(r, "bob", async (o) => {
            if (!catches) return ask(o, { prefix });
            seen = (await refusal(() => ask(o, { prefix }))).message;
            return "ok";
          });
          const text = await refusedPrefix(res);
          assert.ok(!text.includes(MARK), text);
          // asserted out here: inside the verb the 422 would hide a failure
          if (catches) assert.equal(seen, PREFIX_REFUSAL);
        }
      }
    });

    // Anyone who may create in a collection picks its row names, so a braced one must not end a shared verb.
    it(`${h.name}: a verb that queries under every row answers 200 when a row's path holds braces`, async () => {
      const r = await mk(h);
      for (const p of ["posts/a", "posts/a/c", "posts/{x}", "posts/{x}/c"])
        await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      const under = await as<Record<string, string[]>>(r, "bob", async (o) => {
        const res: Record<string, string[]> = {};
        for (const row of (await ask(o, { prefix: "posts/" })).objects)
          res[row.path] = paths(await ask(o, { prefix: `${row.path}/` }));
        return res;
      });
      assert.deepEqual(under, {
        "posts/a": ["posts/a/c"],
        "posts/a/c": [],
        "posts/{x}": ["posts/{x}/c"],
        "posts/{x}/c": [],
      });
    });

    // The same for a path at the limit: its owner must not end another principal's verb.
    it(`${h.name}: a verb that queries under every row answers 200 when a row's path is at maxPathBytes`, async () => {
      const r = await mk(h, { maxPathBytes: 32 });
      const longest = `posts/${"a".repeat(26)}`;
      for (const p of ["posts/a", "posts/a/c", longest])
        await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      const under = await as<Record<string, string[]>>(r, "bob", async (o) => {
        const res: Record<string, string[]> = {};
        for (const row of (await ask(o, { prefix: "posts/" })).objects)
          res[row.path] = paths(await ask(o, { prefix: `${row.path}/` }));
        return res;
      });
      assert.deepEqual(under, { "posts/a": ["posts/a/c"], "posts/a/c": [], [longest]: [] });
    });

    it(`${h.name}: getAt and shapeAt read every row the page holds, one with braces too`, async () => {
      const r = await mk(h);
      for (const p of ["posts/a", "posts/{x}", "posts/x}", "{y}/b"])
        await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: { at: p } });
      const read = await as<unknown[]>(r, "bob", async (o) => {
        const rows = (await ask(o)).objects;
        return Promise.all(rows.map(async (x) => [x.path, await o.getAt?.(x.path, "at")]));
      });
      assert.deepEqual(
        read,
        ["posts/a", "posts/x}", "posts/{x}", "{y}/b"].map((p) => [p, text(p)]),
      );
      if (h.tier !== "full") return;
      const shape = await as<{ properties: string[] }>(r, "bob", (o) => o.shapeAt?.("posts/{x}"));
      assert.deepEqual(shape.properties, ["at"]);
      const parent = await as<{ children: string[] }>(r, "bob", (o) => o.shapeAt?.("posts"));
      assert.deepEqual(parent.children, ["posts/a", "posts/x}", "posts/{x}"]);
    });

    it(`${h.name}: getAt of a braced path the caller may not read is none`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/posts/{x}", {
        owner: "alice",
        policy: { read: ["owner"] },
        members: { n: 1 },
      });
      assert.equal(await as(r, "bob", (o) => o.getAt?.("posts/{x}", "n")), NONE);
      assert.deepEqual(await as(r, "alice", (o) => o.getAt?.("posts/{x}", "n")), json("1"));
    });

    it(`${h.name}: the prefix is judged before the cursor, order-by and predicate`, async () => {
      const r = await mk(h);
      for (const extra of [
        { cursor: BAD_CURSOR },
        { orderBy: 5 as never },
        { predicate: [1, 2] as never },
      ]) {
        await refusedPrefix(await answer(r, "bob", (o) => ask(o, { prefix: "ws", ...extra })));
      }
    });

    it(`${h.name}: a well-formed prefix with an undecodable cursor is still an empty page and reads nothing`, async () => {
      const r = await mk(h);
      let page: Page | undefined;
      const made = await storeCalls(r, async (o) => {
        page = await ask(o, { prefix: "ws/", cursor: BAD_CURSOR });
        return "ok";
      });
      assert.deepEqual(page, EMPTY);
      assert.deepEqual(made, []);
    });

    it(`${h.name}: a function verb gets the refusal too`, async () => {
      const r = await mk(h);
      const res = await answer(r, "bob", (o) => ask(o, { prefix: "ws" }), ":f", "GET");
      await refusedPrefix(res, ":f");
    });

    it(`${h.name}: a verb denied the object capability gets the empty page whatever the prefix`, async () => {
      const r = await mk(h);
      await putPublic(r, "d:v", { query: "object=deny" });
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: MARK }), "d:v");
      assert.deepEqual(page, EMPTY);
    });

    if (h.tier !== "read") continue;
    it(`${h.name}, store without scan: a malformed prefix is the empty page`, async () => {
      const r = await mk(h, { objects: (i) => ({ ...i, scan: undefined }) as typeof i });
      let page: Page | undefined;
      const made = await storeCalls(r, async (o) => {
        page = await ask(o, { prefix: MARK });
        return "ok";
      });
      assert.deepEqual(page, EMPTY);
      assert.deepEqual(made, []);
    });
  }

  // Only a full host writes.
  for (const h of FULL) {
    it(`${h.name}: setAt, setAtIf and removeAt act on a braced row under the object's own policy`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/posts/{x}", { owner: "alice", policy: PUB, members: { n: 1, m: 2 } });
      await seed(r.inner, "/posts/x", { owner: "alice", policy: PUB, members: { n: 1 } });
      const denied = await as<{ code: string }>(r, "bob", (o) =>
        refusal(() => o.setAt?.("posts/{x}", "n", json("9"))),
      );
      assert.equal(denied.code, "forbidden");
      await as(r, "alice", async (o) => {
        await o.setAt?.("posts/{x}", "n", json("5"));
        await o.setAtIf?.("posts/{x}", "n", json("6"), json("5"));
        await o.removeAt?.("posts/{x}", "m");
        return "ok";
      });
      assert.deepEqual((await r.inner.getObject("/posts/{x}"))?.members, { n: 6 });
      assert.deepEqual((await r.inner.getObject("/posts/x"))?.members, { n: 1 }, "not a pattern");
    });

    it(`${h.name}: the bound object's buffered writes are dropped, and the host answers the next call`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: { n: 1 } });
      await put(r, "a/b:w");
      const res = await answer(
        r,
        "alice",
        async (o) => {
          await o.set?.("n", json("9"));
          await o.set?.("m", json("1"));
          await refusal(() => ask(o, { prefix: MARK }));
          return "the verb's own answer";
        },
        "a/b:w",
      );
      await refusedPrefix(res, ":w");
      assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 1 }, "nothing was stored");
      assert.equal((await answer(r, "alice", () => "up")).status, 200);
    });

    it(`${h.name}: an HTTP verb's held writes to other objects are dropped`, async () => {
      const r = objectRig({ ...(h.pool ? {} : { flags: IN_PROCESS }), http: true });
      await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/a/c", { owner: "alice", policy: PUB, members: { n: 5 } });
      const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
      assert.equal(d.status, 201, await d.clone().text());
      let ran = false;
      r.use(async (o) => {
        await o.setAt?.("a/c", "n", json("6"));
        await o.setAt?.("a/new", "n", json("8"));
        await refusal(() => ask(o, { prefix: MARK }));
        ran = true;
        return "the verb's own answer";
      });
      const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
      assert.ok(ran, "the verb ran to its end (the intercept fired)");
      await refusedPrefix(res, ":h");
      assert.deepEqual((await r.inner.getObject("/a/c"))?.members, { n: 5 });
      assert.equal(await r.inner.getObject("/a/new"), undefined);
    });
  }

  for (const h of POOL) {
    it(`${h.name}: a composing parent sees the callee's invalid-input`, async () => {
      const r = await mk(h);
      await put(r, "c/d:v", { src: "child" });
      await put(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
      let seen: { code: string; message: string } | undefined;
      r.use(async (o, c) => {
        if (c.source === "child") return ask(o, { prefix: MARK });
        const { compose } = c.opts.imports as {
          compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> };
        };
        seen = await refusal(() =>
          compose.invoke("c/d:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs }),
        );
        return "parent";
      });
      const res = await r.call("POST", "/p/q:v", { as: "alice", body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(seen?.code, "invalid-input");
      assert.ok(seen?.message.includes(PREFIX_REFUSAL), seen?.message);
      assert.ok(!seen?.message.includes(MARK), seen?.message);
    });
  }
});
