// A query parameter on a verb property over a real socket, shared by the Hono and Express adapters: the query reaches the
// core as sent.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Mount, start } from "./cascadeRefuseHttp.suite.ts";
import { assertProblem } from "./helpers.ts";

const V = "/act/pets/fido:feed";
// Each property and method, with the status the request gets without a parameter. The DELETE is last: it takes the verb.
const REQUESTS: [string, string, number, string?, string?][] = [
  ["GET", "code", 200],
  ["HEAD", "code", 200],
  ["PUT", "code", 200, "export default () => 2", "text/javascript"],
  ["GET", "policy", 200],
  ["HEAD", "policy", 200],
  ["PUT", "policy", 200, '{"read":["public"]}'],
  ["GET", "meta", 200],
  ["HEAD", "meta", 200],
  ["POST", "code", 405, "x", "text/javascript"],
  ["DELETE", "policy", 405],
  ["PUT", "meta", 405, "{}"],
  ["DELETE", "code", 204],
];
const QUERIES: [string, string][] = [
  ["x=1", "x"],
  ["access_token=t", "access_token"],
  ["_x=1", "_x"],
  ["%5Fx=1", "_x"],
  ["x=1&x=2", "x"],
];

export function propertyQuerySuite(name: string, mount: Mount) {
  describe(`${name}: a query parameter on a verb property`, () => {
    it("is 400 naming it on each property and method, and the same request without it is served", async (t) => {
      const { ask, m } = await start(t, mount, "strict");
      const before = await m.verbs.get("pets/fido", "feed");
      for (const [method, prop, , body, type] of REQUESTS)
        for (const [q, param] of QUERIES) {
          const res = await ask(method, `${V}/${prop}?${q}`, body, type);
          if (method === "HEAD") {
            assert.equal(res.status, 400);
            continue;
          }
          const problem = await assertProblem(res, 400, "invalid-input");
          assert.deepEqual(
            (problem.errors as { source: unknown }[]).map((e) => e.source),
            [{ parameter: param }],
          );
          assert.equal(problem.restact_verb, `:feed/${prop}`);
        }
      assert.deepEqual(await m.verbs.get("pets/fido", "feed"), before);
      for (const [method, prop, status, body, type] of REQUESTS)
        assert.equal(
          (await ask(method, `${V}/${prop}`, body, type)).status,
          status,
          `${method} ${prop}`,
        );
      assert.equal(await m.verbs.get("pets/fido", "feed"), undefined);
    });

    it("OPTIONS reads no query", async (t) => {
      const { ask } = await start(t, mount, "strict");
      for (const prop of ["code", "policy", "meta"]) {
        const plain = await ask("OPTIONS", `${V}/${prop}`);
        assert.equal(plain.status, 204);
        for (const [q] of QUERIES) {
          const res = await ask("OPTIONS", `${V}/${prop}?${q}`);
          assert.equal(res.status, 204);
          assert.equal(res.headers.get("allow"), plain.headers.get("allow"));
        }
      }
    });
  });
}
