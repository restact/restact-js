// ADR 0038 with ADR 0039: an accessor (a bare-path verb of an object) that is opted in runs as its owner, and obeys the
// same write-scope refusal and the same section 6 rule as a verb called by name. Each refusal has a control: the same
// call with the opt-in off or the scope left out, so a red cell is the missing behaviour.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spyBody } from "./admission.helpers.ts";
import { streamRequest } from "./deadline.helpers.ts";
import { putPolicy } from "./deploy.helpers.ts";
import { BASE } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import {
  type FRig,
  fRig,
  members,
  OWNER_WRITE,
  player,
  type Step,
  seed,
  trace,
  verbAt,
} from "./runsAsFrame.helpers.ts";
import { HDR, scopeOf } from "./writeScope.helpers.ts";

const DETAIL = "this verb runs as another principal, outside the request's write scope";
const NOT_OWNER =
  "a composed verb's code was not written by its owner, so it cannot run with lent authority now";
const IN = scopeOf("a/b");
const JSON_TYPE = { "content-type": "application/json" };
const LEAKY = "leaky";
type Compose = { invoke?: (...a: unknown[]) => unknown };

// Both options on; implicit binding is the one an accessor needs without anchor setup.
const aRig = () => fRig({ accessors: { implicitBinding: "allow" } });

// An accessor is a verb named for its method at the object's path, so its record is stored where the route says.
const accessorAt = (r: FRig, name: string, steps: Step[], runs: boolean) =>
  verbAt(r, `a/b:${name}`, steps, {
    runs,
    decl: { kind: name === "get" || name === "list" ? "function" : "action" },
  });

const bare = (r: FRig, method: string, who: string, body?: string, headers = {}) =>
  r.call(method, "/a/b", {
    as: who,
    ...(body === undefined ? {} : { body }),
    headers: { ...(body === undefined ? {} : JSON_TYPE), ...headers },
  });

describe("an update accessor that runs as its owner", () => {
  it("writes the object only alice may write, on bob's bare PUT", async () => {
    const r = aRig();
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await accessorAt(r, "update", [["set", "n", "x"]], true);
    const res = await bare(r, "PUT", "bob", '{"n":2}');
    assert.ok(res.status < 300, await res.clone().text());
    assert.equal(r.calls.length, 1, "the accessor ran (the intercept fired)");
    assert.equal((await members(r))?.n, "x");
  });

  it("control: opted out, the same accessor runs as bob and its write is refused", async () => {
    const r = aRig();
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await accessorAt(r, "update", [["set", "n", "x"]], false);
    await bare(r, "PUT", "bob", '{"n":2}');
    assert.equal(r.calls.length, 1, "the accessor ran (the intercept fired)");
    assert.deepEqual(await members(r), {}, "bob has no write to the object");
  });
});

describe("under a write scope, bob's bare PUT to an update that runs as alice", () => {
  it("is 403 with the fixed detail and the echo; the accessor does not run", async () => {
    const r = aRig();
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await accessorAt(r, "update", [["set", "n", "x"]], true);
    const res = await bare(r, "PUT", "bob", '{"n":2}', { [HDR]: IN });
    const text = await res.clone().text();
    assert.equal(res.status, 403, text);
    const b = JSON.parse(text) as { restact_code?: string; detail?: string };
    assert.equal(b.restact_code, "forbidden");
    assert.equal(b.detail, DETAIL);
    assert.equal(res.headers.get(HDR), IN, "the answer carries the scope as applied");
    assert.equal(r.calls.length, 0, "no accessor ran");
    assert.deepEqual(await members(r), {});
  });

  it("is refused before the body is read; the unscoped control reads it", async () => {
    const r = aRig();
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await accessorAt(r, "update", [["set", "n", "x"]], true);
    const target = `${BASE}/act/a/b`;
    const spy = spyBody([new TextEncoder().encode('{"n":2}')]);
    const res = await r.core.fetch(
      streamRequest("PUT", target, spy.body, { "x-as": "bob", ...JSON_TYPE, [HDR]: IN }),
      {},
      target,
    );
    assert.equal(res.status, 403, await res.clone().text());
    assert.equal(spy.pulls, 0, "no byte of the body was read");
    const open = spyBody([new TextEncoder().encode('{"n":2}')]);
    const ok = await r.core.fetch(
      streamRequest("PUT", target, open.body, { "x-as": "bob", ...JSON_TYPE }),
      {},
      target,
    );
    assert.ok(ok.status < 300, await ok.clone().text());
    assert.ok(open.pulls > 0, "the control read its body (the stream is what is watched)");
  });
});

describe("a get accessor that runs as its owner", () => {
  const SECRET: Step[] = [["get", "secret"]];
  async function world(runs: boolean) {
    const r = aRig();
    await seed(r.inner, "/a/b", {
      owner: "alice",
      policy: { read: ["owner"], write: ["owner"] },
      members: { secret: "s3" },
    });
    await accessorAt(r, "get", SECRET, runs);
    return r;
  }

  it("reads the object only alice may read, on bob's bare GET", async () => {
    const r = await world(true);
    const res = await bare(r, "GET", "bob");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.calls.length, 1, "the accessor ran (the intercept fired)");
    const t = trace(await res.json());
    assert.deepEqual(t.codes, ["ok"]);
    assert.deepEqual(t.got, [{ tag: "text", val: "s3" }]);
  });

  it("control: opted out, the accessor runs as bob and its read is refused", async () => {
    const r = await world(false);
    const res = await bare(r, "GET", "bob");
    assert.equal(r.calls.length, 1, "the accessor ran (the intercept fired)");
    // A read the caller may not make answers none, not an error (O l.490-497), so a leak shows as a value in `got`.
    const t = trace(await res.json());
    assert.ok(!JSON.stringify(t.got).includes("s3"), "bob learned nothing of the secret");
    assert.deepEqual(
      t.got?.map((v) => v ?? null),
      [null],
    );
  });
});

describe("an update accessor below a switch obeys ADR 0038 section 6", () => {
  it("composing a child whose code a grantee wrote is 503 unavailable, and the child does not run", async () => {
    const r = aRig();
    const play = player();
    // The accessor's source is the sentinel, so the compose error comes back as its own answer, uncaught.
    r.use((obj, c) => {
      if (c.source !== LEAKY) return play(obj, c);
      const compose = (c.opts.imports as { compose?: Compose } | undefined)?.compose;
      return compose?.invoke?.call(compose, "a/c:v", new Uint8Array(), { remainingMs: 5000 });
    });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/c:v", [["set", "m", "child ran"]], { owner: "alice", codeBy: "alice" });
    await putRaw(r, "a/b:update", {
      owner: "alice",
      codeBy: "alice",
      codeFullAuthority: true,
      policy: { execute: ["public"] },
      src: LEAKY,
      declarations: {
        kind: "action",
        runsAs: "owner",
        runsAsBy: "alice",
        callGraph: [{ verb: "a/c:v", kind: "action" }],
      },
    });
    // Control: while the child is alice's own code, the accessor composes it and the write lands.
    const ok = await bare(r, "PUT", "bob", '{"n":2}');
    assert.ok(ok.status < 300, await ok.clone().text());
    assert.equal((await members(r, "/a/c"))?.m, "child ran", "the child ran (the intercept fired)");
    // bob, a write grantee of the child, replaces its code.
    const grant = await putPolicy(r, "/a/c:v", {
      execute: ["public"],
      write: ["owner", "sub:bob"],
    });
    assert.ok(grant.status < 300, await grant.clone().text());
    const swap = await r.call("PUT", "/a/c:v/code", {
      as: "bob",
      body: JSON.stringify([["set", "m", "bob's code"]]),
      headers: { "content-type": "text/javascript" },
    });
    assert.ok(swap.status < 300, await swap.clone().text());
    const before = (await members(r, "/a/c"))?.m;
    const res = await bare(r, "PUT", "bob", '{"n":2}');
    const text = await res.clone().text();
    assert.equal(res.status, 503, text);
    const b = JSON.parse(text) as { restact_code?: string; detail?: string };
    assert.equal(b.restact_code, "unavailable");
    assert.ok(String(b.detail).startsWith(NOT_OWNER), String(b.detail));
    assert.equal((await members(r, "/a/c"))?.m, before, "bob's code did not run");
  });
});
