// Reading declared query parameters (#689): request.query and request.queryAll, which names a request may carry, the
// frames no request started, the order against authority and the claim, and the Idempotency-Key fingerprint.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { calls, type Step } from "./compose.helpers.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { type HRig, hput, httpRig } from "./http.helpers.ts";
import { got, OK, REFUSED, read, reads } from "./httpQuery.helpers.ts";
import { who } from "./invoke.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { refused, same } from "./unknownQuery.helpers.ts";

type Kind = "action" | "function";
async function verb(names: string, steps = [...read("tag"), ...OK], kind: Kind = "action") {
  const r = httpRig();
  await hput(r, "a:v", steps, `request_query=${names}`, kind);
  return r;
}
const post = (r: HRig, qs: string, headers: Record<string, string> = {}, as = "alice") =>
  r.call("POST", `/a:v${qs}`, { as, body: "x", headers });
const served = async (r: HRig, qs: string) => {
  const res = await post(r, qs);
  assert.equal(res.status, 200, `${qs}: ${await res.clone().text()}`);
  return reads(r);
};
// U+FEFF, which a TextDecoder drops unless told not to.
const BOM = String.fromCharCode(0xfeff);

describe("request.query and request.queryAll (H§http-query)", () => {
  const cases: [string, string, string | undefined, string[]][] = [
    ["one value", "?tag=a", "a", ["a"]],
    ["repeated, in the order sent", "?tag=b&tag=a&tag=b", "b", ["b", "a", "b"]],
    ["the name percent-encoded", "?%74ag=a&tag=b&ta%67=c", "a", ["a", "b", "c"]],
    ["the value percent-encoded", "?tag=%C3%A9%26%3D", "é&=", ["é&="]],
    ["+ is a space and %2B is +", "?tag=a+b%2Bc", "a b+c", ["a b+c"]],
    ["a malformed escape stays literal", "?tag=%zz", "%zz", ["%zz"]],
    ["an empty value", "?tag=", "", [""]],
    ["no = at all", "?tag", "", [""]],
    ["empty beside a value", "?tag&tag=1", "", ["", "1"]],
    ["a leading U+FEFF is kept", "?tag=%EF%BB%BFa", `${BOM}a`, [`${BOM}a`]],
    ["a declared name the request lacks", "", undefined, []],
  ];
  for (const [what, qs, first, all] of cases) {
    it(what, async () => {
      assert.deepEqual(await served(await verb("tag"), qs), got(first, ...all));
    });
  }

  it("a function reads them on GET and HEAD, beside input", async () => {
    const r = await verb("tag", [...read("tag"), ...OK], "function");
    for (const method of ["GET", "HEAD"]) {
      const res = await r.call(method, "/a:v?input=i&tag=1&tag=2", { as: "alice" });
      assert.equal(res.status, 200);
      assert.deepEqual(reads(r), got("1", "1", "2"));
    }
  });

  it("names are case-sensitive, on the request and on the read", async () => {
    const r = await verb("tag", [...read("Tag"), ...OK]);
    await refused(await post(r, "?Tag=SENT"), "Tag", ":v");
    assert.equal(r.runner.calls.length, 0);
    assert.deepEqual(await served(r, "?tag=1"), REFUSED);
  });

  it("an undeclared name in a request is 400 naming it, decoded", async () => {
    const r = await verb("tag");
    for (const [qs, name] of [
      ["?tag=1&x=SENT", "x"],
      ["?%78+y=SENT", "x y"],
      ["?input=SENT", "input"],
      ["?*=SENT", "*"],
    ] as const)
      await refused(await post(r, qs), name, ":v");
    assert.equal(r.runner.calls.length, 0);
  });

  // The message names the parameter a deployer must change, and neither what was asked for nor a value.
  for (const [what, names, name, qs] of [
    ["an undeclared name", "tag", "secretname", ""],
    ["a name * dropped", "tag,*", "secretname", "?secretname=SENT"],
    ["the name *", "tag,*", "*", "?*=SENT"],
    ["an undeclared constructor", "tag", "constructor", ""],
  ] as const) {
    it(`reading ${what} is a catchable invalid-input naming request_query`, async () => {
      const r = await verb(names, [...read(name), ...OK]);
      const res = await post(r, qs);
      assert.equal(res.status, 200, await res.clone().text());
      const seen = [...r.runner.seen];
      assert.deepEqual(reads(r), REFUSED);
      for (const s of seen) {
        const message = String((s.error as { message?: unknown }).message);
        assert.match(message, /request_query/);
        assert.doesNotMatch(message, /secretname|constructor|SENT/);
      }
    });
  }

  it("constructor and toString are names a verb may declare", async () => {
    const steps = [...read("constructor"), ...read("toString"), ...OK];
    const r = await verb("constructor,toString", steps);
    assert.deepEqual(await served(r, ""), [...got(undefined), ...got(undefined)]);
    assert.deepEqual(await served(r, "?constructor=c&toString=t"), [
      ...got("c", "c"),
      ...got("t", "t"),
    ]);
  });
});

describe("request_query=* drops the other names (H§http-query)", () => {
  it("a dropped parameter does not refuse the request, whatever its value, a literal * among them", async () => {
    const r = await verb("tag,*");
    for (const qs of ["?utm=1", "?utm=%FF", "?*=1", "?*=%FF", "?Tag=1", "?pageSize=5&meta=x"])
      assert.deepEqual(await served(r, qs), got(undefined), qs);
    assert.deepEqual(await served(r, "?utm=1&tag=a&utm=2"), got("a", "a"));
  });

  it("input on an action, _ names and access_token are still refused", async () => {
    const r = await verb("tag,*");
    for (const name of ["input", "_x", "access_token"])
      await refused(await post(r, `?${name}=SENT`), name, ":v");
    assert.equal(r.runner.calls.length, 0);
  });

  // A relative Location resolves against the path and query as the client sent them (H§http-location).
  it("a relative Location keeps a dropped parameter, which the verb does not read", async () => {
    const r = httpRig();
    const steps: Step[] = [
      ...read("utm"),
      ["res", "status", 302],
      ["res", "field", "Location", "#y"],
      ["out", "x"],
    ];
    await hput(r, "a:v", steps, "request_query=tag,*&redirects=same-origin", "function");
    const res = await r.call("GET", "/a:v?utm=1&tag=a", { as: "alice" });
    assert.equal(res.status, 302, await res.clone().text());
    assert.equal(res.headers.get("location"), "/restact/act/a:v?utm=1&tag=a#y");
    assert.deepEqual(reads(r).slice(0, 2), REFUSED);
  });
});

describe("a declared value that is not UTF-8 is 400 naming it, never repeating it", () => {
  for (const [what, names, qs] of [
    ["its only occurrence", "tag", "?tag=SENT%FF"],
    ["the first of two", "tag", "?tag=SENT%FF&tag=ok"],
    ["a later one", "tag", "?tag=ok&tag=SENT%C3"],
    ["under an encoded name", "tag", "?%74ag=SENT%ED%A0%80"],
    ["beside *", "tag,*", "?utm=1&tag=SENT%FF"],
  ] as const) {
    it(what, async () => {
      const r = await verb(names);
      await refused(await post(r, qs), "tag", ":v");
      assert.equal(r.runner.calls.length, 0);
    });
  }
});

describe('order: authority first, the claim after (§taxonomy, "Query parameters")', () => {
  const QUERIES = ["?other=SENT", "?tag=SENT", "?tag=SENT%FF"];
  for (const [what, method, kind, as, status] of [
    ["a caller without execute, GET", "GET", "function", "bob", 403],
    ["a caller without execute, POST", "POST", "action", "bob", 403],
    ["the anonymous caller, GET", "GET", "function", null, 401],
    ["the anonymous caller, POST", "POST", "action", null, 401],
  ] as const) {
    it(`${what}: the same answer with and without a parameter`, async () => {
      const r = await verb("tag", OK, kind);
      const ask = (qs: string) =>
        r.call(method, `/a:v${qs}`, { as, ...(method === "POST" ? { body: "x" } : {}) });
      for (const qs of QUERIES) await same(await ask(qs), await ask(""), status, qs);
      assert.equal(r.runner.calls.length, 0);
    });
  }

  it("a refused request takes no idempotency claim", async () => {
    const led = recordingLedger();
    const r = httpRig({ idempotency: { ledger: led.ledger } });
    await hput(r, "a:v", OK, "request_query=tag");
    const key = { "idempotency-key": "k-1" };
    await refused(await post(r, "?other=SENT", key), "other", ":v");
    await refused(await post(r, "?tag=SENT%FF", key), "tag", ":v");
    assert.equal(led.claims.length, 0);
    assert.equal((await post(r, "?tag=a", key)).status, 200);
    assert.equal(led.claims.length, 1);
  });
});

describe("Idempotency-Key covers the declared parameters the request carries", () => {
  const MISMATCH = "this Idempotency-Key was used with a different request";
  async function keyed(names: string) {
    const led = recordingLedger();
    const r = httpRig({ idempotency: { ledger: led.ledger } });
    await hput(r, "a:v", OK, names && `request_query=${names}`);
    const send = (qs: string, key = "k-1") => post(r, qs, { "idempotency-key": key });
    return { r, led, send };
  }

  for (const [what, names, first, second] of [
    ["the same value", "tag", "?tag=a", "?tag=a"],
    ["the name and value encoded otherwise", "tag", "?tag=a+b", "?%74ag=a%20b"],
    ["a parameter * dropped that changed", "tag,*", "?tag=a&utm=1", "?tag=a&utm=2"],
    ["a parameter named * that changed", "tag,*", "?tag=a&*=1", "?tag=a&*=2"],
    ["a dropped parameter that appeared", "tag,*", "?tag=a", "?utm=1&tag=a"],
  ] as const) {
    it(`${what}: a replay`, async () => {
      const { r, send } = await keyed(names);
      assert.equal((await send(first)).status, 200);
      const again = await send(second);
      assert.equal(again.status, 200, await again.clone().text());
      assert.equal(r.runner.calls.length, 1);
    });
  }

  for (const [what, names, first, second] of [
    ["a changed value", "tag", "?tag=a", "?tag=b"],
    ["a parameter added", "tag", "", "?tag=a"],
    ["a parameter removed", "tag", "?tag=a", ""],
    ["an empty value against none", "tag", "", "?tag="],
    ["repeats in another order", "tag", "?tag=a&tag=b", "?tag=b&tag=a"],
    ["two names in another order", "tag,b", "?tag=1&b=2", "?b=2&tag=1"],
    ["one value against two", "tag", "?tag=ab", "?tag=a&tag=b"],
    ["another name with the same value", "tag,b", "?tag=1", "?b=1"],
  ] as const) {
    it(`${what}: 422`, async () => {
      const { r, send } = await keyed(names);
      assert.equal((await send(first)).status, 200);
      const b = await assertProblem(await send(second), 422, "invalid-input");
      assert.equal(b.detail, MISMATCH);
      assert.equal(r.runner.calls.length, 1);
    });
  }

  // Guard: a claim held across the upgrade still matches. POST, no content type, the body "x".
  const BEFORE = "8dd40c530232d61e552b309abdd83a04e78bef385835f427c03558a2ae1fbea0";
  for (const [what, names, qs] of [
    ["a verb that declares nothing", "", ""],
    ["a declared name the request lacks", "tag", ""],
    ["only dropped parameters", "tag,*", "?utm=1"],
  ] as const) {
    it(`${what}: the fingerprint is what it was before request_query`, async () => {
      const { led, send } = await keyed(names);
      assert.equal((await send(qs)).status, 200);
      assert.equal(led.claims[0]?.fingerprint, BEFORE);
    });
  }
});

describe("a frame no HTTP request started reads none (H§http-query)", () => {
  it("a composed child reads none, although the parent's request carried the name", async () => {
    const r = httpRig();
    // An HTTP verb composes functions only.
    await hput(r, "c:v", read("tag"), "request_query=tag", "function");
    const steps = [...read("tag"), ["call", "c:v"] as ["call", string], ...OK];
    await hput(r, "a:v", steps, `request_query=tag&${calls("c:v")}`);
    assert.deepEqual(await served(r, "?tag=parent"), [
      ...got("parent", "parent"),
      ...got(undefined),
    ]);
  });

  it("core.invoke", async () => {
    const r = await verb("tag");
    const out = await r.core.invoke("a:v", new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(reads(r), got(undefined));
  });

  it("the MCP facet, whatever the /mcp request's own query says", async () => {
    const r = httpRig({ mcp: true });
    await hput(r, "a:v", [...read("tag"), ...OK], "request_query=tag");
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp?tag=1`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: "a:v" } },
        }),
      }),
      {},
      null,
    );
    const out = (await res.json()) as { result?: { isError?: boolean } };
    assert.ok(out.result && !out.result.isError, JSON.stringify(out));
    assert.deepEqual(reads(r), got(undefined));
  });
});

describe("an accessor a bare object path dispatched to reads the request's declared parameters", () => {
  for (const [method, name] of [
    ["GET", "get"],
    ["GET", "list"],
    ["PUT", "update"],
    ["PATCH", "set"],
    ["POST", "create"],
    ["DELETE", "delete"],
  ] as const) {
    it(`${method} on ${name}`, async () => {
      mock.method(console, "warn", () => {});
      const r = httpRig({ accessors: { implicitBinding: "allow" } });
      const kind = method === "GET" ? "function" : "action";
      await hput(r, `pets/fido:${name}`, [...read("tag"), ...OK], "request_query=tag", kind);
      const ask = (qs: string) =>
        r.call(method, `/pets/fido${qs}`, {
          as: "alice",
          ...(method === "GET" || method === "DELETE" ? {} : { body: { m: 1 } }),
        });
      const res = await ask("?tag=a&tag=b");
      assert.ok(res.status < 300, `${res.status} ${await res.clone().text()}`);
      assert.deepEqual(reads(r), got("a", "a", "b"));
      await refused(await ask("?other=SENT"), "other");
      assert.equal(r.runner.calls.length, 1);
      mock.restoreAll();
    });
  }

  // D12: none of these is a name the server answers before it chooses an accessor.
  it("may declare any name a verb may", async () => {
    mock.method(console, "warn", () => {});
    const r = httpRig({ accessors: { implicitBinding: "allow" } });
    const steps = [...read("pageSize"), ...read("meta"), ...OK];
    await hput(r, "pets/fido:list", steps, "request_query=pageSize,meta", "function");
    const res = await r.call("GET", "/pets/fido?pageSize=5&meta=m", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(reads(r), [...got("5", "5"), ...got("m", "m")]);
    mock.restoreAll();
  });

  it("a delete accessor takes _cascade=refuse beside a declared name", async () => {
    mock.method(console, "warn", () => {});
    const r = httpRig({ accessors: { implicitBinding: "allow" } });
    await hput(r, "pets/fido:delete", [...read("tag"), ...OK], "request_query=tag");
    const res = await r.call("DELETE", "/pets/fido?_cascade=refuse&tag=a", { as: "alice" });
    assert.ok(res.status < 300, `${res.status} ${await res.clone().text()}`);
    assert.deepEqual(reads(r), got("a", "a"));
    mock.restoreAll();
  });
});

// Guard: nothing about the query is added to Vary.
describe("Vary", () => {
  it("is the same with and without a declared parameter", async () => {
    const r = await verb("tag", OK, "function");
    const vary = async (qs: string) =>
      (await snapshot(await r.call("GET", `/a:v${qs}`, { as: "alice" }))).headers.filter(
        ([k]) => k === "vary",
      );
    assert.deepEqual(await vary("?tag=1"), await vary(""));
  });
});
