// ADR 0018 section 2: every declaration of a name that matches at the governing level applies, not only the most
// specific one.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { rig, seed } from "./dataPlane.helpers.ts";
import { assertProblem, makeCore } from "./helpers.ts";
import { putPublic } from "./invoke.helpers.ts";
import { NONE, objectRig, refusal, run, text } from "./object.helpers.ts";
import { ask, type Page } from "./objectQuery.helpers.ts";
import { backendOf, MOUNTS, REF } from "./secrets.helpers.ts";

const PUB = { read: ["public"], write: ["public"] };
const build = (dataProperties: unknown) => makeCore({ dataProperties } as never);
// Both orders of a list, since configuration order must never matter.
const orders = <T>(l: readonly T[]) => [l, [...l].reverse()];

afterEach(() => mock.restoreAll());

// The literal entry admits alice and bob, the `{id}` one alice and carol: only alice passes both.
const LISTS = [
  {
    pattern: "notes/1",
    name: "x",
    acl: { read: ["sub:alice", "sub:bob"], write: ["sub:alice", "sub:bob"] },
  },
  {
    pattern: "notes/{id}",
    name: "x",
    acl: { read: ["sub:alice", "sub:carol"], write: ["sub:alice", "sub:carol"] },
  },
];
const PEOPLE = ["alice", "bob", "carol"] as const;

describe("each acl list must admit the caller", () => {
  it("GET shows the member only to a caller both read lists name", async () => {
    for (const dataProperties of orders(LISTS)) {
      const r = rig({ dataProperties });
      await seed(r.inner, "/notes/1", { policy: PUB, members: { x: "s", n: 1 } });
      await seed(r.inner, "/notes/2", { policy: PUB, members: { x: "s", n: 1 } });
      const sees = async (path: string, as: string) =>
        "x" in (await (await r.call("GET", path, { as })).json());
      assert.deepEqual(await Promise.all(PEOPLE.map((as) => sees("/notes/1", as))), [
        true,
        false,
        false,
      ]);
      assert.deepEqual(
        await Promise.all(PEOPLE.map((as) => sees("/notes/2", as))),
        [true, false, true],
        "the literal entry says nothing about another object",
      );
    }
  });

  it("PUT is 403 unless both write lists name the caller, and changes nothing", async () => {
    for (const dataProperties of orders(LISTS)) {
      const r = rig({ dataProperties });
      await seed(r.inner, "/notes/1", { policy: PUB, members: { x: "s" } });
      for (const as of ["bob", "carol"]) {
        for (const x of ["new", null]) {
          await assertProblem(
            await r.call("PUT", "/notes/1", { as, body: { x } }),
            403,
            "forbidden",
          );
        }
      }
      assert.deepEqual((await r.inner.getObject("/notes/1"))?.members, { x: "s" });
      assert.equal(
        (await r.call("PUT", "/notes/1", { as: "alice", body: { x: "new" } })).status,
        200,
      );
    }
  });

  it("a verb's getAt, shapeAt and query show it to neither, and setAt ends the frame", async () => {
    for (const dataProperties of orders(LISTS)) {
      const r = objectRig({ dataProperties });
      await seed(r.inner, "/notes/1", { policy: PUB, members: { x: "s", n: 1 } });
      r.use(async (o) => [
        await o.getAt?.("notes/1", "x"),
        ((await o.shapeAt?.("notes/1")) as { properties: string[] } | undefined)?.properties,
        ((await ask(o, { prefix: "notes/", predicate: ["x", "s"] })) as Page).objects.length,
      ]);
      await putPublic(r, "z:v");
      assert.deepEqual((await run(r, "z:v", "alice")).out, [text("s"), ["x", "n"], 1]);
      for (const as of ["bob", "carol"]) {
        assert.deepEqual((await run(r, "z:v", as)).out, [NONE, ["n"], 0], as);
      }
      r.use(async (o) => {
        await refusal(() => o.setAt?.("notes/1", "x", text("new")));
        return "caught";
      });
      for (const as of ["bob", "carol"])
        assert.equal((await run(r, "z:v", as)).res.status, 403, as);
      assert.deepEqual((await r.inner.getObject("/notes/1"))?.members, { x: "s", n: 1 });
      assert.equal((await run(r, "z:v", "alice")).res.status, 200);
      assert.deepEqual((await r.inner.getObject("/notes/1"))?.members, { x: "new", n: 1 });
    }
  });

  it("setAtIf compares for no caller one of the read lists refuses", async () => {
    const decls = LISTS.map((d) => ({ ...d, acl: { read: d.acl.read, write: ["public"] } }));
    for (const dataProperties of orders(decls)) {
      const r = objectRig({ dataProperties });
      await seed(r.inner, "/notes/1", { policy: PUB, members: { x: "s" } });
      r.use(
        async (o) =>
          (await refusal(() => o.setAtIf?.("notes/1", "x", text("new"), text("s")))).code,
      );
      await putPublic(r, "z:v");
      for (const as of ["bob", "carol"]) {
        assert.equal((await run(r, "z:v", as)).out, "precondition-failed", as);
      }
      assert.equal((await run(r, "z:v", "alice")).out, "ok");
    }
  });

  it("an inherited value and a default need each read list too", async () => {
    const decls = [
      {
        pattern: "notes/1",
        name: "x",
        inherit: true,
        default: "d",
        acl: { read: ["sub:alice", "sub:bob"] },
      },
      { pattern: "notes/{id}", name: "x", acl: { read: ["sub:alice", "sub:carol"] } },
    ];
    for (const dataProperties of orders(decls)) {
      for (const [members, want] of [
        [{ x: "up" }, "up"],
        [{ n: 1 }, "d"],
      ] as const) {
        const r = rig({ dataProperties });
        await seed(r.inner, "/notes", { policy: PUB, members });
        await seed(r.inner, "/notes/1", { policy: PUB, members: { n: 1 } });
        const got = await Promise.all(
          PEOPLE.map(async (as) => (await (await r.call("GET", "/notes/1", { as })).json()).x),
        );
        assert.deepEqual(got, [want, undefined, undefined]);
      }
    }
  });

  it("a holder lends its value only where each of its own read lists admits the caller", async () => {
    const decls = [{ pattern: "notes/1/{id}", name: "x", inherit: true }, ...LISTS];
    for (const dataProperties of orders(decls)) {
      const r = rig({ dataProperties });
      await seed(r.inner, "/notes/1", { policy: PUB, members: { x: "s" } });
      await seed(r.inner, "/notes/1/a", { policy: PUB, members: { n: 1 } });
      const got = await Promise.all(
        PEOPLE.map(async (as) => (await (await r.call("GET", "/notes/1/a", { as })).json()).x),
      );
      assert.deepEqual(got, ["s", undefined, undefined]);
    }
  });
});

describe("owner in the less specific list", () => {
  it("is the object's own owner for its value, and the holder's for an inherited one", async () => {
    const decls = [
      { pattern: "notes/1", name: "x", inherit: true },
      { pattern: "notes/{id}", name: "x", acl: { read: ["owner"] } },
    ];
    for (const dataProperties of orders(decls)) {
      const r = rig({ dataProperties });
      await seed(r.inner, "/notes", { owner: "bob", policy: PUB, members: { x: "up" } });
      const v = await seed(r.inner, "/notes/1", { owner: "alice", policy: PUB, members: { n: 1 } });
      const seen = () =>
        Promise.all(
          PEOPLE.map(async (as) => (await (await r.call("GET", "/notes/1", { as })).json()).x),
        );
      assert.deepEqual(await seen(), [undefined, "up", undefined]);
      await r.inner.putObject?.(
        "/notes/1",
        { owner: "alice", policy: PUB, members: { x: "own" } } as never,
        v,
      );
      assert.deepEqual(await seen(), ["own", "up", undefined]);
    }
  });
});

describe("two entries on a secret reference", () => {
  it("a stored connectors list is shown only to a caller both read lists name", async () => {
    const at = (l: (typeof LISTS)[number]) => ({
      ...l,
      pattern: l.pattern.replace("notes/1", "vault/db").replace("notes", "vault"),
      name: "connectors",
    });
    for (const dataProperties of orders(LISTS.map(at))) {
      const r = rig({ dataProperties, secrets: { mounts: MOUNTS, backend: backendOf() } });
      await seed(r.inner, REF, { policy: PUB, members: { connectors: "own" } });
      const got = await Promise.all(
        PEOPLE.map(async (as) => (await (await r.call("GET", REF, { as })).json()).connectors),
      );
      assert.deepEqual(got, ["own", undefined, undefined]);
    }
  });
});

describe("the root pattern", () => {
  it("is a level above {id}: its acl adds nothing where {id} declares the name", async () => {
    const decls = [
      { pattern: "", name: "x", acl: { read: ["sub:alice"] } },
      { pattern: "{id}", name: "x" },
    ];
    for (const dataProperties of orders(decls)) {
      const r = rig({ dataProperties });
      await seed(r.inner, "/notes", { policy: PUB, members: { x: "s" } });
      const res = await r.call("GET", "/notes", { as: "bob" });
      assert.deepEqual(await res.json(), { x: "s" });
    }
  });
});

describe("the other members of the combined rule", () => {
  it("a name is write-once if either entry is final, over the data plane and in a verb", async () => {
    for (const final of [0, 1]) {
      const decls = ["notes/1", "notes/{id}"].map((pattern, i) => ({
        pattern,
        name: "x",
        ...(i === final ? { final: true } : {}),
      }));
      for (const dataProperties of orders(decls)) {
        const r = objectRig({ dataProperties });
        await seed(r.inner, "/notes/1", { policy: PUB, members: { x: "s" } });
        await assertProblem(
          await r.call("PUT", "/notes/1", { as: "alice", body: { x: "new" } }),
          409,
          "property-final",
        );
        r.use(async (o) => {
          await o.setAt?.("notes/1", "x", text("new"));
          return "set";
        });
        await putPublic(r, "z:v");
        assert.equal((await run(r, "z:v", "alice")).res.status, 409);
        assert.deepEqual((await r.inner.getObject("/notes/1"))?.members, { x: "s" });
      }
    }
  });

  it("inherit and default come from the most specific entry", async () => {
    const wild = { pattern: "notes/{id}", name: "x", inherit: true, default: "wild" };
    for (const [literal, want] of [
      [{ pattern: "notes/1", name: "x", inherit: true, default: "literal" }, "literal"],
      [{ pattern: "notes/1", name: "x" }, undefined],
    ] as const) {
      for (const dataProperties of orders([literal, wild])) {
        const r = rig({ dataProperties });
        for (const p of ["/notes/1", "/notes/2"]) await seed(r.inner, p, { policy: PUB });
        const x = async (p: string) => (await (await r.call("GET", p, { as: "alice" })).json()).x;
        assert.equal(await x("/notes/1"), want);
        assert.equal(await x("/notes/2"), "wild");
      }
    }
  });

  it("three entries at one level all apply, and a shallower level adds nothing", async () => {
    const who = (...subs: string[]) => ({ read: subs.map((s) => `sub:${s}`) });
    const decls = [
      { pattern: "a/b", name: "x", acl: who("alice", "bob", "carol") },
      { pattern: "a/{id}", name: "x", acl: who("alice", "bob") },
      { pattern: "{id}/b", name: "x", acl: who("alice", "carol") },
      { pattern: "a", name: "x", acl: who("nobody") },
    ];
    for (const dataProperties of orders(decls)) {
      const r = rig({ dataProperties });
      await seed(r.inner, "/a/b", { policy: PUB, members: { x: "s" } });
      const got = await Promise.all(
        PEOPLE.map(async (as) => (await (await r.call("GET", "/a/b", { as })).json()).x),
      );
      assert.deepEqual(got, ["s", undefined, undefined]);
    }
  });
});

describe("overlapping entries at construction", () => {
  const shared = { name: "x", scope: "shared" };

  it("a shared entry that overlaps another of its name at one level throws and names the later entry", () => {
    for (const [a, b] of [
      [
        { pattern: "notes/1", ...shared },
        { pattern: "notes/{id}", ...shared },
      ],
      [
        { pattern: "notes/1", ...shared },
        { pattern: "notes/{id}", name: "x" },
      ],
      [
        { pattern: "{id}/b", name: "x" },
        { pattern: "a/{id}", ...shared },
      ],
    ]) {
      for (const pair of orders([a, b])) {
        assert.throws(
          () => build([{ pattern: "notes/1", name: "other" }, ...pair]),
          (e: unknown) => e instanceof TypeError && /\[2\]/.test(e.message),
        );
      }
    }
  });

  it("a shared entry beside one of another name, level or literal is accepted, with no warning", () => {
    const warn = mock.method(console, "warn", () => {});
    build([
      { pattern: "notes/{id}", ...shared },
      { pattern: "notes/1", name: "y" },
      { pattern: "notes/1/a", name: "x" },
      { pattern: "notes", name: "x" },
      { pattern: "tasks/1", name: "x" },
      { pattern: "", name: "x" },
      { pattern: "", name: "z" },
      { pattern: "{id}", name: "z", scope: "shared" },
    ]);
    assert.deepEqual(
      warn.mock.calls.filter((c) => /dataProperties/.test(String(c.arguments[0]))),
      [],
    );
  });

  it("two instance entries that overlap are accepted, and one warning names both", () => {
    const warn = mock.method(console, "warn", () => {});
    build([
      { pattern: "notes/1", name: "x" },
      { pattern: "tasks/1", name: "x" },
      { pattern: "notes/{id}", name: "x" },
    ]);
    const said = warn.mock.calls
      .map((c) => String(c.arguments[0]))
      .filter((m) => /dataProperties/.test(m));
    assert.equal(said.length, 1);
    assert.match(said[0] as string, /\[0\] and \[2\]/);
  });
});
