// ADR 0048: the core's row tables and core.cors. The HTTP behaviour is in corsHttp.suite.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CoreOptions } from "../src/index.ts";
import {
  MCP_REQUEST_FIELDS,
  METHODS,
  REGISTRY_COMMIT,
  REQUEST_FIELDS,
  RESPONSE_FIELDS,
  type Row,
  selected,
} from "./cors.helpers.ts";
import { makeCore } from "./helpers.ts";

const OK = "https://app.example";
// Loaded inside the tests so that a missing module fails only the tests that need it.
const tables = () => import("../src/cors.ts");
const table = (rows: readonly Row[]) => rows.map(([f, b]) => [f, b === "every" ? null : b]);
const ALL = [...REQUEST_FIELDS, ...RESPONSE_FIELDS].flatMap(([, b]) => (b === "every" ? [] : [b]));

const coreWith = (over: Partial<CoreOptions> = {}) => {
  const core = makeCore({ origins: [OK], ...over });
  assert.ok(core.cors, "createCore gives no cors member");
  return core;
};
const preflight = (url: string, headers: Record<string, string> = {}, method = "OPTIONS") =>
  new Request(url, {
    method,
    headers: { origin: OK, "access-control-request-method": "PUT", ...headers },
  });
const URL_OK = "http://localhost/restact/act/pets";

describe(`CORS row tables (registry ${REGISTRY_COMMIT.slice(0, 7)})`, () => {
  it("the source tables equal the registry rows, order and case included", async () => {
    const m = await tables();
    assert.deepEqual(m.REQUEST_ROWS, table(REQUEST_FIELDS));
    assert.deepEqual(m.RESPONSE_ROWS, table(RESPONSE_FIELDS));
  });

  it("every token selects every row, and no token selects only the rows that bind every server", async () => {
    const m = await tables();
    for (const [rows, fixture] of [
      [m.REQUEST_ROWS, REQUEST_FIELDS],
      [m.RESPONSE_ROWS, RESPONSE_FIELDS],
    ] as const) {
      assert.deepEqual(
        m.selectFields(rows, ALL),
        fixture.map(([f]) => f),
      );
      assert.deepEqual(m.selectFields(rows, []), selected(fixture, []));
    }
    assert.ok(m.selectFields(m.REQUEST_ROWS, ["event-subscriptions"]).includes("Last-Event-ID"));
    const read = m.selectFields(m.RESPONSE_ROWS, ["targeted-invalidation"]);
    assert.ok(read.includes("Restact-Read-Set") && read.includes("Restact-Read-Set-Coarse"));
  });
});

describe("core.cors", () => {
  it("is frozen, with every array frozen", () => {
    const { cors } = coreWith();
    for (const [name, v] of [
      ["cors", cors],
      ["origins", cors.origins],
      ["allowMethods", cors.allowMethods],
      ["allowHeaders", cors.allowHeaders],
      ["exposeHeaders", cors.exposeHeaders],
    ] as const) {
      assert.ok(Object.isFrozen(v), `${name} is not frozen`);
    }
  });

  it("is unchanged when the caller mutates the origins array after createCore", () => {
    const origins = [OK];
    const { cors } = coreWith({ origins });
    origins.push("https://evil.example");
    assert.deepEqual([...cors.origins], [OK]);
    assert.equal(cors.preflight(preflight(URL_OK, { origin: "https://evil.example" })), null);
    origins.length = 0;
    assert.equal(cors.preflight(preflight(URL_OK))?.status, 204);
  });

  it("preflight works detached and answers 204 with the origin, the methods and both lists", () => {
    const { cors } = coreWith();
    const { preflight: detached } = cors;
    const res = detached(preflight(URL_OK));
    assert.ok(res, "no answer to a preflight from a listed origin");
    assert.equal(res.status, 204);
    const list = (n: string) => (res.headers.get(n) ?? "").split(",").map((s) => s.trim());
    assert.equal(res.headers.get("access-control-allow-origin"), OK);
    assert.deepEqual(list("access-control-allow-methods").sort(), [...METHODS].sort());
    assert.deepEqual(list("access-control-allow-headers"), [...cors.allowHeaders]);
    assert.deepEqual(list("access-control-expose-headers"), [...cors.exposeHeaders]);
    assert.match(res.headers.get("vary") ?? "", /\borigin\b/i);
    assert.equal(res.headers.get("access-control-allow-credentials"), null);
  });

  it("allows the MCP request fields only while the facet is on, and the facet changes nothing else", () => {
    const answer = (mcp: CoreOptions["mcp"]) => {
      const { cors } = coreWith({ mcp });
      const res = cors.preflight(preflight("http://localhost/restact/mcp"));
      assert.equal(res?.status, 204);
      const { "access-control-allow-headers": allow, ...rest } = Object.fromEntries(res.headers);
      assert.equal(allow, cors.allowHeaders.join(", "));
      return { allow: [...cors.allowHeaders], rest };
    };
    const off = answer(false);
    for (const f of MCP_REQUEST_FIELDS) assert.ok(!off.allow.includes(f), f);
    assert.deepEqual(answer(undefined), off);
    for (const mcp of [true, { maxRequestBytes: 256 }]) {
      const on = answer(mcp);
      assert.deepEqual(on.allow, [...off.allow, ...MCP_REQUEST_FIELDS]);
      assert.deepEqual(on.rest, off.rest);
    }
  });

  it("preflight returns null for anything else", () => {
    const { cors } = coreWith();
    const bare = (headers: Record<string, string>) =>
      new Request(URL_OK, { method: "OPTIONS", headers });
    const cases: [string, Request][] = [
      ["a GET", preflight(URL_OK, {}, "GET")],
      ["no Access-Control-Request-Method", bare({ origin: OK })],
      ["no Origin", bare({ "access-control-request-method": "PUT" })],
      ["an unlisted origin", preflight(URL_OK, { origin: "https://evil.example" })],
      ["the null origin", preflight(URL_OK, { origin: "null" })],
      ["an unaccepted url host", preflight("http://evil.example/restact/act/pets")],
      ["a joined Host field", preflight(URL_OK, { host: "localhost, evil.example" })],
    ];
    // The control: without it a preflight that always returns null would pass.
    assert.equal(cors.preflight(preflight(URL_OK))?.status, 204);
    for (const [name, req] of cases) assert.equal(cors.preflight(req), null, name);
  });

  it("preflight returns null for every origin when origins is empty", () => {
    const { cors } = coreWith({ origins: [] });
    assert.deepEqual([...cors.origins], []);
    assert.equal(cors.preflight(preflight(URL_OK)), null);
  });
});
