// ADR 0049 section 11: a write is judged after it has landed, on the members its response would carry. A refusal
// leaves those members out and the write stands.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { composeRig } from "./compose.helpers.ts";
import { seed, snapshot } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, isPending, until } from "./deadline.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { losing } from "./object.helpers.ts";
import { backendOf, VALUE } from "./secrets.helpers.ts";
import {
  at,
  hanging,
  lines,
  logged,
  MARKER,
  preparer,
  privately,
  recorder,
  type SiteResult,
  under,
} from "./siteChecks.helpers.ts";

// "objects" is left out, so these checks are asked to judge stored objects.
const NEED = ["actions"];
const OBJ = "/pets/fido";
const NEW = "/pets/rex";
const MEMBERS = { name: "fido", legs: 4 };
const BAD = { name: MARKER };
const PUBLIC = { read: ["public"], write: ["owner"] };
// Anyone writes, only carol reads.
const DROP_BOX = { read: ["owner"], write: ["public"] };
const refuseMarker = (r: SiteResult) => !r.strings?.includes(MARKER);

type Over = NonNullable<Parameters<typeof composeRig>[0]>;

async function seeded(over: Over = {}) {
  const r = composeRig(over);
  await seed(r.inner, OBJ, { owner: "alice", members: MEMBERS, policy: PUBLIC });
  return r;
}
type Rigged = Awaited<ReturnType<typeof seeded>>;
const checked = (check: unknown, over: Over = {}) =>
  seeded({ ...over, siteChecks: [under("/", check, NEED)] });

const put = (
  r: Rigged,
  path: string,
  body: unknown,
  o: { as?: string; headers?: Record<string, string> } = {},
) => r.call("PUT", path, { as: o.as ?? "alice", body, headers: o.headers ?? {} });
const members = async (r: Rigged, path: string) => (await r.inner.getObject(path))?.members;
// Cache-Control and Vary differ on a covered path by design (W10).
const uncached = async (res: Response) => {
  const s = await snapshot(res);
  return { ...s, headers: s.headers.filter(([k]) => k !== "cache-control" && k !== "vary") };
};

// The write is acknowledged and nothing of the representation is sent.
async function bare(res: Response, status: number) {
  const sent = await snapshot(res);
  assert.equal(sent.status, status, sent.body);
  assert.equal(sent.body, "", "no representation");
  assert.equal(res.headers.get("content-type"), null);
  assert.equal(res.headers.get("etag"), null);
  assert.ok(!JSON.stringify(sent).includes(MARKER), JSON.stringify(sent));
  privately(res);
}
// The one line the host writes for a write whose answer it withheld.
function namesPath(all: string[], path: string) {
  const named = all.filter((l) => l.includes(path));
  assert.equal(named.length, 1, `one line names ${path}: ${JSON.stringify(all)}`);
  for (const l of all) {
    assert.ok(!l.includes(MARKER), `no content in the log: ${l}`);
    assert.ok(!l.includes("\n"), `one line: ${JSON.stringify(l)}`);
  }
}

describe("an accepted write (W1)", () => {
  const cases: [string, string, unknown, number][] = [
    ["a create", NEW, { name: "rex" }, 201],
    ["an update", OBJ, { legs: 3 }, 200],
  ];
  for (const [label, path, body, status] of cases) {
    it(`${label} answers ${status} with the body and tag of an unchecked server`, async () => {
      const s = recorder();
      const r = await checked(s.check);
      const plain = await seeded();
      const want = await uncached(await put(plain, path, body));
      assert.equal(want.status, status);
      assert.ok(
        want.headers.some(([k]) => k === "etag"),
        "the control has a tag",
      );
      assert.deepEqual(await uncached(await put(r, path, body)), want);
      assert.equal(s.seen.length, 1, "the response was judged");
      const [one] = s.seen as [SiteResult];
      assert.equal(one.kind, "object");
      assert.equal(one.route, `${path.slice(1)}:get`);
      assert.equal(one.mediaType, "application/json");
      assert.equal(new TextDecoder().decode(one.bytes), want.body);
      assert.deepEqual(one.value, JSON.parse(want.body));
      assert.equal(one.caller.sub, "alice");
    });
  }
});

describe("what the hook is given for a write", () => {
  it("the caller who reads or writes, not the object's owner", async () => {
    const s = recorder();
    const r = await checked(s.check);
    await seed(r.inner, "/pets/open", {
      owner: "alice",
      members: { name: "open" },
      policy: { read: ["public"], write: ["public"] },
    });
    assert.equal((await r.call("GET", "/pets/open", { as: "bob" })).status, 200);
    assert.equal((await put(r, "/pets/open", { legs: 3 }, { as: "bob" })).status, 200);
    assert.deepEqual(
      s.seen.map((x) => x.caller.sub),
      ["bob", "bob"],
    );
  });

  it("the bytes that are sent, whatever happens to the object the store was given", async () => {
    let kept: { members: { tags?: unknown[] } } | undefined;
    const s = recorder(() => {
      kept?.members.tags?.push(MARKER);
      return true;
    });
    const r = await checked(s.check, {
      objects: (inner) => ({
        ...inner,
        putObject: (p, next, v) => {
          kept = next as never;
          return inner.putObject?.(p, next, v) ?? false;
        },
      }),
    });
    const res = await put(r, NEW, { tags: ["a"] });
    assert.equal(res.status, 201);
    assert.equal(await res.text(), '{"tags":["a"]}');
    assert.deepEqual(kept?.members.tags, ["a", MARKER], "the control: the store's object changed");
  });

  it("nothing where every check skips objects, and the response is sent", async () => {
    const s = recorder(false);
    const r = await seeded({ siteChecks: [under("/", s.check, [...NEED, "objects"])] });
    const want = await uncached(await put(await seeded(), OBJ, BAD));
    assert.deepEqual(await uncached(await put(r, OBJ, BAD)), want);
    assert.equal(s.seen.length, 0);
  });
});

describe("a refused write (W2, Q12)", () => {
  const cases: [string, string, Record<string, unknown>, number, Record<string, unknown>][] = [
    ["a create", NEW, BAD, 201, BAD],
    ["an update", OBJ, BAD, 204, { ...MEMBERS, ...BAD }],
  ];
  for (const [label, path, body, status, stored] of cases) {
    it(`${label} stands and answers ${status} with nothing`, async (t) => {
      const log = logged(t);
      const r = await checked(refuseMarker);
      await bare(await put(r, path, body), status);
      assert.deepEqual(await members(r, path), stored);
      assert.equal(lines(log).length, 1, JSON.stringify(lines(log)));
      namesPath(lines(log), path.slice(1));
    });
  }

  it("an update is judged on the whole representation, a member it did not send included", async (t) => {
    logged(t);
    const r = await checked(refuseMarker);
    await seed(r.inner, "/pets/tom", { owner: "alice", members: BAD, policy: PUBLIC });
    await bare(await put(r, "/pets/tom", { legs: 3 }), 204);
    assert.deepEqual(await members(r, "/pets/tom"), { ...BAD, legs: 3 });
  });

  it("a write under a secrets mount is judged like any other", async (t) => {
    logged(t);
    const r = await checked(refuseMarker, {
      secrets: { mounts: ["vault/{id}"], backend: backendOf() },
    });
    await bare(await put(r, "/vault/db", { note: MARKER }), 201);
    await bare(await put(r, "/vault/db", { note: MARKER }), 204);
    assert.equal((await members(r, "/vault/db"))?.note, MARKER);
  });

  it("a path with a line feed is escaped in the line", async (t) => {
    const log = logged(t);
    const r = await checked(refuseMarker);
    await bare(await put(r, "/pets/a%0Ab", BAD), 201);
    assert.deepEqual(await members(r, "/pets/a\nb"), BAD);
    assert.equal(lines(log).length, 1, JSON.stringify(lines(log)));
    namesPath(lines(log), "pets/a%0Ab");
  });
});

const WRITES: [string, string, number][] = [
  ["a create", NEW, 201],
  ["an update", OBJ, 204],
];

describe("a hook that throws (W3)", () => {
  for (const [label, path, status] of WRITES) {
    it(`${label} stands and answers ${status}, with the hook's line and the write's`, async (t) => {
      const log = logged(t);
      const r = await checked(() => {
        throw new Error("boom-kingfisher");
      });
      const res = await put(r, path, BAD);
      assert.ok(!(await res.clone().text()).includes("boom-kingfisher"));
      await bare(res, status);
      assert.equal((await members(r, path))?.name, MARKER);
      const all = lines(log);
      assert.equal(all.length, 2, JSON.stringify(all));
      assert.match(all.join("\n"), /siteChecks\[0\] \(under \/, check\) failed/);
      namesPath(all, path.slice(1));
    });
  }
});

describe("a hook that hangs (W3, C4)", () => {
  const late: [string, Over, number][] = [
    ["at 2,000 ms", {}, 2000],
    ["at 2,000 ms plus siteCheckTimeMs", { siteCheckTimeMs: 5000 }, 7000],
    ["at the request deadline", { requestTimeoutMs: 1000 }, 1000],
  ];
  for (const [when, over, ms] of late) {
    for (const [label, path, status] of WRITES) {
      it(`${label} stands and answers ${status} ${when}`, async (t) => {
        const log = logged(t);
        const h = hanging();
        const r = await checked(h.check, over);
        const c = clock(t);
        let done = false;
        const res = put(r, path, BAD).finally(() => {
          done = true;
        });
        await until(() => h.calls.length === 1 || done, "the check or the answer");
        assert.equal(h.calls.length, 1, "the response was judged");
        await c.advance(ms - 1);
        assert.ok(await isPending(res), `still judging at ${ms - 1} ms`);
        await c.advance(1);
        await bare(await answeredAfter(res), status);
        assert.equal((await members(r, path))?.name, MARKER);
        const all = lines(log);
        assert.equal(all.length, 2, JSON.stringify(all));
        assert.match(all.join("\n"), /siteChecks\[0\] \(under \/, check\) did not finish in time/);
        namesPath(all, path.slice(1));
      });
    }
  }
});

describe("the write has landed when the hook is called (W4)", () => {
  for (const [label, path] of WRITES) {
    it(label, async () => {
      const stored: unknown[] = [];
      let r: Rigged | undefined;
      r = await checked(() => {
        stored.push((r as Rigged).inner.getObject(path));
        return true;
      });
      const res = await put(r, path, { legs: 3 });
      assert.ok(res.ok, await res.clone().text());
      assert.equal(stored.length, 1, "the response was judged");
      const seen = stored[0] as { members?: { legs?: number } } | undefined;
      assert.equal(seen?.members?.legs, 3);
    });
  }
});

describe("a writer who may not read (W5, Q12)", () => {
  async function world(siteChecks?: unknown) {
    const r = await seeded(siteChecks === undefined ? {} : { siteChecks });
    await seed(r.inner, "/pets/box", { owner: "carol", members: { kept: 1 }, policy: DROP_BOX });
    return r;
  }
  // [label, path, writer, members written beside the policy, status accepted, status refused]
  const cases: [string, string, string, Record<string, unknown>, number, number][] = [
    ["an update", "/pets/box", "bob", {}, 200, 204],
    [
      "a create with a policy that shuts the creator out",
      NEW,
      "alice",
      {
        $policy: { read: ["sub:carol"] },
      },
      201,
      201,
    ],
  ];
  for (const [label, path, as, extra, accepted, refused] of cases) {
    it(`${label}: the echo is judged`, async (t) => {
      const log = logged(t);
      const s = recorder(refuseMarker);
      const r = await world([under("/", s.check, NEED)]);
      const good = { ...extra, note: "n" };
      const want = await uncached(await put(await world(), path, good, { as }));
      assert.equal(want.status, accepted);
      assert.deepEqual(await uncached(await put(r, path, good, { as })), want);
      assert.equal(s.seen.length, 1);
      assert.deepEqual(s.seen[0]?.value, { note: "n" }, "the echo, not the stored members");

      // The create's second write would be an update, so the refused one gets a path of its own.
      const target = path === NEW ? "/pets/tom" : path;
      await bare(await put(r, target, { ...extra, note: MARKER }, { as }), refused);
      assert.equal((await members(r, target))?.note, MARKER);
      assert.equal(lines(log).length, 1, JSON.stringify(lines(log)));
    });
  }
});

describe("writes that send no representation are not judged (W6, C6)", () => {
  async function world(siteChecks?: unknown) {
    const r = await seeded({
      secrets: { mounts: ["vault/{id}"], backend: backendOf() },
      ...(siteChecks === undefined ? {} : { siteChecks }),
    });
    await seed(r.inner, "/vault/db", { owner: "alice", members: { note: "n" } });
    return r;
  }
  // The check is known to cover the path: a read of it is judged.
  async function control(r: Rigged, seen: unknown[], path: string) {
    const res = await r.call("GET", path, { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(seen.length, 1, "the control");
  }

  it("a policy-only PUT", async () => {
    const s = recorder();
    const r = await world([under("/", s.check, NEED)]);
    const body = { $policy: { read: ["public"] } };
    const want = await uncached(await put(await world(), OBJ, body));
    assert.equal(want.status, 204);
    assert.deepEqual(await uncached(await put(r, OBJ, body)), want);
    assert.equal(s.seen.length, 0);
    await control(r, s.seen, OBJ);
  });

  it(":seal", async () => {
    const s = recorder(false);
    const r = await world([under("/", s.check, NEED)]);
    const res = await r.call("POST", "/vault/db:seal", { as: "alice", body: { value: VALUE } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(Object.keys((await res.json()) as object), ["version"]);
    assert.equal(s.seen.length, 0);
    assert.equal((await r.call("GET", "/vault/db", { as: "alice" })).status, 422);
    assert.equal(s.seen.length, 1, "the control");
  });

  it("DELETE", async () => {
    const s = recorder(false);
    const r = await world([under("/", s.check, NEED)]);
    const plain = await world();
    await seed(r.inner, NEW, { owner: "alice", members: BAD });
    await seed(plain.inner, NEW, { owner: "alice", members: BAD });
    const want = await uncached(await plain.call("DELETE", NEW, { as: "alice" }));
    assert.equal(want.status, 204);
    assert.deepEqual(await uncached(await r.call("DELETE", NEW, { as: "alice" })), want);
    assert.equal(await members(r, NEW), undefined);
    assert.equal(s.seen.length, 0);
    assert.equal((await r.call("GET", OBJ, { as: "alice" })).status, 422);
    assert.equal(s.seen.length, 1, "the control");
  });
});

describe("a conditional PUT on a refused object (W7)", () => {
  it("compares the stored tag, and a failed condition calls no hook", async (t) => {
    logged(t);
    let accept = true;
    const s = recorder(() => accept);
    const r = await checked(s.check);
    const tag = (await r.call("GET", OBJ, { as: "alice" })).headers.get("etag") as string;
    assert.ok(tag);
    accept = false;
    await bare(await put(r, OBJ, { legs: 3 }, { headers: { "if-match": tag } }), 204);
    assert.equal((await members(r, OBJ))?.legs, 3);
    assert.equal(s.seen.length, 2);
    const res = await put(r, OBJ, { legs: 2 }, { headers: { "if-match": '"nope"' } });
    await assertProblem(res, 412, "precondition-failed");
    assert.equal((await members(r, OBJ))?.legs, 3);
    assert.equal(s.seen.length, 2, "the check is not called");
  });
});

// Commits the write and then loses the store's answer.
const unanswered = (inner: ObjectStore): ObjectStore => ({
  ...inner,
  putObject: (p, next, v) => {
    inner.putObject?.(p, next, v);
    throw new Error("the answer was lost");
  },
});

describe("a write the server refuses or cannot confirm (W8)", () => {
  type Case = {
    label: string;
    status: number;
    code: string;
    path?: string;
    body: unknown;
    as?: string;
    over?: Over;
    prepare?: (r: Rigged) => unknown;
  };
  const cases: Case[] = [
    { label: "a body that is no object", status: 400, code: "invalid-input", body: "[1]" },
    {
      label: "a policy from a caller who is not the owner",
      status: 403,
      code: "forbidden",
      path: "/pets/open",
      as: "bob",
      body: { $policy: { read: ["public"] } },
      prepare: (r) =>
        seed(r.inner, "/pets/open", {
          owner: "alice",
          members: {},
          policy: { read: ["public"], write: ["public"] },
        }),
    },
    {
      label: "a final member",
      status: 409,
      code: "property-final",
      body: { name: "rex" },
      over: { dataProperties: [{ pattern: "pets/fido", name: "name", final: true }] },
    },
    {
      label: "a create above another owner's object",
      status: 409,
      code: "ancestor-claim",
      path: "/zoo",
      body: {},
      over: { objectBinding: "strict" },
      prepare: (r) => seed(r.inner, "/zoo/rex", { owner: "bob" }),
    },
    {
      label: "a write that loses every race",
      status: 409,
      code: "conflict",
      body: { legs: 3 },
      over: { objects: losing(3) },
    },
    {
      label: "an object over the size cap",
      status: 413,
      code: "object-too-large",
      body: { pad: "x".repeat(80) },
      over: { maxObjectBytes: 60 },
    },
    {
      label: "a create over the owner's quota",
      status: 429,
      code: "quota",
      path: NEW,
      body: {},
      over: { ownerQuota: { objects: 1 } },
    },
    {
      label: "a lost store answer",
      status: 503,
      code: "unavailable",
      body: { legs: 3 },
      over: { objects: unanswered },
    },
  ];
  for (const c of cases) {
    it(`${c.label}: ${c.status} ${c.code}, and the check is not called`, async (t) => {
      logged(t);
      const s = recorder(false);
      const r = await checked(s.check, c.over);
      const plain = await seeded(c.over);
      const send = async (rig: Rigged) => {
        await c.prepare?.(rig);
        return put(rig, c.path ?? OBJ, c.body, c.as ? { as: c.as } : {});
      };
      const res = await send(r);
      await assertProblem(res.clone(), c.status, c.code);
      assert.deepEqual(await uncached(res), await uncached(await send(plain)));
      assert.equal(s.seen.length, 0);
      await r.call("GET", OBJ, { as: "alice" });
      assert.equal(s.seen.length, 1, "the control: the registration judges");
    });
  }
});

describe("prepare on a :get route (W9, Q15)", () => {
  it("a write lands and sends no representation, and the hook is not called", async (t) => {
    const log = logged(t);
    const p = preparer();
    const r = await seeded({ siteChecks: [at("pets:get", p.prepare)] });
    await seed(r.inner, "/pets/box", { owner: "carol", members: {}, policy: DROP_BOX });
    await bare(await put(r, NEW, { name: "rex" }), 201);
    await bare(await put(r, OBJ, { legs: 3 }), 204);
    await bare(await put(r, "/pets/box", { note: "n" }, { as: "bob" }), 204);
    assert.deepEqual(await members(r, NEW), { name: "rex" });
    assert.deepEqual(await members(r, OBJ), { ...MEMBERS, legs: 3 });
    assert.deepEqual(await members(r, "/pets/box"), { note: "n" });
    assert.equal(p.calls.length, 0);
    assert.deepEqual(lines(log), [], "the site is set up this way, so no write logs it");

    const out = await put(r, "/toys/ball", { colour: "red" });
    assert.equal(out.status, 201);
    assert.equal(await out.text(), '{"colour":"red"}', "the control: an uncovered path");
  });
});

describe("caching on object paths (W10)", () => {
  // Every request shape, in an order that leaves the object in place until the last.
  async function answers(r: Rigged, dir: string) {
    const path = `/${dir}/a`;
    await seed(r.inner, path, { owner: "alice", members: MEMBERS, policy: PUBLIC });
    const out: [string, number, Response][] = [];
    const send = async (
      label: string,
      status: number,
      method: string,
      o: { path?: string; headers?: Record<string, string>; body?: unknown } = {},
    ) => {
      const res = await r.call(method, o.path ?? path, {
        as: "alice",
        headers: o.headers ?? {},
        ...(o.body === undefined ? {} : { body: o.body }),
      });
      out.push([label, status, res]);
      return res;
    };
    const tag = (await send("GET", 200, "GET")).headers.get("etag") as string;
    await send("304", 304, "GET", { headers: { "if-none-match": tag } });
    await send("404", 404, "GET", { path: `/${dir}/none` });
    await send("405", 405, "POST", { body: "x" });
    await send("412", 412, "GET", { headers: { "if-match": '"nope"' } });
    await send("PUT update", 200, "PUT", { body: { legs: 3 } });
    await send("PUT create", 201, "PUT", { path: `/${dir}/b`, body: {} });
    await send("DELETE", 204, "DELETE");
    return out;
  }

  async function both(dir: string) {
    const s = recorder();
    const r = await seeded({ siteChecks: [under("pets", s.check, NEED)] });
    const got = await answers(r, dir);
    const want = await answers(await seeded(), dir);
    assert.equal(got.length, want.length);
    return { got, want, seen: s.seen };
  }

  it("every answer on a covered path is private and otherwise unchanged", async () => {
    const { got, want, seen } = await both("pets");
    for (const [i, [label, status, res]] of got.entries()) {
      assert.equal(res.status, status, label);
      privately(res);
      assert.deepEqual(
        await uncached(res),
        await uncached((want[i] as (typeof want)[0])[2]),
        label,
      );
    }
    assert.ok(seen.length > 0, "the control: the path is covered");
  });

  it("an uncovered path is header for header that of an unchecked server", async () => {
    const { got, want, seen } = await both("toys");
    for (const [i, [label, status, res]] of got.entries()) {
      assert.equal(res.status, status, label);
      assert.deepEqual(
        await snapshot(res),
        await snapshot((want[i] as (typeof want)[0])[2]),
        label,
      );
    }
    assert.equal(seen.length, 0);
  });
});
