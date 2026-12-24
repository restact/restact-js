// restact#348: a server with a secrets mount reserves the verb name "seal". Every deploy of it is refused, a verb
// stored under it before the mount existed never runs, and a server without the mount keeps it an ordinary name.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, composeRig, post } from "./compose.helpers.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import {
  deploy,
  discovery,
  listing,
  putCode,
  putPolicy,
  routeOf,
  SRC2,
  stored,
} from "./deploy.helpers.ts";
import { assertProblem, BASE, makeCore } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { nrig, nv } from "./native.helpers.ts";
import {
  backendOf,
  captureLogs,
  MOUNTS,
  mounted,
  RESERVED_DETAIL,
  VALUE,
} from "./secrets.helpers.ts";
import { dep, putRef, listing as verifiersFor, whRig } from "./webhook.helpers.ts";

const secrets = () => ({ mounts: MOUNTS, backend: backendOf() });
const srig = (o: Parameters<typeof rig>[0] = {}) =>
  rig({ secrets: secrets(), operator: (p) => p.sub === "alice", ...o });

async function reserved(res: Response) {
  const body = await assertProblem(res, 403, "forbidden");
  assert.equal(body.detail, RESERVED_DETAIL);
}

// A deploy request with a body that records whether it was asked for.
function unreadDeploy(r: Rig, method: "POST" | "PUT", path: string) {
  let pulled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        pulled = true;
        c.error(new Error("the body was read"));
      },
    },
    { highWaterMark: 0 },
  );
  const target = `${BASE}/act${path}`;
  const res = r.core.fetch(
    new Request(`http://localhost${target}`, {
      method,
      headers: { "content-type": "text/javascript", "x-as": "alice" },
      body,
      duplex: "half",
    } as RequestInit),
    {},
    target,
  );
  return { res, read: () => pulled };
}

const modules = (route: string, more = "") =>
  `/modules?verb=${encodeURIComponent(route)}&kind=action${more}`;

describe("deploying a verb named seal is refused", () => {
  // Off the mount, at it, at an ancestor of it and at the root.
  for (const route of [
    "pets/{id}:seal",
    "pets/fido:seal",
    "vault/{id}:seal",
    "vault:seal",
    ":seal",
  ]) {
    it(`POST modules at ${route} is 403 with nothing stored`, async () => {
      const r = srig();
      await reserved(await deploy(r, route, { as: "alice" }));
      assert.deepEqual(await stored(r), []);
    });
  }

  it("answers before the body and the other parameters are read", async () => {
    const r = srig();
    await put(r, "pets/rex:other"); // makes the anchor, so only the name is at fault
    const d = unreadDeploy(r, "POST", modules("pets/rex:seal", "&kind=bogus&nonsense=1"));
    await reserved(await d.res);
    assert.equal(d.read(), false);
    // the control: the same request for another name reads the body
    const c = unreadDeploy(r, "POST", modules("pets/rex:seals"));
    await c.res.catch(() => {});
    assert.equal(c.read(), true);
  });

  it("a webhook deploy is refused without reading the backend", async () => {
    const r = whRig();
    const resolved = () => r.b.ops.filter((o) => o.op === "resolve").length;
    // The key is bound to the reserved route, so only the name can refuse the deploy.
    await putRef(r, { verifiers: verifiersFor({ route: "a/b:seal", owner: "alice" }) });
    await reserved(await dep(r, { route: "a/b:seal" }));
    assert.equal(resolved(), 0, "no key was resolved");
    assert.deepEqual(await stored(r as unknown as Rig), []);
    // the control: a bound reference and another name do resolve the key
    await putRef(r);
    const res = await dep(r);
    assert.equal(res.status, 201, await res.clone().text());
    assert.ok(resolved() > 0);
  });

  // PUT of code, in the three states of the name.
  const states: [string, string, string | null][] = [
    ["nothing is stored there", "pets/fido:seal", null],
    ["a seal is stored there", "pets/fido:seal", "pets/fido:seal"],
    ["a seal is stored at an ancestor", "pets/fido:seal", "pets:seal"],
  ];
  for (const [name, route, planted] of states) {
    it(`PUT of code where ${name} is 403, unread, and changes nothing`, async () => {
      const r = srig();
      await put(r, "pets/fido:other");
      if (planted !== null) await putRaw(r, planted, { src: "planted" });
      const before = await stored(r);
      await reserved(await putCode(r, `/${route}`, { as: "alice" }));
      const d = unreadDeploy(r, "PUT", `/${route}/code`);
      await reserved(await d.res);
      assert.equal(d.read(), false);
      assert.deepEqual(await stored(r), before);
    });
  }

  it("PUT of code at a mount path is 403 too", async () => {
    const r = srig();
    await reserved(await putCode(r, "/vault/db:seal", { as: "alice" }));
    assert.deepEqual(await stored(r), []);
  });

  // Replaces code the caller owns, which is accepted whether or not a code PUT may create a definition.
  it("control: PUT of code under another name reads the body and is stored", async () => {
    const r = srig();
    await put(r, "pets/fido:seals");
    const res = await putCode(r, "/pets/fido:seals", { as: "alice", src: SRC2 });
    assert.equal(res.status, 200, await res.clone().text());
    const [record] = await stored(r);
    assert.equal(new TextDecoder().decode(record?.code), SRC2);
  });

  it("PUT of policy is 404 with none stored and 403 for the owner of a stored one", async () => {
    const r = srig();
    await put(r, "pets/fido:other");
    const none = await putPolicy(r, "/pets/fido:seal", { execute: ["public"] });
    await assertProblem(none, 404, "not-found");
    await putRaw(r, "pets/fido:seal");
    const before = await stored(r);
    await reserved(await putPolicy(r, "/pets/fido:seal", { execute: ["public"] }));
    assert.deepEqual(await stored(r), before);
  });

  it("a verb whose calls names a seal route deploys, and the call is refused when run", async () => {
    const r = composeRig({ secrets: secrets() });
    await putRaw(r, "vault/{id}:seal", { src: JSON.stringify([["out", "stored-ran"]]) });
    await act(r, "a/b:v", [["call", "vault/db:seal", { input: VALUE }]], ["vault/db:seal"]);
    r.stub.calls.length = 0;
    const res = await post(r, "a/b:v");
    await assertProblem(res, 403, "forbidden");
    assert.equal(r.stub.calls.length, 1, "only the caller ran");
    assert.equal(r.stub.caught[0]?.code, "forbidden");
  });
});

describe("a seal stored before the mount was configured", () => {
  async function planted(routes = ["pets/{id}:seal", "vault/{id}:seal"]) {
    const r = srig();
    for (const route of routes) {
      await putRaw(r, route, { policy: { execute: ["public"], read: ["public"] } });
    }
    return r;
  }

  it("is 404 off the mount and never runs", async () => {
    const r = await planted();
    for (const [method, path] of [
      ["POST", "/pets/fido:seal"],
      ["GET", "/pets/fido:seal"],
      ["POST", "/pets/fido:%73eal"],
    ] as const) {
      const res = await r.call(method, path, {
        as: "alice",
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      await assertProblem(res, 404, "not-found");
    }
    assert.equal(r.stub.calls.length, 0);
  });

  it("is replaced by the server's verb on the mount", async () => {
    const r = await planted();
    const res = await r.call("POST", "/vault/db:seal", { as: "alice", body: { value: VALUE } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, 0, "the stored code did not see the value");
  });

  it("control: a stored verb under another name does run", async () => {
    const r = await planted(["pets/{id}:seals"]);
    assert.equal(
      (await r.call("POST", "/pets/fido:seals", { as: "alice", body: "{}" })).status,
      200,
    );
    assert.equal(r.stub.calls.length, 1);
  });

  it("is listed to nobody, its owner included", async (t) => {
    captureLogs(t);
    const r = await planted();
    for (const who of ["alice", "bob", null]) {
      const routes = (await listing(r, who)).map(routeOf);
      assert.ok(!routes.includes("pets/{id}:seal"), `${who}: ${routes.join()}`);
      // only the server's own entry sits at the mount pattern
      assert.equal(routes.filter((x) => x === "vault/{id}:seal").length, who === null ? 0 : 1);
    }
  });

  it("has no readable properties, for its owner either", async () => {
    const r = await planted();
    for (const at of ["/pets/fido:seal", "/vault/db:seal"]) {
      for (const prop of ["code", "meta", "policy"]) {
        for (const method of ["GET", "HEAD"]) {
          const res = await r.call(method, `${at}/${prop}`, { as: "alice" });
          assert.equal(res.status, 404, `${method} ${at}/${prop}`);
        }
      }
    }
  });

  it("can be deleted by its owner, and by another caller no more than any verb", async () => {
    const r = await planted(["pets/{id}:seal", "pets/{id}:v"]);
    await seed(r.inner, "/pets", { members: {} }); // strict binding: a DELETE needs the anchor
    const other = await r.call("DELETE", "/pets/{id}:v/code", { as: "bob" });
    const res = await r.call("DELETE", "/pets/{id}:seal/code", { as: "bob" });
    assert.equal(res.status, other.status, "the refusal is the one any verb gives");
    assert.ok(res.status >= 400);
    assert.equal((await stored(r)).length, 2);
    const own = await r.call("DELETE", "/pets/{id}:seal/code", { as: "alice" });
    assert.equal(own.status, 204, await own.clone().text());
    assert.deepEqual(
      (await stored(r)).map((v) => v?.name),
      ["v"],
    );
  });

  const warnings = (logs: string[]) =>
    logs.filter((l) => l.includes('"seal" cannot be called while secrets is set'));

  it("is warned about once per core, at discovery", async (t) => {
    const logs = captureLogs(t);
    const r = await planted();
    assert.deepEqual(warnings(logs), [], "not at construction");
    await listing(r, "alice");
    await listing(r, "bob");
    const [line, ...rest] = warnings(logs);
    assert.ok(line, "one warning");
    assert.deepEqual(rest, []);
    assert.match(line, /^restact: 2 stored verbs /);
    for (const route of ["pets/{id}:seal", "vault/{id}:seal"]) {
      assert.ok(line.includes(JSON.stringify(route)), line);
    }
  });

  it("names at most five routes", async (t) => {
    const logs = captureLogs(t);
    const routes = Array.from({ length: 7 }, (_, i) => `p${i}:seal`);
    const r = await planted(routes);
    await listing(r, "alice");
    const [line] = warnings(logs);
    assert.ok(line, "one warning");
    assert.match(line, /^restact: 7 stored verbs /);
    assert.equal(routes.filter((x) => line.includes(JSON.stringify(x))).length, 5, line);
  });

  // A pattern stored before the mount may hold bytes that drive a terminal or reorder the line.
  it("percent-encodes a route's control and non-ASCII bytes", async (t) => {
    const logs = captureLogs(t);
    const r = await planted(["p\u{9b}q\u{202e}r\u{2028}s:seal"]);
    await listing(r, "alice");
    const [line] = warnings(logs);
    assert.ok(line, "one warning");
    assert.match(line, /^[\x20-\x7e]*$/, JSON.stringify(line));
    assert.ok(line.includes("p%C2%9Bq%E2%80%AEr%E2%80%A8s:seal"), line);
  });

  it("discovery answers when console.warn throws", async (t) => {
    const warn = t.mock.method(console, "warn", () => {
      throw new Error("console is closed");
    });
    const r = await planted();
    const res = await discovery(r, "alice");
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(warn.mock.callCount(), 1, "the warning was tried");
  });

  it("control: nothing stored, nothing warned", async (t) => {
    const logs = captureLogs(t);
    const r = srig();
    await listing(r, "alice");
    assert.deepEqual(warnings(logs), []);
  });
});

describe("with no secrets mount, seal is an ordinary verb name", () => {
  it("deploys, takes new code, runs, lists and composes", async () => {
    const r = composeRig();
    await act(r, "vault/db:seal", [["out", "mine"]]);
    const run = await post(r, "vault/db:seal");
    assert.equal(run.status, 200);
    assert.equal(await run.text(), "mine");
    assert.ok((await listing(r, "alice")).map(routeOf).includes("vault/db:seal"));
    await act(r, "a/b:v", [["call", "vault/db:seal"]], ["vault/db:seal"]);
    assert.equal(await (await post(r, "a/b:v")).text(), "mine");
    const res = await putCode(r, "/vault/db:seal", { as: "alice", src: '[["out","two"]]' });
    assert.ok(res.status < 300, await res.clone().text());
  });
});

describe("createCore and a native verb named seal", () => {
  const TEXT = 'createCore: nativeVerbs cannot name a verb "seal" while secrets is set';
  const native = (route: string) => [nv(route, "action", () => new Uint8Array())];

  for (const route of ["pets/{id}:seal", "vault/{id}:seal", ":seal"]) {
    it(`${route} with secrets set is a TypeError`, () => {
      assert.throws(
        () => nrig(native(route), { secrets: secrets() }),
        (e: unknown) => e instanceof TypeError && e.message === TEXT,
      );
    });
  }

  it("either option alone constructs, and so does another name beside secrets", () => {
    assert.doesNotThrow(() => nrig(native("pets/{id}:seal")));
    assert.doesNotThrow(() => mounted());
    assert.doesNotThrow(() => nrig(native("pets/{id}:seals"), { secrets: secrets() }));
    assert.doesNotThrow(() => makeCore());
  });
});
