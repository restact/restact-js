// ADR 0030: a verb may not delete an object at a secrets mount. The refusal is decided from the path alone, so it reads
// no store, asks the backend for nothing and says the same to every caller, stored or not.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SCOPE_DETAIL } from "../src/writeScope.ts";
import { deploy } from "./deploy.helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem } from "./invoke.helpers.ts";
import { act, type Ctx, enc, nrig } from "./native.helpers.ts";
import { composeFrom } from "./nativeCompose.helpers.ts";
import {
  IN_PROCESS,
  json,
  type Obj,
  type ORig,
  objectRig,
  refusal,
  run,
  seed,
  text,
} from "./object.helpers.ts";
import { exists, members, OPEN, SHOWN } from "./objectDelete.helpers.ts";
import { backendOf, MOUNTS, OWNER_ONLY, REF } from "./secrets.helpers.ts";

const DETAIL = "a verb may not delete an object at the secrets mount";
const REFUSED = { code: "forbidden", message: DETAIL };
const AT = REF.slice(1);

const rigAt = (o: NonNullable<Parameters<typeof objectRig>[0]> = {}) => {
  const b = backendOf();
  b.kept.set(b.key({ path: REF, version: "v1" }), "value");
  const r = objectRig({ secrets: { mounts: MOUNTS, backend: b }, ...o });
  return { r, b };
};
type At = ReturnType<typeof rigAt>;
const plant = (r: ORig, policy: Record<string, unknown> = OWNER_ONLY) =>
  seed(r.inner, REF, { owner: "alice", policy, members: { version: "v1" } });

// A call the verb catches, with the object-store calls it made.
const attempt = async (r: ORig, f: () => unknown) => {
  const before = r.spy.calls.length;
  const answer = await refusal(f);
  return { answer, stores: r.spy.calls.slice(before) };
};
const NOTHING = { answer: REFUSED, stores: [] };

// The reference and the backend's value are both where they were.
const kept = async ({ r, b }: At, version: string | undefined) => {
  assert.deepEqual(
    b.ops.filter((o) => o.op === "delete"),
    [],
    "the backend was asked for no delete",
  );
  assert.equal(b.kept.size, 1);
  assert.equal((await r.inner.getObject(REF))?.version, version);
};
const versionOf = async (r: ORig) => (await r.inner.getObject(REF))?.version;

describe("every caller and every mount path gets one answer, decided before any store read", () => {
  for (const [who, as, policy, at] of [
    ["the owner", "alice", OWNER_ONLY, AT],
    ["a caller who may delete", "bob", OPEN, AT],
    ["a reader", "bob", SHOWN, AT],
    ["a stranger", "bob", OWNER_ONLY, AT],
    ["a free mount path", "bob", OWNER_ONLY, "vault/none"],
  ] as const) {
    it(who, async () => {
      const s = rigAt();
      await plant(s.r, policy);
      const version = await versionOf(s.r);
      let got: unknown;
      s.r.use(async (o) => {
        got = await attempt(s.r, () => o.deleteAt?.(at));
        return "done";
      });
      await put(s.r, "z:v", { query: "exec=public" });
      assert.equal((await run(s.r, "z:v", as)).status, 200);
      assert.deepEqual(got, NOTHING);
      await kept(s, version);
    });
  }
});

const httpOr = async (r: ORig, route: string, http: boolean) => {
  if (!http) return put(r, route);
  const d = await deploy(r, route, { as: "alice", query: "http=true" });
  assert.equal(d.status, 201, await d.clone().text());
};

for (const [runner, flags] of [
  ["a runner with asyncImports", undefined],
  ["a runner without asyncImports", IN_PROCESS],
] as const) {
  describe(`delete at a mount is forbidden on ${runner}`, () => {
    for (const http of [false, true]) {
      const frame = http ? "an HTTP frame" : "a plain frame";
      for (const [what, route, calls] of [
        [
          "the bound object",
          "vault/db:v",
          [(o: Obj) => o.delete?.(), (o: Obj) => o.deleteAt?.(AT), (o: Obj) => o.deleteAt?.(REF)],
        ],
        ["another path", "z:v", [(o: Obj) => o.deleteAt?.(AT)]],
      ] as const) {
        it(`${frame}, ${what}`, async () => {
          const s = rigAt({ ...(flags ? { flags } : {}), ...(http ? { http } : {}) });
          await plant(s.r);
          const version = await versionOf(s.r);
          const got: unknown[] = [];
          s.r.use(async (o) => {
            for (const f of calls) got.push(await attempt(s.r, () => f(o)));
            return "done";
          });
          await httpOr(s.r, route, http);
          const res = await run(s.r, route);
          assert.equal(res.status, 200, await res.res.clone().text());
          assert.deepEqual(got, Array(calls.length).fill(NOTHING));
          await kept(s, version);
        });
      }
    }

    it("uncaught, it is the verb's 403 and the output is dropped", async () => {
      const s = rigAt(flags ? { flags } : {});
      await plant(s.r);
      const version = await versionOf(s.r);
      s.r.use((o) => o.deleteAt?.(AT));
      await put(s.r, "z:v");
      const res = await s.r.call("POST", "/z:v", { as: "alice", body: "x" });
      const body = await verbProblem(res, 403, "forbidden");
      assert.equal(body.detail, DETAIL);
      await kept(s, version);
    });
  });
}

describe("a composed child and a native verb", () => {
  it("a composed child is refused the same way", async () => {
    const s = rigAt();
    await plant(s.r);
    const version = await versionOf(s.r);
    let got: unknown;
    s.r.use(async (o, c) => {
      if (c.source === "child") got = await attempt(s.r, () => o.deleteAt?.(AT));
      else await composeFrom(c, "c:v");
      return "done";
    });
    await put(s.r, "c:v", { src: "child" });
    await put(s.r, "z:v", { src: "parent", query: "calls=c%3Av" });
    assert.equal((await run(s.r, "z:v")).status, 200);
    assert.deepEqual(got, NOTHING);
    await kept(s, version);
  });

  for (const [route, what] of [
    ["vault/db:w", "the bound object"],
    ["a/b:w", "another path"],
  ] as const) {
    it(`a native verb: ${what}`, async () => {
      const b = backendOf();
      b.kept.set(b.key({ path: REF, version: "v1" }), "value");
      const settle = (p: Promise<unknown>) =>
        p.then(
          () => "ok",
          (e: { code?: string; message?: string }) => ({ code: e.code, message: e.message }),
        );
      let got: unknown[] = [];
      let stores: string[] = [];
      const entry = act(route, async (c: Ctx) => {
        const before = r.spy.calls.length;
        got = [await settle(c.objects.deleteAt(AT))];
        if (route === "vault/db:w") got.push(await settle(c.objects.delete()));
        stores = r.spy.calls.slice(before);
        return enc("done");
      });
      const r = nrig([entry], {
        objectBinding: "implicit",
        noAnchors: true,
        secrets: { mounts: MOUNTS, backend: b },
      } as never);
      await seed(r.inner, REF, { owner: "alice", policy: OWNER_ONLY, members: { version: "v1" } });
      const version = (await r.inner.getObject(REF))?.version;
      const res = await r.call("POST", `/${route}`, { as: "alice", body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(got, Array(route === "vault/db:w" ? 2 : 1).fill(REFUSED));
      assert.deepEqual(stores, []);
      assert.deepEqual(b.ops, []);
      assert.equal((await r.inner.getObject(REF))?.version, version);
    });
  }
});

describe("the refusal is catchable and closes nothing", () => {
  for (const http of [false, true]) {
    it(`the frame's other writes commit, a buffered set at the mount path among them (${http ? "HTTP" : "plain"} frame)`, async () => {
      const s = rigAt(http ? { http } : {});
      await plant(s.r);
      await seed(s.r.inner, "/x/y", { owner: "alice", members: {} });
      await seed(s.r.inner, "/x/z", { owner: "alice", members: {} });
      const got: string[] = [];
      s.r.use(async (o) => {
        const take = async (f: () => unknown) => got.push((await refusal(f)).code);
        await take(() => o.set?.("label", text("1")));
        await take(() => o.delete?.());
        await take(() => o.set?.("note", text("2")));
        await take(() => o.setAt?.("x/z", "n", json("9")));
        await take(() => o.deleteAt?.("x/y"));
        return "done";
      });
      await httpOr(s.r, "vault/db:v", http);
      const res = await run(s.r, "vault/db:v");
      assert.equal(res.status, 200, await res.res.clone().text());
      assert.deepEqual(got, ["ok", "forbidden", "ok", "ok", "ok"]);
      assert.deepEqual(await members(s.r, REF), { version: "v1", label: "1", note: "2" });
      assert.deepEqual(await members(s.r, "/x/z"), { n: 9 });
      assert.equal(await exists(s.r, "/x/y"), false);
      assert.deepEqual(s.b.ops, []);
    });
  }

  it("a set buffered on a free mount path is kept when the delete of it is refused", async () => {
    const s = rigAt();
    let got: unknown[] = [];
    s.r.use(async (o) => {
      got = [
        (await refusal(() => o.set?.("label", text("1")))).code,
        await refusal(() => o.delete?.()),
      ];
      return "done";
    });
    await put(s.r, "vault/new:v");
    assert.equal((await run(s.r, "vault/new:v")).status, 200);
    assert.deepEqual(got, ["ok", REFUSED]);
    assert.deepEqual(await members(s.r, "/vault/new"), { label: "1" });
  });
});

describe("the refusals that come before it are unchanged", () => {
  const answer = async (
    deployIt: (r: ORig) => Promise<unknown>,
    as: string | null = "alice",
    method = "POST",
    headers?: Record<string, string>,
  ) => {
    const s = rigAt();
    await plant(s.r);
    let got: unknown;
    s.r.use(async (o) => {
      got = await attempt(s.r, () => o.deleteAt?.(AT));
      return "done";
    });
    await deployIt(s.r);
    await s.r.call(method, "/z:v", {
      as,
      ...(method === "POST" ? { body: "x" } : {}),
      ...(headers ? { headers } : {}),
    });
    assert.deepEqual(s.b.ops, []);
    return got as { answer: { code: string; message: string }; stores: string[] };
  };
  const refused = (got: Awaited<ReturnType<typeof answer>>, code: string) => {
    assert.equal(got.answer.code, code);
    assert.notEqual(got.answer.message, DETAIL);
    assert.deepEqual(got.stores, []);
  };

  it("a withheld object grant is forbidden", async () => {
    const got = await answer((r) =>
      putRaw(r, "z:v", { declarations: { kind: "action", grants: { object: "deny" } } }),
    );
    refused(got, "forbidden");
  });

  it("a function is forbidden-side-effect, anonymous or not", async () => {
    for (const as of ["alice", null]) {
      const got = await answer((r) => putFn(r, "z:v", { query: "exec=public" }), as, "GET");
      refused(got, "forbidden-side-effect");
    }
  });

  it("an anonymous caller is unauthorized", async () => {
    refused(await answer((r) => putPublic(r, "z:v"), null), "unauthorized");
  });

  it("outside the write scope the answer is the scope's", async () => {
    const got = await answer((r) => put(r, "z:v"), "alice", "POST", {
      "restact-write-scope": '"other"',
    });
    refused(got, "forbidden");
    assert.equal(got.answer.message, SCOPE_DETAIL.outside);
  });

  it("a path that addresses no object keeps its own answer", async () => {
    const s = rigAt();
    let got: unknown;
    s.r.use(async (o) => {
      got = await refusal(() => o.deleteAt?.("vault/@x"));
      return "done";
    });
    await put(s.r, "z:v");
    await run(s.r, "z:v");
    assert.equal((got as { code: string }).code, "forbidden");
    assert.notEqual((got as { message: string }).message, DETAIL);
  });
});
