// ADR 0028 section 8 (#338): setSubject and setSubjectAt on the full object grant, under a stub runner over a real core.
// Today neither function is supplied, so every call reaches no import: these tests fail because the function is
// missing, and the real runner's stand-in for it is in setSubjectReal.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { IN_PROCESS } from "./compose.helpers.ts";
import { deploy, discovery } from "./deploy.helpers.ts";
import { expectedPairwise } from "./identity.helpers.ts";
import { put } from "./invoke.helpers.ts";
import { fail, json, type Obj, type objectRig, run, seed } from "./object.helpers.ts";
import {
  as,
  DISCLOSE,
  members,
  OPEN,
  PAIR,
  principalOf,
  puts,
  rigWith,
  type Step,
  sRig,
  type Trace,
  verbOf,
} from "./setSubject.helpers.ts";

const FNS = [
  ["setSubject", "/a/b", (n = "for"): Step => ["setSubject", n]],
  ["setSubjectAt", "/x/y", (n = "for"): Step => ["setSubjectAt", "x/y", n]],
] as const;
const trace = (out: unknown) => out as Trace;

const featuresOf = async (r: ReturnType<typeof sRig>) =>
  ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
    .features;

const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};
const asyncVerbs = (v: VerbStore): VerbStore => ({
  atomicConditional: v.atomicConditional,
  list: (n, c) => Promise.resolve(v.list(n, c)),
  candidates: (p, n) => Promise.resolve(v.candidates(p, n)),
  get: (p, n) => Promise.resolve(v.get(p, n)),
  ...(v.put ? { put: (r, ver) => Promise.resolve(v.put?.(r, ver) ?? false) } : {}),
  ...(v.delete ? { delete: (p, n, ver) => Promise.resolve(v.delete?.(p, n, ver) ?? false) } : {}),
});

describe("supply and the object-set-subject token (section 2, 8)", () => {
  // [host, identity, options, full tier]; the token and the two functions follow identity AND the full tier alone.
  const HOSTS: [string, unknown, Parameters<typeof objectRig>[0], boolean][] = [
    ["the pool, pairwise", PAIR, {}, true],
    ["in process, pairwise", PAIR, { flags: IN_PROCESS }, true],
    ["the pool, disclosing", DISCLOSE, {}, true],
    ["the pool, no identity", undefined, {}, true],
    ["in process, no identity", undefined, { flags: IN_PROCESS }, true],
    ["the pool over a read-only store, pairwise", PAIR, { objects: readOnly }, false],
    [
      "in process over async verbs (read tier), pairwise",
      PAIR,
      { flags: IN_PROCESS, verbs: asyncVerbs },
      false,
    ],
  ];
  for (const [name, identity, opts, full] of HOSTS) {
    const both = identity !== undefined && full;
    it(`${name}: ${both ? "advertises the token and supplies both functions" : "advertises no token"}`, async () => {
      const r = sRig(identity, opts);
      r.use(() => "ok");
      await verbOf(r, "a/b:v", "alice", []);
      assert.ok((await featuresOf(r)).includes("object-data-read"), "the object grant is bound");
      assert.equal((await featuresOf(r)).includes("object-set-subject"), both);
      if (both) assert.ok((await featuresOf(r)).includes("object-data-access"), "implied by it");
      assert.equal((await run(r, "a/b:v")).out, "ok");
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      // The read tier hands every function of the interface, the two forbidden; the full tier hands them with identity.
      const keys = Object.keys(r.imports()[0] ?? {});
      for (const fn of ["setSubject", "setSubjectAt"])
        assert.equal(keys.includes(fn), !full || both, fn);
    });
  }

  for (const [name, identity, opts] of [
    ["a read-only store", PAIR, { objects: readOnly }],
    ["async verbs in process", PAIR, { flags: IN_PROCESS, verbs: asyncVerbs }],
  ] as const) {
    for (const [fn, , step] of FNS) {
      it(`the read tier (${name}): ${fn} is forbidden for a caller who would consent, and writes nothing`, async () => {
        const r = rigWith(identity, opts);
        await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN });
        await seed(r.inner, "/x/y", { owner: "bob", policy: OPEN });
        await verbOf(r, "a/b:v", "bob", [step()]);
        r.spy.calls.length = 0;
        const res = await run(r, "a/b:v", as("bob"));
        assert.deepEqual(trace(res.out).codes, ["forbidden"]);
        assert.equal(puts(r), 0);
        assert.deepEqual(await members(r), { n: 1 });
      });
    }
  }
});

describe("the order of checks (section 8)", () => {
  for (const [fn, , step] of FNS) {
    it(`${fn}: a withheld object grant is forbidden, ahead of the function check and of consent`, async () => {
      const r = rigWith(PAIR);
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
      await verbOf(r, "a/b:f", "alice", [step()], { kind: "function", grants: { object: "deny" } });
      await verbOf(r, "a/b:v", "alice", [step()], { kind: "action", grants: { object: "deny" } });
      for (const route of ["a/b:f", "a/b:v"]) {
        const res = await run(r, route, as("bob"), route === "a/b:f" ? "GET" : "POST");
        assert.deepEqual(trace(res.out).codes, ["forbidden"], route);
      }
      assert.equal(puts(r), 0);
    });

    it(`${fn}: a function verb is forbidden-side-effect, ahead of consent, whoever calls`, async () => {
      const r = rigWith(PAIR);
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
      await verbOf(r, "a/b:f", "alice", [step()], { kind: "function" });
      await verbOf(r, "a/b:g", "bob", [step()], { kind: "function" });
      for (const route of [
        "a/b:f", // would be refused for consent
        "a/b:g", // would consent
      ]) {
        const res = await run(r, route, as("bob"), "GET");
        assert.deepEqual(trace(res.out).codes, ["forbidden-side-effect"], route);
      }
      assert.equal(puts(r), 0);
    });

    it(`${fn}: consent is decided before any store is read`, async () => {
      const r = rigWith(PAIR);
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
      await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN });
      await verbOf(r, "a/b:v", "alice", [step()]);
      const res = await run(r, "a/b:v", as("bob"));
      assert.deepEqual(trace(res.out).codes, ["forbidden"]);
      assert.deepEqual(
        trace(res.out).reads,
        [0],
        "the object import reached no store before it refused",
      );
      assert.equal(puts(r), 0);
    });
  }

  it("an unbound verb's setSubject is forbidden and reaches no store (the root is no object)", async () => {
    const r = rigWith(PAIR);
    await verbOf(r, ":v", "bob", [["setSubject", "for"]]);
    const res = await run(r, ":v", as("bob"));
    assert.deepEqual(trace(res.out).codes, ["forbidden"]);
  });
});

// The pipeline after consent is ADR 0013 section 6, so each case compares setSubject(At) with the plain set(At) of the
// caller's sub as text, and also names the code, so two wrong answers cannot agree.
describe("the set and setAt pipeline after consent (section 8 step 4)", () => {
  type Case = {
    name: string;
    setup?: (r: ReturnType<typeof sRig>) => Promise<void>;
    opts?: Parameters<typeof objectRig>[0];
    sub?: string;
    at?: boolean; // the At pair, aimed at /x/y
    path?: string; // an At path other than x/y
    arg?: unknown; // a name other than "for"
    want: string; // the code the verb sees
  };
  const NO_WRITE = { read: ["public"], write: ["owner"] };
  const cases: Case[] = [
    {
      name: "a caller who may read and not write",
      setup: async (r) => void (await seed(r.inner, "/a/b", { owner: "alice", policy: NO_WRITE })),
      want: "forbidden",
    },
    {
      name: "a name that begins with a dollar sign",
      arg: "$for",
      want: "forbidden",
    },
    { name: "a name that begins with an at sign", arg: "@for", want: "forbidden" },
    { name: "a name that is not text", arg: 5, want: "forbidden" },
    {
      name: "a new path with a hidden character",
      at: true,
      path: "x/\u2800",
      want: "invalid-input",
    },
    {
      name: "a path with a dot segment",
      at: true,
      path: "x/../y",
      want: "forbidden",
    },
    { name: "a path with a colon", at: true, path: "x/a:b", want: "forbidden" },
    {
      name: "a final property that is already set",
      opts: { dataProperties: [{ pattern: "a/b", name: "for", final: true }] },
      setup: async (r) =>
        void (await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN, members: { for: "old" } })),
      want: "property-final",
    },
    {
      name: "a name that is a shared property at another path",
      at: true,
      opts: { dataProperties: [{ pattern: "x/y", name: "for", scope: "shared", acl: OPEN }] },
      want: "forbidden",
    },
    {
      name: "a value past the size cap",
      sub: "b".repeat(200),
      opts: { maxObjectBytes: 100 },
      want: "object-too-large",
    },
    {
      name: "an object above another principal's, under strict binding (ancestor-claim)",
      at: true,
      path: "x",
      opts: { objectBinding: "strict" },
      setup: async (r) => {
        await seed(r.inner, "/a", { owner: "bob", policy: OPEN });
        await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN });
      },
      want: "ancestor-claim",
    },
  ];
  for (const c of cases) {
    const sub = c.sub ?? "bob";
    // A case that sets its own world seeds all of it; the rest get two open objects owned by the caller.
    const setupAll = async (r: ReturnType<typeof sRig>) => {
      if (c.setup) return c.setup(r);
      await seed(r.inner, "/a/b", { owner: sub, policy: OPEN });
      await seed(r.inner, "/x/y", { owner: sub, policy: OPEN });
    };
    const go = async (control: boolean) => {
      const r = rigWith(PAIR, c.opts);
      await setupAll(r);
      const name = c.arg ?? "for";
      const step: Step = c.at
        ? control
          ? ["setAt", c.path ?? "x/y", name as string, sub]
          : ["setSubjectAt", c.path ?? "x/y", name]
        : control
          ? ["set", name as string, sub]
          : ["setSubject", name];
      await verbOf(r, "a/b:v", sub, [step]);
      const res = await run(r, "a/b:v", as(sub));
      return {
        status: res.status,
        // A refusal that ends the frame (an acl, `final`) is the frame's own problem, whatever the verb caught.
        code:
          (res.out as Trace)?.codes?.[0] ?? (res.out as { restact_code?: string })?.restact_code,
        at: await members(r, "/x/y"),
        bound: await members(r),
      };
    };
    it(`${c.name}: ${c.at ? "setSubjectAt" : "setSubject"} answers ${c.want}, as the plain write does`, async () => {
      const control = await go(true);
      const got = await go(false);
      assert.equal(control.code, c.want, "the control write answers the same code");
      assert.deepEqual(got, control);
    });
  }

  it("setSubjectAt of a path with braces writes the object of that name", async () => {
    const r = rigWith(PAIR);
    for (const p of ["/a/b", "/x/{id}", "/x/y"])
      await seed(r.inner, p, { owner: "bob", policy: OPEN });
    await verbOf(r, "a/b:v", "bob", [["setSubjectAt", "x/{id}", "for"]]);
    const res = await run(r, "a/b:v", as("bob"));
    assert.deepEqual(trace(res.out).codes, ["ok"]);
    assert.deepEqual(await members(r, "/x/{id}"), { n: 1, for: "bob" });
    assert.equal((await members(r, "/x/y"))?.for, undefined, "not a pattern");
  });
});

describe("consent in pairwise mode (section 8, D4)", () => {
  // [name, verb owner, caller options, allowed]; the caller is bob.
  const ROWS: [string, string | null, Parameters<typeof as>[1], boolean][] = [
    ["the caller owns the verb", "bob", {}, true],
    ["the caller owns the verb and is a delegated credential", "bob", { act: true }, true],
    ["another owner", "alice", {}, false],
    ["a verb with no owner", null, {}, false],
    [
      "another owner and the scope identity:disclose",
      "alice",
      { scopes: ["identity:disclose"] },
      true,
    ],
    [
      "another owner and identity:disclose on a delegated credential (no full-authority mark)",
      "alice",
      { scopes: ["identity:disclose"], act: true },
      false,
    ],
    ["another owner and a different scope", "alice", { scopes: ["identity:read"] }, false],
  ];
  for (const [fn, path, step] of FNS) {
    for (const [name, owner, opts, allowed] of ROWS) {
      it(`${fn}: ${name} is ${allowed ? "admitted and stores the real sub" : "forbidden and writes nothing"}`, async () => {
        const r = rigWith(PAIR);
        await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
        await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN });
        await verbOf(r, "a/b:v", owner, [step()]);
        const res = await run(r, "a/b:v", as("bob", opts));
        assert.equal(res.status, 200, JSON.stringify(res.out));
        assert.deepEqual(trace(res.out).codes, [allowed ? "ok" : "forbidden"]);
        if (!allowed) assert.deepEqual(trace(res.out).reads, [0], "refused before any store read");
        const stored = (await members(r, path)) as Record<string, unknown>;
        if (allowed) assert.equal(stored.for, "bob");
        else assert.ok(!("for" in stored), "nothing written");
      });
    }

    it(`${fn}: a disclosing core needs no consent, and the value is the real sub`, async () => {
      const r = rigWith(DISCLOSE);
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
      await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN });
      await verbOf(r, "a/b:v", "alice", [step()]);
      const res = await run(r, "a/b:v", as("bob"));
      assert.deepEqual(trace(res.out).codes, ["ok"]);
      assert.equal(((await members(r, path)) as Record<string, unknown>).for, "bob");
    });
  }
});

describe("consent by the chain of owners (section 8)", () => {
  // Owners of root, mid and leaf; each frame tries setSubject first and then composes the next. A frame is admitted
  // when every frame down to it runs as its own verb's owner, so one foreign owner refuses itself and every frame below.
  const ROWS: [string, [string, string, string], Parameters<typeof as>[1], string[]][] = [
    ["every owner is the caller", ["bob", "bob", "bob"], {}, ["ok", "ok", "ok"]],
    [
      "broken by a child of another owner",
      ["bob", "alice", "bob"],
      {},
      ["ok", "forbidden", "forbidden"],
    ],
    ["broken at the leaf", ["bob", "bob", "alice"], {}, ["ok", "ok", "forbidden"]],
    ["broken at the root", ["alice", "bob", "bob"], {}, ["forbidden", "forbidden", "forbidden"]],
    [
      "broken, then given consent by scope",
      ["bob", "alice", "bob"],
      { scopes: ["identity:disclose"] },
      ["ok", "ok", "ok"],
    ],
    [
      "broken, with the scope on a delegated credential",
      ["bob", "alice", "bob"],
      { scopes: ["identity:disclose"], act: true },
      ["ok", "forbidden", "forbidden"],
    ],
  ];
  const flat = (t: Trace): string[] => [t.codes[0] ?? "", ...(t.child ? flat(t.child) : [])];
  for (const [name, [o1, o2, o3], opts, want] of ROWS) {
    it(`${name}`, async () => {
      const r = rigWith(PAIR);
      for (const p of ["/a/root", "/a/mid", "/a/leaf"])
        await seed(r.inner, p, { owner: "alice", policy: OPEN });
      await verbOf(r, "a/leaf:v", o3, [["setSubject", "for"]]);
      await verbOf(r, "a/mid:v", o2, [
        ["setSubject", "for"],
        ["call", "a/leaf:v"],
      ]);
      await verbOf(r, "a/root:v", o1, [
        ["setSubject", "for"],
        ["call", "a/mid:v"],
      ]);
      const res = await run(r, "a/root:v", as("bob", opts));
      assert.equal(res.status, 200, JSON.stringify(res.out));
      assert.deepEqual(flat(trace(res.out)), want);
      for (const [i, p] of ["/a/root", "/a/mid", "/a/leaf"].entries()) {
        const stored = (await members(r, p)) as Record<string, unknown>;
        assert.equal(stored.for, want[i] === "ok" ? "bob" : undefined, p);
      }
    });
  }

  it("a disclosing core admits every frame whoever owns it", async () => {
    const r = rigWith(DISCLOSE);
    for (const p of ["/a/mid", "/a/leaf"]) await seed(r.inner, p, { owner: "alice", policy: OPEN });
    await verbOf(r, "a/leaf:v", "carol", [["setSubject", "for"]]);
    await verbOf(r, "a/mid:v", "alice", [
      ["setSubject", "for"],
      ["call", "a/leaf:v"],
    ]);
    const res = await run(r, "a/mid:v", as("bob"));
    assert.deepEqual([trace(res.out).codes, trace(res.out).child?.codes], [["ok"], ["ok"]]);
  });
});

describe("the anonymous caller (section 8 step 5)", () => {
  for (const [mode, identity] of [
    ["pairwise", PAIR],
    ["disclosing", DISCLOSE],
  ] as const) {
    for (const [fn, path, step] of FNS) {
      it(`${mode}, ${fn}: forbidden at the point the write would succeed, and nothing is written`, async () => {
        // No provider is configured, so an anonymous write is not refused earlier; the control set succeeds.
        const r = rigWith(identity, { configured: false });
        await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
        await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN });
        await verbOf(r, "a/b:v", null, [
          step(),
          fn === "setSubject" ? ["set", "ctl", "v"] : ["setAt", "x/y", "ctl", "v"],
        ]);
        const res = await run(r, "a/b:v", null);
        assert.deepEqual(
          trace(res.out).codes,
          ["forbidden", "ok"],
          "the control write goes through",
        );
        const stored = (await members(r, path)) as Record<string, unknown>;
        assert.ok(!("for" in stored), "no subject written");
      });
    }
  }

  it("on a configured core an anonymous setSubject is refused as a set is, and writes nothing", async () => {
    const r = rigWith(PAIR);
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
    await verbOf(r, "a/b:v", null, [
      ["setSubject", "for"],
      ["set", "ctl", "v"],
    ]);
    const res = await run(r, "a/b:v", null);
    const [subject, plain] = trace(res.out).codes;
    assert.equal(subject, plain, "the same refusal as a plain write");
    assert.notEqual(subject, "ok");
    assert.ok(!("for" in ((await members(r)) as object)));
  });
});

describe("the stored value (section 8 step 4)", () => {
  // A sub that looks like JSON must stay the string it is; a pairwise identifier must never be what is stored.
  const SUBS = ["bob", "12345", '{"a":1}', "true", "null", "é ü"];
  for (const [mode, identity] of [
    ["pairwise", PAIR],
    ["disclosing", DISCLOSE],
  ] as const) {
    for (const [fn, path, step] of FNS) {
      for (const sub of SUBS) {
        it(`${mode}, ${fn}: ${JSON.stringify(sub)} is stored as that text`, async () => {
          const r = rigWith(identity);
          await seed(r.inner, "/a/b", { owner: sub, policy: OPEN });
          await seed(r.inner, "/x/y", { owner: sub, policy: OPEN });
          await verbOf(r, "a/b:v", sub, [step()]);
          const res = await run(r, "a/b:v", as(sub));
          assert.deepEqual(trace(res.out).codes, ["ok"]);
          const stored = ((await members(r, path)) as Record<string, unknown>).for;
          assert.strictEqual(stored, sub);
          assert.notEqual(stored, expectedPairwise(sub, sub));
        });
      }
    }
  }

  it("core.invoke writes the same value for the principal the host chose", async () => {
    const r = rigWith(PAIR);
    await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN });
    await verbOf(r, "a/b:v", "bob", [["setSubject", "for"]]);
    const out = await r.core.invoke("a/b:v", new TextEncoder().encode("x"), {
      principal: principalOf("bob"),
    });
    assert.ok(out.ok, JSON.stringify(out));
    assert.deepEqual((JSON.parse(new TextDecoder().decode(out.output)) as Trace).codes, ["ok"]);
    assert.equal(((await members(r)) as Record<string, unknown>).for, "bob");
  });
});

describe("buffering (section 8 step 4, ADR 0013 section 7)", () => {
  it("setSubject waits for the frame to return, reads back in the frame, then commits once", async () => {
    const r = sRig(PAIR);
    await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN });
    let during: unknown = "unset";
    let readBack: unknown;
    r.use(async (o: Obj) => {
      await o.setSubject?.("for");
      during = (await r.inner.getObject("/a/b"))?.members;
      readBack = await o.get?.("for");
      return "done";
    });
    await verbOf(r, "a/b:v", "bob", []);
    r.spy.calls.length = 0;
    assert.equal((await run(r, "a/b:v", as("bob"))).status, 200);
    assert.deepEqual(during, { n: 1 }, "the write is held in the frame's buffer");
    assert.deepEqual(readBack, { tag: "text", val: "bob" });
    assert.equal(((await members(r)) as Record<string, unknown>).for, "bob");
    assert.equal(puts(r), 1);
  });

  const ends = [
    ["an error return", fail("invalid-input", "bad")],
    ["a trap", fail("script-runtime", "boom", true)],
    ["a limit", fail("cpu-budget", "spent", true)],
  ] as const;
  for (const [name, end] of ends) {
    it(`${name} after setSubject drops it`, async () => {
      const r = sRig(PAIR);
      await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN });
      let accepted = false;
      r.use(async (o: Obj) => {
        await o.setSubject?.("for");
        accepted = true;
        return end;
      });
      await verbOf(r, "a/b:v", "bob", []);
      r.spy.calls.length = 0;
      assert.ok((await run(r, "a/b:v", as("bob"))).status >= 400);
      assert.ok(accepted, "setSubject was accepted before the frame failed");
      assert.deepEqual(await members(r), { n: 1 });
      assert.equal(puts(r), 0);
    });
  }

  it("a later refusal that ends the frame (a final property) drops the buffered setSubject", async () => {
    const r = sRig(PAIR, { dataProperties: [{ pattern: "a/b", name: "fin", final: true }] });
    await seed(r.inner, "/a/b", { owner: "bob", policy: OPEN, members: { fin: "set" } });
    r.use(async (o: Obj) => {
      await o.setSubject?.("for");
      try {
        await o.set?.("fin", json("1"));
      } catch {
        // the frame is over whatever the verb does with it
      }
      return "done";
    });
    await verbOf(r, "a/b:v", "bob", []);
    assert.equal((await run(r, "a/b:v", as("bob"))).status, 409);
    assert.deepEqual(await members(r), { fin: "set" });
  });

  describe("an HTTP verb", () => {
    const rigged = async () => {
      const r = sRig(PAIR, { http: true });
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
      await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN });
      const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
      assert.equal(d.status, 201, await d.clone().text());
      return r;
    };
    type Res = { setStatus(n: number): unknown };
    for (const [status, kept] of [
      [201, true],
      [422, false],
    ] as const) {
      it(`holds setSubject and setSubjectAt until the status is known: ${status} ${kept ? "commits both" : "discards both"}`, async () => {
        const r = await rigged();
        r.use(async (o: Obj, c) => {
          await o.setSubject?.("for");
          await o.setSubjectAt?.("x/y", "for");
          (c.opts.imports as { response: Res }).response.setStatus(status);
          return "x";
        });
        const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
        assert.equal(res.status, status);
        const stored = async (p: string) => ((await members(r, p)) as Record<string, unknown>).for;
        assert.equal(await stored("/a/b"), kept ? "alice" : undefined);
        assert.equal(await stored("/x/y"), kept ? "alice" : undefined);
      });
    }
  });
});

describe("a verb deployed through the deploy route", () => {
  it("put and run: the owner's own call stores the sub (the deploy path reaches the same import)", async () => {
    const r = sRig(PAIR);
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
    r.use(async (o: Obj) => {
      await o.setSubject?.("for");
      return "ok";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v", as("alice"))).out, "ok");
    assert.equal(((await members(r)) as Record<string, unknown>).for, "alice");
  });
});

// A bound name declared shared lands in the shared record at commit, not in the bound object (objectImport sharedWrite).
describe("a bound name declared shared (section 8, objects O l.580-582)", () => {
  const SHARED = "/@shared/a/b";
  const props = [
    { pattern: "a/b", name: "for", scope: "shared", acl: OPEN },
    { pattern: "a/b", name: "ctl", scope: "shared", acl: OPEN },
  ];
  const STEPS: [string, Step][] = [
    ["setSubject", ["setSubject", "for"]],
    ["setSubjectAt", ["setSubjectAt", "a/b", "for"]],
  ];
  const shared = async (r: ReturnType<typeof sRig>) => (await members(r, SHARED)) ?? {};

  for (const [mode, identity] of [
    ["pairwise", PAIR],
    ["disclosing", DISCLOSE],
  ] as const) {
    for (const [fn, step] of STEPS) {
      for (const sub of ["bob", "12345", '{"a":1}']) {
        it(`${mode}, ${fn}: the owner's call stores ${JSON.stringify(sub)} as that text in the shared record`, async () => {
          const r = rigWith(identity, { dataProperties: props });
          await seed(r.inner, "/a/b", { owner: sub, policy: OPEN });
          await verbOf(r, "a/b:v", sub, [step]);
          const res = await run(r, "a/b:v", as(sub));
          assert.deepEqual(trace(res.out).codes, ["ok"]);
          assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
          const stored = (await shared(r)).for;
          assert.strictEqual(stored, sub);
          assert.notEqual(stored, expectedPairwise(sub, sub));
          assert.ok(!("for" in ((await members(r)) ?? {})), "not in the bound object");
        });
      }
    }
  }

  // Consent comes first: another owner's verb must not name its caller into a record the owner reads.
  for (const [fn, step] of STEPS) {
    it(`pairwise, ${fn}: another owner's verb is forbidden and the shared record is unchanged`, async () => {
      const r = rigWith(PAIR, { dataProperties: props });
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
      await verbOf(r, "a/b:v", "alice", [step]);
      const res = await run(r, "a/b:v", as("bob"));
      assert.deepEqual(trace(res.out).codes, ["forbidden"]);
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      assert.ok(!("for" in (await shared(r))));
    });
  }

  for (const [mode, identity] of [
    ["pairwise", PAIR],
    ["disclosing", DISCLOSE],
  ] as const) {
    for (const [fn, step] of STEPS) {
      it(`${mode}, ${fn}: an anonymous caller is forbidden and writes nothing to the shared record`, async () => {
        // No provider is configured, so only the anonymous check inside sharedWrite can refuse it.
        const r = rigWith(identity, { configured: false, dataProperties: props });
        await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
        await verbOf(r, "a/b:v", null, [step, ["set", "ctl", "v"]]);
        const res = await run(r, "a/b:v", null);
        assert.deepEqual(
          trace(res.out).codes,
          ["forbidden", "ok"],
          "the control write goes through",
        );
        assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
        const rec = await shared(r);
        assert.ok(!("for" in rec), "no subject written");
        assert.equal(rec.ctl, "v", "the control reached the shared record");
      });
    }
  }
});
