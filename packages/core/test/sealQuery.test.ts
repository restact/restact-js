// A query parameter on seal is refused only once the write is authorized and every check before the backend call has
// passed (core draft, "comes only after the server has authorized the request"). Any other request answers as it would
// without the parameter, so the refusal tells an unauthorized caller nothing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seed } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import {
  DELEGATED,
  LEAK,
  type MRig,
  mounted,
  OWNER_ONLY,
  REF,
  sealed,
  send,
  VALUE,
} from "./secrets.helpers.ts";
import { scopeOf } from "./writeScope.helpers.ts";

type Case = {
  name: string;
  setup?: () => Promise<MRig> | MRig;
  as?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
  // The answer without the parameter.
  status: number;
};

async function reference(policy: Record<string, unknown> = OWNER_ONLY) {
  const r = mounted();
  await seed(r.inner, REF, { policy, members: { label: "keep" } });
  return r;
}

async function request(c: Case, query: string) {
  const r = await (c.setup ?? mounted)();
  const was = await r.inner.getObject(REF);
  r.b.ops.length = 0;
  r.writes.length = 0;
  const as = c.as === undefined ? "alice" : c.as;
  const res = await send(
    r,
    "POST",
    `${REF}:seal${query}`,
    as,
    c.body ?? { value: VALUE },
    c.headers,
  );
  return { r, was, res };
}

async function nothingLanded({ r, was }: Awaited<ReturnType<typeof request>>) {
  assert.deepEqual(r.b.ops, [], "nothing is forwarded");
  assert.deepEqual(r.writes, [], "nothing is written");
  assert.deepEqual(await r.inner.getObject(REF), was);
}

const answer = async (res: Response) => ({
  status: res.status,
  headers: [...res.headers].sort(),
  body: await res.text(),
});

async function refusedByName(res: Response, name: string) {
  const body = await assertProblem(res, 400, "invalid-input");
  // The detail cuts the name at 64 characters; no name here is that long.
  const detail = `seal takes no query parameter ${JSON.stringify(name)}`;
  assert.equal(body.detail, detail);
  assert.deepEqual(body.errors, [{ detail, source: { parameter: name } }]);
  assert.ok(!JSON.stringify(body).includes(VALUE), "the parameter's value is not echoed");
}

describe("seal with a query parameter answers as without it until the backend would be called", () => {
  const cases: Case[] = [
    { name: "an anonymous caller", as: null, status: 401 },
    { name: "a stranger to a reference", setup: () => reference(), as: "bob", status: 404 },
    {
      name: "a reader who may not write",
      setup: () => reference({ ...OWNER_ONLY, read: ["owner", "sub:bob"] }),
      as: "bob",
      status: 403,
    },
    { name: "a delegated token", as: DELEGATED, status: 403 },
    {
      name: "a path outside the write scope",
      headers: { "restact-write-scope": scopeOf("/pets") },
      status: 403,
    },
    {
      name: "a mismatched ifVersion",
      setup: () => reference(),
      body: { value: VALUE, ifVersion: "wrong" },
      status: 412,
    },
    {
      name: "a caller who may write and not read, sending ifVersion",
      setup: () => reference({ ...OWNER_ONLY, write: ["owner", "sub:bob"] }),
      as: "bob",
      body: { value: VALUE, ifVersion: "0" },
      status: 412,
    },
    { name: "a body that is not JSON", body: "nope", status: 400 },
    { name: "a body without value", body: {}, status: 400 },
    { name: "a body with another member", body: { value: VALUE, label: "x" }, status: 400 },
    {
      name: "a body over the cap",
      setup: () => mounted({ maxObjectBytes: 64 }),
      body: { value: "v".repeat(100) },
      status: 413,
    },
    {
      name: "metadata over the cap",
      setup: async () => {
        const r = mounted({ maxObjectBytes: 64 });
        await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "x".repeat(40) } });
        return r;
      },
      body: { value: "v" },
      status: 413,
    },
    {
      name: "the ancestor-creation guard",
      setup: async () => {
        const r = mounted();
        await seed(r.inner, `${REF}/x`, {});
        return r;
      },
      as: "bob",
      status: 409,
    },
    {
      name: "the owner over quota",
      setup: () => mounted({ ownerQuota: { objectBytes: 10 } }),
      status: 429,
    },
    { name: "If-Match", headers: { "if-match": "*" }, status: 400 },
    { name: "Idempotency-Key", headers: { "idempotency-key": "k" }, status: 400 },
    { name: "Prefer: respond-async", headers: { prefer: "respond-async" }, status: 400 },
  ];

  for (const c of cases) {
    it(`${c.name}: ${c.status} with or without ?x`, async () => {
      const plain = await request(c, "");
      assert.equal(plain.res.status, c.status, "control: the answer without the parameter");
      const asked = await request(c, `?x=${VALUE}`);
      assert.deepEqual(await answer(asked.res), await answer(plain.res));
      await nothingLanded(asked);
    });
  }
});

describe("seal refuses a query parameter where the write would reach the backend", () => {
  const cases: Case[] = [
    { name: "the owner on a free path", status: 200 },
    { name: "the owner on a reference", setup: () => reference(), status: 200 },
    { name: "a matching ifVersion", body: { value: VALUE, ifVersion: "0" }, status: 200 },
    {
      name: "an anonymous caller on a server with no authentication",
      setup: () => mounted({ configured: false }),
      as: null,
      status: 200,
    },
    {
      name: "a backend that fails",
      setup: () => mounted({ backend: { failPut: true } }),
      status: 503,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: 400 naming the parameter, nothing forwarded or stored`, async () => {
      const plain = await request(c, "");
      assert.equal(plain.res.status, c.status, "control: the answer without the parameter");
      assert.ok(
        plain.r.b.ops.some((o) => o.op === "put"),
        "control: it reaches the backend",
      );
      const asked = await request(c, `?x=${VALUE}`);
      await refusedByName(asked.res, "x");
      await nothingLanded(asked);
      assert.ok(!asked.r.seen.join().includes(LEAK));
    });
  }

  // [query, the decoded name of its first parameter]
  const names: [string, string][] = [
    ["value=", "value"],
    ["input=", "input"],
    ["access_token=", "access_token"],
    ["_token=", "_token"],
    ["ifVersion=", "ifVersion"],
    ["b=1&a=", "b"],
    ["x%20y=", "x y"],
    ["a%22b=", 'a"b'],
  ];
  for (const [query, name] of names) {
    it(`?${query}: the owner is 400 naming it`, async () => {
      const asked = await request({ name, status: 400 }, `?${query}${VALUE}`);
      await refusedByName(asked.res, name);
      await nothingLanded(asked);
    });

    it(`?${query}: an anonymous caller is 401, as for any request`, async () => {
      const asked = await request({ name, as: null, status: 401 }, `?${query}${VALUE}`);
      await assertProblem(asked.res, 401, "unauthorized");
      await nothingLanded(asked);
    });
  }

  it("control: after the refusal the same seal without it lands", async () => {
    const r = mounted();
    await sealed(r);
  });
});
