// ADR 0038 section 7: under Restact-Write-Scope a frame that runs as another principal is refused before it runs, so a
// caller cannot use an owner's authority outside the scope it bound itself to (P l.1819-1828). Every cell that expects
// a refusal has a control: the same call without the scope, which runs, so a red cell is the missing refusal.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm, arig, post, spyBody, until } from "./admission.helpers.ts";
import { prog } from "./compose.helpers.ts";
import { streamRequest } from "./deadline.helpers.ts";
import { BASE } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { run } from "./object.helpers.ts";
import {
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
const IN = scopeOf("a/b");
const LEAKY = "leaky";
const WRITES: Step[] = [
  ["set", "n", "x"],
  ["setAt", "/z/q", "m", "y"],
];

async function world() {
  const r = fRig();
  await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
  await seed(r.inner, "/z/q", { owner: "alice", policy: OWNER_WRITE, members: {} });
  return r;
}
const call = (r: Awaited<ReturnType<typeof world>>, who: string | null, scope: string | null) =>
  r.call("POST", "/a/b:v", {
    ...(who === null ? {} : { as: who }),
    body: "x",
    headers: scope === null ? {} : { [HDR]: scope },
  });

// The 403 of section 7: the fixed detail, forbidden, and the field echoed as on every answer after its parse.
async function refusedByScope(res: Response, echo: string) {
  const text = await res.clone().text();
  assert.equal(res.status, 403, text);
  const b = JSON.parse(text) as { restact_code?: string; detail?: string };
  assert.equal(b.restact_code, "forbidden");
  assert.equal(b.detail, DETAIL);
  assert.equal(res.headers.get(HDR), echo, "the answer carries the scope as applied");
}

describe("a scoped request for a verb that runs as another principal", () => {
  it("bob is refused alice's opted-in verb: 403 with the echo, and nothing ran or was written", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES, { runs: true });
    await refusedByScope(await call(r, "bob", IN), IN);
    assert.equal(r.calls.length, 0, "the verb did not run");
    assert.deepEqual(await members(r), {});
    assert.deepEqual((await r.inner.getObject("/z/q"))?.members, {});
  });

  it("control: the same call without the scope runs, and writes what only alice may write", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES, { runs: true });
    const res = await call(r, "bob", null);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.calls.length, 1, "the verb ran (the intercept fired)");
    assert.equal((await members(r))?.n, "x");
  });

  it("control: a verb that runs as its caller is not refused at entry under the scope", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES);
    const res = await call(r, "bob", IN);
    assert.equal(r.calls.length, 1, "the verb ran: only an opted-in verb is refused at entry");
    assert.notEqual(((await res.json()) as { detail?: string }).detail, DETAIL);
  });

  it("an anonymous caller is refused the same way, and the unscoped control runs", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES, { runs: true });
    await refusedByScope(await call(r, null, IN), IN);
    assert.equal(r.calls.length, 0);
    assert.equal((await call(r, null, null)).status, 200);
    assert.equal(r.calls.length, 1, "the verb ran unscoped (the intercept fired)");
  });

  it("the scope none refuses it too, since no write is allowed to an owner's authority", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES, { runs: true });
    await refusedByScope(await call(r, "bob", "none"), "none");
    assert.equal(r.calls.length, 0);
  });

  it("the body is never read", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES, { runs: true });
    const spy = spyBody([new Uint8Array([1, 2, 3])]);
    const target = `${BASE}/act/a/b:v`;
    const res = await r.core.fetch(
      streamRequest("POST", target, spy.body, { "x-as": "bob", [HDR]: IN }),
      {},
      target,
    );
    await refusedByScope(res, IN);
    assert.equal(spy.pulls, 0, "no byte of the body was read");
    // The control reads it: the stream is the thing that is watched.
    const open = spyBody([new Uint8Array([1, 2, 3])]);
    const ok = await r.core.fetch(
      streamRequest("POST", target, open.body, { "x-as": "bob" }),
      {},
      target,
    );
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.ok(open.pulls > 0, "the unscoped control read its body");
  });

  it("no identifier is computed for the refused frame", async (t) => {
    const r = await world();
    await verbAt(r, "a/b:v", [["id"]], { runs: true });
    const sign = t.mock.method(crypto.subtle, "sign");
    await refusedByScope(await call(r, "bob", IN), IN);
    assert.equal(sign.mock.callCount(), 0, "no HMAC was taken");
    // The control computes one, so the spy is on the call the refusal skips.
    assert.equal((await call(r, "bob", null)).status, 200);
    assert.ok(sign.mock.callCount() > 0, "the unscoped call took the HMAC (the intercept fired)");
  });
});

describe("a scoped request for a verb of the scoping caller", () => {
  it("alice's own opted-in verb runs bound: inside the scope it writes, outside it is forbidden", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES, { runs: true });
    const res = await run(r, "a/b:v", "alice");
    assert.deepEqual(trace(res.out).codes, ["ok", "ok"], "control: unscoped, both writes land");
    const scoped = await r.call("POST", "/a/b:v", {
      as: "alice",
      body: "x",
      headers: { [HDR]: IN },
    });
    assert.equal(scoped.status, 200, await scoped.clone().text());
    assert.deepEqual(trace(await scoped.json()).codes, ["ok", "forbidden"]);
    assert.equal(scoped.headers.get(HDR), IN);
  });

  it("the forbidden write stores nothing at the target outside the scope", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", WRITES, { runs: true });
    await call(r, "alice", IN);
    assert.equal(r.calls.length, 1, "the verb ran");
    assert.equal((await members(r))?.n, "x");
    assert.deepEqual((await r.inner.getObject("/z/q"))?.members, {});
  });
});

describe("core.invoke sets no scope", () => {
  it("bob's invoke of alice's opted-in verb runs", async () => {
    const r = await world();
    await verbAt(r, "a/b:v", [["set", "n", "x"]], { runs: true });
    const p = { sub: "bob", roles: [], groups: [], scopes: [], claims: new Map<string, string>() };
    await r.core.invoke("a/b:v", new Uint8Array(), { principal: p });
    assert.equal(r.calls.length, 1, "the verb ran (the intercept fired)");
    assert.equal((await members(r))?.n, "x");
  });
});

describe("a composed child that runs as another principal, under a scope", () => {
  const PARENT: Step[] = [["call", "a/c:v"]];
  async function tree(parentRuns: boolean, childOwner = "carol") {
    const r = await world();
    // A parent whose source is the sentinel hands the compose error back as its own answer, uncaught.
    const play = player();
    r.use((obj, c) => {
      r.calls.push(c);
      if (c.source !== LEAKY) return play(obj, c);
      const compose = (c.opts.imports as { compose?: { invoke?: (...a: unknown[]) => unknown } })
        .compose;
      return compose?.invoke?.call(compose, "a/c:v", new Uint8Array(), { remainingMs: 5000 });
    });
    await seed(r.inner, "/a/c", { owner: childOwner, policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/c:v", [["set", "m", "child"]], { runs: true, owner: childOwner });
    await verbAt(r, "a/b:v", PARENT, { runs: parentRuns });
    await putRaw(r, "a/u:v", {
      owner: "alice",
      codeBy: "alice",
      codeFullAuthority: true,
      policy: { execute: ["public"] },
      src: LEAKY,
      declarations: { kind: "action", callGraph: [{ verb: "a/c:v", kind: "action" }] },
    });
    return r;
  }

  it("is the forbidden error of the parent's call, which the parent catches; the child does not run", async () => {
    const r = await tree(false);
    const res = await call(r, "alice", IN);
    assert.equal(res.status, 200, await res.clone().text());
    const t = trace(await res.json());
    assert.deepEqual(t.codes, ["forbidden"]);
    assert.equal(r.calls.length, 1, "only the parent ran");
    assert.deepEqual((await r.inner.getObject("/a/c"))?.members, {});
  });

  it("a parent that does not catch it answers 403 with the fixed detail and the echo", async () => {
    const r = await tree(false);
    // The sentinel source makes the harness pass the compose error through as the verb's own, as runsAsLentCompose does.
    const res = await r.call("POST", "/a/u:v", { as: "alice", body: "x", headers: { [HDR]: IN } });
    await refusedByScope(res, IN);
    assert.equal(r.calls.length, 1, "only the parent ran (the intercept fired)");
  });

  it("control: without the scope the child runs as its owner", async () => {
    const r = await tree(false);
    const res = await call(r, "alice", null);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.calls.length, 2, "the parent and the child ran (the intercept fired)");
    assert.equal((await r.inner.getObject("/a/c"))?.members?.m, "child");
  });

  it("an owner-run parent of the scoping caller still refuses a child of someone else", async () => {
    const r = await tree(true, "carol");
    const res = await call(r, "alice", IN);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(trace(await res.json()).codes, ["forbidden"]);
    assert.equal(r.calls.length, 1);
  });

  it("a child owned by the scoping caller runs, bound by the scope", async () => {
    const r = await tree(false, "alice");
    const res = await call(r, "alice", IN);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.calls.length, 2, "the child of the scoping caller ran");
    // /a/c is outside the scope "a/b", so the child's write is refused as for any bound frame.
    assert.deepEqual(trace(await res.json()).child?.codes, ["forbidden"]);
  });
});

describe("the refusal comes before admission", () => {
  it("bob's scoped call is 403, not 429, while bob's one call is held", async (t) => {
    const r = arig({ admission: adm({ calls: 1 }), runsAsOwner: true });
    t.after(() => r.stub.h.release());
    const base = {
      owner: "alice",
      codeBy: "alice",
      policy: { execute: ["public"] },
      src: prog(["out", "ok"]),
    };
    await putRaw(r, "k:v", {
      ...base,
      declarations: { kind: "action", runsAs: "owner", runsAsBy: "alice" },
    });
    await putRaw(r, "k:w", { ...base, declarations: { kind: "action" } });
    r.stub.h.when = (_s, i) => new TextDecoder().decode(i) === "hold";
    const held = post(r, "k:w", "bob", "hold");
    await until(() => r.stub.h.entered === 1, "bob's call holds his slot");
    const res = await r.call("POST", "/k:v", { as: "bob", body: "go", headers: { [HDR]: IN } });
    await refusedByScope(res, IN);
    assert.equal(r.stub.h.entered, 1, "the refused call never reached the runner");
    r.stub.h.release();
    assert.equal((await held).status, 200);
  });
});
