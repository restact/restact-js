// ADR 0039 sections 4, 5 and 12 (task A2): a bare-path request on an object runs the accessor its method maps to, and
// is served from storage when none resolves. O is draft-byrd-restact-objects-00.md, P the protocol draft and H the
// HTTP verbs draft. A rig stub answers `out:<route>`, so a body names the accessor that ran.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import {
  acc,
  ask,
  deployAll,
  members,
  type Name,
  none,
  OBJ,
  routes,
  STORED,
  world,
} from "./accessor.helpers.ts";
import { spyBody } from "./admission.helpers.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { streamRequest } from "./deadline.helpers.ts";
import { rig } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { serviceOf } from "./http.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { EMPTY, objectRig, seed } from "./object.helpers.ts";

afterEach(() => mock.restoreAll());

const out = (route: string) => JSON.stringify(`out:${route}`);
const tagOf = (text: string) => `W/"${createHash("sha256").update(text).digest("hex")}"`;
const features = async (r: Parameters<typeof serviceOf>[0]) =>
  (await serviceOf(r)).features as string[];
const TOKENS = ["active-properties", "set-list-accessors", "bare-path-accessor-dispatch"];

describe("discovery says dispatch is on, and says nothing when it is off (O l.1049-1050)", () => {
  it("on: the three tokens and service.accessorDispatch: true", async () => {
    const r = rig({ accessors: true });
    const f = await features(r);
    for (const t of TOKENS) assert.ok(f.includes(t), t);
    assert.equal((await serviceOf(r)).accessorDispatch, true);
  });

  for (const [label, over] of [
    ["absent", {}],
    ["false", { accessors: false }],
  ] as const) {
    it(`${label}: none of the three and no accessorDispatch member`, async () => {
      const r = rig(over);
      const f = await features(r);
      for (const t of TOKENS) assert.ok(!f.includes(t), t);
      assert.equal("accessorDispatch" in (await serviceOf(r)), false);
    });
  }
});

describe("GET and HEAD run get, else list (O l.1030-1034)", () => {
  it("GET runs get and not list when both resolve", async () => {
    const r = await world();
    await deployAll(r, ["get", "list"]);
    const res = await ask(r, "GET", OBJ);
    assert.deepEqual(routes(r), ["pets/fido:get"]);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), out("pets/fido:get"));
  });

  it("GET runs list when get does not resolve", async () => {
    const r = await world();
    await deployAll(r, ["list"]);
    const res = await ask(r, "GET", OBJ);
    assert.deepEqual(routes(r), ["pets/fido:list"]);
    assert.equal(await res.text(), out("pets/fido:list"));
  });

  it("with no get or list the object is served from storage and nothing runs", async () => {
    const r = await world();
    await deployAll(r, ["update", "create"]);
    const res = await ask(r, "GET", OBJ);
    none(r);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), STORED);
  });

  it("?input= reaches the accessor as its input", async () => {
    const r = await world();
    await deployAll(r, ["get"]);
    const res = await ask(r, "GET", `${OBJ}?input=abc`);
    assert.deepEqual(routes(r), ["pets/fido:get"]);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.ran[0]?.input, "abc");
  });

  it("?input= together with content is 400 invalid-input and the accessor does not run (P l.795-805)", async () => {
    const r = await world();
    await deployAll(r, ["get"]);
    const res = await ask(r, "GET", `${OBJ}?input=x`, { headers: { "content-length": "5" } });
    await assertProblem(res, 400, "invalid-input");
    none(r);
  });

  it("the answer carries the output's tag and is private to the caller, as a function GET is", async () => {
    const r = await world();
    await deployAll(r, ["get"]);
    const res = await ask(r, "GET", OBJ);
    assert.deepEqual(routes(r), ["pets/fido:get"]);
    assert.equal(res.headers.get("etag"), tagOf(out("pets/fido:get")));
    assert.match(res.headers.get("cache-control") ?? "", /private/);
  });

  it("If-None-Match with the output's tag, and *, is 304; the function ran to compute the tag", async () => {
    const r = await world();
    await deployAll(r, ["get"]);
    const tag = tagOf(out("pets/fido:get"));
    for (const inm of [tag, "*"]) {
      const res = await ask(r, "GET", OBJ, { headers: { "if-none-match": inm } });
      assert.equal(res.status, 304, inm);
      assert.equal(await res.text(), "");
    }
    assert.equal(r.ran.length, 2);
    const other = await ask(r, "GET", OBJ, { headers: { "if-none-match": 'W/"other"' } });
    assert.equal(other.status, 200);
  });

  it("a stale If-Match is 412 precondition-failed", async () => {
    const r = await world();
    await deployAll(r, ["get"]);
    const res = await ask(r, "GET", OBJ, { headers: { "if-match": '"stale"' } });
    await assertProblem(res, 412, "precondition-failed");
    assert.equal(r.ran.length, 1, "the function ran to compute the tag it was compared with");
  });

  it("HEAD runs the function and sends GET's header fields with no body (RFC 9110 9.3.2)", async () => {
    const r = await world();
    await deployAll(r, ["get"]);
    const get = await snapshot(await ask(r, "GET", OBJ));
    const head = await snapshot(await ask(r, "HEAD", OBJ));
    assert.deepEqual(routes(r), ["pets/fido:get", "pets/fido:get"], "HEAD ran the accessor");
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.deepEqual(head.headers, get.headers);
  });

  it("HEAD with no get or list is storage's HEAD", async () => {
    const r = await world();
    const res = await ask(r, "HEAD", OBJ);
    none(r);
    assert.equal(res.status, 200);
  });
});

// [method, accessors deployed, the one that runs]
const MAP: [string, Name[], Name][] = [
  ["PUT", ["update"], "update"],
  ["PATCH", ["set", "update"], "set"],
  ["PATCH", ["update"], "update"],
  ["PATCH", ["set"], "set"],
  ["POST", ["create"], "create"],
  ["DELETE", ["delete"], "delete"],
];
const body = (m: string) => (m === "DELETE" || m === "GET" || m === "HEAD" ? undefined : '{"a":1}');

describe("PUT, PATCH, POST and DELETE run update, set else update, create and delete (O l.1030-1034)", () => {
  for (const [method, have, runs] of MAP) {
    it(`${method} with ${have.join(" and ")} runs ${runs}, not the stored write nor another accessor`, async () => {
      const r = await world();
      await deployAll(r, have);
      const res = await ask(r, method, OBJ, { body: body(method) });
      assert.deepEqual(routes(r), [`pets/fido:${runs}`]);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), out(`pets/fido:${runs}`));
      assert.deepEqual(await members(r), STORED, "the stored object was not written");
    });
  }

  it("PUT does not run set, and PATCH and POST stay 405 where no accessor serves them", async () => {
    const r = await world();
    await deployAll(r, ["set", "get"]);
    const put = await ask(r, "PUT", OBJ, { body: '{"n":2}' });
    none(r);
    assert.equal(put.status, 200, "served from storage as today");
    assert.deepEqual(await members(r), { n: 2 });
    await assertProblem(await ask(r, "POST", OBJ, { body: "{}" }), 405, "method-not-allowed");
  });

  for (const [method, have, runs] of MAP) {
    for (const field of ["if-match", "if-none-match"]) {
      it(`${method} to ${runs} with ${field} is 400 and the accessor does not run`, async () => {
        const r = await world();
        await deployAll(r, have);
        const res = await ask(r, method, OBJ, { body: body(method), headers: { [field]: "*" } });
        const b = await assertProblem(res, 400, "invalid-input");
        assert.match(String(b.detail), /If-Match or If-None-Match/);
        none(r);
        assert.deepEqual(await members(r), STORED, "nothing was written");
      });
    }
  }

  it("the precondition refusal comes before the body is read (O l.1033-1036)", async () => {
    const r = await world();
    await deployAll(r, ["update"]);
    const spy = spyBody([new TextEncoder().encode('{"a":1}')]);
    const target = `${BASE}/act${OBJ}`;
    const res = await r.core.fetch(
      streamRequest("PUT", target, spy.body, {
        "if-match": "*",
        "content-type": "application/json",
      }),
      {},
      target,
    );
    await assertProblem(res, 400, "invalid-input");
    assert.equal(spy.pulls, 0, "no byte of the body was read");
    none(r);
  });
});

describe("the body reaches the accessor as sent (O l.1063-1065)", () => {
  for (const method of ["PUT", "PATCH", "POST"]) {
    it(`${method}: null members stay in the content`, async () => {
      const r = await world();
      await deployAll(r, ["update", "set", "create"]);
      const sent = '{"a":null,"b":1,"c":{"d":null}}';
      const res = await ask(r, method, OBJ, { body: sent });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(r.ran[0]?.input, sent);
    });
  }

  it("the stored PUT's rules do not run: content it would refuse reaches the accessor", async () => {
    const r = await world();
    await deployAll(r, ["update"]);
    for (const [type, sent] of [
      ["application/json", "[1,2,3]"],
      ["text/plain", "not an object at all"],
      ["application/octet-stream", "raw bytes"],
    ] as const) {
      const res = await ask(r, "PUT", OBJ, { body: sent, headers: { "content-type": type } });
      assert.equal(res.status, 200, `${type}: ${await res.clone().text()}`);
      assert.equal(r.ran.at(-1)?.input, sent, type);
    }
    assert.deepEqual(await members(r), STORED);
  });

  it("an HTTP verb sees the media type the client sent", async () => {
    const r = await world({ http: true });
    await acc(r, "pets/fido:update", { query: "http=true&request_headers=content-type" });
    const res = await ask(r, "PUT", OBJ, {
      body: '{"a":null}',
      headers: { "content-type": "application/vnd.pets+json" },
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.ran[0]?.type, "application/vnd.pets+json");
    assert.equal(r.ran[0]?.input, '{"a":null}');
  });
});

describe("an HTTP verb sees the request's own method, and the status rule holds when dispatched (H l.699-702, l.450-452)", () => {
  const cases: [string, Name][] = [
    ["PUT", "update"],
    ["PATCH", "set"],
    ["POST", "create"],
    ["DELETE", "delete"],
    ["GET", "get"],
    ["HEAD", "get"],
  ];
  for (const [method, name] of cases) {
    it(`${method} to ${name} reads method() as ${method}`, async () => {
      const r = await world({ http: true });
      await acc(r, `pets/fido:${name}`, { query: "http=true" });
      const res = await ask(r, method, OBJ, { body: body(method) });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(r.ran[0]?.method, method);
    });
  }

  const say = (status: number) => (_o: unknown, c: { opts: { imports?: unknown } }) => {
    (c.opts.imports as { response: { setStatus(n: number): unknown } }).response.setStatus(status);
    return EMPTY;
  };

  it("update answering 204 is 204 to the PUT", async () => {
    const r = await world({ http: true });
    await acc(r, "pets/fido:update", { query: "http=true" });
    r.behave["pets/fido:update"] = say(204) as never;
    const res = await ask(r, "PUT", OBJ, { body: "{}" });
    assert.deepEqual(routes(r), ["pets/fido:update"]);
    assert.equal(res.status, 204);
  });

  for (const [name, method, status] of [
    ["get", "GET", 201],
    ["get", "GET", 204],
    ["update", "PUT", 201],
    ["create", "POST", 302],
  ] as const) {
    it(`${name} answering ${status} to a dispatched ${method} is 500 invalid-verb-response`, async () => {
      const r = await world({ http: true });
      await acc(r, `pets/fido:${name}`, { query: "http=true" });
      r.behave[`pets/fido:${name}`] = say(status) as never;
      const res = await ask(r, method, OBJ, { body: body(method) });
      assert.equal(r.ran.length, 1, "the accessor ran");
      await assertProblem(res, 500, "invalid-verb-response");
    });
  }
});

describe("the answer is the invocation's: the accessor's error is the client's", () => {
  for (const [method, name] of [
    ["GET", "get"],
    ["PUT", "update"],
    ["POST", "create"],
    ["DELETE", "delete"],
  ] as const) {
    it(`${method} to a ${name} that fails answers what the explicit invocation answers`, async () => {
      const r = await world();
      await acc(r, `pets/fido:${name}`);
      r.behave[`pets/fido:${name}`] = () => {
        throw Object.assign(new Error("no"), { code: "not-found", message: "no" });
      };
      const viaPath = await ask(r, method, OBJ, { body: body(method) });
      const named = await ask(r, name === "get" ? "GET" : "POST", `${OBJ}:${name}`, {
        ...(name === "get" ? {} : { body: "x" }),
      });
      assert.equal(r.ran.length, 2, "both calls ran the accessor");
      assert.equal(viaPath.status, named.status);
      assert.ok(viaPath.status >= 400, "an error, not a result");
      assert.equal(
        ((await viaPath.json()) as { restact_code?: string }).restact_code,
        ((await named.json()) as { restact_code?: string }).restact_code,
      );
    });
  }
});

describe("no accessor resolves: the option-off answer, byte for byte (O l.1051-1054)", () => {
  const SEQ: [string, string, string?][] = [
    ["GET", OBJ],
    ["HEAD", OBJ],
    ["OPTIONS", OBJ],
    ["GET", "/pets/missing"],
    ["PATCH", OBJ, '{"n":3}'],
    ["POST", OBJ, "{}"],
    ["PUT", OBJ, '{"n":2}'],
    ["GET", OBJ],
    ["DELETE", OBJ],
    ["GET", OBJ],
  ];
  const play = async (call: (m: string, p: string, b?: string) => Promise<Response>) => {
    const seen = [];
    for (const [m, p, b] of SEQ) seen.push(await snapshot(await call(m, p, b)));
    return seen;
  };

  it("matches a core without the option for every method, PATCH and POST staying 405", async () => {
    const on = await world();
    const off = objectRig({ objectBinding: "implicit" });
    await seed(off.inner, OBJ, { policy: { read: ["public"] }, members: { ...STORED } });
    const a = await play((m, p, b) => ask(on, m, p, b === undefined ? {} : { body: b }));
    const z = await play((m, p, b) =>
      off.call(m, p, { as: "alice", ...(b === undefined ? {} : { body: b }) }),
    );
    assert.deepEqual(a, z);
    assert.equal(a[4]?.status, 405);
    assert.equal(a[5]?.status, 405);
  });

  it("an accessor at another path, or of another name, changes nothing here", async () => {
    const r = await world();
    await acc(r, "pets/rex:get");
    await acc(r, "pets/fido:feed");
    const res = await ask(r, "GET", OBJ);
    none(r);
    assert.deepEqual(await res.json(), STORED);
  });
});

describe("a stored accessor of the wrong kind never runs (O l.1015-1018)", () => {
  // Written straight to the store, as another writer could; deploy refuses these.
  for (const [method, name, kind] of [
    ["GET", "get", "action"],
    ["GET", "list", "action"],
    ["PUT", "update", "function"],
    ["POST", "create", "function"],
    ["DELETE", "delete", "function"],
    ["PATCH", "set", "function"],
  ] as const) {
    it(`a ${name} stored as ${kind === "action" ? "an action" : "a function"} is 500 internal to a ${method}, and does not run`, async () => {
      const r = await world();
      await putRaw(r, `pets/fido:${name}`, {
        declarations: { kind },
        policy: { execute: ["public"] },
        src: `pets/fido:${name}`,
      });
      const res = await ask(r, method, OBJ, { body: body(method) });
      await assertProblem(res, 500, "internal");
      none(r);
    });
  }

  it("a mismatched get is 500, and list is not tried in its place", async () => {
    const r = await world();
    await putRaw(r, "pets/fido:get", {
      declarations: { kind: "action" },
      policy: { execute: ["public"] },
      src: "pets/fido:get",
    });
    await acc(r, "pets/fido:list");
    await assertProblem(await ask(r, "GET", OBJ), 500, "internal");
    none(r);
  });
});
