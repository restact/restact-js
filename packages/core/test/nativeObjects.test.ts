// ADR 0040 section 2: ctx.objects and ctx.log, and the one queue every context call goes through. The object import's own
// checks (policy, ACL, scope, quota, purity, tier) hold for a native verb with no second implementation, so these cases
// are the same refusals an uploaded verb gets, seen through the handler.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NativeObjects, ObjectStore, VerbLogEntry } from "../src/index.ts";
import { seed } from "./dataPlane.helpers.ts";
import { assertProblem, outOk } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import {
  act,
  type Ctx,
  enc,
  fixed,
  flush,
  fn,
  noUnhandled,
  nrig,
  post,
  until,
  who,
} from "./native.helpers.ts";
import { readOnly } from "./object.helpers.ts";
import { PREFIX_REFUSAL } from "./objectQuery.helpers.ts";
import { OPEN } from "./setSubject.helpers.ts";

const lag = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (e as { code?: string }).code;

const world = async (entries: unknown, over: Parameters<typeof nrig>[1] = {}) => {
  const r = nrig(entries, { objectBinding: "implicit", noAnchors: true, ...over });
  await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
  await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
  return r;
};
type W = Awaited<ReturnType<typeof world>>;
const stored = async (r: W, p = "/a/b") =>
  ((await r.inner.getObject(p))?.members ?? {}) as Record<string, unknown>;
// Reports every error a context call rejected with, as [code, message], and "ok" for one that resolved.
const settle = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string; message?: string }) => [e.code, e.message],
  );

describe("a native action's writes", () => {
  it("commit at the frame's end and read back as the same value through the data plane and through a script verb's get", async () => {
    const r = await world([
      act("a/b:w", async (c: Ctx) => {
        await c.objects.set("n", 5);
        return enc("done");
      }),
    ]);
    assert.equal((await post(r, "a/b:w")).status, 200);
    assert.equal((await stored(r)).n, 5);
    const res = await r.call("GET", "/a/b", { as: "alice" });
    assert.match(await res.text(), /"n"\s*:\s*5\b/);
    // an uploaded function reads the same value through its own import
    await putRaw(r, "a/b:read", { declarations: { kind: "function" }, src: "read" });
    r.stub.handler = async (call) => {
      const o = (call.opts.imports as { object: { get(n: string): unknown } }).object;
      return outOk(JSON.stringify(await o.get("n")));
    };
    const read = await r.call("GET", "/a/b:read", { as: "alice" });
    assert.equal(read.status, 200);
    assert.deepEqual(JSON.parse(await read.text()), { tag: "json", val: "5" });
  });

  it("are held until the end: a handler that reads the bound object back sees its own write", async () => {
    const r = await world([
      act("a/b:w", async (c: Ctx) => {
        await c.objects.set("n", 7);
        return enc(JSON.stringify(await c.objects.get("n")));
      }),
    ]);
    const res = await post(r, "a/b:w");
    assert.equal(await res.text(), "7");
  });
});

describe("a native function's writes", () => {
  it("reject 403 forbidden-side-effect and store nothing", async () => {
    let got: unknown;
    const r = await world([
      fn("a/b:f", async (c: Ctx) => {
        got = await settle(c.objects.set("n", 1));
        return enc("x");
      }),
    ]);
    await r.call("GET", "/a/b:f", { as: "alice" });
    assert.deepEqual((got as string[])?.[0], "forbidden-side-effect", JSON.stringify(got));
    assert.ok(!("n" in (await stored(r))));
  });
});

describe("ctx.objects.delete and deleteAt", () => {
  // The typecheck gate fails where the public type lacks either member.
  type Deletes = Pick<NativeObjects, "delete" | "deleteAt">;
  const members = ["delete", "deleteAt"] satisfies (keyof Deletes)[];

  it("run in call order through the frame's queue: a get after the delete reads nothing", async () => {
    let seen: unknown[] = [];
    const r = await world([
      act("a/b:w", async (c: Ctx) => {
        const all = [c.objects.set("n", 1), c.objects.delete(), c.objects.get("n")];
        seen = await Promise.all(all.map(settle));
        return enc(String(await c.objects.get("n")));
      }),
    ]);
    const res = await post(r, "a/b:w");
    assert.equal(await res.text(), "undefined");
    assert.deepEqual(seen, ["ok", "ok", "ok"]);
    assert.equal(await r.inner.getObject("/a/b"), undefined, `${members[0]} removed the object`);
  });

  it("deleteAt of another path is gone at the call, and stays gone when the handler then throws", async () => {
    let atCall: unknown = "never ran";
    const r = await world([
      act("a/b:w", async (c: Ctx) => {
        await c.objects.deleteAt("x/y");
        atCall = await r.inner.getObject("/x/y");
        throw new Error("after");
      }),
    ]);
    assert.ok((await post(r, "a/b:w")).status >= 400);
    assert.equal(atCall, undefined);
    assert.equal(await r.inner.getObject("/x/y"), undefined);
  });

  it("a delete the handler does not survive leaves the bound object", async () => {
    let got: unknown;
    const r = await world([
      act("a/b:w", async (c: Ctx) => {
        got = await settle(c.objects.delete());
        throw new Error("after");
      }),
    ]);
    assert.ok((await post(r, "a/b:w")).status >= 400);
    assert.equal(got, "ok", "the delete was accepted and held");
    assert.ok(await r.inner.getObject("/a/b"));
  });

  it("a function's delete and deleteAt reject forbidden-side-effect and remove nothing", async () => {
    let got: unknown[] = [];
    const r = await world([
      fn("a/b:f", async (c: Ctx) => {
        got = [await settle(c.objects.delete()), await settle(c.objects.deleteAt("x/y"))];
        return enc("x");
      }),
    ]);
    await r.call("GET", "/a/b:f", { as: "alice" });
    assert.deepEqual(
      got.map((g) => (g as string[])[0]),
      ["forbidden-side-effect", "forbidden-side-effect"],
    );
    assert.ok(await r.inner.getObject("/a/b"));
    assert.ok(await r.inner.getObject("/x/y"));
  });

  it("under strict binding a native verb's own object is object-binding and stays", async () => {
    let got: unknown;
    const r = await world(
      [
        act("a/b:w", async (c: Ctx) => {
          got = await settle(c.objects.delete());
          return enc("x");
        }),
      ],
      { objectBinding: "strict" },
    );
    assert.equal((await post(r, "a/b:w")).status, 200);
    assert.equal((got as string[])?.[0], "object-binding", JSON.stringify(got));
    assert.ok(await r.inner.getObject("/a/b"));
  });
});

describe("the tier is the frame's effective grant", () => {
  const calls = (c: Ctx): [string, () => Promise<unknown>][] => [
    ["get", () => c.objects.get("n")],
    ["getAt", () => c.objects.getAt("x/y", "n")],
    ["set", () => c.objects.set("n", 1)],
    ["setAt", () => c.objects.setAt("x/y", "n", 1)],
    ["setAtIf", () => c.objects.setAtIf("x/y", "n", 1, null)],
    ["remove", () => c.objects.remove("n")],
    ["removeAt", () => c.objects.removeAt("x/y", "n")],
    ["delete", () => c.objects.delete()],
    ["deleteAt", () => c.objects.deleteAt("x/y")],
    ["shape", () => c.objects.shape()],
    ["shapeAt", () => c.objects.shapeAt("x/y")],
  ];
  const run = async (over: Parameters<typeof nrig>[1]) => {
    const seen: Record<string, unknown> = {};
    const r = await world(
      [
        act("a/b:v", async (c: Ctx) => {
          for (const [k, f] of calls(c)) seen[k] = await settle(f());
          return enc("done");
        }),
      ],
      over,
    );
    const res = await post(r, "a/b:v");
    assert.equal(res.status, 200, `the handler ran: ${await res.clone().text()}`);
    return { seen, res, r };
  };

  it("under grants object deny every objects call rejects 501 unsupported-feature", async () => {
    const { seen } = await run({ grants: { object: "deny" } });
    assert.equal(Object.keys(seen).length, 11, "every call was made");
    for (const [k, v] of Object.entries(seen))
      assert.equal((v as string[])[0], "unsupported-feature", k);
  });

  it("on a read-only ObjectStore every write rejects 403 forbidden and the reads answer", async () => {
    const { seen } = await run({ objects: readOnly });
    for (const k of ["set", "setAt", "setAtIf", "remove", "removeAt", "delete", "deleteAt"])
      assert.equal((seen[k] as string[])[0], "forbidden", k);
    for (const k of ["get", "getAt"]) assert.equal(seen[k], "ok", k);
  });

  it("a write outside the request's Restact-Write-Scope rejects 403 forbidden", async () => {
    let at: unknown;
    let bound: unknown;
    const r = await world([
      act("a/b:v", async (c: Ctx) => {
        bound = await settle(c.objects.set("n", 1));
        at = await settle(c.objects.setAt("x/y", "n", 1));
        return enc("done");
      }),
    ]);
    await r.call("POST", "/a/b:v", {
      as: "alice",
      body: "x",
      headers: { "restact-write-scope": '"a/b"' },
    });
    assert.equal(bound, "ok", "the write inside the scope is allowed");
    assert.equal((at as string[])[0], "forbidden");
  });

  it("a write past ownerQuota rejects 429 quota", async () => {
    let got: unknown;
    const r = await world(
      [
        act("a/b:v", async (c: Ctx) => {
          got = await settle(c.objects.setAt("x/y", "v", "z".repeat(40)));
          return enc("x");
        }),
      ],
      {
        ownerQuota: { objectBytes: 10 },
        objects: (i: ObjectStore) =>
          ({ ...i, usage: () => ({ objects: 0, bytes: 0 }) }) as ObjectStore,
      },
    );
    await post(r, "a/b:v");
    assert.equal((got as string[])?.[0], "quota", JSON.stringify(got));
  });
});

describe("ctx.objects.query", () => {
  const rows = (page: unknown) => {
    const p = page as {
      objects: { path: string; properties: unknown; orderValue: unknown }[];
      cursor: unknown;
    };
    return p.objects.map((o) => ({
      path: o.path,
      // the property list may be pairs or a record; either way the values are plain
      props: Object.fromEntries(
        Array.isArray(o.properties) ? o.properties : Object.entries(o.properties as object),
      ),
      orderValue: o.orderValue,
    }));
  };
  const seedQ = async (r: W) => {
    for (const [k, n] of [
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ] as const)
      await seed(r.inner, `/q/${k}`, { owner: "alice", policy: OPEN, members: { n, s: `t${k}` } });
  };

  it("returns plain JSON property values and orderValue, and an opaque cursor that reaches the next page", async () => {
    const pages: unknown[] = [];
    const r = await world([
      act("a/b:q", async (c: Ctx) => {
        const first = (await c.objects.query("q/", "n", false, undefined, 2, undefined)) as {
          cursor: unknown;
        };
        pages.push(first);
        pages.push(await c.objects.query("q/", "n", false, undefined, 2, first.cursor));
        return enc("done");
      }),
    ]);
    await seedQ(r);
    assert.equal((await post(r, "a/b:q")).status, 200);
    const [p1, p2] = pages as [{ cursor: unknown }, { cursor: unknown }];
    const r1 = rows(p1);
    assert.deepEqual(
      r1.map((x) => x.path.replace(/^\//, "")),
      ["q/a", "q/b"],
    );
    assert.equal(r1.length, 2);
    assert.deepEqual(
      r1.map((x) => x.props.n),
      [1, 2],
      "numbers, not tagged json",
    );
    assert.deepEqual(
      r1.map((x) => x.props.s),
      ["ta", "tb"],
      "strings, not tagged text",
    );
    assert.deepEqual(
      r1.map((x) => x.orderValue),
      [1, 2],
      "orderValue is plain like get's value",
    );
    assert.notEqual(p1.cursor ?? null, null, "a full page carries a cursor");
    const r2 = rows(p2);
    assert.equal(r2.length, 1, "the cursor reached the last row only");
    assert.deepEqual([r2[0]?.props.n, r2[0]?.orderValue], [3, 3]);
    assert.equal(p2.cursor ?? null, null, "the last page has no cursor");
  });

  it("with query ungranted rejects 501 unsupported-feature naming the query, not object access", async () => {
    let got: unknown;
    const r = await world(
      [
        act("a/b:q", async (c: Ctx) => {
          got = await settle(c.objects.query("q/", "n", false, undefined, 2, undefined));
          return enc("done");
        }),
      ],
      // A store with no scan: grants.query is off while the rest of the object import stays.
      { objects: (i: ObjectStore) => ({ ...i, scan: undefined }) as ObjectStore },
    );
    assert.equal((await post(r, "a/b:q")).status, 200, "the handler ran");
    const [code, message] = got as [string, string];
    assert.equal(code, "unsupported-feature", JSON.stringify(got));
    assert.doesNotMatch(String(message), /object access is not available here/);
  });
});

describe("ctx.log", () => {
  it("reaches core.invoke's onLog with the frame's route and depth", async () => {
    const seen: [VerbLogEntry, { route: string; depth: number }][] = [];
    const r = await world([
      act("a/b:v", (c: Ctx) => {
        c.log("one");
        c.log("two", "warn");
        return enc("x");
      }),
    ]);
    const res = await r.core.invoke("a/b:v", enc(""), {
      principal: who("alice"),
      onLog: (e, f) => seen.push([e, f]),
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(
      seen.map(([e]) => e.line),
      ["one", "two"],
    );
    assert.equal(seen[1]?.[0].level, "warn");
    for (const [, f] of seen) assert.deepEqual(f, { route: "a/b:v", depth: 0 });
  });

  it("is inside the tree's budget: lines past it are dropped and the sink is told", async () => {
    const seen: VerbLogEntry[] = [];
    const r = await world(
      [
        act("a/b:v", (c: Ctx) => {
          for (let i = 0; i < 6; i++) c.log(`line ${i}`);
          return enc("x");
        }),
      ],
      { maxTreeLogLines: 2 },
    );
    await r.core.invoke("a/b:v", enc(""), { principal: who("alice"), onLog: (e) => seen.push(e) });
    assert.equal(seen.filter((e) => e.stream === "log").length, 2, "two lines fit");
    assert.ok(
      seen.some((e) => e.stream === "dropped"),
      "the budget's marker arrives",
    );
  });
});

describe("one queue per frame", () => {
  const slowStore = (log: { active: number; most: number; order: string[] }) => (i: ObjectStore) =>
    ({
      ...i,
      putObject: async (p: string, n: never, v: never) => {
        log.active++;
        log.most = Math.max(log.most, log.active);
        log.order.push(p);
        await lag(15);
        log.active--;
        return i.putObject?.(p, n, v);
      },
    }) as ObjectStore;

  it("Promise.all over three setAt calls to other paths runs them one at a time, in the order they were made", async () => {
    const log = { active: 0, most: 0, order: [] as string[] };
    const r = await world(
      [
        act("a/b:v", async (c: Ctx) => {
          await Promise.all([
            c.objects.setAt("x/3", "n", 3),
            c.objects.setAt("x/1", "n", 1),
            c.objects.setAt("x/2", "n", 2),
          ]);
          return enc("ok");
        }),
      ],
      { objects: slowStore(log) },
    );
    for (const p of ["/x/1", "/x/2", "/x/3"])
      await seed(r.inner, p, { owner: "alice", policy: OPEN, members: {} });
    assert.equal((await post(r, "a/b:v")).status, 200);
    assert.deepEqual(
      log.order,
      ["/x/3", "/x/1", "/x/2"],
      "in call order, and the store saw the calls",
    );
    assert.equal(log.most, 1, "no two putObject calls overlapped");
  });

  it("Promise.all over two sets on the bound object that are over the byte cap together: the second in call order is 413 and only the first is stored", async () => {
    let code: unknown;
    const r = await world(
      [
        act("a/b:v", async (c: Ctx) => {
          try {
            await Promise.all([
              c.objects.set("p", "x".repeat(60)),
              c.objects.set("q", "y".repeat(60)),
            ]);
          } catch (e) {
            code = codeOf(e);
          }
          return enc("caught");
        }),
      ],
      { maxObjectBytes: 100 },
    );
    const res = await post(r, "a/b:v");
    assert.equal(code, "object-too-large");
    assert.equal(res.status, 200, "a handler that catches it and returns bytes answers 200");
    const m = await stored(r);
    assert.equal(m.p, "x".repeat(60));
    assert.ok(!("q" in m), "only the first value is stored");
  });

  it("ctx.compose takes its turn in the queue, and rejects 501 unsupported-feature where composition is not advertised", async () => {
    const order: string[] = [];
    let slow = true;
    const r = await world(
      [
        act("a/b:v", async (c: Ctx) => {
          const note = (k: string) => (p: Promise<unknown>) =>
            settle(p).then((x) => {
              order.push(k);
              return x;
            });
          const [g1, cmp, g2] = await Promise.all([
            note("get1")(c.objects.getAt("x/y", "n")),
            note("compose")(c.compose("a/b:child", enc("x"))),
            note("get2")(c.objects.getAt("x/y", "n")),
          ]);
          return enc(JSON.stringify([g1, cmp, g2]));
        }),
      ],
      {
        objects: (i: ObjectStore) =>
          ({
            ...i,
            getObject: async (p: string) => {
              if (p === "/x/y" && slow) await lag(30);
              return i.getObject(p);
            },
          }) as ObjectStore,
      },
    );
    const res = await post(r, "a/b:v");
    slow = false;
    assert.equal(res.status, 200);
    assert.deepEqual(
      order,
      ["get1", "compose", "get2"],
      "the compose call waited for the call before it",
    );
    const [, cmp] = JSON.parse(await res.text()) as [unknown, string[], unknown];
    assert.equal(cmp[0], "unsupported-feature");
  });
});

describe("a context refusal the handler never awaits (ADR 0040 section 2)", () => {
  it("a setAt the caller may not write, not awaited, answers 403 and not 200, stores nothing, and is no unhandled rejection", async (t) => {
    const un = noUnhandled(t);
    const r = await world([
      act("a/b:v", (c: Ctx) => {
        void c.objects.setAt("x/z", "n", 1); // not awaited
        return enc("bytes");
      }),
    ]);
    await seed(r.inner, "/x/z", {
      owner: "bob",
      policy: { read: ["public"], write: ["owner"] },
      members: {},
    });
    const res = await post(r, "a/b:v");
    assert.equal(res.status, 403, await res.clone().text());
    assert.ok(!("n" in (await stored(r, "/x/z"))), "nothing is stored");
    await un.check();
  });

  it("a get made from a timer after the handler returned, with a setAt still queued: REVOKED, no read, the setAt still runs, no unhandled rejection", async (t) => {
    const un = noUnhandled(t);
    const reads: string[] = [];
    let late: Promise<unknown> | undefined;
    let readsAtLate = -1;
    const r = await world(
      [
        act("a/b:v", (c: Ctx) => {
          void c.objects.getAt("x/y", "n"); // slow: holds the queue while the handler returns
          void c.objects.setAt("x/y", "n", 1); // queued behind it
          setTimeout(() => {
            readsAtLate = reads.length;
            late = c.objects.get("n"); // revoked, and never awaited
          }, 10);
          return enc("returned");
        }),
      ],
      {
        objects: (i: ObjectStore) =>
          ({
            ...i,
            getObject: async (p: string) => {
              reads.push(p);
              if (p === "/x/y") await lag(60);
              return i.getObject(p);
            },
          }) as ObjectStore,
      },
    );
    const res = await post(r, "a/b:v");
    assert.equal(res.status, 200, await res.clone().text());
    await until(() => late !== undefined, "the timer fired");
    const outcome = await settle(late as Promise<unknown>);
    assert.deepEqual(outcome, ["timeout", fixed("REVOKED")]);
    assert.equal(reads.length >= readsAtLate, true);
    assert.ok(!reads.slice(readsAtLate).includes("/a/b"), "the revoked get read no store");
    assert.equal((await stored(r, "/x/y")).n, 1, "the queued setAt still ran");
    await flush();
    await un.check();
  });
});

describe("ctx.objects.query: a malformed prefix (ADR 0031 section 3)", () => {
  const DETAIL = PREFIX_REFUSAL;
  for (const catches of [false, true]) {
    it(`rejects invalid-input and the invocation answers 422${catches ? " though the handler caught it" : ""}`, async () => {
      let got: unknown;
      const r = await world([
        act("a/b:q", async (c: Ctx) => {
          const p = c.objects.query("zq-guessed-name", undefined, false, undefined, 5, undefined);
          got = await settle(p);
          if (!catches) await p;
          return enc("done");
        }),
      ]);
      r.spy.calls.length = 0;
      const res = await post(r, "a/b:q");
      assert.deepEqual(got, ["invalid-input", DETAIL]);
      const text = await res.clone().text();
      const body = await assertProblem(res, 422, "invalid-input");
      assert.equal(body.detail, DETAIL);
      assert.ok(!text.includes("zq-guessed-name"), text);
      assert.ok(!r.spy.calls.includes("scan"), "no scan");
    });
  }
});

describe("ctx.objects.query: order values and the tiers (ADR 0040 section 2)", () => {
  type Page = { objects: { path: string; orderValue: unknown }[]; cursor?: unknown };
  const seedRows = async (r: W) => {
    await seed(r.inner, "/q/a", {
      owner: "alice",
      policy: OPEN,
      members: { rank: 1, title: "ta" },
    });
    await seed(r.inner, "/q/b", { owner: "alice", policy: OPEN, members: { title: "tb" } });
    await seed(r.inner, "/q/c", {
      owner: "alice",
      policy: OPEN,
      members: { rank: 3, title: "tc" },
    });
  };
  const ask = async (r: W) => {
    const res = await post(r, "a/b:q");
    assert.equal(res.status, 200, "the handler ran");
    return (await res.json()) as Page;
  };

  it("with no order-by, orderValue is the row's path as text", async () => {
    const r = await world([
      act("a/b:q", async (c: Ctx) =>
        enc(JSON.stringify(await c.objects.query("q/", undefined, false, undefined, 5, undefined))),
      ),
    ]);
    await seedRows(r);
    const page = await ask(r);
    assert.equal(page.objects.length, 3);
    for (const o of page.objects)
      assert.equal(o.orderValue, o.path, "the path text, not a number or null");
  });

  it("ordered by a property one row lacks, that row's orderValue is the empty string", async () => {
    const r = await world([
      act("a/b:q", async (c: Ctx) =>
        enc(JSON.stringify(await c.objects.query("q/", "rank", false, undefined, 5, undefined))),
      ),
    ]);
    await seedRows(r);
    const page = await ask(r);
    const by = Object.fromEntries(
      page.objects.map((o) => [o.path.replace(/^\//, ""), o.orderValue]),
    );
    assert.equal(by["q/b"], "", "a missing property orders as the empty string");
    assert.equal(by["q/a"], 1);
    assert.equal(by["q/c"], 3);
  });

  it("on a store without scan, a store with write methods rejects 501 with NATIVE_NO_QUERY itself", async () => {
    let got: unknown;
    const r = await world(
      [
        act("a/b:q", async (c: Ctx) => {
          got = await settle(c.objects.query("q/", "n", false, undefined, 2, undefined));
          return enc("done");
        }),
      ],
      { objects: (i: ObjectStore) => ({ ...i, scan: undefined }) as ObjectStore },
    );
    assert.equal((await post(r, "a/b:q")).status, 200, "the handler ran");
    assert.deepEqual(got, ["unsupported-feature", fixed("NATIVE_NO_QUERY")]);
  });

  it("on a read-tier store without scan, query resolves to a page with no rows and no cursor", async () => {
    let got: unknown;
    const r = await world(
      [
        act("a/b:q", async (c: Ctx) => {
          got = await c.objects.query("q/", "n", false, undefined, 2, undefined);
          return enc("done");
        }),
      ],
      { objects: (i: ObjectStore) => ({ ...readOnly(i), scan: undefined }) as ObjectStore },
    );
    await seedRows(r);
    assert.equal((await post(r, "a/b:q")).status, 200, "the handler ran");
    const page = got as { objects: unknown[]; cursor?: unknown };
    assert.deepEqual(page.objects, [], "an empty page");
    assert.equal(page.cursor ?? null, null, "no cursor");
  });
});
