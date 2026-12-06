// A2 review fixes (#532): a brace-named object reaches its wildcard accessor like any other name, a method named after
// an Object.prototype key is a 405 and never a throw, and the 405 Allow holds for every method and store.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { type ARig, acc, ask, none, OBJ, routes, STORED, world } from "./accessor.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { readOnly, seed } from "./object.helpers.ts";

afterEach(() => mock.restoreAll());

// The core decodes the path, so this is the object named pets/{x} (O l.1018-1028, P l.650-656).
const BRACE = "/pets/%7Bx%7D";
const BRACE_NAME = "/pets/{x}";
const members = async (r: ARig, p: string) => (await r.inner.getObject(p))?.members;

async function braceWorld() {
  const r = await world();
  await seed(r.inner, BRACE_NAME, { policy: { read: ["public"] }, members: { ...STORED } });
  for (const n of ["get", "update", "delete"]) await acc(r, `pets/{id}:${n}`, { exec: "owner" });
  return r;
}

describe("an object whose name contains a brace dispatches like pets/rex (O l.1018-1042)", () => {
  for (const [method, name] of [
    ["GET", "get"],
    ["PUT", "update"],
    ["DELETE", "delete"],
  ] as const) {
    for (const path of ["/pets/rex", BRACE]) {
      it(`${method} ${path} by a caller the accessor excludes is 403, never the stored answer`, async () => {
        const r = await braceWorld();
        const res = await ask(r, method, path, {
          as: "bob",
          ...(method === "PUT" ? { body: '{"evil":1}' } : {}),
        });
        assert.equal(res.status, 403, await res.clone().text());
        none(r);
        assert.deepEqual(await members(r, BRACE_NAME), STORED, "the stored object is untouched");
      });

      it(`${method} ${path} by the owner runs pets/{id}:${name}`, async () => {
        const r = await braceWorld();
        const res = await ask(r, method, path, {
          as: "alice",
          ...(method === "PUT" ? { body: '{"a":1}' } : {}),
        });
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(routes(r), [`pets/{id}:${name}`]);
        assert.match(await res.text(), new RegExp(`out:pets/\\{id\\}:${name}`));
        assert.deepEqual(
          await members(r, BRACE_NAME),
          STORED,
          "the accessor's output is not a store write",
        );
      });
    }
  }

  it("OPTIONS and a 405 on the brace path list PATCH, which the update accessor adds", async () => {
    const r = await braceWorld();
    const opt = await ask(r, "OPTIONS", BRACE);
    assert.equal(opt.status, 204);
    const want = (await ask(r, "OPTIONS", "/pets/rex")).headers.get("allow");
    assert.match(want ?? "", /PATCH/);
    assert.equal(opt.headers.get("allow"), want);
    const ro = await world({ objects: readOnly });
    await acc(ro, "pets/{id}:update");
    const res = await ask(ro, "POST", BRACE, { body: "{}" });
    await assertProblem(res, 405, "method-not-allowed");
    assert.match(res.headers.get("allow") ?? "", /PATCH/);
  });
});

// Deno passes any token through as a method; the core must answer them as it answers an unserved method.
const PROTO = ["constructor", "toString", "__proto__", "hasOwnProperty"];
async function raw(r: ARig, method: string) {
  const target = `${BASE}/v1${OBJ}`;
  const req = new Request(`http://localhost${target}`, { method });
  return r.core.fetch(req, {}, target);
}

describe("a method named after an Object.prototype key is 405 with Allow, never a throw (ADR 0039 s6)", () => {
  for (const accessors of [true, false]) {
    for (const m of PROTO) {
      it(`${m} with the option ${accessors ? "on" : "off"}`, async () => {
        const r = accessors ? await world() : await world({ accessors: false });
        if (accessors) await acc(r, "pets/fido:update");
        const res = await raw(r, m);
        await assertProblem(res, 405, "method-not-allowed");
        assert.ok(res.headers.get("allow"), "Allow is present");
        none(r);
      });
    }
  }

  it("the Allow is the same with the option on and off when no accessor is bound", async () => {
    const on = await raw(await world(), "constructor");
    const off = await raw(await world({ accessors: false }), "constructor");
    assert.equal(on.headers.get("allow"), off.headers.get("allow"));
  });
});

describe("the 405 Allow on a read-only store, and for an extension method", () => {
  for (const method of ["PUT", "DELETE"]) {
    it(`${method} on a read-only store is 405 listing only the reads`, async () => {
      const r = await world({ objects: readOnly });
      const res = await ask(r, method, OBJ, { body: "{}" });
      await assertProblem(res, 405, "method-not-allowed");
      assert.equal(res.headers.get("allow"), "GET, HEAD, OPTIONS");
    });
    it(`${method} on a read-only store with the other accessors bound lists what they add`, async () => {
      const r = await world({ objects: readOnly });
      await acc(r, "pets/fido:create");
      await acc(r, "pets/fido:set");
      const res = await ask(r, method, OBJ, { body: "{}" });
      await assertProblem(res, 405, "method-not-allowed");
      assert.equal(res.headers.get("allow"), "GET, HEAD, PATCH, POST, OPTIONS");
      none(r);
    });
  }

  for (const bound of [false, true]) {
    for (const store of ["writable", "read-only"] as const) {
      it(`PROPFIND on a ${store} store ${bound ? "with accessors bound" : "with none"} is 405 with the OPTIONS Allow`, async () => {
        const r = await world(store === "read-only" ? { objects: readOnly } : {});
        if (bound)
          for (const n of ["update", "create", "delete"] as const) await acc(r, `pets/fido:${n}`);
        const res = await ask(r, "PROPFIND", OBJ, { body: "{}" });
        await assertProblem(res, 405, "method-not-allowed");
        const opt = await ask(r, "OPTIONS", OBJ);
        assert.equal(res.headers.get("allow"), opt.headers.get("allow"));
        assert.ok(!/PROPFIND/.test(res.headers.get("allow") ?? ""));
        none(r);
      });
    }
  }
});
