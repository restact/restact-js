// ADR 0049 section 11: a stored object is judged as kind "object" on the bytes this caller would get, after
// authorization and before any precondition.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ARig, acc, accRig } from "./accessor.helpers.ts";
import { composeRig, fn } from "./compose.helpers.ts";
import { isPrivate, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, flush, isPending, until } from "./deadline.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { putFn } from "./invoke.helpers.ts";
import { objectRig } from "./object.helpers.ts";
import { backendOf, VALUE } from "./secrets.helpers.ts";
import {
  at,
  CHECK_FAILED,
  hanging,
  lines,
  logged,
  MARKER,
  preparer,
  privately,
  RESULT_REFUSED,
  type SiteResult,
  under,
} from "./siteChecks.helpers.ts";

// "objects" is left out, so these checks are asked to judge stored objects.
const NEED = ["actions"];
const OBJ = "/pets/fido";
const MEMBERS = { name: MARKER, legs: 4 };
const PUBLIC = { read: ["public"], write: ["owner"] };
const BARE = '{"name":"plover","legs":4}';
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

type Rigged = { inner: ReturnType<typeof rig>["inner"]; call: ReturnType<typeof rig>["call"] };
type Over = NonNullable<Parameters<typeof composeRig>[0]>;

// Keeps what each call was given. "status" and "code" are kept only where the result has them.
function seeing(verdict: (r: SiteResult) => unknown = () => true) {
  const seen: Record<string, unknown>[] = [];
  const check = (result: SiteResult): unknown => {
    const copy: Record<string, unknown> = {};
    for (const k of [
      "kind",
      "route",
      "mediaType",
      "value",
      "strings",
      "code",
      "status",
      "caller",
    ]) {
      if (k in result) copy[k] = (result as unknown as Record<string, unknown>)[k];
    }
    copy.bytes = dec(result.bytes);
    seen.push(copy);
    return verdict(result);
  };
  return { check, seen };
}
const refuseMarker = (r: SiteResult) => !r.strings?.includes(MARKER);

async function seeded<R extends Rigged>(
  r: R,
  members: Record<string, unknown> = MEMBERS,
): Promise<R> {
  await seed(r.inner, OBJ, { members: members as never, policy: PUBLIC });
  return r;
}
const checked = (check: unknown, over: Over = {}, members?: Record<string, unknown>) =>
  seeded(composeRig({ ...over, siteChecks: [under("/", check, NEED)] }), members);
const unchecked = (over: Over = {}, members?: Record<string, unknown>) =>
  seeded(composeRig(over), members);

const get = (
  r: Rigged,
  o: { as?: string | null; headers?: Record<string, string>; path?: string; method?: string } = {},
) =>
  r.call(o.method ?? "GET", o.path ?? OBJ, {
    ...(o.as === null ? {} : { as: o.as ?? "alice" }),
    headers: o.headers ?? {},
  });

// No part of the answer, a header included, holds the refused content.
async function clean(res: Response, marker = MARKER) {
  const sent = JSON.stringify(await snapshot(res.clone()));
  assert.ok(!sent.includes(marker), sent);
}
async function refused(res: Response, marker = MARKER) {
  await clean(res, marker);
  assert.equal(res.headers.get("etag"), null, "a refused read has no entity tag");
  assert.ok(isPrivate(res), res.headers.get("cache-control") ?? "no cache-control");
  const body = await assertProblem(res, 422, "result-refused");
  assert.equal(body.detail, RESULT_REFUSED);
}
async function mcp(r: { core: ReturnType<typeof rig>["core"] }, path: string, as = "alice") {
  const res = await r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": as },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_object", arguments: { path } },
      }),
    }),
    {},
    null,
  );
  const { result } = (await res.json()) as {
    result: {
      isError?: boolean;
      content: { text: string }[];
      structuredContent?: Record<string, unknown>;
    };
  };
  return result;
}

describe("an accepted read (G1)", () => {
  it("GET and HEAD send the bytes and tag of an unchecked server, marked private", async () => {
    const s = seeing();
    const r = await checked(s.check);
    const plain = await unchecked();
    for (const method of ["GET", "HEAD"]) {
      const got = await snapshot(await get(r, { method }));
      const res = await get(plain, { method });
      const want = await snapshot(res);
      const rest = (h: [string, string][]) =>
        h.filter(([k]) => k !== "cache-control" && k !== "vary");
      assert.equal(got.status, 200, got.body);
      assert.equal(got.body, want.body);
      assert.ok(
        want.headers.some(([k]) => k === "etag"),
        "the control has a tag",
      );
      assert.deepEqual(rest(got.headers), rest(want.headers));
      privately(await get(r, { method }));
    }
  });

  it("the hook is given one result for the read", async () => {
    const s = seeing();
    const r = await checked(s.check);
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(s.seen.length, 1);
    const { strings, caller, ...one } = s.seen[0] as Record<string, unknown>;
    assert.deepEqual(one, {
      kind: "object",
      route: "pets/fido:get",
      mediaType: "application/json",
      value: MEMBERS,
      bytes: await res.text(),
    });
    assert.deepEqual([...(strings as string[])].sort(), ["legs", "name", MARKER]);
    assert.equal((caller as { sub: string }).sub, "alice");
    assert.equal((await get(r, { method: "HEAD" })).status, 200);
    assert.equal(s.seen.length, 2);
  });
});

describe("a refused read (G2)", () => {
  for (const path of [OBJ, `${OBJ}?&`]) {
    it(`GET ${path} is refused and private`, async () => {
      const s = seeing(() => false);
      const r = await checked(s.check);
      await refused(await get(r, { path }));
      assert.equal(s.seen.length, 1);
    });
  }

  it("GET with ?meta=policy is 400 before the check, private, and holds no content", async () => {
    const s = seeing(() => false);
    const r = await checked(s.check);
    const res = await get(r, { path: `${OBJ}?meta=policy` });
    await clean(res);
    assert.ok(isPrivate(res), res.headers.get("cache-control") ?? "no cache-control");
    await assertProblem(res, 400, "invalid-input");
    assert.equal(s.seen.length, 0);
  });

  it("HEAD is refused without a body", async () => {
    const s = seeing(() => false);
    const r = await checked(s.check);
    const res = await get(r, { method: "HEAD" });
    assert.equal(res.status, 422);
    assert.equal(res.headers.get("content-type")?.split(";")[0], "application/problem+json");
    assert.equal(res.headers.get("etag"), null);
    assert.ok(isPrivate(res), res.headers.get("cache-control") ?? "no cache-control");
    await clean(res);
    assert.equal(await res.text(), "");
    assert.equal(s.seen.length, 1);
  });
});

describe("conditional reads (G3)", () => {
  it("a refusal comes before any precondition; an accepted read keeps them", async () => {
    let accept = true;
    const s = seeing(() => accept);
    const r = await checked(s.check);
    const first = await get(r);
    assert.equal(first.status, 200, await first.clone().text());
    const tag = first.headers.get("etag") as string;
    assert.ok(tag);
    const cases: [Record<string, string>, number][] = [
      [{ "if-none-match": tag }, 304],
      [{ "if-none-match": "*" }, 304],
      [{ "if-match": '"nope"' }, 412],
    ];
    accept = false;
    for (const [headers] of cases) await refused(await get(r, { headers }));
    accept = true;
    for (const [headers, status] of cases) {
      const res = await get(r, { headers });
      assert.equal(res.status, status, JSON.stringify(headers));
      privately(res);
    }
    assert.equal(s.seen.length, 7, "every read was judged");
  });
});

describe("authorization and the store come first (G4)", () => {
  // The same answers as a server with no check, and no call.
  async function world(siteChecks?: unknown) {
    const r = composeRig({
      ...(siteChecks === undefined ? {} : { siteChecks }),
      objects: (inner) =>
        new Proxy(inner, {
          get(t, k) {
            const v = Reflect.get(t, k, t);
            if (typeof v !== "function") return v;
            if (k !== "getObject") return v.bind(t);
            return (path: string, ...rest: unknown[]) => {
              if (path === "/pets/broken") throw new Error("store down");
              return v.apply(t, [path, ...rest]);
            };
          },
        }),
    });
    await seeded(r);
    await seed(r.inner, "/pets/hidden", { members: MEMBERS, policy: { read: ["owner"] } });
    await seed(r.inner, "/pets/bad", { members: MEMBERS, policy: { read: [42] } as never });
    return r;
  }
  const cases: [string, string, string, number, string][] = [
    ["no object", "/pets/none", "alice", 404, "not-found"],
    ["a caller who may not read", "/pets/hidden", "bob", 404, "not-found"],
    ["a store that throws", "/pets/broken", "alice", 503, "unavailable"],
    ["a policy that cannot be parsed", "/pets/bad", "alice", 503, "unavailable"],
  ];
  for (const [label, path, as, status, code] of cases) {
    it(`${label}: ${status}, and the check is not called`, async () => {
      const s = seeing(() => false);
      const r = await world([under("/", s.check, NEED)]);
      const plain = await world();
      const res = await get(r, { path, as });
      await clean(res);
      const body = await assertProblem(res, status, code);
      assert.deepEqual(body, await (await get(plain, { path, as })).json());
      assert.equal(s.seen.length, 0);
      await get(r);
      assert.equal(s.seen.length, 1, "the control: a readable object is judged");
    });
  }
});

describe("the hook sees what the caller would get (G5)", () => {
  const cases: [string, unknown, Record<string, unknown>, Record<string, unknown>][] = [
    [
      "a member only the owner may read",
      [{ pattern: "pets/fido", name: "diary", acl: { read: ["owner"] } }],
      { name: "fido", diary: MARKER },
      { name: "fido" },
    ],
    [
      "a member inherited from an ancestor that only the owner may read",
      [{ pattern: "pets", name: "diary", inherit: true, acl: { read: ["owner"] } }],
      { name: "fido", diary: MARKER },
      { name: "fido" },
    ],
    [
      "a shared member",
      [{ pattern: "pets/fido", name: "diary", scope: "shared" }],
      { name: "fido" },
      { name: "fido" },
    ],
  ];
  for (const [label, dataProperties, alice, bob] of cases) {
    it(label, async () => {
      const inherited = label.includes("inherited");
      const build = async (siteChecks?: unknown) => {
        const r = composeRig({
          dataProperties,
          ...(siteChecks === undefined ? {} : { siteChecks }),
        });
        await seed(r.inner, "/pets", { members: { diary: MARKER }, policy: PUBLIC });
        await seed(r.inner, OBJ, {
          members: inherited ? { name: "fido" } : { name: "fido", diary: MARKER },
          policy: PUBLIC,
        });
        return r;
      };
      const s = seeing(refuseMarker);
      const r = await build([under("/", s.check, NEED)]);
      const plain = await build();
      for (const [as, want] of [
        ["alice", alice],
        ["bob", bob],
      ] as const) {
        const body = await (await get(plain, { as })).text();
        assert.deepEqual(JSON.parse(body), want, "the control");
        const res = await get(r, { as });
        const last = s.seen.at(-1);
        assert.deepEqual(last?.value, want, as);
        assert.equal(last?.bytes, body, as);
        if (body.includes(MARKER)) await refused(res);
        else assert.equal(await res.text(), body);
      }
      assert.equal(s.seen.length, 2);
    });
  }
});

describe("a hook that fails or is late (G6, C4)", () => {
  const failing: [string, (r: SiteResult) => unknown][] = [
    [
      "throws",
      () => {
        throw new Error("boom-kingfisher");
      },
    ],
    [
      "assigns into value",
      (r) => {
        (r.value as { name: string }).name = "changed";
        return true;
      },
    ],
  ];
  for (const [label, check] of failing) {
    it(`a check that ${label}: 500 internal`, async (t) => {
      const log = logged(t);
      const r = await checked(check);
      const res = await get(r);
      await clean(res);
      await clean(res, "boom-kingfisher");
      assert.equal(res.headers.get("etag"), null);
      const body = await assertProblem(res, 500, "internal");
      assert.equal(body.detail, CHECK_FAILED);
      assert.equal(lines(log).length, 1);
      assert.match(lines(log)[0] as string, /siteChecks\[0\] \(under \/, check\) failed/);
      assert.deepEqual((await r.inner.getObject(OBJ))?.members, MEMBERS);
    });
  }

  const late: [string, Over, number][] = [
    ["at 2,000 ms", {}, 2000],
    ["at 2,000 ms plus siteCheckTimeMs", { siteCheckTimeMs: 5000 }, 7000],
    ["at the request deadline", { requestTimeoutMs: 1000 }, 1000],
  ];
  for (const [label, over, ms] of late) {
    it(`a check that hangs is 504 ${label}`, async (t) => {
      const log = logged(t);
      const h = hanging();
      const r = await checked(h.check, over);
      const c = clock(t);
      const res = get(r);
      await until(() => h.calls.length === 1, "the check");
      await c.advance(ms - 1);
      assert.ok(await isPending(res), `still judging at ${ms - 1} ms`);
      await c.advance(1);
      const got = await answeredAfter(res);
      await clean(got);
      assert.equal(got.headers.get("etag"), null);
      const body = await assertProblem(got, 504, "timeout");
      assert.equal(body.detail, DETAIL);
      assert.equal(lines(log).length, 1);
      assert.match(
        lines(log)[0] as string,
        /siteChecks\[0\] \(under \/, check\) did not finish in time/,
      );
      assert.ok(!lines(log)[0]?.includes(MARKER));
    });
  }
});

describe("which scopes cover /act/pets/fido (G7)", () => {
  const covers: Record<string, unknown>[] = [
    { under: "/" },
    { under: "pets" },
    { under: "pets/fido" },
    { route: "pets:get" },
    { route: "pets/fido:get" },
    { route: ":get" },
  ];
  for (const scope of covers) {
    it(`${JSON.stringify(scope)} does`, async () => {
      const s = seeing(() => false);
      const r = await seeded(
        composeRig({ siteChecks: [{ ...scope, check: s.check, skip: NEED }] }),
      );
      await refused(await get(r));
      assert.deepEqual(
        s.seen.map((x) => [x.kind, x.route]),
        [["object", "pets/fido:get"]],
      );
    });
  }

  // Each control is a function the scope does cover, so the check is known to run.
  const misses: [Record<string, unknown>, string][] = [
    [{ route: "pets:pick" }, "pets:pick"],
    [{ under: "pet" }, "pet:pick"],
  ];
  for (const [scope, control] of misses) {
    it(`${JSON.stringify(scope)} does not`, async () => {
      const s = seeing(() => false);
      const r = await seeded(
        composeRig({ siteChecks: [{ ...scope, check: s.check, skip: NEED }] }),
      );
      const res = await get(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(res.headers.get("cache-control"), null);
      assert.equal(s.seen.length, 0);
      await seed(r.inner, "/pet", { members: {}, policy: PUBLIC });
      await fn(r, control, [["out", "1"]]);
      assert.equal((await get(r, { path: `/${control}` })).status, 422);
      assert.equal(s.seen.length, 1, "the control");
    });
  }
});

describe('skip: ["objects"] (G8)', () => {
  const SKIPS = ["objects", "actions"];

  it("alone, the object is not judged and the answer is still private", async () => {
    const s = seeing(() => false);
    const r = await seeded(composeRig({ siteChecks: [under("/", s.check, SKIPS)] }));
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.clone().text(), BARE);
    assert.equal(s.seen.length, 0);
    privately(res);
    await fn(r, "pets/fido:pick", [["out", "1"]]);
    assert.equal((await get(r, { path: "/pets/fido:pick" })).status, 422);
    assert.equal(s.seen.length, 1, "the control");
  });

  it("beside a check that does not skip it, that one judges", async () => {
    const skipping = seeing();
    const other = seeing(() => false);
    const r = await seeded(
      composeRig({
        siteChecks: [under("/", skipping.check, SKIPS), under("pets", other.check, NEED)],
      }),
    );
    await refused(await get(r));
    assert.equal(skipping.seen.length, 0);
    assert.equal(other.seen.length, 1);
  });
});

// The accessor rig with site checks. Its option type does not name them, so the cast is here.
async function accessorWorld(siteChecks: unknown) {
  const r = accRig({ siteChecks } as Parameters<typeof accRig>[0]);
  await seed(r.inner, OBJ, { members: MEMBERS, policy: PUBLIC });
  return r;
}
// Removes a deployed accessor, so storage answers the next read.
async function remove(r: ARig, route: string) {
  const res = await r.call("DELETE", `/${route}/code`, { as: "alice" });
  assert.equal(res.status, 204, await res.clone().text());
}
const ran = (r: ARig) => r.ran.map((x) => x.route);

describe("with accessors on (G9)", () => {
  const judged = (seen: Record<string, unknown>[]) => seen.map((x) => [x.kind, x.route]);

  it("the same read is judged as an object, or as the accessor's answer while one is stored", async () => {
    const s = seeing();
    const r = await accessorWorld([under("/", s.check, NEED)]);
    assert.equal((await get(r)).status, 200);
    assert.deepEqual(judged(s.seen), [["object", "pets/fido:get"]]);

    await acc(r, "pets/fido:get");
    s.seen.length = 0;
    assert.equal((await get(r)).status, 200);
    assert.deepEqual(judged(s.seen), [["function", "pets/fido:get"]]);

    await remove(r, "pets/fido:get");
    s.seen.length = 0;
    assert.equal((await get(r)).status, 200);
    assert.deepEqual(judged(s.seen), [["object", "pets/fido:get"]]);
  });

  it("an accessor's own Cache-Control stays as it was", async () => {
    const s = seeing();
    const r = await accessorWorld([under("/", s.check, NEED)]);
    const plain = await accessorWorld(undefined);
    for (const x of [r, plain]) await acc(x, "pets/fido:get");
    const want = (await get(plain)).headers.get("cache-control") ?? "";
    assert.match(want, /no-cache/, "the control sets more than private");
    assert.equal((await get(r)).headers.get("cache-control"), want);
    assert.equal(s.seen.length, 1);
  });

  it("a :list accessor that answers a bare read is judged once under a :get route", async () => {
    const s = seeing();
    const r = await accessorWorld([{ route: "pets:get", check: s.check, skip: NEED }]);
    await acc(r, "pets/fido:list");
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(ran(r), ["pets/fido:list"]);
    assert.deepEqual(judged(s.seen), [["function", "pets/fido:list"]]);
  });
});

describe("a :list route and a stored object (G7)", () => {
  it('{"route":"pets:list"} does not cover a read that storage answers', async () => {
    const s = seeing(() => false);
    const r = await accessorWorld([{ route: "pets:list", check: s.check, skip: NEED }]);
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("cache-control"), null);
    assert.equal(s.seen.length, 0);
    await acc(r, "pets/fido:list");
    await refused(await get(r));
    assert.equal(s.seen.length, 1, "the control");
  });
});

describe("MCP get_object and /modules (G10)", () => {
  it("an accepted object is the answer of an unchecked server", async () => {
    const s = seeing();
    const r = await checked(s.check, { mcp: true });
    assert.deepEqual(await mcp(r, OBJ), await mcp(await unchecked({ mcp: true }), OBJ));
    assert.equal(s.seen.length, 1);
    assert.equal(s.seen[0]?.kind, "object");
  });

  const problemOf = (out: Awaited<ReturnType<typeof mcp>>) => {
    assert.equal(out.isError, true, JSON.stringify(out));
    assert.ok(!JSON.stringify(out).includes(MARKER), JSON.stringify(out));
    const p = out.structuredContent ?? {};
    return [p.status, p.restact_code, p.detail];
  };

  it("a refused object is a tool error", async () => {
    const r = await checked(() => false, { mcp: true });
    assert.deepEqual(problemOf(await mcp(r, OBJ)), [422, "result-refused", RESULT_REFUSED]);
  });

  it("a late check is a tool error with timeout", async (t) => {
    logged(t);
    const h = hanging();
    const r = await checked(h.check, { mcp: true });
    const c = clock(t);
    const out = mcp(r, OBJ);
    await until(() => h.calls.length === 1, "the check");
    await c.advance(2000);
    await flush();
    assert.deepEqual(problemOf(await out), [504, "timeout", DETAIL]);
  });

  it("/modules is not judged", async () => {
    const s = seeing(() => false);
    const r = await checked(s.check, { mcp: true });
    const plain = await unchecked({ mcp: true });
    assert.deepEqual(await mcp(r, "/modules"), await mcp(plain, "/modules"));
    const res = await get(r, { path: "/modules" });
    assert.equal(res.status, 405, "served by POST alone");
    assert.equal(await res.text(), await (await get(plain, { path: "/modules" })).text());
    assert.equal(s.seen.length, 0);
    await get(r);
    assert.equal(s.seen.length, 1, "the control");
  });
});

describe("an object under a secrets mount (G11)", () => {
  it("is judged, and the secret is in nothing the hook is given", async () => {
    let accept = true;
    const s = seeing(() => accept);
    const backend = backendOf();
    const r = composeRig({
      secrets: { mounts: ["vault/{id}"], backend },
      siteChecks: [under("/", s.check, NEED)],
    });
    assert.equal(
      (await r.call("PUT", "/vault/db", { as: "alice", body: { note: "n" } })).status,
      201,
    );
    const sealed = await r.call("POST", "/vault/db:seal", { as: "alice", body: { value: VALUE } });
    assert.equal(sealed.status, 200, await sealed.clone().text());
    assert.ok([...backend.kept.values()].includes(VALUE), "the secret is stored");
    // A value stored on the record itself is hidden too.
    await seed(r.inner, "/vault/old", { members: { value: VALUE, version: "v1" } });
    for (const path of ["/vault/db", "/vault/old"]) {
      s.seen.length = 0;
      accept = true;
      const res = await get(r, { path });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(s.seen.length, 1);
      const [one] = s.seen as [Record<string, unknown>];
      assert.equal(one.kind, "object");
      assert.ok((one.strings as string[]).includes("version"));
      assert.ok(!JSON.stringify(one).includes(VALUE), JSON.stringify(one));
      accept = false;
      await refused(await get(r, { path }), VALUE);
    }
  });
});

describe("the judged bytes are the sent bytes", () => {
  it("a store's own object that changes while a check runs does not change the answer", async () => {
    const live = { owner: "alice", version: "1", policy: PUBLIC, members: { tags: ["a"] } };
    const s = seeing(() => {
      live.members.tags.push(MARKER);
      return true;
    });
    const r = composeRig({
      siteChecks: [under("/", s.check, NEED)],
      objects: (inner) => ({
        ...inner,
        getObject: (p) => (p === OBJ ? (live as never) : inner.getObject(p)),
      }),
    });
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), '{"tags":["a"]}');
    assert.equal(s.seen[0]?.bytes, '{"tags":["a"]}');
    assert.deepEqual(live.members.tags, ["a", MARKER], "the control: the store's object changed");
  });

  it("an object over a function's cap is judged and sent", async () => {
    const s = seeing();
    const big = "x".repeat(12 * 1024 * 1024 + 1);
    // More time than a busy machine needs to parse 12 MiB.
    const res = await get(await checked(s.check, { siteCheckTimeMs: 30_000 }, { big }));
    assert.equal(res.status, 200);
    assert.equal((await res.text()).length, big.length + 10);
    assert.equal(s.seen.length, 1);
  });
});

describe("stored values a hook cannot be given (G12)", () => {
  const nested = (n: number) => {
    let v: unknown = 1;
    for (let i = 0; i < n; i++) v = [v];
    return v;
  };
  const LONE = String.fromCharCode(0xd800);
  const PAIR = String.fromCharCode(0xd83d, 0xde00);
  const cases: [string, unknown, unknown][] = [
    // The object is one level, so 64 more make 65.
    ["a member of 64 levels", nested(64), nested(63)],
    ["a lone surrogate", LONE, PAIR],
  ];
  for (const [label, bad, good] of cases) {
    it(`${label}: refused without calling the check`, async () => {
      const s = seeing();
      const r = await checked(s.check, {}, { m: bad });
      await refused(await get(r));
      assert.equal(s.seen.length, 0);
      await seed(r.inner, "/pets/rex", { members: { m: good } as never, policy: PUBLIC });
      assert.equal((await get(r, { path: "/pets/rex" })).status, 200);
      assert.equal(s.seen.length, 1, "the control");
    });
  }

  it("an integer past 2^53 is accepted", async () => {
    const n = Number("9007199254740993");
    const s = seeing();
    const r = await checked(s.check, {}, { n });
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), await (await get(await unchecked({}, { n }))).text());
    assert.deepEqual(s.seen[0]?.value, { n });
  });
});

describe("a function that reads a refused object (G13)", () => {
  it("reads it, and its own answer is judged", async () => {
    let answers = true;
    const s = seeing((x) => x.kind === "function" && answers);
    const r = objectRig({ siteChecks: [under("/", s.check, NEED)] } as Parameters<
      typeof objectRig
    >[0]);
    await seed(r.inner, OBJ, { members: MEMBERS, policy: PUBLIC });
    r.use((o) => o.getAt?.("pets/fido", "name"));
    await putFn(r, "z:v");
    await refused(await get(r));
    s.seen.length = 0;
    const res = await get(r, { path: "/z:v" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok((await res.text()).includes(MARKER), "the read succeeded");
    assert.deepEqual(
      s.seen.map((x) => x.kind),
      ["function"],
    );
    answers = false;
    await refused(await get(r, { path: "/z:v" }));
  });
});

describe("prepare on a :get route, accessors off (G14, Q15)", () => {
  async function world() {
    const p = preparer();
    const r = await seeded(composeRig({ mcp: true, siteChecks: [at("pets:get", p.prepare)] }));
    await seed(r.inner, "/pets/hidden", { members: MEMBERS, policy: { read: ["owner"] } });
    return { r, p };
  }

  it("a read that storage would answer is refused and the hook is not called", async () => {
    const { r, p } = await world();
    for (const method of ["GET", "HEAD"]) {
      const res = await get(r, { method });
      assert.equal(res.status, 422, method);
      assert.equal(res.headers.get("etag"), null);
      await clean(res);
      if (method === "GET") {
        assert.equal((await assertProblem(res, 422, "result-refused")).detail, RESULT_REFUSED);
      }
    }
    const out = await mcp(r, OBJ);
    assert.equal(out.isError, true, JSON.stringify(out));
    assert.equal(out.structuredContent?.restact_code, "result-refused");
    assert.equal(out.structuredContent?.detail, RESULT_REFUSED);
    assert.ok(!JSON.stringify(out).includes(MARKER));
    assert.equal(p.calls.length, 0);
  });

  it("a missing or unreadable object is still 404", async () => {
    const { r, p } = await world();
    for (const [path, as] of [
      ["/pets/none", "alice"],
      ["/pets/hidden", "bob"],
    ] as const) {
      const res = await get(r, { path, as });
      await clean(res);
      await assertProblem(res, 404, "not-found");
      const out = await mcp(r, path, as);
      assert.equal(out.structuredContent?.restact_code, "not-found");
    }
    assert.equal(p.calls.length, 0);
  });
});

describe("prepare on a :get route, accessors on (G15, Q15)", () => {
  async function world() {
    const p = preparer();
    const r = await accessorWorld([at("pets:get", p.prepare)]);
    return { r, p };
  }
  const JSON_TYPE = { query: "produces=application%2Fjson" };

  it("an eligible :get is prepared, and deleting it does not open the storage read", async () => {
    const { r, p } = await world();
    await acc(r, "pets/fido:get", JSON_TYPE);
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(p.calls.length, 1);
    await remove(r, "pets/fido:get");
    await refused(await get(r));
    assert.equal(p.calls.length, 1);
    assert.deepEqual(ran(r), ["pets/fido:get"]);
  });

  it("a text/plain :get is refused before it runs", async () => {
    const { r, p } = await world();
    await acc(r, "pets/fido:get", { query: "produces=text%2Fplain" });
    await refused(await get(r));
    assert.equal(p.calls.length, 0);
    assert.deepEqual(ran(r), []);
  });

  it("an eligible :list that answers a bare read is prepared", async () => {
    const { r, p } = await world();
    await acc(r, "pets/fido:list", JSON_TYPE);
    const res = await get(r);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(
      p.calls.map((c) => c.route),
      ["pets/fido:list"],
    );
  });
});

describe('startup: a check need not name "objects" (G16)', () => {
  const yes = () => true;
  it("starts when it names the other kinds where asked", () => {
    rig({ siteChecks: [under("/", yes, ["actions"])] });
    rig({ siteChecks: [{ route: "pets:get", check: yes, skip: ["actions"] }] });
    composeRig({ siteChecks: [under("/", yes, ["actions", "responses"])], httpVerbs: {} });
  });
});

describe("a covered read takes no admission slot (G17, C5)", () => {
  it("nine anonymous reads held by a pending check all reach it", async (t) => {
    const h = hanging();
    const r = await checked(h.check);
    clock(t);
    const reads = Array.from({ length: 9 }, () => get(r, { as: null }));
    await until(() => h.calls.length === 9, "nine checks at once");
    for (const ok of h.calls) ok(true);
    for (const res of await Promise.all(reads)) assert.equal(res.status, 200);
  });
});
